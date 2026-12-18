// OWASP-style checks against the real Express app.
//
// The unit tests always run. The HTTP tests need a throwaway MongoDB:
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27299/yathra-test npm test
// (the database name must contain "test"; it is wiped).

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { stripOperators } = require('../middleware/security');
const { pageAndLimit, withoutProtected } = require('../utils/requestGuards');

// ------------------------------------------------------------------ units

test('operator and dotted keys are stripped at any depth', () => {
  const clean = stripOperators({
    name: 'Raju',
    $set: { userId: 'x' },
    driverId: { $ne: null },
    'a.b': 1,
    list: [{ $gt: 1, ok: 2 }],
    nested: { deeper: { $where: 'x', keep: true } }
  });
  assert.deepEqual(clean, {
    name: 'Raju',
    driverId: {},
    list: [{ ok: 2 }],
    nested: { deeper: { keep: true } }
  });
});

test('pagination is clamped', () => {
  assert.deepEqual(pageAndLimit({ page: '0', limit: '99999999' }, 10), { page: 1, limit: 1000, offset: 0 });
  assert.deepEqual(pageAndLimit({ page: '-3', limit: '-5' }, 10), { page: 1, limit: 1, offset: 0 });
  assert.deepEqual(pageAndLimit({}, 20), { page: 1, limit: 20, offset: 0 });
  assert.deepEqual(pageAndLimit({ page: '3', limit: '1000' }, 10), { page: 3, limit: 1000, offset: 2000 });
});

test('server-only fields are removed from a body', () => {
  assert.deepEqual(
    withoutProtected({ _id: 1, id: 2, userId: 3, __v: 0, createdAt: 4, updatedAt: 5, notes: 'n' }),
    { notes: 'n' }
  );
});

// ------------------------------------------------------------- over HTTP

// Its own database: test files run in parallel, and the Telegram test wipes
// the one named in TEST_MONGODB_URI.
const URI = process.env.TEST_MONGODB_URI
  ? process.env.TEST_MONGODB_URI.replace(/\/([^/?]+)(\?|$)/, '/$1-security$2')
  : null;
const skip = !URI ? 'TEST_MONGODB_URI not set' : false;

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-security-tests-only';
process.env.CRON_SECRET = 'cron-secret-for-tests';

test('HTTP: OWASP checks and normal app flows', { skip }, async (t) => {
  if (!/test/i.test(new URL(URI).pathname)) throw new Error('Database name must contain "test"');
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();

  const { createApp } = require('../app');
  const User = require('../models/User');
  const Trip = require('../models/Trip');
  const Expense = require('../models/Expense');
  const VehicleClassification = require('../models/VehicleClassification');

  const server = createApp({ log: false }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    server.close();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  async function call(method, path, { token, body, raw, headers = {} } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers
      },
      body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
    return { status: response.status, json, text, headers: response.headers };
  }

  // Two separate owners.
  await User.create({ name: 'Owner A', email: 'a@test.local', phone: '9000000001', password: 'secret-a1' });
  await User.create({ name: 'Owner B', email: 'b@test.local', phone: '9000000002', password: 'secret-b1' });
  const loginA = await call('POST', '/api/auth/login', { body: { emailOrPhone: 'A@test.local', password: 'secret-a1' } });
  const loginB = await call('POST', '/api/auth/login', { body: { emailOrPhone: '9000000002', password: 'secret-b1' } });
  assert.equal(loginA.status, 200, 'normal login works (mixed-case email)');
  assert.equal(loginB.status, 200, 'normal login works (phone)');
  const A = loginA.json.token;
  const B = loginB.json.token;

  const cls = await VehicleClassification.create({
    category: 'Passenger Carriers', type: 'Taxi', operationalCostPerKm: 5,
    savariPricing: { fixedRateFor5Km: 200, perKmRate: 20 }
  });
  const vehicleBody = (no) => ({
    vehicleNumber: no, model: 'Etios', manufacturer: 'Toyota',
    insuranceExpiry: '2027-01-10T00:00:00.000', taxDate: '2027-02-10T00:00:00.000',
    testDate: '2027-03-10T00:00:00.000', pollutionDate: '2027-04-10T00:00:00.000',
    classificationId: String(cls._id)
  });

  // ---- normal flows, shaped like the app's requests
  const vA = await call('POST', '/api/vehicles', { token: A, body: vehicleBody('KL07AB1234') });
  const vB = await call('POST', '/api/vehicles', { token: B, body: vehicleBody('KL07CD5678') });
  assert.equal(vA.status, 201, vA.text);
  assert.equal(vB.status, 201, vB.text);
  const vehicleA = vA.json._id;
  const vehicleB = vB.json._id;

  const contractBody = (vehicleId) => ({
    id: '', contractName: 'School run', rate: 1500, vehicleId, averageDistance: 40,
    contractEndDate: '2027-06-30T00:00:00.000', contactPhone: '9000000099',
    userId: 'ignored', createdAt: new Date().toISOString()
  });
  const cA = await call('POST', '/api/contracts', { token: A, body: contractBody(vehicleA) });
  const cB = await call('POST', '/api/contracts', { token: B, body: contractBody(vehicleB) });
  assert.equal(cA.status, 201, cA.text);
  assert.equal(cB.status, 201, cB.text);

  const tripBody = (vehicleId, extra = {}) => ({
    id: '', tripType: 'savari', vehicleId, clientName: 'Fathima', driverName: 'Raju',
    driverSalary: 300, driverSalaryPaid: false, isDriverSalaryManual: false,
    tripRate: 900, ownerTakeHome: 600, tripDate: '2026-11-20T00:00:00.000',
    userId: 'whatever-the-app-has', createdAt: new Date().toISOString(),
    discountPercent: null, fareBeforeDiscount: null, startKm: 100, endKm: 140,
    fromPlace: 'Aluva', toPlace: 'Kaloor',
    // Many trips here share a day and readings on purpose; the duplicate
    // question has its own tests (duplicates.test.js).
    allowDuplicate: true, ...extra
  });
  const tA = await call('POST', '/api/trips', { token: A, body: tripBody(vehicleA) });
  assert.equal(tA.status, 201, tA.text);
  const tripA = tA.json._id;
  assert.equal(String((await Trip.findById(tripA)).userId), String(loginA.json.user.id), 'saved to the caller, not the body userId');

  const editTrip = await call('PUT', `/api/trips/${tripA}`, { token: A, body: tripBody(vehicleA, { clientName: 'Fathima K' }) });
  assert.equal(editTrip.status, 200, editTrip.text);
  assert.equal(editTrip.json.clientName, 'Fathima K');

  const eA = await call('POST', '/api/expenses', { token: A, body: { category: 'fuel', amount: 2500, expenseDate: '2026-11-21T00:00:00.000', vehicleId: vehicleA } });
  assert.equal(eA.status, 201, eA.text);
  const expenseA = eA.json._id;
  const editExpense = await call('PUT', `/api/expenses/${expenseA}`, { token: A, body: { category: 'fuel', amount: 2600, expenseDate: '2026-11-21T00:00:00.000', vehicleId: vehicleA } });
  assert.equal(editExpense.status, 200, editExpense.text);
  assert.equal(editExpense.json.amount, 2600);

  const list = await call('GET', '/api/trips?page=1&limit=20', { token: A });
  assert.equal(list.status, 200);
  assert.equal(list.json.trips.length, 1);

  // ---- A01 broken access control
  await t.test('expense cannot be moved into another account (userId / $set / $unset)', async () => {
    const idB = loginB.json.user.id;
    for (const body of [
      { amount: 1, userId: idB },
      { amount: 1, $set: { userId: idB } },
      { amount: 1, $unset: { userId: 1 } }
    ]) {
      const r = await call('PUT', `/api/expenses/${expenseA}`, { token: A, body: { category: 'fuel', expenseDate: '2026-11-21T00:00:00.000', ...body } });
      assert.equal(r.status, 200, r.text);
      assert.equal(String((await Expense.findById(expenseA)).userId), String(loginA.json.user.id));
    }
  });

  await t.test('trip cannot be moved into another account via $set', async () => {
    const r = await call('PUT', `/api/trips/${tripA}`, { token: A, body: { $set: { userId: loginB.json.user.id } } });
    assert.equal(r.status, 200, r.text);
    assert.equal(String((await Trip.findById(tripA)).userId), String(loginA.json.user.id));
  });

  await t.test("records cannot point at another owner's vehicle or contract", async () => {
    const r1 = await call('POST', '/api/trips', { token: A, body: tripBody(vehicleB) });
    assert.equal(r1.status, 400);
    const r2 = await call('POST', '/api/trips', { token: A, body: tripBody(vehicleA, { tripType: 'contract', contractId: cB.json._id }) });
    assert.equal(r2.status, 400);
    const r3 = await call('PUT', `/api/trips/${tripA}`, { token: A, body: { vehicleId: vehicleB } });
    assert.equal(r3.status, 400);
    const r4 = await call('POST', '/api/contracts', { token: A, body: contractBody(vehicleB) });
    assert.equal(r4.status, 400);
    const r5 = await call('PUT', `/api/contracts/${cA.json._id}`, { token: A, body: contractBody(vehicleB) });
    assert.equal(r5.status, 400);
    const r6 = await call('POST', '/api/expenses', { token: A, body: { category: 'fuel', amount: 1, expenseDate: '2026-11-21T00:00:00.000', vehicleId: vehicleB } });
    assert.equal(r6.status, 400);
    const r7 = await call('PUT', `/api/expenses/${expenseA}`, { token: A, body: { category: 'fuel', amount: 1, expenseDate: '2026-11-21T00:00:00.000', vehicleId: vehicleB } });
    assert.equal(r7.status, 400);
    // A's own contract still works for a contract trip.
    const ok = await call('POST', '/api/trips', { token: A, body: tripBody(vehicleA, { tripType: 'contract', contractId: cA.json._id }) });
    assert.equal(ok.status, 201, ok.text);
  });

  await t.test("another owner's records can't be read, changed or deleted", async () => {
    assert.equal((await call('PUT', `/api/trips/${tripA}`, { token: B, body: { clientName: 'x' } })).status, 404);
    assert.equal((await call('DELETE', `/api/trips/${tripA}`, { token: B })).status, 404);
    assert.equal((await call('PUT', `/api/vehicles/${vehicleA}`, { token: B, body: vehicleBody('KL01ZZ0001') })).status, 404);
    assert.equal((await call('GET', `/api/trips/contract/${cA.json._id}`, { token: B })).status, 404);
    assert.equal((await call('GET', `/api/reports/contract-billing/${cA.json._id}`, { token: B })).status, 404);
    const bTrips = await call('GET', '/api/trips', { token: B });
    assert.equal(bTrips.json.trips.length, 0);
  });

  // ---- A03 injection
  await t.test('query-string operators are ignored, not executed', async () => {
    const r = await call('GET', '/api/trips?vehicleId[$ne]=x&tripType[$regex]=.*', { token: A });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.json.trips.every((trip) => String(trip.userId) === String(loginA.json.user.id)));
  });

  await t.test('settle-salary refuses an operator as driverId', async () => {
    const r = await call('POST', '/api/trips/settle-salary', { token: A, body: { driverId: { $ne: null } } });
    assert.equal(r.status, 400);
    assert.equal(await Trip.countDocuments({ driverSalaryPaid: true }), 0, 'nothing was marked paid');
  });

  await t.test('"paid" from the dashboard settles a trip added a minute ago', async () => {
    // The app sends createdAt as the phone's Kerala wall clock, no zone.
    const { businessNow } = require('../utils/clock');
    const wall = businessNow(Date.now() - 60 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    const createdAt = `${wall.getFullYear()}-${pad(wall.getMonth() + 1)}-${pad(wall.getDate())}` +
      `T${pad(wall.getHours())}:${pad(wall.getMinutes())}:${pad(wall.getSeconds())}.000`;
    const today = `${wall.getFullYear()}-${pad(wall.getMonth() + 1)}-${pad(wall.getDate())}T00:00:00.000`;
    const added = await call('POST', '/api/trips', {
      token: A,
      body: tripBody(vehicleA, { driverName: 'Salary Check', tripDate: today, createdAt })
    });
    assert.equal(added.status, 201, added.text);

    const board = await call('GET', `/api/reports/dashboard?year=${wall.getFullYear()}&month=${wall.getMonth() + 1}`, { token: A });
    assert.equal(board.status, 200, board.text);
    const owed = board.json.unpaidDriverSalary.drivers.find((d) => d.driverName === 'Salary Check');
    assert.equal(owed.amount, 300);

    const settle = await call('POST', '/api/trips/settle-salary', {
      token: A,
      body: {
        driverName: 'Salary Check',
        until: `${wall.getFullYear()}-${pad(wall.getMonth() + 1)}-${pad(wall.getDate())}T23:59:59.000`,
        createdBefore: board.json.unpaidDriverSalary.asOf
      }
    });
    assert.equal(settle.status, 200, settle.text);
    assert.equal(settle.json.updated, 1, 'the trip on the card was settled');
    assert.equal((await Trip.findById(added.json._id)).driverSalaryPaid, true);
    await Trip.deleteOne({ _id: added.json._id });
  });

  await t.test('"paid" settles a trip whose time another server wrote 5 h 30 m ahead', async () => {
    // Saved through a server in another zone (Render, UTC) and read by this
    // one: its createdAt can be hours "ahead" of this server's clock.
    const { businessNow } = require('../utils/clock');
    const wall = businessNow();
    const pad = (n) => String(n).padStart(2, '0');
    const date = `${wall.getFullYear()}-${pad(wall.getMonth() + 1)}-${pad(wall.getDate())}`;
    const added = await call('POST', '/api/trips', {
      token: A,
      body: tripBody(vehicleA, {
        driverName: 'Other Clock', tripDate: `${date}T00:00:00.000`,
        createdAt: new Date(Date.now() + 330 * 60 * 1000).toISOString()
      })
    });
    assert.equal(added.status, 201, added.text);

    const board = await call('GET', `/api/reports/dashboard?year=${wall.getFullYear()}&month=${wall.getMonth() + 1}`, { token: A });
    assert.equal(board.json.unpaidDriverSalary.newestCreatedAt, undefined, 'internal field not sent');
    const settle = await call('POST', '/api/trips/settle-salary', {
      token: A,
      body: { driverName: 'Other Clock', until: `${date}T23:59:59.000`, createdBefore: board.json.unpaidDriverSalary.asOf }
    });
    assert.equal(settle.json.updated, 1, settle.text);

    // A trip saved after the screen was shown still stays owed.
    const later = await call('POST', '/api/trips', {
      token: A,
      body: tripBody(vehicleA, {
        driverName: 'Other Clock', tripDate: `${date}T00:00:00.000`,
        createdAt: new Date(Date.now() + 340 * 60 * 1000).toISOString()
      })
    });
    const again = await call('POST', '/api/trips/settle-salary', {
      token: A,
      body: { driverName: 'Other Clock', until: `${date}T23:59:59.000`, createdBefore: board.json.unpaidDriverSalary.asOf }
    });
    assert.equal(again.json.updated, 0, 'the later trip was not in what was paid');
    await Trip.deleteMany({ _id: { $in: [added.json._id, later.json._id] } });
  });

  await t.test('login with an operator as password fails cleanly', async () => {
    const r = await call('POST', '/api/auth/login', { body: { emailOrPhone: 'a@test.local', password: { $gt: '' } } });
    assert.equal(r.status, 401);
  });

  await t.test('search text is matched literally', async () => {
    const r = await call('GET', `/api/trips?q=${encodeURIComponent('.*')}`, { token: A });
    assert.equal(r.status, 200);
    assert.equal(r.json.trips.length, 0);
  });

  // ---- A07 authentication
  await t.test('forged and unsigned tokens are refused', async () => {
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ userId: loginA.json.user.id })).toString('base64url')}.`;
    assert.equal((await call('GET', '/api/trips', { token: none })).status, 401);
    const wrongKey = jwt.sign({ userId: loginA.json.user.id }, 'not-the-secret');
    assert.equal((await call('GET', '/api/trips', { token: wrongKey })).status, 401);
    assert.equal((await call('GET', '/api/trips')).status, 401);
  });

  await t.test('/me refuses a token signed out by a password change', async () => {
    const before = await call('GET', '/api/auth/me', { token: B });
    assert.equal(before.status, 200);
    await new Promise((r) => setTimeout(r, 1100)); // iat has 1 s resolution
    const change = await call('POST', '/api/auth/set-password', { token: B, body: { currentPassword: 'secret-b1', newPassword: 'secret-b2' } });
    assert.equal(change.status, 200, change.text);
    assert.equal((await call('GET', '/api/auth/me', { token: B })).status, 401);
    assert.equal((await call('GET', '/api/auth/me', { token: change.json.token })).status, 200, 'the new token works');
  });

  await t.test('repeated wrong passwords are blocked', async () => {
    let last;
    for (let i = 0; i < 9; i++) {
      last = await call('POST', '/api/auth/login', { body: { emailOrPhone: 'nobody@test.local', password: 'wrong' } });
    }
    assert.equal(last.status, 429);
  });

  await t.test('registration rejects non-text fields and a bad email', async () => {
    const r1 = await call('POST', '/api/auth/register', { body: { name: 'X', email: 'x@test.local', phone: { $gt: '' }, password: 'secret1' } });
    assert.equal(r1.status, 400);
    const r2 = await call('POST', '/api/auth/register', { body: { name: 'X', email: 'not-an-email', phone: '9', password: 'secret1' } });
    assert.equal(r2.status, 400);
    const ok = await call('POST', '/api/auth/register', { body: { name: 'C', email: 'c@test.local', phone: '9000000003', password: 'secret-c1' } });
    assert.equal(ok.status, 201, ok.text);
  });

  await t.test('logout cancels that token on the server, and only that one', async () => {
    const auth = require('../middleware/auth');
    const signIn = () => call('POST', '/api/auth/login', { body: { emailOrPhone: 'c@test.local', password: 'secret-c1' } });
    const phone = (await signIn()).json.token;
    const tablet = (await signIn()).json.token;
    assert.notEqual(phone, tablet, 'each sign-in is its own token');

    assert.equal((await call('POST', '/api/auth/logout', { token: phone })).status, 204);
    assert.equal((await call('GET', '/api/auth/me', { token: phone })).status, 401, 'logged-out token refused');
    assert.equal((await call('GET', '/api/trips', { token: phone })).status, 401);
    assert.equal((await call('GET', '/api/auth/me', { token: tablet })).status, 200, 'the other sign-in still works');

    // A token from before logout existed (no jti) can be cancelled too.
    const cId = (await call('GET', '/api/auth/me', { token: tablet })).json.id;
    const oldStyle = jwt.sign({ userId: cId }, process.env.JWT_SECRET, { expiresIn: '365d' });
    assert.equal((await call('GET', '/api/auth/me', { token: oldStyle })).status, 200);
    assert.equal((await call('POST', '/api/auth/logout', { token: oldStyle })).status, 204);
    assert.equal((await call('GET', '/api/auth/me', { token: oldStyle })).status, 401);

    // After a restart the server still remembers (loaded from the database).
    auth._resetForTests();
    assert.equal((await call('GET', '/api/auth/me', { token: phone })).status, 401);
    assert.equal((await call('GET', '/api/auth/me', { token: tablet })).status, 200);

    // Logging out twice: the second is simply refused.
    assert.equal((await call('POST', '/api/auth/logout', { token: phone })).status, 401);
  });

  await t.test('the cron key is only accepted in the header', async () => {
    assert.equal((await call('GET', '/api/telegram/run?key=cron-secret-for-tests')).status, 401);
    assert.equal((await call('GET', '/api/telegram/run', { headers: { 'x-cron-key': 'wrong' } })).status, 401);
  });

  // ---- A05 misconfiguration / information disclosure
  await t.test('security headers are set and Express is not advertised', async () => {
    const r = await call('GET', '/');
    assert.equal(r.headers.get('x-powered-by'), null);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.match(r.headers.get('strict-transport-security') || '', /max-age=/);
  });

  await t.test('errors never expose internals', async () => {
    const bad = await call('POST', '/api/trips', { token: A, raw: '{"tripType": ' });
    assert.equal(bad.status, 400);
    assert.ok(!/at |node_modules|SyntaxError/.test(bad.text), bad.text);
    const crash = await call('GET', '/api/trips?vehicleId=not-an-id', { token: A });
    assert.equal(crash.status, 500);
    assert.ok(!/Cast|ObjectId|not-an-id/.test(crash.text), crash.text);
  });

  await t.test('page size is capped', async () => {
    const r = await call('GET', '/api/trips?limit=99999999&page=0', { token: A });
    assert.equal(r.status, 200);
    assert.equal(r.json.pagination.limit, 1000);
    assert.equal(r.json.pagination.page, 1);
  });
});
