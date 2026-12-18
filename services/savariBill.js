const PDFDocument = require('pdfkit');
const Trip = require('../models/Trip');
const User = require('../models/User');
const { pdfKit, pdfBuffer, formatDate } = require('./pdf/kit');

/// A savari bill's labels, in the language the passenger reads.
const LABELS = {
  ml: {
    title: 'ബിൽ',
    billedTo: 'ബിൽ ചെയ്യുന്നത്',
    date: 'തീയതി',
    vehicle: 'വാഹനം',
    phone: 'ഫോൺ',
    item: 'വിവരം',
    amount: 'തുക',
    startKm: 'തുടങ്ങിയ കി.മീ',
    endKm: 'തീർന്ന കി.മീ',
    distance: 'ദൂരം',
    from: 'എവിടെ നിന്ന്',
    to: 'എവിടേക്ക്',
    baseFare: (km) => `ആദ്യത്തെ ${km} കി.മീ`,
    extraKm: (km, rate) => `ബാക്കി ${km} കി.മീ × ${rate}`,
    fare: 'യാത്രാക്കൂലി',
    subtotal: 'തുക',
    discount: (percent) => `കിഴിവ് (${percent}%)`,
    total: 'ആകെ തുക',
    km: 'കി.മീ',
    thanks: 'നന്ദി, വീണ്ടും കാണാം',
    generated: 'തയ്യാറാക്കിയത്',
  },
  en: {
    title: 'BILL',
    billedTo: 'Billed to',
    date: 'Date',
    vehicle: 'Vehicle',
    phone: 'Phone',
    item: 'Description',
    amount: 'Amount',
    startKm: 'Start km',
    endKm: 'End km',
    distance: 'Distance',
    from: 'From',
    to: 'To',
    baseFare: (km) => `First ${km} km`,
    extraKm: (km, rate) => `Next ${km} km × ${rate}`,
    fare: 'Fare',
    subtotal: 'Subtotal',
    discount: (percent) => `Discount (${percent}%)`,
    total: 'Total amount',
    km: 'km',
    thanks: 'Thank you for travelling with us',
    generated: 'Generated on',
  },
};

/**
 * The km the trip's base fare covered: as stored with it, else 5 (trips
 * from before vehicles had their own base distance; tripMath.BASE_KM).
 */
const BASE_KM = 5;
const baseKmOf = (trip) => (isNumber(trip.baseKmUsed) && trip.baseKmUsed > 0 ? trip.baseKmUsed : BASE_KM);

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * How the fare was made up, when the trip's stored rates still add up to it:
 * the first 5 km at the fixed rate, then each km past them at the km rate.
 * A fare typed by hand (no rates for the vehicle, or changed on the form)
 * does not add up, and is shown as one line instead of a wrong breakdown.
 */
function fareLines(trip, fullFare) {
  const fixed = trip.fixedRateUsed;
  const perKm = trip.perKmRateUsed;
  if (!isNumber(fixed) || fixed <= 0 || !isNumber(trip.distance)) return null;
  const extraKm = isNumber(trip.additionalKm) && trip.additionalKm > 0 ? trip.additionalKm : 0;
  if (extraKm > 0 && (!isNumber(perKm) || perKm <= 0)) return null;
  const extraAmount = extraKm * (perKm || 0);
  if (Math.round(fixed + extraAmount) !== Math.round(fullFare)) return null;
  return { fixed, extraKm, perKm, extraAmount };
}

/**
 * Lays out one savari trip's bill on [doc] (a PDFKit document): who and
 * when, the meter readings (the trip sheet of a single trip), how the fare
 * was made up, any discount, and the total.
 *
 * Like the contract bill, the passenger's copy: no driver, no notes.
 *
 * @param {object} data
 *   trip   {clientName, clientMobile, tripDate, fromPlace, toPlace, startKm, endKm, distance,
 *           tripRate, fareBeforeDiscount, discountPercent, fixedRateUsed,
 *           perKmRateUsed, additionalKm, vehicleId?: {vehicleNumber, model}}
 *   owner  {name, phone}
 *   lang   'ml' | 'en'
 */
function buildSavariBill(doc, { trip, owner, lang = 'en' }) {
  const L = LABELS[lang] || LABELS.en;
  const kit = pdfKit(doc, { lang, kmLabel: L.km });
  const { money, km } = kit;

  const vehicle = trip.vehicleId;
  const vehicleText = vehicle?.vehicleNumber
    // Gayathri has no "·": a comma reads the same.
    ? [vehicle.vehicleNumber, vehicle.model].filter(Boolean).join(', ')
    : null;

  let y = kit.header(L.title, owner, L.phone);
  y = kit.pairs(
    [{
      label: L.billedTo,
      value: trip.clientName || '—',
      size: 14,
      note: trip.clientMobile ? `${L.phone}: ${trip.clientMobile}` : null,
    }],
    [
      { label: L.date, value: formatDate(trip.tripDate) },
      vehicleText ? { label: L.vehicle, value: vehicleText } : null,
    ],
    y
  ) + 16;
  // Trips saved before from and to existed have neither: leave the row out.
  if (trip.fromPlace || trip.toPlace) {
    y = kit.pairs(
      [{ label: L.from, value: trip.fromPlace || '—' }],
      [{ label: L.to, value: trip.toPlace || '—' }],
      y
    ) + 16;
  }
  y += 8;

  // The meter readings first: what the passenger checks the fare against.
  const charged = trip.tripRate || 0;
  const discounted = isNumber(trip.discountPercent) && trip.discountPercent > 0 && isNumber(trip.fareBeforeDiscount);
  const fullFare = discounted ? trip.fareBeforeDiscount : charged;
  const rows = [];
  if (isNumber(trip.startKm)) rows.push({ item: L.startKm, amount: kit.number(trip.startKm), _muted: true });
  if (isNumber(trip.endKm)) rows.push({ item: L.endKm, amount: kit.number(trip.endKm), _muted: true });
  if (isNumber(trip.distance)) rows.push({ item: L.distance, amount: km(trip.distance), _muted: true });

  const breakdown = fareLines(trip, fullFare);
  if (breakdown) {
    rows.push({ item: L.baseFare(baseKmOf(trip)), amount: money(breakdown.fixed) });
    if (breakdown.extraKm > 0) {
      rows.push({
        item: L.extraKm(kit.number(breakdown.extraKm), money(breakdown.perKm)),
        amount: money(breakdown.extraAmount),
      });
    }
  } else {
    rows.push({ item: L.fare, amount: money(fullFare) });
  }

  y = kit.table(
    [
      { key: 'item', title: L.item, width: 330 },
      { key: 'amount', title: L.amount, width: null, align: 'right' },
    ],
    rows,
    y
  );

  const lines = [];
  if (discounted) {
    lines.push({ label: L.subtotal, value: money(fullFare) });
    lines.push({ label: L.discount(trip.discountPercent), value: `- ${money(fullFare - charged)}` });
  }
  lines.push({ label: L.total, value: money(charged), strong: true });
  y = kit.totals(lines, y);
  kit.footer(L.thanks, L.generated, y);

  return { total: charged };
}

/**
 * One savari trip's bill as a PDF in memory, for the app route and Telegram.
 * Null when the trip is not this user's or is not a savari trip.
 */
async function savariBillPdf({ userId, tripId, lang = 'ml' }) {
  const [trip, owner] = await Promise.all([
    Trip.findOne({ _id: tripId, userId, tripType: 'savari' })
      .populate('vehicleId', 'vehicleNumber model')
      .lean(),
    User.findById(userId).select('name phone').lean(),
  ]);
  if (!trip) return null;
  const { buffer } = await pdfBuffer(PDFDocument, (doc) => buildSavariBill(doc, { trip, owner, lang }));
  return { trip, buffer };
}

module.exports = { buildSavariBill, savariBillPdf, LABELS, fareLines };
