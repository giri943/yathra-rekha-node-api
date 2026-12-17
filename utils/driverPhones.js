// A driver's other phone numbers (a second SIM, home), beside the main one
// in `phone` that bills, statements and the Telegram bot use. Kept apart so
// older app versions, which only know `phone`, carry on unchanged.

/** At most this many besides the main number. */
const MAX_OTHER_PHONES = 4;

const OTHER_PHONE_BAD = 'മറ്റൊരു ഫോൺ നമ്പർ ശരിയല്ല. 10 അക്കം എങ്കിലും വേണം.';
const TOO_MANY_PHONES = `പ്രധാന നമ്പർ കൂടാതെ ${MAX_OTHER_PHONES} നമ്പർ വരെ ചേർക്കാം.`;

const digitsOf = (phone) => String(phone || '').replace(/\D/g, '');
/** The same number written two ways (+91, spaces) is one number. */
const sameNumber = (a, b) => {
  const x = digitsOf(a).slice(-10);
  return x.length > 0 && x === digitsOf(b).slice(-10);
};

/**
 * [value] from a request, made tidy: blanks dropped, repeats (and the main
 * number) removed. Returns { phones } or { error } in Malayalam.
 */
function cleanOtherPhones(value, mainPhone) {
  if (value === undefined || value === null) return { phones: [] };
  if (!Array.isArray(value)) return { error: OTHER_PHONE_BAD };
  const phones = [];
  for (const item of value) {
    if (typeof item !== 'string') return { error: OTHER_PHONE_BAD };
    const phone = item.trim().replace(/\s+/g, ' ');
    if (!phone) continue;
    if (phone.length > 20 || digitsOf(phone).length < 10) return { error: OTHER_PHONE_BAD };
    if (sameNumber(phone, mainPhone) || phones.some((p) => sameNumber(p, phone))) continue;
    phones.push(phone);
  }
  if (phones.length > MAX_OTHER_PHONES) return { error: TOO_MANY_PHONES };
  return { phones };
}

module.exports = { cleanOtherPhones, sameNumber, MAX_OTHER_PHONES, OTHER_PHONE_BAD, TOO_MANY_PHONES };
