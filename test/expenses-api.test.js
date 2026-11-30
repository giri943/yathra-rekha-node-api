// The expense rules over HTTP, as the app uses them: which costs need a
// vehicle, fuel bought in a can and shared between vehicles, and deleting a
// shared can as one purchase.
//
// Runs only when TEST_MONGODB_URI is set; uses its own database (the name
// plus "-expenses"), which it deletes.

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const URI = process.env.TEST_MONGODB_URI
  ? process.env.TEST_MONGODB_URI.replace(/\/([^/?]+)(\?|$)/, '/$1-expenses$2')
  : null;
const skip = !URI ? 'TEST_MONGODB_URI not set' : false;

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-expense-tests-only';

test('HTTP: expense rules and shared fuel', { skip }, async (t) => {
  if (!/test/i.test(new URL(URI).pathname)) throw new Error('Database name must contain "test"');
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();

  const { createApp } = require('../app');
  const User = require('../models/User');
  const Expense = require('../models/Expense');
  const Vehicle = require('../models/Vehicle');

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

  await User.create({ name: 'A', email: 'a@exp.local', phone: '9100000001', password: 'secret-a1' });
  await User.create({ name: 'B', email: 'b@exp.local', phone: '9100000002', password: 'secret-b1' });
  const A = (await call('POST', '/api/auth/login', { body: { emailOrPhone: 'a@exp.local', password: 'secret-a1' } })).json;
  const B = (await call('POST', '/api/auth/login', { body: { emailOrPhone: 'b@exp.local', password: 'secret-b1' } })).json;
  const docs = {
    insuranceExpiry: new Date(2027, 0, 1), taxDate: new Date(2027, 0, 1),
    testDate: new Date(2027, 0, 1), pollutionDate: new Date(2027, 0, 1),
    model: 'M', manufacturer: 'X', classificationId: new mongoose.Types.ObjectId()
  };
  const [v1, v2, v3] = await Vehicle.create([
    { vehicleNumber: 'KL 07 AZ 3312', userId: A.user.id, ...docs },
    { vehicleNumber: 'KL 07 CD 1045', userId: A.user.id, ...docs },
    { vehicleNumber: 'KL 07 BX 7788', userId: A.user.id, ...docs }
  ]);
  const others = await Vehicle.create({ vehicleNumber: 'KL 01 ZZ 1', userId: B.user.id, ...docs });
  const day = '2026-11-28T00:00:00.000';
  const post = (body, token = A.token) => call('POST', '/api/expenses', { token, body: { expenseDate: day, ...body } });

  await t.test('fuel, insurance and tax need a vehicle; repairs and other may be the business\'s', async () => {
    for (const category of ['fuel', 'insurance', 'tax']) {
      const r = await post({ category, amount: 1000, vehicleId: '' });
      assert.equal(r.status, 400, category);
      assert.match(r.json.message, /ഏത് വാഹനത്തിന്റേതാണെന്ന്/);
    }
    for (const category of ['maintenance', 'spareParts', 'other']) {
      const r = await post({ category, amount: 500, vehicleId: '' });
      assert.equal(r.status, 201, `${category}: ${r.text}`);
    }
    assert.equal((await post({ category: 'fuel', amount: 1000, vehicleId: String(v1._id) })).status, 201);
  });

  let shareId;
  await t.test('a can of fuel shared between three vehicles: equal shares, exact total', async () => {
    const r = await post({
      category: 'fuel', amount: 4000, quantity: 40, notes: 'Pump near home',
      shareVehicleIds: [String(v1._id), String(v2._id), String(v3._id)]
    });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.sharedBetween, 3);
    shareId = r.json._id;

    const parts = await Expense.find({ splitGroup: { $exists: true } }).sort({ amount: -1 }).lean();
    assert.deepEqual(parts.map((e) => e.amount), [1334, 1333, 1333]);
    assert.equal(parts.reduce((s, e) => s + e.quantity, 0).toFixed(2), '40.00');
    assert.deepEqual(parts.map((e) => String(e.vehicleId)).sort(), [v1, v2, v3].map((v) => String(v._id)).sort());
    assert.ok(parts.every((e) => String(e.splitGroup) === String(parts[0].splitGroup)));
    assert.match(parts[0].notes, /^🛢️ കാനിൽ വാങ്ങിയ ഇന്ധനം: ആകെ ₹4,000, 3 വാഹനങ്ങൾക്ക് തുല്യമായി\nPump near home$/);
  });

  await t.test('a shared can is refused when it isn\'t one', async () => {
    const one = await post({ category: 'fuel', amount: 1000, shareVehicleIds: [String(v1._id)] });
    assert.equal(one.status, 400, 'one vehicle is not a share');
    const twice = await post({ category: 'fuel', amount: 1000, shareVehicleIds: [String(v1._id), String(v1._id)] });
    assert.equal(twice.status, 400, 'the same vehicle twice is still one');
    const foreign = await post({ category: 'fuel', amount: 1000, shareVehicleIds: [String(v1._id), String(others._id)] });
    assert.equal(foreign.status, 400, 'another owner\'s vehicle');
    const repairs = await post({ category: 'maintenance', amount: 1000, shareVehicleIds: [String(v1._id), String(v2._id)] });
    assert.equal(repairs.status, 400, 'only fuel comes in a can');
    const bad = await post({ category: 'fuel', amount: 1000, shareVehicleIds: ['not-an-id', String(v2._id)] });
    assert.equal(bad.status, 400);
  });

  await t.test('a body cannot set splitGroup itself', async () => {
    const r = await post({ category: 'fuel', amount: 10, vehicleId: String(v1._id), splitGroup: String(new mongoose.Types.ObjectId()) });
    assert.equal(r.status, 201);
    assert.equal((await Expense.findById(r.json._id).lean()).splitGroup, undefined);
  });

  await t.test('deleting one share deletes the whole can', async () => {
    const r = await call('DELETE', `/api/expenses/${shareId}`, { token: A.token });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.deleted, 3);
    assert.equal(await Expense.countDocuments({ splitGroup: { $exists: true } }), 0);
  });

  await t.test('another owner cannot delete it', async () => {
    const mine = await post({ category: 'other', amount: 50, vehicleId: '' });
    const r = await call('DELETE', `/api/expenses/${mine.json._id}`, { token: B.token });
    assert.equal(r.status, 404);
    assert.ok(await Expense.exists({ _id: mine.json._id }));
  });

  await t.test('edits: the vehicle rule holds, and leaving vehicleId out keeps the vehicle', async () => {
    const fuel = await post({ category: 'fuel', amount: 900, vehicleId: String(v2._id) });
    const id = fuel.json._id;
    const cleared = await call('PUT', `/api/expenses/${id}`, { token: A.token, body: { vehicleId: '' } });
    assert.equal(cleared.status, 400, 'fuel can\'t lose its vehicle');
    const partial = await call('PUT', `/api/expenses/${id}`, { token: A.token, body: { amount: 950 } });
    assert.equal(partial.status, 200, partial.text);
    const after = await Expense.findById(id).lean();
    assert.equal(after.amount, 950);
    assert.equal(String(after.vehicleId), String(v2._id), 'the vehicle stays');
    const toOther = await call('PUT', `/api/expenses/${id}`, { token: A.token, body: { category: 'other', vehicleId: '' } });
    assert.equal(toOther.status, 200, 'as "other" it may be the business\'s');
  });
});
