// Reads one typed Telegram message ("ഇന്നലെ P1 ആലുവ to airport 45230-45410
// രാജു 1500") into a trip draft for the Telegram entry flow.
//
// The model only reads. It never saves, never works out money and never
// invents an id:
//   - vehicles, drivers and contracts are offered as short keys (v1, d2, c1)
//     with their names; the model picks a key or none, and a key that isn't
//     on the list is dropped;
//   - every value is checked here (`cleanExtraction`) the way the step-by-step
//     entry checks a typed answer, and anything doubtful is left out, so the
//     entry asks for it;
//   - the draft then goes through the existing entry: the same summary, the
//     same Save button, the same fare and salary formulas (tripMath.js).
//
// What is sent to Google: the message, today's date, and the account's vehicle
// labels (short name + plate), driver names and active contract names. No
// phone numbers, no trip history, no money.

const gemini = require('./gemini');
const { cleanPlace, PLACE_MAX } = require('../tripPlaces');

const TRIP_TYPES = ['contract', 'savari', 'unknown'];

/** Gemini's answer shape. Every field but isTrip may be left out. */
const TRIP_SCHEMA = {
  type: 'object',
  properties: {
    isTrip: { type: 'boolean', description: 'True only if the message records a trip that happened (or is happening today).' },
    tripType: { type: 'string', enum: TRIP_TYPES },
    contractKey: { type: 'string', description: 'Key from CONTRACTS, only if the message names that contract.' },
    vehicleKey: { type: 'string', description: 'Key from VEHICLES, only if the message clearly names that vehicle.' },
    driverKey: { type: 'string', description: 'Key from DRIVERS, only if the message clearly names that driver.' },
    date: { type: 'string', description: 'Trip date as YYYY-MM-DD, worked out from TODAY.' },
    startKm: { type: 'number', description: 'Odometer reading at the start.' },
    endKm: { type: 'number', description: 'Odometer reading at the end.' },
    distanceKm: { type: 'number', description: 'Distance travelled, only when no odometer readings are given.' },
    fromPlace: { type: 'string' },
    toPlace: { type: 'string' },
    clientName: { type: 'string', description: 'Passenger or customer name (savari trips).' },
    clientMobile: { type: 'string', description: 'Passenger phone number, digits only.' },
    fare: { type: 'number', description: 'Amount charged to the customer, in rupees.' },
    discountPercent: { type: 'number' },
    driverSalary: { type: 'number', description: 'Amount paid to the driver for this trip, in rupees, only if stated.' },
    notes: { type: 'string', description: 'Anything else worth keeping that fits no other field.' }
  },
  required: ['isTrip']
};

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const dayString = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const SYSTEM = `You read messages sent to the Telegram bot of a small taxi (vehicle hire) business in Kerala, India, and extract one trip.

Messages are in Malayalam, Manglish (Malayalam in English letters) or English, often mixed, short and informal. Typical words:
- ഇന്ന് / innu = today, ഇന്നലെ / innale = yesterday, മിനിഞ്ഞാന്ന് = day before yesterday
- മുതൽ ... വരെ, "to", "ടു", "-" between two places = from ... to; the same between two numbers = start km to end km
- കി.മീ / km = kilometres, രൂപ / rs / ₹ = rupees, ഡ്രൈവർക്ക് = to the driver, കിഴിവ് = discount
- സവാരി / savari = a one-off hire for a passenger; കരാർ / contract = a regular contract trip (a school, a company)

Two kinds of trip:
- contract: for one of the CONTRACTS listed. Pick its key only when the message names it (in any script or spelling).
- savari: a one-off trip for a passenger. Usually has a passenger name, sometimes a fare.

Rules:
- Pick vehicleKey, driverKey and contractKey ONLY from the lists given, by key. Match across scripts ("രാജു" = "Raju", "പി 1" = "P1") and by plate digits ("1003" = "KL 07 B 1003"). If unsure or nothing matches, leave the field out. Never make up a key.
- Two large numbers (4 digits or more) together are usually odometer readings: the smaller is startKm, the larger endKm. A single number followed by km is distanceKm. A number with രൂപ / rs / ₹, or a round amount like 1500 next to the passenger, is the fare.
- Who drove: a name with ഓടിച്ചു / oodichu / odichu / "drove" / "driver" is the driver, never the passenger. If that driver is not in DRIVERS, leave driverKey out and do not put the name anywhere else.
- One answer or none: if the message offers a choice or doubt for a field ("Raju allenkil Binu", "Raju or Binu", "P1 aano P2 aano", a question mark), leave that field out. Do not pick one.
- If a number's meaning is unclear, leave it out. Leaving a field out is always better than guessing; the user is asked for anything missing.
- date: work it out from TODAY. Leave it out if no day is mentioned.
- Keep place and passenger names as written (same script), without words like "to" or "മുതൽ".
- isTrip is false for greetings, questions, expenses (fuel, repairs) or anything that is not a trip record. Then leave the other fields out.`;

/** The user turn: today, the lists, and the message. */
function buildUserText(text, { today, candidates }) {
  const list = (items, show) => (items.length ? items.map((i) => `${i.key}: ${show(i)}`).join('\n') : '(none)');
  return [
    `TODAY: ${dayString(today)} (${WEEKDAYS[today.getDay()]})`,
    '',
    'VEHICLES (key: short name · plate · model):',
    list(candidates.vehicles, (v) => [v.label, v.model].filter(Boolean).join(' · ')),
    '',
    'DRIVERS:',
    list(candidates.drivers, (d) => d.name),
    '',
    'CONTRACTS:',
    list(candidates.contracts, (c) => c.name),
    '',
    'MESSAGE:',
    String(text)
  ].join('\n');
}

/**
 * The account's vehicles, drivers and active contracts as the model sees
 * them: [{ key, id, ... }]. [vehicles] etc. are lean documents.
 */
function makeCandidates({ vehicles = [], drivers = [], contracts = [] }, vehicleLabel) {
  return {
    vehicles: vehicles.map((v, i) => ({ key: `v${i + 1}`, id: String(v._id), label: vehicleLabel(v), model: v.model || '' })),
    drivers: drivers.map((d, i) => ({ key: `d${i + 1}`, id: String(d._id), name: d.name })),
    contracts: contracts.map((c, i) => ({ key: `c${i + 1}`, id: String(c._id), name: c.contractName }))
  };
}

// ------------------------------------------------------------------ checking

const MAX_KM = 9999999;
const MAX_MONEY = 1000000;

const isNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const inRange = (v, min, max) => isNumber(v) && v >= min && v <= max;
const text = (v, max) => {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\s+/g, ' ').trim();
  return t && t.length <= max ? t : null;
};

/** A YYYY-MM-DD from 2020 up to today, or null. */
function cleanDate(value, today) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!match) return null;
  const [y, m, d] = match.slice(1).map(Number);
  const date = new Date(y, m - 1, d);
  if (date.getMonth() !== m - 1 || date.getDate() !== d) return null;
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  if (date < new Date(2020, 0, 1) || date > startOfToday) return null;
  return dayString(date);
}

/**
 * The model's answer [raw] checked against [candidates]: a draft holding only
 * values that passed, with ids in place of keys. `isTrip` false means the
 * message was not a trip.
 */
function cleanExtraction(raw, { today, candidates }) {
  if (!raw || typeof raw !== 'object' || raw.isTrip !== true) return { isTrip: false };
  const pick = (items, key) => items.find((i) => i.key === key)?.id || null;
  const draft = { isTrip: true };

  const contractId = pick(candidates.contracts, raw.contractKey);
  if (contractId) {
    draft.type = 'contract';
    draft.contractId = contractId;
  } else if (raw.tripType === 'savari' || raw.tripType === 'contract') {
    draft.type = raw.tripType;
  }

  const vehicleId = pick(candidates.vehicles, raw.vehicleKey);
  if (vehicleId) draft.vehicleId = vehicleId;
  const driverId = pick(candidates.drivers, raw.driverKey);
  if (driverId) draft.driverId = driverId;

  const date = cleanDate(raw.date, today);
  if (date) draft.date = date;

  // Both readings, the end past the start; otherwise neither (he is asked).
  if (inRange(raw.startKm, 0, MAX_KM) && inRange(raw.endKm, 0, MAX_KM) && raw.endKm > raw.startKm) {
    draft.startKm = raw.startKm;
    draft.endKm = raw.endKm;
  } else if (inRange(raw.startKm, 0, MAX_KM) && !isNumber(raw.endKm)) {
    draft.startKm = raw.startKm;
  } else if (!isNumber(raw.startKm) && !isNumber(raw.endKm) && inRange(raw.distanceKm, 1, 5000)) {
    draft.distanceKm = raw.distanceKm;
  }

  for (const field of ['fromPlace', 'toPlace']) {
    const place = cleanPlace(raw[field]);
    if (place && place.length <= PLACE_MAX) draft[field] = place;
  }

  if (draft.type !== 'contract') {
    const clientName = text(raw.clientName, 80);
    if (clientName) draft.clientName = clientName;
    const phone = text(raw.clientMobile, 20);
    if (phone && (phone.match(/\d/g) || []).length >= 6) draft.clientMobile = phone;
    if (inRange(raw.fare, 1, MAX_MONEY)) draft.fare = Math.round(raw.fare);
    if (inRange(raw.discountPercent, 0, 100)) draft.discountPercent = raw.discountPercent;
  }
  if (inRange(raw.driverSalary, 0, MAX_MONEY)) draft.salary = Math.round(raw.driverSalary);

  const notes = text(raw.notes, 500);
  if (notes) draft.notes = notes;
  return draft;
}

/**
 * Reads [text] into a draft (see cleanExtraction). [today]: business "now".
 * [candidates]: from makeCandidates. Throws gemini.AiError when the model
 * can't be reached or answers badly; the caller falls back to the
 * step-by-step entry.
 */
async function extractTrip(text, { today, candidates }) {
  const { data } = await gemini.generateJson({
    feature: 'trip-extract',
    system: SYSTEM,
    parts: [{ text: buildUserText(text, { today, candidates }) }],
    schema: TRIP_SCHEMA
  });
  return { raw: data, draft: cleanExtraction(data, { today, candidates }) };
}

module.exports = {
  TRIP_SCHEMA,
  SYSTEM,
  buildUserText,
  makeCandidates,
  cleanExtraction,
  cleanDate,
  extractTrip
};
