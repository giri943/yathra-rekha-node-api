// Request hardening shared by every route. See test/security.test.js.

/**
 * Response headers for a JSON API that no browser page embeds. Written by
 * hand rather than with helmet: these few are all an API needs.
 */
function securityHeaders(req, res, next) {
  res.set({
    // Never guess a content type (a JSON error read as HTML, say).
    'X-Content-Type-Options': 'nosniff',
    // Nothing here belongs in a frame.
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    // HTTPS only from now on; Render serves HTTPS for the whole domain.
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Cross-Origin-Resource-Policy': 'same-site'
  });
  next();
}

/**
 * Removes object keys that MongoDB would read as operators ("$set", "$ne")
 * or as paths into another field ("a.b"), at any depth.
 *
 * Several routes pass the request body to Mongoose. A body such as
 * {"$set": {"userId": "<someone else>"}} was applied as an update operator,
 * and {"driverId": {"$ne": null}} as a query operator. The app never sends
 * such keys, so dropping them changes nothing for it.
 */
function stripOperators(value, depth = 0) {
  if (depth > 20 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => stripOperators(item, depth + 1));
  // Only plain objects from JSON; Dates and the like are left as they are.
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    return value;
  }
  const clean = {};
  for (const [key, inner] of Object.entries(value)) {
    if (key.startsWith('$') || key.includes('.')) continue;
    // "__proto__" or "constructor" keys can't poison anything here, but
    // there is no reason to keep them.
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    clean[key] = stripOperators(inner, depth + 1);
  }
  return clean;
}

function sanitizeBody(req, res, next) {
  if (req.body && typeof req.body === 'object') req.body = stripOperators(req.body);
  next();
}

/**
 * Query-string values as plain text only. Express reads "?vehicleId[$ne]=x"
 * as an object, which the list routes passed into their filters as an
 * operator. A repeated key ("?a=1&a=2") keeps its first value. The app only
 * ever sends simple key=value pairs.
 */
function plainQuery(req, res, next) {
  const clean = {};
  for (const [key, value] of Object.entries(req.query || {})) {
    if (typeof value === 'string') clean[key] = value;
    else if (Array.isArray(value) && typeof value[0] === 'string') clean[key] = value[0];
  }
  // req.query is a plain property in Express 4; replace it wholesale.
  Object.defineProperty(req, 'query', { value: clean, writable: true, configurable: true, enumerable: true });
  next();
}

/**
 * The last word on errors nobody else handled, such as a body that is not
 * valid JSON. Answers with a short message, never a stack trace.
 */
// eslint-disable-next-line no-unused-vars
function errorHandler(error, req, res, next) {
  if (res.headersSent) return next(error);
  const status = error.status || error.statusCode || 500;
  if (status >= 500) console.error('Unhandled error:', error);
  const message = status === 413
    ? 'അയച്ച വിവരം വളരെ വലുതാണ്'
    : status < 500 ? 'അയച്ച വിവരം ശരിയല്ല' : 'സെർവറിൽ ഒരു പ്രശ്നം. വീണ്ടും ശ്രമിക്കുക.';
  res.status(status).json({ message });
}

module.exports = { securityHeaders, stripOperators, sanitizeBody, plainQuery, errorHandler };
