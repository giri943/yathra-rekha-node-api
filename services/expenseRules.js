// Which costs belong to a vehicle, and fuel bought in a can for several
// vehicles. One rule for the app (routes/expenses.js) and Telegram
// (services/telegram/entry.js).
//
//   fuel                          one vehicle, or a can shared between 2+
//   insurance, tax                always one vehicle
//   maintenance, spareParts,      one vehicle, or the business's own
//   other                         (tools, an accountant's fee)
//
// A shared can is saved as one expense per vehicle, an equal share each, so
// every vehicle's cost and profit stay complete. The shares carry one
// splitGroup id; deleting any of them deletes the whole can.

const mongoose = require('mongoose');
const Expense = require('../models/Expense');
const Vehicle = require('../models/Vehicle');

/** May be the business's rather than a vehicle's. */
const BUSINESS_COSTS = ['maintenance', 'spareParts', 'other'];

const NEEDS_VEHICLE = 'ഈ ചെലവ് ഏത് വാഹനത്തിന്റേതാണെന്ന് തിരഞ്ഞെടുക്കുക.';
const SHARE_NEEDS_TWO = 'കാനിലെ ഇന്ധനം വീതിക്കാൻ 2 വാഹനങ്ങളെങ്കിലും തിരഞ്ഞെടുക്കുക.';
const SHARE_FUEL_ONLY = 'ഇന്ധനം മാത്രമേ പല വാഹനങ്ങൾക്ക് വീതിക്കാനാവൂ.';
const NOT_YOUR_VEHICLE = 'ഈ വാഹനം കണ്ടെത്തിയില്ല.';

const money = (amount) => `₹${Math.round(Number(amount) || 0).toLocaleString('en-IN')}`;

/** An error message if [category] needs a vehicle and has none; else null. */
function vehicleRuleError(category, vehicleId) {
  if (vehicleId || BUSINESS_COSTS.includes(category)) return null;
  return NEEDS_VEHICLE;
}

/**
 * [amount] (and [litres]) in [count] equal shares that add up exactly: whole
 * rupees when the amount is whole (₹4,000 → 1,334 + 1,333 + 1,333), else
 * paise; litres to 0.01. The first vehicles take the odd rupee.
 */
function splitShares(amount, litres, count) {
  const split = (total, unit) => {
    const units = Math.round(total / unit);
    const base = Math.floor(units / count);
    const extra = units - base * count;
    return Array.from({ length: count }, (_, i) => Math.round((base + (i < extra ? 1 : 0)) * unit * 100) / 100);
  };
  const amounts = split(amount, Number.isInteger(amount) ? 1 : 0.01);
  const quantities = litres ? split(litres, 0.01) : Array(count).fill(null);
  return amounts.map((a, i) => ({ amount: a, litres: quantities[i] }));
}

/** The note every share of a can carries. */
const shareNote = (amount, count) =>
  `🛢️ കാനിൽ വാങ്ങിയ ഇന്ധനം: ആകെ ${money(amount)}, ${count} വാഹനങ്ങൾക്ക് തുല്യമായി`;

/**
 * Saves fuel shared between [vehicleIds] (this user's, 2 or more, each once)
 * as one expense per vehicle. Returns { expenses } or { error }.
 */
async function saveSharedFuel({ userId, amount, quantity, expenseDate, vehicleIds, notes, clientRequestId }) {
  const unique = [...new Set((vehicleIds || []).map(String))];
  if (unique.length < 2) return { error: SHARE_NEEDS_TWO };
  if (!unique.every((id) => mongoose.isValidObjectId(id))) return { error: NOT_YOUR_VEHICLE };
  const owned = await Vehicle.countDocuments({ _id: { $in: unique }, userId });
  if (owned !== unique.length) return { error: NOT_YOUR_VEHICLE };
  if (!(Number(amount) > 0)) return { error: 'തുക പൂജ്യത്തിൽ കൂടുതലായിരിക്കണം' };

  const splitGroup = new mongoose.Types.ObjectId();
  const note = [shareNote(amount, unique.length), notes].filter(Boolean).join('\n');
  const shares = splitShares(Number(amount), Number(quantity) > 0 ? Number(quantity) : null, unique.length);
  const expenses = await Expense.insertMany(shares.map((share, i) => ({
    category: 'fuel',
    amount: share.amount,
    expenseDate,
    vehicleId: unique[i],
    ...(share.litres ? { quantity: share.litres } : {}),
    notes: note,
    splitGroup,
    // The app's id goes on the first share only: one id names one record.
    ...(i === 0 && clientRequestId ? { clientRequestId } : {}),
    userId
  })));
  return { expenses };
}

/** The filter for an expense: a shared can's every share, else just it. */
const sameExpense = (expense, userId) => (expense.splitGroup
  ? { userId, splitGroup: expense.splitGroup }
  : { _id: expense._id, userId });

module.exports = {
  BUSINESS_COSTS,
  SHARE_FUEL_ONLY,
  vehicleRuleError,
  splitShares,
  shareNote,
  saveSharedFuel,
  sameExpense
};
