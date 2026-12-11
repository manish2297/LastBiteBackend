const assert = require('assert');
const { db } = require('../server');
const { generateTestSignature, verifyWebhookSignature } = require('../services/cashfree');
const { createWebhookRouter } = require('../routes/webhookRoutes');
const { createOrderRouter } = require('../routes/orderRoutes');

const TEST_SECRET = process.env.CASHFREE_SECRET_KEY || 'your_test_secret_key';

// Mock Response Helper
function createMockRes() {
    return {
        statusCode: 200,
        headers: {},
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(data) {
            this.body = data;
            return this;
        },
        setHeader(k, v) {
            this.headers[k] = v;
        }
    };
}

async function runMockTests() {
    console.log('--- STARTING IN-MEMORY ROUTE & WEBHOOK TESTS (SANDBOX-COMPLIANT) ---');

    // 1. Signature Verification Unit Tests
    console.log('\n[Test 1] Testing HMAC-SHA256 signature logic...');
    const nowSec = Math.floor(Date.now() / 1000).toString();
    const testPayload = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK', test: 123 });
    const validSig = generateTestSignature({ timestamp: nowSec, rawBody: testPayload, secretKey: TEST_SECRET });

    const validCheck = verifyWebhookSignature({
        signature: validSig,
        timestamp: nowSec,
        rawBody: testPayload,
        secretKey: TEST_SECRET
    });
    assert.strictEqual(validCheck.valid, true, 'Valid signature should pass');

    // Expired timestamp check (> 300 seconds)
    const expiredTimestamp = (Math.floor(Date.now() / 1000) - 500).toString();
    const expiredSig = generateTestSignature({ timestamp: expiredTimestamp, rawBody: testPayload, secretKey: TEST_SECRET });
    const expiredCheck = verifyWebhookSignature({
        signature: expiredSig,
        timestamp: expiredTimestamp,
        rawBody: testPayload,
        secretKey: TEST_SECRET
    });
    assert.strictEqual(expiredCheck.valid, false, 'Expired timestamp must fail');
    console.log('✓ Signature verification & replay attack prevention verified');

    // 2. Order Creation & Split Logic
    console.log('\n[Test 2] Testing Order Creation with Cashfree Split Calculation...');
    const drop = db.prepare('SELECT * FROM FlashDrops WHERE QuantityLeft > 0 LIMIT 1').get();
    assert(drop, 'Should have a FlashDrop available');
    const initialStock = drop.QuantityLeft;

    const orderRouter = createOrderRouter(db, (req, res, next) => next());
    // Find POST /create layer
    const createLayer = orderRouter.stack.find(s => s.route && s.route.path === '/create' && s.route.methods.post);
    assert(createLayer, 'POST /create route should exist');

    const reqOrder = {
        body: {
            dropId: drop.Id,
            customerId: 'cust_sand_999',
            customerName: 'Priya Sharma',
            customerPhone: '9876543210',
            customerEmail: 'priya@example.com'
        }
    };
    const resOrder = createMockRes();

    // Call route handler (the last handler in stack)
    const orderHandler = createLayer.route.stack[createLayer.route.stack.length - 1].handle;
    await orderHandler(reqOrder, resOrder);

    assert.strictEqual(resOrder.statusCode, 201, 'Order creation should return 201');
    const orderData = resOrder.body;
    assert(orderData.orderId, 'Response should contain orderId');

    const testOrderId = orderData.orderId;
    const totalAmount = orderData.totalAmount;
    const commission = orderData.splitBreakdown.platformCommission;
    const merchantAmount = orderData.splitBreakdown.merchantAmount;

    assert.strictEqual(Number((commission + merchantAmount).toFixed(2)), totalAmount, 'Split amounts must sum to total');
    console.log(`✓ Order Created: ${testOrderId} | Total: ₹${totalAmount} (Platform: ₹${commission}, Merchant: ₹${merchantAmount})`);

    // Verify PENDING in DB
    const dbOrder = db.prepare('SELECT * FROM Orders WHERE OrderId = ?').get(testOrderId);
    assert.strictEqual(dbOrder.PaymentStatus, 'PENDING');
    assert.strictEqual(dbOrder.TotalAmount, totalAmount);

    // 3. Webhook Delivery Simulation (PAYMENT_SUCCESS_WEBHOOK)
    console.log('\n[Test 3] Simulating Cashfree Webhook Delivery...');
    const webhookRouter = createWebhookRouter(db);
    const webhookLayer = webhookRouter.stack.find(s => s.route && s.route.path === '/cashfree' && s.route.methods.post);
    assert(webhookLayer, 'POST /cashfree route should exist');

    const cfPaymentId = `cf_pay_${Date.now()}`;
    const webhookPayloadObj = {
        type: 'PAYMENT_SUCCESS_WEBHOOK',
        data: {
            order: {
                order_id: testOrderId,
                order_amount: totalAmount,
                order_currency: 'INR'
            },
            payment: {
                cf_payment_id: cfPaymentId,
                payment_status: 'SUCCESS',
                payment_amount: totalAmount,
                payment_currency: 'INR',
                payment_message: 'Simulation Payment Successful'
            }
        },
        event_time: new Date().toISOString()
    };
    const rawWebhookBody = JSON.stringify(webhookPayloadObj);
    const webhookTime = Math.floor(Date.now() / 1000).toString();
    const webhookSignature = generateTestSignature({
        timestamp: webhookTime,
        rawBody: rawWebhookBody,
        secretKey: TEST_SECRET
    });

    const reqWebhook = {
        headers: {
            'x-webhook-signature': webhookSignature,
            'x-webhook-timestamp': webhookTime
        },
        rawBody: rawWebhookBody,
        body: webhookPayloadObj
    };
    const resWebhook = createMockRes();

    // The route has [authMiddleware, routeHandler]
    const authMw = webhookLayer.route.stack[0].handle;
    const webhookHandler = webhookLayer.route.stack[1].handle;

    let authPassed = false;
    authMw(reqWebhook, resWebhook, () => { authPassed = true; });
    assert.strictEqual(authPassed, true, 'Webhook auth middleware should succeed');

    await webhookHandler(reqWebhook, resWebhook);
    assert.strictEqual(resWebhook.statusCode, 200, 'Webhook should return 200 OK');
    assert.strictEqual(resWebhook.body.status, 'SUCCESS');
    console.log('✓ Webhook successfully processed and returned 200 OK');

    // Verify DB State Transitions
    const paidOrder = db.prepare('SELECT * FROM Orders WHERE OrderId = ?').get(testOrderId);
    assert.strictEqual(paidOrder.PaymentStatus, 'PAID', 'Order status must be PAID');
    assert.strictEqual(paidOrder.PaymentId, cfPaymentId, 'CF Payment ID must be recorded');

    const updatedDrop = db.prepare('SELECT QuantityLeft FROM FlashDrops WHERE Id = ?').get(drop.Id);
    assert.strictEqual(updatedDrop.QuantityLeft, initialStock - 1, 'FlashDrop stock should decrement by 1');

    const splitRecord = db.prepare('SELECT * FROM OrderSplits WHERE OrderId = ?').get(testOrderId);
    assert.strictEqual(splitRecord.SettlementStatus, 'SCHEDULED', 'Split status must be SCHEDULED');
    console.log('✓ Database verified: Order PAID, Drop stock decremented, Split marked SCHEDULED');

    // 4. Idempotency Guard (Replaying Webhook)
    console.log('\n[Test 4] Testing Webhook Idempotency (Replaying same payment)...');
    const resReplay = createMockRes();
    await webhookHandler(reqWebhook, resReplay);
    assert.strictEqual(resReplay.statusCode, 200, 'Replayed webhook must return 200 OK');
    assert.strictEqual(resReplay.body.message, 'Event already processed', 'Should recognize duplicate event');

    const recheckedDrop = db.prepare('SELECT QuantityLeft FROM FlashDrops WHERE Id = ?').get(drop.Id);
    assert.strictEqual(recheckedDrop.QuantityLeft, initialStock - 1, 'Stock must NOT be decremented twice');
    console.log('✓ Idempotency verified: Replay ignored without duplicating state changes');

    // 5. Unauthorized Webhook Guard (Tampered Signature)
    console.log('\n[Test 5] Testing Unauthorized Webhook Signature Rejection...');
    const reqForged = {
        headers: {
            'x-webhook-signature': 'forged_fake_signature',
            'x-webhook-timestamp': webhookTime
        },
        rawBody: rawWebhookBody,
        body: webhookPayloadObj
    };
    const resForged = createMockRes();
    let forgedAuthPassed = false;
    authMw(reqForged, resForged, () => { forgedAuthPassed = true; });
    assert.strictEqual(forgedAuthPassed, false, 'Forged signature must not call next()');
    assert.strictEqual(resForged.statusCode, 401, 'Forged signature must return 401 Unauthorized');
    console.log('✓ Unauthorized webhook blocked with 401');

    console.log('\n======================================================');
    console.log('ALL IN-MEMORY CASHFREE SPLIT PAYMENT TESTS PASSED! 🚀');
    console.log('======================================================\n');
}

runMockTests().catch(err => {
    console.error('Test failed with error:', err);
    process.exit(1);
});
