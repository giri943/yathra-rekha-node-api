const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const auth = require('../middleware/auth');
const DeletedItem = require('../models/DeletedItem');
const Trip = require('../models/Trip');
const Expense = require('../models/Expense');
const { serverError } = require('../utils/requestGuards');

const MODELS = { trip: Trip, expense: Expense };

const GONE = 'ഇത് ഇനി തിരികെ കൊണ്ടുവരാൻ കഴിയില്ല.';

// Puts back what a delete removed, with its own ids, as if never deleted.
// Asking twice is harmless: records already back are left as they are.
// Too late (kept for a day), never deleted, or another account's: 410 Gone,
// whose Malayalam message the app shows as it is (it reads a 404 as a wrong
// server address).
router.post('/:id', auth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(410).json({ message: GONE });
    }
    const item = await DeletedItem.findOne({ _id: req.params.id, userId: req.user.id }).lean();
    if (!item) return res.status(410).json({ message: GONE });

    const Model = MODELS[item.kind];
    const docs = item.docs.filter((doc) => doc && doc.userId === req.user.id);
    let restored = docs.length;
    try {
      await Model.collection.insertMany(docs, { ordered: false });
    } catch (error) {
      // Already back (an undo sent twice): count only the ones that were not.
      if (error.code !== 11000 && !(error.writeErrors || []).every((e) => e.code === 11000)) {
        throw error;
      }
      restored = error.result?.insertedCount ?? error.insertedCount ?? 0;
    }
    await DeletedItem.deleteOne({ _id: item._id });
    res.json({ message: 'തിരികെ കൊണ്ടുവന്നു', kind: item.kind, restored });
  } catch (error) {
    serverError(res, error, req);
  }
});

module.exports = router;
