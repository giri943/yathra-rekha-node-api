// Undo after delete, over HTTP as the app uses it: a deleted trip or
// expense comes back with its own id, a shared can of fuel comes back whole,
// nobody can undo another account's delete, and asking twice is harmless.
//
// Runs only when TEST_MONGODB_URI is set; uses its own database (the name
// plus "-undo"), which it deletes.

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const URI = process.env.TEST_MONGODB_URI
  ? process.env.TEST_MONGODB_URI.replace(/\/([^/?]+)(\?|$)/, '/$1-undo$2')
  : null;
const skip = !URI ? 'TEST_MONGODB_URI not set' : false;

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-undo-tests-only';

test('HTTP: undo a delete', { skip }, async (t) => {
  if (!/test/i.test(new URL(URI).pathname)) throw new Error('Database name must contain "test"');
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();

  const { createApp } = require('../app');
  const User = require('../models/User');
  const Trip = require('../models/Trip');
  const Expense = require('../models/Expense');
  const Vehicle = require('../models/Vehicle');
  const DeletedItem = require('../models/DeletedItem');

  const server = createApp({ log: false }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.close();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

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

  await User.create({ name: 'A', email: 'a@undo.local', phone: '9200000001', password: 'secret-a1' });
  await User.create({ name: 'B', email: 'b@undo.local', phone: '9200000002', password: 'secret-b1' });
  const A = (await call('POST', '/api/auth/login', { body: { emailOrPhone: 'a@undo.local', password: 'secret-a1' } })).json;
  const B = (await call('POST', '/api/auth/login', { body: { emailOrPhone: 'b@undo.local', password: 'secret-b1' } })).json;
  const docs = {
    insuranceExpiry: new Date(2027, 0, 1), taxDate: new Date(2027, 0, 1),
    testDate: new Date(2027, 0, 1), pollutionDate: new Date(2027, 0, 1),
    model: 'M', manufacturer: 'X', classificationId: new mongoose.Types.ObjectId()
  };
  const [v1, v2] = await Vehicle.create([
    { vehicleNumber: 'KL 07 AZ 3312', userId: A.user.id, ...docs },
    { vehicleNumber: 'KL 07 CD 1045', userId: A.user.id, ...docs }
  ]);

  const tripDate = new Date('2026-12-10T00:00:00.000Z');
  const createdAt = new Date('2026-12-10T09:15:00.000Z');

  await t.test('a deleted trip comes back with its own id and every field', async () => {
    const trip = await Trip.create({
      tripType: 'savari', vehicleId: v1._id, clientName: 'Anil', driverName: 'Ravi',
      driverSalary: 300, tripRate: 1200, ownerTakeHome: 900, tripDate, startKm: 100, endKm: 140,
      distance: 40, fromPlace: 'Aluva', toPlace: 'Kochi', driverSalaryPaid: true,
      createdAt, userId: A.user.id
    });
    const before = await Trip.findById(trip._id).lean();

    const deleted = await call('DELETE', `/api/trips/${trip._id}`, { token: A.token });
    assert.equal(deleted.status, 200);
    assert.ok(deleted.json.undoId, 'an id to undo with');
    assert.equal(await Trip.countDocuments({ _id: trip._id }), 0);

    const undone = await call('POST', `/api/undo/${deleted.json.undoId}`, { token: A.token });
    assert.equal(undone.status, 200, undone.text);
    assert.equal(undone.json.kind, 'trip');
    assert.equal(undone.json.restored, 1);

    const after = await Trip.findById(trip._id).lean();
    assert.deepEqual(after, before, 'exactly as it was, timestamps included');
    assert.equal(await DeletedItem.countDocuments(), 0, 'nothing left to undo');
  });

  await t.test('a shared can of fuel comes back whole', async () => {
    const shared = await call('POST', '/api/expenses', {
      token: A.token,
      body: { category: 'fuel', amount: 3000, quantity: 30, expenseDate: '2026-12-11T00:00:00.000', shareVehicleIds: [String(v1._id), String(v2._id)] }
    });
    assert.equal(shared.status, 201, shared.text);
    const ids = (await Expense.find({ userId: A.user.id }).lean()).map((e) => String(e._id)).sort();
    assert.equal(ids.length, 2);

    const deleted = await call('DELETE', `/api/expenses/${shared.json._id}`, { token: A.token });
    assert.equal(deleted.json.deleted, 2);
    assert.ok(deleted.json.undoId);
    assert.equal(await Expense.countDocuments({ userId: A.user.id }), 0);

    const undone = await call('POST', `/api/undo/${deleted.json.undoId}`, { token: A.token });
    assert.equal(undone.status, 200, undone.text);
    assert.equal(undone.json.restored, 2);
    const back = (await Expense.find({ userId: A.user.id }).lean()).map((e) => String(e._id)).sort();
    assert.deepEqual(back, ids);
  });

  await t.test("another account cannot undo it; a made-up id is simply gone", async () => {
    const expense = await Expense.create({ category: 'other', amount: 50, expenseDate: tripDate, userId: A.user.id });
    const deleted = await call('DELETE', `/api/expenses/${expense._id}`, { token: A.token });

    const theirs = await call('POST', `/api/undo/${deleted.json.undoId}`, { token: B.token });
    assert.equal(theirs.status, 410);
    assert.match(theirs.json.message, /തിരികെ കൊണ്ടുവരാൻ കഴിയില്ല/);
    assert.equal(await Expense.countDocuments({ _id: expense._id }), 0);

    assert.equal((await call('POST', `/api/undo/${new mongoose.Types.ObjectId()}`, { token: A.token })).status, 410);
    assert.equal((await call('POST', '/api/undo/not-an-id', { token: A.token })).status, 410);
    assert.equal((await call('POST', `/api/undo/${deleted.json.undoId}`)).status, 401);
  });

  await t.test('undo sent twice: the second finds nothing, nothing doubled', async () => {
    const expense = await Expense.create({ category: 'other', amount: 75, expenseDate: tripDate, userId: A.user.id });
    const deleted = await call('DELETE', `/api/expenses/${expense._id}`, { token: A.token });
    const [first, second] = await Promise.all([
      call('POST', `/api/undo/${deleted.json.undoId}`, { token: A.token }),
      call('POST', `/api/undo/${deleted.json.undoId}`, { token: A.token })
    ]);
    assert.ok([first.status, second.status].includes(200));
    assert.ok([first.status, second.status].every((s) => s === 200 || s === 410));
    assert.equal(await Expense.countDocuments({ _id: expense._id }), 1);
  });

  await t.test('the kept copy expires by itself after a day', async () => {
    await DeletedItem.init();
    const indexes = await DeletedItem.collection.indexes();
    const ttl = indexes.find((i) => i.key.expiresAt === 1);
    assert.equal(ttl.expireAfterSeconds, 0);
    const item = await DeletedItem.create({ userId: A.user.id, kind: 'expense', docs: [{ a: 1 }] });
    const hours = (item.expiresAt - Date.now()) / 3600000;
    assert.ok(hours > 23.9 && hours <= 24, String(hours));
  });
});
