// Vehicles in Telegram: each vehicle's month (profit, fuel per km), and
// fetching a vehicle's dates from its RC (VAHAN). Wording in
// ./vehicleFormat.js; figures from ../vehicleReport.js; the RC lookup is
// ../rcLookup.js, shared with the app.

const vf = require('./vehicleFormat');
const { safeSend, sendToChats, safeEdit } = require('./send');
const Vehicle = require('../../models/Vehicle');
const report = require('../vehicleReport');
const rc = require('../rcLookup');
const apiSathi = require('../apiSathi');
const RcLookup = require('../../models/RcLookup');
const { businessNow } = require('../../utils/clock');

async function vehiclesMessage(userId, year, month) {
  return vf.vehiclesText(await report.vehicleMonth(userId, year, month, { now: businessNow() }));
}

/** From the menu: this month so far. */
async function sendVehicles(link, chatId) {
  const now = businessNow();
  const { text, keyboard } = await vehiclesMessage(link.userId, now.getFullYear(), now.getMonth() + 1);
  return safeSend(chatId, text, { reply_markup: keyboard });
}

/** On the 1st, after the month's report: last month, vehicle by vehicle. */
async function sendVehicleMonth(userId, chats, year, month) {
  const { text, keyboard } = await vehiclesMessage(userId, year, month);
  return sendToChats(chats, text, { reply_markup: keyboard });
}

const isFuture = (year, month) => {
  const now = businessNow();
  return year * 12 + month > now.getFullYear() * 12 + now.getMonth() + 1;
};

async function showVehicles(link, query, { year, month }) {
  if (isFuture(year, month)) return null;
  const { text, keyboard } = await vehiclesMessage(link.userId, year, month);
  await safeEdit(query.message.chat.id, query.message.message_id, text, { reply_markup: keyboard });
  return null;
}

async function showVehicle(link, query, { vehicleId, year, month }) {
  if (isFuture(year, month)) return null;
  const owned = await Vehicle.exists({ _id: vehicleId, userId: link.userId }).catch(() => null);
  if (!owned) return 'ഈ വാഹനം ഇപ്പോൾ ആപ്പിൽ കാണുന്നില്ല';
  const figures = await report.vehicleMonth(link.userId, year, month, { now: businessNow() });
  const v = figures.vehicles.find((x) => x.vehicleId === vehicleId);
  const { text, keyboard } = vf.vehicleText(figures, v, { rcLookup: apiSathi.isConfigured() });
  await safeEdit(query.message.chat.id, query.message.message_id, text, { reply_markup: keyboard });
  return null;
}

// ---------------------------------------------------------------- RC

/** A tap twice on the same "yes" within this long looks it up once. */
const RC_REPEAT_SECONDS = 60;

const ownVehicle = (userId, id) => Vehicle.findOne({ _id: id, userId })
  .select('vehicleNumber')
  .setOptions({ excludeClassification: true })
  .lean()
  .catch(() => null);

/** "RC-ൽ നിന്ന് എടുക്കുക": asks first, as each lookup costs money. */
async function rcAsk(link, query, { vehicleId }) {
  if (!apiSathi.isConfigured()) return rc.MESSAGES.NOT_CONFIGURED;
  const vehicle = await ownVehicle(link.userId, vehicleId);
  if (!vehicle) return rc.MESSAGES.NO_VEHICLE;
  const { text, keyboard } = vf.rcConfirm(vehicle);
  await safeSend(query.message.chat.id, text, { reply_markup: keyboard });
  return null;
}

/**
 * Yes: looks it up, saves newer dates, and the question becomes the answer.
 * [force]: "check anyway", past a saved record that is still current.
 */
async function rcYes(link, query, { vehicleId }, { force = false } = {}) {
  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;
  const vehicle = await ownVehicle(link.userId, vehicleId);
  if (!vehicle) return rc.MESSAGES.NO_VEHICLE;
  const recent = await RcLookup.exists({
    userId: link.userId, vehicleId: vehicle._id, source: 'telegram',
    createdAt: { $gte: new Date(Date.now() - RC_REPEAT_SECONDS * 1000) }
  });
  if (recent) return 'ഇപ്പോൾ നോക്കിയതേയുള്ളൂ 👍';

  await safeEdit(chatId, messageId, `🔎 <b>${vehicle.vehicleNumber}</b>: VAHAN-ൽ നോക്കുന്നു… ⏳`);
  try {
    const result = await rc.refreshVehicle({ userId: link.userId, vehicleId: vehicle._id, source: 'telegram', force });
    await safeEdit(chatId, messageId, vf.rcResultText(vehicle.vehicleNumber, result),
      result.cached ? { reply_markup: vf.rcForceKeyboard(vehicle._id) } : undefined);
    return result.applied ? 'പുതുക്കി 👍' : null;
  } catch (error) {
    if (!(error instanceof rc.RcLookupError)) throw error;
    await safeEdit(chatId, messageId, `🔎 <b>${vehicle.vehicleNumber}</b>\n⚠️ ${error.message}`);
    return null;
  }
}

async function rcNo(query) {
  await safeEdit(query.message.chat.id, query.message.message_id, 'ശരി, RC നോക്കിയില്ല 👍');
  return null;
}

/** A button that belongs here; returns the toast, if any. */
function handleButton(link, query, parsed) {
  switch (parsed.kind) {
    case 'vehicles': return showVehicles(link, query, parsed);
    case 'vehicle': return showVehicle(link, query, parsed);
    case 'rcAsk': return rcAsk(link, query, parsed);
    case 'rcYes': return rcYes(link, query, parsed);
    case 'rcForce': return rcYes(link, query, parsed, { force: true });
    case 'rcNo': return rcNo(query);
    default: return null;
  }
}

module.exports = {
  parseCallback: vf.parseCallback,
  handleButton,
  sendVehicles,
  sendVehicleMonth
};
