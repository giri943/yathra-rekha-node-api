/**
 * An address as typed in the app (the owner's, or a contract customer's),
 * cleaned for saving and for the bill: lines joined with ", ", spaces
 * squeezed, at most [ADDRESS_MAX] characters.
 *
 * Returns { value } or { error } (a Malayalam message):
 *   undefined          -> { value: undefined }  leave the saved one alone
 *                                               (older app builds send none)
 *   null or blank      -> { value: null }       clear it
 *   text               -> { value: 'cleaned' }
 */
const ADDRESS_MAX = 200;
const TOO_LONG = `വിലാസം ${ADDRESS_MAX} അക്ഷരത്തിൽ കൂടരുത്`;

function cleanAddress(raw) {
  if (raw === undefined) return { value: undefined };
  if (raw === null) return { value: null };
  if (typeof raw !== 'string') return { error: 'വിലാസം ശരിയായി നൽകുക' };
  const value = raw
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/[,\s]+$/, ''))
    .filter(Boolean)
    .join(', ')
    .replace(/[ \t]+/g, ' ')
    .trim();
  if (!value) return { value: null };
  if (value.length > ADDRESS_MAX) return { error: TOO_LONG };
  return { value };
}

module.exports = { cleanAddress, ADDRESS_MAX };
