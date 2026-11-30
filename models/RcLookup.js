const mongoose = require('mongoose');

// One paid RC lookup (API Sathi, vehicle-rc-v1): when, for which number, how
// it went, and API Sathi's call id, which their support asks for. No owner
// name, address or phone is kept: the app needs only the vehicle's dates.
const rcLookupSchema = new mongoose.Schema({
  userId: { type: String, required: true },
  vehicleId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vehicle', default: null },
  rcNumber: { type: String, required: true },
  // Where it was asked from: the add-vehicle form, a vehicle's refresh
  // button in the app, or Telegram.
  source: { type: String, enum: ['form', 'refresh', 'telegram'], required: true },
  // found / notFound / invalid / multiple, or API Sathi's error code
  // (INSUFFICIENT_BALANCE, VENDOR_ERROR, TIMEOUT...).
  outcome: { type: String, required: true },
  httpStatus: { type: Number, default: null },
  callId: { type: String, default: null },
  sandbox: { type: Boolean, default: false },
  // Which of the four dates the record carried, e.g. ["insuranceExpiry"].
  datesFound: { type: [String], default: [] }
}, {
  timestamps: true
});

// The daily cap counts a user's lookups today.
rcLookupSchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.model('RcLookup', rcLookupSchema);
