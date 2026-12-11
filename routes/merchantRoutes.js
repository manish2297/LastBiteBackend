const express = require('express');

function createMerchantRouter(db, verifyApiKey) {
    const router = express.Router();

    /**
     * List all merchants and their Cashfree split configuration
     * GET /api/merchants
     */
    router.get('/', verifyApiKey, (req, res) => {
        try {
            const stmt = db.prepare('SELECT * FROM Merchants ORDER BY CreatedAt DESC');
            const merchants = stmt.all();
            res.status(200).json(merchants);
        } catch (err) {
            console.error('Error fetching merchants:', err);
            res.status(500).json({ error: 'Failed to fetch merchants' });
        }
    });

    /**
     * Register or update a merchant's Cashfree vendor ID and commission rate
     * POST /api/merchants
     */
    router.post('/', verifyApiKey, (req, res) => {
        const { storeName, cashfreeVendorId, commissionRate } = req.body;

        if (!storeName || !cashfreeVendorId) {
            return res.status(400).json({ error: 'storeName and cashfreeVendorId are required' });
        }

        try {
            const rate = typeof commissionRate === 'number' ? commissionRate : 0.15;
            const stmt = db.prepare(`
                INSERT INTO Merchants (StoreName, CashfreeVendorId, CommissionRate)
                VALUES (?, ?, ?)
                ON CONFLICT(CashfreeVendorId) DO UPDATE SET
                    StoreName = excluded.StoreName,
                    CommissionRate = excluded.CommissionRate
            `);
            stmt.run(storeName, cashfreeVendorId, rate);

            res.status(201).json({
                message: 'Merchant registered successfully for split payments',
                storeName,
                cashfreeVendorId,
                commissionRate: rate
            });
        } catch (err) {
            console.error('Error saving merchant:', err);
            res.status(500).json({ error: 'Failed to save merchant' });
        }
    });

    return router;
}

module.exports = { createMerchantRouter };
