const test = require('node:test');
const assert = require('node:assert/strict');
const fmt = require('../services/telegram/format');

// Kerala wall clock in local fields, as businessNow() gives it.
const at = (y, m, d, h = 10, min = 0) => new Date(y, m - 1, d, h, min);

test('money: whole rupees, Indian grouping, sign kept', () => {
  assert.equal(fmt.money(1500), '₹1,500');
  assert.equal(fmt.money(123456.6), '₹1,23,457');
  assert.equal(fmt.money(-2500), '-₹2,500');
  assert.equal(fmt.money(null), '₹0');
});

test('html in names is escaped', () => {
  assert.equal(fmt.escapeHtml('A & B <x>'), 'A &amp; B &lt;x&gt;');
});

test('document schedule matches the app (ReminderService.remindsOn)', () => {
  const reminded = [];
  for (let d = 40; d >= -30; d--) if (fmt.remindsOn(d)) reminded.push(d);
  assert.deepEqual(reminded, [
    30, 7, 6, 5, 4, 3, 2, 1, 0,
    -1, -2, -3, -4, -5, -6, -7, -14, -21, -28
  ]);
});

test('documents due: the whole picture, most urgent first', () => {
  const today = at(2026, 11, 12, 9);
  const vehicles = [{
    vehicleNumber: 'KL-07-AB-1234',
    insuranceExpiry: at(2026, 11, 17, 0), // 5 days
    taxDate: at(2026, 11, 10, 0),          // 2 days ago
    testDate: at(2027, 3, 1, 0),           // far
    pollutionDate: at(2026, 11, 25, 0)     // 13 days: not a reminder day, still listed
  }];
  const due = fmt.documentsDue(vehicles, today);
  assert.deepEqual(due.map((d) => [d.label, d.daysLeft]), [
    ['ടാക്സ്', -2], ['ഇൻഷുറൻസ്', 5], ['പൊള്യൂഷൻ', 13]
  ]);

  const message = fmt.documentsMessage(due);
  assert.match(message, /^☀️ <b>സുപ്രഭാതം!<\/b>/, 'the morning message greets');
  // Expired and coming up in separate sections, each with its count.
  assert.match(message, /🔴 <b>തീർന്നുപോയവ<\/b> \(1\)\n<blockquote><b>KL-07-AB-1234<\/b>-ന്റെ ടാക്സ്\n2 ദിവസം മുമ്പ് തീർന്നു \(10 നവം\)<\/blockquote>/);
  assert.match(message, /🗓️ <b>അടുത്ത 30 ദിവസത്തിൽ തീരുന്നവ<\/b> \(2\)\n<blockquote>🟠 <b>KL-07-AB-1234<\/b>-ന്റെ ഇൻഷുറൻസ്\n5 ദിവസത്തിൽ തീരും \(17 നവം\)/);
  assert.match(message, /🟡 <b>KL-07-AB-1234<\/b>-ന്റെ പൊള്യൂഷൻ\n13 ദിവസത്തിൽ തീരും \(25 നവം\)<\/blockquote>/);
  assert.ok(message.indexOf('തീർന്നുപോയവ') < message.indexOf('അടുത്ത 30 ദിവസത്തിൽ'), 'expired first');
  assert.match(message, /<\/blockquote>\n⚠️ <b>എത്രയും വേഗം പുതുക്കണേ\.<\/b>/, 'an overdue document gets a nudge, under the expired');

  // The button lists the same, any day.
  const all = fmt.documentsDue(vehicles, today, { all: true });
  assert.equal(all.length, 3);
  const button = fmt.documentsMessage(all, { all: true });
  assert.doesNotMatch(button, /സുപ്രഭാതം/, 'the button just answers');
  assert.ok(button.startsWith('🚗 <b>വാഹന രേഖകൾ</b>\n\n🔴 <b>തീർന്നുപോയവ</b>'), 'the same two sections');
  assert.match(fmt.documentsMessage([], { all: true }), /ഒരു രേഖയും കരാറും തീരുന്നില്ല/);
});

test('morning documents: sent daily while anything is expired, else on reminder days', () => {
  const today = at(2026, 11, 30, 9);
  const morning = (dates) => fmt.documentsDue([{ vehicleNumber: 'KL 07 BX 7788', ...dates }], today)
    .map((d) => [d.label, d.daysLeft]);

  // Expired 10 days ago (not a weekly day) plus 2 days left: both listed.
  assert.deepEqual(morning({ taxDate: at(2026, 11, 20, 0), insuranceExpiry: at(2026, 12, 2, 0) }), [
    ['ടാക്സ്', -10], ['ഇൻഷുറൻസ്', 2]
  ]);
  // Only an old expiry, off its weekly day: still every morning until renewed.
  assert.deepEqual(morning({ taxDate: at(2026, 11, 20, 0) }), [['ടാക്സ്', -10]]);
  // Nothing expired, 13 and 20 days left: neither is a reminder day, so no message.
  assert.deepEqual(morning({ taxDate: at(2026, 12, 13, 0), testDate: at(2026, 12, 20, 0) }), []);
  // ...but once one reaches a reminder day, the other comes along.
  assert.deepEqual(morning({ taxDate: at(2026, 12, 5, 0), testDate: at(2026, 12, 20, 0) }), [
    ['ടാക്സ്', 5], ['ടെസ്റ്റ്', 20]
  ]);
  // Beyond 30 days is never listed.
  assert.deepEqual(morning({ taxDate: at(2027, 2, 1, 0) }), []);
});

test('scheduled messages: once each, at their hour', () => {
  const fresh = { documents: true, salary: true, monthly: true, evening: true, sent: {} };
  const jobs = (now, settings = fresh) => fmt.dueJobs(now, settings).map((j) => j.job);

  assert.deepEqual(jobs(at(2026, 11, 12, 8, 59)), []);
  assert.deepEqual(jobs(at(2026, 11, 12, 9, 0)), ['documents']);
  assert.deepEqual(jobs(at(2026, 11, 12, 19, 0)), ['documents', 'salary']);
  assert.deepEqual(jobs(at(2026, 12, 1, 9, 5)), ['documents', 'monthly']);

  assert.deepEqual(jobs(at(2026, 11, 12, 20, 29)), ['documents', 'salary']);
  assert.deepEqual(jobs(at(2026, 11, 12, 20, 30)), ['documents', 'salary', 'evening']);

  const sentToday = { ...fresh, sent: { documents: '2026-11-12', salary: '2026-11-12' } };
  assert.deepEqual(jobs(at(2026, 11, 12, 19, 5), sentToday), []);
  const allSent = { ...fresh, sent: { ...sentToday.sent, evening: '2026-11-12' } };
  assert.deepEqual(jobs(at(2026, 11, 12, 20, 35), allSent), []);
  assert.deepEqual(jobs(at(2026, 11, 12, 20, 30), { ...fresh, evening: false }), ['documents', 'salary']);
  assert.deepEqual(jobs(at(2026, 11, 13, 9, 0), sentToday), ['documents']);

  const salaryOff = { ...fresh, salary: false };
  assert.deepEqual(jobs(at(2026, 11, 12, 19, 0), salaryOff), ['documents']);

  const reportSent = { ...fresh, sent: { monthly: '2026-12' } };
  assert.deepEqual(jobs(at(2026, 12, 1, 9, 5), reportSent), ['documents']);
});

const trip = (overrides) => ({
  _id: Math.random().toString(16).slice(2),
  tripType: 'contract',
  clientName: 'ABC School',
  driverId: 'd1',
  driverName: 'Girish',
  driverSalary: 750,
  tripDate: at(2026, 11, 12, 0),
  vehicleNumber: 'KL-07-AB-1234',
  ...overrides
});

test('salary: grouped per driver, largest first, trips oldest first', () => {
  const groups = fmt.groupByDriver([
    trip({ driverSalary: 750 }),
    trip({ driverSalary: 500, tripDate: at(2026, 11, 10, 0), driverName: 'Giri' }),
    trip({ driverId: 'd2', driverName: 'Raju', driverSalary: 2250 }),
    // From before driver ids: grouped by name.
    trip({ driverId: null, driverName: 'Old Kumar', driverSalary: 100 })
  ]);
  assert.deepEqual(groups.map((g) => [g.driverName, g.amount, g.trips.length]), [
    ['Raju', 2250, 1],
    ['Girish', 1250, 2], // newest trip's name
    ['Old Kumar', 100, 1]
  ]);
  assert.equal(new Date(groups[1].trips[0].tripDate).getDate(), 10);
});

test('salary message lists each trip it is for', () => {
  const today = at(2026, 11, 12, 19);
  const [group] = fmt.groupByDriver([
    trip({ driverSalary: 750 }),
    trip({ tripType: 'savari', clientName: 'Ramesh', distance: 45.2, driverSalary: 500,
      tripDate: at(2026, 11, 11, 0) }),
    trip({ driverSalary: 250, tripDate: at(2026, 11, 3, 0), vehicleNumber: null })
  ]);
  const text = fmt.salaryMessage(group, today);

  // The two ABC School runs share a line; the savari trip has its own.
  // Groups by their latest trip, so the run ending today comes last.
  assert.equal(text, [
    '⏳ <b>Girish-ന് ₹1,500</b> കൊടുക്കാനുണ്ട്',
    '<i>3 ട്രിപ്പ് · 3 നവം – ഇന്ന്</i>',
    '',
    '<blockquote><b>ഇന്നലെ</b> · Ramesh',
    'സവാരി, 45 കി.മീ · KL-07-AB-1234 → <b>₹500</b>',
    '',
    '<b>ABC School</b> · കരാർ × 2',
    '3 നവം – ഇന്ന് · KL-07-AB-1234 → <b>₹1,000</b></blockquote>'
  ].join('\n'));

  // One or two trips: shown open.
  const [small] = fmt.groupByDriver([trip({ driverSalary: 750 })]);
  assert.match(fmt.salaryMessage(small, today), /\n<blockquote><b>ഇന്ന്<\/b>/);
});

test('a long list keeps the newest trips and sums the rest', () => {
  const today = at(2026, 11, 25, 19);
  const trips = [];
  for (let d = 1; d <= 25; d++) {
    trips.push(trip({ tripType: 'savari', clientName: `Client ${d}`, tripDate: at(2026, 11, d, 0), driverSalary: 100 }));
  }
  const [group] = fmt.groupByDriver(trips);
  const text = fmt.salaryMessage(group, today);
  const lines = text.split('\n');

  assert.equal(lines[0], '⏳ <b>Girish-ന് ₹2,500</b> കൊടുക്കാനുണ്ട്');
  assert.equal(lines[1], '<i>25 ട്രിപ്പ് · 1 നവം – ഇന്ന്</i>');
  assert.equal(lines[3], '<blockquote expandable>…പഴയ 5 ട്രിപ്പ് കൂടി → <b>₹500</b>');
  assert.equal((text.match(/ → <b>₹100<\/b>/g) || []).length, fmt.MAX_TRIP_LINES);
  assert.match(lines[lines.length - 2], /^<b>ഇന്ന്<\/b> /, 'the newest last');
  assert.ok(text.length < 4096, 'fits one Telegram message');
});

test('a month of one school run is one line, not twenty-five', () => {
  const today = at(2026, 11, 25, 19);
  const trips = [];
  for (let d = 1; d <= 25; d++) trips.push(trip({ tripDate: at(2026, 11, d, 0), driverSalary: 250 }));
  const text = fmt.salaryMessage(fmt.groupByDriver(trips)[0], today);
  assert.ok(text.endsWith([
    '<blockquote><b>ABC School</b> · കരാർ × 25',
    '1 നവം – ഇന്ന് · KL-07-AB-1234 → <b>₹6,250</b></blockquote>'
  ].join('\n')));
});

test('paid button, confirmation and the settled message', () => {
  const notice = {
    _id: '0123456789abcdef01234567',
    driverName: 'Girish',
    amount: 1500,
    text: '💰 <b>Girish</b>: ₹1,500 ബാക്കി'
  };
  const button = fmt.payKeyboard(notice).inline_keyboard[0][0];
  assert.equal(button.text, '✅ Girish-ന് ₹1,500 കൊടുത്തു');
  assert.deepEqual(fmt.parsePayCallback(button.callback_data),
    { action: 'ask', noticeId: notice._id });

  const [yes, no] = fmt.confirmKeyboard(notice).inline_keyboard[0];
  assert.equal(fmt.parsePayCallback(yes.callback_data).action, 'yes');
  assert.equal(fmt.parsePayCallback(no.callback_data).action, 'no');
  assert.ok(Buffer.byteLength(yes.callback_data) <= 64); // Telegram's limit
  assert.match(fmt.confirmText(notice), /Girish-ന് ₹1,500 കൊടുത്തോ\?/);

  const settled = fmt.settledText(notice, { amount: 1500, by: 'Girish Soman', at: at(2026, 11, 12, 19, 12) });
  assert.match(settled, /✅ <b>₹1,500 കൊടുത്തു<\/b>, കണക്കിൽ ചേർത്തു 👍\n12 നവം, 7:12 PM · Girish Soman$/);

  const partial = fmt.settledText(notice, { amount: 750, by: null, at: at(2026, 11, 12, 9, 5) });
  assert.match(partial, /₹750 കൊടുത്തു<\/b>, കണക്കിൽ ചേർത്തു 👍\n12 നവം, 9:05 AM\n\(ബാക്കി ട്രിപ്പുകൾ/);

  assert.equal(fmt.parsePayCallback('pay:x:0123456789abcdef01234567'), null);
  assert.equal(fmt.parsePayCallback('pay:y:not-an-id'), null);
  assert.equal(fmt.parsePayCallback(undefined), null);
});

test('month message: the result first, the action next, the rest folded', () => {
  const dashboard = {
    year: 2026,
    month: 12,
    previousIsToDate: true,
    today: { tripCount: 0, revenue: 0 },
    summary: {
      tripCount: 3, contractTripCount: 2, savariTripCount: 1,
      revenue: 4800, driverSalary: 1200, otherExpense: 2000, profit: 1600
    },
    previous: { tripCount: 2, otherExpense: 500, profit: 1200 },
    unpaidDriverSalary: { amount: 450, tripCount: 1 },
    clients: [{ clientName: 'സെന്റ് മേരീസ് സ്കൂൾ', revenue: 3600, tripCount: 2 }],
    vehicles: [{ vehicleNumber: 'KL 07 CD 1045', tripCount: 1, profit: 1350 }]
  };

  // The month so far, as the owner's own example reads now.
  assert.equal(fmt.monthMessage(dashboard, { soFar: true }), [
    '📊 <b>ഡിസംബർ 2026 · ഇതുവരെ</b>',
    '',
    '👍 <b>ലാഭം ₹1,600</b>',
    '<i>₹4,800 വരവ് − ₹3,200 ചെലവ്</i>',
    '<i>കഴിഞ്ഞ മാസം ഇതേ ദിവസം വരെ: ലാഭം ₹1,200 ▲</i>',
    '',
    '⏳ ഡ്രൈവർക്ക് കൊടുക്കാനുണ്ട്: <b>₹450</b>',
    '',
    '<blockquote expandable>🚕 3 ട്രിപ്പ് · കരാർ 2 · സവാരി 1',
    '☀️ ഇന്ന്: 0 ട്രിപ്പ്',
    '🧑‍✈️ ഡ്രൈവർ ശമ്പളം: ₹1,200',
    '🧾 മറ്റ് ചെലവ്: ₹2,000',
    '🏆 കൂടുതൽ ഓട്ടം: സെന്റ് മേരീസ് സ്കൂൾ ₹3,600</blockquote>'
  ].join('\n'));
  assert.deepEqual(fmt.monthKeyboard(dashboard, { soFar: true }).inline_keyboard.flat().map((b) => b.callback_data),
    ['v:202612', 'x:202612', 'm:salary']);

  // The 1st-of-month report: a whole month, no "today", no salary line;
  // vehicles follow in their own message, so only the expenses button.
  const report = fmt.monthMessage({ ...dashboard, previousIsToDate: false });
  assert.match(report, /^📊 <b>ഡിസംബർ 2026-ലെ കണക്ക്<\/b>\n\n👍 <b>ലാഭം ₹1,600<\/b>/);
  assert.match(report, /<i>കഴിഞ്ഞ മാസം: ലാഭം ₹1,200 ▲<\/i>/);
  assert.doesNotMatch(report, /ഇന്ന്|കൊടുക്കാനുണ്ട്|KL 07 CD 1045/);
  assert.deepEqual(fmt.monthKeyboard(dashboard).inline_keyboard.flat().map((b) => b.callback_data), ['x:202612']);

  // A loss reads as one, in the same place; worse than last month: ▼.
  const loss = fmt.monthMessage({
    ...dashboard,
    summary: { ...dashboard.summary, driverSalary: 3000, otherExpense: 2400, profit: -600 },
    unpaidDriverSalary: { amount: 0, tripCount: 0 }
  }, { soFar: true });
  assert.match(loss, /\n🔻 <b>നഷ്ടം ₹600<\/b>\n<i>₹4,800 വരവ് − ₹5,400 ചെലവ്<\/i>\n<i>കഴിഞ്ഞ മാസം ഇതേ ദിവസം വരെ: ലാഭം ₹1,200 ▼<\/i>/);
  assert.doesNotMatch(loss, /കൊടുക്കാനുണ്ട്/, 'nothing owed, no line');

  // Nothing yet this month: said plainly, no zeros. No last month: no line.
  const empty = fmt.monthMessage({
    ...dashboard,
    summary: { tripCount: 0, contractTripCount: 0, savariTripCount: 0, revenue: 0, driverSalary: 0, otherExpense: 0, profit: 0 }
  }, { soFar: true });
  assert.match(empty, /ഈ മാസം ഇതുവരെ ട്രിപ്പോ ചെലവോ ചേർത്തിട്ടില്ല/);
  assert.doesNotMatch(fmt.monthMessage({ ...dashboard, previous: { tripCount: 0, otherExpense: 0, profit: 0 } }, { soFar: true }), /കഴിഞ്ഞ മാസം/);
});

test('chat name from Telegram', () => {
  assert.equal(fmt.chatName({ first_name: 'Girish', last_name: 'Soman' }), 'Girish Soman');
  assert.equal(fmt.chatName({ username: 'giri' }), '@giri');
  assert.equal(fmt.chatName(undefined), '');
});

test('contracts: reminded 30 days before and the last week, never after', () => {
  const reminded = [];
  for (let d = 40; d >= -10; d--) if (fmt.contractRemindsOn(d)) reminded.push(d);
  assert.deepEqual(reminded, [30, 7, 6, 5, 4, 3, 2, 1, 0]);

  const today = at(2026, 11, 12, 9);
  const contracts = [
    { contractName: 'ABC School', contractEndDate: at(2026, 11, 19, 0) }, // 7 days
    { contractName: 'Old job', contractEndDate: at(2026, 11, 1, 0) },     // ended
    { contractName: 'Hospital', contractEndDate: at(2026, 11, 12, 0) },   // today
    { contractName: 'Later', contractEndDate: at(2026, 11, 25, 0) }       // 13 days
  ];
  assert.deepEqual(fmt.contractsDue(contracts, today).map((c) => [c.name, c.daysLeft]),
    [['Hospital', 0], ['ABC School', 7]]);
  // The button: everything ending within 30 days, still not the ended one.
  assert.deepEqual(fmt.contractsDue(contracts, today, { all: true }).map((c) => c.name),
    ['Hospital', 'ABC School', 'Later']);
});

test('the morning message: documents, then contracts; either alone', () => {
  const doc = { vehicleNumber: 'KL-07-AB-1234', label: 'ഇൻഷുറൻസ്', expiry: at(2026, 11, 17), daysLeft: 5 };
  const contract = { name: 'ABC School', endDate: at(2026, 11, 19), daysLeft: 7 };

  const both = fmt.documentsMessage([doc], { contracts: [contract] });
  assert.ok(both.startsWith(
    '☀️ <b>സുപ്രഭാതം!</b>\n<i>ഇന്ന് ശ്രദ്ധിക്കേണ്ട കാര്യങ്ങൾ</i>\n\n🚗 <b>വാഹന രേഖകൾ</b>\n\n' +
    '🗓️ <b>അടുത്ത 30 ദിവസത്തിൽ തീരുന്നവ</b> (1)\n<blockquote>🟠 <b>KL-07-AB-1234</b>-ന്റെ ഇൻഷുറൻസ്\n'
  ));
  assert.ok(both.indexOf('🚗') < both.indexOf('📄'), 'documents first');
  assert.ok(both.includes(
    '\n\n📄 <b>തീരാറായ കരാറുകൾ</b> (1)\n<blockquote><b>ABC School</b>\n7 ദിവസത്തിൽ തീരും (19 നവം)</blockquote>'
  ));
  assert.doesNotMatch(both, /എത്രയും വേഗം|തീർന്നുപോയവ/, 'nothing expired: no expired section, no nudge');

  const onlyContract = fmt.documentsMessage([], { contracts: [{ ...contract, daysLeft: 1 }] });
  assert.match(onlyContract, /^☀️ .*\n.*\n\n📄 /);
  assert.ok(onlyContract.includes('ABC School</b>\nനാളെ തീരും'));
  assert.doesNotMatch(onlyContract, /🚗/);
  assert.match(fmt.documentsMessage([], { contracts: [{ ...contract, daysLeft: 0 }] }), /ഇന്ന് തീരും/);
});

test('evening: the day in figures, or a nudge when nothing was entered', () => {
  const now = at(2026, 11, 12, 20, 30);
  const day = (today, profit = 50000) => ({ today, summary: { profit } });

  const busy = fmt.eveningMessage(day({
    tripCount: 3, contractTripCount: 2, savariTripCount: 1, revenue: 6200,
    driverSalary: 600, otherExpense: 200, totalExpense: 800, profit: 5400
  }), now);
  const lines = busy.split('\n');
  assert.deepEqual(lines.slice(0, 7), [
    '🌙 <b>ഇന്നത്തെ കണക്ക്</b> · 12 നവം',
    '',
    '👍 <b>ലാഭം ₹5,400</b>',
    '<i>₹6,200 വരവ് − ₹800 ചെലവ്</i>',
    '🚕 3 ട്രിപ്പ് (കരാർ 2, സവാരി 1)',
    '',
    '📅 ഈ മാസം ഇതുവരെ: ലാഭം ₹50,000'
  ]);
  assert.match(lines[7], /^<i>(നല്ല ദിവസമായിരുന്നു!|ഇന്ന് നന്നായി ഓടി!|കൊള്ളാം, നല്ലൊരു ദിവസം!) 👏<\/i>$/);
  assert.equal(lines.length, 8);
  // The same words all day (a repeat later that night reads the same).
  const busyToday = {
    tripCount: 3, contractTripCount: 2, savariTripCount: 1, revenue: 6200,
    driverSalary: 600, otherExpense: 200, totalExpense: 800, profit: 5400
  };
  assert.equal(fmt.eveningMessage(day(busyToday), at(2026, 11, 12, 22, 45)), busy);

  const salaryOnly = fmt.eveningMessage(day({
    tripCount: 1, contractTripCount: 1, savariTripCount: 0, revenue: 1000,
    driverSalary: 750, otherExpense: 0, totalExpense: 750, profit: 250
  }, -3000), now);
  assert.ok(salaryOnly.includes('<i>₹1,000 വരവ് − ₹750 ചെലവ്</i>'));
  assert.match(salaryOnly, /📅 ഈ മാസം ഇതുവരെ: നഷ്ടം ₹3,000/);

  // A loss today in a good month is put in proportion.
  const badDay = fmt.eveningMessage(day({
    tripCount: 1, contractTripCount: 0, savariTripCount: 1, revenue: 400,
    driverSalary: 100, otherExpense: 900, totalExpense: 1000, profit: -600
  }), now);
  assert.match(badDay, /\n🔻 <b>നഷ്ടം ₹600<\/b>\n<i>₹400 വരവ് − ₹1,000 ചെലവ്<\/i>\n🚕 1 ട്രിപ്പ് \(സവാരി\)\n/,
    'one kind of trip: no "കരാർ 0"');
  assert.match(badDay, /<i>സാരമില്ല, മാസം ലാഭത്തിലാണ്\.<\/i>$/);

  const idle = fmt.eveningMessage(day({ tripCount: 0, otherExpense: 0 }), now);
  assert.match(idle, /^🌙 <b>ഇന്ന് .*<\/b> · 12 നവം\n/);
  assert.match(idle, /ട്രിപ്പ് ഒന്നും/);
  assert.match(idle, /ചേർ(ത്തേക്കണേ|ത്തോളൂ)/);
  const nextDay = fmt.eveningMessage(day({ tripCount: 0, otherExpense: 0 }), at(2026, 11, 13, 20, 30));
  assert.notEqual(idle.split('\n')[1], nextDay.split('\n')[1], 'the nudge varies day to day');

  const idleWithFuel = fmt.eveningMessage(day({ tripCount: 0, otherExpense: 1500 }), now);
  assert.match(idleWithFuel, /🧾 ഇന്നത്തെ ചെലവ്: ₹1,500$/);

  // Not on a day off: a Sunday, or the second idle day running.
  const sunday = at(2026, 11, 15, 20, 30);
  assert.equal(sunday.getDay(), 0);
  assert.equal(fmt.eveningMessage(day({ tripCount: 0, otherExpense: 0 }), sunday), null);
  assert.equal(fmt.eveningMessage(day({ tripCount: 0, otherExpense: 0 }), now, { yesterdayTrips: 0 }), null);
  assert.ok(fmt.eveningMessage(day({ tripCount: 0, otherExpense: 0 }), now, { yesterdayTrips: 3 }));
  // A Sunday he did work still gets its figures.
  assert.match(fmt.eveningMessage(day(busyToday), sunday), /👍 <b>ലാഭം ₹5,400<\/b>/);
});

test('renew: one button per document, data within Telegram\'s 64 bytes', () => {
  const vehicleId = '0123456789abcdef01234567';
  const due = fmt.documentsDue([{
    _id: vehicleId,
    vehicleNumber: 'KL-07-AB-1234',
    insuranceExpiry: at(2026, 11, 17, 0),
    taxDate: at(2026, 11, 10, 0),
    testDate: at(2027, 6, 1, 0),
    pollutionDate: at(2027, 6, 1, 0)
  }], at(2026, 11, 12, 9));

  // Under the message: one button per vehicle, marked by its most urgent.
  const vehicles = fmt.documentsKeyboard(due).inline_keyboard;
  assert.deepEqual(vehicles, [[{ text: '🔴 …1234 (2)', callback_data: `dv:${vehicleId}` }]]);
  assert.deepEqual(fmt.parseDocsCallback(`dv:${vehicleId}`), { action: 'vehicle', vehicleId });
  assert.deepEqual(fmt.parseDocsCallback('dva'), { action: 'all' });
  assert.equal(fmt.parseDocsCallback('dv:nope'), null);
  assert.equal(fmt.documentsKeyboard([]), null);

  // Several vehicles: most urgent first, two to a row.
  const other = '0123456789abcdef01234568';
  const third = '0123456789abcdef01234569';
  const many = fmt.documentsKeyboard([
    { vehicleId: other, vehicleNumber: 'KL 05 Y 9224', daysLeft: 20, field: 'taxDate' },
    { vehicleId, vehicleNumber: 'KL-07-AB-1234', daysLeft: 3, field: 'taxDate' },
    { vehicleId: third, vehicleNumber: 'KL01AK7200', daysLeft: -4, field: 'testDate' }
  ]).inline_keyboard;
  assert.deepEqual(many.map((r) => r.map((b) => b.text)), [['🔴 …7200 (1)', '🟠 …1234 (1)'], ['🟡 …9224 (1)']]);

  // A vehicle's actions: renew each, the RC when set up, and back.
  const rows = fmt.vehicleDocsKeyboard(vehicleId, due, { rcLookup: true }).inline_keyboard;
  assert.deepEqual(rows.map((r) => r.map((b) => b.text)), [
    ['🔄 ടാക്സ് പുതുക്കി', '🔄 ഇൻഷുറൻസ് പുതുക്കി'],
    ['🔎 RC-ൽ നോക്കുക'],
    ['⬅️ എല്ലാ വാഹനങ്ങളും']
  ]);
  for (const button of rows.flat()) assert.ok(Buffer.byteLength(button.callback_data) <= 64);
  assert.deepEqual(fmt.parseRenewCallback(rows[0][0].callback_data),
    { action: 'ask', field: 'taxDate', vehicleId });
  assert.equal(rows[1][0].callback_data, `rc:${vehicleId}`);
  assert.deepEqual(fmt.vehicleDocsKeyboard(vehicleId, due).inline_keyboard.flat().map((b) => b.text),
    ['🔄 ടാക്സ് പുതുക്കി', '🔄 ഇൻഷുറൻസ് പുതുക്കി', '⬅️ എല്ലാ വാഹനങ്ങളും'], 'no RC button when not set up');

  const confirm = fmt.renewConfirmKeyboard('0a1b2c3d').inline_keyboard.flat();
  assert.deepEqual(confirm.map((b) => fmt.parseRenewCallback(b.callback_data).action),
    ['yes', 'change', 'cancel']);
  assert.equal(fmt.parseRenewCallback('ren:x:0123456789abcdef01234567'), null);
  assert.equal(fmt.parseRenewCallback('rny:not-hex!'), null);
  assert.equal(fmt.parseRenewCallback('pay:a:0123456789abcdef01234567'), null);
});

test('renew: the new date as he would type it', () => {
  const today = at(2026, 11, 12, 9);
  const ok = (text) => {
    const { date, error } = fmt.parseExpiryDate(text, today);
    assert.equal(error, undefined, text);
    return fmt.date(date);
  };
  assert.equal(ok('17/11/2027'), '17/11/2027');
  assert.equal(ok('17-11-27'), '17/11/2027');
  assert.equal(ok('1.2.2027'), '01/02/2027');
  assert.equal(ok(' 17 11 2027 '), '17/11/2027');
  assert.equal(ok('13/11/2026'), '13/11/2026'); // tomorrow

  const error = (text) => fmt.parseExpiryDate(text, today).error;
  assert.match(error('hello'), /മനസ്സിലായില്ല/);
  assert.match(error('2027-11-17'), /മനസ്സിലായില്ല/);
  assert.match(error('31/02/2027'), /തീയതി ഇല്ലല്ലോ/);
  assert.match(error('12/11/2026'), /കഴിഞ്ഞുപോയല്ലോ/); // today: not a renewal
  assert.match(error('17/11/2025'), /കഴിഞ്ഞുപോയല്ലോ/);
  assert.match(error('17/11/2097'), /വർഷം/);

  assert.equal(fmt.longDate(at(2027, 11, 17)), '17 നവംബർ 2027');
  assert.ok(fmt.renewConfirmText('KL-07-AB-1234', 'insuranceExpiry', at(2027, 11, 17))
    .includes('<b>17 നവംബർ 2027</b> (17/11/2027)'));
  assert.ok(fmt.renewConfirmText('KL-07-AB-1234', 'insuranceExpiry', at(2027, 11, 17))
    .endsWith('വരെ. ഇതുതന്നെയല്ലേ?'));
  assert.ok(fmt.renewDoneText('KL-07-AB-1234', 'taxDate', at(2027, 11, 17), 'Girish')
    .startsWith('✅ ശരി! <b>KL-07-AB-1234-ന്റെ ടാക്സ്</b> 17 നവംബർ 2027 വരെ പുതുക്കി · Girish'));
  assert.match(fmt.renewPrompt('KL-07-AB-1234', 'insuranceExpiry'), /പുതിയ ഇൻഷുറൻസ് എന്നുവരെയാണ്\?/);
  assert.ok(fmt.isCancelWord('വേണ്ട'));
  assert.ok(fmt.isCancelWord('Cancel'));
  assert.ok(!fmt.isCancelWord('17/11/2027'));
});

test('driver statement: totals, paid and owed, each trip', () => {
  const [group] = fmt.groupByDriver([
    trip({ tripDate: at(2026, 10, 2), driverSalary: 750, driverSalaryPaid: true }),
    trip({ tripDate: at(2026, 10, 5), driverSalary: 750, driverSalaryPaid: true }),
    trip({ tripType: 'savari', clientName: 'Ramesh', distance: 40, tripDate: at(2026, 10, 30),
      driverSalary: 500, driverSalaryPaid: false })
  ]);

  assert.equal(fmt.driverStatement(group, 2026, 10), [
    '🧑‍✈️ <b>Girish</b> · ഒക്ടോബർ 2026-ലെ കണക്ക്',
    '',
    '<blockquote>🚕 ട്രിപ്പ്: 3',
    '🧑‍✈️ ആകെ ശമ്പളം: ₹2,000',
    '✅ കൊടുത്തത്: ₹1,500',
    '⏳ <b>ബാക്കി: ₹500</b></blockquote>',
    '',
    '<b>ട്രിപ്പുകൾ</b>',
    '<blockquote><b>ABC School</b> · കരാർ × 2',
    '2 – 5 ഒക്ടോ → ₹1,500',
    '',
    '<b>30 ഒക്ടോ</b> · Ramesh',
    'സവാരി, 40 കി.മീ → ₹500 <i>(ബാക്കി)</i></blockquote>'
  ].join('\n'));

  assert.equal(fmt.driverStatementShort(group, 2026, 10),
    'നമസ്കാരം Girish, ഒക്ടോബർ 2026-ലെ കണക്ക്:\nട്രിപ്പ്: 3\nആകെ ശമ്പളം: ₹2,000\n' +
    'കൊടുത്തത്: ₹1,500\nബാക്കി: ₹500\nനന്ദി 🙏');

  const [allPaid] = fmt.groupByDriver([trip({ driverSalaryPaid: true })]);
  assert.ok(fmt.driverStatement(allPaid, 2026, 11).includes('ബാക്കി ഒന്നുമില്ല ✅'));

  const many = [];
  for (let i = 0; i < 45; i++) many.push(trip({ tripType: 'savari', clientName: `C${i}`, driverSalary: 100 }));
  const long = fmt.driverStatement(fmt.groupByDriver(many)[0], 2026, 11);
  assert.ok(long.endsWith('…കൂടാതെ 5 ട്രിപ്പ്</blockquote>'));
  assert.ok(long.length < 4096, 'fits one Telegram message');
});

test('WhatsApp button to the driver, from a stored phone number', () => {
  assert.equal(fmt.whatsAppNumber('98765 43210'), '919876543210');
  assert.equal(fmt.whatsAppNumber('09876543210'), '919876543210');
  assert.equal(fmt.whatsAppNumber('+91 98765 43210'), '919876543210');
  assert.equal(fmt.whatsAppNumber('12345'), null);
  assert.equal(fmt.whatsAppNumber(undefined), null);

  const button = fmt.whatsAppKeyboard('9876543210', 'ബാക്കി: ₹500').inline_keyboard[0][0];
  assert.equal(button.text, 'WhatsApp-ൽ ഡ്രൈവർക്ക് അയക്കുക');
  const url = new URL(button.url);
  assert.equal(url.origin + url.pathname, 'https://wa.me/919876543210');
  assert.equal(url.searchParams.get('text'), 'ബാക്കി: ₹500');
  assert.equal(fmt.whatsAppKeyboard('', 'x'), null);
});
