const mongoose = require('mongoose');

// A sign-in token cancelled by logging out. Tokens are not stored anywhere,
// so one is named by its account and the second it was issued
// ("<userId>:<iat>"), which works for tokens issued before logout existed.
// Each entry deletes itself when the token would have expired anyway.
const revokedTokenSchema = new mongoose.Schema({
  key: {
    type: String,
    required: true,
    unique: true
  },
  expiresAt: {
    type: Date,
    required: true
  }
});

revokedTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('RevokedToken', revokedTokenSchema);
