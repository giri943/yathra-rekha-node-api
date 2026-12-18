const DeletedItem = require('../models/DeletedItem');

// Keeps what was just deleted, for the app's undo. Answers the id to undo
// with, or null when nothing could be kept: the delete has happened either
// way, and an undo that is not offered is better than a delete that fails.
async function keepForUndo(userId, kind, docs) {
  if (!docs || docs.length === 0) return null;
  try {
    const item = await DeletedItem.create({
      userId,
      kind,
      docs: docs.map((doc) => (typeof doc.toObject === 'function' ? doc.toObject() : doc))
    });
    return item._id.toString();
  } catch (error) {
    console.error('keepForUndo failed:', error.message);
    return null;
  }
}

module.exports = { keepForUndo };
