const express = require('express');
const { cashfreeWebhookAuth } = require('../middleware/webhookAuth');

function createWebhookRouter(db) {
    const router = express.Router();

    /**
     * Cashfree Webhook Listener Endpoint
     * POST /api/webhooks/cashfree
     */
    router.post('/cashfree', cashfreeWebhookAuth, (req, res) => {
        const payload = req.body;
        const eventType = payload.type || payload.event;
        const eventData = payload.data || {};

        const orderInfo = eventData.order || {};
        const paymentInfo = eventData.payment || {};

        const orderId = orderInfo.order_id || payload.order_id;
        const paymentId = String(paymentInfo.cf_payment_id || payload.cf_payment_id || orderId);

        console.log(`[Cashfree Webhook] Received event: ${eventType} for Order: ${orderId}, PaymentId: ${paymentId}`);

        try {
            // 1. Idempotency Check: Has this specific payment or event already been processed?
            const checkStmt = db.prepare('SELECT EventId FROM WebhookLogs WHERE EventId = ?');
            const existingLog = checkStmt.get(paymentId);

            if (existingLog) {
                console.log(`[Cashfree Webhook] Event ${paymentId} already processed. Returning 200.`);
                return res.status(200).json({ message: 'Event already processed' });
            }

            // 2. Route event to corresponding business logic
            switch (eventType) {
                case 'PAYMENT_SUCCESS_WEBHOOK':
                case 'ORDER_PAID_SUCCESS': {
                    handlePaymentSuccess(db, orderId, paymentId, eventType, req.rawBody);
                    break;
                }

                case 'PAYMENT_FAILED_WEBHOOK':
                case 'PAYMENT_USER_DROPPED_WEBHOOK': {
                    handlePaymentFailure(db, orderId, paymentId, eventType, req.rawBody);
                    break;
                }

                case 'SPLIT_SETTLEMENT_SUCCESS':
                case 'TRANSFER_SUCCESS': {
                    handleSplitSettlement(db, orderId, paymentId, eventType, req.rawBody);
                    break;
                }

                default: {
                    console.log(`[Cashfree Webhook] Informational/Unhandled event received: ${eventType}`);
                    // Record in WebhookLogs so we maintain an audit trail
                    const logStmt = db.prepare('INSERT OR IGNORE INTO WebhookLogs (EventId, EventType, Payload) VALUES (?, ?, ?)');
                    logStmt.run(paymentId, eventType || 'UNKNOWN', req.rawBody);
                    break;
                }
            }

            // Always acknowledge Cashfree promptly with 200 OK
            return res.status(200).json({ status: 'SUCCESS', message: 'Webhook processed successfully' });
        } catch (err) {
            console.error(`[Cashfree Webhook] Error processing event ${eventType}:`, err);
            // Return 500 so Cashfree will retry later if it was a transient database error
            return res.status(500).json({ error: 'Failed to process webhook event' });
        }
    });

    return router;
}

/**
 * Handle successful payment and reconcile order, inventory, and merchant split
 */
function handlePaymentSuccess(db, orderId, paymentId, eventType, rawPayload) {
    if (!orderId) {
        throw new Error('Order ID is missing from payment success webhook payload.');
    }

    const orderStmt = db.prepare('SELECT * FROM Orders WHERE OrderId = ?');
    const order = orderStmt.get(orderId);

    if (!order) {
        console.warn(`[Cashfree Webhook] Warning: Order ${orderId} not found in database.`);
        // Record event in logs so we don't block
        const logStmt = db.prepare('INSERT OR IGNORE INTO WebhookLogs (EventId, EventType, Payload) VALUES (?, ?, ?)');
        logStmt.run(paymentId, eventType, rawPayload);
        return;
    }

    if (order.PaymentStatus === 'PAID') {
        console.log(`[Cashfree Webhook] Order ${orderId} already marked as PAID.`);
        return;
    }

    // Begin atomic SQLite transaction
    db.exec('BEGIN');
    try {
        // 1. Update Order status to PAID
        const updateOrderStmt = db.prepare(`
            UPDATE Orders 
            SET PaymentStatus = 'PAID', PaymentId = ?, UpdatedAt = datetime('now', 'localtime')
            WHERE OrderId = ?
        `);
        updateOrderStmt.run(paymentId, orderId);

        // 2. Mark merchant splits as SCHEDULED (for settlement by Cashfree)
        const updateSplitStmt = db.prepare(`
            UPDATE OrderSplits 
            SET SettlementStatus = 'SCHEDULED'
            WHERE OrderId = ?
        `);
        updateSplitStmt.run(orderId);

        // 3. Decrement FlashDrop stock
        if (order.DropId) {
            const updateDropStmt = db.prepare(`
                UPDATE FlashDrops 
                SET QuantityLeft = MAX(0, QuantityLeft - 1)
                WHERE Id = ?
            `);
            updateDropStmt.run(order.DropId);
        }

        // 4. Save to WebhookLogs for idempotency
        const logStmt = db.prepare(`
            INSERT INTO WebhookLogs (EventId, EventType, Payload)
            VALUES (?, ?, ?)
        `);
        logStmt.run(paymentId, eventType, rawPayload);

        db.exec('COMMIT');
        console.log(`[Cashfree Webhook] Successfully processed PAID status for Order: ${orderId}, Merchant share: ₹${order.MerchantAmount}, Platform fee: ₹${order.PlatformCommission}`);
    } catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }
}

/**
 * Handle payment failure
 */
function handlePaymentFailure(db, orderId, paymentId, eventType, rawPayload) {
    db.exec('BEGIN');
    try {
        if (orderId) {
            const updateOrderStmt = db.prepare(`
                UPDATE Orders 
                SET PaymentStatus = 'FAILED', UpdatedAt = datetime('now', 'localtime')
                WHERE OrderId = ? AND PaymentStatus = 'PENDING'
            `);
            updateOrderStmt.run(orderId);
        }

        const logStmt = db.prepare(`
            INSERT OR IGNORE INTO WebhookLogs (EventId, EventType, Payload)
            VALUES (?, ?, ?)
        `);
        logStmt.run(paymentId, eventType, rawPayload);

        db.exec('COMMIT');
        console.log(`[Cashfree Webhook] Marked Order ${orderId} as FAILED.`);
    } catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }
}

/**
 * Handle split settlement confirmation from Cashfree
 */
function handleSplitSettlement(db, orderId, paymentId, eventType, rawPayload) {
    db.exec('BEGIN');
    try {
        if (orderId) {
            const updateSplitStmt = db.prepare(`
                UPDATE OrderSplits 
                SET SettlementStatus = 'SETTLED'
                WHERE OrderId = ?
            `);
            updateSplitStmt.run(orderId);
        }

        const logStmt = db.prepare(`
            INSERT OR IGNORE INTO WebhookLogs (EventId, EventType, Payload)
            VALUES (?, ?, ?)
        `);
        logStmt.run(paymentId, eventType, rawPayload);

        db.exec('COMMIT');
        console.log(`[Cashfree Webhook] Split settlement completed for Order: ${orderId}`);
    } catch (err) {
        db.exec('ROLLBACK');
        throw err;
    }
}

module.exports = { createWebhookRouter };
