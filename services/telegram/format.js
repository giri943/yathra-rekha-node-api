// What the Telegram bot says, in Malayalam. Pure functions only (no database,
// no network), so the wording and the schedule can be tested on their own.
//
// Dates: stored dates and businessNow() both carry Kerala's wall clock in
// their LOCAL fields (see utils/clock.js), so everything here reads
// getFullYear()/getMonth()/getDate()/getHours(), never the UTC ones.

const { vehicleLabel } = require('../../utils/vehicleName');

const MONTHS = [
  'ജനുവരി', 'ഫെബ്രുവരി', 'മാർച്ച്', 'ഏപ്രിൽ', 'മെയ്', 'ജൂൺ',
  'ജൂലൈ', 'ഓഗസ്റ്റ്', 'സെപ്റ്റംബർ', 'ഒക്ടോബർ', 'നവംബർ', 'ഡിസംബർ'
];

const DOCUMENTS = {
  insuranceExpiry: 'ഇൻഷുറൻസ്',
  taxDate: 'ടാക്സ്',
  testDate: 'ടെസ്റ്റ്',
  pollutionDate: 'പൊള്യൂഷൻ'
};

/**
 * The reply-keyboard buttons, always at the bottom of the chat: only the
 * daily things, as four big buttons. Everything else is in the menu.
 */
const BUTTONS = {
  addTrip: '➕ ട്രിപ്പ്',
  addExpense: '➕ ചെലവ്',
  month: '📊 ഈ മാസം',
  menu: '☰ മെനു'
};

/**
 * The nine buttons of the old keyboard, by the menu item each opened. A phone
 * keeps showing an old keyboard until the bot sends a new one, so a tap on
 * one still works (and brings the new keyboard).
 */
const OLD_BUTTONS = {
  '🔎 തിരയുക': 'search',
  'ഈ മാസം': 'month',
  'ശമ്പളം ബാക്കി': 'salary',
  'രേഖകൾ': 'documents',
  '📋 അടുത്തിടെ': 'recent',
  '📄 ബിൽ': 'bill',
  '👤 ഡ്രൈവർ': 'driver'
};

const QUICK_KEYBOARD = {
  keyboard: [
    [{ text: BUTTONS.addTrip }, { text: BUTTONS.addExpense }],
    [{ text: BUTTONS.month }, { text: BUTTONS.menu }]
  ],
  resize_keyboard: true,
  is_persistent: true,
  input_field_placeholder: 'ബട്ടൺ അമർത്തൂ, അല്ലെങ്കിൽ hi അയക്കൂ'
};

/** Words that ask for the menu: "hi" starts over, even mid-entry. */
const MENU_WORDS = /^(hi+|hello|helo|hai|hey|ഹായ്|ഹലോ|നമസ്കാരം|menu|മെനു|☰ മെനു|\/menu)[\s!.,🙏👋]*$/iu;
const isMenuWord = (text) => MENU_WORDS.test(String(text || '').trim());

/** Sent once with the new keyboard, after a tap on an old button. */
const KEYBOARD_CHANGED = [
  '👇 താഴെയുള്ള ബട്ടണുകൾ ലളിതമാക്കി: ട്രിപ്പ്, ചെലവ്, ഈ മാസം.',
  'ബാക്കിയെല്ലാം (ശമ്പളം, രേഖകൾ, ബിൽ, ഡ്രൈവർ, തിരയൽ…) <b>☰ മെനു</b>-വിൽ ഉണ്ട്.'
].join('\n');

/** Most trips listed in one salary message; Telegram caps a message at 4096. */
const MAX_TRIP_LINES = 20;

const pad = (n) => String(n).padStart(2, '0');

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

/** ₹1,23,456: whole rupees, Indian grouping, as in the app. */
function money(amount) {
  const value = Math.round(Number(amount) || 0);
  const sign = value < 0 ? '-' : '';
  return `${sign}₹${Math.abs(value).toLocaleString('en-IN')}`;
}

// ------------------------------------------------------------------ layout
//
// Long messages share one shape: a bold title, an italic line saying what it
// is about, then sections, each a heading over a quote block (Telegram draws
// it as a shaded card with a bar). Lists put each item on two lines with a
// blank line between items; very long lists fold ("expandable"), showing a
// few lines and a "show more". Hints go last, in italic.

/** A shaded card. Empty parts are dropped; a run of blank lines becomes one. */
function quote(lines, { fold = false } = {}) {
  const body = lines
    .filter((l) => l !== null && l !== undefined)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return fold ? `<blockquote expandable>${body}</blockquote>` : `<blockquote>${body}</blockquote>`;
}

/** Items of two lines each, a blank line between them. */
const items = (list) => list.join('\n\n');

const hint = (text) => `<i>${text}</i>`;

const date = (d) => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
const dayMonth = (d) => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`;
const monthYear = (year, month) => `${MONTHS[month - 1]} ${year}`;

// ------------------------------------------------------------ dates, said
//
// Dates are written the way he says them, not as numbers: "ഇന്ന്",
// "ഇന്നലെ", the weekday within the week, "12 നവം" within the year, and the
// year only when it is another year. "01/10" could be 1 October or 10
// January; "1 ഒക്ടോ" cannot. Typed-in examples ("17/11/2027") stay numeric:
// that is how he types them.

const MONTHS_SHORT = [
  'ജനു', 'ഫെബ്രു', 'മാർച്ച്', 'ഏപ്രിൽ', 'മേയ്', 'ജൂൺ',
  'ജൂലൈ', 'ഓഗ', 'സെപ്റ്റ', 'ഒക്ടോ', 'നവം', 'ഡിസം'
];
const WEEKDAYS = ['ഞായർ', 'തിങ്കൾ', 'ചൊവ്വ', 'ബുധൻ', 'വ്യാഴം', 'വെള്ളി', 'ശനി'];

/** "12 നവം"; "12 നവം 2025" when not [today]'s year. */
function shortDate(d, today) {
  const sameYear = today && d.getFullYear() === today.getFullYear();
  return `${d.getDate()} ${MONTHS_SHORT[d.getMonth()]}${sameYear ? '' : ` ${d.getFullYear()}`}`;
}

/**
 * A day as said: "ഇന്ന്", "ഇന്നലെ", "നാളെ", the weekday for the rest of
 * the week gone by, else [shortDate].
 */
function dayWord(d, today) {
  const days = daysBetween(d, today); // past: positive
  if (days === 0) return 'ഇന്ന്';
  if (days === 1) return 'ഇന്നലെ';
  if (days === -1) return 'നാളെ';
  if (days > 1 && days < 7) return WEEKDAYS[d.getDay()];
  return shortDate(d, today);
}

/** [dayWord] with the date beside the relative word: "ഇന്ന്, 12 ഡിസം". */
function dayWordFull(d, today) {
  const word = dayWord(d, today);
  const plain = shortDate(d, today);
  return word === plain ? plain : `${word}, ${plain}`;
}

/** First to last day of a run of trips: "ഇന്ന്", "3 – 12 നവം", "28 ഒക്ടോ – ഇന്ന്". */
function dayRange(first, last, today) {
  if (daysBetween(first, last) === 0) return dayWord(first, today);
  const a = dayWord(first, today);
  const b = dayWord(last, today);
  // "3 – 12 നവം" when both are plain dates in one month.
  const sameMonth = first.getMonth() === last.getMonth() && first.getFullYear() === last.getFullYear();
  if (sameMonth && a === shortDate(first, today) && b === shortDate(last, today)) {
    return `${first.getDate()} – ${b}`;
  }
  return `${a} – ${b}`;
}

/** The last four characters of a registration: "…1234", for short buttons. */
const plateTail = (vehicleNumber) => {
  const plain = String(vehicleNumber || '').replace(/[^A-Za-z0-9]/g, '');
  return plain.length > 4 ? `…${plain.slice(-4)}` : plain;
};

function time(d) {
  const hours = d.getHours();
  return `${hours % 12 || 12}:${pad(d.getMinutes())} ${hours < 12 ? 'AM' : 'PM'}`;
}

const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const monthKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;

/** Whole calendar days from [today] to [target]; negative once past. */
function daysBetween(today, target) {
  const a = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const b = Date.UTC(target.getFullYear(), target.getMonth(), target.getDate());
  return Math.round((b - a) / 86400000);
}

// ---------------------------------------------------------------- schedule

/** When the evening summary goes: 8:30 PM, after the day's trips are in. */
const EVENING_MINUTES = 20 * 60 + 30;

/**
 * Which scheduled messages are due at [now] (Kerala time), given what was
 * already sent: documents and the monthly report from 9 AM, salary from
 * 7 PM, the evening summary from 8:30 PM; each once a day (the report once
 * a month).
 */
function dueJobs(now, settings) {
  const sent = settings.sent || {};
  const today = dayKey(now);
  const jobs = [];
  if (settings.documents !== false && now.getHours() >= 9 && sent.documents !== today) {
    jobs.push({ job: 'documents', key: today });
  }
  if (settings.monthly !== false && now.getDate() === 1 && now.getHours() >= 9 &&
      sent.monthly !== monthKey(now)) {
    jobs.push({ job: 'monthly', key: monthKey(now) });
  }
  if (settings.salary !== false && now.getHours() >= 19 && sent.salary !== today) {
    jobs.push({ job: 'salary', key: today });
  }
  const minutes = now.getHours() * 60 + now.getMinutes();
  if (settings.evening !== false && minutes >= EVENING_MINUTES && sent.evening !== today) {
    jobs.push({ job: 'evening', key: today });
  }
  return jobs;
}

// --------------------------------------------------------------- documents

/**
 * A document's reminder days, the same as ReminderService.remindsOn in the
 * app (which notifies per document): 30 days before, daily in the last week,
 * daily for a week after expiry, then weekly. In Telegram it only decides
 * whether the morning message goes out; see documentsDue.
 */
function remindsOn(daysLeft) {
  if (daysLeft === 30) return true;
  if (daysLeft >= 0) return daysLeft <= 7;
  const overdue = -daysLeft;
  return overdue <= 7 || overdue % 7 === 0;
}

function dueWords(daysLeft) {
  if (daysLeft > 1) return `${daysLeft} ദിവസത്തിൽ തീരും`;
  if (daysLeft === 1) return 'നാളെ തീരും';
  if (daysLeft === 0) return 'ഇന്ന് തീരും';
  if (daysLeft === -1) return 'ഇന്നലെ തീർന്നു';
  return `${-daysLeft} ദിവസം മുമ്പ് തീർന്നു`;
}

/**
 * One of [options], the same all day and changing day to day, so messages
 * that come daily don't read word for word the same every time.
 */
function pick(options, now) {
  const day = Math.floor(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86400000);
  return options[day % options.length];
}

/**
 * Documents to mention, most urgent first: everything expired or ending
 * within 30 days, the same list the app's dashboard shows.
 *
 * The morning message (not [all]) goes out only when there is a reason to:
 * something has expired (so every morning until it is renewed), or a
 * document reaches one of its reminder days. When it goes out it lists the
 * whole picture, not just the document that triggered it. The രേഖകൾ button
 * ([all]) always answers.
 */
function documentsDue(vehicles, today, { all = false } = {}) {
  const due = [];
  for (const vehicle of vehicles) {
    for (const [field, label] of Object.entries(DOCUMENTS)) {
      if (!vehicle[field]) continue;
      const expiry = new Date(vehicle[field]);
      const daysLeft = daysBetween(today, expiry);
      if (daysLeft <= 30) {
        due.push({
          vehicleId: vehicle._id ? String(vehicle._id) : null,
          vehicleNumber: vehicle.vehicleNumber,
          shortName: vehicle.shortName || null,
          field,
          label,
          expiry,
          daysLeft
        });
      }
    }
  }
  if (!all && !due.some((d) => d.daysLeft < 0 || remindsOn(d.daysLeft))) return [];
  return due.sort((a, b) => a.daysLeft - b.daysLeft);
}

/**
 * Whether a contract [daysLeft] days from its end is mentioned that morning:
 * 30 days before, then daily in the last week up to the day it ends. Not
 * after: unlike an insurance, a contract that ended may simply be over.
 */
const contractRemindsOn = (daysLeft) => daysLeft === 30 || (daysLeft >= 0 && daysLeft <= 7);

/** Contracts to mention on [today]'s morning, soonest first. */
function contractsDue(contracts, today, { all = false } = {}) {
  const due = [];
  for (const contract of contracts) {
    if (!contract.contractEndDate) continue;
    const endDate = new Date(contract.contractEndDate);
    const daysLeft = daysBetween(today, endDate);
    const wanted = all ? daysLeft >= 0 && daysLeft <= 30 : contractRemindsOn(daysLeft);
    if (wanted) due.push({ name: contract.contractName, endDate, daysLeft });
  }
  return due.sort((a, b) => a.daysLeft - b.daysLeft);
}

/** The day [daysLeft] before [target]: the "today" a reminder was made on. */
function todayOf(target, daysLeft) {
  const d = new Date(target);
  d.setDate(d.getDate() - daysLeft);
  return d;
}

function contractWords(daysLeft) {
  if (daysLeft > 1) return `${daysLeft} ദിവസത്തിൽ തീരും`;
  if (daysLeft === 1) return 'നാളെ തീരും';
  return 'ഇന്ന് തീരും';
}

/**
 * The morning message: vehicle documents, then contracts ending. [all] for
 * the "രേഖകൾ" button, which lists everything within 30 days.
 */
function documentsMessage(due, { all = false, contracts = [] } = {}) {
  if (due.length === 0 && contracts.length === 0) {
    return '✅ <b>എല്ലാം ശരിയാണ്!</b>\nഒരു രേഖയും തീർന്നിട്ടില്ല; അടുത്ത 30 ദിവസത്തിൽ ഒരു രേഖയും കരാറും തീരുന്നില്ല. സമാധാനമായിരിക്കാം 🙂';
  }
  const sections = [];
  // The morning message opens with a greeting; the രേഖകൾ button just answers.
  if (!all) sections.push(`☀️ <b>സുപ്രഭാതം!</b>\n${hint('ഇന്ന് ശ്രദ്ധിക്കേണ്ട കാര്യങ്ങൾ')}`);
  if (due.length > 0) {
    // Expired and coming up are two different jobs, so two sections, each
    // with its own heading and count.
    const expired = due.filter((d) => d.daysLeft < 0);
    const upcoming = due.filter((d) => d.daysLeft >= 0);
    const line = (d, mark = '') =>
      `${mark}<b>${escapeHtml(vehicleLabel(d))}</b>-ന്റെ ${d.label}\n` +
      `${dueWords(d.daysLeft)} (${shortDate(d.expiry, todayOf(d.expiry, d.daysLeft))})`;
    const parts = ['🚗 <b>വാഹന രേഖകൾ</b>'];
    if (expired.length > 0) {
      parts.push(
        '',
        `🔴 <b>തീർന്നുപോയവ</b> (${expired.length})`,
        quote([items(expired.map((d) => line(d)))]),
        '⚠️ <b>എത്രയും വേഗം പുതുക്കണേ.</b>'
      );
    }
    if (upcoming.length > 0) {
      // Orange: within the week. Yellow: later in the month.
      parts.push(
        '',
        `🗓️ <b>അടുത്ത 30 ദിവസത്തിൽ തീരുന്നവ</b> (${upcoming.length})`,
        quote([items(upcoming.map((d) => line(d, d.daysLeft <= 7 ? '🟠 ' : '🟡 ')))])
      );
    }
    parts.push('', hint('പുതുക്കിയാൽ താഴെ "പുതുക്കി" അമർത്തി പുതിയ തീയതി അയച്ചാൽ മതി.'));
    sections.push(parts.join('\n'));
  }
  if (contracts.length > 0) {
    sections.push([
      `📄 <b>തീരാറായ കരാറുകൾ</b> (${contracts.length})`,
      quote([items(contracts.map((c) =>
        `<b>${escapeHtml(c.name)}</b>\n${contractWords(c.daysLeft)} (${shortDate(c.endDate, todayOf(c.endDate, c.daysLeft))})`
      ))]),
      hint('തുടരുന്നെങ്കിൽ ആപ്പിൽ കരാറിന്റെ പുതിയ അവസാന തീയതി ചേർക്കൂ.')
    ].join('\n'));
  }
  return sections.join('\n\n');
}

// ------------------------------------------------------------------ renew

/** One letter per document in button data (Telegram allows 64 bytes). */
const FIELD_CODES = { i: 'insuranceExpiry', t: 'taxDate', f: 'testDate', p: 'pollutionDate' };
const CODE_FOR_FIELD = Object.fromEntries(Object.entries(FIELD_CODES).map(([c, f]) => [f, c]));
const documentLabel = (field) => DOCUMENTS[field] || '';

/** Longest a renewal may run: anything past this is a typo in the year. */
const MAX_RENEWAL_YEARS = 15;

/** 🔴 expired, 🟠 within the week, 🟡 later: a vehicle's most urgent. */
const urgencyMark = (daysLeft) => (daysLeft < 0 ? '🔴' : daysLeft <= 7 ? '🟠' : '🟡');

/**
 * Under the documents message: one button per vehicle with something due,
 * marked by its most urgent document and how many ("🔴 …1234 (2)"), two to
 * a row. A button per document, plus one per vehicle for the RC, made a
 * wall of fifteen rows; the actions now wait inside each vehicle
 * ([vehicleDocsKeyboard]), shown in place of these when it is tapped.
 */
function documentsKeyboard(due) {
  const vehicles = new Map();
  for (const d of due) {
    if (!d.vehicleId) continue;
    const v = vehicles.get(d.vehicleId) || {
      number: d.vehicleNumber, shortName: d.shortName, count: 0, worst: Infinity
    };
    v.count += 1;
    v.worst = Math.min(v.worst, d.daysLeft);
    vehicles.set(d.vehicleId, v);
  }
  const buttons = [...vehicles]
    .sort(([, a], [, b]) => a.worst - b.worst)
    .slice(0, 20)
    .map(([id, v]) => ({
      // His own name for it ("P1") when it has one: shorter and what he says.
      text: `${urgencyMark(v.worst)} ${v.shortName || plateTail(v.number)} (${v.count})`,
      callback_data: `dv:${id}`
    }));
  if (buttons.length === 0) return null;
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  return { inline_keyboard: rows };
}

/**
 * One vehicle's actions, in place of the vehicle buttons: renew each of its
 * due documents (two to a row), look its dates up in VAHAN ([rcLookup]: set
 * up), and back to all the vehicles.
 */
function vehicleDocsKeyboard(vehicleId, due, { rcLookup = false } = {}) {
  const renew = due
    .filter((d) => CODE_FOR_FIELD[d.field])
    .map((d) => ({ text: `🔄 ${d.label} പുതുക്കി`, callback_data: `ren:${CODE_FOR_FIELD[d.field]}:${vehicleId}` }));
  const rows = [];
  for (let i = 0; i < renew.length; i += 2) rows.push(renew.slice(i, i + 2));
  if (rcLookup) rows.push([{ text: '🔎 RC-ൽ നോക്കുക', callback_data: `rc:${vehicleId}` }]);
  rows.push([{ text: '⬅️ എല്ലാ വാഹനങ്ങളും', callback_data: 'dva' }]);
  return { inline_keyboard: rows };
}

/** "dv:<vehicleId>" opens a vehicle's actions; "dva" goes back to all. */
function parseDocsCallback(data) {
  const text = String(data || '');
  if (text === 'dva') return { action: 'all' };
  const match = /^dv:([a-f0-9]{24})$/.exec(text);
  return match ? { action: 'vehicle', vehicleId: match[1] } : null;
}

/**
 * Renewal buttons: "ren:<doc>:<vehicleId>" starts one; "rny:", "rnn:" and
 * "rnc:" + nonce answer the confirmation (yes, change the date, cancel).
 */
function parseRenewCallback(data) {
  const text = String(data || '');
  const start = /^ren:([itfp]):([a-f0-9]{24})$/.exec(text);
  if (start) return { action: 'ask', field: FIELD_CODES[start[1]], vehicleId: start[2] };
  const answer = /^rn([ync]):([a-f0-9]{8})$/.exec(text);
  if (answer) {
    return { action: { y: 'yes', n: 'change', c: 'cancel' }[answer[1]], nonce: answer[2] };
  }
  return null;
}

/**
 * A new expiry date as he would type it: 17/11/2027, 17-11-27, 17.11.2027
 * or 17 11 2027. It must be a real date after [today], and not absurdly far.
 * Gives { date } (local midnight, the stored convention) or { error }.
 */
function parseExpiryDate(input, today) {
  const match = /^(\d{1,2})\s*[/.\- ]\s*(\d{1,2})\s*[/.\- ]\s*(\d{4}|\d{2})$/.exec(String(input || '').trim());
  if (!match) {
    return { error: 'ക്ഷമിക്കണം, ആ തീയതി എനിക്ക് മനസ്സിലായില്ല 🤔\nഇങ്ങനെ അയച്ചാൽ മതി: 17/11/2027' };
  }
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = match[3].length === 2 ? 2000 + Number(match[3]) : Number(match[3]);
  const value = new Date(year, month - 1, day);
  if (value.getFullYear() !== year || value.getMonth() !== month - 1 || value.getDate() !== day) {
    return { error: `${match[1]}/${match[2]}/${match[3]} എന്നൊരു തീയതി ഇല്ലല്ലോ. ദിവസവും മാസവും ഒന്ന് നോക്കാമോ?` };
  }
  const days = daysBetween(today, value);
  if (days <= 0) {
    return { error: 'ഈ തീയതി കഴിഞ്ഞുപോയല്ലോ 🤔 പുതുക്കിയ ശേഷം രേഖ തീരുന്ന പുതിയ തീയതിയാണ് വേണ്ടത്.' };
  }
  if (days > MAX_RENEWAL_YEARS * 366) {
    return { error: 'ഇത്ര ദൂരെയുള്ള തീയതിയോ? വർഷം ഒന്ന് നോക്കാമോ?' };
  }
  return { date: value };
}

/** "17 നവംബർ 2027", spelt out so a wrong month is noticed. */
const longDate = (d) => `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;

const renewPrompt = (vehicleNumber, field) =>
  `🔄 <b>${escapeHtml(vehicleNumber)}-ന്റെ ${documentLabel(field)}</b>\n\n` +
  `പുതിയ ${documentLabel(field)} എന്നുവരെയാണ്? തീയതി ഇങ്ങനെ അയച്ചാൽ മതി: <b>17/11/2027</b>\n\n` +
  '(വേണ്ടെങ്കിൽ "വേണ്ട" എന്ന് അയച്ചാൽ മതി)';

const renewConfirmText = (vehicleNumber, field, value) =>
  `🔄 <b>${escapeHtml(vehicleNumber)}-ന്റെ ${documentLabel(field)}</b>\n\n` +
  `<b>${longDate(value)}</b> (${date(value)}) വരെ. ഇതുതന്നെയല്ലേ?`;

const renewConfirmKeyboard = (nonce) => ({
  inline_keyboard: [[
    { text: 'അതെ, ശരിയാണ്', callback_data: `rny:${nonce}` },
    { text: 'മാറ്റണം', callback_data: `rnn:${nonce}` }
  ], [
    { text: 'വേണ്ട', callback_data: `rnc:${nonce}` }
  ]]
});

const renewDoneText = (vehicleNumber, field, value, by) =>
  `✅ ശരി! <b>${escapeHtml(vehicleNumber)}-ന്റെ ${documentLabel(field)}</b> ${longDate(value)} വരെ പുതുക്കി` +
  (by ? ` · ${escapeHtml(by)}` : '') +
  '\nഇനി ആ തീയതി അടുക്കുമ്പോൾ ഓർമ്മിപ്പിക്കാം.';

const RENEW_CANCELLED = 'ശരി, ഒന്നും മാറ്റിയില്ല 👍';
const RENEW_STALE = 'ഈ ബട്ടൺ പഴയതാണ്. രേഖയുടെ "പുതുക്കി" ബട്ടൺ ഒന്നുകൂടി അമർത്താമോ?';

/** Words that cancel a renewal waiting for its date. */
const isCancelWord = (text) => /^(വേണ്ട|cancel|\/cancel|no)$/i.test(String(text || '').trim());

// ------------------------------------------------------------------ salary

function tripLine(trip, today) {
  const kind = trip.tripType === 'contract'
    ? 'കരാർ'
    : `സവാരി${trip.distance ? `, ${Math.round(trip.distance)} കി.മീ` : ''}`;
  const vehicle = trip.vehicleNumber ? ` · ${escapeHtml(trip.vehicleNumber)}` : '';
  return `<b>${dayWord(new Date(trip.tripDate), today)}</b> · ${escapeHtml(trip.clientName || '—')}\n` +
    `${kind}${vehicle} → <b>${money(trip.driverSalary)}</b>`;
}

/**
 * A driver's trips in groups: a contract's daily runs together (a school run
 * every day for a month was 22 lines of the same thing), each savari trip on
 * its own. Groups ordered by their latest trip, oldest first, so trimming
 * from the front drops only what is really old.
 */
function groupEntries(trips) {
  const runs = new Map();
  const entries = [];
  for (const trip of trips) {
    if (trip.tripType === 'contract') {
      const key = String(trip.clientName || '').trim().toLowerCase();
      if (!runs.has(key)) {
        runs.set(key, []);
        entries.push(runs.get(key));
      }
      runs.get(key).push(trip);
    } else {
      entries.push([trip]);
    }
  }
  const latest = (entry) => Math.max(...entry.map((t) => new Date(t.tripDate).getTime()));
  return entries.sort((a, b) => latest(a) - latest(b));
}

/** One group as two lines: a contract's runs as "ABC School · കരാർ × 22". */
function entryLine(entry, today) {
  if (entry.length === 1) return tripLine(entry[0], today);
  const first = entry[0];
  const last = entry[entry.length - 1];
  const amount = entry.reduce((sum, t) => sum + (t.driverSalary || 0), 0);
  const vehicles = new Set(entry.map((t) => t.vehicleNumber).filter(Boolean));
  const vehicle = vehicles.size === 1 ? ` · ${escapeHtml([...vehicles][0])}` : '';
  return `<b>${escapeHtml(first.clientName || '—')}</b> · കരാർ × ${entry.length}\n` +
    `${dayRange(new Date(first.tripDate), new Date(last.tripDate), today)}${vehicle} → <b>${money(amount)}</b>`;
}

const groupedTripLines = (trips, today) => groupEntries(trips).map((entry) => entryLine(entry, today));

/**
 * Groups unpaid trips by driver (by id; by name for trips from before driver
 * ids), largest amount first. Trips oldest first within each driver.
 */
function groupByDriver(trips) {
  const groups = new Map();
  for (const trip of trips) {
    const key = trip.driverId ? `id:${trip.driverId}` : `name:${String(trip.driverName).trim().toLowerCase()}`;
    if (!groups.has(key)) {
      groups.set(key, { driverId: trip.driverId || null, driverName: trip.driverName, trips: [], amount: 0 });
    }
    const group = groups.get(key);
    group.trips.push(trip);
    group.amount += trip.driverSalary || 0;
  }
  for (const group of groups.values()) {
    group.trips.sort((a, b) => new Date(a.tripDate) - new Date(b.tripDate));
    // The newest trip has the driver's current name.
    group.driverName = group.trips[group.trips.length - 1].driverName || '—';
  }
  return [...groups.values()].sort((a, b) => b.amount - a.amount);
}

/**
 * One driver's pending salary: the amount first, how many trips and over
 * which days, then the trips, grouped.
 */
function salaryMessage(group, today) {
  const first = new Date(group.trips[0].tripDate);
  const last = new Date(group.trips[group.trips.length - 1].tripDate);
  const count = `${group.trips.length} ട്രിപ്പ് · ${dayRange(first, last, today)}`;

  const entries = groupEntries(group.trips);
  const shown = entries.slice(-MAX_TRIP_LINES);
  const hidden = entries.slice(0, entries.length - shown.length).flat();
  const lines = shown.map((entry) => entryLine(entry, today));
  if (hidden.length > 0) {
    const hiddenAmount = hidden.reduce((sum, t) => sum + (t.driverSalary || 0), 0);
    lines.unshift(`…പഴയ ${hidden.length} ട്രിപ്പ് കൂടി → <b>${money(hiddenAmount)}</b>`);
  }

  return [
    `⏳ <b>${escapeHtml(group.driverName)}-ന് ${money(group.amount)}</b> കൊടുക്കാനുണ്ട്`,
    hint(count),
    '',
    // More than a few lines fold, so the paid button stays in view.
    quote([items(lines)], { fold: lines.length > 3 })
  ].join('\n');
}

function salaryHeader(groups) {
  const total = groups.reduce((sum, g) => sum + g.amount, 0);
  const who = groups.length === 1 ? 'ഒരാൾക്ക്' : `${groups.length} പേർക്ക്`;
  return `⏳ <b>${who} ശമ്പളം കൊടുക്കാനുണ്ട്</b> · ആകെ <b>${money(total)}</b>\n` +
    hint('കൊടുത്താൽ ഓരോരുത്തരുടെയും ബട്ടൺ അമർത്തൂ.');
}

const NO_SALARY_PENDING = '✅ ആർക്കും ശമ്പളം ബാക്കിയില്ല. എല്ലാം തീർത്തു 👍';

const payButtonText = (notice) => `✅ ${notice.driverName}-ന് ${money(notice.amount)} കൊടുത്തു`;

const payKeyboard = (notice) => ({
  inline_keyboard: [[{ text: payButtonText(notice), callback_data: `pay:a:${notice._id}` }]]
});

const confirmKeyboard = (notice) => ({
  inline_keyboard: [[
    { text: 'അതെ, കൊടുത്തു', callback_data: `pay:y:${notice._id}` },
    { text: 'ഇല്ല', callback_data: `pay:n:${notice._id}` }
  ]]
});

const confirmText = (notice) =>
  `${notice.text}\n\n❓ <b>${escapeHtml(notice.driverName)}-ന് ${money(notice.amount)} കൊടുത്തോ?</b>`;

/** The message once paid, on every copy: who marked it and when. */
function settledText(notice, { amount, by, at }) {
  const partial = amount !== notice.amount
    ? `\n(ബാക്കി ട്രിപ്പുകൾ നേരത്തെ ആപ്പിൽ കൊടുത്തതായി ചേർത്തിരുന്നു.)`
    : '';
  return `${notice.text}\n\n✅ <b>${money(amount)} കൊടുത്തു</b>, കണക്കിൽ ചേർത്തു 👍` +
    `\n${shortDate(at, at)}, ${time(at)}` +
    (by ? ` · ${escapeHtml(by)}` : '') + partial;
}

const alreadyPaidText = (notice) =>
  `${notice.text}\n\nℹ️ ഇത് നേരത്തെ തന്നെ കൊടുത്തതായി ചേർത്തിട്ടുണ്ട്.`;

/** "pay:a:<id>" → { action: 'ask', noticeId }. Null for anything else. */
function parsePayCallback(data) {
  const match = /^pay:([any]):([a-f0-9]{24})$/.exec(String(data || ''));
  if (!match) return null;
  const action = { a: 'ask', y: 'yes', n: 'no' }[match[1]];
  return { action, noticeId: match[2] };
}

// ------------------------------------------------------------ month report

/**
 * " (കരാർ 3, സവാരി 1)" for a mix; " (എല്ലാം കരാർ)" or " (സവാരി)" when all
 * trips were one kind, instead of a "0" that reads like a form.
 */
function tripKinds({ tripCount, contractTripCount = 0, savariTripCount = 0 }) {
  if (contractTripCount > 0 && savariTripCount > 0) {
    return ` (കരാർ ${contractTripCount}, സവാരി ${savariTripCount})`;
  }
  const kind = contractTripCount > 0 ? 'കരാർ' : savariTripCount > 0 ? 'സവാരി' : '';
  if (!kind) return '';
  return tripCount > 1 ? ` (എല്ലാം ${kind})` : ` (${kind})`;
}

/** "ലാഭം ₹1,600" or "നഷ്ടം ₹600", plain. */
const profitPlain = (amount) => (amount < 0 ? `നഷ്ടം ${money(-amount)}` : `ലാഭം ${money(amount)}`);

/**
 * A month's figures from buildDashboard, built to be read at a glance: the
 * result first, the one thing to do next, and the rest folded away (one tap
 * opens it). Vehicles are a button: the 🚙 screen shows them in full.
 * [soFar] for the running month (the "ഈ മാസം" button), which also shows
 * today and the salary still owed.
 */
function monthMessage(dashboard, { soFar = false } = {}) {
  const s = dashboard.summary;
  const title = monthYear(dashboard.year, dashboard.month);
  const lines = [
    soFar ? `📊 <b>${title} · ഇതുവരെ</b>` : `📊 <b>${title}-ലെ കണക്ക്</b>`,
    ''
  ];

  if (s.tripCount === 0 && s.otherExpense === 0) {
    lines.push(soFar ? 'ഈ മാസം ഇതുവരെ ട്രിപ്പോ ചെലവോ ചേർത്തിട്ടില്ല.' : 'ആ മാസം ട്രിപ്പോ ചെലവോ ഒന്നുമില്ല.');
    return lines.join('\n');
  }

  // The answer, first and bold; how it was reached, small, under it.
  lines.push(s.profit < 0 ? `🔻 <b>നഷ്ടം ${money(-s.profit)}</b>` : `👍 <b>ലാഭം ${money(s.profit)}</b>`);
  lines.push(hint(`${money(s.revenue)} വരവ് − ${money(s.driverSalary + s.otherExpense)} ചെലവ്`));

  // Against last month: up to the same day while this month is running.
  const p = dashboard.previous;
  if (p && (p.tripCount > 0 || p.otherExpense > 0)) {
    const arrow = s.profit > p.profit ? ' ▲' : s.profit < p.profit ? ' ▼' : '';
    const when = dashboard.previousIsToDate ? 'കഴിഞ്ഞ മാസം ഇതേ ദിവസം വരെ' : 'കഴിഞ്ഞ മാസം';
    lines.push(hint(`${when}: ${profitPlain(p.profit)}${arrow}`));
  }

  // The one thing to do.
  const unpaid = dashboard.unpaidDriverSalary;
  if (soFar && unpaid && unpaid.amount > 0) {
    lines.push('', `⏳ ഡ്രൈവർക്ക് കൊടുക്കാനുണ്ട്: <b>${money(unpaid.amount)}</b>`);
  }

  // The rest, folded: the first lines show, "show more" opens it.
  const kinds = s.contractTripCount > 0 && s.savariTripCount > 0
    ? ` · കരാർ ${s.contractTripCount} · സവാരി ${s.savariTripCount}`
    : tripKinds(s);
  const top = (dashboard.clients || [])[0];
  const details = [
    `🚕 ${s.tripCount} ട്രിപ്പ്${kinds}`,
    soFar && dashboard.today ? `☀️ ഇന്ന്: ${dashboard.today.tripCount} ട്രിപ്പ്${dashboard.today.revenue > 0 ? `, ${money(dashboard.today.revenue)}` : ''}` : null,
    `🧑‍✈️ ഡ്രൈവർ ശമ്പളം: ${money(s.driverSalary)}`,
    `🧾 മറ്റ് ചെലവ്: ${money(s.otherExpense)}`,
    top ? `🏆 കൂടുതൽ ഓട്ടം: ${escapeHtml(top.clientName)} ${money(top.revenue)}` : null
  ];
  lines.push('', quote(details, { fold: true }));

  return lines.join('\n');
}

/**
 * The buttons under a month's figures: that month's vehicles and expenses,
 * and, while salary is owed, paying it. The 1st-of-month report is followed
 * by the vehicles message itself, so it offers the expenses, and the
 * month's contract bills and drivers' statements ([bills], [statements]:
 * how many), sent when tapped instead of all at once.
 */
function monthKeyboard(dashboard, { soFar = false, bills = 0, statements = 0 } = {}) {
  const period = `${dashboard.year}${String(dashboard.month).padStart(2, '0')}`;
  const expenses = { text: '🧾 ചെലവുകൾ', callback_data: `x:${period}` };
  const rows = soFar
    ? [[{ text: '🚙 വാഹനങ്ങൾ', callback_data: `v:${period}` }, expenses]]
    : [[expenses]];
  const unpaid = dashboard.unpaidDriverSalary;
  if (soFar && unpaid && unpaid.amount > 0) {
    rows.push([{ text: '⏳ ശമ്പളം കൊടുക്കാൻ', callback_data: 'm:salary' }]);
  }
  const more = [];
  if (!soFar && bills > 0) more.push({ text: `📄 കരാർ ബില്ലുകൾ (${bills})`, callback_data: `mb:${period}` });
  if (!soFar && statements > 0) more.push({ text: `🧑‍✈️ ഡ്രൈവർ കണക്ക് (${statements})`, callback_data: `ms:${period}` });
  if (more.length) rows.push(more);
  return { inline_keyboard: rows };
}

/** "mb:<yyyymm>" (that month's bills) or "ms:<yyyymm>" (statements). */
function parseMonthExtrasCallback(data) {
  const match = /^m([bs]):(\d{4})(\d{2})$/.exec(String(data || ''));
  if (!match) return null;
  const year = Number(match[2]);
  const month = Number(match[3]);
  if (month < 1 || month > 12 || year < 2020) return null;
  return { what: match[1] === 'b' ? 'bills' : 'statements', year, month };
}

// --------------------------------------------------------- driver statement

/** Most trips listed in a statement; the rest are counted in one line. */
const MAX_STATEMENT_LINES = 40;

/**
 * A driver's month for the owner to forward: trips, salary, paid, still owed,
 * and every trip with its salary, unpaid ones marked. [group] is one entry of
 * groupByDriver over all the month's trips, paid or not.
 */
function driverStatement(group, year, month) {
  const paid = group.trips
    .filter((t) => t.driverSalaryPaid)
    .reduce((sum, t) => sum + (t.driverSalary || 0), 0);
  const owed = group.amount - paid;

  // A contract's daily runs on one line; each savari trip on its own. The
  // day is the date in the month ("15 ഒക്ടോ"): it is read later, by the
  // driver too, when "ഇന്നലെ" would be wrong.
  const monthEnd = new Date(year, month, 0);
  const entries = groupEntries(group.trips);
  const shown = entries.slice(0, MAX_STATEMENT_LINES);
  const lines = shown.map((entry) => {
    const owed = entry.some((t) => !t.driverSalaryPaid) ? ' <i>(ബാക്കി)</i>' : '';
    const amount = entry.reduce((sum, t) => sum + (t.driverSalary || 0), 0);
    const first = new Date(entry[0].tripDate);
    if (entry.length > 1) {
      const last = new Date(entry[entry.length - 1].tripDate);
      const days = daysBetween(first, last) === 0
        ? shortDate(first, monthEnd)
        : `${first.getDate()} – ${shortDate(last, monthEnd)}`;
      return `<b>${escapeHtml(entry[0].clientName || '—')}</b> · കരാർ × ${entry.length}\n${days} → ${money(amount)}${owed}`;
    }
    const t = entry[0];
    const kind = t.tripType === 'contract'
      ? 'കരാർ'
      : `സവാരി${t.distance ? `, ${Math.round(t.distance)} കി.മീ` : ''}`;
    return `<b>${shortDate(first, monthEnd)}</b> · ${escapeHtml(t.clientName || '—')}\n${kind} → ${money(amount)}${owed}`;
  });
  if (entries.length > shown.length) {
    lines.push(`…കൂടാതെ ${entries.slice(shown.length).flat().length} ട്രിപ്പ്`);
  }

  return [
    `🧑‍✈️ <b>${escapeHtml(group.driverName)}</b> · ${monthYear(year, month)}-ലെ കണക്ക്`,
    '',
    quote([
      `🚕 ട്രിപ്പ്: ${group.trips.length}`,
      `🧑‍✈️ ആകെ ശമ്പളം: ${money(group.amount)}`,
      `✅ കൊടുത്തത്: ${money(paid)}`,
      owed > 0 ? `⏳ <b>ബാക്കി: ${money(owed)}</b>` : 'ബാക്കി ഒന്നുമില്ല ✅'
    ]),
    '',
    '<b>ട്രിപ്പുകൾ</b>',
    quote([items(lines)], { fold: lines.length > 2 })
  ].join('\n');
}

/**
 * The same in short plain text, for WhatsApp to the driver: the summary
 * only, as the whole message has to fit in a link.
 */
function driverStatementShort(group, year, month) {
  const paid = group.trips
    .filter((t) => t.driverSalaryPaid)
    .reduce((sum, t) => sum + (t.driverSalary || 0), 0);
  const owed = group.amount - paid;
  return [
    `നമസ്കാരം ${group.driverName}, ${monthYear(year, month)}-ലെ കണക്ക്:`,
    `ട്രിപ്പ്: ${group.trips.length}`,
    `ആകെ ശമ്പളം: ${money(group.amount)}`,
    `കൊടുത്തത്: ${money(paid)}`,
    `ബാക്കി: ${owed > 0 ? money(owed) : 'ഒന്നുമില്ല'}`,
    'നന്ദി 🙏'
  ].join('\n');
}

const statementsHeader = (year, month, count) =>
  `🧑‍✈️ <b>ഡ്രൈവർമാരുടെ ${monthYear(year, month)}-ലെ കണക്ക്</b> (${count} പേർ)\n` +
  hint('ഓരോരുത്തരുടെയും ബട്ടൺ അമർത്തി WhatsApp-ൽ അയക്കാം.');

/**
 * A stored phone number as WhatsApp wants it (country code, digits only),
 * as the app's ContactActions.whatsAppNumber. Null when it can't be one.
 */
function whatsAppNumber(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  if (digits.length === 10) return `91${digits}`;
  if (digits.length > 10 && digits.length <= 15) return digits;
  return null;
}

/** A button opening WhatsApp to [phone] with [text] filled in; null without a number. */
function whatsAppKeyboard(phone, text) {
  const number = whatsAppNumber(phone);
  if (!number) return null;
  return {
    inline_keyboard: [[{
      text: 'WhatsApp-ൽ ഡ്രൈവർക്ക് അയക്കുക',
      url: `https://wa.me/${number}?text=${encodeURIComponent(text)}`
    }]]
  };
}

// ----------------------------------------------------------------- evening

/**
 * The day in one message at 8:30 PM, from buildDashboard's "today", laid out
 * like the month: the result first, how it was reached, then the month so
 * far.
 *
 * With no trips it asks whether he forgot to enter them, but not on a day
 * off: not on Sundays, and not when yesterday had no trips either (a second
 * idle day running is a holiday, not a forgotten entry). Then it returns
 * null and nothing is sent. [yesterdayTrips]: trips entered for yesterday;
 * left out, the reminder always goes.
 */
function eveningMessage(dashboard, now, { yesterdayTrips } = {}) {
  const t = dashboard.today;
  const day = shortDate(now, now);

  if (!t.tripCount) {
    const dayOff = now.getDay() === 0 || yesterdayTrips === 0;
    if (dayOff) return null;
    const lines = pick([
      [
        `🌙 <b>ഇന്ന് ട്രിപ്പ് ഒന്നും ചേർത്തു കണ്ടില്ല</b> · ${day}`,
        'ഓടിയിരുന്നെങ്കിൽ കിടക്കുന്നതിന് മുമ്പ് ഒന്ന് ചേർത്തേക്കണേ 🙂'
      ],
      [
        `🌙 <b>ഇന്ന് വിശ്രമമായിരുന്നോ?</b> · ${day}`,
        'ട്രിപ്പ് ഒന്നും കണ്ടില്ല. ഓടിയിരുന്നെങ്കിൽ ഇപ്പോൾ ചേർത്തോളൂ 🙂'
      ]
    ], now);
    if (t.otherExpense > 0) lines.push('', `🧾 ഇന്നത്തെ ചെലവ്: ${money(t.otherExpense)}`);
    return lines.join('\n');
  }

  const month = dashboard.summary;
  const spent = t.driverSalary + t.otherExpense;
  const opener = t.profit > 0
    ? pick(['നല്ല ദിവസമായിരുന്നു! 👏', 'ഇന്ന് നന്നായി ഓടി! 👏', 'കൊള്ളാം, നല്ലൊരു ദിവസം! 👏'], now)
    : null;

  // A bad day in a good month is worth putting in proportion.
  const monthHint = t.profit < 0 && month.profit > 0 ? hint('സാരമില്ല, മാസം ലാഭത്തിലാണ്.') : null;

  return [
    `🌙 <b>ഇന്നത്തെ കണക്ക്</b> · ${day}`,
    '',
    t.profit < 0 ? `🔻 <b>നഷ്ടം ${money(-t.profit)}</b>` : `👍 <b>ലാഭം ${money(t.profit)}</b>`,
    hint(`${money(t.revenue)} വരവ് − ${money(spent)} ചെലവ്`),
    `🚕 ${t.tripCount} ട്രിപ്പ്${tripKinds(t)}`,
    '',
    `📅 ഈ മാസം ഇതുവരെ: ${profitPlain(month.profit)}`,
    monthHint,
    opener && !monthHint ? hint(opener) : null
  ].filter((line) => line !== null).join('\n');
}

// ------------------------------------------------------------------- other

/** The first word of a name: "Girish Soman" → "Girish". */
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';

/** Sent on linking, to the person who linked, by their Telegram name. */
function welcomeText(name) {
  const who = firstName(name);
  return [
    `🙏 <b>നമസ്കാരം${who ? ` ${escapeHtml(who)}` : ''}!</b> Yathra Rekha ഇവിടെ ബന്ധിപ്പിച്ചു.`,
    '',
    'ഞാൻ ഇവിടെ അറിയിക്കും:',
    '• രാവിലെ 9: തീരാറായ രേഖകളും കരാറുകളും',
    '• വൈകിട്ട് 7: ഡ്രൈവർമാർക്ക് കൊടുക്കാനുള്ള ശമ്പളം',
    '• രാത്രി 8:30: ഇന്നത്തെ കണക്ക്',
    '• മാസം 1: കഴിഞ്ഞ മാസത്തെ കണക്ക്, ബില്ലുകൾ, ഡ്രൈവർ കണക്ക്',
    '',
    'ട്രിപ്പും ചെലവും താഴെയുള്ള ബട്ടണുകളിൽ ചേർക്കാം. ബാക്കിയെല്ലാം <b>☰ മെനു</b>-വിൽ.'
  ].join('\n');
}

const WELCOME = welcomeText('');

const NOT_LINKED = [
  'നമസ്കാരം! 🙏 ഈ Telegram ഇതുവരെ Yathra Rekha-യുമായി ബന്ധിപ്പിച്ചിട്ടില്ല.',
  '',
  'ആപ്പിൽ മെനു → <b>Telegram</b> → <b>Telegram-ൽ ബന്ധിപ്പിക്കുക</b> അമർത്തിയാൽ മതി.'
].join('\n');

const LINK_EXPIRED = [
  'ഈ ലിങ്ക് പഴയതായല്ലോ 😕 (ഒരു ലിങ്ക് 15 മിനിറ്റിനുള്ളിൽ, ഒരു തവണ മാത്രമേ ഉപയോഗിക്കാനാവൂ.)',
  '',
  'ആപ്പിൽ നിന്ന് പുതിയൊരു ലിങ്ക് എടുത്താൽ മതി.'
].join('\n');

const UNLINKED = 'ശരി, ഈ Telegram-ലേക്ക് ഇനി സന്ദേശങ്ങൾ അയക്കില്ല. വീണ്ടും വേണമെങ്കിൽ ആപ്പിൽ നിന്ന് ബന്ധിപ്പിച്ചാൽ മതി 🙏';

const TEST_MESSAGE = '👋 <b>ഹലോ!</b> ഇതൊരു ടെസ്റ്റ് മെസ്സേജ് ആണ്.\nYathra Rekha-യുടെ സന്ദേശങ്ങൾ ഇവിടെ കൃത്യമായി കിട്ടും 👍';

const newMemberText = (name) =>
  `ℹ️ ${name ? `<b>${escapeHtml(name)}</b>-നെ` : 'ഒരാളെ'} കൂടി ഈ അക്കൗണ്ടിന്റെ Telegram സന്ദേശങ്ങളിൽ ചേർത്തു.\n` +
  'അറിയാത്ത ആളാണെങ്കിൽ ആപ്പിലെ Telegram പേജിൽ നിന്ന് ഉടനെ നീക്കണേ.';

/** "Girish Soman" from a Telegram chat or user. */
function chatName(from) {
  if (!from) return '';
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
  return name || (from.username ? `@${from.username}` : '');
}

module.exports = {
  MONTHS,
  quote,
  items,
  hint,
  BUTTONS,
  OLD_BUTTONS,
  QUICK_KEYBOARD,
  KEYBOARD_CHANGED,
  MENU_WORDS,
  isMenuWord,
  MAX_TRIP_LINES,
  escapeHtml,
  money,
  date,
  dayMonth,
  monthYear,
  time,
  dayKey,
  monthKey,
  daysBetween,
  dueJobs,
  remindsOn,
  dueWords,
  documentsDue,
  contractRemindsOn,
  contractsDue,
  documentsMessage,
  eveningMessage,
  FIELD_CODES,
  documentsKeyboard,
  vehicleDocsKeyboard,
  parseDocsCallback,
  parseRenewCallback,
  parseExpiryDate,
  longDate,
  renewPrompt,
  renewConfirmText,
  renewConfirmKeyboard,
  renewDoneText,
  RENEW_CANCELLED,
  RENEW_STALE,
  isCancelWord,
  MAX_STATEMENT_LINES,
  driverStatement,
  driverStatementShort,
  statementsHeader,
  whatsAppNumber,
  whatsAppKeyboard,
  groupByDriver,
  salaryMessage,
  salaryHeader,
  NO_SALARY_PENDING,
  payButtonText,
  payKeyboard,
  confirmKeyboard,
  confirmText,
  settledText,
  alreadyPaidText,
  parsePayCallback,
  monthMessage,
  monthKeyboard,
  parseMonthExtrasCallback,
  shortDate,
  dayWord,
  dayWordFull,
  dayRange,
  plateTail,
  WELCOME,
  welcomeText,
  NOT_LINKED,
  LINK_EXPIRED,
  UNLINKED,
  TEST_MESSAGE,
  newMemberText,
  firstName,
  chatName
};
