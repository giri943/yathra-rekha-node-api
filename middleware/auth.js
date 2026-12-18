const jwt = require('jsonwebtoken');
const User = require('../models/User');
const RevokedToken = require('../models/RevokedToken');

/**
 * passwordChangedAt per user, cached briefly: checking it costs a database
 * read, and every API call passes through here. A password change on this
 * server clears the entry at once (see forgetUser); the TTL only bounds how
 * long a change made elsewhere takes to apply.
 */
const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map();

async function passwordChangedAt(userId) {
  const hit = cache.get(userId);
  if (hit && hit.expires > Date.now()) return hit.value;

  const user = await User.findById(userId).select('passwordChangedAt').lean();
  const value = user ? (user.passwordChangedAt || null) : undefined;
  cache.set(userId, { value, expires: Date.now() + CACHE_TTL_MS });
  return value;
}

// ------------------------------------------------------- logged-out tokens
//
// Tokens cancelled by logging out, held in memory (key → expiry in ms) so
// checking one costs nothing. Loaded from the database once, on the first
// request after a start, and kept in step by revoke() afterwards. This server
// runs as a single instance, so memory and database never disagree.

const revoked = new Map();
let loading = null;

function loadRevoked() {
  if (!loading) {
    loading = RevokedToken.find({ expiresAt: { $gt: new Date() } }).lean()
      .then((rows) => {
        for (const row of rows) revoked.set(row.key, row.expiresAt.getTime());
      })
      .catch((error) => {
        loading = null; // try again on the next request
        throw error;
      });
  }
  return loading;
}

/**
 * The name a token is cancelled under: its jti when it has one (every token
 * issued from now on), otherwise its account and issue time, so tokens from
 * before logout existed can be cancelled too.
 */
const tokenKey = (decoded) => decoded.jti || `${decoded.userId}:${decoded.iat}`;

function isRevoked(decoded) {
  const expires = revoked.get(tokenKey(decoded));
  if (expires === undefined) return false;
  if (expires <= Date.now()) {
    revoked.delete(tokenKey(decoded));
    return false;
  }
  return true;
}

const auth = async (req, res, next) => {
  const token = req.header('Authorization')?.replace('Bearer ', '');

  if (!token) {
    return res.status(401).json({ message: 'No token, authorization denied' });
  }

  let decoded;
  try {
    // No fallback secret: a missing JWT_SECRET must fail closed, not sign
    // and accept tokens with a value published in this repository.
    // Only the algorithm this server signs with; a token naming another
    // (or "none") is refused before its signature is even considered.
    decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch (error) {
    return res.status(401).json({ message: 'Token is not valid' });
  }

  try {
    // Both at once: on the first request after a start each was a round
    // trip to the database, one after the other, before any real work.
    const [, changedAt] = await Promise.all([
      loadRevoked(),
      passwordChangedAt(decoded.userId),
    ]);
    if (isRevoked(decoded)) {
      return res.status(401).json({ message: 'Token is not valid' });
    }

    // undefined: the account no longer exists.
    if (changedAt === undefined) {
      return res.status(401).json({ message: 'Token is not valid' });
    }
    if (changedAt && decoded.iat * 1000 < changedAt.getTime()) {
      return res.status(401).json({ message: 'Token is not valid' });
    }
  } catch (error) {
    return res.status(500).json({ message: 'Server error' });
  }

  req.user = { id: decoded.userId };
  req.token = { key: tokenKey(decoded), exp: decoded.exp };
  next();
};

/**
 * Loads the logged-out tokens as soon as the database is connected, so the
 * first request after a start does not wait for them. A failure here is
 * retried by the first request, as before.
 */
auth.warmUp = () => loadRevoked().catch(() => {});

/** Drops a user's cached entry after their password or account changes. */
auth.forgetUser = (userId) => cache.delete(String(userId));

/**
 * Cancels the token of this request (logout). Takes effect at once; saved so
 * it survives a restart, until the token would have expired by itself.
 */
auth.revoke = async ({ key, exp }) => {
  const expiresAt = new Date(exp ? exp * 1000 : Date.now() + 366 * 24 * 60 * 60 * 1000);
  revoked.set(key, expiresAt.getTime());
  await RevokedToken.updateOne({ key }, { $set: { key, expiresAt } }, { upsert: true });
};

/** For tests: forget what is in memory, as a restart would. */
auth._resetForTests = () => {
  revoked.clear();
  loading = null;
};

module.exports = auth;
