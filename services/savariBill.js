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
    amountDue: 'ആകെ തുക',
  },
  en: {
    title: 'Bill',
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
    amountDue: 'Total amount',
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
  const kit = pdfKit(doc, { lang, kmLabel: L.km, owner });
  const { money, km } = kit;
  const vehicle = trip.vehicleId;

  const charged = trip.tripRate || 0;
  const discounted = isNumber(trip.discountPercent) && trip.discountPercent > 0 && isNumber(trip.fareBeforeDiscount);
  const fullFare = discounted ? trip.fareBeforeDiscount : charged;

  const when = `${formatDate(trip.tripDate)}, ${kit.weekday(trip.tripDate)}`;
  let y = kit.band(L.title, when, [trip.clientName, formatDate(trip.tripDate)].filter(Boolean).join(' • '));
  y = kit.lead({
    label: L.billedTo,
    value: trip.clientName || '—',
    note: trip.clientMobile ? `${L.phone} ${trip.clientMobile}` : null,
  }, { label: L.amountDue, value: money(charged) }, y) + 18;

  // From ○ to ●, and the vehicle. Trips saved before from and to existed
  // have neither: the card then shows the vehicle alone.
  y = kit.route({
    fromLabel: L.from,
    from: trip.fromPlace,
    toLabel: L.to,
    to: trip.toPlace,
    vehicleLabel: L.vehicle,
    vehicle: vehicle?.vehicleNumber,
    model: vehicle?.model,
  }, y) + 14;

  // The meter readings: what the passenger checks the fare against. Tiles
  // of their own, not rows under "amount".
  y = kit.tiles([
    isNumber(trip.startKm) ? { label: L.startKm, value: kit.number(trip.startKm) } : null,
    isNumber(trip.endKm) ? { label: L.endKm, value: kit.number(trip.endKm) } : null,
    isNumber(trip.distance) ? { label: L.distance, value: km(trip.distance) } : null,
  ], y);

  const rows = [];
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

  y = kit.section(L.fare, y + 20);
  y = kit.table(
    [
      { key: 'item', title: L.item, width: 330, mixed: true },
      { key: 'amount', title: L.amount, width: null, align: 'right', mixed: true },
    ],
    rows,
    y,
    { head: false }
  );

  const lines = [];
  if (discounted) {
    lines.push({ label: L.subtotal, value: money(fullFare) });
    // "–", not "−": Gayathri has no minus sign.
    lines.push({ label: L.discount(trip.discountPercent), value: `– ${money(fullFare - charged)}`, color: '#067647' });
  }
  y = kit.totals(lines, { label: L.total, value: money(charged) }, y);
  kit.thanks(L.thanks, y);
  kit.finish();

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
