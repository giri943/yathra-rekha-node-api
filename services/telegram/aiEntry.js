// A whole trip sent as one message, typed ("ഇന്നലെ P1 ആലുവ to airport 45230
// 45410 രാജു 1500") or spoken as a voice note, instead of tapped through step
// by step.
//
// Only for a message that isn't a button, a menu word or an answer to an
// entry in progress (bot.js decides that first), and only when
// GEMINI_API_KEY is set. The message is read by ../ai/tripExtract.js; what it
// found fills in the usual entry (entry.startTripFromDraft), which asks for
// whatever is missing and ends at the usual summary, where he checks and
// saves. Nothing is saved without his Save tap.
//
// A voice note goes to the model as audio (no separate speech-to-text step),
// and the model also writes down what it heard; that is shown first
// ("🎤 കേട്ടത്: ..."), so a wrong value can be told apart as misheard or
// misread. The recording is downloaded, sent, and not kept.
//
// When reading fails (no network, Google's free quota used up, a bad answer)
// he is told so and gets the menu, from where ➕ ട്രിപ്പ് works as always.

const gemini = require('../ai/gemini');
const tripExtract = require('../ai/tripExtract');
const api = require('./api');
const entry = require('./entry');
const { escapeHtml } = require('./format');
const { safeSend, safeEdit, safeDelete } = require('./send');
const Vehicle = require('../../models/Vehicle');
const Driver = require('../../models/Driver');
const Contract = require('../../models/Contract');
const { vehicleLabel } = require('../../utils/vehicleName');
const { businessNow, startOfBusinessToday } = require('../../utils/clock');

const READING = '🤖 സന്ദേശം വായിക്കുന്നു…';
const LISTENING = '🎤 കേൾക്കുന്നു…';
const COULD_NOT_READ = '⚠️ സന്ദേശം ഇപ്പോൾ വായിക്കാൻ പറ്റിയില്ല. <b>➕ ട്രിപ്പ്</b> അമർത്തി ഓരോന്നായി ചേർക്കാം.';
const COULD_NOT_HEAR = '⚠️ ശബ്ദസന്ദേശം ഇപ്പോൾ കേൾക്കാൻ പറ്റിയില്ല. ഒന്നുകൂടി അയക്കാം, അല്ലെങ്കിൽ <b>➕ ട്രിപ്പ്</b> അമർത്തി ഓരോന്നായി ചേർക്കാം.';
const READ_DONE = '🤖 സന്ദേശത്തിൽ നിന്ന് എടുത്തു. ബാക്കി ചോദിക്കാം, അവസാനം നോക്കി സേവ് ചെയ്യൂ.';
const HEARD_DONE = '🤖 ബാക്കി ചോദിക്കാം, അവസാനം നോക്കി സേവ് ചെയ്യൂ.';
const NO_TRIP_HEARD = 'ഇതിൽ ഒരു ട്രിപ്പ് കണ്ടില്ല.';
const TOO_MANY = '⚠️ ഇന്ന് ഒരുപാട് സന്ദേശങ്ങൾ വായിച്ചു. <b>➕ ട്രിപ്പ്</b> അമർത്തി ഓരോന്നായി ചേർക്കാം.';
const TOO_LONG = '⚠️ ശബ്ദസന്ദേശം 2 മിനിറ്റിൽ കൂടരുത്. ചുരുക്കി ഒന്നുകൂടി അയക്കൂ.';
const VOICE_MID_ENTRY = '✍️ ഇപ്പോഴത്തെ ചോദ്യത്തിന് ടൈപ്പ് ചെയ്ത് മറുപടി തരൂ. ഒരു മുഴുവൻ ട്രിപ്പ് ശബ്ദമായി പറയാൻ ആദ്യം ഇത് പൂർത്തിയാക്കുക, അല്ലെങ്കിൽ ❌ അമർത്തുക.';

/** Reads per chat per day: keeps a loop or a stuck phone off the free quota. */
const DAILY_LIMIT = 60;
/** Longest voice note read: about 3,800 audio tokens, a few seconds to read. */
const MAX_VOICE_SECONDS = 120;
/** A 2-minute Telegram voice note is about 250 KB; anything far larger isn't one. */
const MAX_VOICE_BYTES = 2 * 1024 * 1024;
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

const heardLine = (transcript) => (transcript ? `🎤 കേട്ടത്: “${escapeHtml(transcript)}”` : '🎤');

/**
 * Reads one message and starts the entry from it. [getInput]: gives the
 * text, or the audio, to read (downloading may fail too). [voice]: whether
 * it was spoken, which picks the notices and shows what was heard. Returns
 * true when an entry began, false to carry on as before (the greeting and
 * menu).
 */
async function readAndStart(link, chatId, messageId, { voice, getInput }) {
  if (!underLimit(chatId)) {
    await safeSend(chatId, TOO_MANY);
    return false;
  }
  const notice = await safeSend(chatId, voice ? LISTENING : READING);
  const noticeId = notice?.message_id ?? null;

  let result;
  try {
    const [input, candidates] = await Promise.all([getInput(), candidatesFor(link.userId)]);
    result = await tripExtract.extractTrip(input, { today: businessNow(), candidates });
  } catch (error) {
    if (!(error instanceof gemini.AiError)) console.error(`AI trip ${voice ? 'voice' : 'read'} failed:`, error.message);
    if (noticeId) await safeEdit(chatId, noticeId, voice ? COULD_NOT_HEAR : COULD_NOT_READ);
    return false;
  }

  const { draft, transcript } = result;
  if (!draft.isTrip) {
    // Typed: just the menu, as before. Spoken: say what was heard, so he
    // knows it was heard and why nothing began.
    if (noticeId && voice) await safeEdit(chatId, noticeId, `${heardLine(transcript)}\n${NO_TRIP_HEARD}`);
    else if (noticeId) await safeDelete(chatId, [noticeId]);
    return false;
  }
  if (noticeId) await safeEdit(chatId, noticeId, voice ? `${heardLine(transcript)}\n\n${HEARD_DONE}` : READ_DONE);
  await entry.startTripFromDraft(link, chatId, draft, { startedBy: messageId, notice: noticeId });
  return true;
}

/**
 * Tries [text] as a whole trip. Returns true when an entry began, false to
 * carry on as before (the greeting and menu).
 */
async function tryTripFromText(link, chatId, text, messageId) {
  if (!gemini.isEnabled() || !looksLikeTrip(text)) return false;
  return readAndStart(link, chatId, messageId, { voice: false, getInput: async () => text });
}

/**
 * Tries a voice note ([message].voice) as a whole trip. Returns true when it
 * was dealt with (an entry began, or he was told it was too long), false to
 * carry on as before (the greeting and menu).
 */
async function tryTripFromVoice(link, chatId, message) {
  const voice = message.voice;
  if (!gemini.isEnabled() || !voice?.file_id) return false;
  if (voice.duration > MAX_VOICE_SECONDS) {
    await safeSend(chatId, TOO_LONG);
    return true;
  }
  return readAndStart(link, chatId, message.message_id, {
    voice: true,
    getInput: async () => {
      const audio = await api.downloadFile(voice.file_id, { maxBytes: MAX_VOICE_BYTES });
      // Telegram voice notes are Ogg Opus.
      return { audio: { mimeType: voice.mime_type || 'audio/ogg', data: audio.toString('base64') } };
    }
  });
}

/** A voice note while a step waits for a typed answer: say so, keep the entry. */
const voiceDuringEntry = (chatId) => safeSend(chatId, VOICE_MID_ENTRY);

module.exports = {
  tryTripFromText,
  tryTripFromVoice,
  voiceDuringEntry,
  looksLikeTrip,
  candidatesFor,
  DAILY_LIMIT,
  MAX_VOICE_SECONDS
};
