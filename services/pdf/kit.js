const fs = require('fs');
const path = require('path');
const { businessNow } = require('../../utils/clock');

// The drawing pieces every PDF shares (contract bill + trip sheet, savari
// bill, driver statement), so they look like one family: the navy band at
// the top, the amount at a glance, a summary strip, tables that continue
// on the next page, the navy amount card, and the footer on every page.

const FONTS = path.join(__dirname, '..', '..', 'assets', 'fonts');

/// Gayathri (Swathanthra Malayalam Computing): every word on a PDF. Chosen
/// because fontkit — which PDFKit uses for shaping — crashes on Noto
/// Sans/Serif Malayalam, and Malayalam needs real glyph reordering, not just
/// a glyph table. It also covers Latin, digits and ₹. One weight only.
const FONT_PATH = path.join(FONTS, 'Gayathri-Regular.ttf');

/// Noto Sans Malayalam, for FIGURES ONLY (digits, ₹ , . / : %): its digits
/// are all one width, so columns of amounts line up, and it has real
/// weights for the totals. Its Malayalam crashes fontkit ("reading
/// 'xCoordinate'"), so [figureRuns] makes sure it never gets a letter.
const FIGURE_FONTS = {
  regular: path.join(FONTS, 'NotoSansMalayalam-Regular.ttf'),
  semi: path.join(FONTS, 'NotoSansMalayalam-SemiBold.ttf'),
  bold: path.join(FONTS, 'NotoSansMalayalam-Bold.ttf'),
};

/// The app's icon, beside the "made with" line in the footer.
const APP_ICON = path.join(FONTS, 'app-icon.png');

const INK = '#0F172A';
const MUTED = '#475569';
const FAINT = '#64748B';
const NAVY = '#172554';
const ON_NAVY = '#C7D2FE';
const ACCENT = '#2F4FCD';
const RULE = '#E9ECF2';
const SHADE = '#F5F6FA';
const GREEN = '#067647';
const GREEN_BG = '#ECFDF3';
const AMBER = '#93370D';
const AMBER_BG = '#FEF6EE';

/// Characters Gayathri has no glyph for: they print as empty boxes. Arrows,
/// ticks and dots are drawn as shapes instead; "–" stands in for minus.
const MISSING_GLYPHS = /[→·✓✔−№]/;

/// A figure: an amount, a count, a date or a reading ("₹1,800", "48,210",
/// "03/11/2026", "10%"). Everything else is set in Gayathri.
const FIGURE = /₹?\d[\d,]*(?:[.:/]\d+)*%?/g;

/** [text] split into runs of figures and words: [{text, figure}]. */
function figureRuns(text) {
  const value = String(text ?? '');
  const runs = [];
  let last = 0;
  for (const match of value.matchAll(FIGURE)) {
    if (match.index > last) runs.push({ text: value.slice(last, match.index), figure: false });
    runs.push({ text: match[0], figure: true });
    last = match.index + match[0].length;
  }
  if (last < value.length) runs.push({ text: value.slice(last), figure: false });
  return runs;
}

/// Words the kit itself writes (header, footer), in the bill's language.
const WORDS = {
  ml: {
    phone: 'ഫോൺ',
    generated: 'തയ്യാറാക്കിയ തീയതി',
    page: 'പേജ്',
    madeWith: 'യാത്ര രേഖ ആപ്പിൽ തയ്യാറാക്കിയത്',
    days: ['ഞായർ', 'തിങ്കൾ', 'ചൊവ്വ', 'ബുധൻ', 'വ്യാഴം', 'വെള്ളി', 'ശനി'],
  },
  en: {
    phone: 'Phone',
    generated: 'Generated on',
    page: 'Page',
    madeWith: 'Made with Yathra Rekha',
    days: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
  },
};

function formatDate(date) {
  const d = new Date(date);
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  return `${day}/${month}/${d.getFullYear()}`;
}

/** A filename-safe ASCII version of [text] (Malayalam dropped), for headers. */
function asciiName(text, fallback) {
  const ascii = String(text || '')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/["\\/]/g, '')
    .trim()
    .slice(0, 40);
  return ascii || fallback;
}

const MONTHS = {
  ml: ['ജനുവരി', 'ഫെബ്രുവരി', 'മാർച്ച്', 'ഏപ്രിൽ', 'മെയ്', 'ജൂൺ',
    'ജൂലൈ', 'ഓഗസ്റ്റ്', 'സെപ്റ്റംബർ', 'ഒക്ടോബർ', 'നവംബർ', 'ഡിസംബർ'],
  en: ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'],
};

/** "നവംബർ 2026" / "November 2026". */
const monthName = (year, month, lang) => `${(MONTHS[lang] || MONTHS.en)[month - 1]} ${year}`;

const pad = (n) => String(n).padStart(2, '0');
/** "14-12-2026": a date as it can sit in a file name (no slashes). */
const fileDate = (date) => {
  const d = new Date(date);
  return `${pad(d.getDate())}-${pad(d.getMonth() + 1)}-${d.getFullYear()}`;
};

/** Whether [start]–[end] is one whole calendar month. */
function isWholeMonth(start, end) {
  const a = new Date(start);
  const b = new Date(end);
  return a.getDate() === 1
    && b.getFullYear() === a.getFullYear() && b.getMonth() === a.getMonth()
    && new Date(b.getFullYear(), b.getMonth(), b.getDate() + 1).getMonth() !== b.getMonth();
}

/**
 * A bill's period for its file name: the month's name when [start]–[end] is
 * one whole calendar month (what the app and Telegram ask for), otherwise the
 * two dates.
 */
function periodName(start, end, lang) {
  if (!start || !end) return null;
  const a = new Date(start);
  const b = new Date(end);
  return isWholeMonth(a, b) ? monthName(a.getFullYear(), a.getMonth() + 1, lang) : `${fileDate(a)} – ${fileDate(b)}`;
}

/** The same, as printed on the bill: "നവംബർ 2026" or "03/11/2026 – 15/11/2026". */
function periodText(start, end, lang) {
  if (!start || !end) return null;
  const a = new Date(start);
  return isWholeMonth(a, end) ? monthName(a.getFullYear(), a.getMonth() + 1, lang) : `${formatDate(a)} – ${formatDate(end)}`;
}

const FILE_WORDS = {
  bill: { ml: 'ബിൽ', en: 'Bill' },
  salary: { ml: 'ശമ്പള കണക്ക്', en: 'Salary statement' },
  year: { ml: 'സാമ്പത്തിക വർഷ റിപ്പോർട്ട്', en: 'Financial year report' },
};

/**
 * The file name of a PDF, the same in the app, Telegram and the browser:
 * who it is for first, so a folder of them sorts by customer or driver, then
 * what it is, then when. "സെന്റ് മേരീസ് സ്കൂൾ - ബിൽ - നവംബർ 2026.pdf".
 * Characters phones can't save in a file name are dropped.
 */
function pdfFilename(name, kind, when, lang) {
  const words = FILE_WORDS[kind] || FILE_WORDS.bill;
  const who = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return `${[who, words[lang === 'en' ? 'en' : 'ml'], when].filter(Boolean).join(' - ')}.pdf`;
}

/**
 * Content-Disposition for a PDF called [filename]. HTTP headers are
 * ISO-8859-1 only: a Malayalam name straight in the header made Node throw
 * ERR_INVALID_CHAR and the request 500. So the plain filename is [fallback]
 * (ASCII) and the real name rides in the RFC 5987 form clients actually read.
 */
function contentDisposition(filename, fallback) {
  const plain = asciiName(fallback, 'document.pdf');
  // encodeURIComponent leaves ' ( ) * alone, but RFC 5987 needs them escaped.
  const encoded = encodeURIComponent(filename)
    .replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `inline; filename="${plain}"; filename*=UTF-8''${encoded}`;
}

/** The first letter of [name] (a whole Malayalam syllable), for the badge. */
function initialOf(name) {
  const text = String(name || '').trim();
  if (!text) return '';
  const [first] = new Intl.Segmenter('ml', { granularity: 'grapheme' }).segment(text);
  return first.segment.toUpperCase();
}

/**
 * Sets up [doc] (a PDFKit document) and returns the drawing helpers.
 * [kmLabel] is the unit shown after distances ("km" / "കി.മീ"); [owner]
 * ({name, phone}) is who the PDF is from, shown in the band.
 *
 * Call [finish] last: it writes the footer (page x / y) on every page.
 */
function pdfKit(doc, { lang = 'en', kmLabel = 'km', owner = null } = {}) {
  const W = WORDS[lang] || WORDS.en;
  // "Page 1 / 2" needs the page count, known only at the end: keep every
  // page until then. A document flushes a page only when the next one is
  // added, so turning this on now still holds the first.
  doc.options.bufferPages = true;

  const hasFont = fs.existsSync(FONT_PATH);
  if (hasFont) doc.registerFont('bill', FONT_PATH);
  const font = hasFont ? 'bill' : 'Helvetica';
  const figureFont = {};
  for (const [weight, file] of Object.entries(FIGURE_FONTS)) {
    const usable = hasFont && fs.existsSync(file);
    if (usable) doc.registerFont(`figure-${weight}`, file);
    figureFont[weight] = usable ? `figure-${weight}` : font;
  }
  // Noto's digits stand taller than Gayathri's letters: a touch smaller
  // reads as the same size beside them.
  const FIGURE_SCALE = figureFont.regular === font ? 1 : 0.92;
  doc.font(font);

  // Without the embedded font, Helvetica has no ₹ glyph.
  const money = (amount) => {
    const rounded = Math.round((amount || 0) * 100) / 100;
    const digits = Number.isInteger(rounded) ? 0 : 2;
    const value = new Intl.NumberFormat('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(rounded);
    return hasFont ? `₹${value}` : `Rs. ${value}`;
  };
  const number = (value) => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 1 }).format(value || 0);
  const km = (value) => `${number(value)} ${kmLabel}`;
  const weekday = (date) => W.days[new Date(date).getDay()];

  doc.font(font);
  const ASCENT = doc._font.ascender / 1000;
  const lineHeight = (size) => doc.font(font).fontSize(size).currentLineHeight(true);

  // Follow the current page, which may be turned sideways (the trip sheet).
  const left = doc.page.margins.left;
  let right;
  let width;
  let bottom;
  const measure = () => {
    right = doc.page.width - doc.page.margins.right;
    width = right - left;
    bottom = doc.page.height - doc.page.margins.bottom;
  };
  measure();
  const landscape = () => doc.page.width > doc.page.height;

  // ------------------------------------------------------------ text

  const use = (run, size, weight) => {
    const figure = run.figure && figureFont[weight] !== font;
    doc.font(run.figure ? figureFont[weight] : font).fontSize(figure ? size * FIGURE_SCALE : size);
  };

  /**
   * One line of [text] at [x], top [y]: figures in the figure font, words in
   * Gayathri, on one baseline. [align] within [width]; [fit] shrinks it to
   * fit; if it still doesn't, it wraps in Gayathri instead. Returns the y
   * below it. Never starts a new page.
   */
  const write = (text, x, y, {
    size = 10.5, color = INK, weight = 'regular', width: w, align = 'left', fit = false, figures = true,
  } = {}) => {
    const value = String(text ?? '');
    const runs = (figures ? figureRuns(value) : [{ text: value, figure: false }]).filter((r) => r.text);
    if (!runs.length) return y;
    let s = size;
    const widthAt = (at) => runs.reduce((sum, r) => { use(r, at, weight); return sum + doc.widthOfString(r.text); }, 0);
    let total = widthAt(s);
    if (w && fit) while (total > w && s > 7) total = widthAt(s -= 0.5);
    if (w && total > w + 0.5) {
      doc.font(font).fontSize(s).fillColor(color).text(value, x, y, { width: w, align });
      return doc.y;
    }
    let at = x;
    if (w && align === 'right') at = x + w - total;
    if (w && align === 'center') at = x + (w - total) / 2;
    const baseline = y + ASCENT * s;
    // Split text reaches doc.text in pieces; say what the whole line was,
    // for anything reading the PDF as text (the tests do).
    if (runs.length > 1) doc.emit('text-run', value);
    doc.fillColor(color);
    for (const run of runs) {
      use(run, s, weight);
      doc.text(run.text, at, baseline, { lineBreak: false, baseline: 'alphabetic' });
      at += doc.widthOfString(run.text);
    }
    doc.font(font);
    return y + lineHeight(s);
  };

  /** How wide [text] is in one line, as [write] sets it. */
  const widthOf = (text, size = 10.5, weight = 'regular') => figureRuns(text)
    .reduce((sum, r) => { use(r, size, weight); return sum + doc.widthOfString(r.text); }, 0);

  /** Wrapped Gayathri text within [w]; [lines] caps it with "…". */
  const para = (text, x, y, { size = 10.5, color = INK, width: w, align = 'left', lines } = {}) => {
    doc.font(font).fontSize(size).fillColor(color);
    const options = { width: w, align };
    if (lines) Object.assign(options, { height: lineHeight(size) * lines, ellipsis: true });
    doc.text(String(text ?? ''), x, y, options);
    return y + Math.min(doc.heightOfString(String(text ?? ''), { width: w }), lines ? lineHeight(size) * lines : Infinity);
  };
  const paraHeight = (text, w, size = 10.5) => doc.font(font).fontSize(size).heightOfString(String(text ?? ''), { width: w });

  const rule = (y, { from = left, to = right, weight = 0.75, colour = RULE } = {}) => {
    doc.moveTo(from, y).lineTo(to, y).lineWidth(weight).strokeColor(colour).stroke();
  };

  // ----------------------------------------------------------- pages

  // What each page's footer says in the middle, and the band's words for
  // the short header on pages that continue.
  const pageMid = [];
  let current = { title: '', sub: null, mid: null };
  const pageIndex = () => doc.bufferedPageRange().count - 1;

  /**
   * The navy band across the top: who it is from, and what it is. [height]
   * makes it shorter, for a page that needs the room (the one-page bill).
   */
  const band = (title, sub, mid, { height } = {}) => {
    current = { title, sub, mid };
    pageMid[pageIndex()] = mid;
    const h = height || (landscape() ? 78 : 100);
    doc.rect(0, 0, doc.page.width, h).fill(NAVY);
    doc.rect(0, h, doc.page.width, 3).fill(ACCENT);
    const middle = h / 2;

    const titleSize = landscape() ? 21 : 24;
    const titleTop = sub ? middle - (lineHeight(titleSize) + 3 + lineHeight(11)) / 2 : middle - lineHeight(titleSize) / 2;
    const titleWidth = Math.max(widthOf(title, titleSize), sub ? widthOf(sub, 11) : 0);
    write(title, left, titleTop, { size: titleSize, color: '#FFFFFF', width, align: 'right', figures: false });
    if (sub) write(sub, left, titleTop + lineHeight(titleSize) + 3, { size: 11, color: ON_NAVY, width, align: 'right' });

    if (owner?.name) {
      const box = 36;
      doc.roundedRect(left, middle - box / 2, box, box, 9).fill(ACCENT);
      write(initialOf(owner.name), left, middle - lineHeight(18) / 2 + 1, { size: 18, color: '#FFFFFF', width: box, align: 'center', figures: false });
      const x = left + box + 12;
      const w = width - box - 12 - titleWidth - 24;
      // Name, phone and (when given) the business address, centred together.
      const addressH = owner.address ? Math.min(paraHeight(owner.address, w, 9.5), lineHeight(9.5) * 2) : 0;
      const blockH = lineHeight(18) + (owner.phone ? 2 + lineHeight(10) : 0) + (addressH ? 2 + addressH : 0);
      const top = middle - blockH / 2;
      let at = para(owner.name, x, top, { size: 18, color: '#FFFFFF', width: w, lines: 1 });
      if (owner.phone) at = write(`${W.phone} ${owner.phone}`, x, at + 2, { size: 10, color: ON_NAVY, width: w, fit: true });
      if (owner.address) para(owner.address, x, at + 2, { size: 9.5, color: ON_NAVY, width: w, lines: 2 });
    }
    return h + 3 + (height ? 14 : landscape() ? 16 : 22);
  };

  /** A slim band on a page that continues the one before. */
  const shortBand = () => {
    pageMid[pageIndex()] = current.mid;
    const h = 40;
    doc.rect(0, 0, doc.page.width, h).fill(NAVY);
    doc.rect(0, h, doc.page.width, 3).fill(ACCENT);
    const top = h / 2 - lineHeight(11) / 2;
    const what = [current.title, current.sub].filter(Boolean).join(', ');
    write(what, left, top, { size: 11, color: ON_NAVY, width, align: 'right' });
    if (owner?.name) para(owner.name, left, top, { size: 11, color: '#FFFFFF', width: width / 2, lines: 1 });
    return h + 3 + 14;
  };

  /**
   * A new page, the same way round as this one unless [layout] is given,
   * with the slim band unless [band] is false (the caller draws its own).
   * Returns the y to carry on from.
   */
  const newPage = (layout = doc.page.layout, { band: withBand = true } = {}) => {
    // Given options, PDFKit forgets the document's own size and margins.
    doc.addPage({ size: doc.page.size, margins: doc.page.margins, layout });
    doc.font(font);
    measure();
    return withBand ? shortBand() : doc.page.margins.top;
  };
  /** [y], or the top of a new page when [needed] points don't fit below it. */
  const ensure = (y, needed) => (y + needed > bottom ? newPage() : y);

  // ---------------------------------------------------------- blocks

  /** A small grey label and its value under it; returns the y below. */
  const labelled = (label, x, y, w) => write(label, x, y, { size: 9.5, color: MUTED, width: w, fit: true, figures: false });

  /**
   * Who it is for on the left ({label, value, note}), and the amount in a
   * light panel on the right ({label, value}). Returns the y below both.
   */
  const lead = (party, amount, y) => {
    const panelW = 190;
    const textW = width - panelW - 24;
    let at = labelled(party.label, left, y, textW) + 2;
    at = para(party.value, left, at, { size: 15, width: textW, lines: 2 });
    if (party.note) at = write(party.note, left, at + 2, { size: 10.5, color: MUTED, width: textW, fit: true });
    if (party.address) at = para(party.address, left, at + 2, { size: 10, color: MUTED, width: textW, lines: 2 });
    // Facts on the right, one under another: [{label, value, figures?}].
    const asides = [].concat(party.aside || []).filter(Boolean);
    let asideAt = y;
    for (const a of asides) {
      write(a.label, left, asideAt, { size: 9.5, color: MUTED, width, align: 'right', figures: false });
      asideAt = write(a.value, left, asideAt + 14, { size: 12, weight: a.figures ? 'semi' : 'regular', width, align: 'right', figures: !!a.figures }) + 6;
    }
    at = Math.max(at, asides.length ? asideAt - 6 : at);
    let panelBottom = y;
    if (amount) {
      const x = right - panelW;
      const h = 60;
      doc.lineWidth(0.75).roundedRect(x, y, panelW, h, 12).fillAndStroke(SHADE, RULE);
      write(amount.label, x + 16, y + 11, { size: 9.5, color: MUTED, width: panelW - 32, align: 'right', fit: true, figures: false });
      write(amount.value, x + 16, y + 25, { size: 22, color: NAVY, weight: 'bold', width: panelW - 32, align: 'right', fit: true });
      panelBottom = y + h;
    }
    return Math.max(at, panelBottom);
  };

  /**
   * A rounded strip of facts: [cells] = [{label, value, flex?, figures?}].
   * Returns the y below it.
   */
  const strip = (cells, y) => {
    const items = cells.filter(Boolean);
    if (!items.length) return y;
    const h = 46;
    const flex = items.reduce((sum, c) => sum + (c.flex || 1), 0);
    doc.roundedRect(left, y, width, h, 10).lineWidth(0.75).strokeColor(RULE).stroke();
    let x = left;
    items.forEach((cell, index) => {
      const w = (width * (cell.flex || 1)) / flex;
      if (index > 0) doc.moveTo(x, y).lineTo(x, y + h).lineWidth(0.75).strokeColor(RULE).stroke();
      labelled(cell.label, x + 12, y + 9, w - 24);
      write(cell.value, x + 12, y + 24, { size: 11.5, width: w - 24, fit: true, figures: cell.figures !== false });
      x += w;
    });
    return y + h;
  };

  /** A section heading with a hairline running on from it. */
  const section = (title, y) => {
    const at = ensure(y, 60);
    write(title, left, at, { size: 11, color: NAVY, figures: false });
    const titleW = widthOf(title, 11);
    rule(at + lineHeight(11) / 2 + 1, { from: left + titleW + 8 });
    return at + lineHeight(11) + 8;
  };

  /**
   * Tiles in a row: [items] = [{label, value, navy?, color?}]. The navy one
   * is what matters most. Returns the y below.
   */
  const tiles = (items, y) => {
    const list = items.filter(Boolean);
    if (!list.length) return y;
    const gap = 10;
    const h = 52;
    const at = ensure(y, h);
    const w = (width - gap * (list.length - 1)) / list.length;
    list.forEach((item, index) => {
      const x = left + index * (w + gap);
      if (item.navy) doc.roundedRect(x, at, w, h, 12).fill(NAVY);
      else doc.roundedRect(x, at, w, h, 12).lineWidth(0.75).strokeColor(RULE).stroke();
      write(item.label, x + 12, at + 9, { size: 9.5, color: item.navy ? ON_NAVY : MUTED, width: w - 24, fit: true, figures: false });
      write(item.value, x + 12, at + 24, {
        size: 15, color: item.navy ? '#FFFFFF' : (item.color || INK), weight: item.navy ? 'bold' : 'semi', width: w - 24, fit: true,
      });
    });
    return at + h;
  };

  /** A rounded status chip; [kind] 'paid' (green) or 'due' (amber). */
  const pill = (text, x, y, kind) => {
    const size = 9;
    const w = widthOf(text, size) + 14;
    const h = lineHeight(size) + 4;
    doc.roundedRect(x, y, w, h, h / 2).fill(kind === 'paid' ? GREEN_BG : AMBER_BG);
    write(text, x + 7, y + 2.5, { size, color: kind === 'paid' ? GREEN : AMBER });
    return y + h;
  };

  /**
   * A table: [cols] = [{key, title, width, align, mixed?}] (one column may
   * give width null to take what is left). A [mixed] column is one line of
   * figures and words; others wrap. [rows] = objects keyed by col.key; a
   * cell may be {text, tag} (a small grey word at its right) or
   * {text, pill: 'paid'|'due'}; a row with _muted is grey.
   * [total] is a shaded last row, keyed the same. [tail] is the height of
   * what follows (the totals): the last two rows go over with it rather
   * than leave it alone on a page. Repeats the header on each new page.
   * Returns the y below it.
   */
  const table = (cols, rows, y, { empty, total, head = true, tail = 0 } = {}) => {
    const fixed = cols.reduce((sum, c) => sum + (c.width || 0), 0);
    const sized = cols.map((c) => ({ ...c, width: c.width || width - fixed }));
    const padX = 6;
    const padY = 4.5;
    const size = 10.5;
    const one = lineHeight(size);

    const textOf = (cell) => (cell && typeof cell === 'object' ? cell.text : cell);
    const cellHeight = (c, cell) => {
      if (c.mixed || (cell && typeof cell === 'object' && cell.pill)) return one;
      const tagW = cell && typeof cell === 'object' && cell.tag ? widthOf(cell.tag, 9) + 6 : 0;
      return paraHeight(textOf(cell), c.width - padX * 2 - tagW, size);
    };

    const drawHead = (at) => {
      if (!head) return at;
      const heights = sized.map((c) => paraHeight(c.title, c.width - padX * 2, 9.5));
      const h = Math.max(...heights) + 6;
      let x = left;
      sized.forEach((c, i) => {
        para(c.title, x + padX, at + h - 6 - heights[i], { size: 9.5, color: MUTED, width: c.width - padX * 2, align: c.align || 'left' });
        x += c.width;
      });
      rule(at + h, { weight: 1, colour: NAVY });
      return at + h + 1;
    };

    const drawRow = (cells, at, { shaded = false } = {}) => {
      const h = Math.max(...sized.map((c) => cellHeight(c, cells[c.key]))) + padY * 2;
      if (shaded) doc.rect(left, at, width, h).fill(SHADE);
      let x = left;
      for (const c of sized) {
        const cell = cells[c.key];
        const inner = c.width - padX * 2;
        const color = shaded ? NAVY : (cells._muted ? MUTED : INK);
        if (cell && typeof cell === 'object' && cell.pill) {
          pill(cell.text, x + padX, at + padY - 2, cell.pill);
        } else if (c.mixed || shaded) {
          write(textOf(cell), x + padX, at + padY, {
            size: shaded ? 11 : size, color, weight: shaded ? 'semi' : 'regular', width: inner, align: c.align || 'left', fit: true,
          });
        } else {
          const tag = cell && typeof cell === 'object' ? cell.tag : null;
          const tagW = tag ? widthOf(tag, 9) + 6 : 0;
          para(textOf(cell), x + padX, at + padY, { size: shaded ? 11 : size, color, width: inner - tagW, align: c.align || 'left' });
          if (tag) write(tag, x + padX, at + padY + 1.5, { size: 9, color: FAINT, width: inner, align: 'right', figures: false });
        }
        x += c.width;
      }
      if (!shaded) rule(at + h);
      return at + h;
    };

    let at = drawHead(y);
    if (!rows.length && empty) {
      at = write(empty, left, at + 12, { size: 11, color: MUTED, width, align: 'center', figures: false }) + 12;
    }
    const rowHeight = (cells) => Math.max(...sized.map((c) => cellHeight(c, cells[c.key]))) + padY * 2;
    const totalH = total ? one + padY * 2 + 2 : 0;
    rows.forEach((cells, index) => {
      const h = rowHeight(cells);
      const last = rows.length - index <= 2 && index > 0;
      const rest = last ? rows.slice(index).reduce((sum, r) => sum + rowHeight(r), 0) + totalH + tail : h;
      if (at + h > bottom || (last && at + rest > bottom && index === rows.length - 2)) at = drawHead(newPage());
      at = drawRow(cells, at);
    });
    if (total) {
      const h = totalH;
      if (at + h > bottom) at = drawHead(newPage());
      at = drawRow(total, at, { shaded: true });
    }
    return at;
  };

  /**
   * The totals on the right: [lines] = [{label, value, color?}], then the
   * navy amount card {label, value}. Returns the y below.
   */
  const totals = (lines, card, y) => {
    const boxW = 250;
    const x = right - boxW;
    const lineH = 19;
    const cardH = 46;
    let at = ensure(y + 12, lines.length * lineH + 8 + cardH);
    for (const line of lines) {
      write(line.label, x + 2, at + 2, { size: 10.5, color: MUTED, width: boxW / 2, fit: true });
      write(line.value, x + boxW / 2, at + 2, { size: 10.5, color: line.color || INK, width: boxW / 2 - 2, align: 'right', fit: true });
      at += lineH;
    }
    at += 8;
    doc.roundedRect(x, at, boxW, cardH, 12).fill(NAVY);
    write(card.label, x + 16, at + (cardH - lineHeight(11)) / 2, { size: 11, color: ON_NAVY, width: boxW / 2, fit: true, figures: false });
    write(card.value, x + boxW / 2, at + (cardH - lineHeight(20)) / 2, { size: 20, color: '#FFFFFF', weight: 'bold', width: boxW / 2 - 16, align: 'right', fit: true });
    return at + cardH;
  };

  /**
   * The savari route, from ○ to ●, with the vehicle beside it. Circles and
   * a dotted line, not an arrow: Gayathri has no →. Returns the y below.
   */
  const route = ({ fromLabel, from, toLabel, to, vehicleLabel, vehicle, model }, y) => {
    const places = Boolean(from || to);
    if (!places && !vehicle) return y;
    const pad = 14;
    const leftW = places ? (vehicle ? width * 0.6 : width) : 0;
    const textX = left + 34;
    const textW = leftW - 34 - pad;
    const fromH = places ? 13 + paraHeight(from || '—', textW, 12) : 0;
    const toH = places ? 13 + paraHeight(to || '—', textW, 12) : 0;
    const leftH = places ? pad + fromH + 12 + toH + pad : 0;
    const rightH = vehicle ? pad + 13 + lineHeight(12) + (model ? lineHeight(10) : 0) + pad : 0;
    const h = Math.max(leftH, rightH);
    const at = ensure(y, h);
    doc.roundedRect(left, at, width, h, 12).lineWidth(0.75).strokeColor(RULE).stroke();
    if (places) {
      const cx = left + 18;
      const fromTop = at + pad;
      const toTop = fromTop + fromH + 12;
      doc.circle(cx, fromTop + 19, 4).lineWidth(1.6).strokeColor(NAVY).stroke();
      doc.moveTo(cx, fromTop + 27).lineTo(cx, toTop + 12).dash(1.2, { space: 2.2 }).lineWidth(1.2).strokeColor('#94A3B8').stroke();
      doc.undash();
      doc.circle(cx, toTop + 19, 4.5).fill(NAVY);
      labelled(fromLabel, textX, fromTop, textW);
      para(from || '—', textX, fromTop + 13, { size: 12, width: textW });
      labelled(toLabel, textX, toTop, textW);
      para(to || '—', textX, toTop + 13, { size: 12, width: textW });
    }
    if (vehicle) {
      const x = left + leftW + (places ? 16 : pad + 4);
      const w = right - x - pad;
      if (places) doc.moveTo(left + leftW, at + pad).lineTo(left + leftW, at + h - pad).lineWidth(0.75).strokeColor(RULE).stroke();
      labelled(vehicleLabel, x, at + pad, w);
      let vy = write(vehicle, x, at + pad + 13, { size: 12, width: w, fit: true, figures: false });
      if (model) vy = write(model, x, vy, { size: 10, color: MUTED, width: w, fit: true, figures: false });
    }
    return at + h;
  };

  /** A centred line of thanks under it all. */
  const thanks = (text, y) => {
    const at = ensure(y + 24, 20);
    return write(text, left, at, { size: 12, color: NAVY, width, align: 'center', figures: false });
  };

  /**
   * The footer on every page, pinned to the bottom inside the margin: when
   * it was made, what it is about, the app it was made with and the page.
   * [midOnMany]: what it is about only when there is more than one page
   * (on one page the band already says it).
   */
  const finish = ({ midOnMany = false } = {}) => {
    const { start, count } = doc.bufferedPageRange();
    const icon = fs.existsSync(APP_ICON) ? APP_ICON : null;
    for (let i = 0; i < count; i += 1) {
      doc.switchToPage(start + i);
      const l = doc.page.margins.left;
      const r = doc.page.width - doc.page.margins.right;
      const y = doc.page.height - 34;
      const textTop = y + 8;
      rule(y, { from: l, to: r });
      const size = 8.5;

      const madeWith = W.madeWith;
      const pageText = count > 1 ? `${W.page} ${i + 1} / ${count}` : '';
      const iconSize = 10;
      const pageW = pageText ? widthOf(pageText, size) : 0;
      const creditW = widthOf(madeWith, size);
      const rightW = creditW + (icon ? iconSize + 4 : 0) + (pageText ? 14 + pageW : 0);
      let x = r - rightW;
      if (icon) {
        doc.image(icon, x, textTop - 0.5, { width: iconSize, height: iconSize });
        x += iconSize + 4;
      }
      write(madeWith, x, textTop, { size, color: FAINT, figures: false });
      x += creditW;
      if (pageText) {
        doc.circle(x + 7, textTop + lineHeight(size) / 2 - 0.5, 1).fill(FAINT);
        write(pageText, x + 14, textTop, { size, color: MUTED });
      }

      const generated = `${W.generated} ${formatDate(businessNow())}`;
      const genW = widthOf(generated, size);
      write(generated, l, textTop, { size, color: MUTED });

      // The middle only when it has room between the two ends.
      const mid = pageMid[i];
      const room = (r - rightW - 16) - (l + genW + 16);
      if (mid && room > 60 && !(midOnMany && count === 1)) {
        write(mid, l + genW + 16, textTop, { size, color: FAINT, width: room, align: 'center', fit: true });
      }
    }
  };

  return {
    font, money, number, km, weekday, left, lineHeight, paraHeight,
    get right() { return right; },
    get width() { return width; },
    get bottom() { return bottom; },
    newPage, ensure, rule, write, para, widthOf, band, lead, strip, section, tiles, pill, table, totals, route,
    thanks, finish
  };
}

/** A finished PDFKit document as a Buffer: [draw] lays it out. */
async function pdfBuffer(PDFDocument, draw) {
  const doc = new PDFDocument({ margin: 50, size: 'A4' });
  const chunks = [];
  const done = new Promise((resolve, reject) => {
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', resolve);
    doc.on('error', reject);
  });
  const result = draw(doc);
  doc.end();
  await done;
  return { buffer: Buffer.concat(chunks), result };
}

module.exports = {
  pdfKit, pdfBuffer, formatDate, asciiName, contentDisposition,
  monthName, fileDate, periodName, periodText, pdfFilename, figureRuns, initialOf,
  INK, MUTED, RULE, SHADE, ACCENT, NAVY, ON_NAVY, FONT_PATH, FIGURE_FONTS, APP_ICON, MISSING_GLYPHS
};
