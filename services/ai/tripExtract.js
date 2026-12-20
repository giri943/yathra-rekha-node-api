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
    driverSalary: { type: 'number', description: 'Driver pay for this trip, in rupees, only if stated.' },
    driverSalaryPaid: { type: 'boolean', description: 'True only if the message says the driver was already paid for this trip (ശമ്പളം കൊടുത്തു).' },
    notes: { type: 'string', description: 'Anything else worth keeping that fits no other field.' }
  },
  required: ['isTrip']
};

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const dayString = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const SYSTEM = `You read messages sent to the Telegram bot of a small taxi (vehicle hire) business in Kerala, India, and extract one trip.

Messages are in Malayalam, Manglish (Malayalam in English letters) or English, often mixed. Some are a few words; others are several sentences telling the day's trip, with the facts in any order. Read the whole message before answering.

Words you will see:
- ഇന്ന് / ഇന്നു / innu = today, ഇന്നലെ / innale = yesterday, മിനിഞ്ഞാന്ന് = day before yesterday
- ഓട്ടം / ഓട്ടമുണ്ടായിരുന്നു / ട്രിപ്പ് = a trip (a hire); വണ്ടി = the vehicle
- മുതൽ ... വരെ, "to", "ടു", "-" between two places = from ... to; the same between two numbers = start km to end km
- സ്റ്റാർട്ടിംഗ് കിലോമീറ്റർ / തുടങ്ങിയ കി.മീ / തുടങ്ങിയപ്പോൾ = startKm; അവസാന കിലോമീറ്റർ / തീർന്ന / തിരികെ എത്തിയപ്പോൾ / തിരിച്ചെത്തിയപ്പോൾ = endKm
- ഓടിച്ചത് / ഓടിച്ചു / oodichu / Driver = who drove
- ഓട്ടം വിളിച്ചത് X / X വിളിച്ചു / യാത്രക്കാരൻ / പാർട്ടി / customer = the customer (clientName)
- ഓട്ടക്കൂലി / വണ്ടിക്കൂലി / കൂലി / വാടക / വാങ്ങി / ചാർജ് = the fare charged to the customer
- ശമ്പളം / ബാറ്റ / bata / ഡ്രൈവർക്ക് = the driver's pay (driverSalary). കൊടുത്തു / koduthu / paid = already paid (driverSalaryPaid true). കൊടുക്കണം / കൊടുത്തില്ല / കൊടുത്തിട്ടില്ല = not paid yet (leave driverSalaryPaid out)
- കി.മീ / km = kilometres, രൂപ / rs / ₹ = rupees, കിഴിവ് = discount
- സവാരി / savari = a one-off hire for a customer; കരാർ / contract = a regular contract trip

Two kinds of trip:
- contract: for one of the CONTRACTS listed. Pick its key when the message names that contract or the place it is for, in any script, spelling, word order or ordinal form ("പ്ലാന്റേഷൻ 8ാം ഡിവിഷൻ" = "Plantation Division 8").
- savari: a one-off trip for a customer. Usually has a customer name and a fare.

Rules:
- Pick vehicleKey, driverKey and contractKey ONLY from the lists given, by key. Match across scripts ("രാജു" = "Raju", "പി 1" = "P1"), by plate with or without spaces ("KL3Q5657" = "KL 03 Q 5657", "1003" = "KL 07 B 1003") and by the vehicle's model ("ജീപ്പ്" = Jeep). If unsure or nothing matches, leave the field out. Never make up a key.
- km readings: a number labelled as the start or end reading is startKm or endKm, whatever its size (3-digit readings happen). Unlabelled: two large numbers together are usually the readings, smaller = startKm, larger = endKm. A single number followed by km is distanceKm.
- Money: a number labelled as the fare (കൂലി, വാങ്ങി, rs or ₹ next to the customer) is fare; one labelled as driver pay (ശമ്പളം, ഡ്രൈവർക്ക്) is driverSalary. Never use one number for two fields: in "അവസാന കിലോമീറ്റർ 300 ... ഡ്രൈവർക്ക് 300 രൂപ" the first 300 is endKm and the second is driverSalary.
- Who drove: a name with ഓടിച്ചു / oodichu / "drove" / "driver" is the driver, never the customer. If that driver is not in DRIVERS, leave driverKey out and do not put the name anywhere else. A name on its own, with no word saying who it is, that matches DRIVERS is the driver ("P1 ഇന്ന് 1200 1260 രാജു": Raju drove).
- A vehicle, driver or contract that is not in the lists leaves only its own field out: still read everything else in the message.
- One answer or none: if the message offers a choice or doubt for a field ("Raju allenkil Binu", "Raju or Binu", "P1 aano P2 aano", a question mark), leave that field out. Do not pick one.
- If a number's meaning is unclear, leave it out. Leaving a field out is always better than guessing; the user is asked for anything missing.
- date: work it out from TODAY. "ഡിസംബർ 15" / "15-ന്" / "15-ാം തീയതി" / "15/12": a day without a month or year is the latest such day not after TODAY. A weekday ("കഴിഞ്ഞ വ്യാഴാഴ്ച", "last Thursday", "വ്യാഴാഴ്ച") is the most recent such day before TODAY. Month names: ജനുവരി, ഫെബ്രുവരി, മാർച്ച്, ഏപ്രിൽ, മേയ്, ജൂൺ, ജൂലൈ, ഓഗസ്റ്റ്, സെപ്റ്റംബർ, ഒക്ടോബർ, നവംബർ, ഡിസംബർ. Leave date out if no day is mentioned.
- Places: fromPlace is where the trip started (X-ൽ നിന്ന്, "from X", "സ്റ്റാർട്ട് ചെയ്തത് X"); toPlace is where it went (X വരെ, X-ലേക്ക്, "പോയത് X"). A trip that went to X and came back has toPlace X; fromPlace only if stated. Write each place in its plain form, in the script used, without endings and joining words: "ഗ്യാരേജിൽ നിന്ന്" → "ഗ്യാരേജ്", "പത്തനംതിട്ട വരെ" → "പത്തനംതിട്ട", "ഡിവിഷനിൽ" → "ഡിവിഷൻ". Keep every word of the name itself, initials included: many Kerala places start with a letter ("വി കോട്ടയം" = V Kottayam, "ടി കെ റോഡ്"), so "വി കോട്ടയം ഗ്യാരേജിൽ നിന്ന്" → "വി കോട്ടയം ഗ്യാരേജ്". If a place is said twice in a row, write it once.
- Messages may come from voice typing, with words misheard ("ഓട്ടോ മോഡി" for "ഓട്ടം", repeated words, no punctuation). Read for the meaning; the rules above still apply.
- Names: write the customer's name in its plain form, without endings like -ാണ് / -ആണ് ("പ്രയാഗാണ്" → "പ്രയാഗ്").
- isTrip is false for greetings, questions, expenses (fuel, repairs), salary payments on their own, or anything that is not a trip record. Then leave the other fields out.`;

/**
 * For a voice note: the same rules, plus how to listen. Kept apart from
 * SYSTEM (and the schema apart from TRIP_SCHEMA) so typed messages are asked
 * exactly as before, and their cached eval answers stay valid.
 */
const VOICE_SYSTEM = `${SYSTEM}

VOICE NOTE: the message is the attached audio, a voice note spoken in Malayalam, English or both.
- First write transcript: what was said, word for word, in the script it was spoken in (Malayalam words in Malayalam script, English words in English), with every number written as digits. Leave out only "ആ", "ഉം" and similar sounds.
- Then extract the trip from what was said, by the rules above.
- Numbers are often spoken as words: "നാല്പത്തയ്യായിരത്തി ഇരുനൂറ്റി മുപ്പത്" = 45230, "ആയിരത്തി ഇരുനൂറ്" = 1200, "മുന്നൂറ്റി അമ്പത്തഞ്ച്" = 355, "twenty three thousand six hundred" = 23600. A phone number is often read one digit at a time ("ഒമ്പത് നാല് നാല് ഏഴ്..." = 9447...).
- "പി വൺ" / "പി ടു" are the short names P1 / P2.
- If the speaker corrects themselves ("പി ടു... അല്ല അല്ല, പി വൺ"), use the correction.
- If the audio is silent, too unclear to follow, or not about a trip, isTrip is false; still write the transcript of whatever could be heard.`;

const VOICE_SCHEMA = {
  ...TRIP_SCHEMA,
  properties: {
    transcript: { type: 'string', description: 'What was said, word for word, numbers as digits.' },
    ...TRIP_SCHEMA.properties
  }
};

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
    text === null ? '(the attached voice note)' : String(text)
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
  // From 1, like the fare: models fill an unstated salary with 0. A real 0
  // (the owner drove) is typed in the salary step instead.
  if (inRange(raw.driverSalary, 1, MAX_MONEY)) draft.salary = Math.round(raw.driverSalary);
  if (raw.driverSalaryPaid === true) draft.salaryPaid = true;

  const notes = text(raw.notes, 500);
  if (notes) draft.notes = notes;
  return draft;
}

/** What the model says it heard, tidied, or null. */
const cleanTranscript = (value) => text(value, 1000);

/**
 * The request for one message: typed [text], or a voice note [audio]
 * ({ mimeType, data } with data as base64). Shared with the eval.
 */
function buildRequest({ text: typed = null, audio = null }, { today, candidates }) {
  if (audio) {
    return {
      system: VOICE_SYSTEM,
      schema: VOICE_SCHEMA,
      parts: [
        { text: buildUserText(null, { today, candidates }) },
        { inlineData: { mimeType: audio.mimeType, data: audio.data } }
      ]
    };
  }
  return { system: SYSTEM, schema: TRIP_SCHEMA, parts: [{ text: buildUserText(typed, { today, candidates }) }] };
}

/**
 * Reads a typed message ([input] a string) or a voice note ([input]
 * { audio: { mimeType, data } }) into a draft (see cleanExtraction), with the
 * transcript for a voice note. [today]: business "now". [candidates]: from
 * makeCandidates. Throws gemini.AiError when the model can't be reached or
 * answers badly; the caller falls back to the menu.
 */
async function extractTrip(input, { today, candidates }) {
  const voice = typeof input === 'object' && input !== null && Boolean(input.audio);
  const request = buildRequest(voice ? input : { text: input }, { today, candidates });
  const { data } = await gemini.generateJson({ feature: voice ? 'trip-voice' : 'trip-extract', ...request });
  return {
    raw: data,
    draft: cleanExtraction(data, { today, candidates }),
    transcript: voice ? cleanTranscript(data?.transcript) : null
  };
}

module.exports = {
  TRIP_SCHEMA,
  SYSTEM,
  VOICE_SCHEMA,
  VOICE_SYSTEM,
  buildRequest,
  cleanTranscript,
  buildUserText,
  makeCandidates,
  cleanExtraction,
  cleanDate,
  extractTrip
};
