// What the bot says while entering trips and expenses, and in the menu,
// lists, search, bills and driver summaries. Pure functions only (no
// database, no network), like ./format.js.
//
// Button data (Telegram allows 64 bytes):
//   f:<nonce>:<action>[:<arg>]   a step of the entry in progress
//   m:<item>                     a menu item
//   o:t|e:<id>                   open a trip / expense
//   dl:t|e:<id>, dy:t|e:<id>, dn delete: ask, yes, no
//   u:t|e:<id>                   undo a just-saved entry
//   r:t|e:<page>                 recent trips / expenses
//   b:<contract>[:<yyyymm>[:ml|en]]  bill: contract, month, language
//   d:<driver>[:t|p]             driver: summary, last trips, pay

const {
  escapeHtml, money, date, dayMonth, monthYear, whatsAppNumber, MONTHS, quote, items, hint,
  shortDate, dayWord, dayWordFull
} = require('./format');
const { businessNow } = require('../../utils/clock');
const { vehicleLabel: vehicleName } = require('../../utils/vehicleName');

const CATEGORIES = {
  fuel: 'ഇന്ധനം',
  maintenance: 'അറ്റകുറ്റപ്പണി',
  spareParts: 'സ്പെയർ പാർട്സ്',
  insurance: 'ഇൻഷുറൻസ്',
  tax: 'ടാക്സ്',
  other: 'മറ്റുള്ളവ'
};
const CATEGORY_ICONS = {
  fuel: '⛽', maintenance: '🔧', spareParts: '⚙️', insurance: '🛡️', tax: '🏛️', other: '📦'
};

const TYPE_WORDS = { contract: 'കരാർ', savari: 'സവാരി' };

/** How long a just-saved entry can be undone with one tap. */
const UNDO_MINUTES = 15;

const ID = /^[a-f0-9]{24}$/;

// ------------------------------------------------------------------ helpers

const button = (text, data) => ({ text, callback_data: data });
const rows = (buttons, perRow) => {
  const out = [];
  for (let i = 0; i < buttons.length; i += perRow) out.push(buttons.slice(i, i + perRow));
  return out;
};

/** 12,345 or 12.5: km as the app writes them. */
function km(value) {
  const n = Number(value) || 0;
  return n.toLocaleString('en-IN', { maximumFractionDigits: 1 });
}

/** A phone number as Telegram links it for calling: +91 98765 43210. */
function phoneText(phone) {
  const number = whatsAppNumber(phone);
  if (!number) return escapeHtml(phone || '');
  if (number.length === 12 && number.startsWith('91')) {
    return `+91 ${number.slice(2, 7)} ${number.slice(7)}`;
  }
  return `+${number}`;
}

const waButton = (label, phone, text = '') => {
  const number = whatsAppNumber(phone);
  if (!number) return null;
  const query = text ? `?text=${encodeURIComponent(text)}` : '';
  return { text: label, url: `https://wa.me/${number}${query}` };
};

/** "ഇന്ന്, 12 ഡിസം", "ചൊവ്വ, 8 ഡിസം" or "25 നവം": the day as said. */
const dayWords = (day, today) => dayWordFull(day, today);

/** A typed number: "12,345", "₹500", "12.5", "12345 km". Null when it isn't one. */
function parseNumber(text) {
  const cleaned = String(text || '')
    .replace(/(km|kms|കി\.?\s*മീ\.?|ലിറ്റർ|litres?|l)$/i, '')
    .replace(/[₹,\s]/g, '')
    .replace(/^rs\.?/i, '')
    .replace(/(rs\.?|രൂപ)$/i, '');
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

/**
 * A typed trip or expense date: 5/11, 5-11-2026, 05.11.26. Without a year,
 * the latest such day not after today (a trip is entered after it happens).
 * Same range as the app's date picker: 2020 to a year ahead.
 */
function parseEntryDate(text, today) {
  const match = /^(\d{1,2})[\/\-. ](\d{1,2})(?:[\/\-. ](\d{2}|\d{4}))?$/.exec(String(text || '').trim());
  if (!match) return { error: 'തീയതി മനസ്സിലായില്ല. ഇങ്ങനെ അയക്കൂ: 25/11 അല്ലെങ്കിൽ 25/11/2026' };
  const day = Number(match[1]);
  const month = Number(match[2]);
  let year = match[3] ? Number(match[3]) : today.getFullYear();
  if (year < 100) year += 2000;
  const build = (y) => new Date(y, month - 1, day);
  let value = build(year);
  if (value.getMonth() !== month - 1 || value.getDate() !== day) {
    return { error: 'ആ തീയതി ശരിയല്ല. ഒന്നുകൂടി നോക്കി അയക്കാമോ?' };
  }
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  if (!match[3] && value > startOfToday) value = build(year - 1);
  const latest = new Date(startOfToday);
  latest.setFullYear(latest.getFullYear() + 1);
  if (value < new Date(2020, 0, 1) || value > latest) {
    return { error: 'ആ തീയതി എടുക്കാൻ പറ്റില്ല. 2020 മുതൽ ഒരു വർഷം അപ്പുറം വരെയുള്ള തീയതി അയക്കൂ.' };
  }
  return { date: value };
}

const isSkipWord = (text) => /^(skip|ഒഴിവാക്കുക|ഇല്ല|-)$/i.test(String(text || '').trim());

// --------------------------------------------------------------------- menu

const MENU_ITEMS = [
  ['➕ ട്രിപ്പ് ചേർക്കുക', 'trip'], ['➕ ചെലവ് ചേർക്കുക', 'expense'],
  ['📊 ഈ മാസം', 'month'], ['🚙 വാഹനങ്ങൾ', 'vehicles'],
  ['⏳ ശമ്പളം ബാക്കി', 'salary'], ['📑 രേഖകൾ', 'documents'],
  ['🧾 ചെലവുകൾ', 'expenses'], ['📄 ബിൽ', 'bill'],
  ['🧑‍✈️ ഡ്രൈവർ', 'driver'], ['📋 അടുത്തിടെ', 'recent'],
  ['🔎 തിരയുക', 'search']
];

const greetingText = (name) =>
  `👋 നമസ്കാരം${name ? ` ${escapeHtml(name)}` : ''}!`;

const MENU_TEXT = 'ഞാൻ എന്താണ് ചെയ്തു തരേണ്ടത്? താഴെ നിന്ന് ഒന്ന് തിരഞ്ഞെടുത്തോളൂ 👇';

const menuKeyboard = () => ({
  inline_keyboard: rows(MENU_ITEMS.map(([text, item]) => button(text, `m:${item}`)), 2)
});

// ---------------------------------------------------------------- the entry

const flowData = (nonce, action, arg) => `f:${nonce}:${action}${arg !== undefined ? `:${arg}` : ''}`;
const cancelRow = (nonce) => [button('❌ റദ്ദാക്കുക', flowData(nonce, 'x'))];

/** A prompt: text plus buttons, always with "cancel" last. */
const prompt = (nonce, text, buttonRows = []) => ({
  text,
  keyboard: { inline_keyboard: [...buttonRows, cancelRow(nonce)] }
});

const tripTypePrompt = (nonce) => prompt(nonce,
  '🚕 <b>പുതിയ ട്രിപ്പ്</b>\nഏത് തരം ട്രിപ്പ് ആണ്?',
  [[button('📄 കരാർ', flowData(nonce, 'type', 'c')), button('🚕 സവാരി', flowData(nonce, 'type', 's'))]]);

const contractPrompt = (nonce, contracts) => prompt(nonce,
  '📄 ഏത് കരാറിന്റെ ട്രിപ്പ് ആണ്?',
  contracts.map((c) => [button(c.contractName, flowData(nonce, 'con', String(c._id)))]));

const NO_CONTRACTS = 'ഇപ്പോൾ നടക്കുന്ന കരാറുകൾ ഒന്നുമില്ല. കരാർ ആപ്പിൽ ചേർത്തോളൂ, അല്ലെങ്കിൽ ഇത് സവാരി ആയി ചേർക്കാം.';
const noContractsPrompt = (nonce) => prompt(nonce, NO_CONTRACTS,
  [[button('🚕 സവാരി ആയി ചേർക്കുക', flowData(nonce, 'type', 's'))]]);

/// On a choice button: his own short name and the number ("P1 · KL 07 B 1003"),
/// or the number and model for a vehicle without one.
const vehicleLabel = (v) => (v.shortName
  ? vehicleName(v)
  : `${v.vehicleNumber}${v.model ? ` · ${v.model}` : ''}`);

/**
 * Which vehicle. [forExpense]: an expense, not a trip. [allowNone]: may be
 * the business's (tools, an accountant), not a vehicle's. [allowShare]:
 * fuel bought in a can for several vehicles. [contractVehicleId]: a contract
 * trip's usual vehicle, offered first and marked; another may stand in.
 */
const vehiclePrompt = (nonce, vehicles, {
  forExpense = false, allowNone = false, allowShare = false, contractVehicleId = null
} = {}) => {
  const usual = contractVehicleId
    ? vehicles.find((v) => String(v._id) === String(contractVehicleId))
    : null;
  const ordered = usual ? [usual, ...vehicles.filter((v) => v !== usual)] : vehicles;
  const question = forExpense ? '🚗 ഏത് വാഹനത്തിന്റെ ചെലവാണ്?' : '🚗 ഏത് വാഹനം ആണ് ഓടിയത്?';
  return prompt(nonce,
    usual ? `${question}\n${hint('✅ ഉള്ളത് കരാറിലെ വാഹനം. വേറെ വാഹനം ഓടിയെങ്കിൽ അത് തിരഞ്ഞെടുക്കൂ.')}` : question,
    [
      ...ordered.map((v) => [button(
        v === usual ? `✅ ${vehicleLabel(v)} (കരാറിലെ വാഹനം)` : vehicleLabel(v),
        flowData(nonce, 'veh', String(v._id))
      )]),
      ...(allowShare && vehicles.length > 1
        ? [[button('🛢️ പല വാഹനങ്ങൾക്ക് (കാനിൽ)', flowData(nonce, 'veh', 'share'))]]
        : []),
      ...(allowNone ? [[button('🏢 ഒരു വാഹനത്തിനുമല്ല', flowData(nonce, 'veh', 'none'))]] : [])
    ]);
};

/** Ticking the vehicles a can of fuel was shared between. */
const sharePrompt = (nonce, vehicles, selected) => prompt(nonce,
  [
    '🛢️ <b>കാനിലെ ഇന്ധനം ഏതൊക്കെ വാഹനങ്ങൾക്ക്?</b>',
    'ഒഴിച്ച വാഹനങ്ങൾ എല്ലാം തിരഞ്ഞെടുക്കൂ. തുക തുല്യമായി വീതിക്കും.'
  ].join('\n'),
  [
    ...vehicles.map((v) => [button(
      `${selected.includes(String(v._id)) ? '☑️' : '⬜'} ${vehicleLabel(v)}`,
      flowData(nonce, 'tog', String(v._id))
    )]),
    [button(
      selected.length >= 2 ? `✅ ഈ ${selected.length} വാഹനങ്ങൾക്ക്` : '✅ തുടരുക (2 എങ്കിലും വേണം)',
      flowData(nonce, 'done')
    )]
  ]);

// The even split and its note are the server's one rule (../expenseRules.js).
const { splitShares, shareNote } = require('../expenseRules');

const NO_VEHICLES = 'ആപ്പിൽ വാഹനങ്ങൾ ഒന്നും ചേർത്തിട്ടില്ല. ആദ്യം ആപ്പിൽ വാഹനം ചേർത്തോളൂ 🙏';

const driverPrompt = (nonce, drivers) => prompt(nonce,
  '🧑‍✈️ ആരാണ് ഓടിച്ചത്?',
  [
    ...rows(drivers.map((d) => button(d.name, flowData(nonce, 'drv', String(d._id)))), 2),
    [button('➕ പുതിയ ഡ്രൈവർ', flowData(nonce, 'drv', 'new'))]
  ]);

const newDriverNamePrompt = (nonce) => prompt(nonce, '✍️ പുതിയ ഡ്രൈവറുടെ <b>പേര്</b> അയക്കൂ:');
const newDriverPhonePrompt = (nonce, name) =>
  prompt(nonce, `📞 <b>${escapeHtml(name)}</b>-ന്റെ <b>ഫോൺ നമ്പർ</b> അയക്കൂ:`);

const datePrompt = (nonce, question) => prompt(nonce, question, [[
  button('ഇന്ന്', flowData(nonce, 'day', 't')),
  button('ഇന്നലെ', flowData(nonce, 'day', 'y')),
  button('📅 വേറെ ദിവസം', flowData(nonce, 'day', 'o'))
]]);

const dateTextPrompt = (nonce) =>
  prompt(nonce, '📅 തീയതി അയക്കൂ. ഉദാ: <b>25/11</b> അല്ലെങ്കിൽ <b>25/11/2026</b>');

function startKmPrompt(nonce, { lastKm }) {
  const lines = ['📏 തുടങ്ങുമ്പോൾ മീറ്ററിൽ എത്ര <b>കി.മീ</b> ആയിരുന്നു?'];
  const buttons = [];
  if (lastKm != null) {
    lines.push(`കഴിഞ്ഞ ട്രിപ്പ് തീർന്നത് <b>${km(lastKm)}</b>-ൽ ആണ്. അതുതന്നെ ആണെങ്കിൽ താഴെ അമർത്തിയാൽ മതി.`);
    buttons.push([button(`✅ ${km(lastKm)}`, flowData(nonce, 'skm', String(lastKm)))]);
  }
  return prompt(nonce, lines.join('\n'), buttons);
}

const endKmPrompt = (nonce, startKm) =>
  prompt(nonce, `🏁 തീരുമ്പോൾ മീറ്ററിൽ എത്ര <b>കി.മീ</b>? (തുടങ്ങിയത് ${km(startKm)})`);

/** A place name short enough for a button. */
const shortPlace = (place) => (place.length > 22 ? `${place.slice(0, 21)}…` : place);
const routeText = (from, to) => `${from} – ${to}`;

/** [last]: the contract's last route ({fromPlace, toPlace}), offered as one tap. */
function fromPlacePrompt(nonce, { last = null } = {}) {
  const lines = ['🚩 ട്രിപ്പ് <b>എവിടെ നിന്ന്</b> തുടങ്ങി? സ്ഥലപ്പേര് അയക്കൂ (മലയാളത്തിലോ ഇംഗ്ലീഷിലോ).'];
  const buttons = [];
  if (last) {
    lines.push(`കഴിഞ്ഞ തവണ <b>${escapeHtml(routeText(last.fromPlace, last.toPlace))}</b> ആയിരുന്നു. അതുതന്നെ ആണെങ്കിൽ താഴെ അമർത്തിയാൽ മതി.`);
    buttons.push([button(`✅ ${routeText(shortPlace(last.fromPlace), shortPlace(last.toPlace))}`, flowData(nonce, 'same'))]);
  }
  return prompt(nonce, lines.join('\n'), buttons);
}

const toPlacePrompt = (nonce, fromPlace) =>
  prompt(nonce, `📍 <b>എവിടേക്ക്</b> ആയിരുന്നു? (തുടങ്ങിയത് ${escapeHtml(fromPlace)})`);

const clientNamePrompt = (nonce) => prompt(nonce, '👤 യാത്രക്കാരന്റെ <b>പേര്</b> അയക്കൂ:');
const clientPhonePrompt = (nonce) => prompt(nonce,
  '📞 യാത്രക്കാരന്റെ <b>ഫോൺ നമ്പർ</b>? (നിർബന്ധമില്ല)',
  [[button('⏭️ നമ്പർ ഇല്ല', flowData(nonce, 'skip'))]]);

const farePrompt = (nonce, { noRates = false } = {}) => prompt(nonce, noRates
  ? '💵 ഈ വാഹനത്തിന് സവാരി നിരക്ക് ആപ്പിൽ ചേർത്തിട്ടില്ല. ഈ ട്രിപ്പിന് എത്ര <b>രൂപ</b> ആയി? (കിഴിവിന് മുമ്പുള്ള തുക)'
  : '💵 പുതിയ <b>നിരക്ക്</b> എത്ര രൂപ? (കിഴിവിന് മുമ്പുള്ള തുക)');

const discountPrompt = (nonce) => prompt(nonce, '🏷️ എത്ര ശതമാനം <b>കിഴിവ്</b>?', [
  [0, 5, 10, 15, 20].map((p) => button(p === 0 ? 'ഇല്ല' : `${p}%`, flowData(nonce, 'dis', String(p)))),
  [button('✍️ വേറെ ശതമാനം', flowData(nonce, 'dis', 'o'))]
]);
const discountTextPrompt = (nonce) => prompt(nonce, '🏷️ കിഴിവ് എത്ര <b>ശതമാനം</b>? (0 മുതൽ 100 വരെ)');

const salaryPrompt = (nonce, auto) => prompt(nonce,
  `🧑‍✈️ ഡ്രൈവർക്ക് എത്ര <b>രൂപ</b> കൊടുക്കണം? (സാധാരണ കണക്കിൽ ${money(auto)})`,
  [[button(`↩️ ${money(auto)} (25%) മതി`, flowData(nonce, 'sal', 'auto'))]]);

const notePrompt = (nonce, hasNote) => prompt(nonce, '📝 <b>കുറിപ്പ്</b> എഴുതി അയക്കൂ:',
  hasNote ? [[button('🗑️ കുറിപ്പ് മാറ്റുക', flowData(nonce, 'skip'))]] : []);

const categoryPrompt = (nonce) => prompt(nonce, '🧾 <b>പുതിയ ചെലവ്</b>\nഎന്തിനാണ് ചെലവായത്?',
  rows(Object.entries(CATEGORIES).map(([key, label]) =>
    button(`${CATEGORY_ICONS[key]} ${label}`, flowData(nonce, 'cat', key))), 2));

const amountPrompt = (nonce, category) =>
  prompt(nonce, `💵 ${CATEGORIES[category]}: എത്ര <b>രൂപ</b>?`);

const litresPrompt = (nonce) => prompt(nonce, '⛽ എത്ര <b>ലിറ്റർ</b>? (നിർബന്ധമില്ല)',
  [[button('⏭️ ഒഴിവാക്കുക', flowData(nonce, 'skip'))]]);

const odometerPrompt = (nonce) => prompt(nonce, '🔢 മീറ്ററിൽ എത്ര <b>കി.മീ</b>? (നിർബന്ധമില്ല)',
  [[button('⏭️ ഒഴിവാക്കുക', flowData(nonce, 'skip'))]]);

const searchPrompt = (nonce) => prompt(nonce,
  '🔎 എന്താണ് തിരയേണ്ടത്? യാത്രക്കാരന്റെ പേര്, ഫോൺ, ഡ്രൈവർ, വാഹന നമ്പർ, കരാർ... എന്തും അയക്കാം.');

/** The record left on a prompt once it is answered (its buttons go). */
const answered = (label, value) => `${label}: <b>${escapeHtml(value)}</b>`;

// ----------------------------------------------------------------- summary

function savariBreakdown(distance, rates) {
  if (distance == null || !(rates.fixedRateFor5Km > 0)) return null;
  const baseKm = rates.baseKm || 5;
  const base = `ആദ്യ ${km(baseKm)} കി.മീ ${money(rates.fixedRateFor5Km)}`;
  if (distance <= baseKm) return base;
  return `${base} + ${km(distance - baseKm)} കി.മീ × ${money(rates.perKmRate)}`;
}

function resultLine(amount) {
  return amount < 0
    ? `🔻 <b>നഷ്ടം: ${money(-amount)}</b>`
    : `👍 <b>ലാഭം ${money(amount)}</b>`;
}

/**
 * The trip before it is saved, with buttons to change any part of it.
 * [view]: names for the ids in the draft, and the worked-out money.
 */
function tripSummary(nonce, draft, view, today) {
  const m = view.money;
  const isSavari = draft.type === 'savari';
  const kind = `${TYPE_WORDS[draft.type]}${view.contractName ? ` · ${escapeHtml(view.contractName)}` : ''}`;

  const breakdown = isSavari && !draft.fareManual ? savariBreakdown(m.distance, view.rates) : null;
  const money1 = [`💵 നിരക്ക്: <b>${money(m.fullFare)}</b>`];
  if (breakdown) money1.push(hint(breakdown));
  if (m.discountAmount > 0) {
    money1.push(`🏷️ കിഴിവ് ${km(m.discountPercent)}%: −${money(m.discountAmount)}`);
    money1.push(`💵 വാങ്ങേണ്ടത്: <b>${money(m.chargedFare)}</b>`);
  }
  money1.push(`🧑‍✈️ ഡ്രൈവർ ശമ്പളം: <b>${money(m.salary)}</b>${draft.salaryManual ? ' (മാറ്റിയത്)' : ' (25%)'}`);
  if (m.excessCost > 0) {
    money1.push(`⛽ അധിക ${km(m.excessKm)} കി.മീ × ${money(view.rates.operationalCostPerKm)} = ${money(m.excessCost)} ചെലവ്`);
  }
  money1.push('', resultLine(m.ownerTakeHome));

  const lines = [
    '🚕 <b>ട്രിപ്പ് ഒന്ന് നോക്കൂ</b>',
    hint(`${kind} · ${dayWords(view.date, today)}`),
    '',
    quote([
      `🚗 ${escapeHtml(view.vehicleNumber)}`,
      `👤 ${escapeHtml(draft.clientName)}${draft.clientMobile ? ` · ${phoneText(draft.clientMobile)}` : ''}`,
      `🧑‍✈️ ${escapeHtml(view.driverName)}`,
      draft.fromPlace ? `📍 ${escapeHtml(routeText(draft.fromPlace, draft.toPlace || '?'))}` : null,
      m.distance != null ? `📏 ${km(draft.startKm)} → ${km(draft.endKm)} (<b>${km(m.distance)} കി.മീ</b>)` : null
    ]),
    quote(money1),
    draft.salaryPaid ? '✅ ഡ്രൈവർക്ക് ശമ്പളം കൊടുത്തു' : '⏳ ഡ്രൈവർക്ക് ശമ്പളം കൊടുത്തിട്ടില്ല',
    ...(draft.notes ? [`📝 ${escapeHtml(draft.notes)}`] : []),
    '',
    hint('ശരിയാണെങ്കിൽ "സേവ് ചെയ്യുക". മാറ്റാൻ താഴെയുള്ള ബട്ടണുകൾ.')
  ];

  const keyboard = {
    inline_keyboard: [
      [button('✅ സേവ് ചെയ്യുക', flowData(nonce, 'save'))],
      [
        button('✏️ നിരക്ക്', flowData(nonce, 'ed', 'fare')),
        ...(isSavari ? [button('🏷️ കിഴിവ്', flowData(nonce, 'ed', 'dis'))] : [])
      ],
      [
        button('✏️ ഡ്രൈവർ ശമ്പളം', flowData(nonce, 'ed', 'sal')),
        button(draft.salaryPaid ? '☑️ ശമ്പളം കൊടുത്തു' : '⬜ ശമ്പളം കൊടുത്തു', flowData(nonce, 'paid'))
      ],
      [
        button('🚗 വാഹനം', flowData(nonce, 'ed', 'veh')),
        button('📍 സ്ഥലം', flowData(nonce, 'ed', 'route'))
      ],
      [button('📝 കുറിപ്പ്', flowData(nonce, 'ed', 'note'))],
      cancelRow(nonce)
    ]
  };
  return { text: lines.join('\n'), keyboard };
}

/**
 * The expense before it is saved. [view.shares]: for a shared can, each
 * vehicle's number and share; else [view.vehicleNumber].
 */
function expenseSummary(nonce, draft, view, today) {
  const shared = Array.isArray(view.shares) && view.shares.length > 0;
  const lines = [
    '🧾 <b>ചെലവ് ഒന്ന് നോക്കൂ</b>',
    hint(dayWords(view.date, today)),
    '',
    quote([
      `${CATEGORY_ICONS[draft.category]} ${CATEGORIES[draft.category]}: <b>${money(draft.amount)}</b>`,
      shared ? null : `🚗 ${view.vehicleNumber ? escapeHtml(view.vehicleNumber) : 'ഒരു വാഹനത്തിനുമല്ല'}`,
      draft.quantity ? `⛽ ${km(draft.quantity)} ലിറ്റർ (ലിറ്ററിന് ${money(draft.amount / draft.quantity)})` : null,
      // A shared can's odometer means nothing for any one vehicle.
      draft.odometer && !shared ? `🔢 മീറ്റർ: ${km(draft.odometer)} കി.മീ` : null,
      draft.notes ? `📝 ${escapeHtml(draft.notes)}` : null
    ])
  ];
  if (shared) {
    lines.push(
      `🛢️ <b>${view.shares.length} വാഹനങ്ങൾക്ക് തുല്യമായി</b>`,
      quote(view.shares.map((s) =>
        `${escapeHtml(s.vehicleNumber)}: <b>${money(s.amount)}</b>${s.litres ? ` · ${km(s.litres)} ലിറ്റർ` : ''}`))
    );
  }
  lines.push(hint(shared
    ? 'ഓരോ വാഹനത്തിനും വേറെ വേറെ ചെലവായി ചേർക്കും. ശരിയാണെങ്കിൽ "സേവ് ചെയ്യുക" അമർത്തൂ.'
    : 'എല്ലാം ശരിയാണെങ്കിൽ "സേവ് ചെയ്യുക" അമർത്തൂ.'));
  return {
    text: lines.join('\n'),
    keyboard: {
      inline_keyboard: [
        [button('✅ സേവ് ചെയ്യുക', flowData(nonce, 'save'))],
        [
          button('📝 കുറിപ്പ്', flowData(nonce, 'ed', 'note')),
          ...(shared ? [] : [button('🔢 മീറ്റർ', flowData(nonce, 'ed', 'odo'))])
        ],
        cancelRow(nonce)
      ]
    }
  };
}

/** A savari trip's bill, in the passenger's language: one tap each. */
const savariBillRow = (tripId) => [
  button('📄 ബിൽ', `sb:${tripId}:ml`),
  button('📄 Bill (English)', `sb:${tripId}:en`)
];

/** A driver's month as a PDF statement (Malayalam). */
const statementPdfButton = (driverId, year, month, label = '📄 PDF') =>
  button(label, `dp:${driverId}:${year}${String(month).padStart(2, '0')}`);

const undoKeyboard = (what, id, { savari = false } = {}) => ({
  inline_keyboard: [
    [button('↩️ പിൻവലിക്കുക', `u:${what}:${id}`)],
    ...(savari ? [savariBillRow(id)] : [])
  ]
});

const tripSavedText = (trip) => [
  '✅ <b>ട്രിപ്പ് ചേർത്തു!</b>',
  `${escapeHtml(trip.clientName)} · ${money(trip.tripRate)} · ${trip.ownerTakeHome < 0 ? `നഷ്ടം ${money(-trip.ownerTakeHome)}` : `ലാഭം ${money(trip.ownerTakeHome)}`}`,
  `തെറ്റിപ്പോയെങ്കിൽ ${UNDO_MINUTES} മിനിറ്റിനുള്ളിൽ "പിൻവലിക്കുക" അമർത്താം.`
].join('\n');

/** [sharedBetween]: the number of vehicles a can was split between. */
const expenseSavedText = (expense, { total = expense.amount, sharedBetween = 0 } = {}) => [
  '✅ <b>ചെലവ് ചേർത്തു!</b>',
  `${CATEGORIES[expense.category]} · ${money(total)}` +
    (sharedBetween > 1 ? ` · ${sharedBetween} വാഹനങ്ങൾക്ക് വീതിച്ചു` : ''),
  `തെറ്റിപ്പോയെങ്കിൽ ${UNDO_MINUTES} മിനിറ്റിനുള്ളിൽ "പിൻവലിക്കുക" അമർത്താം.`
].join('\n');

const UNDONE_TRIP = '↩️ ശരി, ആ ട്രിപ്പ് പിൻവലിച്ചു. കണക്കിൽ ഇനി അതില്ല.';
const UNDONE_EXPENSE = '↩️ ശരി, ആ ചെലവ് പിൻവലിച്ചു. കണക്കിൽ ഇനി അതില്ല.';
const UNDO_TOO_LATE = `${UNDO_MINUTES} മിനിറ്റ് കഴിഞ്ഞു. "📋 അടുത്തിടെ"-ൽ തുറന്ന് നീക്കം ചെയ്യാം.`;

const CANCELLED = 'ശരി, റദ്ദാക്കി. ഒന്നും ചേർത്തിട്ടില്ല 👍';
const STALE = 'ഈ ബട്ടൺ പഴയതാണ്. വീണ്ടും തുടങ്ങാൻ "hi" അയച്ചാൽ മതി.';
const PRESS_A_BUTTON = 'മുകളിലെ മെസ്സേജിലെ ബട്ടണുകളിൽ ഒന്ന് അമർത്തൂ 👆 (നിർത്താൻ "❌ റദ്ദാക്കുക")';
const NOT_A_NUMBER = 'അത് ഒരു സംഖ്യ ആയി മനസ്സിലായില്ല. അക്കങ്ങൾ മാത്രം അയക്കൂ, ഉദാ: <b>12345</b>';
const SAVE_FAILED = 'ക്ഷമിക്കണം, സേവ് ചെയ്യാനായില്ല. ഒന്നുകൂടി "സേവ് ചെയ്യുക" അമർത്താമോ?';

// ------------------------------------------------------------------- lists

const PAGE = 10;

/** Two lines: number, who and the amount; then when and the detail. */
function tripListLine(trip, n, { owedMark = false, today = businessNow() } = {}) {
  const kind = TYPE_WORDS[trip.tripType] || '';
  const who = trip.driverName ? ` · ${escapeHtml(trip.driverName)}` : '';
  const owed = owedMark && !trip.driverSalaryPaid ? ' ⏳' : '';
  return `<b>${n}.</b> ${escapeHtml(trip.clientName)} → <b>${money(trip.tripRate)}</b>${owed}\n` +
    `${dayWord(new Date(trip.tripDate), today)} · ${kind}${who}`;
}

function expenseListLine(expense, n, today = businessNow()) {
  const vehicle = expense.vehicleId?.vehicleNumber
    ? escapeHtml(vehicleName(expense.vehicleId))
    : 'ഒരു വാഹനത്തിനുമല്ല';
  return `<b>${n}.</b> ${CATEGORY_ICONS[expense.category] || ''} ${CATEGORIES[expense.category] || ''} → <b>${money(expense.amount)}</b>\n` +
    `${dayWord(new Date(expense.expenseDate), today)} · ${vehicle}`;
}

/** Number buttons opening each listed item, five to a row. */
const openButtons = (list, what, from = 1) =>
  rows(list.map((item, i) => button(String(from + i), `o:${what}:${item._id}`)), 5);

const OPEN_HINT = hint('വിശദമായി കാണാനും നീക്കം ചെയ്യാനും നമ്പർ അമർത്തൂ.');

function recentTrips(trips, page, hasMore) {
  if (trips.length === 0 && page === 0) {
    return {
      text: '📋 ഇതുവരെ ട്രിപ്പുകൾ ഒന്നും ചേർത്തിട്ടില്ല.',
      keyboard: { inline_keyboard: [[button('🧾 ചെലവുകൾ കാണുക', 'r:e:0')]] }
    };
  }
  const from = page * PAGE + 1;
  const nav = [];
  if (page > 0) nav.push(button('◀️ പുതിയവ', `r:t:${page - 1}`));
  if (hasMore) nav.push(button('പഴയവ ▶️', `r:t:${page + 1}`));
  return {
    text: [
      `📋 <b>അടുത്തിടെയുള്ള ട്രിപ്പുകൾ</b>${page > 0 ? ` (${from}–${from + trips.length - 1})` : ''}`,
      quote([items(trips.map((t, i) => tripListLine(t, from + i)))]),
      OPEN_HINT
    ].join('\n'),
    keyboard: {
      inline_keyboard: [
        ...openButtons(trips, 't', from),
        ...(nav.length ? [nav] : []),
        [button('🧾 ചെലവുകൾ കാണുക', 'r:e:0')]
      ]
    }
  };
}

function recentExpenses(expenses, page, hasMore) {
  if (expenses.length === 0 && page === 0) {
    return {
      text: '🧾 ഇതുവരെ ചെലവുകൾ ഒന്നും ചേർത്തിട്ടില്ല.',
      keyboard: { inline_keyboard: [[button('📋 ട്രിപ്പുകൾ കാണുക', 'r:t:0')]] }
    };
  }
  const from = page * PAGE + 1;
  const nav = [];
  if (page > 0) nav.push(button('◀️ പുതിയവ', `r:e:${page - 1}`));
  if (hasMore) nav.push(button('പഴയവ ▶️', `r:e:${page + 1}`));
  return {
    text: [
      `🧾 <b>അടുത്തിടെയുള്ള ചെലവുകൾ</b>${page > 0 ? ` (${from}–${from + expenses.length - 1})` : ''}`,
      quote([items(expenses.map((e, i) => expenseListLine(e, from + i)))]),
      OPEN_HINT
    ].join('\n'),
    keyboard: {
      inline_keyboard: [
        ...openButtons(expenses, 'e', from),
        ...(nav.length ? [nav] : []),
        [button('📊 മാസത്തെ ചെലവ് കണക്ക്', 'm:expenses'), button('📋 ട്രിപ്പുകൾ കാണുക', 'r:t:0')]
      ]
    }
  };
}

function searchResults(query, trips, expenses, { moreTrips = false } = {}) {
  if (trips.length === 0 && expenses.length === 0) {
    return {
      text: `🔎 "<b>${escapeHtml(query)}</b>" എന്ന് ഒന്നും കണ്ടില്ല.\n\n${hint('വേറൊരു വാക്ക് വെച്ച് നോക്കാമോ?')}`,
      keyboard: { inline_keyboard: [[button('🔎 വീണ്ടും തിരയുക', 'm:search')]] }
    };
  }
  const lines = [`🔎 <b>"${escapeHtml(query)}"</b>`, ''];
  if (trips.length) {
    lines.push(`🚕 <b>ട്രിപ്പുകൾ</b>${moreTrips ? ` (പുതിയ ${trips.length} എണ്ണം)` : ''}`);
    lines.push(quote([items(trips.map((t, i) => tripListLine(t, i + 1)))]));
  }
  if (expenses.length) {
    lines.push('🧾 <b>ചെലവുകൾ</b>');
    lines.push(quote([items(expenses.map((e, i) => expenseListLine(e, trips.length + i + 1)))]));
  }
  lines.push(hint('വിശദമായി കാണാൻ നമ്പർ അമർത്തൂ.'));
  if (moreTrips) lines.push(hint('ഇനിയും ഉണ്ട്; കൂടുതൽ കൃത്യമായി തിരഞ്ഞാൽ കുറച്ചുകൂടി ചുരുങ്ങും.'));
  return {
    text: lines.join('\n'),
    keyboard: {
      inline_keyboard: [
        ...openButtons(trips, 't', 1),
        ...openButtons(expenses, 'e', trips.length + 1)
      ]
    }
  };
}

// ----------------------------------------------------------------- details

function tripDetails(trip, { driverPhone = null } = {}) {
  const contractName = trip.contractId?.contractName;
  const title = `${TYPE_WORDS[trip.tripType] || 'ട്രിപ്പ്'}${contractName ? ` · ${escapeHtml(contractName)}` : ''}`;

  const figures = [];
  if (trip.fareBeforeDiscount) {
    figures.push(`💵 നിരക്ക്: ${money(trip.fareBeforeDiscount)}`);
    figures.push(`🏷️ കിഴിവ് ${km(trip.discountPercent)}%: −${money(trip.fareBeforeDiscount - trip.tripRate)}`);
    figures.push(`💵 വാങ്ങിയത്: <b>${money(trip.tripRate)}</b>`);
  } else {
    figures.push(`💵 നിരക്ക്: <b>${money(trip.tripRate)}</b>`);
  }
  figures.push(`🧑‍✈️ ഡ്രൈവർ ശമ്പളം: ${money(trip.driverSalary)} · ${trip.driverSalaryPaid ? 'കൊടുത്തു ✅' : 'കൊടുക്കാനുണ്ട് ⏳'}`);
  if (trip.excessCost > 0) figures.push(`⛽ അധിക ${km(trip.excessKm)} കി.മീ: ${money(trip.excessCost)} ചെലവ്`);
  figures.push('', resultLine(trip.ownerTakeHome));

  const lines = [
    `🚕 <b>${title}</b>`,
    hint(dayWordFull(new Date(trip.tripDate), businessNow())),
    '',
    quote([
      `🚗 ${escapeHtml((trip.vehicleId && vehicleName(trip.vehicleId)) || 'വാഹനം കാണുന്നില്ല')}`,
      `👤 ${escapeHtml(trip.clientName)}${trip.clientMobile ? ` · ${phoneText(trip.clientMobile)}` : ''}`,
      `🧑‍✈️ ${escapeHtml(trip.driverName)}${driverPhone ? ` · ${phoneText(driverPhone)}` : ''}`,
      trip.fromPlace || trip.toPlace
        ? `📍 ${escapeHtml(routeText(trip.fromPlace || '?', trip.toPlace || '?'))}`
        : null,
      trip.distance
        ? (trip.startKm != null && trip.endKm != null
          ? `📏 ${km(trip.startKm)} → ${km(trip.endKm)} (${km(trip.distance)} കി.മീ)`
          : `📏 ${km(trip.distance)} കി.മീ`)
        : null
    ]),
    quote(figures),
    ...(trip.notes ? [`📝 ${escapeHtml(trip.notes)}`] : [])
  ];

  const contact = [
    waButton(`💬 ${trip.clientName}`, trip.clientMobile),
    waButton(`💬 ${trip.driverName}`, driverPhone)
  ].filter(Boolean);
  return {
    text: lines.join('\n'),
    keyboard: {
      inline_keyboard: [
        ...(contact.length ? [contact] : []),
        ...(trip.tripType === 'savari' ? [savariBillRow(trip._id)] : []),
        [button('🗑️ നീക്കം ചെയ്യുക', `dl:t:${trip._id}`)]
      ]
    }
  };
}

function expenseDetails(expense) {
  const lines = [
    `${CATEGORY_ICONS[expense.category] || '🧾'} <b>${CATEGORIES[expense.category] || 'ചെലവ്'}: ${money(expense.amount)}</b>`,
    hint(dayWordFull(new Date(expense.expenseDate), businessNow())),
    '',
    quote([
      `🚗 ${expense.vehicleId?.vehicleNumber ? escapeHtml(vehicleName(expense.vehicleId)) : 'ഒരു വാഹനത്തിനുമല്ല'}`,
      expense.quantity ? `⛽ ${km(expense.quantity)} ലിറ്റർ (ലിറ്ററിന് ${money(expense.amount / expense.quantity)})` : null,
      expense.odometer ? `🔢 മീറ്റർ: ${km(expense.odometer)} കി.മീ` : null,
      expense.notes ? `📝 ${escapeHtml(expense.notes)}` : null
    ])
  ];
  return {
    text: lines.join('\n'),
    keyboard: { inline_keyboard: [[button('🗑️ നീക്കം ചെയ്യുക', `dl:e:${expense._id}`)]] }
  };
}

/** [group]: the other shares of the same can, when it was split. */
function deleteQuestion(what, item, { group = null } = {}) {
  const lines = [what === 't'
    ? `🗑️ <b>${escapeHtml(item.clientName)}</b>-ന്റെ ${shortDate(new Date(item.tripDate), businessNow())}-ലെ ട്രിപ്പ് (${money(item.tripRate)}) നീക്കം ചെയ്യട്ടെ?`
    : group && group.count > 1
      ? `🗑️ ${shortDate(new Date(item.expenseDate), businessNow())}-ലെ കാനിലെ ഇന്ധനം (ആകെ ${money(group.total)}) നീക്കം ചെയ്യട്ടെ?\n` +
        `ഇത് ${group.count} വാഹനങ്ങൾക്ക് വീതിച്ചതാണ്; എല്ലാ ഭാഗങ്ങളും ഒരുമിച്ച് പോകും.`
      : `🗑️ ${shortDate(new Date(item.expenseDate), businessNow())}-ലെ ${CATEGORIES[item.category] || ''} ചെലവ് (${money(item.amount)}) നീക്കം ചെയ്യട്ടെ?`];
  if (what === 't' && item.driverSalaryPaid) {
    lines.push(`⚠️ ഇതിന്റെ ഡ്രൈവർ ശമ്പളം (${money(item.driverSalary)}) കൊടുത്തതായി രേഖയുണ്ട്. നീക്കം ചെയ്താൽ ആ രേഖയും പോകും.`);
  }
  lines.push('ഇത് തിരിച്ചെടുക്കാൻ പറ്റില്ല.');
  return {
    text: lines.join('\n'),
    keyboard: {
      inline_keyboard: [[
        button('🗑️ അതെ, നീക്കം ചെയ്യുക', `dy:${what}:${item._id}`),
        button('വേണ്ട', 'dn')
      ]]
    }
  };
}

const DELETED_TRIP = '🗑️ ആ ട്രിപ്പ് നീക്കം ചെയ്തു.';
const DELETED_EXPENSE = '🗑️ ആ ചെലവ് നീക്കം ചെയ്തു.';
const NOT_DELETED = 'ശരി, ഒന്നും നീക്കം ചെയ്തില്ല 👍';
const GONE_TRIP = 'ഈ ട്രിപ്പ് ഇപ്പോൾ കണക്കിൽ ഇല്ല (നേരത്തെ നീക്കം ചെയ്തതാവാം).';
const GONE_EXPENSE = 'ഈ ചെലവ് ഇപ്പോൾ കണക്കിൽ ഇല്ല (നേരത്തെ നീക്കം ചെയ്തതാവാം).';

// -------------------------------------------------------------------- bill

const billContractPrompt = (contracts) => contracts.length === 0
  ? { text: 'ആപ്പിൽ കരാറുകൾ ഒന്നും ചേർത്തിട്ടില്ല.', keyboard: null }
  : {
    text: '📄 ഏത് കരാറിന്റെ <b>ബിൽ</b> വേണം?',
    keyboard: { inline_keyboard: contracts.map((c) => [button(c.contractName, `b:${c._id}`)]) }
  };

/** This month and the three before it, newest first. */
function recentMonths(today, count = 4) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(today.getFullYear(), today.getMonth() - i, 1);
    out.push({ year: d.getFullYear(), month: d.getMonth() + 1 });
  }
  return out;
}

const ym = ({ year, month }) => `${year}${String(month).padStart(2, '0')}`;

const billMonthPrompt = (contract, today) => ({
  text: `📄 <b>${escapeHtml(contract.contractName)}</b>: ഏത് മാസത്തെ ബിൽ?`,
  keyboard: {
    inline_keyboard: rows(recentMonths(today).map((m, i) =>
      button(i === 0 ? `${MONTHS[m.month - 1]} (ഇതുവരെ)` : monthYear(m.year, m.month), `b:${contract._id}:${ym(m)}`)), 2)
  }
});

const billLanguagePrompt = (contract, year, month) => ({
  text: `📄 <b>${escapeHtml(contract.contractName)}</b> · ${monthYear(year, month)}\nബിൽ ഏത് ഭാഷയിൽ?`,
  keyboard: {
    inline_keyboard: [[
      button('മലയാളം', `b:${contract._id}:${year}${String(month).padStart(2, '0')}:ml`),
      button('English', `b:${contract._id}:${year}${String(month).padStart(2, '0')}:en`)
    ]]
  }
});

const billMaking = (contractName, year, month) =>
  `📄 <b>${escapeHtml(contractName)}</b> · ${monthYear(year, month)} ബിൽ ഉണ്ടാക്കുന്നു... ⏳`;
const billNoTrips = (contractName, year, month) =>
  `${monthYear(year, month)}-ൽ <b>${escapeHtml(contractName)}</b> കരാറിൽ ട്രിപ്പുകൾ ഒന്നുമില്ല. അതുകൊണ്ട് ബിൽ ഇല്ല.`;
const billSent = (contractName, year, month) =>
  `📄 <b>${escapeHtml(contractName)}</b> · ${monthYear(year, month)} ബിൽ താഴെ 👇`;

// ---------------------------------------------------- the month's expenses

/** A share as a ten-step bar: "▓▓▓▓▓▓░░░░" for 58%. */
function shareBar(fraction) {
  const filled = Math.max(0, Math.min(10, Math.round(fraction * 10)));
  return '▓'.repeat(filled) + '░'.repeat(10 - filled);
}

/**
 * A month's expenses, read at a glance: the total first and how it compares
 * with last month (up to the same day while the month is running), then
 * each category with its share as a bar, largest first. The same money by
 * vehicle is folded below: shown as a second list it read as more money.
 * [summary]: { year, month, isCurrent, total, count, categories: [{ category,
 * amount, count, litres, litreAmount }], vehicles: [{ vehicleNumber, amount }],
 * driverSalary, previousTotal, previousIsToDate }. [canGoBack]: an earlier
 * month exists to show.
 */
function expenseMonthText(summary, { canGoBack = true } = {}) {
  const { year, month, isCurrent } = summary;
  const previous = new Date(year, month - 2, 1);
  const lines = [`🧾 <b>ചെലവുകൾ · ${monthYear(year, month)}</b>${isCurrent ? ' (ഇതുവരെ)' : ''}`, ''];

  const when = summary.previousIsToDate ? 'കഴിഞ്ഞ മാസം ഇതേ ദിവസം വരെ' : 'കഴിഞ്ഞ മാസം';
  const arrow = summary.total > summary.previousTotal ? ' ▲' : summary.total < summary.previousTotal ? ' ▼' : '';

  if (summary.count === 0) {
    lines.push(isCurrent ? 'ഈ മാസം ചെലവുകൾ ഒന്നും ചേർത്തിട്ടില്ല.' : 'ആ മാസം ചെലവുകൾ ഒന്നും ചേർത്തിട്ടില്ല.');
    lines.push(hint(`${when}: ${money(summary.previousTotal)}`));
  } else {
    lines.push(
      `<b>ആകെ ${money(summary.total)}</b>`,
      hint(`${summary.count} ചെലവ് · ${when}: ${money(summary.previousTotal)}${arrow}`),
      '',
      quote([items(summary.categories.map((c) => {
        const share = summary.total > 0 ? c.amount / summary.total : 0;
        const fuel = c.category === 'fuel' && c.litres > 0
          ? ` · ${km(c.litres)} ലി, ലിറ്ററിന് ${money(c.litreAmount / c.litres)}`
          : '';
        return `${CATEGORY_ICONS[c.category] || '🧾'} ${CATEGORIES[c.category] || c.category}: <b>${money(c.amount)}</b>${fuel}\n` +
          `${shareBar(share)} ${Math.round(share * 100)}%`;
      }))]),
      // The same money by vehicle, folded: vehicles first, largest first;
      // the business's own costs last.
      '🚗 <b>വാഹനം തിരിച്ച്</b>',
      quote([...summary.vehicles]
        .sort((a, b) => (a.vehicleNumber ? 0 : 1) - (b.vehicleNumber ? 0 : 1))
        .map((v) => (v.vehicleNumber
          ? `${escapeHtml(v.vehicleNumber)}: ${money(v.amount)}`
          : `🏢 ഒരു വാഹനത്തിനുമല്ല: ${money(v.amount)}`)), { fold: summary.vehicles.length > 2 })
    );
  }

  if (summary.driverSalary > 0) {
    lines.push(hint(`ഇതിന് പുറമേ ഡ്രൈവർ ശമ്പളം: ${money(summary.driverSalary)}`));
  }

  const nav = [];
  if (canGoBack) {
    nav.push(button(`◀️ ${MONTHS[previous.getMonth()]}`, `x:${ym({ year: previous.getFullYear(), month: previous.getMonth() + 1 })}`));
  }
  if (!isCurrent) {
    const next = new Date(year, month, 1);
    nav.push(button(`${MONTHS[next.getMonth()]} ▶️`, `x:${ym({ year: next.getFullYear(), month: next.getMonth() + 1 })}`));
  }
  return {
    text: lines.join('\n'),
    keyboard: {
      inline_keyboard: [
        ...(nav.length ? [nav] : []),
        [button('📋 ചെലവുകളുടെ ലിസ്റ്റ്', 'r:e:0'), button('➕ ചെലവ് ചേർക്കുക', 'm:expense')]
      ]
    }
  };
}

// ------------------------------------------------------------------ driver

const driverPickPrompt = (drivers) => drivers.length === 0
  ? { text: 'ആപ്പിൽ ഡ്രൈവർമാരെ ഒന്നും ചേർത്തിട്ടില്ല.', keyboard: null }
  : {
    text: '🧑‍✈️ ഏത് ഡ്രൈവറുടെ കണക്ക് വേണം?',
    keyboard: { inline_keyboard: rows(drivers.map((d) => button(d.name, `d:${d._id}`)), 2) }
  };

/**
 * A driver at a glance: what he is owed first, then this month against last
 * month (lifetime totals told nothing to act on), and when he last drove.
 */
function driverSummaryText(driver, { thisMonth, lastMonth, unpaid, allTime }, today) {
  const previous = new Date(today.getFullYear(), today.getMonth() - 1, 1);
  const month = (name, t) => `📅 ${name}: ${t.tripCount} ട്രിപ്പ് · ശമ്പളം ${money(t.salary)}`;
  const lines = [
    `🧑‍✈️ <b>${escapeHtml(driver.name)}</b>${driver.phone ? ` · ${phoneText(driver.phone)}` : ''}`,
    // Other numbers, each a tap to call; WhatsApp below uses the main one.
    ...(driver.otherPhones || []).filter(Boolean).map((p) => `📞 ${phoneText(p)}`),
    '',
    unpaid.salary > 0
      ? `⏳ <b>കൊടുക്കാനുണ്ട്: ${money(unpaid.salary)}</b>\n${hint(`${unpaid.tripCount} ട്രിപ്പിന്റേത്`)}`
      : '✅ കൊടുക്കാൻ ബാക്കി ഒന്നുമില്ല',
    '',
    quote([
      month(`${MONTHS[today.getMonth()]} (ഇതുവരെ)`, thisMonth),
      lastMonth ? month(MONTHS[previous.getMonth()], lastMonth) : null,
      allTime.lastTripDate ? `🕒 അവസാന ട്രിപ്പ്: ${dayWord(new Date(allTime.lastTripDate), today)}` : null
    ])
  ];

  const wa = waButton('💬 WhatsApp', driver.phone);
  // The month's statement to hand the driver, for each month with trips.
  const pdfs = [
    thisMonth.tripCount > 0
      ? statementPdfButton(driver._id, today.getFullYear(), today.getMonth() + 1, `📄 ${MONTHS[today.getMonth()]} PDF`)
      : null,
    lastMonth?.tripCount > 0
      ? statementPdfButton(driver._id, previous.getFullYear(), previous.getMonth() + 1, `📄 ${MONTHS[previous.getMonth()]} PDF`)
      : null
  ].filter(Boolean);
  return {
    text: lines.join('\n'),
    keyboard: {
      inline_keyboard: [
        [button('📋 അവസാന 10 ട്രിപ്പ്', `d:${driver._id}:t`), ...(wa ? [wa] : [])],
        ...(pdfs.length ? [pdfs] : []),
        ...(unpaid.salary > 0 ? [[button(`✅ ${money(unpaid.salary)} കൊടുത്തു എന്ന് ചേർക്കുക`, `d:${driver._id}:p`)]] : [])
      ]
    }
  };
}

function driverTrips(driver, trips) {
  if (trips.length === 0) {
    return { text: `${escapeHtml(driver.name)}-ന്റെ ട്രിപ്പുകൾ ഒന്നുമില്ല.`, keyboard: null };
  }
  return {
    text: [
      `📋 <b>${escapeHtml(driver.name)}</b>-ന്റെ അവസാന ട്രിപ്പുകൾ`,
      quote([items(trips.map((t, i) => tripListLine(t, i + 1, { owedMark: true })))]),
      hint('⏳ = ശമ്പളം കൊടുക്കാനുണ്ട്. വിശദമായി കാണാൻ നമ്പർ അമർത്തൂ.')
    ].join('\n'),
    keyboard: { inline_keyboard: openButtons(trips, 't', 1) }
  };
}

// ----------------------------------------------------------------- parsing

/** What a button press means; null for data that isn't ours. */
function parseCallback(data) {
  const parts = String(data || '').split(':');
  const [head] = parts;
  if (head === 'f' && parts.length >= 3 && /^[a-f0-9]{8}$/.test(parts[1])) {
    return { kind: 'flow', nonce: parts[1], action: parts[2], arg: parts[3] ?? null };
  }
  if (head === 'm' && parts.length === 2 && MENU_ITEMS.some(([, item]) => item === parts[1])) {
    return { kind: 'menu', item: parts[1] };
  }
  const what = parts[1];
  const isWhat = what === 't' || what === 'e';
  if (['o', 'dl', 'dy', 'u'].includes(head) && parts.length === 3 && isWhat && ID.test(parts[2])) {
    return { kind: { o: 'open', dl: 'deleteAsk', dy: 'delete', u: 'undo' }[head], what, id: parts[2] };
  }
  if (head === 'dn' && parts.length === 1) return { kind: 'deleteNo' };
  if (head === 'r' && parts.length === 3 && isWhat && /^\d{1,3}$/.test(parts[2])) {
    return { kind: 'recent', what, page: Number(parts[2]) };
  }
  if (head === 'b' && parts.length >= 2 && parts.length <= 4 && ID.test(parts[1])) {
    const out = { kind: 'bill', contractId: parts[1], year: null, month: null, lang: null };
    if (parts.length >= 3) {
      if (!/^\d{6}$/.test(parts[2])) return null;
      out.year = Number(parts[2].slice(0, 4));
      out.month = Number(parts[2].slice(4));
      if (out.month < 1 || out.month > 12) return null;
    }
    if (parts.length === 4) {
      if (!['ml', 'en'].includes(parts[3])) return null;
      out.lang = parts[3];
    }
    return out;
  }
  if (head === 'x' && parts.length === 2 && /^\d{6}$/.test(parts[1])) {
    const year = Number(parts[1].slice(0, 4));
    const month = Number(parts[1].slice(4));
    if (month < 1 || month > 12 || year < 2020) return null;
    return { kind: 'expenses', year, month };
  }
  if (head === 'sb' && parts.length === 3 && ID.test(parts[1]) && ['ml', 'en'].includes(parts[2])) {
    return { kind: 'savariBill', tripId: parts[1], lang: parts[2] };
  }
  if (head === 'dp' && parts.length === 3 && ID.test(parts[1]) && /^\d{6}$/.test(parts[2])) {
    const year = Number(parts[2].slice(0, 4));
    const month = Number(parts[2].slice(4));
    if (month < 1 || month > 12 || year < 2020) return null;
    return { kind: 'driverPdf', driverId: parts[1], year, month };
  }
  if (head === 'd' && parts.length >= 2 && parts.length <= 3 && ID.test(parts[1])) {
    const action = parts[2] ?? 's';
    if (!['s', 't', 'p'].includes(action)) return null;
    return { kind: 'driver', driverId: parts[1], action };
  }
  return null;
}

module.exports = {
  CATEGORIES,
  TYPE_WORDS,
  UNDO_MINUTES,
  PAGE,
  km,
  phoneText,
  parseNumber,
  parseEntryDate,
  isSkipWord,
  greetingText,
  MENU_TEXT,
  menuKeyboard,
  tripTypePrompt,
  contractPrompt,
  noContractsPrompt,
  vehiclePrompt,
  sharePrompt,
  splitShares,
  shareNote,
  vehicleLabel,
  NO_VEHICLES,
  driverPrompt,
  newDriverNamePrompt,
  newDriverPhonePrompt,
  datePrompt,
  dateTextPrompt,
  startKmPrompt,
  endKmPrompt,
  fromPlacePrompt,
  toPlacePrompt,
  routeText,
  clientNamePrompt,
  clientPhonePrompt,
  farePrompt,
  discountPrompt,
  discountTextPrompt,
  salaryPrompt,
  notePrompt,
  categoryPrompt,
  amountPrompt,
  litresPrompt,
  odometerPrompt,
  searchPrompt,
  answered,
  tripSummary,
  expenseSummary,
  undoKeyboard,
  savariBillRow,
  statementPdfButton,
  tripSavedText,
  expenseSavedText,
  UNDONE_TRIP,
  UNDONE_EXPENSE,
  UNDO_TOO_LATE,
  CANCELLED,
  STALE,
  PRESS_A_BUTTON,
  NOT_A_NUMBER,
  SAVE_FAILED,
  recentTrips,
  recentExpenses,
  searchResults,
  tripDetails,
  expenseDetails,
  deleteQuestion,
  DELETED_TRIP,
  DELETED_EXPENSE,
  NOT_DELETED,
  GONE_TRIP,
  GONE_EXPENSE,
  billContractPrompt,
  billMonthPrompt,
  billLanguagePrompt,
  billMaking,
  billNoTrips,
  billSent,
  recentMonths,
  expenseMonthText,
  driverPickPrompt,
  driverSummaryText,
  driverTrips,
  parseCallback
};
