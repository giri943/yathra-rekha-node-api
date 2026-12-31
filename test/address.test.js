// Addresses for the contract bill: the owner's (PUT /auth/me, the app's
// "എന്റെ വിവരങ്ങൾ") and each contract customer's, and how they are cleaned.
//
// The HTTP part runs only when TEST_MONGODB_URI is set; it uses its own
// database (the name plus "-address"), which it deletes.

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { cleanAddress, ADDRESS_MAX } = require('../utils/address');

test('cleanAddress: lines joined, spaces squeezed, blank clears, too long refused', () => {
  assert.deepEqual(cleanAddress(undefined), { value: undefined }, 'not sent: left alone');
  assert.deepEqual(cleanAddress(null), { value: null });
  assert.deepEqual(cleanAddress('   \n  '), { value: null });
  assert.deepEqual(cleanAddress('പുത്തൻപുരയ്ക്കൽ,\n  പൊൻകുന്നം   പി.ഒ.\r\nകോട്ടയം – 686506 '),
    { value: 'പുത്തൻപുരയ്ക്കൽ, പൊൻകുന്നം പി.ഒ., കോട്ടയം – 686506' });
  assert.equal(cleanAddress('x'.repeat(ADDRESS_MAX)).value.length, ADDRESS_MAX);
  assert.match(cleanAddress('x'.repeat(ADDRESS_MAX + 1)).error, /വിലാസം/);
  assert.match(cleanAddress(42).error, /വിലാസം/);
  assert.match(cleanAddress({ $gt: '' }).error, /വിലാസം/);
});

const URI = process.env.TEST_MONGODB_URI
  ? process.env.TEST_MONGODB_URI.replace(/\/([^/?]+)(\?|$)/, '/$1-address$2')
  : null;
const skip = !URI ? 'TEST_MONGODB_URI not set' : false;

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-address-tests-only';

test('HTTP: the owner\'s details and the contract address', { skip }, async (t) => {
  if (!/test/i.test(new URL(URI).pathname)) throw new Error('Database name must contain "test"');
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();

  const { createApp } = require('../app');
  const User = require('../models/User');
  const Vehicle = require('../models/Vehicle');
  const Contract = require('../models/Contract');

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

  await User.create({ name: 'A', email: 'a@addr.local', phone: '9100000001', password: 'secret-a1' });
  await User.create({ name: 'B', email: 'b@addr.local', phone: '9100000002', password: 'secret-b1' });
  const A = (await call('POST', '/api/auth/login', { body: { emailOrPhone: 'a@addr.local', password: 'secret-a1' } })).json;
  const token = A.token;

  await t.test('my details: name, phone and address saved, and shown by /me', async () => {
    const r = await call('PUT', '/api/auth/me', {
      token,
      body: { name: '  Soman   P ', phone: '98470 12345', address: 'Ponkunnam P.O.,\nKottayam 686506' }
    });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(
      { name: r.json.user.name, phone: r.json.user.phone, address: r.json.user.address },
      { name: 'Soman P', phone: '98470 12345', address: 'Ponkunnam P.O., Kottayam 686506' }
    );
    const me = (await call('GET', '/api/auth/me', { token })).json;
    assert.equal(me.address, 'Ponkunnam P.O., Kottayam 686506');
    // The new phone signs in.
    const again = await call('POST', '/api/auth/login', { body: { emailOrPhone: '98470 12345', password: 'secret-a1' } });
    assert.equal(again.status, 200);
  });

  await t.test('my details: only what is sent changes; blank address clears it', async () => {
    let r = await call('PUT', '/api/auth/me', { token, body: { name: 'Soman' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.user.address, 'Ponkunnam P.O., Kottayam 686506', 'address left alone');
    assert.equal(r.json.user.phone, '98470 12345');
    r = await call('PUT', '/api/auth/me', { token, body: { address: '' } });
    assert.equal(r.json.user.address, null);
    assert.equal((await User.findOne({ email: 'a@addr.local' }).lean()).address, undefined);
  });

  await t.test('my details: refused with a Malayalam reason', async () => {
    const cases = [
      [{ name: '   ' }, /പേര്/],
      [{ name: 'x'.repeat(81) }, /പേര്/],
      [{ phone: '' }, /ഫോൺ/], // a password account signs in with it
      [{ phone: 'call me' }, /ഫോൺ/],
      [{ phone: '9100000002' }, /മറ്റൊരു അക്കൗണ്ടിലുണ്ട്/], // B's
      [{ address: 'x'.repeat(201) }, /വിലാസം/],
      [{ address: ['a'] }, /വിലാസം/]
    ];
    for (const [body, reason] of cases) {
      const r = await call('PUT', '/api/auth/me', { token, body });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.match(r.json.message, reason, JSON.stringify(body));
    }
    assert.equal((await call('PUT', '/api/auth/me', { body: { name: 'X' } })).status, 401, 'signed in only');
    const saved = await User.findOne({ email: 'a@addr.local' }).lean();
    assert.equal(saved.name, 'Soman');
    assert.equal(saved.phone, '98470 12345');
  });

  const vehicle = await Vehicle.create({
    vehicleNumber: 'KL 07 AZ 3312', userId: A.user.id, model: 'M', manufacturer: 'X',
    insuranceExpiry: new Date(2027, 0, 1), taxDate: new Date(2027, 0, 1), testDate: new Date(2027, 0, 1),
    pollutionDate: new Date(2027, 0, 1), classificationId: new mongoose.Types.ObjectId()
  });
  const contractBody = {
    contractName: 'School', rate: 1800, vehicleId: String(vehicle._id), averageDistance: 40,
    contractEndDate: '2027-03-31T00:00:00.000', contactPhone: '9400000000'
  };
  let contractId;

  await t.test('contract: address saved when added, kept by an older app\'s edit, cleared when blanked', async () => {
    let r = await call('POST', '/api/contracts', { token, body: { ...contractBody, address: 'Kakkanad,\nErnakulam 682030' } });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.address, 'Kakkanad, Ernakulam 682030');
    contractId = r.json._id;

    // An older APK sends no address: the saved one stays.
    r = await call('PUT', `/api/contracts/${contractId}`, { token, body: { ...contractBody, rate: 1900 } });
    assert.equal(r.status, 200);
    assert.equal(r.json.rate, 1900);
    assert.equal(r.json.address, 'Kakkanad, Ernakulam 682030');

    r = await call('PUT', `/api/contracts/${contractId}`, { token, body: { ...contractBody, address: 'Kalamassery' } });
    assert.equal(r.json.address, 'Kalamassery');

    r = await call('PUT', `/api/contracts/${contractId}`, { token, body: { ...contractBody, address: null } });
    assert.equal(r.status, 200);
    assert.equal(r.json.address, undefined);
    assert.equal((await Contract.findById(contractId).lean()).address, undefined);

    r = await call('POST', '/api/contracts', { token, body: { ...contractBody, address: 'x'.repeat(201) } });
    assert.equal(r.status, 400);
    assert.match(r.json.message, /വിലാസം/);
  });

  await t.test('the bill prints both addresses', async () => {
    await call('PUT', '/api/auth/me', { token, body: { address: 'Ponkunnam P.O., Kottayam 686506' } });
    await call('PUT', `/api/contracts/${contractId}`, { token, body: { ...contractBody, address: 'Kakkanad, Ernakulam 682030' } });
    // Every text the route writes into the PDF (its words are not
    // readable back out of the finished file).
    const PDFDocument = require('pdfkit');
    const original = PDFDocument.prototype.text;
    const written = [];
    PDFDocument.prototype.text = function (value, ...rest) {
      written.push(String(value));
      return original.call(this, value, ...rest);
    };
    try {
      const response = await fetch(`${base}/api/reports/contract-billing/${contractId}?lang=en`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'application/pdf');
      await response.arrayBuffer();
    } finally {
      PDFDocument.prototype.text = original;
    }
    assert.ok(written.includes('Ponkunnam P.O., Kottayam 686506'), 'from: the owner');
    assert.ok(written.includes('Kakkanad, Ernakulam 682030'), 'to: the customer');
    assert.ok(written.includes('Approved rate') && !written.includes('Signature'));
  });
});
