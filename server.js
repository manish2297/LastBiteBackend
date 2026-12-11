const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '.env') });
const express = require('express');
const cors = require('cors');
const { DatabaseSync } = require('node:sqlite');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

// Custom routes
const { createWebhookRouter } = require('./routes/webhookRoutes');
const { createOrderRouter } = require('./routes/orderRoutes');
const { createMerchantRouter } = require('./routes/merchantRoutes');

const app = express();
app.use(helmet());
app.use(cors());

// Parse JSON while capturing exact rawBody for Cashfree HMAC signature verification
app.use(express.json({
    limit: '1mb',
    verify: (req, res, buf) => {
        req.rawBody = buf.toString('utf8');
    }
}));

const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10000,
    message: { error: 'Too many requests, please try again later.' },
    standardHeaders: true,
    legacyHeaders: false,
});
app.use('/api/', apiLimiter);

// Mobile API authentication middleware
const verifyApiKey = (req, res, next) => {
    const apiKey = req.headers['x-api-key'];
    if (!apiKey || apiKey !== process.env.MOBILE_API_KEY) {
        return res.status(403).json({ error: 'Forbidden: Invalid or missing API Key' });
    }
    next();
};

const dbPath = path.resolve(__dirname, process.env.DB_FILE || 'lastbite.db');
const db = new DatabaseSync(dbPath);

// Initialize database tables
db.exec(`
    CREATE TABLE IF NOT EXISTS FlashDrops (
        Id INTEGER PRIMARY KEY AUTOINCREMENT,
        StoreName TEXT NOT NULL,
        Address TEXT,
        Latitude REAL,
        Longitude REAL,
        ItemTitle TEXT NOT NULL,
        OriginalPrice INTEGER,
        DiscountedPrice INTEGER,
        QuantityLeft INTEGER,
        Category TEXT,
        TargetTime TEXT,
        CreatedAt DATETIME DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS Merchants (
        Id INTEGER PRIMARY KEY AUTOINCREMENT,
        StoreName TEXT NOT NULL,
        CashfreeVendorId TEXT UNIQUE NOT NULL,
        CommissionRate REAL DEFAULT 0.15,
        CreatedAt DATETIME DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS Orders (
        OrderId TEXT PRIMARY KEY,
        CustomerId TEXT NOT NULL,
        DropId INTEGER NOT NULL,
        StoreName TEXT,
        VendorId TEXT,
        TotalAmount REAL NOT NULL,
        PlatformCommission REAL NOT NULL,
        MerchantAmount REAL NOT NULL,
        PaymentStatus TEXT DEFAULT 'PENDING',
        PaymentId TEXT,
        CreatedAt DATETIME DEFAULT (datetime('now', 'localtime')),
        UpdatedAt DATETIME DEFAULT (datetime('now', 'localtime')),
        FOREIGN KEY(DropId) REFERENCES FlashDrops(Id)
    );

    CREATE TABLE IF NOT EXISTS OrderSplits (
        Id INTEGER PRIMARY KEY AUTOINCREMENT,
        OrderId TEXT NOT NULL,
        VendorId TEXT NOT NULL,
        SplitAmount REAL NOT NULL,
        SplitPercentage REAL,
        SettlementStatus TEXT DEFAULT 'SCHEDULED',
        CreatedAt DATETIME DEFAULT (datetime('now', 'localtime')),
        FOREIGN KEY(OrderId) REFERENCES Orders(OrderId)
    );

    CREATE TABLE IF NOT EXISTS WebhookLogs (
        EventId TEXT PRIMARY KEY,
        EventType TEXT NOT NULL,
        Payload TEXT NOT NULL,
        ProcessedAt DATETIME DEFAULT (datetime('now', 'localtime'))
    );
`);
console.log(`Connected to SQLite database at: ${dbPath}`);

// Seed default demo merchant if none exists
try {
    const checkMerchant = db.prepare('SELECT COUNT(*) as count FROM Merchants').get();
    if (checkMerchant.count === 0) {
        const seedMerchant = db.prepare(`
            INSERT INTO Merchants (StoreName, CashfreeVendorId, CommissionRate)
            VALUES (?, ?, ?)
        `);
        seedMerchant.run('City Centre Bakehouse', 'vendor_bakehouse_001', 0.15);
        console.log('Seeded demo merchant: City Centre Bakehouse (Vendor ID: vendor_bakehouse_001)');
    }
} catch (seedErr) {
    console.error('Error seeding demo merchant:', seedErr);
}

// Drops endpoints
app.get('/api/drops', verifyApiKey, (req, res) => {
    try {
        const stmt = db.prepare(`
            SELECT * FROM FlashDrops 
            WHERE QuantityLeft > 0 AND (TargetTime IS NULL OR datetime(TargetTime) > datetime('now', 'localtime'))
            ORDER BY CreatedAt DESC
        `);
        const drops = stmt.all();
        res.status(200).json(drops);
    } catch (err) {
        console.error('Error fetching drops:', err);
        res.status(500).json({ error: 'Failed to fetch drops' });
    }
});

app.post('/api/drops', verifyApiKey, (req, res) => {
    const { storeName, address, latitude, longitude, itemTitle, originalPrice, discountedPrice, quantityLeft, category, targetTime } = req.body;
    try {
        const stmt = db.prepare(`
            INSERT INTO FlashDrops (StoreName, Address, Latitude, Longitude, ItemTitle, OriginalPrice, DiscountedPrice, QuantityLeft, Category, TargetTime)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const result = stmt.run(
            storeName,
            address || null,
            latitude || null,
            longitude || null,
            itemTitle,
            originalPrice ?? null,
            discountedPrice ?? null,
            quantityLeft ?? null,
            category || null,
            targetTime || null
        );
        res.status(201).json({ message: 'Success', id: Number(result.lastInsertRowid) });
    } catch (err) {
        console.error('Error publishing drop:', err);
        res.status(500).json({ error: 'Failed to publish drop' });
    }
});

app.patch('/api/drops/:id', verifyApiKey, (req, res) => {
    const { quantityLeft } = req.body;
    try {
        const stmt = db.prepare('UPDATE FlashDrops SET QuantityLeft = ? WHERE Id = ?');
        stmt.run(quantityLeft, req.params.id);
        res.status(200).json({ message: 'Stock updated', id: req.params.id, quantityLeft });
    } catch (err) {
        console.error('Error updating drop:', err);
        res.status(500).json({ error: 'Failed to update drop' });
    }
});

// Mount Order routes (Mobile API Key protected)
app.use('/api/orders', createOrderRouter(db, verifyApiKey));

// Mount Merchant routes (Mobile API Key protected)
app.use('/api/merchants', createMerchantRouter(db, verifyApiKey));

// Mount Webhook route (Cashfree signature verified)
app.use('/api/webhooks', createWebhookRouter(db));

// Health check
app.get('/health', (req, res) => {
    res.status(200).json({ status: 'healthy', timestamp: new Date().toISOString() });
});

const PORT = process.env.PORT || 3000;
if (process.env.NODE_ENV !== 'test') {
    app.listen(PORT, '0.0.0.0', () => console.log(`API running on Port ${PORT}`));
}

module.exports = { app, db };
