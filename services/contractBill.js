const { pdfKit, periodText, INK, MUTED, NAVY, ON_NAVY, SHADE } = require('./pdf/kit');

/// Every label on the bill, in both languages. A bill goes to the customer,
/// so it is in the language the customer reads, chosen when it is made.
const LABELS = {
  ml: {
    title: 'ബിൽ',
    billedTo: 'ബിൽ ചെയ്യുന്നത്',
    vehicle: 'വാഹനം',
    no: 'നം.',
    date: 'തീയതി',
    driver: 'ഡ്രൈവർ',
    from: 'എവിടെ നിന്ന്',
    to: 'എവിടേക്ക്',
    startKm: 'തുടങ്ങിയ കി.മീ',
    endKm: 'തീർന്ന കി.മീ',
    distanceKm: 'ദൂരം (കി.മീ)',
    amount: 'തുക',
    totalDistance: 'ആകെ ദൂരം',
    // Not "അടയ്ക്കേണ്ട തുക" (amount to be paid): read on its own it
    // sounded as if the owner were the one to pay.
    total: 'ആകെ തുക',
    km: 'കി.മീ',
    noTrips: 'ഈ കാലയളവിൽ യാത്രകൾ ഇല്ല',
    phone: 'ഫോൺ',
    approvedRate: 'അംഗീകരിച്ച നിരക്ക്',
    signature: 'ഒപ്പ്',
    trips: (n) => (n === 1 ? '1 യാത്ര' : `${n} യാത്രകൾ`),
  },
  en: {
    title: 'Bill',
    billedTo: 'Billed to',
    vehicle: 'Vehicle',
    no: 'No.',
    date: 'Date',
    driver: 'Driver',
    from: 'From',
    to: 'To',
    startKm: 'Start km',
    endKm: 'End km',
    distanceKm: 'Distance (km)',
    amount: 'Amount',
    totalDistance: 'Total distance',
    total: 'Total',
    km: 'km',
    noTrips: 'No trips in this period',
    phone: 'Phone',
    approvedRate: 'Approved rate',
    signature: 'Signature',
    trips: (n) => `${n} trip${n === 1 ? '' : 's'}`,
  },
};

/// The bill's page margins: narrower than the other PDFs', so a month of
/// trips (31 at most) fits on one page. Make the document with these.
const BILL_MARGINS = { top: 36, left: 36, right: 36, bottom: 40 };

const hasReading = (value) => typeof value === 'number' && Number.isFinite(value);
const pad = (n) => String(n).padStart(2, '0');

/**
 * Lays out a contract bill on [doc] (a PDFKit document made with
 * [BILL_MARGINS]): the bill and its trip sheet on one A4 page.
 *
 * Who it is for and the vehicle at the top; then one table with every
 * trip's date, driver, from and to, start and end meter reading and
 * distance (customers ask for these to check the distances), the total
 * distance under its column; then the total in a navy box, with how it
 * was reached ("31 യാത്രകൾ × ₹1,800"). Each fact is said once on the page
 * (the owner's wish): the month in the band, the rate and count in the sum.
 *
 * The table's text is as large as still fits the page (10.5 pt for a short
 * month, 9 pt for 31 trips); a long place takes two lines when there is
 * room, else it shrinks, or is cut with "…". More trips than fit (a long
 * custom period) continue on the next page.
 *
 * Each trip's amount has a column only when they differ: at the contract's
 * rate, the rate in the total says it. The vehicle has a column only when
 * the trips used more than one; one vehicle is said once, at the top.
 *
 * Leaves out the owner's trip notes: this is the customer's copy, and those
 * were internal ("രാവിലത്തെ ട്രിപ്പ്" printed on a client's bill).
 *
 * @param {object} data
 *   contract  {contractName, rate, contactPhone, vehicleId?: {vehicleNumber, model}}
 *   trips     [{tripDate, startKm, endKm, distance, tripRate, driverName,
 *              fromPlace, toPlace, vehicleId?: {vehicleNumber}}], oldest first
 *   owner     {name, phone} — who the bill is from
 *   lang      'ml' | 'en'
 *   startDate, endDate  optional billing period
 */
function buildContractBill(doc, { contract, trips, owner, lang = 'en', startDate, endDate }) {
  const L = LABELS[lang] || LABELS.en;
  const kit = pdfKit(doc, { lang, kmLabel: L.km, owner });
  const { money } = kit;
  const vehicle = contract.vehicleId;
  const vehicleOf = (trip) => trip.vehicleId?.vehicleNumber || vehicle?.vehicleNumber || '—';
  const vehicles = [...new Set(trips.map(vehicleOf).filter((v) => v !== '—'))];
  const manyVehicles = vehicles.length > 1;
  const oneVehicle = manyVehicles ? null : (vehicles[0] || vehicle?.vehicleNumber || null);

  const totalAmount = trips.reduce((sum, t) => sum + (t.tripRate || 0), 0);
  const totalDistance = trips.reduce((sum, t) => sum + (t.distance || 0), 0);
  const sameRate = trips.every((t) => t.tripRate === contract.rate);

  const when = periodText(startDate, endDate, lang);
  const mid = [contract.contractName, when].filter(Boolean).join(' • ');

  // ------------------------------------------------------------ top
  let y = kit.band(L.title, when, mid, { height: owner?.address ? 84 : 72 });
  y = kit.lead({
    label: L.billedTo,
    value: contract.contractName,
    note: contract.contactPhone ? `${L.phone} ${contract.contactPhone}` : null,
    address: contract.address || null,
    aside: [
      oneVehicle ? { label: L.vehicle, value: oneVehicle } : null,
      contract.rate ? { label: L.approvedRate, value: money(contract.rate), figures: true } : null,
    ],
  }, null, y) + 14;

  // ---------------------------------------------------------- table
  const cols = [
    { key: 'no', title: L.no, width: 22, muted: true },
    { key: 'date', title: L.date, width: 34 },
    manyVehicles ? { key: 'vehicle', title: L.vehicle, width: 58, line: true, words: true } : null,
    { key: 'driver', title: L.driver, width: manyVehicles ? 64 : 68, line: true, words: true },
    { key: 'from', title: L.from, width: 0, place: true },
    { key: 'to', title: L.to, width: 0, place: true },
    { key: 'start', title: L.startKm, width: 44, align: 'right' },
    { key: 'end', title: L.endKm, width: 44, align: 'right' },
    { key: 'distance', title: L.distanceKm, width: 44, align: 'right' },
    sameRate ? null : { key: 'amount', title: L.amount, width: 50, align: 'right' },
  ].filter(Boolean);
  const fixed = cols.reduce((sum, c) => sum + c.width, 0);
  for (const c of cols) if (c.place) c.width = (kit.width - fixed) / 2;
  const padX = 5;

  // "01/12": the year is in the band.
  const rows = trips.map((trip, index) => {
    const d = new Date(trip.tripDate);
    return {
      no: String(index + 1),
      date: `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`,
      vehicle: vehicleOf(trip),
      driver: trip.driverName || '—',
      from: trip.fromPlace || '—',
      to: trip.toPlace || '—',
      start: hasReading(trip.startKm) ? kit.number(trip.startKm) : '—',
      end: hasReading(trip.endKm) ? kit.number(trip.endKm) : '—',
      distance: trip.distance ? kit.number(trip.distance) : '—',
      amount: money(trip.tripRate),
    };
  });

  // A one-word heading shrinks to fit its column rather than break inside
  // the word ("നം." became "ന / ം."); longer ones wrap.
  const headSize = 8.5;
  const oneWord = (c) => !/\s/.test(c.title);
  const headH = Math.max(...cols.map((c) => (oneWord(c)
    ? kit.lineHeight(headSize)
    : kit.paraHeight(c.title, c.width - padX * 2, headSize)))) + 6;
  const drawHead = (at) => {
    let x = kit.left;
    for (const c of cols) {
      const inner = c.width - padX * 2;
      const style = { size: headSize, color: MUTED, width: inner, align: c.align || 'left' };
      if (oneWord(c)) {
        kit.write(c.title, x + padX, at + headH - 6 - kit.lineHeight(headSize), { ...style, fit: true, figures: false });
      } else {
        kit.para(c.title, x + padX, at + headH - 6 - kit.paraHeight(c.title, inner, headSize), style);
      }
      x += c.width;
    }
    kit.rule(at + headH, { weight: 1, colour: NAVY });
    return at + headH + 1;
  };

  // The largest text that fits every row and what follows on this page:
  // first letting a long place take two lines, then with every row on one.
  const boxGap = 12;
  const boxH = 56;
  const plan = (size, wrap) => {
    const padY = size >= 9.5 ? 4 : 2.5;
    const one = kit.lineHeight(size);
    const heights = rows.map((r) => padY * 2 + Math.max(...cols.map((c) => {
      if (!c.place || !wrap) return one;
      const lines = Math.ceil(kit.paraHeight(r[c.key], c.width - padX * 2, size) / one - 0.01);
      return Math.min(2, lines) * one;
    })));
    const distH = one + padY * 2 + 2;
    const tail = (rows.length ? distH : 0) + boxGap + boxH;
    return { size, wrap, padY, one, heights, distH, tail, used: heights.reduce((s, h) => s + h, 0) + tail };
  };
  const room = kit.bottom - y - headH - 1;
  const tries = [10.5, 10, 9.5, 9, 8.5, 8].flatMap((size) => [plan(size, true), plan(size, false)]);
  // Too many for one page even at 8 pt: 9 pt, over as many pages as needed.
  const p = tries.find((t) => t.used <= room) || plan(9, false);

  const drawRow = (r, at, h, shaded) => {
    if (shaded) doc.rect(kit.left, at, kit.width, h).fill('#F8F9FC');
    let x = kit.left;
    for (const c of cols) {
      const inner = c.width - padX * 2;
      const text = r[c.key];
      const fitted = (c.place || c.line) && kit.widthOf(text, 7) <= inner;
      if (c.place && p.wrap) {
        kit.para(text, x + padX, at + p.padY, { size: p.size, width: inner, lines: 2 });
      } else if ((c.place || c.line) && !fitted) {
        // Too long even at 7 pt: cut with "…".
        kit.para(text, x + padX, at + p.padY + 1, { size: 7, width: inner, lines: 1 });
      } else {
        kit.write(text, x + padX, at + (h - p.one) / 2, {
          size: p.size, width: inner, align: c.align || 'left', fit: true,
          figures: !c.words, color: c.muted ? MUTED : INK,
        });
      }
      x += c.width;
    }
    kit.rule(at + h);
    return at + h;
  };

  y = drawHead(y);
  if (!rows.length) {
    y = kit.write(L.noTrips, kit.left, y + 12, { size: 11, color: MUTED, width: kit.width, align: 'center', figures: false }) + 12;
  }
  rows.forEach((r, i) => {
    const h = p.heights[i];
    // The last two rows go over with the totals rather than leave them
    // alone at the top of a page.
    const lastTwo = p.heights.slice(i).reduce((s, x) => s + x, 0) + p.tail;
    if (y + h > kit.bottom || (i === rows.length - 2 && y + lastTwo > kit.bottom)) y = drawHead(kit.newPage());
    y = drawRow(r, y, h, i % 2 === 1);
  });
  if (y + p.tail > kit.bottom) y = kit.newPage();

  // The distance, totalled under its own column in a light last row.
  if (rows.length) {
    const distX = kit.left + cols.slice(0, cols.findIndex((c) => c.key === 'distance')).reduce((s, c) => s + c.width, 0);
    const distW = cols.find((c) => c.key === 'distance').width;
    doc.rect(kit.left, y, kit.width, p.distH).fill(SHADE);
    const textTop = y + (p.distH - p.one) / 2;
    kit.write(L.totalDistance, kit.left + padX, textTop, { size: p.size, color: NAVY, figures: false });
    kit.write(kit.number(totalDistance), distX + padX, textTop, {
      size: p.size, color: NAVY, weight: 'semi', width: distW - padX * 2, align: 'right', fit: true,
    });
    y += p.distH;
    kit.rule(y, { weight: 1, colour: NAVY });
  }

  // ---------------------------------------------------------- total
  // A navy box on the right: the total, and under its name how it was
  // reached. At different rates there is no one rate to multiply: the
  // amount column says each, and the line says how many.
  const amount = money(totalAmount);
  // The rate is at the top now (അംഗീകരിച്ച നിരക്ക്), so the box says the count only.
  const how = L.trips(trips.length);
  const padIn = 16;
  const amountW = kit.widthOf(amount, 22, 'bold');
  const leftW = Math.max(kit.widthOf(L.total, 11), kit.widthOf(how, 10));
  const boxW = Math.min(kit.width, Math.max(270, padIn + leftW + 28 + amountW + padIn));
  const bx = kit.right - boxW;
  const by = y + boxGap;
  doc.roundedRect(bx, by, boxW, boxH, 12).fill(NAVY);
  kit.write(L.total, bx + padIn, by + 10, { size: 11, color: '#FFFFFF', figures: false });
  kit.write(how, bx + padIn, by + 29, { size: 10, color: ON_NAVY });
  kit.write(amount, bx + boxW - padIn - amountW, by + (boxH - kit.lineHeight(22)) / 2, { size: 22, color: '#FFFFFF', weight: 'bold' });

  // ------------------------------------------------------ signature
  // Beside the total, on the left: room to sign by hand over a line, the
  // owner's name under it.
  const sigW = Math.min(190, bx - kit.left - 24);
  kit.write(L.signature, kit.left, by + 2, { size: 9.5, color: MUTED, figures: false });
  kit.rule(by + 38, { from: kit.left, to: kit.left + sigW, weight: 0.75, colour: INK });
  if (owner?.name) kit.para(owner.name, kit.left, by + 42, { size: 10, width: sigW, lines: 1 });

  // The footer's middle (customer, month) only when the bill runs over a
  // page: on one page the band and the top already say it.
  kit.finish({ midOnMany: true });
  return { totalAmount, totalDistance, tripCount: trips.length };
}

module.exports = { buildContractBill, LABELS, BILL_MARGINS };
