// What the bot says about vehicles: each vehicle's month (profit, fuel per
// km). Pure functions, like format.js.
//
// Buttons (callback_data, ≤ 64 bytes):
//   v:<yyyymm>                   all vehicles, that month
//   vv:<vehicle>:<yyyymm>        one vehicle, that month

const {
  escapeHtml, money, MONTHS, monthYear, quote, items, hint
} = require('./format');

const ID = /^[a-f0-9]{24}$/;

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

/** All vehicles' month, best first. [report] from vehicleReport.vehicleMonth. */
function vehiclesText(report) {
  const lines = [
    `🚙 <b>വാഹനങ്ങൾ · ${monthTitle(report)}</b>`,
    hint('ഓരോ വാഹനവും എത്ര നേടി, എല്ലാ ചെലവും കഴിഞ്ഞ് എത്ര ബാക്കി'),
    ''
  ];
  const shown = report.vehicles.filter((v) => v.vehicleNumber || v.revenue || v.expense);
  if (shown.length === 0) {
    lines.push('ആപ്പിൽ വാഹനങ്ങൾ ഒന്നും ചേർത്തിട്ടില്ല.');
  } else {
    lines.push(quote([items(shown.map((v) => [
      `<b>${vehicleName(v)}</b> · ${profitLine(v.profit, { bold: false })}`,
      [`${v.tripCount} ട്രിപ്പ്`, fuelLine(v)].filter(Boolean).join(' · ')
    ].join('\n')))]));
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

/** One vehicle's month: money in, each cost, profit and fuel. */
function vehicleText(report, v) {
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

  const nav = monthNav(report, `vv:${v.vehicleId}:`);
  return {
    text: lines.join('\n'),
    keyboard: {
      inline_keyboard: [
        ...(nav.length ? [nav] : []),
        [button('⬅️ എല്ലാ വാഹനങ്ങളും', `v:${ym(report.year, report.month)}`)]
      ]
    }
  };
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
  return null;
}

module.exports = {
  vehiclesText,
  vehicleText,
  parseCallback
};
