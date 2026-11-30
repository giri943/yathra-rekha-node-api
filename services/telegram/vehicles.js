// Vehicles in Telegram: each vehicle's month (profit, fuel per km), service
// by km (recording one, the reminder), and the week's figures for the
// Sunday summary. Wording in ./vehicleFormat.js; figures from
// ../vehicleReport.js.

const crypto = require('crypto');
const vf = require('./vehicleFormat');
const ef = require('./entryFormat');
const { safeSend, sendToChats, safeEdit } = require('./send');
const TelegramLink = require('../../models/TelegramLink');
const Vehicle = require('../../models/Vehicle');
const VehicleService = require('../../models/VehicleService');
const Trip = require('../../models/Trip');
const Expense = require('../../models/Expense');
const report = require('../vehicleReport');
const { businessNow } = require('../../utils/clock');

/** A typed meter reading waits this long, like an entry. */
const FLOW_MINUTES = 60;

const ownVehicle = (userId, id) => Vehicle.findOne({ _id: id, userId })
  .select('vehicleNumber model')
  .setOptions({ excludeClassification: true })
  .lean()
  .catch(() => null);

/** Every vehicle with a service record, where it stands. */
async function serviceStatuses(userId) {
  const records = await VehicleService.find({ userId }).lean();
  const out = new Map();
  await Promise.all(records.map(async (record) => {
    const reading = await report.latestReading(userId, record.vehicleId);
    const status = vf.serviceStatus(record, reading);
    if (status) out.set(String(record.vehicleId), status);
  }));
  return out;
}

/** Vehicles near or past their service: [{ vehicle, status, record }]. */
async function servicesDue(userId) {
  const records = await VehicleService.find({ userId }).lean();
  if (records.length === 0) return [];
  const vehicles = await Vehicle.find({ _id: { $in: records.map((r) => r.vehicleId) }, userId })
    .select('vehicleNumber')
    .setOptions({ excludeClassification: true })
    .lean();
  const byId = new Map(vehicles.map((v) => [String(v._id), v]));
  const out = [];
  for (const record of records) {
    const vehicle = byId.get(String(record.vehicleId));
    if (!vehicle) continue; // Deleted since.
    const status = vf.serviceStatus(record, await report.latestReading(userId, record.vehicleId));
    if (status?.stage) out.push({ vehicle, status, record });
  }
  return out.sort((a, b) => a.status.left - b.status.left);
}

// -------------------------------------------------------------- the month

async function vehiclesMessage(userId, year, month) {
  const [figures, services] = await Promise.all([
    report.vehicleMonth(userId, year, month, { now: businessNow() }),
    serviceStatuses(userId)
  ]);
  return vf.vehiclesText(figures, services);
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
  const vehicle = await ownVehicle(link.userId, vehicleId);
  if (!vehicle) return 'ഈ വാഹനം ഇപ്പോൾ ആപ്പിൽ കാണുന്നില്ല';
  const figures = await report.vehicleMonth(link.userId, year, month, { now: businessNow() });
  const v = figures.vehicles.find((x) => x.vehicleId === vehicleId);
  const record = await VehicleService.findOne({ userId: link.userId, vehicleId }).lean();
  const service = record
    ? vf.serviceStatus(record, await report.latestReading(link.userId, vehicleId))
    : null;
  const { text, keyboard } = vf.vehicleText(figures, v, { service, record });
  await safeEdit(query.message.chat.id, query.message.message_id, text, { reply_markup: keyboard });
  return null;
}

// --------------------------------------------------------------- service

async function serviceCardFor(userId, vehicle) {
  const [record, reading] = await Promise.all([
    VehicleService.findOne({ userId, vehicleId: vehicle._id }).lean(),
    report.latestReading(userId, vehicle._id)
  ]);
  const now = businessNow();
  return vf.serviceCard(vehicle, record, reading, { year: now.getFullYear(), month: now.getMonth() + 1 });
}

/** Records a service at [km]; a first one gets the usual interval. */
function recordService(userId, vehicleId, km, lastDate) {
  return VehicleService.updateOne(
    { userId, vehicleId },
    {
      $set: { lastKm: km, lastDate, alerted: { forKm: null, stage: null } },
      $setOnInsert: { everyKm: vf.DEFAULT_EVERY }
    },
    { upsert: true }
  );
}

async function service(link, query, { vehicleId, action, everyKm }) {
  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;
  const vehicle = await ownVehicle(link.userId, vehicleId);
  if (!vehicle) return 'ഈ വാഹനം ഇപ്പോൾ ആപ്പിൽ കാണുന്നില്ല';

  const redraw = async () => {
    const { text, keyboard } = await serviceCardFor(link.userId, vehicle);
    await safeEdit(chatId, messageId, text, { reply_markup: keyboard });
  };

  switch (action) {
    case 'show': {
      // A new message: the vehicle card or the reminder it came from stays.
      const { text, keyboard } = await serviceCardFor(link.userId, vehicle);
      await safeSend(chatId, text, { reply_markup: keyboard });
      return null;
    }
    case 'now': {
      const reading = await report.latestReading(link.userId, vehicle._id);
      if (!reading) return 'മീറ്റർ റീഡിംഗ് ഇല്ല. "മീറ്റർ റീഡിംഗ് അയക്കുക" അമർത്തൂ.';
      const now = businessNow();
      await recordService(link.userId, vehicle._id, reading.km, new Date(now.getFullYear(), now.getMonth(), now.getDate()));
      await redraw();
      return 'സർവീസ് ചേർത്തു 👍';
    }
    case 'every': {
      const done = await VehicleService.updateOne(
        { userId: link.userId, vehicleId: vehicle._id },
        { $set: { everyKm, alerted: { forKm: null, stage: null } } }
      );
      if (done.matchedCount === 0) return 'ആദ്യം അവസാന സർവീസ് ചേർക്കൂ';
      await redraw();
      return `ഓരോ ${everyKm.toLocaleString('en-IN')} കി.മീ-ലും 👍`;
    }
    case 'type': {
      const nonce = crypto.randomBytes(4).toString('hex');
      const flow = {
        kind: 'service',
        step: 'serviceKm',
        data: { vehicleId: String(vehicle._id) },
        nonce,
        promptId: null,
        expiresAt: new Date(Date.now() + FLOW_MINUTES * 60 * 1000)
      };
      const sent = await safeSend(chatId, vf.servicePrompt(vehicle), {
        reply_markup: { inline_keyboard: [[{ text: '❌ റദ്ദാക്കുക', callback_data: `f:${nonce}:x` }]] }
      });
      flow.promptId = sent ? sent.message_id : null;
      await TelegramLink.updateOne({ _id: link._id }, { $set: { flow, pending: null } });
      return null;
    }
    default:
      return null;
  }
}

/** The meter reading he typed for a service. */
async function handleText(link, chatId, rawText) {
  const flow = link.flow;
  const text = String(rawText || '').trim();
  const close = (message) => (flow.promptId ? safeEdit(chatId, flow.promptId, message) : null);
  const end = () => TelegramLink.updateOne({ _id: link._id }, { $set: { flow: null } });

  if (/^(വേണ്ട|cancel|\/cancel|റദ്ദാക്കുക)$/i.test(text)) {
    await close(ef.CANCELLED);
    await end();
    return null;
  }
  const vehicle = await ownVehicle(link.userId, flow.data.vehicleId);
  if (!vehicle) {
    await end();
    return safeSend(chatId, 'ഈ വാഹനം ഇപ്പോൾ ആപ്പിൽ കാണുന്നില്ല.');
  }
  const km = ef.parseNumber(text);
  if (km === null || km <= 0) return safeSend(chatId, `⚠️ ${ef.NOT_A_NUMBER}`);
  const reading = await report.latestReading(link.userId, vehicle._id);
  // A service can't be far past where the meter is now.
  if (reading && km > reading.km + vf.SOON_KM) {
    return safeSend(chatId, `⚠️ ഇപ്പോഴത്തെ മീറ്റർ ${reading.km.toLocaleString('en-IN')} ആണ്. സർവീസ് ചെയ്ത റീഡിംഗ് അതിലും കൂടില്ലല്ലോ. ഒന്നുകൂടി നോക്കി അയക്കാമോ?`);
  }
  const rounded = Math.round(km);
  // The day is known only when it is today's reading.
  const now = businessNow();
  const isToday = reading && rounded >= reading.km;
  await recordService(link.userId, vehicle._id, rounded,
    isToday ? new Date(now.getFullYear(), now.getMonth(), now.getDate()) : null);
  await close(ef.answered('🔢 സർവീസ് ചെയ്ത മീറ്റർ', rounded.toLocaleString('en-IN')));
  await end();
  const { text: card, keyboard } = await serviceCardFor(link.userId, vehicle);
  return safeSend(chatId, card, { reply_markup: keyboard });
}

/**
 * The morning reminder: vehicles that came near their service (500 km) or
 * passed it, each said once per stage. Returns how many.
 */
async function sendServiceAlerts(userId, chats) {
  const fresh = (await servicesDue(userId)).filter(({ record, status }) => {
    const said = record.alerted || {};
    if (said.forKm !== record.lastKm) return true;
    return said.stage !== status.stage && said.stage !== 'due';
  });
  if (fresh.length === 0) return 0;
  const { text, keyboard } = vf.serviceAlertMessage(fresh);
  const sent = await sendToChats(chats, text, { reply_markup: keyboard });
  if (sent.length === 0) throw new Error('service reminder not delivered');
  await Promise.all(fresh.map(({ record, status }) => VehicleService.updateOne(
    { _id: record._id, lastKm: record.lastKm },
    { $set: { alerted: { forKm: record.lastKm, stage: status.stage } } }
  )));
  return fresh.length;
}

// ---------------------------------------------------------------- the week

/** Money in a period: trips by type, costs, profit, the best vehicle. */
async function periodFigures(userId, start, end) {
  const [byType, byVehicle, costs] = await Promise.all([
    Trip.aggregate([
      { $match: { userId, tripDate: { $gte: start, $lte: end } } },
      { $group: { _id: '$tripType', count: { $sum: 1 }, revenue: { $sum: '$tripRate' }, salary: { $sum: '$driverSalary' } } }
    ]),
    Trip.aggregate([
      { $match: { userId, tripDate: { $gte: start, $lte: end } } },
      { $group: { _id: '$vehicleId', revenue: { $sum: '$tripRate' }, salary: { $sum: '$driverSalary' } } }
    ]),
    Expense.aggregate([
      { $match: { userId, expenseDate: { $gte: start, $lte: end } } },
      { $group: { _id: '$vehicleId', amount: { $sum: '$amount' } } }
    ])
  ]);
  const type = (t) => byType.find((r) => r._id === t) || { count: 0, revenue: 0, salary: 0 };
  const contract = type('contract');
  const savari = type('savari');
  const revenue = contract.revenue + savari.revenue;
  const driverSalary = contract.salary + savari.salary;
  const expense = costs.reduce((s, r) => s + r.amount, 0);

  // The best vehicle, when there is more than one to compare.
  let best = null;
  if (byVehicle.length >= 2) {
    const cost = new Map(costs.filter((r) => r._id).map((r) => [String(r._id), r.amount]));
    const ranked = byVehicle
      .map((r) => ({ id: r._id, profit: r.revenue - r.salary - (cost.get(String(r._id)) || 0) }))
      .sort((a, b) => b.profit - a.profit);
    const vehicle = await Vehicle.findOne({ _id: ranked[0].id, userId })
      .select('vehicleNumber').setOptions({ excludeClassification: true }).lean();
    if (vehicle && ranked[0].profit > 0) best = { vehicleNumber: vehicle.vehicleNumber, profit: ranked[0].profit };
  }

  return {
    start,
    end,
    tripCount: contract.count + savari.count,
    contractCount: contract.count,
    savariCount: savari.count,
    revenue,
    driverSalary,
    expense,
    profit: revenue - driverSalary - expense,
    best
  };
}

/** Monday to Sunday around [now] (Kerala wall clock), and the week before. */
async function weekFigures(userId, now) {
  const back = (now.getDay() + 6) % 7; // days since Monday
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, 0, 0, 0, 0);
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6, 23, 59, 59, 999);
  const previousStart = new Date(start.getFullYear(), start.getMonth(), start.getDate() - 7);
  const previousEnd = new Date(start.getTime() - 1);
  const [week, previous] = await Promise.all([
    periodFigures(userId, start, end),
    periodFigures(userId, previousStart, previousEnd)
  ]);
  return { ...week, previousProfit: previous.profit };
}

/** A button that belongs here; returns the toast, if any. */
function handleButton(link, query, parsed) {
  switch (parsed.kind) {
    case 'vehicles': return showVehicles(link, query, parsed);
    case 'vehicle': return showVehicle(link, query, parsed);
    case 'service': return service(link, query, parsed);
    default: return null;
  }
}

module.exports = {
  parseCallback: vf.parseCallback,
  handleButton,
  handleText,
  sendVehicles,
  sendVehicleMonth,
  sendServiceAlerts,
  servicesDue,
  weekFigures
};
