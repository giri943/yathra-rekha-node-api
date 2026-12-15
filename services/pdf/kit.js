const fs = require('fs');
const path = require('path');
const { businessNow } = require('../../utils/clock');

// The drawing pieces every PDF shares (contract bill + trip sheet, savari
// bill, driver statement), so they look like one family: same font, colours,
// header, label/value pairs, table with page breaks, totals and footer.

/// Gayathri (Swathanthra Malayalam Computing). Chosen because fontkit — which
/// PDFKit uses for shaping — crashes on Noto Sans/Serif Malayalam, and
/// Malayalam needs real glyph reordering, not just a glyph table. It also
/// covers Latin, digits and ₹, so one font serves both languages.
const FONT_PATH = path.join(__dirname, '..', '..', 'assets', 'fonts', 'Gayathri-Regular.ttf');

const INK = '#0F172A';
const MUTED = '#475569';
const RULE = '#CBD5E1';
const SHADE = '#F1F5F9';
const ACCENT = '#2F4FCD';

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

/**
 * A bill's period for its file name: the month's name when [start]–[end] is
 * one whole calendar month (what the app and Telegram ask for), otherwise the
 * two dates.
 */
function periodName(start, end, lang) {
  if (!start || !end) return null;
  const a = new Date(start);
  const b = new Date(end);
  const wholeMonth = a.getDate() === 1
    && b.getFullYear() === a.getFullYear() && b.getMonth() === a.getMonth()
    && new Date(b.getFullYear(), b.getMonth(), b.getDate() + 1).getMonth() !== b.getMonth();
  return wholeMonth ? monthName(a.getFullYear(), a.getMonth() + 1, lang) : `${fileDate(a)} – ${fileDate(b)}`;
}

const FILE_WORDS = {
  bill: { ml: 'ബിൽ', en: 'Bill' },
  salary: { ml: 'ശമ്പള കണക്ക്', en: 'Salary statement' },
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

/**
 * Sets up [doc] (a PDFKit document) and returns the drawing helpers.
 * [kmLabel] is the unit shown after distances ("km" / "കി.മീ").
 */
function pdfKit(doc, { lang = 'en', kmLabel = 'km' } = {}) {
  const hasFont = fs.existsSync(FONT_PATH);
  if (hasFont) doc.registerFont('bill', FONT_PATH);
  const font = hasFont ? 'bill' : 'Helvetica';
  doc.font(font);

  // Without the embedded font, Helvetica has no ₹ glyph.
  const money = (amount) => {
    const value = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 }).format(amount || 0);
    return hasFont ? `₹${value}` : `Rs. ${value}`;
  };
  const number = (value) => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 1 }).format(value || 0);
  const km = (value) => `${number(value)} ${kmLabel}`;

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

  /** A new page, the same way round as this one unless [layout] is given. */
  const newPage = (layout = doc.page.layout) => {
    // Given options, PDFKit forgets the document's own size and margins.
    doc.addPage({ size: doc.page.size, margins: doc.page.margins, layout });
    doc.font(font);
    measure();
    return doc.page.margins.top;
  };
  /** [y], or the top of a new page when [needed] points don't fit below it. */
  const ensure = (y, needed) => (y + needed > bottom ? newPage() : y);

  const rule = (y, { from = left, weight = 1, colour = RULE } = {}) => {
    doc.moveTo(from, y).lineTo(right, y).lineWidth(weight).strokeColor(colour).stroke();
  };

  /** Big coloured title on the left, who it is from on the right, then a rule. */
  const header = (title, owner, phoneLabel) => {
    const top = doc.y;
    doc.fillColor(ACCENT).fontSize(26).text(title, left, top);
    if (owner?.name) {
      doc.fillColor(INK).fontSize(13).text(owner.name, left, top + 2, { width, align: 'right' });
    }
    if (owner?.phone) {
      doc.fillColor(MUTED).fontSize(10).text(`${phoneLabel}: ${owner.phone}`, left, doc.y, { width, align: 'right' });
    }
    const y = Math.max(doc.y, top + 34) + 10;
    rule(y);
    return y + 16;
  };

  // Malayalam at 9pt is hard to read; its letters need more size than Latin.
  const labelSize = lang === 'ml' ? 10.5 : 9;
  const label = (text, x, at, w) => {
    doc.fillColor(MUTED).fontSize(labelSize).text(text.toUpperCase(), x, at, { width: w });
    return doc.y + 2;
  };
  const value = (text, x, at, w, size = 12) => {
    doc.fillColor(INK).fontSize(size).text(text, x, at, { width: w });
    return doc.y;
  };
  const note = (text, x, at, w) => {
    doc.fillColor(MUTED).fontSize(10).text(text, x, at + 2, { width: w });
    return doc.y;
  };

  /**
   * Two columns of label/value pairs. Each side is a list of
   * {label, value, size?, note?}; returns the y below the taller side.
   */
  const pairs = (leftItems, rightItems, y) => {
    const half = width / 2 - 10;
    const rightX = left + width / 2 + 10;
    const column = (items, x) => {
      let at = y;
      items.filter(Boolean).forEach((item, index) => {
        if (index > 0) at += 8;
        at = label(item.label, x, at, half);
        at = value(item.value, x, at, half, item.size || 12);
        if (item.note) at = note(item.note, x, at, half);
      });
      return at;
    };
    return Math.max(column(leftItems, left), column(rightItems, rightX));
  };

  /**
   * A table: [cols] = [{key, title, width, align}] (the last column may give
   * width null to take what is left), [rows] = objects keyed by col.key.
   * Repeats the header on each new page. Returns the y below it.
   */
  const table = (cols, rows, y, { empty } = {}) => {
    const fixed = cols.reduce((sum, c) => sum + (c.width || 0), 0);
    const sized = cols.map((c) => ({ ...c, width: c.width || width - fixed }));
    const pad = 8;

    const drawRow = (cells, at, { head = false, shaded = false } = {}) => {
      doc.fontSize(head ? 10 : 11);
      // Rows grow to fit wrapped text instead of overlapping the next one.
      const textHeight = Math.max(...sized.map((c) =>
        doc.heightOfString(String(cells[c.key] ?? ''), { width: c.width - pad * 2 })));
      const height = textHeight + pad * 2;
      if (head || shaded) {
        doc.rect(left, at, width, height).fill(head ? SHADE : '#FAFBFD');
      }
      let x = left;
      for (const c of sized) {
        doc.fillColor(head ? MUTED : (cells._muted ? MUTED : INK))
          .text(String(cells[c.key] ?? ''), x + pad, at + pad, { width: c.width - pad * 2, align: c.align || 'left' });
        x += c.width;
      }
      return at + height;
    };

    const head = Object.fromEntries(sized.map((c) => [c.key, c.title]));
    let at = drawRow(head, y, { head: true });
    if (!rows.length && empty) {
      doc.fillColor(MUTED).fontSize(11).text(empty, left, at + 12, { width, align: 'center' });
      at = doc.y + 12;
    }
    rows.forEach((cells, index) => {
      if (at + 40 > bottom) {
        at = newPage();
        at = drawRow(head, at, { head: true });
      }
      at = drawRow(cells, at, { shaded: index % 2 === 1 });
    });
    rule(at);
    return at;
  };

  /**
   * The totals box on the right half: [lines] = [{label, value, strong?}].
   * A strong line gets a heavy rule above it and a large size.
   */
  const totals = (lines, y) => {
    let at = ensure(y, 30 + lines.length * 24) + 14;
    const boxX = left + width / 2;
    const boxW = width / 2;
    for (const line of lines) {
      if (line.strong) {
        rule(at, { from: boxX, weight: 1.5, colour: INK });
        at += 8;
      }
      doc.fillColor(line.strong ? INK : MUTED).fontSize(line.strong ? 16 : 11);
      doc.text(line.label, boxX, at, { width: boxW / 2 });
      doc.text(line.value, boxX + boxW / 2, at, { width: boxW / 2, align: 'right' });
      at = doc.y + 6;
    }
    return at;
  };

  /**
   * "Thank you" and the date it was made, centred. Squeezed in above the
   * bottom when the usual gap doesn't fit, rather than a page of its own.
   */
  const footer = (thanks, generatedLabel, y) => {
    const needed = thanks ? 40 : 16;
    let at = y + 30;
    if (at + needed > bottom) {
      at = y + 8 + needed <= bottom ? bottom - needed : newPage();
    }
    if (thanks) {
      doc.fillColor(INK).fontSize(12).text(thanks, left, at, { width, align: 'center' });
      at = doc.y + 4;
    }
    doc.fillColor(MUTED).fontSize(9).text(`${generatedLabel}: ${formatDate(businessNow())}`, left, at, { width, align: 'center' });
    return doc.y;
  };

  return {
    font, money, number, km, left,
    get right() { return right; },
    get width() { return width; },
    get bottom() { return bottom; },
    newPage, ensure, rule, header, label, value, note, pairs, table, totals, footer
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
  monthName, fileDate, periodName, pdfFilename,
  INK, MUTED, RULE, SHADE, ACCENT, FONT_PATH
};
