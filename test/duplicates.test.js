// The same trip saved twice, over HTTP as the app uses it: the server asks
// before keeping a second trip with the same vehicle, day and start km, and
// a save sent again (from the offline queue, or after a lost answer) gives
// back the record already saved instead of a copy.
//
// Runs only when TEST_MONGODB_URI is set; uses its own database (the name
// plus "-dupes"), which it deletes.

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const URI = process.env.TEST_MONGODB_URI
  ? process.env.TEST_MONGODB_URI.replace(/\/([^/?]+)(\?|$)/, '/$1-dupes$2')
  : null;
const skip = !URI ? 'TEST_MONGODB_URI not set' : false;

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-dupe-tests-only';

test('HTTP: duplicate trips and resent saves', { skip }, async (t) => {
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
  await Promise.all([Trip.init(), Expense.init()]);

  async function call(method, path, { token, body } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
    return { status: response.status, json, text };
  }

  await User.create({ name: 'A', email: 'a@dupe.local', phone: '9300000001', password: 'secret-a1' });
  await User.create({ name: 'B', email: 'b@dupe.local', phone: '9300000002', password: 'secret-b1' });
  const A = (await call('POST', '/api/auth/login', { body: { emailOrPhone: 'a@dupe.local', password: 'secret-a1' } })).json.token;
  const B = (await call('POST', '/api/auth/login', { body: { emailOrPhone: 'b@dupe.local', password: 'secret-b1' } })).json.token;

  const cls = await VehicleClassification.create({
    category: 'Passenger Carriers', type: 'Taxi', operationalCostPerKm: 5,
    savariPricing: { fixedRateFor5Km: 200, perKmRate: 20 }
  });
  const vehicleBody = (number) => ({
    vehicleNumber: number, model: 'Etios', manufacturer: 'Toyota',
    insuranceExpiry: '2027-01-10T00:00:00.000', taxDate: '2027-02-10T00:00:00.000',
    testDate: '2027-03-10T00:00:00.000', pollutionDate: '2027-04-10T00:00:00.000',
    classificationId: String(cls._id)
  });
  const vehicleId = (await call('POST', '/api/vehicles', { token: A, body: vehicleBody('KL07AB1234') })).json._id;
  const otherVehicle = (await call('POST', '/api/vehicles', { token: A, body: vehicleBody('KL07CD5678') })).json._id;
  const bVehicle = (await call('POST', '/api/vehicles', { token: B, body: vehicleBody('KL07EF9012') })).json._id;

  const tripBody = (extra = {}) => ({
    tripType: 'savari', vehicleId, clientName: 'Anil', driverName: 'Raju', driverSalary: 300,
    driverSalaryPaid: false, isDriverSalaryManual: false, tripRate: 1200, ownerTakeHome: 900,
    tripDate: '2026-12-15T00:00:00.000', startKm: 5000, endKm: 5040,
    fromPlace: 'Aluva', toPlace: 'Kochi', ...extra
  });

  await t.test('same vehicle, day and start km: asked, with the trip already there', async () => {
    const first = await call('POST', '/api/trips', { token: A, body: tripBody() });
    assert.equal(first.status, 201, first.text);

    const again = await call('POST', '/api/trips', { token: A, body: tripBody({ tripDate: '2026-12-15T18:30:00.000' }) });
    assert.equal(again.status, 409);
    assert.equal(again.json.code, 'DUPLICATE_TRIP');
    assert.match(again.json.message, /ഇതിനകം ചേർത്തിട്ടുണ്ട്/);
    assert.equal(again.json.existing._id, first.json._id);
    assert.equal(again.json.existing.clientName, 'Anil');
    assert.equal(await Trip.countDocuments(), 1);

    const anyway = await call('POST', '/api/trips', { token: A, body: tripBody({ allowDuplicate: true }) });
    assert.equal(anyway.status, 201, 'kept when he says so');
    assert.equal(anyway.json.allowDuplicate, undefined, 'the flag is not stored');
    assert.equal(await Trip.countDocuments(), 2);
  });

  await t.test('not the same trip: another day, another start km, another vehicle, another account', async () => {
    for (const extra of [
      { tripDate: '2026-12-16T00:00:00.000' },
      { startKm: 5040, endKm: 5080 },
      { vehicleId: otherVehicle }
    ]) {
      const r = await call('POST', '/api/trips', { token: A, body: tripBody(extra) });
      assert.equal(r.status, 201, JSON.stringify(extra) + r.text);
    }
    const theirs = await call('POST', '/api/trips', { token: B, body: tripBody({ vehicleId: bVehicle }) });
    assert.equal(theirs.status, 201);
  });

  await t.test('a trip sent again with its app id: the saved one comes back, no copy and no question', async () => {
    const body = tripBody({ startKm: 7000, endKm: 7030, clientRequestId: 'trip-0001' });
    const first = await call('POST', '/api/trips', { token: A, body });
    assert.equal(first.status, 201, first.text);
    const resent = await call('POST', '/api/trips', { token: A, body });
    assert.equal(resent.status, 200, resent.text);
    assert.equal(resent.json._id, first.json._id);
    assert.equal(await Trip.countDocuments({ clientRequestId: 'trip-0001' }), 1);

    // The id is per account: another owner's phone may well make the same one.
    const theirs = await call('POST', '/api/trips', { token: B, body: { ...body, vehicleId: bVehicle } });
    assert.equal(theirs.status, 201);
  });

  await t.test('sent twice at once: one trip', async () => {
    const body = tripBody({ startKm: 8000, endKm: 8030, clientRequestId: 'trip-0002' });
    const results = await Promise.all([1, 2, 3].map(() => call('POST', '/api/trips', { token: A, body })));
    assert.ok(results.every((r) => [200, 201, 409].includes(r.status)), results.map((r) => r.status).join());
    assert.equal(await Trip.countDocuments({ userId: { $exists: true }, startKm: 8000 }), 1);
  });

  await t.test('an edit cannot change or add the app id', async () => {
    const trip = await Trip.findOne({ clientRequestId: 'trip-0001' });
    const r = await call('PUT', `/api/trips/${trip._id}`, { token: A, body: { notes: 'x', clientRequestId: 'trip-9999' } });
    assert.equal(r.status, 200, r.text);
    assert.equal((await Trip.findById(trip._id)).clientRequestId, 'trip-0001');
  });

  await t.test('an expense sent again: the saved one; a shared can: all its shares, once', async () => {
    const body = { category: 'other', amount: 450, expenseDate: '2026-12-15T00:00:00.000', clientRequestId: 'exp-0001' };
    const first = await call('POST', '/api/expenses', { token: A, body });
    assert.equal(first.status, 201, first.text);
    const resent = await call('POST', '/api/expenses', { token: A, body });
    assert.equal(resent.status, 200);
    assert.equal(resent.json._id, first.json._id);
    assert.equal(await Expense.countDocuments({ amount: 450 }), 1);

    const can = {
      category: 'fuel', amount: 3000, quantity: 30, expenseDate: '2026-12-15T00:00:00.000',
      shareVehicleIds: [vehicleId, otherVehicle], clientRequestId: 'exp-0002'
    };
    const shared = await call('POST', '/api/expenses', { token: A, body: can });
    assert.equal(shared.status, 201, shared.text);
    assert.equal(shared.json.sharedBetween, 2);
    const sharedAgain = await call('POST', '/api/expenses', { token: A, body: can });
    assert.equal(sharedAgain.status, 200);
    assert.equal(sharedAgain.json._id, shared.json._id);
    assert.equal(sharedAgain.json.sharedBetween, 2);
    assert.equal(await Expense.countDocuments({ category: 'fuel' }), 2);
  });

  await t.test('without an app id, saving works exactly as before', async () => {
    const one = await call('POST', '/api/expenses', { token: A, body: { category: 'other', amount: 99, expenseDate: '2026-12-15T00:00:00.000' } });
    const two = await call('POST', '/api/expenses', { token: A, body: { category: 'other', amount: 99, expenseDate: '2026-12-15T00:00:00.000' } });
    assert.equal(one.status, 201);
    assert.equal(two.status, 201);
    for (const bad of ['', '   ', 'x'.repeat(65), 42]) {
      const r = await call('POST', '/api/expenses', { token: A, body: { category: 'other', amount: 98, expenseDate: '2026-12-15T00:00:00.000', clientRequestId: bad } });
      assert.equal(r.status, 201, JSON.stringify(bad));
      assert.equal(r.json.clientRequestId, undefined);
    }
  });
});
