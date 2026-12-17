/**
 * How the owner names his vehicles. Many call them by a short name of their
 * own ("P1", "P2") rather than the registration number, so the app and the
 * Telegram bot lead with that name. Bills and receipts for clients keep the
 * registration number alone: a client does not know "P1".
 */

/** Longest short name accepted: a label, not a description. */
const SHORT_NAME_MAX = 10;

/// "p 1" and "P1" are the same name: compared in capitals, spaces and
/// punctuation ignored (letters of any script kept).
const toShortKey = (shortName) =>
  String(shortName || '').toUpperCase().replace(/[\s\-_.·,/]/g, '');

/// Stored as typed, trimmed, in capitals, inner spaces collapsed; null for
/// a blank one.
const tidyShortName = (raw) => {
  if (raw === null || raw === undefined) return null;
  const tidy = String(raw).trim().replace(/\s+/g, ' ').toUpperCase();
  return tidy ? tidy : null;
};

/** "P1 · KL 07 B 1003", or the number alone when it has no short name. */
const vehicleLabel = (vehicle) => {
  if (!vehicle) return '';
  const number = vehicle.vehicleNumber || '';
  return vehicle.shortName ? `${vehicle.shortName} · ${number}` : number;
};

module.exports = { SHORT_NAME_MAX, toShortKey, tidyShortName, vehicleLabel };
