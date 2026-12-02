const mongoose = require('mongoose');

// The latest RC (VAHAN) record an account fetched for a vehicle number: the
// whole reply from API Sathi, kept so the app can show it (owner, RTO,
// insurer, chassis...) and so the next lookup can be skipped while it is
// still current (see services/rcLookup.js: a fresh paid lookup only once one
// of its document dates has passed).
//
// One per account and number, replaced by each new lookup. Never shared
// between accounts: it holds the owner's name and address. Mobile numbers,
// phones and e-mails are removed before saving. Deleted with the vehicle and
// with the account.
const rcRecordSchema = new mongoose.Schema({
  userId: { type: String, required: true },
  rcNumber: { type: String, required: true }, // "KL01AK7200"
  data: { type: mongoose.Schema.Types.Mixed, required: true },
  fetchedAt: { type: Date, required: true },
  callId: { type: String, default: null }
}, {
  timestamps: true
});

rcRecordSchema.index({ userId: 1, rcNumber: 1 }, { unique: true });

module.exports = mongoose.model('RcRecord', rcRecordSchema);
