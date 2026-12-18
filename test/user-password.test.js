// The password hook on User: hashes a new or changed password, and marks
// when it changed so older sign-ins stop working.
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const URI = process.env.TEST_MONGODB_URI
  ? process.env.TEST_MONGODB_URI.replace(/\/([^/?]+)(\?|$)/, '/$1-password$2')
  : null;
const skip = !URI ? 'TEST_MONGODB_URI not set' : false;

test('User password hook', { skip }, async (t) => {
  if (!/test/i.test(new URL(URI).pathname)) throw new Error('Database name must contain "test"');
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  const User = require('../models/User');
  t.after(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const user = await User.create({ name: 'Owner', email: 'o@test.local', phone: '9000000001', password: 'first-pass1' });

  await t.test('a first password is hashed, with no cut-off', async () => {
    const saved = await User.findById(user._id).select('+password');
    assert.notEqual(saved.password, 'first-pass1');
    assert.ok(await bcrypt.compare('first-pass1', saved.password));
    assert.equal(saved.passwordChangedAt ?? null, null);
  });

  await t.test('a changed password is hashed and marks the change', async () => {
    const saved = await User.findById(user._id).select('+password');
    const before = Date.now();
    saved.password = 'second-pass2';
    await saved.save();
    const again = await User.findById(user._id).select('+password');
    assert.ok(await bcrypt.compare('second-pass2', again.password));
    assert.equal(await bcrypt.compare('first-pass1', again.password), false);
    assert.ok(again.passwordChangedAt instanceof Date);
    assert.ok(again.passwordChangedAt.getTime() <= before, 'one second back, so the new token stays valid');
  });

  await t.test('saving something else leaves the hash alone', async () => {
    const saved = await User.findById(user._id).select('+password');
    const hash = saved.password;
    saved.name = 'Owner K';
    await saved.save();
    const again = await User.findById(user._id).select('+password');
    assert.equal(again.password, hash);
    assert.ok(await bcrypt.compare('second-pass2', again.password));
  });
});
