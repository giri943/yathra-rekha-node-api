const mongoose = require('mongoose');

/// Costs of running the business other than driver salary.
///
/// Driver salary is recorded on the trip itself, because it is derived from
/// that trip's rate. Everything here is a standalone cost — fuel, repairs,
/// parts, tax, insurance — that has to be subtracted before "profit" means
/// anything real.
const EXPENSE_CATEGORIES = [
  'fuel',
  'maintenance',
  'spareParts',
  'insurance',
  'tax',
  'other'
];

const expenseSchema = new mongoose.Schema({
  category: {
    type: String,
    required: true,
    enum: EXPENSE_CATEGORIES
  },
  amount: {
    type: Number,
    required: true,
    min: 0
  },
  expenseDate: {
    type: Date,
    required: true
  },
  // Optional: some costs (an accountant's fee, say) belong to the business
  // rather than to one vehicle.
  vehicleId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Vehicle'
  },
  // Litres for fuel, so cost per litre stays reconstructable later.
  quantity: {
    type: Number,
    min: 0
  },
  odometer: {
    type: Number,
    min: 0
  },
  notes: {
    type: String,
    trim: true
  },
  // Fuel bought in a can and shared between vehicles is saved as one expense
  // per vehicle, an equal share each, so every vehicle's cost and profit stay
  // complete. The shares carry the same id here, so undo and delete in
  // Telegram treat them as the one purchase they were.
  splitGroup: {
    type: mongoose.Schema.Types.ObjectId,
    default: undefined
  },
  // The app's own id for this record, sent with every attempt to save it.
  // A phone that saved while offline sends it again when the connection
  // comes back, maybe after the first attempt had in fact reached here: the
  // second attempt then answers with the record already saved instead of
  // making a copy.
  clientRequestId: {
    type: String,
    trim: true,
    maxlength: 64
  },
  userId: {
    type: String,
    required: true
  }
}, {
  timestamps: true
});

// The dashboard always filters by owner and date range.
expenseSchema.index({ userId: 1, expenseDate: -1 });

// One record per app id per account (see clientRequestId). Only records that
// have one: everything saved before, or by Telegram, has none.
expenseSchema.index(
  { userId: 1, clientRequestId: 1 },
  { unique: true, partialFilterExpression: { clientRequestId: { $type: 'string' } } }
);

module.exports = mongoose.model('Expense', expenseSchema);
module.exports.CATEGORIES = EXPENSE_CATEGORIES;
