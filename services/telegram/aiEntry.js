// A trip typed as one message ("ഇന്നലെ P1 ആലുവ to airport 45230 45410 രാജു
// 1500") instead of tapped through step by step.
//
// Only for text that isn't a button, a menu word or an answer to an entry
// in progress (bot.js decides that first), and only when GEMINI_API_KEY is
// set. The message is read by ../ai/tripExtract.js; what it found fills in
// the usual entry (entry.startTripFromDraft), which asks for whatever is
// missing and ends at the usual summary, where he checks and saves. Nothing
// is saved without his Save tap.
//
// When reading fails (no network, Google's free quota used up, a bad answer)
// he is told so and gets the menu, from where ➕ ട്രിപ്പ് works as always.

const gemini = require('../ai/gemini');
const tripExtract = require('../ai/tripExtract');
const entry = require('./entry');
const { safeSend, safeEdit, safeDelete } = require('./send');
const Vehicle = require('../../models/Vehicle');
const Driver = require('../../models/Driver');
const Contract = require('../../models/Contract');
const { vehicleLabel } = require('../../utils/vehicleName');
const { businessNow, startOfBusinessToday } = require('../../utils/clock');

const READING = '🤖 സന്ദേശം വായിക്കുന്നു…';
const COULD_NOT_READ = '⚠️ സന്ദേശം ഇപ്പോൾ വായിക്കാൻ പറ്റിയില്ല. <b>➕ ട്രിപ്പ്</b> അമർത്തി ഓരോന്നായി ചേർക്കാം.';
const READ_DONE = '🤖 സന്ദേശത്തിൽ നിന്ന് എടുത്തു. ബാക്കി ചോദിക്കാം, അവസാനം നോക്കി സേവ് ചെയ്യൂ.';
const TOO_MANY = '⚠️ ഇന്ന് ഒരുപാട് സന്ദേശങ്ങൾ വായിച്ചു. <b>➕ ട്രിപ്പ്</b> അമർത്തി ഓരോന്നായി ചേർക്കാം.';

/** Reads per chat per day: keeps a loop or a stuck phone off the free quota. */
const DAILY_LIMIT = 60;
const reads = new Map();

function underLimit(chatId) {
  const day = startOfBusinessToday().getTime();
  const seen = reads.get(chatId);
  const count = seen && seen.day === day ? seen.count : 0;
  if (count >= DAILY_LIMIT) return false;
  reads.set(chatId, { day, count: count + 1 });
  return true;
}

/**
 * Whether [text] could be a trip worth reading: some digits (km, money) or a
 * few words. "ok", "thanks" and the like go straight to the menu.
 */
function looksLikeTrip(text) {
  const t = String(text || '').trim();
  // Up to a few sentences telling the day's trip.
  if (t.length < 8 || t.length > 1500) return false;
  return /\d{2,}/.test(t) || t.split(/\s+/).length >= 4;
}

/** The account's vehicles, drivers and active contracts, keyed for the model. */
async function candidatesFor(userId) {
  const [vehicles, drivers, contracts] = await Promise.all([
    Vehicle.find({ userId }).select('vehicleNumber shortName model')
      .setOptions({ excludeClassification: true }).sort({ createdAt: -1 }).lean(),
    Driver.find({ userId }).select('name').sort({ name: 1 }).lean(),
    Contract.find({ userId, contractEndDate: { $gte: startOfBusinessToday() } })
      .select('contractName').sort({ contractName: 1 }).lean()
  ]);
  return tripExtract.makeCandidates({ vehicles, drivers, contracts }, vehicleLabel);
}

/**
 * Tries [text] as a whole trip. Returns true when it was handled (an entry
 * began, or he was told to use the button), false to carry on as before
 * (the greeting and menu).
 */
async function tryTripFromText(link, chatId, text, messageId) {
  if (!gemini.isEnabled() || !looksLikeTrip(text)) return false;
  if (!underLimit(chatId)) {
    await safeSend(chatId, TOO_MANY);
    return false;
  }
  const notice = await safeSend(chatId, READING);
  const noticeId = notice?.message_id ?? null;

  let draft;
  try {
    const candidates = await candidatesFor(link.userId);
    ({ draft } = await tripExtract.extractTrip(text, { today: businessNow(), candidates }));
  } catch (error) {
    if (!(error instanceof gemini.AiError)) console.error('AI trip read failed:', error);
    if (noticeId) await safeEdit(chatId, noticeId, COULD_NOT_READ);
    return false;
  }

  if (!draft.isTrip) {
    if (noticeId) await safeDelete(chatId, [noticeId]);
    return false;
  }
  if (noticeId) await safeEdit(chatId, noticeId, READ_DONE);
  await entry.startTripFromDraft(link, chatId, draft, { startedBy: messageId, notice: noticeId });
  return true;
}

module.exports = { tryTripFromText, looksLikeTrip, candidatesFor, DAILY_LIMIT };
