const express = require('express');
const { createSplitOrder } = require('../services/cashfree');

function createOrderRouter(db, verifyApiKey) {
    const router = express.Router();

    /**
     * Create an order with split settlement parameters and initialize Cashfree PG
     * POST /api/orders/create
     */
    router.post('/create', verifyApiKey, async (req, res) => {
        const { dropId, customerId, customerName, customerPhone, customerEmail } = req.body;

        if (!dropId || !customerId) {
            return res.status(400).json({ error: 'dropId and customerId are required' });
        }

        try {
            // 1. Fetch FlashDrop details
            const dropStmt = db.prepare('SELECT * FROM FlashDrops WHERE Id = ?');
            let drop = dropStmt.get(dropId);

            // If not found by numeric ID, check if drop details are provided in request body to sync
            if (!drop && req.body.storeName && req.body.discountedPrice) {
                const insertDrop = db.prepare(`
                    INSERT INTO FlashDrops (StoreName, ItemTitle, OriginalPrice, DiscountedPrice, QuantityLeft, Category)
                    VALUES (?, ?, ?, ?, ?, ?)
                `);
                const resInsert = insertDrop.run(
                    req.body.storeName,
                    req.body.itemTitle || 'Surplus Food Box',
                    req.body.originalPrice || req.body.discountedPrice * 2,
                    req.body.discountedPrice,
                    req.body.quantityLeft || 5,
                    req.body.category || 'Meals'
                );
                drop = dropStmt.get(Number(resInsert.lastInsertRowid));
            }

            if (!drop) {
                return res.status(404).json({ error: 'Flash drop item not found in database' });
            }

            if (drop.QuantityLeft <= 0) {
                return res.status(400).json({ error: 'Item is sold out' });
            }

            const totalAmount = Number(drop.DiscountedPrice);
            if (isNaN(totalAmount) || totalAmount <= 0) {
                return res.status(400).json({ error: 'Invalid drop price' });
            }

            // 2. Fetch Merchant vendor configuration
            let merchantStmt = db.prepare('SELECT * FROM Merchants WHERE StoreName = ?');
            let merchant = merchantStmt.get(drop.StoreName);

            // Default fallback if merchant vendor record not explicitly registered yet
            if (!merchant) {
                const defaultVendorId = `vendor_${drop.StoreName.toLowerCase().replace(/[^a-z0-9]/g, '_')}`;
                const insertMerchant = db.prepare(`
                    INSERT INTO Merchants (StoreName, CashfreeVendorId, CommissionRate)
                    VALUES (?, ?, 0.15)
                `);
                insertMerchant.run(drop.StoreName, defaultVendorId);
                merchant = {
                    StoreName: drop.StoreName,
                    CashfreeVendorId: defaultVendorId,
                    CommissionRate: 0.15
                };
            }

            // 3. Compute Split: Platform Commission vs Merchant Payout
            const commissionRate = merchant.CommissionRate || 0.15; // 15% platform fee
            const platformCommission = Number((totalAmount * commissionRate).toFixed(2));
            const merchantAmount = Number((totalAmount - platformCommission).toFixed(2));

            // Generate clean unique Order ID
            const orderId = `LB_${Date.now()}_${Math.floor(1000 + Math.random() * 9000)}`;

            // 4. Save Order and Split in Database with PENDING status
            db.exec('BEGIN');
            try {
                const insertOrderStmt = db.prepare(`
                    INSERT INTO Orders (OrderId, CustomerId, DropId, StoreName, VendorId, TotalAmount, PlatformCommission, MerchantAmount, PaymentStatus)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')
                `);
                insertOrderStmt.run(
                    orderId,
                    customerId,
                    drop.Id,
                    drop.StoreName,
                    merchant.CashfreeVendorId,
                    totalAmount,
                    platformCommission,
                    merchantAmount
                );

                const insertSplitStmt = db.prepare(`
                    INSERT INTO OrderSplits (OrderId, VendorId, SplitAmount, SplitPercentage, SettlementStatus)
                    VALUES (?, ?, ?, ?, 'SCHEDULED')
                `);
                insertSplitStmt.run(
                    orderId,
                    merchant.CashfreeVendorId,
                    merchantAmount,
                    Number(((1 - commissionRate) * 100).toFixed(2))
                );

                db.exec('COMMIT');
            } catch (dbErr) {
                db.exec('ROLLBACK');
                throw dbErr;
            }

            // 5. Call Cashfree PG API to create Order with order_splits
            let cashfreeOrder = null;
            try {
                cashfreeOrder = await createSplitOrder({
                    orderId,
                    orderAmount: totalAmount,
                    customer: {
                        id: customerId,
                        name: customerName,
                        phone: customerPhone,
                        email: customerEmail
                    },
                    vendorId: merchant.CashfreeVendorId,
                    merchantAmount
                });
            } catch (cfErr) {
                const cfErrorDetails = cfErr.response?.data || cfErr.message;
                console.warn('[Cashfree PG API Notice]:', cfErrorDetails);

                // If running in development with placeholder keys, return helpful development response
                return res.status(201).json({
                    message: 'Order created locally (Cashfree API requires valid sandbox keys for payment_session_id)',
                    orderId,
                    totalAmount,
                    splitBreakdown: {
                        platformCommission,
                        merchantAmount,
                        vendorId: merchant.CashfreeVendorId
                    },
                    cashfreeNotice: cfErrorDetails
                });
            }

            return res.status(201).json({
                message: 'Order created successfully',
                orderId,
                paymentSessionId: cashfreeOrder?.payment_session_id,
                totalAmount,
                splitBreakdown: {
                    platformCommission,
                    merchantAmount,
                    vendorId: merchant.CashfreeVendorId
                },
                cashfreeResponse: cashfreeOrder
            });
        } catch (err) {
            console.error('Error creating order:', err);
            return res.status(500).json({ error: 'Failed to create split payment order' });
        }
    });

    /**
     * Check order status and split details
     * GET /api/orders/:orderId
     */
    router.get('/:orderId', verifyApiKey, (req, res) => {
        try {
            const orderStmt = db.prepare('SELECT * FROM Orders WHERE OrderId = ?');
            const order = orderStmt.get(req.params.orderId);

            if (!order) {
                return res.status(404).json({ error: 'Order not found' });
            }

            const splitStmt = db.prepare('SELECT * FROM OrderSplits WHERE OrderId = ?');
            const splits = splitStmt.all();

            return res.status(200).json({
                order,
                splits
            });
        } catch (err) {
            console.error('Error fetching order:', err);
            return res.status(500).json({ error: 'Failed to fetch order details' });
        }
    });

    /**
     * Simulate Cashfree payment completion (for local development & demo testing)
     * POST /api/orders/:orderId/simulate-payment
     */
    router.post('/:orderId/simulate-payment', verifyApiKey, (req, res) => {
        const { orderId } = req.params;
        try {
            const orderStmt = db.prepare('SELECT * FROM Orders WHERE OrderId = ?');
            const order = orderStmt.get(orderId);

            if (!order) {
                return res.status(404).json({ error: 'Order not found' });
            }

            if (order.PaymentStatus === 'PAID') {
                return res.status(200).json({ message: 'Order already marked as PAID', order });
            }

            const simPaymentId = `cf_sim_${Date.now()}`;
            db.exec('BEGIN');
            try {
                // Update Order status
                const updateOrderStmt = db.prepare(`
                    UPDATE Orders 
                    SET PaymentStatus = 'PAID', PaymentId = ?, UpdatedAt = datetime('now', 'localtime')
                    WHERE OrderId = ?
                `);
                updateOrderStmt.run(simPaymentId, orderId);

                // Update Split status
                const updateSplitStmt = db.prepare(`
                    UPDATE OrderSplits 
                    SET SettlementStatus = 'SCHEDULED'
                    WHERE OrderId = ?
                `);
                updateSplitStmt.run(orderId);

                // Decrement FlashDrop stock
                if (order.DropId) {
                    const updateStockStmt = db.prepare(`
                        UPDATE FlashDrops 
                        SET QuantityLeft = MAX(0, QuantityLeft - 1)
                        WHERE Id = ?
                    `);
                    updateStockStmt.run(order.DropId);
                }

                // Log into WebhookLogs for idempotency audit
                const logStmt = db.prepare(`
                    INSERT INTO WebhookLogs (EventId, EventType, Payload)
                    VALUES (?, 'SIMULATED_PAYMENT_SUCCESS', ?)
                `);
                logStmt.run(simPaymentId, JSON.stringify({ orderId, simulated: true, amount: order.TotalAmount }));

                db.exec('COMMIT');

                const refreshedOrder = orderStmt.get(orderId);
                const splits = db.prepare('SELECT * FROM OrderSplits WHERE OrderId = ?').all();

                console.log(`[Order Simulation] Order ${orderId} marked PAID. Merchant: ₹${order.MerchantAmount}, Platform: ₹${order.PlatformCommission}`);
                return res.status(200).json({
                    message: 'Payment simulated successfully',
                    order: refreshedOrder,
                    splits
                });
            } catch (dbErr) {
                db.exec('ROLLBACK');
                throw dbErr;
            }
        } catch (err) {
            console.error('Error simulating payment:', err);
            return res.status(500).json({ error: 'Failed to simulate payment' });
        }
    });

    return router;
}

module.exports = { createOrderRouter };
