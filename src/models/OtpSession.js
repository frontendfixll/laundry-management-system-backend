const mongoose = require('mongoose');

const otpSessionSchema = new mongoose.Schema({
  phone: { type: String, required: true, index: true },
  code:  { type: String, required: true },
  expiresAt: { type: Date, required: true }
});

// MongoDB TTL index auto-deletes expired sessions
otpSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('OtpSession', otpSessionSchema);
