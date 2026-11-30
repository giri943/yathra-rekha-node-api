// What the bot says about vehicles: each vehicle's month (profit, fuel per
// km), service by km, the service reminder and the Sunday summary. Pure
// functions, like format.js.
//
// Buttons (callback_data, ≤ 64 bytes):
//   v:<yyyymm>                   all vehicles, that month
//   vv:<vehicle>:<yyyymm>        one vehicle, that month
//   sv:<vehicle>[:n|k|e:<km>]    service: show, done today, type the meter,
//                                how often

const {
  escapeHtml, money, date, MONTHS, monthYear, quote, items, hint
} = require('./format');

const ID = /^[a-f0-9]{24}$/;

/** Within this many km of the next service, it is "soon". */
const SOON_KM = 500;
/** How often, offered as buttons; the first service gets the default. */
const SERVICE_EVERY = [5000, 7500, 10000, 15000];
const DEFAULT_EVERY = 10000;

const button = (text, data) => ({ text, callback_data: data });
const rows = (buttons, perRow) => {
  const out = [];
  for (let i = 0; i < buttons.length; i += perRow) out.push(buttons.slice(i, i + perRow));
  return out;
};
const ym = (year, month) => `${year}${String(month).padStart(2, '0')}`;
const km = (value) => Math.round(Number(value) || 0).toLocaleString('en-IN');
const rupees1 = (value) => `₹${(Math.round(value * 10) / 10).toLocaleString('en-IN', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}`;
const vehicleName = (v) => (v.vehicleNumber ? escapeHtml(v.vehicleNumber) : 'നീക്കം ചെയ്ത വാഹനം');

function profitLine(amount, { bold = true } = {}) {
  const b = (s) => (bold ? `<b>${s}</b>` : s);
  return amount < 0 ? `🔻 ${b(`നഷ്ടം ${money(-amount)}`)}` : `👍 ${b(`ലാഭം ${money(amount)}`)}`;
}

// ----------------------------------------------------------------- service

/**
 * Where a vehicle stands for its service. [record]: a VehicleService (or
 * null); [reading]: { km, at } (or null). { nextAt, left, stage } where stage
 * is "due", "soon" or null; null without a record or a reading.
 */
function serviceStatus(record, reading) {
  if (!record || !reading) return null;
  const nextAt = record.lastKm + record.everyKm;
  const left = nextAt - reading.km;
  const stage = left <= 0 ? 'due' : left <= SOON_KM ? 'soon' : null;
  return { nextAt, left, stage };
}

function serviceWords(status) {
  if (status.left > 0) return `ഇനി <b>${km(status.left)} കി.മീ</b>`;
  if (status.left === 0) return '<b>ഇപ്പോൾ ചെയ്യണം</b> ⚠️';
  return `<b>${km(-status.left)} കി.മീ കഴിഞ്ഞു</b> ⚠️`;
}

/** The service card: where it stands, and buttons to record one. */
function serviceCard(vehicle, record, reading, { year, month }) {
  const status = serviceStatus(record, reading);
  const lines = [`🔧 <b>${vehicleName(vehicle)} · സർവീസ്</b>`];
  const card = [
    reading
      ? `🔢 ഇപ്പോഴത്തെ മീറ്റർ: <b>${km(reading.km)}</b> കി.മീ\n${hint(`${date(new Date(reading.at))}-ലെ ട്രിപ്പിൽ / ബില്ലിൽ നിന്ന്`)}`
      : '🔢 മീറ്റർ റീഡിംഗ് ഒന്നും ഇതുവരെ ചേർത്തിട്ടില്ല.'
  ];
  if (record) {
    card.push(
      '',
      `🛠️ അവസാന സർവീസ്: ${km(record.lastKm)} കി.മീ-ൽ${record.lastDate ? ` (${date(new Date(record.lastDate))})` : ''}`,
      `🔁 ഓരോ ${km(record.everyKm)} കി.മീ കൂടുമ്പോൾ`,
      `🎯 അടുത്തത്: ${km(record.lastKm + record.everyKm)} കി.മീ-ൽ`
    );
    if (status) card.push(`${status.stage ? '⚠️' : '✅'} ${serviceWords(status)}`);
  }
  lines.push(quote(card));
  lines.push(record
    ? hint('സർവീസ് ചെയ്തു കഴിഞ്ഞാൽ താഴെ അമർത്തൂ. ഇടവേള മാറ്റാനും താഴെ.')
    : hint('അവസാനം സർവീസ് ചെയ്തത് ചേർത്താൽ, അടുത്തത് അടുക്കുമ്പോൾ ഞാൻ ഓർമ്മിപ്പിക്കാം.'));

  const id = vehicle._id;
  const keyboard = [];
  if (reading) keyboard.push([button(`✅ ഇന്ന് സർവീസ് ചെയ്തു (${km(reading.km)} കി.മീ)`, `sv:${id}:n`)]);
  keyboard.push([button(reading ? '✍️ വേറെ മീറ്റർ റീഡിംഗ് അയക്കുക' : '✍️ സർവീസ് ചെയ്ത മീറ്റർ റീഡിംഗ് അയക്കുക', `sv:${id}:k`)]);
  if (record) {
    keyboard.push(SERVICE_EVERY.map((every) =>
      button(`${every === record.everyKm ? '✓ ' : ''}${km(every)}`, `sv:${id}:e:${every}`)));
  }
  keyboard.push([button('⬅️ വാഹനത്തിലേക്ക്', `vv:${id}:${ym(year, month)}`)]);
  return { text: lines.join('\n'), keyboard: { inline_keyboard: keyboard } };
}

const servicePrompt = (vehicle) =>
  `🔢 <b>${vehicleName(vehicle)}</b> സർവീസ് ചെയ്തപ്പോൾ മീറ്റർ എത്രയായിരുന്നു?\n${hint('ഉദാ: 45230')}`;

/** The morning reminder: vehicles near or past their service. */
function serviceAlertMessage(list) {
  const text = [
    '🔧 <b>സർവീസ് സമയമായി</b>',
    quote([items(list.map(({ vehicle, status }) => [
      `<b>${vehicleName(vehicle)}</b>`,
      status.left > 0
        ? `ഇനി ${km(status.left)} കി.മീ കൂടി (${km(status.nextAt)}-ൽ)`
        : `${serviceWords(status)} (${km(status.nextAt)}-ൽ ചെയ്യേണ്ടതായിരുന്നു)`
    ].join('\n')))]),
    hint('സർവീസ് ചെയ്തു കഴിഞ്ഞാൽ വാഹനം അമർത്തി "സർവീസ് ചെയ്തു" ചേർക്കൂ.')
  ].join('\n');
  return {
    text,
    keyboard: {
      inline_keyboard: rows(list.map(({ vehicle }) => button(`🔧 ${vehicle.vehicleNumber}`, `sv:${vehicle._id}`)), 2)
    }
  };
}

// ------------------------------------------------------------ the vehicles

function fuelLine(v) {
  if (v.fuelPerKm === null) return null;
  return `⛽ കി.മീ-ക്ക് ${rupees1(v.fuelPerKm)}${v.fuelWarning ? ' ⚠️' : ''}`;
}

const monthTitle = (report) =>
  `${monthYear(report.year, report.month)}${report.isCurrent ? ' (ഇതുവരെ)' : ''}`;

function monthNav(report, prefix) {
  const { year, month, isCurrent } = report;
  const previous = new Date(year, month - 2, 1);
  const nav = [];
  if (previous >= new Date(2020, 0, 1)) {
    nav.push(button(`◀️ ${MONTHS[previous.getMonth()]}`, `${prefix}${ym(previous.getFullYear(), previous.getMonth() + 1)}`));
  }
  if (!isCurrent) {
    const next = new Date(year, month, 1);
    nav.push(button(`${MONTHS[next.getMonth()]} ▶️`, `${prefix}${ym(next.getFullYear(), next.getMonth() + 1)}`));
  }
  return nav;
}

/**
 * All vehicles' month, best first. [report] from vehicleReport.vehicleMonth;
 * [services]: Map(vehicleId → status) for the service marks.
 */
function vehiclesText(report, services = new Map()) {
  const lines = [
    `🚙 <b>വാഹനങ്ങൾ · ${monthTitle(report)}</b>`,
    hint('ഓരോ വാഹനവും എത്ര നേടി, എല്ലാ ചെലവും കഴിഞ്ഞ് എത്ര ബാക്കി'),
    ''
  ];
  const shown = report.vehicles.filter((v) => v.vehicleNumber || v.revenue || v.expense);
  if (shown.length === 0) {
    lines.push('ആപ്പിൽ വാഹനങ്ങൾ ഒന്നും ചേർത്തിട്ടില്ല.');
  } else {
    lines.push(quote([items(shown.map((v) => {
      const service = services.get(v.vehicleId);
      return [
        `<b>${vehicleName(v)}</b> · ${profitLine(v.profit, { bold: false })}`,
        [
          `${v.tripCount} ട്രിപ്പ്`,
          fuelLine(v),
          service?.stage ? `🔧 ${service.left > 0 ? `${km(service.left)} കി.മീ-ൽ സർവീസ്` : 'സർവീസ് കഴിഞ്ഞു'}` : null
        ].filter(Boolean).join(' · ')
      ].join('\n');
    }))]));
  }
  if (report.business > 0) lines.push(`🏢 ഒരു വാഹനത്തിനുമല്ലാത്ത ചെലവ്: ${money(report.business)}`);
  lines.push(`💰 ആകെ: ${profitLine(report.totals.profit)}`);
  const warned = report.vehicles.filter((v) => v.fuelWarning);
  if (warned.length) {
    lines.push('', `⚠️ ഇന്ധനച്ചെലവ് പതിവിലും കൂടുതൽ: ${warned.map((v) => `<b>${vehicleName(v)}</b>`).join(', ')}`);
  }
  lines.push('', hint('വിശദമായി കാണാൻ വാഹനം അമർത്തൂ.'));

  const nav = monthNav(report, 'v:');
  const period = ym(report.year, report.month);
  return {
    text: lines.join('\n'),
    keyboard: {
      inline_keyboard: [
        ...rows(shown.filter((v) => v.vehicleNumber).map((v) => button(`🚙 ${v.vehicleNumber}`, `vv:${v.vehicleId}:${period}`)), 2),
        ...(nav.length ? [nav] : [])
      ]
    }
  };
}

/** One vehicle's month: money in, each cost, profit, fuel and service. */
function vehicleText(report, v, { service, record } = {}) {
  const c = v.costs;
  const costLines = [
    v.driverSalary ? `🧑‍✈️ ഡ്രൈവർക്ക്: ${money(v.driverSalary)}` : null,
    c.fuel ? `⛽ ഇന്ധനം: ${money(c.fuel)}` : null,
    c.repairs ? `🔧 റിപ്പയർ, പാർട്സ്: ${money(c.repairs)}` : null,
    c.papers ? `🛡️ ഇൻഷുറൻസ്, ടാക്സ്: ${money(c.papers)}` : null,
    c.other ? `📦 മറ്റുള്ളവ: ${money(c.other)}` : null
  ].filter(Boolean);
  const lines = [
    `🚙 <b>${vehicleName(v)}</b>${v.model ? ` · ${escapeHtml(v.model)}` : ''}`,
    hint(monthTitle(report)),
    '',
    `💵 <b>വരവ്</b> · ${money(v.revenue)}`,
    quote([`${v.tripCount} ട്രിപ്പ്`]),
    `🧾 <b>ചെലവ്</b> · ${money(v.driverSalary + v.expense)}`,
    quote(costLines.length ? costLines : ['ചെലവ് ഒന്നും ചേർത്തിട്ടില്ല']),
    profitLine(v.profit),
    ''
  ];

  const fuel = [];
  if (v.km > 0) fuel.push(`📏 ${km(v.km)} കി.മീ ഓടി`);
  if (v.fuelPerKm !== null) {
    fuel.push(`⛽ കി.മീ-ക്ക് <b>${rupees1(v.fuelPerKm)}</b>${v.kmPerLitre ? ` · ലിറ്ററിന് ${(Math.round(v.kmPerLitre * 10) / 10).toLocaleString('en-IN')} കി.മീ` : ''}`);
    if (v.usualFuelPerKm !== null) fuel.push(hint(`പതിവ്: കി.മീ-ക്ക് ${rupees1(v.usualFuelPerKm)} (മുമ്പത്തെ മാസങ്ങളിൽ)`));
  } else {
    fuel.push(hint('കി.മീ-യും ഇന്ധനവും കുറവായതിനാൽ കി.മീ-ക്ക് എത്ര എന്ന് പറയാറായില്ല.'));
  }
  lines.push('⛽ <b>ഇന്ധനം</b>', quote(fuel));
  if (v.fuelWarning) {
    const more = Math.round((v.fuelPerKm / v.usualFuelPerKm - 1) * 100);
    lines.push(`⚠️ <b>ഈ മാസം ഇന്ധനച്ചെലവ് പതിവിലും ${more}% കൂടുതലാണ്.</b>`,
      hint('ബില്ലുകൾ, ടയറിലെ കാറ്റ്, ചോർച്ച, ആരൊക്കെ ഓടിച്ചു എന്നിവ ഒന്ന് നോക്കാം.'));
  } else if (report.isCurrent && v.fuelPerKm !== null) {
    lines.push(hint('മാസം തീരുമ്പോഴാണ് ഇന്ധനക്കണക്ക് കൃത്യമാകുക.'));
  }

  lines.push('', '🔧 <b>സർവീസ്</b>');
  if (!record) {
    lines.push(quote(['സർവീസ് വിവരം ചേർത്തിട്ടില്ല.']));
  } else {
    lines.push(quote([
      `അവസാനം ${km(record.lastKm)} കി.മീ-ൽ · ഓരോ ${km(record.everyKm)} കി.മീ`,
      service ? `${service.stage ? '⚠️' : '✅'} ${serviceWords(service)}` : 'ഇപ്പോഴത്തെ മീറ്റർ അറിയില്ല'
    ]));
  }

  const nav = monthNav(report, `vv:${v.vehicleId}:`);
  return {
    text: lines.join('\n'),
    keyboard: {
      inline_keyboard: [
        ...(nav.length ? [nav] : []),
        [button(record ? '🔧 സർവീസ്' : '🔧 സർവീസ് ചേർക്കുക', `sv:${v.vehicleId}`),
          button('⬅️ എല്ലാ വാഹനങ്ങളും', `v:${ym(report.year, report.month)}`)]
      ]
    }
  };
}

// ------------------------------------------------------------ the week

const dayMonthShort = (d) => `${d.getDate()} ${MONTHS[d.getMonth()]}`;

/**
 * Sunday evening: the week's money, and what needs doing.
 * [week]: { start, end, tripCount, contractCount, savariCount, revenue,
 * driverSalary, expense, profit, previousProfit, best: { vehicleNumber,
 * profit } | null }. [attention]: { owed: [{ driverName, amount }],
 * expired, expiringSoon, services: [{ vehicle, status }] }.
 */
function weeklyMessage(week, attention) {
  const range = week.start.getMonth() === week.end.getMonth()
    ? `${week.start.getDate()} – ${dayMonthShort(week.end)}`
    : `${dayMonthShort(week.start)} – ${dayMonthShort(week.end)}`;
  const change = week.profit - week.previousProfit;
  const money1 = [
    `🚕 ${week.tripCount} ട്രിപ്പ്${week.tripCount ? ` (കരാർ ${week.contractCount} · സവാരി ${week.savariCount})` : ''}`,
    `💵 വരവ്: <b>${money(week.revenue)}</b>`,
    `🧑‍✈️ ഡ്രൈവർക്ക്: ${money(week.driverSalary)}`,
    `🧾 മറ്റു ചെലവ്: ${money(week.expense)}`,
    '',
    profitLine(week.profit),
    hint(`കഴിഞ്ഞ ആഴ്ച: ${money(week.previousProfit)}${change === 0 ? '' : change > 0 ? ` (▲ ${money(change)})` : ` (▼ ${money(-change)})`}`)
  ];
  const lines = [
    '📅 <b>ഈ ആഴ്ചയുടെ കണക്ക്</b>',
    hint(range),
    '',
    quote(money1)
  ];
  if (week.best) lines.push(`🏆 ഏറ്റവും കൂടുതൽ ലാഭം: <b>${escapeHtml(week.best.vehicleNumber)}</b> (${money(week.best.profit)})`);

  const todo = [];
  const owed = attention.owed.reduce((s, d) => s + d.amount, 0);
  if (owed > 0) {
    const names = attention.owed.slice(0, 3).map((d) => `${escapeHtml(d.driverName)} ${money(d.amount)}`).join(', ');
    todo.push(`💰 ഡ്രൈവർമാർക്ക് കൊടുക്കാനുള്ളത്: <b>${money(owed)}</b>\n${hint(names + (attention.owed.length > 3 ? '…' : ''))}`);
  }
  if (attention.expired > 0) todo.push(`🔴 തീർന്നുപോയ രേഖകൾ: <b>${attention.expired}</b>`);
  if (attention.expiringSoon > 0) todo.push(`🟠 അടുത്ത 7 ദിവസത്തിൽ തീരുന്ന രേഖകൾ: <b>${attention.expiringSoon}</b>`);
  for (const { vehicle, status } of attention.services) {
    todo.push(`🔧 ${vehicleName(vehicle)}: ${status.left > 0 ? `${km(status.left)} കി.മീ-ൽ സർവീസ്` : serviceWords(status)}`);
  }
  lines.push('', '📌 <b>ശ്രദ്ധിക്കാൻ</b>');
  lines.push(todo.length ? quote([todo.join('\n\n')]) : quote(['✅ ഒന്നുമില്ല. നല്ലൊരു ആഴ്ച! 🙏']));

  const keyboard = [[button('🚙 വാഹനങ്ങൾ', 'm:vehicles'), button('📊 ഈ മാസം', 'm:month')]];
  const second = [];
  if (owed > 0) second.push(button('💰 ശമ്പളം ബാക്കി', 'm:salary'));
  if (attention.expired + attention.expiringSoon > 0) second.push(button('📑 രേഖകൾ', 'm:documents'));
  if (second.length) keyboard.push(second);
  return { text: lines.join('\n'), keyboard: { inline_keyboard: keyboard } };
}

// ---------------------------------------------------------------- parsing

function parseMonth(value) {
  if (!/^\d{6}$/.test(value)) return null;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4));
  if (month < 1 || month > 12 || year < 2020) return null;
  return { year, month };
}

/** What a vehicles button means; null for data that isn't ours. */
function parseCallback(data) {
  const parts = String(data || '').split(':');
  const [head] = parts;
  if (head === 'v' && parts.length === 2) {
    const m = parseMonth(parts[1]);
    return m && { kind: 'vehicles', ...m };
  }
  if (head === 'vv' && parts.length === 3 && ID.test(parts[1])) {
    const m = parseMonth(parts[2]);
    return m && { kind: 'vehicle', vehicleId: parts[1], ...m };
  }
  if (head === 'sv' && ID.test(parts[1] || '')) {
    if (parts.length === 2) return { kind: 'service', vehicleId: parts[1], action: 'show' };
    if (parts.length === 3 && (parts[2] === 'n' || parts[2] === 'k')) {
      return { kind: 'service', vehicleId: parts[1], action: parts[2] === 'n' ? 'now' : 'type' };
    }
    if (parts.length === 4 && parts[2] === 'e' && SERVICE_EVERY.includes(Number(parts[3]))) {
      return { kind: 'service', vehicleId: parts[1], action: 'every', everyKm: Number(parts[3]) };
    }
  }
  return null;
}

module.exports = {
  SOON_KM,
  SERVICE_EVERY,
  DEFAULT_EVERY,
  serviceStatus,
  serviceCard,
  servicePrompt,
  serviceAlertMessage,
  vehiclesText,
  vehicleText,
  weeklyMessage,
  parseCallback
};
