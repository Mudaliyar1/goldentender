const A4_PORTRAIT = [595.28, 841.89];
const A4_LANDSCAPE = [841.89, 595.28];

const CHAR_REPLACEMENTS = new Map([
  ['₹', 'Rs. '],
  ['—', '-'],
  ['–', '-'],
  ['·', '|'],
  ['•', '*'],
  ['→', '->'],
  ['←', '<-'],
  ['“', '"'],
  ['”', '"'],
  ['‘', "'"],
  ['’', "'"],
  ['…', '...'],
  ['×', 'x'],
]);

export function toPdfText(value) {
  let text = String(value ?? '');
  for (const [char, replacement] of CHAR_REPLACEMENTS) {
    text = text.replaceAll(char, replacement);
  }
  text = text.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  // Map non-ASCII accents where possible, strip unsupported glyphs so built-in Helvetica stays readable.
  return text.normalize('NFKD').replace(/[^\x20-\x7E]/g, '');
}

function pdfString(value) {
  return '(' + toPdfText(value)
    .replaceAll('\\', '\\\\')
    .replaceAll('(', '\\(')
    .replaceAll(')', '\\)') + ')';
}

function charWidth(code, fontSize) {
  // Approximate Helvetica glyph width buckets for accurate wrapping without external font tables.
  if (code === 32 || code === 105 || code === 108 || code === 106 || code === 116 || code === 102 || code === 114 || code === 46 || code === 44 || code === 58 || code === 59 || code === 33 || code === 124) {
    return fontSize * 0.28;
  }
  if (code === 109 || code === 119 || code === 77 || code === 87 || code === 64 || code === 37) {
    return fontSize * 0.78;
  }
  if ((code >= 65 && code <= 90) || code === 38) {
    return fontSize * 0.64;
  }
  return fontSize * 0.51;
}

function wrapText(raw, maxWidth, fontSize) {
  const clean = toPdfText(raw);
  if (!clean) return ['-'];
  const words = clean.split(' ');
  const lines = [];
  let current = '';
  let currentWidth = 0;
  const spaceWidth = charWidth(32, fontSize);

  const pushWordParts = (word) => {
    let chunk = '';
    let chunkWidth = 0;
    for (const ch of word) {
      const w = charWidth(ch.charCodeAt(0), fontSize);
      if (chunk && chunkWidth + w > maxWidth) {
        lines.push(chunk);
        chunk = ch;
        chunkWidth = w;
      } else {
        chunk += ch;
        chunkWidth += w;
      }
    }
    return { chunk, chunkWidth };
  };

  for (const word of words) {
    let wWidth = 0;
    for (const ch of word) wWidth += charWidth(ch.charCodeAt(0), fontSize);
    if (!current) {
      if (wWidth <= maxWidth) {
        current = word;
        currentWidth = wWidth;
      } else {
        const { chunk, chunkWidth } = pushWordParts(word);
        current = chunk;
        currentWidth = chunkWidth;
      }
    } else if (currentWidth + spaceWidth + wWidth <= maxWidth) {
      current += ' ' + word;
      currentWidth += spaceWidth + wWidth;
    } else {
      lines.push(current);
      if (wWidth <= maxWidth) {
        current = word;
        currentWidth = wWidth;
      } else {
        const { chunk, chunkWidth } = pushWordParts(word);
        current = chunk;
        currentWidth = chunkWidth;
      }
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : ['-'];
}

export function buildTablePdf({
  title = 'Report',
  subtitle = '',
  meta = [],
  columns = [],
  rows = [],
  landscape = true,
}) {
  const [pageWidth, pageHeight] = landscape ? A4_LANDSCAPE : A4_PORTRAIT;
  const marginX = 28;
  const marginTop = 32;
  const marginBottom = 30;
  const usableWidth = pageWidth - marginX * 2;
  const totalWeight = columns.reduce((sum, col) => sum + (col.width || 1), 0) || 1;
  const colWidths = columns.map((col) => ((col.width || 1) / totalWeight) * usableWidth);
  const cellPadX = 4;
  const cellPadY = 4;
  const headerFontSize = 8;
  const bodyFontSize = 7.6;
  const lineHeight = 10;

  const pages = [];
  let ops = [];
  let cursorY = pageHeight - marginTop;

  const drawText = (x, y, text, font = 'F1', size = 8, rgb = '0.14 0.14 0.14') => {
    ops.push(`BT /${font} ${size} Tf ${rgb} rg 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm ${pdfString(text)} Tj ET`);
  };

  const drawRect = (x, y, w, h, fillRgb, strokeRgb = null) => {
    if (fillRgb && strokeRgb) {
      ops.push(`${fillRgb} rg ${strokeRgb} RG 0.5 w ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re B`);
    } else if (fillRgb) {
      ops.push(`${fillRgb} rg ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`);
    } else if (strokeRgb) {
      ops.push(`${strokeRgb} RG 0.5 w ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re S`);
    }
  };

  const drawTableHeader = () => {
    const headerLines = columns.map((col, idx) => wrapText(col.label, Math.max(20, colWidths[idx] - cellPadX * 2), headerFontSize));
    const maxLines = Math.max(1, ...headerLines.map((l) => l.length));
    const rowHeight = maxLines * lineHeight + cellPadY * 2;
    const bottomY = cursorY - rowHeight;
    drawRect(marginX, bottomY, usableWidth, rowHeight, '0.145 0.145 0.145', '0.145 0.145 0.145');
    let colX = marginX;
    for (let i = 0; i < columns.length; i++) {
      const lines = headerLines[i];
      for (let l = 0; l < lines.length; l++) {
        drawText(colX + cellPadX, cursorY - cellPadY - (l + 1) * lineHeight + 2.5, lines[l], 'F2', headerFontSize, '1 1 1');
      }
      colX += colWidths[i];
    }
    cursorY = bottomY;
  };

  const startPage = (firstPage = false) => {
    ops = [];
    cursorY = pageHeight - marginTop;
    if (firstPage) {
      // Top golden accent strip + crisp document heading
      drawRect(marginX, cursorY - 3, usableWidth, 3, '0.96 0.627 0');
      cursorY -= 18;
      drawText(marginX, cursorY, title, 'F2', 14, '0.145 0.145 0.145');
      cursorY -= 14;
      if (subtitle) {
        drawText(marginX, cursorY, subtitle, 'F1', 9.2, '0.38 0.38 0.38');
        cursorY -= 12;
      }
      for (const line of meta) {
        if (!line) continue;
        drawText(marginX, cursorY, line, 'F1', 8.2, '0.32 0.32 0.32');
        cursorY -= 11;
      }
      cursorY -= 6;
    } else {
      drawText(marginX, cursorY - 8, `${title} (continued)`, 'F2', 9.5, '0.35 0.35 0.35');
      cursorY -= 18;
    }
    drawTableHeader();
  };

  const finishPage = () => {
    pages.push(ops);
  };

  startPage(true);

  if (!rows.length) {
    const emptyHeight = 26;
    drawRect(marginX, cursorY - emptyHeight, usableWidth, emptyHeight, '0.96 0.965 0.975', '0.85 0.87 0.89');
    drawText(marginX + 8, cursorY - 16, 'No matching records for the selected filters.', 'F1', 8.5, '0.4 0.4 0.4');
    cursorY -= emptyHeight;
  } else {
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
      const row = rows[rowIndex];
      const wrappedCells = columns.map((_col, idx) => wrapText(row[idx], Math.max(20, colWidths[idx] - cellPadX * 2), bodyFontSize));
      const maxLines = Math.max(1, ...wrappedCells.map((l) => l.length));
      const rowHeight = maxLines * lineHeight + cellPadY * 2;
      if (cursorY - rowHeight < marginBottom + 14) {
        finishPage();
        startPage(false);
      }
      const bottomY = cursorY - rowHeight;
      const fill = rowIndex % 2 === 1 ? '0.955 0.96 0.97' : '1 1 1';
      drawRect(marginX, bottomY, usableWidth, rowHeight, fill, '0.86 0.88 0.9');
      let colX = marginX;
      for (let i = 0; i < columns.length; i++) {
        if (i > 0) {
          ops.push(`0.89 0.9 0.92 RG 0.4 w ${colX.toFixed(2)} ${bottomY.toFixed(2)} m ${colX.toFixed(2)} ${cursorY.toFixed(2)} l S`);
        }
        const lines = wrappedCells[i];
        for (let l = 0; l < lines.length; l++) {
          drawText(colX + cellPadX, cursorY - cellPadY - (l + 1) * lineHeight + 2.5, lines[l], 'F1', bodyFontSize, '0.145 0.145 0.145');
        }
        colX += colWidths[i];
      }
      cursorY = bottomY;
    }
  }
  finishPage();

  // Stamp page numbers on each page and assemble valid PDF 1.4 objects.
  const pageCount = pages.length;
  const objects = [];
  const addObject = (body) => {
    objects.push(body);
    return objects.length;
  };

  const fontRegularId = addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const fontBoldId = addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  const pagesRootId = addObject(''); // Placeholder for /Pages
  const pageIds = [];

  for (let i = 0; i < pageCount; i++) {
    const pageOps = [...pages[i]];
    pageOps.push(`BT /F1 7.5 Tf 0.45 0.45 0.45 rg 1 0 0 1 ${marginX.toFixed(2)} 14.00 Tm ${pdfString(`Golden Tender | Page ${i + 1} of ${pageCount}`)} Tj ET`);
    const stream = pageOps.join('\n');
    const contentId = addObject(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
    const pageId = addObject(
      `<< /Type /Page /Parent ${pagesRootId} 0 R /MediaBox [0 0 ${pageWidth.toFixed(2)} ${pageHeight.toFixed(2)}] `
      + `/Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }
  objects[pagesRootId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  const catalogId = addObject(`<< /Type /Catalog /Pages ${pagesRootId} 0 R >>`);

  const chunks = ['%PDF-1.4\n'];
  const offsets = [0];
  let byteOffset = Buffer.byteLength(chunks[0], 'latin1');
  for (let i = 0; i < objects.length; i++) {
    offsets.push(byteOffset);
    const entry = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    chunks.push(entry);
    byteOffset += Buffer.byteLength(entry, 'latin1');
  }
  const xrefStart = byteOffset;
  chunks.push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
  for (let i = 1; i <= objects.length; i++) {
    chunks.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  chunks.push(`trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);
  return Buffer.from(chunks.join(''), 'latin1');
}
