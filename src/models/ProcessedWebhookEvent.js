const mongoose = require('mongoose');

// Stores processed Stripe event IDs to prevent duplicate handling on webhook retries.
// The TTL index automatically removes records after 30 days.
const processedWebhookEventSchema = new mongoose.Schema({
  eventId: { type: String, required: true, unique: true },
  type:    { type: String, required: true },
  processedAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 30 } // 30-day TTL
}, { timestamps: false });

module.exports = mongoose.models.ProcessedWebhookEvent
  || mongoose.model('ProcessedWebhookEvent', processedWebhookEventSchema);
