// How this server opens outbound connections (Telegram, API Sathi).
//
// Node tries a host's addresses in turn ("happy eyeballs"), giving each only
// 250 ms before abandoning it for the next. Telegram's servers are in Europe
// and Render is often far away: a connection that needed 300 ms was dropped,
// the IPv6 address tried next can't be reached from Render, and the send
// failed with "ETIMEDOUT: fetch failed" (no address named) while Telegram's
// own messages to us kept arriving. So: IPv4 first, and a realistic wait for
// each attempt.

const dns = require('dns');
const net = require('net');

const ATTEMPT_TIMEOUT_MS = 3000;

let applied = false;

function configureOutboundNetwork() {
  if (applied) return;
  applied = true;
  dns.setDefaultResultOrder('ipv4first');
  if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function') {
    net.setDefaultAutoSelectFamilyAttemptTimeout(ATTEMPT_TIMEOUT_MS);
  }
}

module.exports = { configureOutboundNetwork, ATTEMPT_TIMEOUT_MS };
