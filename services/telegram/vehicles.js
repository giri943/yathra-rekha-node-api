// Vehicles in Telegram: each vehicle's month (profit, fuel per km). Wording
// in ./vehicleFormat.js; figures from ../vehicleReport.js.

const vf = require('./vehicleFormat');
const { safeSend, sendToChats, safeEdit } = require('./send');
const Vehicle = require('../../models/Vehicle');
const report = require('../vehicleReport');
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
  const { text, keyboard } = vf.vehicleText(figures, v);
  await safeEdit(query.message.chat.id, query.message.message_id, text, { reply_markup: keyboard });
  return null;
}

/** A button that belongs here; returns the toast, if any. */
function handleButton(link, query, parsed) {
  switch (parsed.kind) {
    case 'vehicles': return showVehicles(link, query, parsed);
    case 'vehicle': return showVehicle(link, query, parsed);
    default: return null;
  }
}

module.exports = {
  parseCallback: vf.parseCallback,
  handleButton,
  sendVehicles,
  sendVehicleMonth
};
