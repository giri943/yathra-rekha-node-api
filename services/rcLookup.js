// A vehicle's RC details from VAHAN, through API Sathi (vehicle-rc-v1): the
// four dates the app tracks (insurance, tax, test/fitness, pollution), and
// the model and maker for a new vehicle.
//
// Their documentation and their sandbox disagree on the reply's shape (the
// docs list fitness_upto and no tax or PUC date; the sandbox sends tax_upto
// and pucc_upto and no fitness date), so each date is looked for under every
// name either uses, and in the "raw" source record, in any of the date
// formats seen. Whatever a live record lacks is reported as missing, never
// guessed.
//
// Dates only move forward: a fetched date earlier than the one saved means
// VAHAN hasn't caught up with a renewal yet, and the saved one stays.
//
// Each lookup costs money (about ₹4), so a user gets at most DAILY_LIMIT a
// day, and every one is logged (RcLookup) with API Sathi's call id.
//
// The latest record per account and number is saved (RcRecord), and reused
// instead of paying again until one of its document dates has passed: VAHAN
// only changes when a document is renewed, and a document is renewed when it
// runs out. (The owner chose this rule.)

const apiSathi = require('./apiSathi');
const RcLookup = require('../models/RcLookup');
const RcRecord = require('../models/RcRecord');
const Vehicle = require('../models/Vehicle');
const { startOfBusinessToday } = require('../utils/clock');

const PRODUCT = 'vehicle-rc-v1';
const DAILY_LIMIT = 15;
const RC_PATTERN = /^[A-Z]{2}[0-9]{1,2}[A-Z]{0,3}[0-9]{1,4}$/;

/**
 * The app's four dates, by the names a reply may use for each. A live reply
 * (KL vehicle, 2026-12-01) had insurance_upto, tax_upto and pucc_upto at the
 * top, and the fitness date only in its raw record, as rcFitUpto; the raw
 * record names the others rcInsuranceUpto, rcTaxUpto, rcPuccUpto.
 */
const DATE_FIELDS = {
  insuranceExpiry: ['insurance_upto', 'insurance_valid_upto', 'rc_insurance_upto', 'insurance_validity', 'rcInsuranceUpto'],
  taxDate: ['tax_upto', 'tax_paid_upto', 'mv_tax_upto', 'rc_tax_upto', 'tax_valid_upto', 'rcTaxUpto'],
  testDate: ['fitness_upto', 'fit_upto', 'rc_fit_upto', 'fitness_valid_upto', 'fitness_validity', 'rcFitUpto'],
  pollutionDate: ['pucc_upto', 'puc_upto', 'pucc_valid_upto', 'rc_pucc_upto', 'puc_valid_upto', 'rcPuccUpto']
};

/**
 * A transport (commercial) vehicle's registration runs only as long as its
 * fitness, so its rc_expiry_date IS the fitness date (the live reply had
 * both as 15-05-2027). A private vehicle's is the 15-year registration:
 * never a test date.
 */
const isTransport = (data) => data.is_commercial === true || data.raw?.rcVhType === 'T' ||
  /transport|goods|passenger|taxi|cab|maxi/i.test(String(data.vehicle_class || data.raw?.rcVhClassDesc || ''));
const DATE_NAMES = Object.keys(DATE_FIELDS);

/** Messages for the app and Telegram, by what went wrong. */
const MESSAGES = {
  INVALID_NUMBER: 'വാഹന നമ്പർ ശരിയല്ല. ഉദാ: KL07AB1234',
  NOT_FOUND: 'ഈ നമ്പറിൽ RC രേഖ കണ്ടെത്തിയില്ല. നമ്പർ ഒന്നുകൂടി നോക്കൂ.',
  INVALID: 'ഈ നമ്പർ VAHAN സ്വീകരിച്ചില്ല. നമ്പർ ഒന്നുകൂടി നോക്കൂ.',
  MULTIPLE: 'ഈ നമ്പറിൽ ഒന്നിലധികം രേഖകളുണ്ട്. മുഴുവൻ നമ്പറും നൽകൂ.',
  WALLET_EMPTY: 'RC നോക്കാനുള്ള API Sathi അക്കൗണ്ടിൽ പണം തീർന്നു. റീചാർജ് ചെയ്യണം.',
  TRY_LATER: 'VAHAN ഇപ്പോൾ ലഭ്യമല്ല. കുറച്ച് കഴിഞ്ഞ് വീണ്ടും ശ്രമിക്കൂ.',
  NOT_CONFIGURED: 'RC നോക്കൽ ഇതുവരെ സജ്ജമാക്കിയിട്ടില്ല.',
  DAILY_LIMIT: `ഇന്ന് ${DAILY_LIMIT} തവണ RC നോക്കി. നാളെ വീണ്ടും ശ്രമിക്കൂ.`,
  FAILED: 'RC വിവരം ഇപ്പോൾ കിട്ടിയില്ല. കുറച്ച് കഴിഞ്ഞ് ശ്രമിക്കൂ.',
  NO_VEHICLE: 'ഈ വാഹനം ഇപ്പോൾ ആപ്പിൽ കാണുന്നില്ല.',
  DUPLICATE: 'ഈ നമ്പറിൽ ഒരു വാഹനം ഇതിനകം ചേർത്തിട്ടുണ്ട്. വാഹനങ്ങളുടെ ലിസ്റ്റിൽ അത് തുറന്ന് നോക്കൂ.'
};

/**
 * A failed lookup, with what to tell the person. Always a 4xx (400 bad
 * number, 429 daily cap, else 422): the app shows a 4xx's Malayalam message
 * as it is, but takes a 404 for a wrong address and a 5xx for a crash, and
 * would hide "recharge" or "try later" behind a generic error. [code] says
 * which.
 */
class RcLookupError extends Error {
  constructor(code, { httpStatus = 422, callId = null } = {}) {
    super(MESSAGES[code] || MESSAGES.FAILED);
    this.name = 'RcLookupError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.callId = callId;
  }
}

/** "KL 07 ab-1234" → "KL07AB1234", or null when it can't be an RC number. */
function normaliseRcNumber(value) {
  const rc = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return RC_PATTERN.test(rc) ? rc : null;
}

const MONTHS = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };

/**
 * A date as the app stores it (that day's midnight, the server's wall
 * clock), from "2026-08-20", "20-08-2026", "20/08/2026" or "20-Aug-2026".
 * Null for anything else ("", "NA", "LTT" for lifetime tax...).
 */
function parseRcDate(value) {
  const text = String(value ?? '').trim();
  let y; let m; let d;
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(text);
  if (match) [, y, m, d] = match.map(Number);
  if (!match) {
    match = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(text);
    if (match) [, d, m, y] = match.map(Number);
  }
  if (!match) {
    match = /^(\d{1,2})[-/ ]([A-Za-z]{3})[A-Za-z]*[-/ ](\d{4})$/.exec(text);
    if (match) {
      d = Number(match[1]);
      m = MONTHS[match[2].toUpperCase()];
      y = Number(match[3]);
    }
  }
  if (!match || !m || y < 2000 || y > 2100) return null;
  const date = new Date(y, m - 1, d);
  return date.getMonth() === m - 1 && date.getDate() === d ? date : null;
}

const text = (value) => {
  const s = String(value ?? '').trim();
  return s && !/^(na|n\/a|null|-)$/i.test(s) ? s : null;
};

/** The first of [names] with a value, in the reply or its raw record. */
function pick(data, names) {
  for (const source of [data, data.raw && typeof data.raw === 'object' ? data.raw : {}]) {
    for (const name of names) {
      if (text(source[name])) return source[name];
    }
  }
  return null;
}

/**
 * Which of the app's vehicle types (scripts/seed-classifications.js) the RC
 * describes: { category, type }, or null when it can't tell. A suggestion:
 * the form selects it, and he can change it.
 *
 * VAHAN's class says goods or passenger, private or transport; the model
 * name says which kind (a "MAXX PICK UP" is a Pickup, a Bolero a Bolero);
 * for goods vehicles without a telling name, the unladen weight decides.
 */
function suggestClassification({ vehicleClass, model, transport, unladenKg }) {
  const cls = String(vehicleClass || '').toLowerCase();
  const name = String(model || '').toLowerCase();
  if (!cls && !name) return null;
  const has = (pattern) => pattern.test(name);

  const threeWheeler = /three wheeler|3 wheeler|e-?rickshaw|auto ?rickshaw/.test(cls) || has(/\bape\b|auto ?rickshaw/);
  const goods = /goods|carrier|lgv|hgv|mgv|truck|tractor|pick ?up/.test(cls) && !/passenger/.test(cls);

  if (threeWheeler && !goods) return { category: 'Commercial', type: 'Auto-Rickshaw' };
  if (goods || (threeWheeler && goods)) {
    if (threeWheeler || has(/\bace\b|\bape\b|tempo|magic|super carry|jeeto|chhota|alfa/)) {
      return { category: 'Goods Carriers', type: 'Tempo' };
    }
    if (has(/pick ?up|pik ?up|maxx|dost|intra|yodha|camper|bolero|imperio|supro|kuv/)) {
      return { category: 'Goods Carriers', type: 'Pickup' };
    }
    if (has(/407|709|eicher|canter|lpt|lpk|truck|pro \d|partner|boss/)) {
      return { category: 'Goods Carriers', type: 'Mini Truck' };
    }
    if (unladenKg > 0) {
      if (unladenKg < 1000) return { category: 'Goods Carriers', type: 'Tempo' };
      if (unladenKg <= 2200) return { category: 'Goods Carriers', type: 'Pickup' };
      return { category: 'Goods Carriers', type: 'Mini Truck' };
    }
    return { category: 'Goods Carriers', type: 'Pickup' };
  }
  if (/bus/.test(cls) || has(/\bbus\b/)) return { category: 'Commercial', type: 'Bus' };

  // Passenger vehicles: the model first, as he groups them.
  if (has(/bolero/)) return { category: 'Passenger Carriers', type: 'Bolero' };
  if (has(/jeep|thar|commander|major|marshal|armada|gypsy|classic/)) return { category: 'Passenger Carriers', type: 'Jeep' };
  if (has(/omni|eeco|\bvan\b|traveller|winger|urbania|cruiser|tavera|force/) || /maxi ?cab/.test(cls)) {
    return { category: 'Passenger Carriers', type: 'Van' };
  }
  if (transport || /motor ?cab|taxi|tourist/.test(cls)) return { category: 'Commercial', type: 'Taxi' };
  if (/motor ?car|lmv|car/.test(cls)) return { category: 'Passenger Carriers', type: 'Car' };
  return null;
}

/**
 * What a 200 reply says: { status, details }. status is found, notFound,
 * invalid or multiple (result codes 101 / 103 / 102 / 106; the sandbox sends
 * 0 and no "verified").
 */
function readReply(data) {
  const code = Number(data.result_code);
  let status;
  if (data.verified === true) status = 'found';
  else if (code === 102) status = 'invalid';
  else if (code === 106) status = 'multiple';
  else if (data.verified === false || code === 103) status = 'notFound';
  else status = 'found';
  if (status !== 'found') return { status, details: null };

  const dates = {};
  for (const name of DATE_NAMES) {
    const value = parseRcDate(pick(data, DATE_FIELDS[name]));
    if (value) dates[name] = value;
  }
  if (!dates.testDate && isTransport(data)) {
    const value = parseRcDate(pick(data, ['rc_expiry_date', 'rcRegnUpto']));
    if (value) dates.testDate = value;
  }
  const makerModel = text(pick(data, ['maker_model', 'rcMakerModel']));
  const model = text(pick(data, ['model', 'maker_model_name'])) || makerModel;
  const vehicleClass = text(pick(data, ['vehicle_class', 'class', 'rcVhClassDesc']));
  return {
    status,
    details: {
      dates,
      classification: suggestClassification({
        vehicleClass,
        model: [model, makerModel].filter(Boolean).join(' '),
        transport: isTransport(data),
        unladenKg: Number(pick(data, ['unladen_weight', 'rcUnldWt'])) || 0
      }),
      model,
      manufacturer: text(pick(data, ['maker', 'manufacturer', 'maker_name', 'rcMakerDesc'])),
      vehicleClass,
      fuelType: text(pick(data, ['fuel_type', 'rcFuelDesc'])),
      registrationDate: parseRcDate(pick(data, ['registration_date', 'reg_date', 'rcRegnDt']))
    }
  };
}

// ------------------------------------------------------------ saved record

/** Never kept: contact details the app has no use for. */
const DROPPED = /mobile|phone|email|e_mail/i;

/** A copy of [value] without mobile numbers, phones or e-mails, at any depth. */
function withoutContacts(value) {
  if (Array.isArray(value)) return value.map(withoutContacts);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, inner] of Object.entries(value)) {
    if (!DROPPED.test(key)) out[key] = withoutContacts(inner);
  }
  return out;
}

/**
 * What the app shows from a record besides the dates: the owner (name and
 * address), and facts about the vehicle. Missing ones are left out.
 */
function readExtras(data) {
  const owner = {
    name: text(pick(data, ['owner_name', 'rcOwnerName'])),
    address: text(pick(data, ['present_address', 'permanent_address', 'rcPresentAddress', 'rcPermanentAddress']))
  };
  const info = {
    rto: text(pick(data, ['reg_authority', 'rcRegisteredAt'])),
    status: text(pick(data, ['status', 'rcStatus'])),
    insuranceCompany: text(pick(data, ['insurance_company', 'rcInsuranceComp'])),
    insurancePolicyNumber: text(pick(data, ['insurance_policy_number', 'rcInsurancePolicyNo'])),
    financer: text(pick(data, ['financer', 'rcFinancer'])),
    chassis: text(pick(data, ['chassis', 'rcChasiNo', 'rcChassisNo'])),
    engine: text(pick(data, ['engine', 'rcEngNo', 'rcEngineNo'])),
    colour: text(pick(data, ['vehicle_colour', 'rcColor'])),
    bodyType: text(pick(data, ['body_type', 'rcBodyTypeDesc'])),
    seats: text(pick(data, ['seat_capacity', 'rcSeatCap'])),
    unladenWeight: text(pick(data, ['unladen_weight', 'rcUnldWt'])),
    manufactured: text(pick(data, ['manufacturing_month_year', 'rcManuMonthYr'])),
    permitUpto: text(pick(data, ['permit_valid_upto', 'national_permit_upto', 'rcPermitValidUpto']))
  };
  const kept = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null));
  return { owner: kept(owner), info: kept(info) };
}

/** True once any document date in the record is before today. */
function anyExpired(dates, today = startOfBusinessToday()) {
  return Object.values(dates).some((d) => d < today);
}

/**
 * Whether [userId] already has a vehicle numbered [rc] ("KL03Q5708"),
 * however it was typed ("KL 03 Q 5708", "kl-03-q-5708"). Compared on every
 * vehicle's number rather than the stored key, which vehicles saved before
 * the key existed may lack; an owner has a handful of vehicles.
 */
async function alreadyAdded(userId, rc) {
  const vehicles = await Vehicle.find({ userId })
    .select('vehicleNumber').setOptions({ excludeClassification: true }).lean();
  return vehicles.some((v) => normaliseRcNumber(v.vehicleNumber) === rc);
}

/** The saved record of [rc] for [userId], or null. */
const savedRecord = (userId, rc) => RcRecord.findOne({ userId, rcNumber: rc }).lean();

/** A saved record as a lookup's answer. */
function fromRecord(record) {
  const { details } = readReply(record.data);
  return {
    rcNumber: record.rcNumber,
    details,
    ...readExtras(record.data),
    callId: record.callId,
    sandbox: false,
    cached: true,
    fetchedAt: record.fetchedAt
  };
}

/**
 * The saved RC record of a saved vehicle, for the app to show: never a paid
 * lookup. Null when the vehicle has none yet.
 */
async function recordForVehicle({ userId, vehicleId }) {
  const vehicle = await Vehicle.findOne({ _id: vehicleId, userId })
    .select('vehicleNumber').setOptions({ excludeClassification: true }).lean().catch(() => null);
  if (!vehicle) throw new RcLookupError('NO_VEHICLE');
  const rc = normaliseRcNumber(vehicle.vehicleNumber);
  const record = rc ? await savedRecord(userId, rc) : null;
  return record ? fromRecord(record) : null;
}

/** Forgets the saved record of a vehicle number (the vehicle was deleted). */
function forgetRecord(userId, vehicleNumber) {
  const rc = normaliseRcNumber(vehicleNumber);
  return rc ? RcRecord.deleteMany({ userId, rcNumber: rc }) : Promise.resolve();
}

/** API Sathi's failure as ours. */
function failureCode(error) {
  if (error.code === 'NOT_CONFIGURED') return 'NOT_CONFIGURED';
  if (error.httpStatus === 402) return 'WALLET_EMPTY';
  if (error.httpStatus === 422 || error.httpStatus === 404) return 'INVALID';
  if (error.transient) return 'TRY_LATER';
  return 'FAILED';
}

/**
 * Looks up [rcNumber] for [userId]: the saved record while none of its
 * dates has passed (free), else API Sathi (paid). Returns { rcNumber,
 * details, owner, info, callId, sandbox, cached, fetchedAt }; throws
 * RcLookupError. [source]: form, refresh or telegram. [force]: ask VAHAN
 * even so, when he asks to ("check anyway"): a document renewed before it
 * ran out leaves the saved record looking current.
 */
async function lookup({ userId, rcNumber, vehicleId = null, source, force = false }, options = {}) {
  const rc = normaliseRcNumber(rcNumber);
  if (!rc) throw new RcLookupError('INVALID_NUMBER', { httpStatus: 400 });

  // Adding a vehicle he already has: saving it would fail as a duplicate, so
  // say so now, before anything is paid for (it once cost a lookup).
  if (source === 'form' && await alreadyAdded(userId, rc)) {
    throw new RcLookupError('DUPLICATE', { httpStatus: 409 });
  }

  if (!force) {
    const saved = await savedRecord(userId, rc);
    if (saved && !anyExpired(readReply(saved.data).details?.dates || {})) return fromRecord(saved);
  }

  if (!apiSathi.isConfigured()) throw new RcLookupError('NOT_CONFIGURED');

  const today = await RcLookup.countDocuments({ userId, createdAt: { $gte: startOfBusinessToday() } });
  if (today >= DAILY_LIMIT) throw new RcLookupError('DAILY_LIMIT', { httpStatus: 429 });

  const log = { userId, vehicleId, rcNumber: rc, source, sandbox: apiSathi.isSandbox() };
  let answer;
  try {
    answer = await apiSathi.call(PRODUCT, { rc_number: rc }, options);
  } catch (error) {
    if (!(error instanceof apiSathi.ApiSathiError)) throw error;
    const code = failureCode(error);
    await RcLookup.create({ ...log, outcome: error.code, httpStatus: error.httpStatus, callId: error.callId });
    // Their message names the cause ("source temporarily unavailable"...); it
    // carries no key and no personal data.
    console.warn(`RC lookup failed: ${error.code} (${error.httpStatus}), call ${error.callId || '-'}: ${error.message}`);
    throw new RcLookupError(code, { callId: error.callId });
  }

  const { status, details } = readReply(answer.data);
  await RcLookup.create({
    ...log,
    outcome: status,
    httpStatus: 200,
    callId: answer.callId,
    datesFound: details ? Object.keys(details.dates) : []
  });
  if (status !== 'found') {
    const code = { notFound: 'NOT_FOUND', invalid: 'INVALID', multiple: 'MULTIPLE' }[status];
    throw new RcLookupError(code, { callId: answer.callId });
  }
  const fetchedAt = new Date();
  // A sandbox record is fake: shown, never kept.
  if (!answer.sandbox) {
    await RcRecord.updateOne(
      { userId, rcNumber: rc },
      { $set: { data: withoutContacts(answer.data), fetchedAt, callId: answer.callId } },
      { upsert: true }
    );
  }
  return {
    rcNumber: rc,
    details,
    ...readExtras(answer.data),
    callId: answer.callId,
    sandbox: answer.sandbox,
    cached: false,
    fetchedAt
  };
}

/**
 * What the fetched [dates] would change on [vehicle], forward only:
 * { changes: [{ field, from, to }], same, older: [{ field, saved, fetched }],
 * missing }. "older": VAHAN still shows an earlier date than the one saved
 * (a renewal it hasn't caught up with); the saved one stays.
 */
function compareDates(vehicle, dates) {
  const out = { changes: [], same: [], older: [], missing: [] };
  const day = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  for (const field of DATE_NAMES) {
    const fetched = dates[field];
    if (!fetched) {
      out.missing.push(field);
      continue;
    }
    const saved = vehicle[field] ? new Date(vehicle[field]) : null;
    if (!saved || day(fetched) > day(saved)) out.changes.push({ field, from: saved, to: fetched });
    else if (day(fetched) === day(saved)) out.same.push(field);
    else out.older.push({ field, saved, fetched });
  }
  return out;
}

/**
 * Refreshes a saved vehicle's dates from its RC: looks it up by its number
 * and moves forward any date VAHAN has newer. A sandbox (test_ key) answer
 * is fake, so it is only shown, never saved: applied is false.
 * Returns { vehicle, changes, same, older, missing, applied, callId, sandbox }.
 */
async function refreshVehicle({ userId, vehicleId, source, force = false }, options = {}) {
  const vehicle = await Vehicle.findOne({ _id: vehicleId, userId }).lean().catch(() => null);
  if (!vehicle) throw new RcLookupError('NO_VEHICLE');
  const found = await lookup({ userId, rcNumber: vehicle.vehicleNumber, vehicleId: vehicle._id, source, force }, options);
  const compared = compareDates(vehicle, found.details.dates);
  const applied = !found.sandbox && compared.changes.length > 0;
  let saved = vehicle;
  if (applied) {
    const $set = {};
    for (const { field, to } of compared.changes) $set[field] = to;
    saved = await Vehicle.findOneAndUpdate({ _id: vehicle._id, userId }, { $set }, { returnDocument: 'after' })
      .populate('classificationId');
  }
  return {
    vehicle: saved,
    ...compared,
    applied,
    owner: found.owner,
    callId: found.callId,
    sandbox: found.sandbox,
    cached: found.cached,
    fetchedAt: found.fetchedAt
  };
}

module.exports = {
  lookup,
  refreshVehicle,
  recordForVehicle,
  forgetRecord,
  readExtras,
  withoutContacts,
  anyExpired,
  compareDates,
  normaliseRcNumber,
  parseRcDate,
  readReply,
  suggestClassification,
  RcLookupError,
  MESSAGES,
  DATE_NAMES,
  DAILY_LIMIT
};
