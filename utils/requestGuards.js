// Small checks the routes share. See test/security.test.js.

const mongoose = require('mongoose');

/** The most rows one page may ask for; the app's largest request is 1000. */
const MAX_LIMIT = 1000;

/**
 * page and limit from the query string, kept sane: page from 1, limit from 1
 * to MAX_LIMIT. "limit=99999999" used to load a whole collection at once, and
 * "page=0" made a negative skip that failed the request.
 */
function pageAndLimit(query, defaultLimit) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(query.limit, 10) || defaultLimit));
  return { page, limit, offset: (page - 1) * limit };
}

/** A single query-string value as text; repeated or odd values become ''. */
const queryText = (value) => (typeof value === 'string' ? value : '');

/** Fields a client may never set or change on a record. */
const PROTECTED_FIELDS = ['_id', 'id', 'userId', '__v', 'createdAt', 'updatedAt'];

/** A copy of [body] without the fields only the server sets. */
/**
 * The app's id for a record it is saving (see clientRequestId on the
 * models), or undefined when none was sent or it is not a sensible one.
 */
function clientRequestIdOf(body) {
  const id = body && body.clientRequestId;
  if (typeof id !== 'string') return undefined;
  const trimmed = id.trim();
  return trimmed.length > 0 && trimmed.length <= 64 ? trimmed : undefined;
}

function withoutProtected(body) {
  const copy = { ...(body || {}) };
  for (const key of PROTECTED_FIELDS) delete copy[key];
  return copy;
}

const NOT_YOURS = 'തിരഞ്ഞെടുത്ത വാഹനം/കരാർ കണ്ടെത്തിയില്ല. വീണ്ടും തിരഞ്ഞെടുക്കുക.';

/**
 * Checks that every record a request points at belongs to [userId].
 *
 * Trips, contracts and expenses keep a vehicleId or contractId, and lists
 * populate them. Pointing one at ANOTHER account's vehicle or contract would
 * then show that account's vehicle number, dates and rates. [refs] maps a
 * Model to the id given (null/undefined/'' means "none given", which is fine).
 * Returns an error message, or null when all are this user's.
 */
async function foreignReference(userId, refs) {
  const given = refs.filter(([, id]) => id !== undefined && id !== null && id !== '');
  for (const [, id] of given) {
    if (typeof id !== 'string' && !(id instanceof mongoose.Types.ObjectId)) return NOT_YOURS;
    if (!mongoose.isValidObjectId(id)) return NOT_YOURS;
  }
  // All at once: one round trip to the database, not one per record.
  const found = await Promise.all(given.map(([Model, id]) => Model.exists({ _id: id, userId })));
  return found.every(Boolean) ? null : NOT_YOURS;
}

/**
 * Logs the real error and answers with a plain one; no internals leak.
 * [where] is a label, or the request (its method and route are used; never
 * the query string, which can hold search text).
 */
function serverError(res, error, where) {
  const label = typeof where === 'string'
    ? where
    : `${where.method} ${where.baseUrl || ''}${where.route?.path || ''}`;
  console.error(`${label} failed:`, error);
  // A PDF already streaming can't switch to a JSON error; just end it.
  if (res.headersSent) return res.end();
  return res.status(500).json({ message: 'സെർവറിൽ ഒരു പ്രശ്നം. വീണ്ടും ശ്രമിക്കുക.' });
}

module.exports = {
  MAX_LIMIT,
  pageAndLimit,
  queryText,
  withoutProtected,
  clientRequestIdOf,
  foreignReference,
  serverError,
  NOT_YOURS
};
