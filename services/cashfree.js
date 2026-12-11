const crypto = require('crypto');
const axios = require('axios');

const CASHFREE_APP_ID = process.env.CASHFREE_APP_ID;
const CASHFREE_SECRET_KEY = process.env.CASHFREE_SECRET_KEY;
const CASHFREE_BASE_URL = process.env.CASHFREE_BASE_URL || 'https://sandbox.cashfree.com/pg';
const CASHFREE_API_VERSION = process.env.CASHFREE_API_VERSION || '2023-08-01';
const CASHFREE_NOTIFY_URL = process.env.CASHFREE_NOTIFY_URL;

/**
 * Verify Cashfree Webhook Signature (HMAC-SHA256)
 * @param {Object} params
 * @param {string} params.signature - The x-webhook-signature header value
 * @param {string} params.timestamp - The x-webhook-timestamp header value
 * @param {string} params.rawBody - Exact unparsed request body string
 * @param {string} [params.secretKey] - Cashfree secret key (defaults to env)
 * @param {number} [params.toleranceSeconds] - Max acceptable drift in seconds (default 300)
 * @returns {{ valid: boolean, error?: string }}
 */
function verifyWebhookSignature({ signature, timestamp, rawBody, secretKey = CASHFREE_SECRET_KEY, toleranceSeconds = 300 }) {
    if (!signature || !timestamp || !rawBody) {
        return { valid: false, error: 'Missing required signature, timestamp, or rawBody' };
    }

    if (!secretKey) {
        return { valid: false, error: 'Cashfree secret key not configured' };
    }

    // 1. Replay attack check: verify timestamp drift
    const nowEpoch = Math.floor(Date.now() / 1000);
    const webhookEpoch = timestamp.length > 10 ? Math.floor(Number(timestamp) / 1000) : Number(timestamp);

    if (isNaN(webhookEpoch)) {
        return { valid: false, error: 'Invalid timestamp format' };
    }

    if (Math.abs(nowEpoch - webhookEpoch) > toleranceSeconds) {
        return { valid: false, error: 'Webhook timestamp expired or outside tolerance window' };
    }

    // 2. Compute HMAC SHA-256 over (timestamp + rawBody)
    const payloadToSign = `${timestamp}${rawBody}`;
    const expectedSignature = crypto
        .createHmac('sha256', secretKey)
        .update(payloadToSign)
        .digest('base64');

    // 3. Constant-time comparison
    const sigBuffer = Buffer.from(signature, 'utf8');
    const expectedBuffer = Buffer.from(expectedSignature, 'utf8');

    if (sigBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(sigBuffer, expectedBuffer)) {
        return { valid: false, error: 'Signature mismatch' };
    }

    return { valid: true };
}

/**
 * Helper to generate signature (useful for internal testing & simulation)
 */
function generateTestSignature({ timestamp, rawBody, secretKey = CASHFREE_SECRET_KEY }) {
    return crypto
        .createHmac('sha256', secretKey)
        .update(`${timestamp}${rawBody}`)
        .digest('base64');
}

/**
 * Create a Cashfree Order with Easy Split definition
 * @param {Object} params
 * @param {string} params.orderId - Unique order ID
 * @param {number} params.orderAmount - Total order amount
 * @param {Object} params.customer - { id, phone, email, name }
 * @param {string} params.vendorId - Cashfree vendor ID for merchant
 * @param {number} params.merchantAmount - Amount to be routed to merchant
 * @param {string} [params.returnUrl]
 * @param {string} [params.notifyUrl]
 */
async function createSplitOrder({
    orderId,
    orderAmount,
    customer,
    vendorId,
    merchantAmount,
    returnUrl,
    notifyUrl = CASHFREE_NOTIFY_URL
}) {
    if (!CASHFREE_APP_ID || !CASHFREE_SECRET_KEY) {
        throw new Error('Cashfree credentials missing in environment variables.');
    }

    const payload = {
        order_id: orderId,
        order_amount: Number(orderAmount.toFixed(2)),
        order_currency: 'INR',
        customer_details: {
            customer_id: String(customer.id || customer.customerId),
            customer_phone: customer.phone || '9999999999',
            customer_email: customer.email || 'customer@lastbite.in',
            customer_name: customer.name || 'LastBite Customer'
        },
        order_meta: {
            return_url: returnUrl || `https://lastbite.in/order/status?order_id=${orderId}`,
            notify_url: notifyUrl
        },
        // Cashfree Easy Split definition:
        order_splits: [
            {
                vendor_id: vendorId,
                amount: Number(merchantAmount.toFixed(2))
            }
        ]
    };

    const response = await axios.post(`${CASHFREE_BASE_URL}/pg/orders`, payload, {
        headers: {
            'x-client-id': CASHFREE_APP_ID,
            'x-client-secret': CASHFREE_SECRET_KEY,
            'x-api-version': CASHFREE_API_VERSION,
            'Content-Type': 'application/json'
        }
    });

    return response.data;
}

module.exports = {
    verifyWebhookSignature,
    generateTestSignature,
    createSplitOrder
};
