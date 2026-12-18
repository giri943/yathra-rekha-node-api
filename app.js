// The Express app: middleware and routes, without starting a server or
// connecting to MongoDB, so tests can run it in-process (server.js does both).

const express = require('express');
const cors = require('cors');
const { requestLog } = require('./utils/requestLog');
const { securityHeaders, sanitizeBody, plainQuery, errorHandler } = require('./middleware/security');

function createApp({ log = true } = {}) {
  const app = express();

  // Render sits behind one proxy; without this every request's req.ip is the
  // proxy's, and per-address sign-in limits would block everyone at once.
  app.set('trust proxy', 1);
  // No "X-Powered-By: Express" advertising the framework.
  app.disable('x-powered-by');

  // One line per request, everywhere (Render too): method, path, status, time.
  // First, so even requests rejected by later middleware are logged.
  if (log) app.use(requestLog());

  app.use(securityHeaders);
  // Bearer tokens, not cookies: another site can't act as the signed-in
  // user, so any origin may call the API.
  app.use(cors());
  app.use(express.json({ limit: '100kb' }));
  app.use(sanitizeBody);
  app.use(plainQuery);

  // NOTE: /api/proxy-image was removed. It fetched any URL for anyone, letting
  // the server be used to reach internal addresses (SSRF). Nothing called it.

  // The app's own screens, not Telegram's webhook or the cron call: those
  // come from servers, which send no app level.
  const { requireAppLevel } = require('./middleware/appLevel');
  for (const path of ['/api/auth', '/api/vehicle-classifications', '/api/vehicles',
    '/api/contracts', '/api/trips', '/api/drivers', '/api/expenses', '/api/reports', '/api/undo']) {
    app.use(path, requireAppLevel);
  }

  app.use('/api/auth', require('./routes/auth'));
  app.use('/api/vehicle-classifications', require('./routes/vehicleClassifications'));
  app.use('/api/vehicles', require('./routes/vehicles'));
  app.use('/api/contracts', require('./routes/contracts'));
  app.use('/api/trips', require('./routes/trips'));
  app.use('/api/drivers', require('./routes/drivers'));
  app.use('/api/expenses', require('./routes/expenses'));
  app.use('/api/reports', require('./routes/reports'));
  app.use('/api/undo', require('./routes/undo'));
  app.use('/api/telegram', require('./routes/telegram'));

  app.get('/', (req, res) => {
    res.json({ message: 'Yathra Rekha API Server' });
  });

  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
