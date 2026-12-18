const mongoose = require('mongoose');

// A trip or expense just deleted, kept for a day so the app's "തിരികെ"
// (undo) can put it back exactly as it was, with its own id. Every record of
// one purchase goes in together (all shares of a shared can of fuel).
//
// The records are stored as they were in their own collection, ObjectIds and
// dates included, and inserted back as they are: no defaults or timestamps
// are applied a second time.
const DELETED_KINDS = ['trip', 'expense'];

const deletedItemSchema = new mongoose.Schema({
  userId: {
    type: String,
    required: true
  },
  kind: {
    type: String,
    required: true,
    enum: DELETED_KINDS
  },
  docs: {
    type: [mongoose.Schema.Types.Mixed],
    required: true
  },
  expiresAt: {
    type: Date,
    required: true,
    default: () => new Date(Date.now() + 24 * 60 * 60 * 1000)
  }
});

deletedItemSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('DeletedItem', deletedItemSchema);
module.exports.KINDS = DELETED_KINDS;
