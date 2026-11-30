const mongoose = require('mongoose');

// A Telegram chat that receives this account's messages: the owner's, and
// anyone he added (his son). Made only from a one-time code issued to the
// signed-in app (TelegramLinkCode), so nobody can attach themselves.
const telegramLinkSchema = new mongoose.Schema({
  userId: {
    type: String,
    required: true,
    index: true
  },
  // One chat belongs to one account: linking it again moves it.
  chatId: {
    type: Number,
    required: true,
    unique: true
  },
  // The Telegram name, so the app can show who is linked.
  name: {
    type: String,
    trim: true,
    default: ''
  },
  // A document renewal started from a "പുതുക്കി" button, waiting for its new
  // date (then for "yes"). The nonce ties the confirm buttons to this one
  // renewal, so an old message's buttons can't apply a newer date.
  pending: {
    type: {
      _id: false,
      vehicleId: mongoose.Schema.Types.ObjectId,
      field: String,
      date: Date,
      nonce: String,
      expiresAt: Date
    },
    default: null
  },
  // A trip, expense or search being entered step by step (services/telegram/
  // entry.js): { kind, step, data, nonce, expiresAt, promptId }. Kept here,
  // not in memory, so a server restart or sleep mid-entry loses nothing. The
  // nonce ties buttons to this one entry, so an old message's buttons can't
  // act on a newer one.
  flow: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  }
}, {
  timestamps: true
});

module.exports = mongoose.model('TelegramLink', telegramLinkSchema);
