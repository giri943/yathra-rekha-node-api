// What a person types or taps while entering work in Telegram, read the way
// they mean it; and button data that isn't ours (or is tampered) refused.

const test = require('node:test');
const assert = require('node:assert/strict');
const ef = require('../services/telegram/entryFormat');
const { checkTelegramHtml } = require('./telegramHtml');

const at = (y, m, d) => new Date(y, m - 1, d, 10, 0);

test('savari summary: the fare is shown on the vehicle\'s own base distance', () => {
  const math = require('../services/tripMath');
  const summaryFor = (rates, endKm) => {
    const draft = { type: 'savari', startKm: 1000, endKm, clientName: 'Fathima', fare: null };
    draft.fare = math.savariFare(endKm - 1000, rates.fixedRateFor5Km, rates.perKmRate, rates.baseKm);
    const view = { rates, money: math.tripMoney(draft, { rates }), vehicleNumber: 'KL-07', driverName: 'Girish', date: at(2026, 12, 18) };
    return ef.tripSummary('n1', draft, view, at(2026, 12, 18)).text;
  };
  const tenKm = { fixedRateFor5Km: 800, perKmRate: 35, baseKm: 10, operationalCostPerKm: 0 };
  const long = summaryFor(tenKm, 1018);
  assert.match(long, /നിരക്ക്: <b>₹1,080<\/b>/);
  assert.match(long, /ആദ്യ 10 കി\.മീ ₹800 \+ 8 കി\.മീ × ₹35/);
  checkTelegramHtml(long);
  assert.match(summaryFor(tenKm, 1008), /ആദ്യ 10 കി\.മീ ₹800(?! \+)/);
  const fiveKm = { fixedRateFor5Km: 600, perKmRate: 35, baseKm: 5, operationalCostPerKm: 0 };
  assert.match(summaryFor(fiveKm, 1018), /ആദ്യ 5 കി\.മീ ₹600 \+ 13 കി\.മീ × ₹35/);
});

test('numbers as people type them', () => {
  assert.equal(ef.parseNumber('12345'), 12345);
  assert.equal(ef.parseNumber('12,345'), 12345);
  assert.equal(ef.parseNumber('12345 km'), 12345);
  assert.equal(ef.parseNumber('12345 കി.മീ'), 12345);
  assert.equal(ef.parseNumber('₹2,000'), 2000);
  assert.equal(ef.parseNumber('2000 രൂപ'), 2000);
  assert.equal(ef.parseNumber('Rs. 500'), 500);
  assert.equal(ef.parseNumber('20 litres'), 20);
  assert.equal(ef.parseNumber('12.5'), 12.5);
  assert.equal(ef.parseNumber('six hundred'), null);
  assert.equal(ef.parseNumber('-5'), null);
  assert.equal(ef.parseNumber(''), null);
  assert.equal(ef.parseNumber('1e5'), null);
});

test('dates: with or without a year; never a day that does not exist', () => {
  const today = at(2026, 11, 30);
  const day = (text) => {
    const r = ef.parseEntryDate(text, today);
    return r.date ? [r.date.getFullYear(), r.date.getMonth() + 1, r.date.getDate()] : r.error;
  };
  assert.deepEqual(day('25/11'), [2026, 11, 25]);
  assert.deepEqual(day('5-11-2026'), [2026, 11, 5]);
  assert.deepEqual(day('05.11.26'), [2026, 11, 5]);
  assert.deepEqual(day('25/12'), [2025, 12, 25], 'no year and still ahead: last year\'s');
  assert.deepEqual(day('1/12/2026'), [2026, 12, 1], 'a typed year is kept');
  assert.match(day('31/02'), /ശരിയല്ല/);
  assert.match(day('yesterday'), /മനസ്സിലായില്ല/);
  assert.match(day('1/1/2019'), /എടുക്കാൻ പറ്റില്ല/);
  assert.match(day('1/1/2028'), /എടുക്കാൻ പറ്റില്ല/);
});

test('button data: ours is read, anything else refused', () => {
  const id = '0123456789abcdef01234567';
  assert.deepEqual(ef.parseCallback('f:ab12cd34:veh:none'), { kind: 'flow', nonce: 'ab12cd34', action: 'veh', arg: 'none' });
  assert.deepEqual(ef.parseCallback('m:trip'), { kind: 'menu', item: 'trip' });
  assert.deepEqual(ef.parseCallback(`o:t:${id}`), { kind: 'open', what: 't', id });
  assert.deepEqual(ef.parseCallback(`dy:e:${id}`), { kind: 'delete', what: 'e', id });
  assert.deepEqual(ef.parseCallback('r:e:2'), { kind: 'recent', what: 'e', page: 2 });
  assert.deepEqual(ef.parseCallback(`b:${id}:202611:en`), { kind: 'bill', contractId: id, year: 2026, month: 11, lang: 'en' });
  assert.deepEqual(ef.parseCallback(`d:${id}:p`), { kind: 'driver', driverId: id, action: 'p' });
  assert.deepEqual(ef.parseCallback('x:202611'), { kind: 'expenses', year: 2026, month: 11 });
  assert.deepEqual(ef.parseCallback('m:expenses'), { kind: 'menu', item: 'expenses' });
  assert.equal(ef.parseCallback('x:202613'), null);
  assert.equal(ef.parseCallback('x:201912'), null);

  for (const bad of [
    'm:everything', `o:x:${id}`, 'o:t:not-an-id', `o:t:${id}:extra`, `b:${id}:202613`,
    `b:${id}:202611:fr`, `d:${id}:z`, 'f:short:veh', 'r:t:-1', 'pay:a:x', '', null
  ]) {
    assert.equal(ef.parseCallback(bad), null, String(bad));
  }
});

test('every button fits Telegram\'s 64 bytes', () => {
  const id = '0123456789abcdef01234567';
  const longest = [
    `f:ab12cd34:con:${id}`, `dy:t:${id}`, `b:${id}:202611:ml`, `d:${id}:t`, 'f:ab12cd34:cat:maintenance'
  ];
  for (const data of longest) assert.ok(Buffer.byteLength(data) <= 64, data);
});

test('a shared can splits into equal shares that add up exactly', () => {
  const amounts = (shares) => shares.map((s) => s.amount);
  const litres = (shares) => shares.map((s) => s.litres);
  const sum = (list) => Math.round(list.reduce((a, b) => a + b, 0) * 100) / 100;

  const three = ef.splitShares(4000, 40, 3);
  assert.deepEqual(amounts(three), [1334, 1333, 1333], 'whole rupees, the odd rupee to the first');
  assert.deepEqual(litres(three), [13.34, 13.33, 13.33]);
  assert.equal(sum(amounts(three)), 4000);
  assert.equal(sum(litres(three)), 40);

  assert.deepEqual(amounts(ef.splitShares(3000, null, 2)), [1500, 1500]);
  assert.deepEqual(litres(ef.splitShares(3000, null, 2)), [null, null], 'no litres entered, none made up');

  const paise = ef.splitShares(1000.5, null, 3);
  assert.equal(sum(amounts(paise)), 1000.5, 'paise kept when the bill has them');
});

test('the HTML check catches what Telegram would refuse', () => {
  assert.doesNotThrow(() => checkTelegramHtml('<b>a</b>\n<blockquote expandable><i>b</i> &amp; c</blockquote>'));
  assert.throws(() => checkTelegramHtml('<b>open'), /Unclosed/);
  assert.throws(() => checkTelegramHtml('<b><i>x</b></i>'), /closes/);
  assert.throws(() => checkTelegramHtml('<blockquote><blockquote>x</blockquote></blockquote>'), /inside a quote/);
  assert.throws(() => checkTelegramHtml('<div>x</div>'), /not allowed/);
  assert.throws(() => checkTelegramHtml('a < b'), /Unescaped/);
  assert.throws(() => checkTelegramHtml('Tom & Jerry'), /Unescaped "&"/);
});

test('a driver\'s summary lists other numbers under the main one', () => {
  const totals = {
    thisMonth: { tripCount: 0, salary: 0 },
    lastMonth: null,
    unpaid: { salary: 0, tripCount: 0 },
    allTime: {}
  };
  const today = new Date(2026, 11, 15);
  const driver = { _id: 'd1', name: 'Manoj', phone: '9847000001', otherPhones: ['9847000002', ''] };
  const { text } = ef.driverSummaryText(driver, totals, today);
  assert.match(text, /Manoj<\/b> · \+91 98470 00001/);
  assert.match(text, /\n📞 \+91 98470 00002/);
  assert.equal((text.match(/📞/g) || []).length, 1, 'a blank number is not shown');
  const old = ef.driverSummaryText({ _id: 'd2', name: 'Raju', phone: '9847000003' }, totals, today);
  assert.ok(!old.text.includes('📞'), 'a driver from before other numbers');
});
