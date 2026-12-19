// Doing the app's daily work from Telegram: adding a trip or an expense step
// by step, undoing it, the recent lists, search, opening and deleting an
// entry, a contract's bill on demand and a driver's summary.
//
// An entry in progress lives on the chat's TelegramLink (flow), so a restart
// or the server sleeping between two messages loses nothing. Every step
// sends one prompt; when it is answered the prompt is edited down to the
// answer, so the chat reads as a record of what was entered.
//
// Everyone linked to an account may add and delete (the owner chose this:
// it is family). Every read and write is limited to the link's userId.
//
// Wording lives in ./entryFormat.js. Trip money is ../tripMath.js, the
// app's own formulas.

const crypto = require('crypto');
const api = require('./api');
const ef = require('./entryFormat');
const { escapeHtml, dayWordFull, monthYear } = require('./format');
const { safeSend, safeEdit, safeDelete } = require('./send');
const TelegramLink = require('../../models/TelegramLink');
const Trip = require('../../models/Trip');
const Expense = require('../../models/Expense');
const Vehicle = require('../../models/Vehicle');
const { vehicleLabel } = require('../../utils/vehicleName');
const Contract = require('../../models/Contract');
const Driver = require('../../models/Driver');
const { contractBillPdf } = require('../contractBillPdf');
const { savariBillPdf } = require('../savariBill');
const { driverStatementPdf } = require('../driverStatement');
const { pdfFilename, fileDate, monthName: pdfMonth } = require('../pdf/kit');
const { lastEndKm } = require('../lastKm');
const { cleanPlace, lastPlaces, PLACE_MAX, PLACE_TOO_LONG } = require('../tripPlaces');
const math = require('../tripMath');
const { businessNow, startOfBusinessToday } = require('../../utils/clock');
const { sameName } = require('../../utils/names');
const { containsRegex, vehicleIdsMatching } = require('../../utils/search');

/** An unfinished entry is dropped after this long without an answer. */
const FLOW_MINUTES = 60;

/** Which costs need a vehicle, and shared cans: one rule with the app. */
const rules = require('../expenseRules');
const { BUSINESS_COSTS } = rules;

const TRIP_POPULATE = [
  { path: 'contractId', select: 'contractName' },
  { path: 'vehicleId', select: 'vehicleNumber shortName', options: { excludeClassification: true } }
];

// ---------------------------------------------------------------- state

const flowAlive = (flow) => Boolean(flow && flow.expiresAt && new Date(flow.expiresAt) > new Date());

const dayString = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** A stored "2026-11-30" as that day's midnight (the app's convention). */
function dayFrom(value) {
  const [y, m, d] = String(value).split('-').map(Number);
  return new Date(y, m - 1, d);
}

const today = () => businessNow();
const startOfToday = () => startOfBusinessToday();

/** Saves the entry, renewing its hour. Clears a waiting renewal. */
async function saveFlow(link, flow) {
  flow.expiresAt = new Date(Date.now() + FLOW_MINUTES * 60 * 1000);
  await TelegramLink.updateOne({ _id: link._id }, { $set: { flow, pending: null } });
  link.flow = flow;
  link.pending = null;
}

async function endFlow(link) {
  await TelegramLink.updateOne({ _id: link._id }, { $set: { flow: null } });
  link.flow = null;
}

function newFlow(kind, step, startedBy) {
  return {
    kind,
    step,
    data: {},
    nonce: crypto.randomBytes(4).toString('hex'),
    promptId: null,
    tidy: startedBy ? [startedBy] : []
  };
}

/**
 * Remembers messages of the entry (its prompts, his typed answers, the
 * warnings) to delete when it ends, so the chat keeps only the saved entry.
 */
function track(flow, ...messageIds) {
  if (!Array.isArray(flow.tidy)) flow.tidy = [];
  for (const id of messageIds) if (Number.isInteger(id)) flow.tidy.push(id);
}

/** The entry is over: its steps go, all but [keep]. */
const tidyAway = (chatId, flow, keep) => safeDelete(chatId, flow.tidy, { keep: [keep] });

/** Sends a prompt and remembers it as the one whose buttons count. */
async function showPrompt(link, chatId, { text, keyboard }) {
  const message = await safeSend(chatId, text, keyboard ? { reply_markup: keyboard } : undefined);
  link.flow.promptId = message ? message.message_id : null;
  track(link.flow, link.flow.promptId);
  await saveFlow(link, link.flow);
}

/** Turns the current prompt into a record of its answer (its buttons go). */
async function closePrompt(chatId, flow, text) {
  if (flow.promptId) await safeEdit(chatId, flow.promptId, text);
}

// ----------------------------------------------------------------- lookups

const vehiclesOf = (userId) => Vehicle.find({ userId })
  .select('vehicleNumber shortName model')
  .setOptions({ excludeClassification: true })
  .sort({ createdAt: -1 })
  .lean();

const driversOf = (userId) => Driver.find({ userId }).sort({ name: 1 }).lean();

/** With its type populated, for the rates. */
const vehicleWithRates = (userId, id) => Vehicle.findOne({ _id: id, userId }).lean().catch(() => null);

const findOwned = (Model, userId, id) => (id
  ? Model.findOne({ _id: id, userId }).lean().catch(() => null)
  : Promise.resolve(null));


// ------------------------------------------------------------------ prompts

/** Sends the prompt for the entry's current step. */
async function ask(link, chatId) {
  const flow = link.flow;
  const { nonce, data } = flow;
  const userId = link.userId;

  switch (flow.step) {
    case 'type':
      return showPrompt(link, chatId, ef.tripTypePrompt(nonce));
    case 'contract': {
      const contracts = await Contract.find({ userId, contractEndDate: { $gte: startOfToday() } })
        .sort({ contractName: 1 }).lean();
      return showPrompt(link, chatId, contracts.length
        ? ef.contractPrompt(nonce, contracts)
        : ef.noContractsPrompt(nonce));
    }
    case 'vehicle': {
      const vehicles = await vehiclesOf(userId);
      if (vehicles.length === 0) {
        await endFlow(link);
        return safeSend(chatId, ef.NO_VEHICLES);
      }
      const isExpense = flow.kind === 'expense';
      return showPrompt(link, chatId, ef.vehiclePrompt(nonce, vehicles, {
        forExpense: isExpense,
        allowNone: isExpense && BUSINESS_COSTS.includes(data.category),
        allowShare: isExpense && data.category === 'fuel',
        contractVehicleId: !isExpense && data.type === 'contract' ? data.contractVehicleId : null
      }));
    }
    case 'shareVehicles':
      return showPrompt(link, chatId, ef.sharePrompt(nonce, await vehiclesOf(userId), data.shared || []));
    case 'driver':
      return showPrompt(link, chatId, ef.driverPrompt(nonce, await driversOf(userId)));
    case 'driverName':
      return showPrompt(link, chatId, ef.newDriverNamePrompt(nonce));
    case 'driverPhone':
      return showPrompt(link, chatId, ef.newDriverPhonePrompt(nonce, data.newDriverName));
    case 'date':
      return showPrompt(link, chatId, ef.datePrompt(nonce,
        flow.kind === 'trip' ? '📅 ഏത് ദിവസത്തെ ട്രിപ്പ് ആണ്?' : '📅 ഏത് ദിവസത്തെ ചെലവാണ്?'));
    case 'dateText':
      return showPrompt(link, chatId, ef.dateTextPrompt(nonce));
    case 'startKm':
      return showPrompt(link, chatId, ef.startKmPrompt(nonce, {
        lastKm: await lastEndKm(userId, data.vehicleId)
      }));
    case 'endKm':
      return showPrompt(link, chatId, ef.endKmPrompt(nonce, data.startKm));
    case 'fromPlace':
      return showPrompt(link, chatId, ef.fromPlacePrompt(nonce, {
        last: await lastRoute(userId, data)
      }));
    case 'toPlace':
      return showPrompt(link, chatId, ef.toPlacePrompt(nonce, data.fromPlace));
    case 'clientName':
      return showPrompt(link, chatId, ef.clientNamePrompt(nonce));
    case 'clientPhone':
      return showPrompt(link, chatId, ef.clientPhonePrompt(nonce));
    case 'fare':
      return showPrompt(link, chatId, ef.farePrompt(nonce, { noRates: !data.fareKnown }));
    case 'discount':
      return showPrompt(link, chatId, ef.discountPrompt(nonce));
    case 'discountText':
      return showPrompt(link, chatId, ef.discountTextPrompt(nonce));
    case 'salary': {
      const view = await tripView(link, data);
      const auto = math.driverShare(view.money.chargedFare);
      return showPrompt(link, chatId, ef.salaryPrompt(nonce, auto));
    }
    case 'note':
      return showPrompt(link, chatId, ef.notePrompt(nonce, Boolean(data.notes)));
    case 'category':
      return showPrompt(link, chatId, ef.categoryPrompt(nonce));
    case 'amount':
      return showPrompt(link, chatId, ef.amountPrompt(nonce, data.category));
    case 'litres':
      return showPrompt(link, chatId, ef.litresPrompt(nonce));
    case 'odometer':
      return showPrompt(link, chatId, ef.odometerPrompt(nonce));
    case 'query':
      return showPrompt(link, chatId, ef.searchPrompt(nonce));
    case 'summary':
      return showPrompt(link, chatId, await summaryOf(link));
    default:
      throw new Error(`Unknown step ${flow.step}`);
  }
}

// ----------------------------------------------------------------- summary

/** Names and money for a trip draft. */
async function tripView(link, data) {
  const [vehicle, contract, driver] = await Promise.all([
    vehicleWithRates(link.userId, data.vehicleId),
    data.type === 'contract' ? findOwned(Contract, link.userId, data.contractId) : null,
    findOwned(Driver, link.userId, data.driverId)
  ]);
  const rates = math.vehicleRates(vehicle);
  return {
    vehicle,
    contract,
    driver,
    rates,
    vehicleNumber: vehicle ? vehicleLabel(vehicle) : '?',
    contractName: contract?.contractName || null,
    driverName: driver?.name || '?',
    date: dayFrom(data.date),
    money: math.tripMoney(data, { rates, contract })
  };
}

async function summaryOf(link) {
  const { data, nonce, kind } = link.flow;
  if (kind === 'trip') {
    return ef.tripSummary(nonce, data, await tripView(link, data), today());
  }
  const vehicle = data.vehicleId ? await findOwned(Vehicle, link.userId, data.vehicleId) : null;
  return ef.expenseSummary(nonce, data, {
    vehicleNumber: vehicle ? vehicleLabel(vehicle) : null,
    shares: await sharesOf(link, data),
    date: dayFrom(data.date)
  }, today());
}

/** A shared can's equal shares, with each vehicle's number; null otherwise. */
async function sharesOf(link, data) {
  if (!Array.isArray(data.shared) || data.shared.length < 2) return null;
  const vehicles = await Vehicle.find({ _id: { $in: data.shared }, userId: link.userId })
    .select('vehicleNumber shortName')
    .setOptions({ excludeClassification: true })
    .lean();
  const byId = new Map(vehicles.map((v) => [String(v._id), v]));
  const ids = data.shared.filter((id) => byId.has(id));
  if (ids.length < 2) return null;
  return ef.splitShares(data.amount, data.quantity || null, ids.length).map((share, i) => ({
    ...share,
    vehicleId: ids[i],
    vehicleNumber: vehicleLabel(byId.get(ids[i]))
  }));
}

/** The summary message without its buttons, for when it is left behind. */
async function summaryText(link) {
  return (await summaryOf(link)).text;
}

// --------------------------------------------------------------- starting

// [startedBy]: his message that asked for it, tidied away with the steps.
async function startTrip(link, chatId, startedBy) {
  link.flow = newFlow('trip', 'type', startedBy);
  return ask(link, chatId);
}

/**
 * A trip begun from his own words (../ai/tripExtract.js): the [draft]'s
 * answers are filled in, and the entry asks only for what is still missing,
 * then shows the usual summary to check and save. [notice]: a message to
 * tidy away with the steps (the "reading your message" note).
 */
async function startTripFromDraft(link, chatId, draft, { startedBy, notice } = {}) {
  const userId = link.userId;
  const data = {};
  const [contract, vehicle, driver] = await Promise.all([
    draft.contractId ? findOwned(Contract, userId, draft.contractId) : null,
    findOwned(Vehicle, userId, draft.vehicleId),
    findOwned(Driver, userId, draft.driverId)
  ]);

  if (draft.type) data.type = draft.type;
  if (contract && contract.contractEndDate >= startOfToday()) {
    // As tapping the contract would.
    Object.assign(data, {
      type: 'contract',
      contractId: String(contract._id),
      contractVehicleId: contract.vehicleId ? String(contract.vehicleId) : null,
      fare: Math.round(contract.rate),
      fareKnown: true,
      clientName: contract.contractName,
      clientMobile: contract.contactPhone || null
    });
  }
  if (vehicle) data.vehicleId = String(vehicle._id);
  // A contract trip with no vehicle named: the contract's own (changeable
  // from the summary, for a day another vehicle stands in).
  else if (data.contractVehicleId) data.vehicleId = data.contractVehicleId;
  if (driver) data.driverId = String(driver._id);
  if (draft.date) data.date = draft.date;

  if (typeof draft.startKm === 'number') data.startKm = draft.startKm;
  if (typeof draft.endKm === 'number') data.endKm = draft.endKm;
  // Only the distance: from where the vehicle's meter last stood.
  if (draft.distanceKm && data.vehicleId && typeof data.startKm !== 'number') {
    const last = await lastEndKm(userId, data.vehicleId);
    if (typeof last === 'number') {
      data.startKm = last;
      data.endKm = last + draft.distanceKm;
    }
  }
  if (draft.fromPlace) data.fromPlace = draft.fromPlace;
  if (draft.toPlace) data.toPlace = draft.toPlace;

  if (data.type !== 'contract') {
    if (draft.clientName) {
      data.clientName = draft.clientName;
      // Named without a phone: not asked again (the summary shows the trip).
      data.clientMobile = draft.clientMobile || null;
    }
    if (typeof draft.fare === 'number') {
      data.fare = draft.fare;
      data.fareKnown = true;
      data.fareManual = true;
    }
    if (typeof draft.discountPercent === 'number') data.discountPercent = draft.discountPercent;
  }
  if (typeof draft.salary === 'number') {
    data.salary = draft.salary;
    data.salaryManual = true;
  }
  // "ശമ്പളം കൊടുത്തു": saved as paid, so the 7 PM salary message leaves it out.
  if (draft.salaryPaid === true) data.salaryPaid = true;
  if (draft.notes) data.notes = draft.notes;

  link.flow = newFlow('trip', 'type', startedBy);
  link.flow.data = data;
  link.flow.prefilled = true;
  track(link.flow, notice);
  return goTo(link, chatId, 'type');
}

async function startExpense(link, chatId, startedBy) {
  link.flow = newFlow('expense', 'category', startedBy);
  return ask(link, chatId);
}

async function startSearch(link, chatId, startedBy) {
  link.flow = newFlow('search', 'query', startedBy);
  return ask(link, chatId);
}

/**
 * A trip's steps in the order a fresh entry asks them, for an entry begun
 * with some answers already given (read from his message: ../ai). Steps not
 * listed (a new driver's name, a typed date, the discount...) are only
 * reached on purpose and are never skipped.
 */
const TRIP_STEPS = ['type', 'contract', 'vehicle', 'driver', 'date', 'startKm', 'endKm',
  'fromPlace', 'toPlace', 'clientName', 'clientPhone', 'fare'];

/** Whether a trip draft already answers [step]. */
function tripStepAnswered(step, data) {
  switch (step) {
    case 'type': return Boolean(data.type);
    case 'contract': return data.type !== 'contract' || Boolean(data.contractId);
    case 'vehicle': return Boolean(data.vehicleId);
    case 'driver': return Boolean(data.driverId);
    case 'date': return Boolean(data.date);
    case 'startKm': return typeof data.startKm === 'number';
    case 'endKm': return typeof data.endKm === 'number' &&
      (typeof data.startKm !== 'number' || data.endKm > data.startKm);
    case 'fromPlace': return Boolean(data.fromPlace);
    case 'toPlace': return Boolean(data.toPlace);
    case 'clientName': return Boolean(data.clientName);
    // null is "no phone"; only a key never set is unanswered.
    case 'clientPhone': return data.type === 'contract' || data.clientMobile !== undefined;
    case 'fare': return data.type === 'contract' || typeof data.fare === 'number';
    default: return false;
  }
}

/** The first step a trip draft still needs, or 'summary'. */
const firstOpenTripStep = (data) => TRIP_STEPS.find((s) => !tripStepAnswered(s, data)) || 'summary';

/**
 * Moves to [step] and asks for it. In an entry begun from his message, a
 * step already answered is passed over for the next one still open, until
 * the summary; from there on (changing something) every step is asked.
 */
async function goTo(link, chatId, step) {
  const flow = link.flow;
  if (flow.prefilled && flow.kind === 'trip' && (step === 'summary' || tripStepAnswered(step, flow.data))) {
    step = firstOpenTripStep(flow.data);
    // A savari fare: worked out from the km and the vehicle's rates, or asked.
    if (step === 'fare') return afterClient(link, chatId);
  }
  if (step === 'summary') delete flow.prefilled;
  flow.step = step;
  return ask(link, chatId);
}

/** After the date: trips ask for km, expenses are ready to check. */
const afterDate = (link, chatId) =>
  goTo(link, chatId, link.flow.kind === 'trip' ? 'startKm' : 'summary');

/**
 * The contract's last route up to the trip's date, offered as one tap; null
 * for savari trips, which go somewhere new each time.
 */
async function lastRoute(userId, data) {
  if (data.type !== 'contract' || !data.contractId) return null;
  const day = dayFrom(data.date);
  const before = day ? new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1) : null;
  return lastPlaces(userId, data.contractId, before);
}

/**
 * After from and to: a savari trip asks who travelled; a contract trip (its
 * client is the contract) and a route changed from the summary go back to it.
 */
const afterRoute = (link, chatId) =>
  goTo(link, chatId, link.flow.data.clientName ? 'summary' : 'clientName');

/**
 * After the client (savari): the fare from the km, or asked for. A fare he
 * already stated (in his message, read by AI) stays: only a fare nobody gave
 * is worked out.
 */
async function afterClient(link, chatId) {
  const data = link.flow.data;
  if (data.fareManual && typeof data.fare === 'number') return goTo(link, chatId, 'summary');
  const vehicle = await vehicleWithRates(link.userId, data.vehicleId);
  const rates = math.vehicleRates(vehicle);
  const distance = data.endKm - data.startKm;
  if (rates.fixedRateFor5Km > 0) {
    data.fare = math.savariFare(distance, rates.fixedRateFor5Km, rates.perKmRate, rates.baseKm);
    data.fareKnown = true;
    data.fareManual = false;
    return goTo(link, chatId, 'summary');
  }
  data.fareKnown = false;
  return goTo(link, chatId, 'fare');
}

// ------------------------------------------------------------ the answers

const STEP_LABELS = {
  driverName: '✍️ പുതിയ ഡ്രൈവർ',
  driverPhone: '📞 ഫോൺ',
  dateText: '📅 തീയതി',
  startKm: '📏 തുടങ്ങിയ കി.മീ',
  endKm: '🏁 തീർന്ന കി.മീ',
  fromPlace: '🚩 എവിടെ നിന്ന്',
  toPlace: '📍 എവിടേക്ക്',
  clientName: '👤 യാത്രക്കാരൻ',
  clientPhone: '📞 ഫോൺ',
  fare: '💵 നിരക്ക്',
  discountText: '🏷️ കിഴിവ്',
  salary: '🧑‍✈️ ഡ്രൈവർക്ക്',
  note: '📝 കുറിപ്പ്',
  amount: '💵 തുക',
  litres: '⛽ ലിറ്റർ',
  odometer: '🔢 മീറ്റർ',
  query: '🔎 തിരയുന്നത്'
};

/** He typed something while an entry is in progress. [messageId]: his message. */
async function handleText(link, chatId, rawText, messageId) {
  const flow = link.flow;
  const text = String(rawText || '').trim();
  const data = flow.data;
  track(flow, messageId);

  if (/^(വേണ്ട|cancel|\/cancel|റദ്ദാക്കുക)$/i.test(text)) {
    await closePrompt(chatId, flow, ef.CANCELLED);
    await endFlow(link);
    await tidyAway(chatId, flow, flow.promptId);
    return null;
  }

  /** A message on the way, tidied away with the steps. */
  const note = async (message) => {
    const sentNote = await safeSend(chatId, message);
    track(flow, sentNote?.message_id);
    return sentNote;
  };
  /** A wrong answer: say why and wait for another. */
  const again = async (message) => {
    await note(`⚠️ ${message}`);
    await saveFlow(link, flow);
  };
  const record = (value) => closePrompt(chatId, flow, ef.answered(STEP_LABELS[flow.step], value));
  const number = (min = 0, { above = false } = {}) => {
    const value = ef.parseNumber(text);
    if (value === null) return { error: ef.NOT_A_NUMBER };
    if (above ? value <= min : value < min) return { error: ef.NOT_A_NUMBER };
    return { value };
  };

  switch (flow.step) {
    case 'driverName': {
      const name = text.replace(/\s+/g, ' ').slice(0, 60);
      if (!name) return again('പേര് അയക്കൂ.');
      const existing = (await driversOf(link.userId)).find((d) => sameName(d.name, name));
      await record(name);
      if (existing) {
        // Already there: use them, rather than make a second "Girish".
        data.driverId = String(existing._id);
        await note(`ℹ️ <b>${escapeHtml(existing.name)}</b> ഇപ്പോൾ തന്നെ ഡ്രൈവർ ലിസ്റ്റിൽ ഉണ്ട്. അവരെ തന്നെ എടുത്തു.`);
        return goTo(link, chatId, 'date');
      }
      data.newDriverName = name;
      return goTo(link, chatId, 'driverPhone');
    }
    case 'driverPhone': {
      const phone = text.slice(0, 20);
      if ((phone.match(/\d/g) || []).length < 6) return again('ശരിയായ ഫോൺ നമ്പർ അയക്കൂ (ഉദാ: 9876543210).');
      const driver = await Driver.create({ name: data.newDriverName, phone, userId: link.userId });
      await record(phone);
      data.driverId = String(driver._id);
      delete data.newDriverName;
      await note(`✅ <b>${escapeHtml(driver.name)}</b>-നെ ഡ്രൈവർ ലിസ്റ്റിൽ ചേർത്തു.`);
      return goTo(link, chatId, 'date');
    }
    case 'dateText': {
      const parsed = ef.parseEntryDate(text, today());
      if (parsed.error) return again(parsed.error);
      data.date = dayString(parsed.date);
      await record(dayWordFull(parsed.date, today()));
      return afterDate(link, chatId);
    }
    case 'startKm': {
      const parsed = number(0);
      if (parsed.error) return again(parsed.error);
      data.startKm = parsed.value;
      await record(ef.km(parsed.value));
      return goTo(link, chatId, 'endKm');
    }
    case 'endKm': {
      const parsed = number(0);
      if (parsed.error) return again(parsed.error);
      if (parsed.value <= data.startKm) {
        return again(`തുടങ്ങിയ കി.മീ (${ef.km(data.startKm)})-നേക്കാൾ കൂടുതലാവണം. ഒന്നുകൂടി നോക്കി അയക്കാമോ?`);
      }
      data.endKm = parsed.value;
      await record(ef.km(parsed.value));
      // Km asked again at Save (an old entry) keep the places already given.
      return data.fromPlace && data.toPlace ? afterRoute(link, chatId) : goTo(link, chatId, 'fromPlace');
    }
    case 'fromPlace':
    case 'toPlace': {
      const place = cleanPlace(text);
      if (!place) return again('സ്ഥലത്തിന്റെ പേര് അയക്കൂ.');
      if (place.length > PLACE_MAX) return again(PLACE_TOO_LONG);
      data[flow.step] = place;
      await record(place);
      return flow.step === 'fromPlace' ? goTo(link, chatId, 'toPlace') : afterRoute(link, chatId);
    }
    case 'clientName': {
      const name = text.replace(/\s+/g, ' ').slice(0, 80);
      if (!name) return again('യാത്രക്കാരന്റെ പേര് അയക്കൂ.');
      data.clientName = name;
      await record(name);
      return goTo(link, chatId, 'clientPhone');
    }
    case 'clientPhone': {
      if (ef.isSkipWord(text)) {
        data.clientMobile = null;
        await record('ഇല്ല');
      } else {
        data.clientMobile = text.slice(0, 20);
        await record(data.clientMobile);
      }
      return afterClient(link, chatId);
    }
    case 'fare': {
      const parsed = number(0, { above: true });
      if (parsed.error) return again(parsed.error);
      data.fare = Math.round(parsed.value);
      data.fareManual = true;
      await record(`₹${data.fare}`);
      return goTo(link, chatId, 'summary');
    }
    case 'discountText': {
      const parsed = number(0);
      if (parsed.error || parsed.value > 100) return again('0 മുതൽ 100 വരെയുള്ള ഒരു സംഖ്യ അയക്കൂ.');
      data.discountPercent = parsed.value;
      await record(`${ef.km(parsed.value)}%`);
      return goTo(link, chatId, 'summary');
    }
    case 'salary': {
      const parsed = number(0);
      if (parsed.error) return again(parsed.error);
      data.salary = Math.round(parsed.value);
      data.salaryManual = true;
      await record(`₹${data.salary}`);
      return goTo(link, chatId, 'summary');
    }
    case 'note': {
      if (!text) return again('കുറിപ്പ് എഴുതി അയക്കൂ.');
      data.notes = text.slice(0, 500);
      await record(data.notes);
      return goTo(link, chatId, 'summary');
    }
    case 'amount': {
      const parsed = number(0, { above: true });
      if (parsed.error) return again('തുക പൂജ്യത്തിൽ കൂടുതലായിരിക്കണം. അക്കങ്ങൾ മാത്രം അയക്കൂ, ഉദാ: <b>2000</b>');
      data.amount = parsed.value;
      await record(`₹${ef.km(parsed.value)}`);
      return goTo(link, chatId, data.category === 'fuel' ? 'litres' : 'vehicle');
    }
    case 'litres': {
      if (ef.isSkipWord(text)) {
        await record('ഇല്ല');
        return goTo(link, chatId, 'vehicle');
      }
      const parsed = number(0, { above: true });
      if (parsed.error) return again(parsed.error);
      data.quantity = parsed.value;
      await record(ef.km(parsed.value));
      return goTo(link, chatId, 'vehicle');
    }
    case 'odometer': {
      if (ef.isSkipWord(text)) {
        delete data.odometer;
        await record('ഇല്ല');
        return goTo(link, chatId, 'summary');
      }
      const parsed = number(0);
      if (parsed.error) return again(parsed.error);
      data.odometer = parsed.value;
      await record(ef.km(parsed.value));
      return goTo(link, chatId, 'summary');
    }
    case 'query': {
      const query = text.slice(0, 50);
      if (!query) return again('എന്താണ് തിരയേണ്ടത്? ഒരു വാക്ക് അയക്കൂ.');
      await record(query);
      await endFlow(link);
      await tidyAway(chatId, flow, flow.promptId);
      return sendSearch(link, chatId, query);
    }
    default:
      // A step answered with buttons.
      await note(ef.PRESS_A_BUTTON);
      return saveFlow(link, flow);
  }
}

/** A button on the entry's current prompt. Returns the toast, if any. */
async function handleFlowButton(link, query, { nonce, action, arg }) {
  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;
  const flow = link.flow;

  if (!flowAlive(flow) || flow.nonce !== nonce || flow.promptId !== messageId) {
    return ef.STALE;
  }
  const data = flow.data;
  const record = (label, value) => closePrompt(chatId, flow, ef.answered(label, value));

  if (action === 'x') {
    await closePrompt(chatId, flow, ef.CANCELLED);
    await endFlow(link);
    await tidyAway(chatId, flow, flow.promptId);
    return null;
  }

  switch (`${flow.step}:${action}`) {
    case 'type:type':
    case 'contract:type': {
      data.type = arg === 'c' ? 'contract' : 'savari';
      await record('🚕 തരം', ef.TYPE_WORDS[data.type]);
      return goTo(link, chatId, data.type === 'contract' ? 'contract' : 'vehicle');
    }
    case 'category:cat': {
      if (!ef.CATEGORIES[arg]) return ef.STALE;
      data.category = arg;
      await record('🧾 ചെലവ്', ef.CATEGORIES[arg]);
      return goTo(link, chatId, 'amount');
    }
    case 'contract:con': {
      const contract = await findOwned(Contract, link.userId, arg);
      if (!contract) return 'ഈ കരാർ ഇപ്പോൾ ആപ്പിൽ കാണുന്നില്ല';
      Object.assign(data, {
        contractId: String(contract._id),
        // Offered first; on a day another vehicle stands in, he picks that.
        contractVehicleId: contract.vehicleId ? String(contract.vehicleId) : null,
        fare: Math.round(contract.rate),
        fareKnown: true,
        clientName: contract.contractName,
        clientMobile: contract.contactPhone || null
      });
      await record('📄 കരാർ', contract.contractName);
      return goTo(link, chatId, 'vehicle');
    }
    case 'vehicle:veh': {
      if (arg === 'none') {
        if (flow.kind !== 'expense' || !BUSINESS_COSTS.includes(data.category)) return ef.STALE;
        data.vehicleId = null;
        await record('🚗 വാഹനം', 'ഒരു വാഹനത്തിനുമല്ല');
        return goTo(link, chatId, 'date');
      }
      if (arg === 'share') {
        if (flow.kind !== 'expense' || data.category !== 'fuel') return ef.STALE;
        data.vehicleId = null;
        data.shared = [];
        await record('🚗 വാഹനം', 'പല വാഹനങ്ങൾക്ക് (കാനിൽ)');
        return goTo(link, chatId, 'shareVehicles');
      }
      const vehicle = await findOwned(Vehicle, link.userId, arg);
      if (!vehicle) return 'ഈ വാഹനം ഇപ്പോൾ ആപ്പിൽ കാണുന്നില്ല';
      data.vehicleId = String(vehicle._id);
      await record('🚗 വാഹനം', vehicleLabel(vehicle));
      if (flow.kind !== 'trip') return goTo(link, chatId, 'date');
      if (!data.editingVehicle) return goTo(link, chatId, 'driver');
      // Changed from the summary: a savari fare worked out from the km
      // follows the new vehicle's rates; one he typed stays.
      delete data.editingVehicle;
      return data.type === 'savari' && !data.fareManual
        ? afterClient(link, chatId)
        : goTo(link, chatId, 'summary');
    }
    case 'shareVehicles:tog': {
      const vehicles = await vehiclesOf(link.userId);
      if (!vehicles.some((v) => String(v._id) === arg)) return 'ഈ വാഹനം ഇപ്പോൾ ആപ്പിൽ കാണുന്നില്ല';
      const shared = data.shared || [];
      data.shared = shared.includes(arg) ? shared.filter((id) => id !== arg) : [...shared, arg];
      await saveFlow(link, flow);
      const { text, keyboard } = ef.sharePrompt(flow.nonce, vehicles, data.shared);
      await safeEdit(chatId, messageId, text, { reply_markup: keyboard });
      return null;
    }
    case 'shareVehicles:done': {
      const vehicles = await vehiclesOf(link.userId);
      // Only vehicles still there, in the order they are listed.
      const chosen = vehicles.filter((v) => (data.shared || []).includes(String(v._id)));
      if (chosen.length < 2) return 'കുറഞ്ഞത് 2 വാഹനങ്ങൾ തിരഞ്ഞെടുക്കൂ';
      data.shared = chosen.map((v) => String(v._id));
      await record('🛢️ വീതിക്കുന്നത്', chosen.map((v) => vehicleLabel(v)).join(', '));
      return goTo(link, chatId, 'date');
    }
    case 'driver:drv': {
      if (arg === 'new') {
        await record('🧑‍✈️ ഡ്രൈവർ', 'പുതിയ ആൾ');
        return goTo(link, chatId, 'driverName');
      }
      const driver = await findOwned(Driver, link.userId, arg);
      if (!driver) return 'ഈ ഡ്രൈവറെ ഇപ്പോൾ ആപ്പിൽ കാണുന്നില്ല';
      data.driverId = String(driver._id);
      await record('🧑‍✈️ ഡ്രൈവർ', driver.name);
      return goTo(link, chatId, 'date');
    }
    case 'date:day': {
      if (arg === 'o') {
        await record('📅 തീയതി', 'വേറെ ദിവസം');
        return goTo(link, chatId, 'dateText');
      }
      const day = new Date(startOfToday());
      if (arg === 'y') day.setDate(day.getDate() - 1);
      data.date = dayString(day);
      await record('📅 തീയതി', dayWordFull(day, today()));
      return afterDate(link, chatId);
    }
    case 'startKm:skm': {
      const value = Number(arg);
      if (!Number.isFinite(value) || value < 0) return ef.STALE;
      data.startKm = value;
      await record('📏 തുടങ്ങിയ കി.മീ', ef.km(value));
      return goTo(link, chatId, 'endKm');
    }
    // "Continue without km" on a contract trip's prompt, from before every
    // trip needed its readings (the contract bill's trip sheet lists them).
    case 'startKm:skip':
      return ef.STALE;
    case 'fromPlace:same': {
      const last = await lastRoute(link.userId, data);
      if (!last) return ef.STALE;
      data.fromPlace = last.fromPlace;
      data.toPlace = last.toPlace;
      await record('📍 സ്ഥലം', ef.routeText(last.fromPlace, last.toPlace));
      return afterRoute(link, chatId);
    }
    case 'clientPhone:skip':
      data.clientMobile = null;
      await record('📞 ഫോൺ', 'ഇല്ല');
      return afterClient(link, chatId);
    case 'litres:skip':
      delete data.quantity;
      await record('⛽ ലിറ്റർ', 'ഇല്ല');
      return goTo(link, chatId, 'vehicle');
    case 'odometer:skip':
      delete data.odometer;
      await record('🔢 മീറ്റർ', 'ഇല്ല');
      return goTo(link, chatId, 'summary');
    case 'note:skip':
      delete data.notes;
      await record('📝 കുറിപ്പ്', 'ഇല്ല');
      return goTo(link, chatId, 'summary');
    case 'discount:dis': {
      if (arg === 'o') {
        await record('🏷️ കിഴിവ്', 'വേറെ ശതമാനം');
        return goTo(link, chatId, 'discountText');
      }
      const percent = Number(arg);
      if (!Number.isFinite(percent) || percent < 0 || percent > 100) return ef.STALE;
      data.discountPercent = percent;
      await record('🏷️ കിഴിവ്', percent === 0 ? 'ഇല്ല' : `${percent}%`);
      return goTo(link, chatId, 'summary');
    }
    case 'salary:sal':
      data.salaryManual = false;
      delete data.salary;
      await record('🧑‍✈️ ഡ്രൈവർക്ക്', '25%');
      return goTo(link, chatId, 'summary');
    case 'summary:paid': {
      data.salaryPaid = !data.salaryPaid;
      await saveFlow(link, flow);
      const summary = await summaryOf(link);
      await safeEdit(chatId, messageId, summary.text, { reply_markup: summary.keyboard });
      return data.salaryPaid ? 'ശമ്പളം കൊടുത്തു എന്ന് ചേർക്കും' : 'ശമ്പളം കൊടുത്തിട്ടില്ല എന്ന് ചേർക്കും';
    }
    case 'summary:ed': {
      const next = {
        fare: 'fare',
        dis: 'discount',
        sal: 'salary',
        note: 'note',
        odo: 'odometer',
        route: 'fromPlace',
        veh: 'vehicle'
      }[arg];
      if (!next || (next === 'discount' && data.type !== 'savari')) return ef.STALE;
      if (['fare', 'discount', 'salary', 'fromPlace', 'vehicle'].includes(next) && flow.kind !== 'trip') {
        return ef.STALE;
      }
      if (next === 'odometer' && (flow.kind !== 'expense' || Array.isArray(data.shared))) return ef.STALE;
      await closePrompt(chatId, flow, await summaryText(link));
      if (next === 'fare') data.fareKnown = true;
      if (next === 'vehicle') data.editingVehicle = true;
      return goTo(link, chatId, next);
    }
    case 'summary:save':
      return flow.kind === 'trip'
        ? saveTrip(link, chatId, messageId, nonce)
        : saveExpense(link, chatId, messageId, nonce);
    default:
      return ef.STALE;
  }
}

// ------------------------------------------------------------------ saving

/**
 * Claims the entry by clearing it, so a double tap (or the same summary
 * open twice) saves once. Returns the entry, or null if already taken.
 */
async function claim(link, nonce) {
  const before = await TelegramLink.findOneAndUpdate(
    { _id: link._id, 'flow.nonce': nonce, 'flow.step': 'summary' },
    { $set: { flow: null } }
  ).lean();
  return before?.flow || null;
}

/** Puts a claimed entry back after a failed save, so Save can be pressed again. */
async function release(link, flow) {
  await TelegramLink.updateOne({ _id: link._id, flow: null }, { $set: { flow } });
}

async function saveTrip(link, chatId, messageId, nonce) {
  const flow = await claim(link, nonce);
  if (!flow) return ef.STALE;
  const data = flow.data;
  // An entry begun when contract trips could skip the km: ask for them now.
  if (typeof data.startKm !== 'number' || typeof data.endKm !== 'number') {
    link.flow = flow;
    await goTo(link, chatId, 'startKm');
    return 'കി.മീ ചേർക്കണം';
  }
  // An entry begun before trips needed from and to.
  if (!data.fromPlace || !data.toPlace) {
    link.flow = flow;
    await goTo(link, chatId, 'fromPlace');
    return 'എവിടെ നിന്ന്, എവിടേക്ക് എന്ന് ചേർക്കണം';
  }
  try {
    const view = await tripView(link, data);
    if (!view.vehicle || !view.driver || (data.type === 'contract' && !view.contract)) {
      throw new Error('vehicle, driver or contract no longer exists');
    }
    const trip = await Trip.create({
      tripType: data.type,
      ...(data.type === 'contract' ? { contractId: view.contract._id } : {}),
      vehicleId: view.vehicle._id,
      clientName: data.clientName,
      clientMobile: data.clientMobile || null,
      driverId: view.driver._id,
      driverName: view.driver.name,
      driverSalaryPaid: Boolean(data.salaryPaid),
      ...view.money.fields,
      tripDate: dayFrom(data.date),
      fromPlace: data.fromPlace,
      toPlace: data.toPlace,
      notes: data.notes || null,
      userId: link.userId,
      // The app's convention: when it was entered, as Kerala's wall clock.
      createdAt: businessNow()
    });
    link.flow = null;
    await safeEdit(chatId, messageId, ef.tripSavedText(trip), {
      reply_markup: ef.undoKeyboard('t', trip._id, { savari: trip.tripType === 'savari' })
    });
    await tidyAway(chatId, flow, messageId);
    return 'ചേർത്തു 👍';
  } catch (error) {
    console.error('Telegram trip save failed:', error.message);
    await release(link, flow);
    return ef.SAVE_FAILED;
  }
}

async function saveExpense(link, chatId, messageId, nonce) {
  const flow = await claim(link, nonce);
  if (!flow) return ef.STALE;
  const data = flow.data;
  try {
    const base = {
      category: data.category,
      expenseDate: dayFrom(data.date),
      userId: link.userId
    };

    // A can shared between vehicles: one expense per vehicle, equal shares,
    // tied together so undo and delete take the whole can.
    if (Array.isArray(data.shared)) {
      const result = await rules.saveSharedFuel({
        userId: link.userId,
        amount: data.amount,
        quantity: data.quantity,
        expenseDate: base.expenseDate,
        vehicleIds: data.shared,
        notes: data.notes
      });
      if (result.error) throw new Error(result.error);
      const saved = result.expenses;
      link.flow = null;
      await safeEdit(chatId, messageId, ef.expenseSavedText(saved[0], {
        total: data.amount, sharedBetween: saved.length
      }), { reply_markup: ef.undoKeyboard('e', saved[0]._id) });
      await tidyAway(chatId, flow, messageId);
      return 'ചേർത്തു 👍';
    }

    if (data.vehicleId && !(await findOwned(Vehicle, link.userId, data.vehicleId))) {
      throw new Error('vehicle no longer exists');
    }
    const expense = await Expense.create({
      ...base,
      amount: data.amount,
      ...(data.vehicleId ? { vehicleId: data.vehicleId } : {}),
      ...(data.quantity ? { quantity: data.quantity } : {}),
      ...(data.odometer ? { odometer: data.odometer } : {}),
      ...(data.notes ? { notes: data.notes } : {})
    });
    link.flow = null;
    await safeEdit(chatId, messageId, ef.expenseSavedText(expense), {
      reply_markup: ef.undoKeyboard('e', expense._id)
    });
    await tidyAway(chatId, flow, messageId);
    return 'ചേർത്തു 👍';
  } catch (error) {
    console.error('Telegram expense save failed:', error.message);
    await release(link, flow);
    return ef.SAVE_FAILED;
  }
}

/** Undo, within UNDO_MINUTES of saving (the id carries when it was made). */
async function undo(link, query, { what, id }) {
  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;
  const Model = what === 't' ? Trip : Expense;
  const item = await Model.findOne({ _id: id, userId: link.userId }).lean();
  if (!item) {
    await safeEdit(chatId, messageId, what === 't' ? ef.GONE_TRIP : ef.GONE_EXPENSE);
    return null;
  }
  const group = what === 'e' ? await shareGroup(link, item) : null;
  const age = Date.now() - item._id.getTimestamp().getTime();
  if (age > ef.UNDO_MINUTES * 60 * 1000) {
    await safeEdit(chatId, messageId, what === 't'
      ? ef.tripSavedText(item)
      : ef.expenseSavedText(item, group ? { total: group.total, sharedBetween: group.count } : {}));
    return ef.UNDO_TOO_LATE;
  }
  await Model.deleteMany(sameEntry(link, item));
  await safeEdit(chatId, messageId, what === 't' ? ef.UNDONE_TRIP : ef.UNDONE_EXPENSE);
  return 'പിൻവലിച്ചു';
}

/** The filter for an entry: a shared can's every share, else just the one. */
const sameEntry = (link, item) => rules.sameExpense(item, link.userId);

/** How many shares a can was split into and its total; null if not split. */
async function shareGroup(link, expense) {
  if (!expense.splitGroup) return null;
  const shares = await Expense.find({ userId: link.userId, splitGroup: expense.splitGroup })
    .select('amount').lean();
  return {
    count: shares.length,
    total: Math.round(shares.reduce((sum, e) => sum + e.amount, 0) * 100) / 100
  };
}

// ------------------------------------------------------------ recent lists

async function recentPage(link, what, page) {
  const skip = page * ef.PAGE;
  if (what === 't') {
    const trips = await Trip.find({ userId: link.userId })
      .populate(TRIP_POPULATE)
      .sort({ tripDate: -1, createdAt: -1 })
      .skip(skip)
      .limit(ef.PAGE + 1)
      .lean();
    return ef.recentTrips(trips.slice(0, ef.PAGE), page, trips.length > ef.PAGE);
  }
  const expenses = await Expense.find({ userId: link.userId })
    .populate({ path: 'vehicleId', select: 'vehicleNumber shortName', options: { excludeClassification: true } })
    .sort({ expenseDate: -1, createdAt: -1 })
    .skip(skip)
    .limit(ef.PAGE + 1)
    .lean();
  return ef.recentExpenses(expenses.slice(0, ef.PAGE), page, expenses.length > ef.PAGE);
}

async function sendRecent(link, chatId) {
  const { text, keyboard } = await recentPage(link, 't', 0);
  return safeSend(chatId, text, { reply_markup: keyboard });
}

/** Paging and switching edit the list in place. */
async function showRecent(link, query, { what, page }) {
  const { text, keyboard } = await recentPage(link, what, page);
  await safeEdit(query.message.chat.id, query.message.message_id, text, { reply_markup: keyboard });
  return null;
}

// ------------------------------------------------------------------ search

async function sendSearch(link, chatId, query) {
  const userId = link.userId;
  const rx = containsRegex(query);
  const [vehicleIds, contractIds] = await Promise.all([
    vehicleIdsMatching(Vehicle, userId, query),
    Contract.distinct('_id', { userId, contractName: rx })
  ]);
  const lower = query.toLowerCase();
  const categories = Object.entries(ef.CATEGORIES)
    .filter(([key, label]) => label.includes(query) || key.toLowerCase().includes(lower))
    .map(([key]) => key);

  const [trips, expenses] = await Promise.all([
    Trip.find({
      userId,
      $or: [
        { clientName: rx },
        { clientMobile: rx },
        { driverName: rx },
        { notes: rx },
        { vehicleId: { $in: vehicleIds } },
        { contractId: { $in: contractIds } }
      ]
    }).populate(TRIP_POPULATE).sort({ tripDate: -1, createdAt: -1 }).limit(ef.PAGE + 1).lean(),
    Expense.find({
      userId,
      $or: [
        { notes: rx },
        { vehicleId: { $in: vehicleIds } },
        ...(categories.length ? [{ category: { $in: categories } }] : [])
      ]
    }).populate({ path: 'vehicleId', select: 'vehicleNumber shortName', options: { excludeClassification: true } })
      .sort({ expenseDate: -1, createdAt: -1 }).limit(5).lean()
  ]);

  const { text, keyboard } = ef.searchResults(query, trips.slice(0, ef.PAGE), expenses, {
    moreTrips: trips.length > ef.PAGE
  });
  return safeSend(chatId, text, { reply_markup: keyboard });
}

// ------------------------------------------------------- open and delete

async function open(link, query, { what, id }) {
  const chatId = query.message.chat.id;
  if (what === 't') {
    const trip = await Trip.findOne({ _id: id, userId: link.userId }).populate(TRIP_POPULATE).lean();
    if (!trip) return ef.GONE_TRIP;
    const driver = trip.driverId ? await findOwned(Driver, link.userId, trip.driverId) : null;
    const { text, keyboard } = ef.tripDetails(trip, { driverPhone: driver?.phone || null });
    await safeSend(chatId, text, { reply_markup: keyboard });
    return null;
  }
  const expense = await Expense.findOne({ _id: id, userId: link.userId })
    .populate({ path: 'vehicleId', select: 'vehicleNumber shortName', options: { excludeClassification: true } })
    .lean();
  if (!expense) return ef.GONE_EXPENSE;
  const { text, keyboard } = ef.expenseDetails(expense);
  await safeSend(chatId, text, { reply_markup: keyboard });
  return null;
}

async function askDelete(link, query, { what, id }) {
  const Model = what === 't' ? Trip : Expense;
  const item = await Model.findOne({ _id: id, userId: link.userId }).lean();
  if (!item) return what === 't' ? ef.GONE_TRIP : ef.GONE_EXPENSE;
  const group = what === 'e' ? await shareGroup(link, item) : null;
  const { text, keyboard } = ef.deleteQuestion(what, item, { group });
  await safeSend(query.message.chat.id, text, { reply_markup: keyboard });
  return null;
}

async function confirmDelete(link, query, { what, id }) {
  const Model = what === 't' ? Trip : Expense;
  const item = await Model.findOne({ _id: id, userId: link.userId }).lean().catch(() => null);
  const result = item ? await Model.deleteMany(sameEntry(link, item)) : { deletedCount: 0 };
  const deleted = result.deletedCount > 0;
  const text = !deleted
    ? (what === 't' ? ef.GONE_TRIP : ef.GONE_EXPENSE)
    : (what === 't' ? ef.DELETED_TRIP : ef.DELETED_EXPENSE);
  await safeEdit(query.message.chat.id, query.message.message_id, text);
  return deleted ? 'നീക്കം ചെയ്തു' : null;
}

async function declineDelete(query) {
  await safeEdit(query.message.chat.id, query.message.message_id, ef.NOT_DELETED);
  return null;
}

// -------------------------------------------------------------------- bill

async function sendBillContracts(link, chatId) {
  // Running contracts first, then the most recently ended.
  const contracts = await Contract.find({ userId: link.userId })
    .sort({ contractEndDate: -1 })
    .limit(20)
    .lean();
  const { text, keyboard } = ef.billContractPrompt(contracts);
  return safeSend(chatId, text, keyboard ? { reply_markup: keyboard } : undefined);
}

async function bill(link, query, { contractId, year, month, lang }) {
  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;
  const contract = await findOwned(Contract, link.userId, contractId);
  if (!contract) return 'ഈ കരാർ ഇപ്പോൾ ആപ്പിൽ കാണുന്നില്ല';

  if (!year) {
    const { text, keyboard } = ef.billMonthPrompt(contract, today());
    await safeEdit(chatId, messageId, text, { reply_markup: keyboard });
    return null;
  }
  if (!lang) {
    const { text, keyboard } = ef.billLanguagePrompt(contract, year, month);
    await safeEdit(chatId, messageId, text, { reply_markup: keyboard });
    return null;
  }

  const start = new Date(year, month - 1, 1, 0, 0, 0, 0);
  const end = new Date(year, month, 0, 23, 59, 59, 999);
  const trips = await Trip.countDocuments({
    userId: link.userId, contractId: contract._id, tripType: 'contract', tripDate: { $gte: start, $lte: end }
  });
  if (trips === 0) {
    await safeEdit(chatId, messageId, ef.billNoTrips(contract.contractName, year, month));
    return null;
  }

  await safeEdit(chatId, messageId, ef.billMaking(contract.contractName, year, month));
  const made = await contractBillPdf({ userId: link.userId, contractId: contract._id, start, end, lang });
  if (!made) return 'ഈ കരാർ ഇപ്പോൾ ആപ്പിൽ കാണുന്നില്ല';
  const filename = pdfFilename(contract.contractName, 'bill', pdfMonth(year, month, lang), lang);
  try {
    await api.sendDocument(chatId, made.buffer, filename, `${contract.contractName} · ബിൽ`);
  } catch (error) {
    console.error('Telegram bill send failed:', error.message);
    await safeEdit(chatId, messageId, 'ക്ഷമിക്കണം, ബിൽ അയക്കാനായില്ല. ഒന്നുകൂടി ശ്രമിക്കാമോ?');
    return null;
  }
  await safeEdit(chatId, messageId, ef.billSent(contract.contractName, year, month));
  return null;
}

// ---------------------------------------------------- the month's expenses

const monthRange = (year, month) => ({
  start: new Date(year, month - 1, 1, 0, 0, 0, 0),
  end: new Date(year, month, 0, 23, 59, 59, 999)
});

async function expenseMonth(userId, year, month) {
  const now = today();
  const { start, end } = monthRange(year, month);
  const prev = new Date(year, month - 2, 1);
  const before = monthRange(prev.getFullYear(), prev.getMonth() + 1);
  // While this month is running, last month only up to the same day: the
  // whole of last month made every running month look cheap.
  const isCurrent = year === now.getFullYear() && month === now.getMonth() + 1;
  if (isCurrent) {
    const lastDay = new Date(prev.getFullYear(), prev.getMonth() + 1, 0).getDate();
    before.end = new Date(prev.getFullYear(), prev.getMonth(), Math.min(now.getDate(), lastDay), 23, 59, 59, 999);
  }
  const inMonth = { userId, expenseDate: { $gte: start, $lte: end } };

  const [byCategory, byVehicle, salary, previous] = await Promise.all([
    Expense.aggregate([
      { $match: inMonth },
      {
        $group: {
          _id: '$category',
          amount: { $sum: '$amount' },
          count: { $sum: 1 },
          litres: { $sum: { $ifNull: ['$quantity', 0] } },
          // Only bills with litres give a price per litre.
          litreAmount: { $sum: { $cond: [{ $gt: ['$quantity', 0] }, '$amount', 0] } }
        }
      },
      { $sort: { amount: -1 } }
    ]),
    Expense.aggregate([
      { $match: inMonth },
      { $group: { _id: '$vehicleId', amount: { $sum: '$amount' } } },
      { $sort: { amount: -1 } }
    ]),
    Trip.aggregate([
      { $match: { userId, tripDate: { $gte: start, $lte: end } } },
      { $group: { _id: null, amount: { $sum: '$driverSalary' } } }
    ]),
    Expense.aggregate([
      { $match: { userId, expenseDate: { $gte: before.start, $lte: before.end } } },
      { $group: { _id: null, amount: { $sum: '$amount' } } }
    ])
  ]);

  const vehicleIds = byVehicle.map((v) => v._id).filter(Boolean);
  const vehicles = await Vehicle.find({ _id: { $in: vehicleIds }, userId })
    .select('vehicleNumber shortName')
    .setOptions({ excludeClassification: true })
    .lean();
  const numbers = new Map(vehicles.map((v) => [String(v._id), vehicleLabel(v)]));

  return {
    year,
    month,
    isCurrent,
    total: byCategory.reduce((sum, c) => sum + c.amount, 0),
    count: byCategory.reduce((sum, c) => sum + c.count, 0),
    categories: byCategory.map((c) => ({
      category: c._id, amount: c.amount, count: c.count, litres: c.litres, litreAmount: c.litreAmount
    })),
    vehicles: byVehicle.map((v) => ({
      // A deleted vehicle's costs still count; shown without a number.
      vehicleNumber: v._id ? numbers.get(String(v._id)) || 'നീക്കം ചെയ്ത വാഹനം' : null,
      amount: v.amount
    })),
    driverSalary: salary[0]?.amount || 0,
    previousTotal: previous[0]?.amount || 0,
    previousIsToDate: isCurrent
  };
}

function expenseMonthMessage(summary) {
  return ef.expenseMonthText(summary, {
    canGoBack: new Date(summary.year, summary.month - 2, 1) >= new Date(2020, 0, 1)
  });
}

/** From the menu: this month so far. */
async function sendExpenseMonth(link, chatId) {
  const now = today();
  const { text, keyboard } = expenseMonthMessage(
    await expenseMonth(link.userId, now.getFullYear(), now.getMonth() + 1)
  );
  return safeSend(chatId, text, { reply_markup: keyboard });
}

/** ◀️ ▶️: another month, in the same message. Never past this month. */
async function showExpenseMonth(link, query, { year, month }) {
  const now = today();
  if (year * 12 + month > now.getFullYear() * 12 + now.getMonth() + 1) return null;
  const { text, keyboard } = expenseMonthMessage(await expenseMonth(link.userId, year, month));
  await safeEdit(query.message.chat.id, query.message.message_id, text, { reply_markup: keyboard });
  return null;
}

// ------------------------------------------------------------------ driver

async function sendDriverPicker(link, chatId) {
  const { text, keyboard } = ef.driverPickPrompt(await driversOf(link.userId));
  return safeSend(chatId, text, keyboard ? { reply_markup: keyboard } : undefined);
}

/** The same totals as the app's driver history screen (GET /drivers/:id/summary). */
async function driverTotals(driver) {
  const now = today();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const totalsFor = (extra) => Trip.aggregate([
    { $match: { userId: driver.userId, driverId: driver._id, ...extra } },
    {
      $group: {
        _id: null,
        tripCount: { $sum: 1 },
        salary: { $sum: '$driverSalary' },
        distance: { $sum: { $ifNull: ['$distance', 0] } },
        lastTripDate: { $max: '$tripDate' }
      }
    }
  ]).then(([row]) => ({
    tripCount: row?.tripCount || 0,
    salary: row?.salary || 0,
    distance: row?.distance || 0,
    lastTripDate: row?.lastTripDate || null
  }));
  const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const [allTime, thisMonth, lastMonth, unpaid] = await Promise.all([
    totalsFor({}),
    totalsFor({ tripDate: { $gte: monthStart } }),
    totalsFor({ tripDate: { $gte: lastMonthStart, $lt: monthStart } }),
    totalsFor({ driverSalaryPaid: false })
  ]);
  return { allTime, thisMonth, lastMonth, unpaid };
}

async function driver(link, query, { driverId, action }) {
  const chatId = query.message.chat.id;
  const found = await Driver.findOne({ _id: driverId, userId: link.userId }).lean().catch(() => null);
  if (!found) return 'ഈ ഡ്രൈവറെ ഇപ്പോൾ ആപ്പിൽ കാണുന്നില്ല';

  if (action === 't') {
    const trips = await Trip.find({ userId: link.userId, driverId: found._id })
      .populate(TRIP_POPULATE)
      .sort({ tripDate: -1, createdAt: -1 })
      .limit(ef.PAGE)
      .lean();
    const { text, keyboard } = ef.driverTrips(found, trips);
    await safeSend(chatId, text, keyboard ? { reply_markup: keyboard } : undefined);
    return null;
  }

  const { text, keyboard } = ef.driverSummaryText(found, await driverTotals(found), today());
  // From the driver list: the list becomes the summary.
  await safeEdit(chatId, query.message.message_id, text, { reply_markup: keyboard });
  return null;
}

// ------------------------------------------------- savari bill, statement

/** One savari trip's bill as a PDF, in the language tapped. */
async function savariBill(link, query, { tripId, lang }) {
  const made = await savariBillPdf({ userId: link.userId, tripId, lang });
  if (!made) return ef.GONE_TRIP;
  const filename = pdfFilename(made.trip.clientName, 'bill', fileDate(made.trip.tripDate), lang);
  try {
    await api.sendDocument(query.message.chat.id, made.buffer, filename,
      `${made.trip.clientName} · ബിൽ`);
  } catch (error) {
    console.error('Telegram savari bill send failed:', error.message);
    return 'ബിൽ അയക്കാനായില്ല. ഒന്നുകൂടി ശ്രമിക്കാമോ?';
  }
  return 'ബിൽ താഴെ 👇';
}

/** A driver's month as a PDF statement, to forward to the driver. */
async function driverPdf(link, query, { driverId, year, month }) {
  const made = await driverStatementPdf({ userId: link.userId, driverId, year, month, lang: 'ml' });
  if (!made) return 'ഈ ഡ്രൈവറെ ഇപ്പോൾ ആപ്പിൽ കാണുന്നില്ല';
  if (made.totals.tripCount === 0) return 'ആ മാസം ട്രിപ്പുകൾ ഇല്ല';
  const caption = `${made.driver.name} · ${monthYear(year, month)} ശമ്പള കണക്ക്`;
  try {
    await api.sendDocument(query.message.chat.id, made.buffer,
      pdfFilename(made.driver.name, 'salary', pdfMonth(year, month, 'ml'), 'ml'), caption);
  } catch (error) {
    console.error('Telegram statement send failed:', error.message);
    return 'PDF അയക്കാനായില്ല. ഒന്നുകൂടി ശ്രമിക്കാമോ?';
  }
  return 'PDF താഴെ 👇';
}

// ---------------------------------------------------------------- dispatch

/**
 * A button that belongs here. [parsed] from entryFormat.parseCallback.
 * Returns the toast to show, if any. Driver "pay" and the menu are the
 * bot's (they reuse its salary and report messages).
 */
async function handleButton(link, query, parsed) {
  switch (parsed.kind) {
    case 'flow': return handleFlowButton(link, query, parsed);
    case 'undo': return undo(link, query, parsed);
    case 'recent': return showRecent(link, query, parsed);
    case 'open': return open(link, query, parsed);
    case 'deleteAsk': return askDelete(link, query, parsed);
    case 'delete': return confirmDelete(link, query, parsed);
    case 'deleteNo': return declineDelete(query);
    case 'bill': return bill(link, query, parsed);
    case 'driver': return driver(link, query, parsed);
    case 'savariBill': return savariBill(link, query, parsed);
    case 'driverPdf': return driverPdf(link, query, parsed);
    case 'expenses': return showExpenseMonth(link, query, parsed);
    default: return null;
  }
}

/** The greeting with the bottom buttons, then the menu. */
async function sendMenu(chatId, name, quickKeyboard) {
  await safeSend(chatId, ef.greetingText(name), { reply_markup: quickKeyboard });
  return safeSend(chatId, ef.MENU_TEXT, { reply_markup: ef.menuKeyboard() });
}

module.exports = {
  FLOW_MINUTES,
  flowAlive,
  startTrip,
  startTripFromDraft,
  startExpense,
  startSearch,
  handleText,
  handleButton,
  sendRecent,
  sendBillContracts,
  sendDriverPicker,
  sendExpenseMonth,
  sendMenu,
  // For tests.
  expenseMonth
};
