// Contract bill (with its trip sheet, on one page), savari bill, driver statement, and every trip
// needing its meter readings.
//
// The layout tests always run: they record what each PDF writes. The HTTP
// tests need a throwaway MongoDB:
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27299/yathra-test npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const PDFDocument = require('pdfkit');
const { buildContractBill, BILL_MARGINS } = require('../services/contractBill');
const { buildSavariBill, fareLines } = require('../services/savariBill');
const { buildDriverStatement, statementTotals } = require('../services/driverStatement');
const {
  pdfFilename, periodName, contentDisposition, figureRuns, initialOf, MISSING_GLYPHS
} = require('../services/pdf/kit');

/**
 * Lays out a PDF with [draw] and returns every text written, page by page,
 * and whether each page is turned sideways. A line set in two fonts
 * (figures and words) is written in pieces: each piece is recorded, and the
 * whole line too. [images] counts the pictures on each page; [figureTexts]
 * is everything written in the figure font.
 */
function record(draw, { margins } = {}) {
  const doc = new PDFDocument(margins ? { margins, size: 'A4' } : { margin: 50, size: 'A4' });
  const left = doc.page.margins.left;
  const pages = [[]];
  const images = [0];
  const landscape = [false];
  const figureTexts = [];
  let current = 0;
  const text = doc.text.bind(doc);
  doc.text = (value, ...rest) => {
    pages[current].push(String(value));
    if (/NotoSansMalayalam/.test(doc._font?.name || '')) figureTexts.push(String(value));
    return text(value, ...rest);
  };
  doc.on('text-run', (value) => pages[current].push(value));
  const image = doc.image.bind(doc);
  doc.image = (...args) => {
    images[current] += 1;
    return image(...args);
  };
  const switchToPage = doc.switchToPage.bind(doc);
  doc.switchToPage = (n) => {
    current = n;
    return switchToPage(n);
  };
  const addPage = doc.addPage.bind(doc);
  doc.addPage = (...args) => {
    pages.push([]);
    images.push(0);
    current = pages.length - 1;
    const added = addPage(...args);
    landscape.push(doc.page.width > doc.page.height);
    // Still A4 (595 × 842 pt) either way round, with the same margins.
    assert.deepEqual([doc.page.width, doc.page.height].map(Math.round).sort(), [595, 842]);
    assert.equal(doc.page.margins.left, left);
    return added;
  };
  const result = draw(doc);
  doc.end();
  return { pages, landscape, images, figureTexts, all: pages.flat(), result };
}

const owner = { name: 'Gopalan Travels', phone: '9447012345' };

// ------------------------------------------------------- contract bill

const contract = {
  contractName: 'ABC School',
  rate: 1000,
  contactPhone: '9400000000',
  vehicleId: { vehicleNumber: 'KL-07-AB-1234', model: 'Etios' }
};
const contractTrips = [
  { tripDate: new Date(2026, 10, 3), startKm: 12000, endKm: 12026, distance: 26, tripRate: 1000, driverName: 'Raju',
    fromPlace: 'ആലുവ', toPlace: 'കളമശ്ശേരി' },
  { tripDate: new Date(2026, 10, 4), startKm: 12026, endKm: 12046, distance: 20, tripRate: 1000,
    fromPlace: 'Aluva', toPlace: 'Edappally' },
  // Saved before km were needed: no readings.
  { tripDate: new Date(2026, 10, 5), distance: null, tripRate: 1000 }
];

const bill = (trips, options = {}) => record((doc) => buildContractBill(doc, {
  contract, trips, owner, lang: 'en', ...options
}), { margins: BILL_MARGINS });
const count = (texts, value) => texts.filter((t) => t === value).length;

test('contract bill: the bill and its trip sheet on one page', () => {
  const { pages, landscape, result } = bill(contractTrips, {
    startDate: new Date(2026, 10, 1), endDate: new Date(2026, 10, 30)
  });
  assert.deepEqual(result, { totalAmount: 3000, totalDistance: 46, tripCount: 3 });
  assert.equal(pages.length, 1);
  assert.deepEqual(landscape, [false], 'one upright A4 page');
  const [page] = pages;

  assert.ok(page.includes('Bill') && page.includes('ABC School') && page.includes('Phone 9400000000'));
  assert.ok(page.includes('Vehicle') && page.includes('KL-07-AB-1234'), 'one vehicle, at the top');
  for (const heading of ['No.', 'Date', 'Driver', 'From', 'To', 'Start km', 'End km', 'Distance (km)']) {
    assert.ok(page.includes(heading), heading);
  }
  assert.ok(page.includes('03/11'), 'the date without its year: the band says the month');
  assert.ok(page.includes('Raju'), 'the driver of each trip');
  for (const place of ['ആലുവ', 'കളമശ്ശേരി', 'Aluva', 'Edappally']) {
    assert.ok(page.includes(place), `from/to "${place}" as typed, in either language`);
  }
  assert.ok(page.includes('12,000') && page.includes('12,026') && page.includes('12,046'));
  assert.ok(count(page, '—') >= 4, 'no driver and no readings show a dash');

  // The total distance under its column; the money in the navy box.
  assert.ok(page.includes('Total distance') && page.includes('46'));
  assert.ok(page.includes('Total') && page.includes('₹3,000'));
  assert.ok(page.includes('Approved rate') && page.includes('₹1,000'), 'the agreed rate, at the top');
  assert.ok(page.includes('3 trips') && !page.some((t) => t.includes('×')), 'the box says the count; the rate is at the top');
  assert.equal(count(page, '₹1,000'), 1, 'the rate once');
  assert.ok(!page.includes('Signature'), 'the corner beside the total is left blank, to write in');
  assert.equal(count(page, 'Gopalan Travels'), 1, 'the owner once, in the band');
  assert.ok(!page.includes('Amount'), 'no amount column when every trip is at the contract rate');
  assert.ok(!page.some((t) => /due/i.test(t)), 'not "amount due": it read as if the owner were to pay');

  // Each fact once on the page.
  assert.equal(count(page, '₹3,000'), 1, 'the total once');
  assert.equal(count(page, '46'), 1, 'the distance once');
  assert.equal(count(page, 'November 2026'), 1, 'the month once, in the band (not in the footer too)');
  assert.ok(!page.includes('01/11/2026 – 30/11/2026'), 'no period box repeating the month');
  assert.ok(!page.includes('Trip sheet') && !page.includes('Thu'), 'no separate sheet, no weekday column');
});

test('contract bill: Malayalam; and no trips', () => {
  const ml = bill(contractTrips, { lang: 'ml' });
  assert.equal(ml.pages.length, 1);
  for (const word of ['ബിൽ', 'വാഹനം', 'തുടങ്ങിയ കി.മീ', 'ഡ്രൈവർ', 'എവിടെ നിന്ന്', 'എവിടേക്ക്', 'ആകെ ദൂരം', 'ആകെ തുക']) {
    assert.ok(ml.all.includes(word), word);
  }
  assert.ok(ml.all.includes('3 യാത്രകൾ') && ml.all.includes('അംഗീകരിച്ച നിരക്ക്') && ml.all.includes('₹1,000'));
  assert.ok(!ml.all.includes('ഒപ്പ്'));
  assert.ok(ml.all.includes('Aluva'), 'an English place name on a Malayalam bill');
  assert.ok(!ml.all.some((t) => t.includes('അടയ്ക്കേണ്ട')));
  assert.ok(bill([contractTrips[0]], { lang: 'ml' }).all.includes('1 യാത്ര'));

  const empty = bill([]);
  assert.equal(empty.pages.length, 1);
  assert.ok(empty.all.includes('No trips in this period'));
  assert.ok(empty.all.includes('0 trips') && empty.all.includes('₹0'));
  assert.ok(!empty.all.includes('Total distance'));
});

test('contract bill: trips at another rate get an amount column', () => {
  const trips = contractTrips.map((t, i) => (i === 1 ? { ...t, tripRate: 1200 } : t));
  const { all, result } = bill(trips);
  assert.equal(result.totalAmount, 3200);
  assert.ok(all.includes('Amount') && all.includes('₹1,200'));
  assert.equal(count(all, '₹1,000'), 3, 'two trips, and the approved rate at the top');
  assert.ok(all.includes('Approved rate'), 'the agreed rate still shows when a trip was charged another');
  assert.ok(all.includes('3 trips') && !all.some((t) => t.includes('×')));
  assert.equal(count(all, '₹3,200'), 1);
});

test('contract bill: the owner\'s address in the band, the customer\'s under their name', () => {
  const withAddress = record((doc) => buildContractBill(doc, {
    contract: { ...contract, address: 'Seaport-Airport Road, Kakkanad, Ernakulam 682030' },
    trips: contractTrips,
    owner: { ...owner, address: 'Ponkunnam P.O., Kottayam 686506' },
    lang: 'en',
  }), { margins: BILL_MARGINS });
  assert.equal(withAddress.pages.length, 1);
  assert.ok(withAddress.all.includes('Ponkunnam P.O., Kottayam 686506'), 'from: the owner\'s address');
  assert.ok(withAddress.all.includes('Seaport-Airport Road, Kakkanad, Ernakulam 682030'), 'to: the customer\'s address');

  // Older contracts and accounts have none: nothing is printed for it.
  const without = bill(contractTrips);
  assert.equal(without.all.length, withAddress.all.length - 2, 'only the two addresses differ');
});

// A full month: 31 trips with long place names, the most a month can have.
const fullMonth = Array.from({ length: 31 }, (_, i) => ({
  tripDate: new Date(2026, 11, 1 + i), startKm: 48000 + i * 45, endKm: 48040 + i * 45, distance: 40, tripRate: 1800,
  driverName: i % 4 === 3 ? 'അനിൽ ജോസഫ്' : 'സുരേഷ് കുമാർ',
  fromPlace: i % 2 ? 'സെന്റ് മേരീസ് സ്കൂൾ, കാക്കനാട്' : 'ആലുവ',
  toPlace: i === 3 ? 'സെന്റ് മേരീസ് ഹയർ സെക്കൻഡറി സ്കൂൾ, കാക്കനാട് ഈസ്റ്റ് ഗേറ്റ്' : 'ഇടപ്പള്ളി മെട്രോ സ്റ്റേഷൻ',
  vehicleId: { vehicleNumber: 'KL-07-AB-1234' }
}));

test('contract bill: a 31-trip month fits one page, in both languages, with both addresses', () => {
  const dec = { startDate: new Date(2026, 11, 1), endDate: new Date(2026, 11, 31) };
  // Long enough to take two lines in the band and at the top.
  const address = 'പുത്തൻപുരയ്ക്കൽ വീട്, സീപോർട്ട്–എയർപോർട്ട് റോഡ്, കാക്കനാട് ഈസ്റ്റ്, തൃക്കാക്കര, എറണാകുളം ജില്ല, കേരളം – 682030, ഇന്ത്യ, '.repeat(2);
  for (const lang of ['ml', 'en']) {
    const { pages, all } = bill(fullMonth, {
      lang, ...dec, owner: { ...owner, address }, contract: { ...contract, address },
    });
    assert.equal(pages.length, 1, `${lang}: 31 trips on one page`);
    assert.ok(all.includes('31') && all.includes('31/12'), `${lang}: the last trip is there`);
    assert.ok(all.includes('₹55,800') && all.includes('1,240'));
    assert.ok(!all.some((t) => /^(Page|പേജ്) /.test(t)), `${lang}: one page, no page number`);
  }
});

test('contract bill: more than a page continues, headings and totals with it', () => {
  const many = Array.from({ length: 45 }, (_, i) => ({
    tripDate: new Date(2026, 10, 1 + (i % 30)), startKm: 1000 + i * 30, endKm: 1020 + i * 30, distance: 20, tripRate: 1000
  }));
  const { pages, landscape, result } = bill(many);
  assert.equal(result.tripCount, 45);
  assert.equal(pages.length, 2);
  assert.deepEqual(landscape, [false, false]);
  assert.ok(pages[1].includes('Start km'), 'the headings again on the next page');
  assert.ok(pages[1].includes('Bill'), 'with a slim band saying what it is');
  assert.ok(pages[1].includes('44') && pages[1].includes('45') && pages[1].includes('Total'),
    'the last two trips go over with the totals, never the totals alone');
  assert.ok(pages[0].includes('Page 1 / 2') && pages[1].includes('Page 2 / 2'));
  assert.ok(pages.every((p) => p.includes('ABC School')), 'two pages: the footer says whose it is');
});

// ---------------------------------------------------------- file names

test('pdf file names: who, what, when; same in both languages', () => {
  const nov = periodName(new Date(2026, 10, 1), new Date(2026, 10, 30, 23, 59, 59, 999), 'ml');
  assert.equal(nov, 'നവംബർ 2026');
  assert.equal(periodName(new Date(2026, 10, 1), new Date(2026, 10, 30), 'en'), 'November 2026');
  assert.equal(periodName(new Date(2026, 10, 1), new Date(2026, 10, 15), 'en'), '01-11-2026 – 15-11-2026');
  assert.equal(periodName(null, new Date(), 'en'), null);

  assert.equal(pdfFilename('സെന്റ് മേരീസ് സ്കൂൾ', 'bill', nov, 'ml'), 'സെന്റ് മേരീസ് സ്കൂൾ - ബിൽ - നവംബർ 2026.pdf');
  assert.equal(pdfFilename('Keshavan', 'salary', 'November 2026', 'en'), 'Keshavan - Salary statement - November 2026.pdf');
  assert.equal(pdfFilename('A/B: "C"*?', 'bill', '14-12-2026', 'en'), 'A B C - Bill - 14-12-2026.pdf', 'characters phones refuse are dropped');
  assert.equal(pdfFilename('', 'bill', null, 'en'), 'Bill.pdf');
  assert.ok(pdfFilename('x'.repeat(200), 'bill', null, 'en').length < 80, 'a long name is cut');

  const header = contentDisposition("St Mary's - Bill.pdf", 'bill.pdf');
  assert.match(header, /^inline; filename="bill\.pdf"; filename\*=UTF-8''St%20Mary%27s%20-%20Bill\.pdf$/);
});

// ---------------------------------------------------------- savari bill

const savari = {
  clientName: 'Kunjumon',
  clientMobile: '9895011111',
  tripDate: new Date(2026, 10, 12),
  startKm: 5000,
  endKm: 5017,
  distance: 17,
  fixedRateUsed: 200,
  perKmRateUsed: 20,
  additionalKm: 12,
  fareBeforeDiscount: null,
  discountPercent: null,
  tripRate: 440,
  vehicleId: { vehicleNumber: 'KL-07-AB-1234', model: 'Etios' }
};

test('savari bill: meter readings, the fare worked out, the total', () => {
  const trip = { ...savari, fromPlace: 'Aluva', toPlace: 'നെടുമ്പാശ്ശേരി' };
  const { pages, all, result } = record((doc) => buildSavariBill(doc, { trip, owner, lang: 'en' }));
  assert.equal(pages.length, 1);
  assert.equal(result.total, 440);
  for (const text of ['Bill', 'Kunjumon', 'Phone 9895011111', '12/11/2026, Thu', 'KL-07-AB-1234', 'Etios',
    'From', 'Aluva', 'To', 'നെടുമ്പാശ്ശേരി',
    'Start km', '5,000', 'End km', '5,017', '17 km',
    'First 5 km', '₹200', 'Next 12 km × ₹20', '₹240', 'Total amount', '₹440']) {
    assert.ok(all.includes(text), `shows "${text}"`);
  }
  assert.ok(!all.some((t) => /discount/i.test(t)));
});

test('savari bill: the base distance the trip was charged on', () => {
  const trip = { ...savari, distance: 18, endKm: 5018, fixedRateUsed: 800, perKmRateUsed: 35,
    baseKmUsed: 10, additionalKm: 8, tripRate: 1080 };
  const { all, result } = record((doc) => buildSavariBill(doc, { trip, owner, lang: 'en' }));
  assert.equal(result.total, 1080);
  for (const text of ['First 10 km', '₹800', 'Next 8 km × ₹35', '₹280', '₹1,080']) {
    assert.ok(all.includes(text), `shows "${text}"`);
  }
  assert.ok(!all.includes('First 5 km'));
});

test('savari bill: a discount shows the full fare, the cut and what was paid', () => {
  const trip = { ...savari, fareBeforeDiscount: 440, discountPercent: 10, tripRate: 396 };
  const { all } = record((doc) => buildSavariBill(doc, { trip, owner, lang: 'ml' }));
  for (const text of ['ബിൽ', 'കിഴിവ് (10%)', '– ₹44', '₹396', 'ആദ്യത്തെ 5 കി.മീ']) {
    assert.ok(all.includes(text), `shows "${text}"`);
  }
  assert.ok(!all.includes('എവിടെ നിന്ന്'), 'a trip saved before from/to existed has no empty row');
});

test('savari bill: a fare typed by hand is one line, not a wrong breakdown', () => {
  assert.equal(fareLines({ ...savari, tripRate: 600 }, 600), null, 'rates do not add up to it');
  assert.equal(fareLines({ ...savari, fixedRateUsed: null }, 440), null, 'no rates stored');
  const short = fareLines({ ...savari, distance: 4, additionalKm: null, tripRate: 200 }, 200);
  assert.deepEqual(short, { fixed: 200, extraKm: 0, perKm: 20, extraAmount: 0 });

  const { all } = record((doc) => buildSavariBill(doc, {
    trip: { ...savari, fixedRateUsed: 0, perKmRateUsed: 0, additionalKm: null, tripRate: 600 }, owner, lang: 'en'
  }));
  assert.ok(all.includes('Fare') && all.includes('₹600'));
  assert.ok(!all.includes('First 5 km'));
});

// ---------------------------------------------------- driver statement

const driverTrips = [
  { tripDate: new Date(2026, 10, 3), tripType: 'contract', clientName: 'ABC School', distance: 26,
    driverSalary: 250, driverSalaryPaid: true, tripRate: 1000, vehicleId: { vehicleNumber: 'KL-07-AB-1234' } },
  { tripDate: new Date(2026, 10, 12), tripType: 'savari', clientName: 'Kunjumon', distance: 17,
    driverSalary: 110, driverSalaryPaid: false, tripRate: 440, vehicleId: { vehicleNumber: 'KL-07-AB-1234' } }
];

test('driver statement: every trip, salary only, paid and balance', () => {
  const { pages, all, result } = record((doc) => buildDriverStatement(doc, {
    driver: { name: 'Girish', phone: '9895000000' }, trips: driverTrips, owner, year: 2026, month: 11, lang: 'ml'
  }));
  assert.equal(pages.length, 1);
  assert.deepEqual(result, { tripCount: 2, salary: 360, paid: 250, balance: 110, distance: 43 });
  for (const text of ['ശമ്പള കണക്ക്', 'Girish', 'നവംബർ 2026', 'ABC School', 'കരാർ', 'Kunjumon', 'സവാരി',
    '₹250', '₹110', 'കൊടുത്തു', 'ബാക്കി', '₹360', 'ദൂരം (കി.മീ)', '43', 'ആകെ 2 ട്രിപ്പ്']) {
    assert.ok(all.includes(text), `shows "${text}"`);
  }
  assert.ok(!all.includes('₹1,000') && !all.includes('₹440'), 'the fares stay private');
});

test('driver statement: English, and a month without trips', () => {
  const en = record((doc) => buildDriverStatement(doc, {
    driver: { name: 'Girish' }, trips: driverTrips, owner, year: 2026, month: 11, lang: 'en'
  }));
  for (const text of ['Salary statement', 'November 2026', 'Paid', 'Due', 'Balance due']) {
    assert.ok(en.all.includes(text), `shows "${text}"`);
  }
  const empty = record((doc) => buildDriverStatement(doc, {
    driver: { name: 'Girish' }, trips: [], owner, year: 2026, month: 10, lang: 'en'
  }));
  assert.ok(empty.all.includes('No trips this month'));
  assert.deepEqual(statementTotals([]), { tripCount: 0, salary: 0, paid: 0, balance: 0, distance: 0 });
});

// ------------------------------------------------- the look, every bill

// A month of school runs: twelve trips, one vehicle.
const month = Array.from({ length: 12 }, (_, i) => ({
  tripDate: new Date(2026, 10, 3 + i), startKm: 12000 + i * 40, endKm: 12030 + i * 40, distance: 30, tripRate: 1000,
  driverName: 'Raju', fromPlace: 'ആലുവ', toPlace: 'കാക്കനാട്', vehicleId: { vehicleNumber: 'KL-07-AB-1234' }
}));
const statementMonth = month.map((t, i) => ({
  ...t, tripType: i % 3 ? 'contract' : 'savari', clientName: 'ABC School', driverSalary: 250,
  driverSalaryPaid: i < 8, salaryPaidAt: i < 8 ? new Date(2026, 10, 15) : undefined
}));
const owner12 = { name: 'സോമൻ പി', phone: '9447012345' };
const everyBill = (lang) => [
  record((doc) => buildContractBill(doc, {
    contract, trips: month, owner: owner12, lang, startDate: new Date(2026, 10, 1), endDate: new Date(2026, 10, 30)
  }), { margins: BILL_MARGINS }),
  record((doc) => buildSavariBill(doc, {
    trip: { ...savari, fromPlace: 'Aluva', toPlace: 'Nedumbassery', fareBeforeDiscount: 440, discountPercent: 10, tripRate: 396 },
    owner: owner12, lang
  })),
  record((doc) => buildDriverStatement(doc, {
    driver: { name: 'Girish', phone: '9895000000' }, trips: statementMonth, owner: owner12, year: 2026, month: 11, lang
  })),
];

test('a twelve-trip month: one page for the bill and its trips, one for the salary', () => {
  for (const lang of ['ml', 'en']) {
    const [bill, receipt, statement] = everyBill(lang);
    assert.equal(bill.pages.length, 1, `${lang}: the bill and its trip sheet on one page`);
    assert.deepEqual(bill.landscape, [false]);
    assert.equal(receipt.pages.length, 1, `${lang}: the savari bill, footer and all, on one page`);
    assert.equal(statement.pages.length, 1, `${lang}: the salary statement, totals included, on one page`);
  }
});

test('footer: page x / y, the date made, and the app on every page', () => {
  const [bill, receipt, statement] = everyBill('en');
  for (const one of [bill, receipt]) assert.ok(!one.all.some((t) => /^Page /.test(t)), 'one page: no page number');
  for (const doc of [bill, receipt, statement]) {
    doc.pages.forEach((page, i) => {
      assert.ok(page.includes('Made with Yathra Rekha'), `page ${i + 1} names the app`);
      assert.ok(page.some((t) => t.startsWith('Generated on ')), `page ${i + 1} says when it was made`);
      assert.equal(doc.images[i], 1, `page ${i + 1} has the app icon`);
    });
  }
  const [mlBill] = everyBill('ml');
  assert.ok(mlBill.pages[0].includes('യാത്ര രേഖ ആപ്പിൽ തയ്യാറാക്കിയത്'));
  const mlLong = record((doc) => buildDriverStatement(doc, {
    driver: { name: 'Girish' }, trips: [...statementMonth, ...statementMonth, ...statementMonth], owner, year: 2026, month: 11, lang: 'ml'
  }));
  assert.ok(mlLong.pages.every((p) => p.includes('യാത്ര രേഖ ആപ്പിൽ തയ്യാറാക്കിയത്') && p.some((t) => /^പേജ് \d+ \/ 2$/.test(t))));

  const long = record((doc) => buildDriverStatement(doc, {
    driver: { name: 'Girish' }, trips: [...statementMonth, ...statementMonth, ...statementMonth], owner, year: 2026, month: 11, lang: 'en'
  }));
  assert.equal(long.pages.length, 2);
  assert.ok(long.pages[1].includes('Page 2 / 2'));
  assert.ok(long.pages[1].includes('Salary statement, November 2026'), 'the slim band on the next page');
  assert.ok(long.pages[1].includes('Date') && long.pages[1].includes('Status'), 'the headings again');
});

test('band: who it is from, with the first letter as a badge', () => {
  const [bill] = everyBill('ml');
  assert.ok(bill.pages[0].includes('സോമൻ പി') && bill.pages[0].includes('ഫോൺ 9447012345'));
  assert.ok(bill.pages[0].includes('സോ'), 'a whole Malayalam letter, not half of one');
  assert.equal(initialOf('soman p'), 'S');
  assert.equal(initialOf('  '), '');
});

test('one vehicle is said once; several get a column', () => {
  const [one] = everyBill('en');
  const once = (page) => page.filter((t) => t === 'KL-07-AB-1234').length;
  assert.equal(once(one.pages[0]), 1, 'at the top only, not on every row');

  const mixed = month.map((t, i) => (i === 4 ? { ...t, vehicleId: { vehicleNumber: 'KL-07-CD-5678' } } : t));
  const two = bill(mixed);
  assert.equal(two.pages.length, 1);
  assert.equal(once(two.pages[0]), 11, 'a column, a row each');
  assert.equal(count(two.pages[0], 'KL-07-CD-5678'), 1);
  assert.equal(count(two.pages[0], 'Vehicle'), 1, 'the column heading, not at the top too');

  const [, , statement] = everyBill('en');
  assert.equal(once(statement.all), 1, 'the statement says it once, beside the driver');
});

test('driver statement: paid with the day it was paid, or due', () => {
  const [, , statement] = everyBill('en');
  assert.equal(statement.all.filter((t) => t === 'Paid 15/11').length, 8);
  assert.equal(statement.all.filter((t) => t === 'Due').length, 4);
  assert.ok(statement.all.includes('₹2,000') && statement.all.includes('₹1,000'), 'paid and balance tiles');
});

test('figures and words: one line in two fonts, the figure font never given a letter', () => {
  const runs = (text) => figureRuns(text).map((r) => [r.text, r.figure]);
  assert.deepEqual(runs('₹21,600'), [['₹21,600', true]]);
  assert.deepEqual(runs('ഫോൺ 98470 12345'), [['ഫോൺ ', false], ['98470', true], [' ', false], ['12345', true]]);
  assert.deepEqual(runs('22 കി.മീ'), [['22', true], [' കി.മീ', false]], 'the dot in കി.മീ stays with the word');
  assert.deepEqual(runs('01/11/2026 – 30/11/2026'), [['01/11/2026', true], [' – ', false], ['30/11/2026', true]]);
  assert.deepEqual(runs('കിഴിവ് (10%)'), [['കിഴിവ് (', false], ['10%', true], [')', false]]);
  assert.deepEqual(runs('₹742.50'), [['₹742.50', true]]);
  assert.deepEqual(runs(''), []);

  for (const lang of ['ml', 'en']) {
    for (const doc of everyBill(lang)) {
      assert.ok(doc.figureTexts.length > 10, 'amounts, dates and readings use the figure font');
      for (const t of doc.figureTexts) assert.match(t, /^[₹\d,.:/%]+$/, `only figures in the figure font: "${t}"`);
    }
  }
});

test('no character the font cannot draw', () => {
  for (const lang of ['ml', 'en']) {
    for (const doc of everyBill(lang)) {
      const bad = doc.all.filter((t) => MISSING_GLYPHS.test(t));
      assert.deepEqual(bad, [], 'no → · ✓ − № (they print as empty boxes)');
    }
  }
});

test('money: whole rupees without decimals, otherwise two places', () => {
  const { all } = record((doc) => buildSavariBill(doc, {
    trip: { ...savari, fareBeforeDiscount: 825, discountPercent: 10, tripRate: 742.5, fixedRateUsed: null }, owner, lang: 'en'
  }));
  assert.ok(all.includes('₹742.50') && all.includes('₹825') && all.includes('– ₹82.50'));
});

// ------------------------------------------------------------- over HTTP

const URI = process.env.TEST_MONGODB_URI
  ? process.env.TEST_MONGODB_URI.replace(/\/([^/?]+)(\?|$)/, '/$1-bills$2')
  : null;
const skip = !URI ? 'TEST_MONGODB_URI not set' : false;

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-bills-tests-only';

test('HTTP: km rules, savari bill and driver statement', { skip }, async (t) => {
  if (!/test/i.test(new URL(URI).pathname)) throw new Error('Database name must contain "test"');
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();

  const { createApp } = require('../app');
  const User = require('../models/User');
  const Trip = require('../models/Trip');
  const VehicleClassification = require('../models/VehicleClassification');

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
    const buffer = Buffer.from(await response.arrayBuffer());
    let json = null;
    try { json = JSON.parse(buffer.toString('utf8')); } catch (_) { /* a PDF */ }
    return { status: response.status, json, buffer, headers: response.headers };
  }

  await User.create({ name: 'Owner A', email: 'a@test.local', phone: '9000000001', password: 'secret-a1' });
  await User.create({ name: 'Owner B', email: 'b@test.local', phone: '9000000002', password: 'secret-b1' });
  const A = (await call('POST', '/api/auth/login', { body: { emailOrPhone: 'a@test.local', password: 'secret-a1' } })).json.token;
  const B = (await call('POST', '/api/auth/login', { body: { emailOrPhone: 'b@test.local', password: 'secret-b1' } })).json.token;

  const cls = await VehicleClassification.create({
    category: 'Passenger Carriers', type: 'Taxi', operationalCostPerKm: 5,
    savariPricing: { fixedRateFor5Km: 200, perKmRate: 20 }
  });
  const vehicle = await call('POST', '/api/vehicles', { token: A, body: {
    vehicleNumber: 'KL07AB1234', model: 'Etios', manufacturer: 'Toyota',
    insuranceExpiry: '2027-01-10T00:00:00.000', taxDate: '2027-02-10T00:00:00.000',
    testDate: '2027-03-10T00:00:00.000', pollutionDate: '2027-04-10T00:00:00.000',
    classificationId: String(cls._id)
  } });
  assert.equal(vehicle.status, 201);
  const vehicleId = vehicle.json._id;
  const contract = await call('POST', '/api/contracts', { token: A, body: {
    contractName: 'School run', rate: 1500, vehicleId, averageDistance: 40, contractEndDate: '2027-06-30T00:00:00.000'
  } });
  assert.equal(contract.status, 201);
  const driver = await call('POST', '/api/drivers', { token: A, body: { name: 'Raju', phone: '9895000000' } });
  assert.equal(driver.status, 201, JSON.stringify(driver.json));
  const driverId = driver.json._id;

  const tripBody = (extra = {}) => ({
    tripType: 'contract', contractId: contract.json._id, vehicleId, clientName: 'School run',
    driverId, driverName: 'Raju', driverSalary: 375, driverSalaryPaid: false, isDriverSalaryManual: false,
    tripRate: 1500, ownerTakeHome: 1125, tripDate: '2026-11-20T00:00:00.000', startKm: 100, endKm: 140,
    fromPlace: 'ആലുവ', toPlace: 'Kakkanad',
    // Many trips here share a day and readings on purpose; the duplicate
    // question has its own tests (duplicates.test.js).
    allowDuplicate: true, ...extra
  });

  await t.test('a contract trip needs both meter readings, end after start', async () => {
    const without = await call('POST', '/api/trips', { token: A, body: tripBody({ startKm: null, endKm: null }) });
    assert.equal(without.status, 400);
    assert.match(without.json.message, /കി\.മീ ചേർക്കുക/);
    const backwards = await call('POST', '/api/trips', { token: A, body: tripBody({ startKm: 140, endKm: 100 }) });
    assert.equal(backwards.status, 400);
    assert.match(backwards.json.message, /കൂടുതലാവണം/);
    const ok = await call('POST', '/api/trips', { token: A, body: tripBody() });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.distance, 40);
    const fromZero = await call('POST', '/api/trips', { token: A, body: tripBody({ startKm: 0, endKm: 12 }) });
    assert.equal(fromZero.status, 201);
    assert.equal(fromZero.json.distance, 12, 'a meter starting at 0 still gives a distance');
  });

  await t.test('an older contract trip without readings can still be marked paid, not saved without them', async () => {
    const old = await Trip.create({ ...tripBody({ startKm: undefined, endKm: undefined }), userId: (await User.findOne({ email: 'a@test.local' }))._id.toString() });
    const paid = await call('PUT', `/api/trips/${old._id}`, { token: A, body: { driverSalaryPaid: true } });
    assert.equal(paid.status, 200);
    const cleared = await call('PUT', `/api/trips/${old._id}`, { token: A, body: { notes: 'x', startKm: null, endKm: null } });
    assert.equal(cleared.status, 400);
    const filled = await call('PUT', `/api/trips/${old._id}`, { token: A, body: { startKm: 300, endKm: 330 } });
    assert.equal(filled.status, 200);
    assert.equal(filled.json.distance, 30);
    const other = await call('PUT', `/api/trips/${old._id}`, { token: B, body: { startKm: 1, endKm: 2 } });
    assert.equal(other.status, 404, 'another owner gets nothing');
  });

  await t.test('every new trip needs from and to, kept as typed in either language', async () => {
    for (const places of [{ fromPlace: undefined }, { toPlace: '' }, { fromPlace: '   ' }]) {
      const r = await call('POST', '/api/trips', { token: A, body: tripBody(places) });
      assert.equal(r.status, 400, JSON.stringify(places));
      assert.match(r.json.message, /എവിടെ നിന്ന്, എവിടേക്ക്/);
    }
    const savari = await call('POST', '/api/trips', { token: A, body: tripBody({
      tripType: 'savari', contractId: null, toPlace: undefined
    }) });
    assert.equal(savari.status, 400, 'savari trips too');
    const long = await call('POST', '/api/trips', { token: A, body: tripBody({ toPlace: 'x'.repeat(61) }) });
    assert.equal(long.status, 400);
    assert.match(long.json.message, /60 അക്ഷരത്തിൽ/);

    // Chillu letters and conjuncts (zero-width joiners) must survive.
    const ok = await call('POST', '/api/trips', { token: A, body: tripBody({
      fromPlace: '  കളമശ്ശേരി   മെട്രോ ', toPlace: 'എറണാകുളം സൗത്ത്‌'
    }) });
    assert.equal(ok.status, 201, ok.text);
    assert.equal(ok.json.fromPlace, 'കളമശ്ശേരി മെട്രോ', 'spaces tidied, letters untouched');
    assert.equal(ok.json.toPlace, 'എറണാകുളം സൗത്ത്‌');

    const found = await call('GET', `/api/trips?q=${encodeURIComponent('മെട്രോ')}`, { token: A });
    assert.ok(found.json.trips.some((tr) => tr._id === ok.json._id), 'search finds a trip by place');
  });

  await t.test('an older trip without from/to can be marked paid, but a full edit must add them', async () => {
    const userId = (await User.findOne({ email: 'a@test.local' }))._id.toString();
    const old = await Trip.create({ ...tripBody({ fromPlace: undefined, toPlace: undefined }), userId });
    const paid = await call('PUT', `/api/trips/${old._id}`, { token: A, body: { driverSalaryPaid: true } });
    assert.equal(paid.status, 200);
    const km = await call('PUT', `/api/trips/${old._id}`, { token: A, body: { startKm: 200, endKm: 230 } });
    assert.equal(km.status, 200, 'changing only the readings leaves places alone');
    const form = await call('PUT', `/api/trips/${old._id}`, { token: A, body: tripBody({ fromPlace: undefined, toPlace: undefined }) });
    assert.equal(form.status, 400, 'the form saving the whole trip needs them');
    const filled = await call('PUT', `/api/trips/${old._id}`, { token: A, body: { fromPlace: 'Aluva', toPlace: 'Angamaly' } });
    assert.equal(filled.status, 200);
    assert.equal(filled.json.toPlace, 'Angamaly');
    const cleared = await call('PUT', `/api/trips/${old._id}`, { token: A, body: { toPlace: ' ' } });
    assert.equal(cleared.status, 400);
  });

  await t.test('days: each day added up, as the dashboard adds a month', async () => {
    const day = (d) => `2026-10-${d}T00:00:00.000`;
    for (const extra of [
      { tripDate: day('05'), tripRate: 1500, driverSalary: 375 },
      { tripDate: day('05'), tripRate: 1500, driverSalary: 375 },
      { tripDate: day('05'), tripType: 'savari', contractId: null, tripRate: 600, driverSalary: 150, fromPlace: 'Kaloor', toPlace: 'Edappally' },
      { tripDate: day('07'), tripRate: 1500, driverSalary: 375 },
    ]) {
      const r = await call('POST', '/api/trips', { token: A, body: tripBody(extra) });
      assert.equal(r.status, 201, r.text);
    }
    const fuel = await call('POST', '/api/expenses', { token: A, body: { category: 'fuel', amount: 1000, expenseDate: day('05'), vehicleId } });
    assert.equal(fuel.status, 201, fuel.text);
    // A day with an expense but no trip has no heading in the trips list.
    await call('POST', '/api/expenses', { token: A, body: { category: 'fuel', amount: 50, expenseDate: day('06'), vehicleId } });

    const days = (q, token = A) => call('GET', `/api/trips/days?startDate=${day('01')}&endDate=2026-10-31T00:00:00.000${q}`, { token });
    const all = await days('');
    assert.equal(all.status, 200, all.text);
    assert.deepEqual(all.json.days.map((d) => d.date), ['2026-10-07', '2026-10-05'], 'newest first, trip days only');
    const fifth = all.json.days[1];
    assert.equal(fifth.tripCount, 3);
    assert.equal(fifth.contractTripCount, 2);
    assert.equal(fifth.savariTripCount, 1);
    assert.equal(fifth.revenue, 3600);
    assert.equal(fifth.driverSalary, 900);
    assert.equal(fifth.otherExpense, 1000);
    assert.equal(fifth.profit, 1700);
    assert.equal(all.json.expensesIncluded, true);

    const savari = await days('&tripType=savari');
    assert.deepEqual(savari.json.days.map((d) => [d.date, d.tripCount, d.revenue, d.otherExpense, d.profit]),
      [['2026-10-05', 1, 600, 0, 450]], 'a type leaves the expenses out');
    assert.equal(savari.json.expensesIncluded, false);

    assert.deepEqual((await days('', B)).json.days, [], 'another owner sees nothing');
    assert.equal((await days('&tripType=lorry')).status, 400);
    assert.equal((await call('GET', '/api/trips/days?startDate=nonsense&endDate=2026-10-31', { token: A })).status, 400);
    assert.equal((await call('GET', '/api/trips/days?startDate=2026-01-01&endDate=2026-10-31', { token: A })).status, 400, 'too long a range');
    assert.equal((await call('GET', `/api/trips/days?startDate=${day('01')}&endDate=${day('31')}`)).status, 401);
  });

  await t.test('last places: the contract\'s last route, up to the trip date', async () => {
    const c2 = await call('POST', '/api/contracts', { token: A, body: {
      contractName: 'Infopark shuttle', rate: 900, vehicleId, averageDistance: 30, contractEndDate: '2027-06-30T00:00:00.000'
    } });
    assert.equal(c2.status, 201, c2.text);
    const id = c2.json._id;
    const lastPlaces = async (query, token = A) => call('GET', `/api/trips/last-places?${query}`, { token });

    assert.deepEqual((await lastPlaces(`contractId=${id}`)).json, { fromPlace: null, toPlace: null, tripDate: null });
    for (const [tripDate, fromPlace, toPlace] of [
      ['2026-12-10T00:00:00.000', 'Aluva', 'Infopark'],
      ['2026-12-12T00:00:00.000', 'ആലുവ', 'ഇൻഫോപാർക്ക്'],
    ]) {
      const r = await call('POST', '/api/trips', { token: A, body: tripBody({ contractId: id, tripDate, fromPlace, toPlace }) });
      assert.equal(r.status, 201, r.text);
    }
    const latest = (await lastPlaces(`contractId=${id}`)).json;
    assert.equal(latest.fromPlace, 'ആലുവ');
    assert.equal(latest.toPlace, 'ഇൻഫോപാർക്ക്');
    // Its driver comes with it, so the form can pick him too.
    assert.equal(latest.driverId, String(driverId));
    assert.equal(latest.driverName, 'Raju');
    assert.equal(latest.driverSalary, 375);
    assert.equal(latest.isDriverSalaryManual, false);
    // A later trip from before routes were recorded still names its driver,
    // and a salary typed in by hand comes with him; the route stays the
    // last one that has a route.
    const userId = (await User.findOne({ email: 'a@test.local' }))._id.toString();
    await Trip.create({
      ...tripBody({ contractId: id, tripDate: '2026-12-13T00:00:00.000', fromPlace: undefined, toPlace: undefined }),
      driverSalary: 500, isDriverSalaryManual: true, userId,
    });
    const legacy = (await lastPlaces(`contractId=${id}`)).json;
    assert.equal(legacy.toPlace, 'ഇൻഫോപാർക്ക്');
    assert.equal(legacy.driverName, 'Raju');
    assert.equal(legacy.driverSalary, 500);
    assert.equal(legacy.isDriverSalaryManual, true);
    const earlier = (await lastPlaces(`contractId=${id}&date=2026-12-11T00:00:00.000`)).json;
    assert.equal(earlier.toPlace, 'Infopark', 'a trip entered late for the 11th uses the 10th');
    const before = (await lastPlaces(`contractId=${id}&date=2026-12-01T00:00:00.000`)).json;
    assert.equal(before.toPlace, 'ഇൻഫോപാർക്ക്', 'a day before any route on record gets the latest one');

    assert.deepEqual((await lastPlaces(`contractId=${id}`, B)).json.fromPlace, null, 'another owner sees nothing');
    assert.equal((await lastPlaces('contractId=nope')).status, 400);
    assert.equal((await lastPlaces(`contractId=${id}&date=nonsense`)).status, 400);
    assert.equal((await call('GET', `/api/trips/last-places?contractId=${id}`)).status, 401);
  });

  await t.test('savari bill: own savari trip only', async () => {
    const trip = await call('POST', '/api/trips', { token: A, body: tripBody({
      tripType: 'savari', contractId: null, clientName: 'Kunjumon', tripRate: 440, ownerTakeHome: 330,
      driverSalary: 110, startKm: 500, endKm: 517, fixedRateUsed: 200, perKmRateUsed: 20, additionalKm: 12
    }) });
    assert.equal(trip.status, 201);
    const bill = await call('GET', `/api/reports/savari-bill/${trip.json._id}?lang=en`, { token: A });
    assert.equal(bill.status, 200);
    assert.equal(bill.headers.get('content-type'), 'application/pdf');
    assert.equal(bill.buffer.subarray(0, 5).toString(), '%PDF-');
    assert.match(bill.headers.get('content-disposition'), /filename="bill-20-11-2026\.pdf"; filename\*=UTF-8''Kunjumon%20-%20Bill%20-%2020-11-2026\.pdf/);

    assert.equal((await call('GET', `/api/reports/savari-bill/${trip.json._id}`, { token: B })).status, 404);
    const contractTrip = await Trip.findOne({ tripType: 'contract' });
    assert.equal((await call('GET', `/api/reports/savari-bill/${contractTrip._id}`, { token: A })).status, 404);
    assert.equal((await call('GET', '/api/reports/savari-bill/not-an-id', { token: A })).status, 404);
  });

  await t.test('last km: where the vehicle last stopped, up to the trip date', async () => {
    const other = await call('POST', '/api/vehicles', { token: A, body: {
      vehicleNumber: 'KL07CD5678', model: 'Dzire', manufacturer: 'Maruti',
      insuranceExpiry: '2027-01-10T00:00:00.000', taxDate: '2027-02-10T00:00:00.000',
      testDate: '2027-03-10T00:00:00.000', pollutionDate: '2027-04-10T00:00:00.000',
      classificationId: String(cls._id)
    } });
    assert.equal(other.status, 201);
    const v = other.json._id;
    const lastKm = async (query, token = A) => call('GET', `/api/trips/last-km?${query}`, { token });

    assert.deepEqual((await lastKm(`vehicleId=${v}`)).json, { endKm: null, tripDate: null }, 'no trips yet');

    const add = async (tripDate, startKm, endKm) => {
      const r = await call('POST', '/api/trips', { token: A, body: tripBody({ vehicleId: v, tripDate, startKm, endKm }) });
      assert.equal(r.status, 201, JSON.stringify(r.json));
    };
    await add('2026-12-10T00:00:00.000', 44000, 44030);
    await add('2026-12-12T00:00:00.000', 44030, 44042);
    await add('2026-12-12T00:00:00.000', 44042, 44060); // second trip that day, saved later
    await add('2026-12-05T00:00:00.000', 43950, 43990); // entered late for an earlier day

    const latest = await lastKm(`vehicleId=${v}`);
    assert.equal(latest.status, 200);
    assert.equal(latest.json.endKm, 44060, 'the last trip saved on the latest day');
    assert.equal(new Date(latest.json.tripDate).getDate(), 12);

    assert.equal((await lastKm(`vehicleId=${v}&date=2026-12-12T00:00:00.000`)).json.endKm, 44060, 'trips that same day count');
    assert.equal((await lastKm(`vehicleId=${v}&date=2026-12-11T00:00:00.000`)).json.endKm, 44030);
    assert.equal((await lastKm(`vehicleId=${v}&date=2026-12-07T00:00:00.000`)).json.endKm, 43990);
    assert.equal((await lastKm(`vehicleId=${v}&date=2026-12-01T00:00:00.000`)).json.endKm, null, 'nothing before');

    assert.equal((await lastKm(`vehicleId=${v}`, B)).json.endKm, null, "another owner's vehicle has nothing");
    assert.equal((await lastKm('vehicleId=nope')).status, 400);
    assert.equal((await lastKm('')).status, 400);
    assert.equal((await lastKm(`vehicleId=${v}&date=garbage`)).status, 400);
    assert.equal((await call('GET', `/api/trips/last-km?vehicleId=${v}`)).status, 401);
  });

  await t.test('driver statement: own driver, a real month', async () => {
    const pdf = await call('GET', `/api/drivers/${driverId}/statement?year=2026&month=11&lang=ml`, { token: A });
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.equal(pdf.buffer.subarray(0, 5).toString(), '%PDF-');
    assert.match(pdf.headers.get('content-disposition'), /filename="salary-2026-11\.pdf"; filename\*=UTF-8''/);
    const named = decodeURIComponent(pdf.headers.get('content-disposition').split("UTF-8''")[1]);
    assert.equal(named, 'Raju - ശമ്പള കണക്ക് - നവംബർ 2026.pdf');

    assert.equal((await call('GET', `/api/drivers/${driverId}/statement?year=2026&month=13`, { token: A })).status, 400);
    assert.equal((await call('GET', `/api/drivers/${driverId}/statement`, { token: A })).status, 400);
    assert.equal((await call('GET', `/api/drivers/${driverId}/statement?year=2026&month=11`, { token: B })).status, 404);
    assert.equal((await call('GET', '/api/drivers/nope/statement?year=2026&month=11', { token: A })).status, 404);
  });

  await t.test('drivers: other phone numbers beside the main one', async () => {
    // Added with more numbers: blanks, repeats and the main number dropped.
    const made = await call('POST', '/api/drivers', { token: A, body: {
      name: 'Manoj', phone: '9847000001',
      otherPhones: ['  9847 000 002 ', '', '+91 98470 00002', '9847000001', '04842000003']
    } });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    assert.deepEqual(made.json.otherPhones, ['9847 000 002', '04842000003']);
    const id = made.json._id;

    // An older app sends name and phone only: the other numbers stay.
    let edited = await call('PUT', `/api/drivers/${id}`, { token: A, body: { name: 'Manoj', phone: '9847000009' } });
    assert.equal(edited.status, 200);
    assert.equal(edited.json.phone, '9847000009');
    assert.deepEqual(edited.json.otherPhones, ['9847 000 002', '04842000003']);

    // Made main: no longer listed again as another.
    edited = await call('PUT', `/api/drivers/${id}`, { token: A, body: {
      name: 'Manoj', phone: '9847000002', otherPhones: ['9847 000 002', '9847000009']
    } });
    assert.equal(edited.json.phone, '9847000002');
    assert.deepEqual(edited.json.otherPhones, ['9847000009']);

    // All taken away.
    edited = await call('PUT', `/api/drivers/${id}`, { token: A, body: { name: 'Manoj', phone: '9847000002', otherPhones: [] } });
    assert.deepEqual(edited.json.otherPhones, []);

    // Wrong ones are refused in Malayalam, and nothing changes.
    for (const otherPhones of [['12345'], 'not a list', [42], ['9'.repeat(21)]]) {
      const bad = await call('PUT', `/api/drivers/${id}`, { token: A, body: { name: 'Manoj', phone: '9847000002', otherPhones } });
      assert.equal(bad.status, 400, JSON.stringify(otherPhones));
      assert.match(bad.json.message, /ഫോൺ നമ്പർ ശരിയല്ല/);
    }
    const tooMany = await call('POST', '/api/drivers', { token: A, body: {
      name: 'Shaji', phone: '9847100000',
      otherPhones: ['9847100001', '9847100002', '9847100003', '9847100004', '9847100005']
    } });
    assert.equal(tooMany.status, 400);
    assert.match(tooMany.json.message, /4 നമ്പർ വരെ/);

    // Another owner can't touch them.
    assert.equal((await call('PUT', `/api/drivers/${id}`, { token: B, body: { otherPhones: ['9847000077'] } })).status, 404);
    const list = await call('GET', '/api/drivers', { token: A });
    assert.deepEqual(list.json.find((d) => d._id === id).otherPhones, []);
    // A driver from before other numbers reads as none.
    assert.deepEqual(list.json.find((d) => d._id === driverId).otherPhones, []);
  });
});
