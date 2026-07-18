const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  code:        { type: String, required: true, unique: true },
  accessToken: { type: String, required: true },
  createdAt:   { type: Date,   default: Date.now, expires: 300 }, // auto-delete after 5 min
});

module.exports = mongoose.model('OAuthHandoff', schema);
