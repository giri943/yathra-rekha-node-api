const express = require('express');
const {
  serverError, pageAndLimit, withoutProtected, clientRequestIdOf, foreignReference
} = require('../utils/requestGuards');
const router = express.Router();
const Expense = require('../models/Expense');
const Vehicle = require('../models/Vehicle');
const auth = require('../middleware/auth');
const { queryFrom, containsRegex, vehicleIdsMatching } = require('../utils/search');
const rules = require('../services/expenseRules');
const { keepForUndo } = require('../services/undo');

// List expenses, newest first, optionally scoped to a month or a vehicle.
router.get('/', auth, async (req, res) => {
  try {
    const filter = { userId: req.user.id };

    if (req.query.category) filter.category = req.query.category;
    if (req.query.vehicleId) filter.vehicleId = req.query.vehicleId;

    if (req.query.startDate || req.query.endDate) {
      filter.expenseDate = {};
      if (req.query.startDate) {
        filter.expenseDate.$gte = new Date(req.query.startDate);
      }
      if (req.query.endDate) {
        const end = new Date(req.query.endDate);
        end.setHours(23, 59, 59, 999);
        filter.expenseDate.$lte = end;
      }
    }

    // Free-text search over notes and vehicle number. Category names are in
    // Malayalam on the phone and stored as keys here, so the app matches the
    // label itself and sends the keys it hit as `categories`.
    const q = queryFrom(req);
    if (q) {
      const categories = String(req.query.categories || '')
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean);
      filter.$or = [
        { notes: containsRegex(q) },
        { vehicleId: { $in: await vehicleIdsMatching(Vehicle, req.user.id, q) } },
        ...(categories.length ? [{ category: { $in: categories } }] : []),
      ];
    }

    const { page, limit } = pageAndLimit(req.query, 50);

    const [expenses, total, sums] = await Promise.all([
      Expense.find(filter)
        // Names only. The app reads the number and short name; looking up the
        // vehicle's type as well was one more database round trip.
        .populate({
          path: 'vehicleId',
          select: 'vehicleNumber shortName model',
          options: { excludeClassification: true },
        })
        .sort({ expenseDate: -1, createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Expense.countDocuments(filter),
      // The total of everything matched, not just this page, so a paged
      // list can still show an honest figure.
      Expense.aggregate([{ $match: filter }, { $group: { _id: null, amount: { $sum: '$amount' } } }])
    ]);

    res.json({
      expenses,
      totalAmount: sums[0]?.amount || 0,
      pagination: {
        page,
        limit,
        total,
        hasNext: page * limit < total
      }
    });
  } catch (error) {
    serverError(res, error, req);
  }
});

router.post('/', auth, async (req, res) => {
  try {
    const data = { ...withoutProtected(req.body), userId: req.user.id };
    // Ids are the server's to give.
    delete data.splitGroup;

    // Sent again (saved offline, or the answer to the first attempt never
    // arrived): the expense already saved is the answer.
    const clientRequestId = clientRequestIdOf(req.body);
    delete data.clientRequestId;

    // Fuel bought in a can for several vehicles: one expense per vehicle,
    // equal shares (services/expenseRules.js). Answers with the first share
    // and how many there are.
    const shareIds = data.shareVehicleIds;
    delete data.shareVehicleIds;
    if (Array.isArray(shareIds)) {
      if (clientRequestId) {
        const already = await alreadySaved(req.user.id, clientRequestId);
        if (already) return res.status(200).json(already);
      }
      if (data.category !== 'fuel') return res.status(400).json({ message: rules.SHARE_FUEL_ONLY });
      const result = await rules.saveSharedFuel({
        userId: req.user.id,
        amount: data.amount,
        quantity: data.quantity,
        expenseDate: data.expenseDate,
        vehicleIds: shareIds,
        notes: data.notes,
        clientRequestId
      });
      if (result.error) return res.status(400).json({ message: result.error });
      const first = await Expense.findById(result.expenses[0]._id)
        .populate('vehicleId', 'vehicleNumber shortName model').lean();
      return res.status(201).json({ ...first, sharedBetween: result.expenses.length });
    }

    // An empty string from the form is not a valid ObjectId; drop it so the
    // expense is simply recorded against no particular vehicle.
    if (!data.vehicleId) delete data.vehicleId;
    const ruleError = rules.vehicleRuleError(data.category, data.vehicleId);

    // Sent before, and the vehicle his: looked up together, in one round trip.
    const [already, foreign] = await Promise.all([
      clientRequestId ? alreadySaved(req.user.id, clientRequestId) : null,
      ruleError ? null : foreignReference(req.user.id, [[Vehicle, data.vehicleId]]),
    ]);
    if (already) return res.status(200).json(already);
    if (ruleError) return res.status(400).json({ message: ruleError });
    if (foreign) return res.status(400).json({ message: foreign });

    if (clientRequestId) data.clientRequestId = clientRequestId;
    let saved;
    try {
      saved = await new Expense(data).save();
    } catch (error) {
      // The same app id saved by a request running alongside this one.
      if (error.code === 11000 && clientRequestId) {
        const again = await alreadySaved(req.user.id, clientRequestId);
        if (again) return res.status(200).json(again);
      }
      throw error;
    }

    // Filled in without reading the expense back, and without the vehicle's
    // type: each was one more round trip to the database.
    await saved.populate({
      path: 'vehicleId',
      select: 'vehicleNumber shortName model',
      options: { excludeClassification: true },
    });
    res.status(201).json(saved);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

/**
 * The expense this account already saved under [clientRequestId], as a save
 * answers it (a shared can: its first share, and how many shares), or null.
 */
async function alreadySaved(userId, clientRequestId) {
  const expense = await Expense.findOne({ userId, clientRequestId })
    .populate('vehicleId', 'vehicleNumber shortName model').lean();
  if (!expense) return null;
  if (!expense.splitGroup) return expense;
  const sharedBetween = await Expense.countDocuments({ userId, splitGroup: expense.splitGroup });
  return { ...expense, sharedBetween };
}

router.put('/:id', auth, async (req, res) => {
  try {
    // Without this, a body with "userId" moved the expense into another
    // account (and $set/$unset keys reached MongoDB as operators).
    const data = withoutProtected(req.body);
    delete data.splitGroup;
    delete data.clientRequestId;
    delete data.shareVehicleIds;
    // Only a vehicleId that was sent changes the vehicle: an edit leaving it
    // out used to clear it.
    if ('vehicleId' in data && !data.vehicleId) data.vehicleId = null;

    // The vehicle rule, on the expense as it will be after this edit.
    const current = await Expense.findOne({ _id: req.params.id, userId: req.user.id })
      .select('category vehicleId').lean().catch(() => null);
    if (current) {
      const ruleError = rules.vehicleRuleError(
        data.category || current.category,
        'vehicleId' in data ? data.vehicleId : current.vehicleId
      );
      if (ruleError) return res.status(400).json({ message: ruleError });
    }

    const foreign = await foreignReference(req.user.id, [[Vehicle, data.vehicleId]]);
    if (foreign) return res.status(400).json({ message: foreign });

    const expense = await Expense.findOneAndUpdate(
      { _id: req.params.id, userId: req.user.id },
      data,
      { returnDocument: 'after', runValidators: true }
    ).populate('vehicleId', 'vehicleNumber shortName model');

    if (!expense) {
      return res.status(404).json({ message: 'ചെലവ് കണ്ടെത്തിയില്ല' });
    }
    res.json(expense);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// Deleting one share of a shared can deletes the whole can: the shares are
// one purchase. Answers how many were removed.
router.delete('/:id', auth, async (req, res) => {
  try {
    const expense = await Expense.findOne({ _id: req.params.id, userId: req.user.id })
      .select('splitGroup').lean();
    if (!expense) {
      return res.status(404).json({ message: 'ചെലവ് കണ്ടെത്തിയില്ല' });
    }
    // Every share of the purchase, kept for a day for the app's undo, then
    // exactly those deleted.
    const docs = await Expense.find(rules.sameExpense(expense, req.user.id)).lean();
    const result = await Expense.deleteMany({
      _id: { $in: docs.map((doc) => doc._id) },
      userId: req.user.id
    });
    const undoId = await keepForUndo(req.user.id, 'expense', docs);
    res.json({
      message: 'ചെലവ് നീക്കം ചെയ്തു',
      deleted: result.deletedCount,
      ...(undoId ? { undoId } : {})
    });
  } catch (error) {
    serverError(res, error, req);
  }
});

module.exports = router;
