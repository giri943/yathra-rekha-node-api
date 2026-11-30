// Telegram's HTML rules, for the fake Telegram in the bot tests: a message
// Telegram would refuse ("can't parse entities") fails the test instead of
// silently never arriving.
//
// Allowed: b, i, u, s, code, pre, a, tg-spoiler, blockquote (optionally
// "expandable"). Tags must nest properly; a quote may not hold another
// quote; & < > in text must be escaped.

const ALLOWED = new Set(['b', 'i', 'u', 's', 'code', 'pre', 'a', 'tg-spoiler', 'blockquote']);

function checkTelegramHtml(text) {
  const stack = [];
  const tag = /<(\/?)([a-z-]+)([^>]*)>|<|>/g;
  let match;
  while ((match = tag.exec(text)) !== null) {
    if (match[0] === '<' || match[0] === '>') {
      throw new Error(`Unescaped "${match[0]}" at ${match.index}: ${text.slice(Math.max(0, match.index - 30), match.index + 30)}`);
    }
    const [, closing, name, attrs] = match;
    if (!ALLOWED.has(name)) throw new Error(`Tag <${name}> is not allowed by Telegram`);
    if (closing) {
      const open = stack.pop();
      if (open !== name) throw new Error(`</${name}> closes <${open || 'nothing'}>`);
    } else {
      if (name === 'blockquote') {
        if (attrs.trim() && attrs.trim() !== 'expandable') throw new Error(`<blockquote${attrs}>`);
        if (stack.includes('blockquote')) throw new Error('A quote inside a quote');
      }
      stack.push(name);
    }
  }
  if (stack.length) throw new Error(`Unclosed <${stack.join('>, <')}>`);
  // & must start an entity Telegram knows.
  const amp = /&(?!(amp|lt|gt|quot);)/.exec(text);
  if (amp) throw new Error(`Unescaped "&" at ${amp.index}`);
  if (text.replace(/<[^>]+>/g, '').length > 4096) throw new Error('Longer than 4096 characters');
  return text;
}

module.exports = { checkTelegramHtml };
