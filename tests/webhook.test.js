const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { app, db } = require('../server');
const { generateTestSignature, verifyWebhookSignature } = require('../services/cashfree');

const TEST_SECRET = process.env.CASHFREE_SECRET_KEY || 'your_test_secret_key';

async function runTests() {
    console.log('--- STARTING CASHFREE SPLIT PAYMENTS & WEBHOOK TESTS ---');

    // Start server on 127.0.0.1 for testing
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    console.log(`Test server running at: ${baseUrl}`);

    try {
        // TEST 1: Unit Test - Signature Verification
        console.log('\n[Test 1] Signature Verification Unit Tests...');
        const nowSec = Math.floor(Date.now() / 1000).toString();
        const testPayload = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { test: true } });
        const validSig = generateTestSignature({ timestamp: nowSec, rawBody: testPayload, secretKey: TEST_SECRET });

        const validResult = verifyWebhookSignature({
            signature: validSig,
            timestamp: nowSec,
            rawBody: testPayload,
            secretKey: TEST_SECRET
        });
        assert.strictEqual(validResult.valid, true, 'Valid signature should pass');

        // Tampered payload
        const tamperedResult = verifyWebhookSignature({
            signature: validSig,
            timestamp: nowSec,
            rawBody: JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { test: false } }),
            secretKey: TEST_SECRET
        });
        assert.strictEqual(tamperedResult.valid, false, 'Tampered payload should fail signature');

        // Expired timestamp (e.g. 10 minutes ago)
        const expiredSec = (Math.floor(Date.now() / 1000) - 600).toString();
        const expiredSig = generateTestSignature({ timestamp: expiredSec, rawBody: testPayload, secretKey: TEST_SECRET });
        const expiredResult = verifyWebhookSignature({
            signature: expiredSig,
            timestamp: expiredSec,
            rawBody: testPayload,
            secretKey: TEST_SECRET
        });
        assert.strictEqual(expiredResult.valid, false, 'Expired timestamp should fail');
        console.log('✓ Signature verification unit tests passed');

        // TEST 2: Create Order with Split
        console.log('\n[Test 2] Order Creation with Split Calculation...');
        const drop = db.prepare('SELECT * FROM FlashDrops WHERE QuantityLeft > 0 LIMIT 1').get();
        assert(drop, 'Should have at least 1 FlashDrop in database');
        const initialStock = drop.QuantityLeft;

        const orderRes = await fetch(`${baseUrl}/api/orders/create`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-api-key': process.env.MOBILE_API_KEY
            },
            body: JSON.stringify({
                dropId: drop.Id,
                customerId: 'cust_test_101',
                customerName: 'Aarav Patel',
                customerPhone: '9876543210',
                customerEmail: 'aarav@example.com'
            })
        });

        const orderData = await orderRes.json();
        assert.strictEqual(orderRes.status, 201, 'Order creation should return 201');
        assert(orderData.orderId, 'Order should have orderId');

        const testOrderId = orderData.orderId;
        const totalAmount = orderData.totalAmount;
        const commission = orderData.splitBreakdown.platformCommission;
        const merchantShare = orderData.splitBreakdown.merchantAmount;

        assert.strictEqual(Number((commission + merchantShare).toFixed(2)), totalAmount, 'Split amounts must sum to total');
        console.log(`✓ Order created: ${testOrderId} | Total: ₹${totalAmount} (Platform: ₹${commission}, Merchant: ₹${merchantShare})`);

        // Check DB Order state
        const dbOrder = db.prepare('SELECT * FROM Orders WHERE OrderId = ?').get(testOrderId);
        assert.strictEqual(dbOrder.PaymentStatus, 'PENDING');

        // TEST 3: Cashfree Webhook Delivery (PAYMENT_SUCCESS_WEBHOOK)
        console.log('\n[Test 3] Simulating Cashfree PAYMENT_SUCCESS_WEBHOOK...');
        const cfPaymentId = `cf_pay_${Date.now()}`;
        const webhookPayload = JSON.stringify({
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
                    payment_message: 'Simulation Successful'
                }
            },
            event_time: new Date().toISOString()
        });

        const webhookTimestamp = Math.floor(Date.now() / 1000).toString();
        const webhookSignature = generateTestSignature({
            timestamp: webhookTimestamp,
            rawBody: webhookPayload,
            secretKey: TEST_SECRET
        });

        const webhookRes = await fetch(`${baseUrl}/api/webhooks/cashfree`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-webhook-signature': webhookSignature,
                'x-webhook-timestamp': webhookTimestamp
            },
            body: webhookPayload
        });

        const webhookData = await webhookRes.json();
        assert.strictEqual(webhookRes.status, 200, 'Webhook should return 200 OK');
        assert.strictEqual(webhookData.status, 'SUCCESS');
        console.log('✓ Webhook accepted with valid signature and responded 200 OK');

        // Verify DB updates
        const updatedOrder = db.prepare('SELECT * FROM Orders WHERE OrderId = ?').get(testOrderId);
        assert.strictEqual(updatedOrder.PaymentStatus, 'PAID', 'Order status should be PAID');
        assert.strictEqual(updatedOrder.PaymentId, cfPaymentId, 'PaymentId should match Cashfree cf_payment_id');

        const updatedDrop = db.prepare('SELECT QuantityLeft FROM FlashDrops WHERE Id = ?').get(drop.Id);
        assert.strictEqual(updatedDrop.QuantityLeft, initialStock - 1, 'Stock should have decremented by 1');

        const splitRecord = db.prepare('SELECT * FROM OrderSplits WHERE OrderId = ?').get(testOrderId);
        assert.strictEqual(splitRecord.SettlementStatus, 'SCHEDULED', 'Split status should be SCHEDULED');
        console.log('✓ Database updated atomically: Order marked PAID, Stock decremented, Split scheduled');

        // TEST 4: Idempotency Verification
        console.log('\n[Test 4] Testing Idempotency (Replaying same webhook payload)...');
        const replayRes = await fetch(`${baseUrl}/api/webhooks/cashfree`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-webhook-signature': webhookSignature,
                'x-webhook-timestamp': webhookTimestamp
            },
            body: webhookPayload
        });

        const replayData = await replayRes.json();
        assert.strictEqual(replayRes.status, 200, 'Replayed webhook should still return 200 OK');
        assert.strictEqual(replayData.message, 'Event already processed', 'Should recognize event as already processed');

        const recheckedDrop = db.prepare('SELECT QuantityLeft FROM FlashDrops WHERE Id = ?').get(drop.Id);
        assert.strictEqual(recheckedDrop.QuantityLeft, initialStock - 1, 'Stock must NOT be decremented twice!');
        console.log('✓ Idempotency verified: Duplicate webhook safely acknowledged without double decrementing stock');

        // TEST 5: Reject Invalid Webhook Signature
        console.log('\n[Test 5] Testing Unauthorized Webhook (Forged signature)...');
        const forgedRes = await fetch(`${baseUrl}/api/webhooks/cashfree`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-webhook-signature': 'invalid_forged_signature_xyz',
                'x-webhook-timestamp': webhookTimestamp
            },
            body: webhookPayload
        });
        assert.strictEqual(forgedRes.status, 401, 'Forged signature must be rejected with 401 Unauthorized');
        console.log('✓ Security verified: Unauthorized webhook request blocked');

        console.log('\n========================================');
        console.log('ALL CASHFREE SPLIT PAYMENT TESTS PASSED!');
        console.log('========================================\n');
    } finally {
        server.close();
    }
}

runTests().catch((err) => {
    console.error('Test failed with error:', err);
    process.exit(1);
});
