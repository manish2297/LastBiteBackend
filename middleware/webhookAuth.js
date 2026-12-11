const { verifyWebhookSignature } = require('../services/cashfree');

/**
 * Express middleware to authenticate incoming Cashfree webhooks
 */
function cashfreeWebhookAuth(req, res, next) {
    const signature = req.headers['x-webhook-signature'];
    const timestamp = req.headers['x-webhook-timestamp'];
    const rawBody = req.rawBody;

    if (!signature || !timestamp) {
        return res.status(400).json({
            error: 'Missing required headers: x-webhook-signature and x-webhook-timestamp'
        });
    }

    if (!rawBody) {
        return res.status(400).json({
            error: 'Missing raw request body. Ensure express.json() rawBody capture is enabled.'
        });
    }

    const verification = verifyWebhookSignature({
        signature,
        timestamp,
        rawBody
    });

    if (!verification.valid) {
        console.warn(`[Cashfree Webhook] Verification failed: ${verification.error}`);
        return res.status(401).json({ error: `Unauthorized webhook: ${verification.error}` });
    }

    next();
}

module.exports = { cashfreeWebhookAuth };
