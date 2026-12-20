// The dashboard for a whole Indian financial year (1 April to 31 March),
// asked as ?fy=<the year it starts in>: its totals, its twelve months, and
// the year before it to compare with. The month view must not change.
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const URI = process.env.TEST_MONGODB_URI
  ? process.env.TEST_MONGODB_URI.replace(/\/([^/?]+)(\?|$)/, '/$1-fy$2')
  : null;
const skip = !URI ? 'TEST_MONGODB_URI not set' : false;

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-security-tests-only';

test('Dashboard: a financial year', { skip }, async (t) => {
  if (!/test/i.test(new URL(URI).pathname)) throw new Error('Database name must contain "test"');
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();

  const { createApp } = require('../app');
  const User = require('../models/User');
  const Trip = require('../models/Trip');
  const Expense = require('../models/Expense');
  const { buildDashboard, financialYearOf } = require('../services/businessSummary');

  const server = createApp({ log: false }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.close();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const ownerA = await User.create({ name: 'Owner A', email: 'fa@test.local', phone: '9000000011', password: 'secret-a1' });
  await User.create({ name: 'Owner B', email: 'fb@test.local', phone: '9000000012', password: 'secret-b1' });
  const login = async (email, password) => (await (await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ emailOrPhone: email, password })
  })).json()).token;
  const A = await login('fa@test.local', 'secret-a1');
  const B = await login('fb@test.local', 'secret-b1');
  const userId = String(ownerA._id);
  const vehicleId = new mongoose.Types.ObjectId();

  // Stored dates are Kerala wall-clock times in the server's zone: local Dates.
  const at = (y, m, d, h = 9, min = 0) => new Date(y, m - 1, d, h, min, 0, 0);
  const trip = (date, tripRate, driverSalary) => ({
    userId, vehicleId, tripType: 'savari', clientName: 'Anu', tripDate: date, tripRate, driverSalary,
    driverSalaryPaid: true, distance: 10, createdAt: date, updatedAt: date
  });
  const expense = (date, amount) => ({
    userId, vehicleId, category: 'fuel', amount, expenseDate: date, createdAt: date, updatedAt: date
  });
  await Trip.collection.insertMany([
    trip(at(2024, 6, 10), 700, 100),          // FY 2024-25
    trip(at(2025, 3, 31, 23, 59), 999, 99),   // last minute of FY 2024-25
    trip(at(2025, 4, 1, 0, 0), 1000, 200),    // first minute of FY 2025-26: April
    trip(at(2025, 12, 18), 400, 50),          // FY 2025-26: December 18th
    trip(at(2025, 12, 19), 300, 30),          // FY 2025-26: December 19th
    trip(at(2026, 3, 31, 23, 59), 2000, 300), // last minute of FY 2025-26: March
    trip(at(2026, 4, 1, 0, 0), 5000, 500),    // FY 2026-27, the running one
    trip(at(2026, 12, 18), 600, 60)
  ]);
  await Expense.collection.insertMany([
    expense(at(2025, 3, 31, 22), 11),  // FY 2024-25
    expense(at(2025, 4, 15), 150),     // FY 2025-26: April
    expense(at(2026, 3, 1), 250),      // FY 2025-26: March
    expense(at(2026, 4, 2), 80)        // FY 2026-27
  ]);

  // Kerala's wall clock "now": 18 December 2026, inside FY 2026-27.
  const now = at(2026, 12, 18, 15);

  await t.test('which financial year a date is in', () => {
    assert.equal(financialYearOf(at(2026, 3, 31, 23, 59)), 2025);
    assert.equal(financialYearOf(at(2026, 4, 1, 0, 0)), 2026);
    assert.equal(financialYearOf(at(2027, 1, 5)), 2026);
  });

  await t.test('a past year: 1 April to 31 March, its months, and the whole year before', async () => {
    const d = await buildDashboard(userId, { fy: 2025 }, { now });
    assert.equal(d.fy, 2025);
    assert.equal(d.year, 2025);
    assert.equal(d.month, null);
    assert.equal(d.day, null);
    assert.equal(d.summary.tripCount, 4, 'the boundary trips on each side are left out');
    assert.equal(d.summary.revenue, 1000 + 400 + 300 + 2000);
    assert.equal(d.summary.driverSalary, 200 + 50 + 30 + 300);
    assert.equal(d.summary.otherExpense, 150 + 250);
    assert.equal(d.summary.profit, 3700 - 580 - 400);

    assert.equal(d.months.length, 12);
    assert.deepEqual(d.months.map((m) => `${m.year}-${m.month}`).slice(0, 2), ['2025-4', '2025-5']);
    assert.deepEqual([d.months[11].year, d.months[11].month], [2026, 3]);
    assert.equal(d.months[0].revenue, 1000);
    assert.equal(d.months[0].otherExpense, 150);
    assert.equal(d.months[0].profit, 1000 - 200 - 150);
    assert.equal(d.months[8].tripCount, 2, 'December');
    assert.equal(d.months[11].revenue, 2000, 'a trip at 23:59 on 31 March is in March');
    assert.equal(d.months[11].otherExpense, 250);
    assert.equal(d.months[1].tripCount, 0, 'an empty month is still listed');
    const sum = (field) => d.months.reduce((total, m) => total + m[field], 0);
    assert.equal(sum('revenue'), d.summary.revenue, 'the months add up to the year');
    assert.equal(sum('profit'), d.summary.profit);

    assert.equal(d.previousIsToDate, false);
    assert.equal(d.previous.revenue, 700 + 999, 'all of FY 2024-25');
    assert.equal(d.previous.otherExpense, 11);
  });

  await t.test('the running year: compared with the same days a year earlier', async () => {
    const d = await buildDashboard(userId, { fy: 2026 }, { now });
    assert.equal(d.fy, 2026);
    assert.equal(d.summary.revenue, 5000 + 600);
    assert.equal(d.summary.otherExpense, 80);
    assert.equal(d.previousIsToDate, true);
    // 1 April to 18 December 2025: the 19th is not counted yet.
    assert.equal(d.previous.revenue, 1000 + 400);
    assert.equal(d.previous.otherExpense, 150);
    assert.equal(d.months[0].revenue, 5000);
    assert.equal(d.months[11].revenue, 0, 'March 2027 is listed, empty');
  });

  await t.test('on 29 February, last year is compared up to the 28th', async () => {
    const d = await buildDashboard(userId, { fy: 2027 }, { now: at(2028, 2, 29, 12) });
    assert.equal(d.previousIsToDate, true);
    assert.equal(d.fy, 2027);
  });

  await t.test('a future, too old or unreadable year: the month, as before', async () => {
    for (const fy of [2027, 2019, 'abc', '']) {
      const d = await buildDashboard(userId, { fy, year: 2026, month: 12 }, { now });
      assert.equal(d.fy, null, `fy=${fy}`);
      assert.equal(d.months, null);
      assert.equal(d.month, 12);
      assert.equal(d.summary.revenue, 600);
    }
  });

  await t.test('a day is ignored for a year', async () => {
    const d = await buildDashboard(userId, { fy: 2025, day: 18 }, { now });
    assert.equal(d.day, null);
    assert.equal(d.summary.tripCount, 4);
  });

  await t.test('the month view is unchanged: no fy, no months', async () => {
    const d = await buildDashboard(userId, { year: 2025, month: 12 }, { now });
    assert.equal(d.fy, null);
    assert.equal(d.months, null);
    assert.equal(d.year, 2025);
    assert.equal(d.month, 12);
    assert.equal(d.summary.revenue, 700);
  });

  await t.test('HTTP: ?fy= gives the year, and only the signed-in owner\'s', async () => {
    const get = async (token) => (await fetch(`${base}/api/reports/dashboard?fy=2025`, {
      headers: { Authorization: `Bearer ${token}` }
    })).json();
    const a = await get(A);
    assert.equal(a.fy, 2025);
    assert.equal(a.summary.revenue, 3700);
    assert.equal(a.months.length, 12);
    const b = await get(B);
    assert.equal(b.summary.revenue, 0);
    assert.ok(b.months.every((m) => m.revenue === 0));
  });

  await t.test('the year as a PDF report, with a Malayalam file name', async () => {
    const response = await fetch(`${base}/api/reports/financial-year?fy=2025`, {
      headers: { Authorization: `Bearer ${A}` }
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/pdf');
    const disposition = response.headers.get('content-disposition');
    assert.match(disposition, /filename="financial-year-2025-26\.pdf"/);
    assert.match(decodeURIComponent(disposition.split("UTF-8''")[1]), /^സാമ്പത്തിക വർഷ റിപ്പോർട്ട് - 2025-26\.pdf$/);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
    if (process.env.FY_PDF_OUT) require('fs').writeFileSync(process.env.FY_PDF_OUT, bytes);

    const english = await fetch(`${base}/api/reports/financial-year?fy=2026&lang=en`, {
      headers: { Authorization: `Bearer ${A}` }
    });
    assert.equal(english.status, 200);
  });

  await t.test('the PDF: a future or unreadable year is refused; signed out is refused', async () => {
    for (const fy of ['2030', 'abc', '']) {
      const response = await fetch(`${base}/api/reports/financial-year?fy=${fy}`, {
        headers: { Authorization: `Bearer ${A}` }
      });
      assert.equal(response.status, 400, `fy=${fy}`);
    }
    const signedOut = await fetch(`${base}/api/reports/financial-year?fy=2025`);
    assert.equal(signedOut.status, 401);
  });

  await t.test('the PDF lays out the year (built straight, with a fixed today)', async () => {
    const { buildFinancialYearReport } = require('../services/financialYearReport');
    const PDFDocument = require('pdfkit');
    const { pdfBuffer } = require('../services/pdf/kit');
    const dashboard = await buildDashboard(userId, { fy: 2026 }, { now });
    const { buffer, result } = await pdfBuffer(PDFDocument, (doc) =>
      buildFinancialYearReport(doc, { dashboard, owner: { name: 'Owner A', phone: '9000000011' }, lang: 'ml', now }));
    assert.equal(result.revenue, 5600);
    assert.ok(buffer.length > 1000);
  });
});
