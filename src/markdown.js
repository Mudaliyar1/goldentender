const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}[char]));

function safeUrl(raw, { image = false } = {}) {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (value.startsWith('/') && !value.startsWith('//')) return value;
  if (value.startsWith('#') && !image) return value;
  if (!image && /^(?:mailto:|tel:)/i.test(value)) return value;
  if (/^https?:\/\//i.test(value)) {
    if (image && !value.startsWith('/')) return '';
    return value;
  }
  return '';
}

function renderInline(raw) {
  const tokens = [];
  const stash = (html) => {
    const token = `%%MDTOKEN${tokens.length}%%`;
    tokens.push(html);
    return token;
  };
  let text = escapeHtml(raw);
  // Stash inline code spans first so syntax inside backticks stays literal.
  text = text.replace(/`([^`\n]+)`/g, (_match, code) => stash(`<code>${code}</code>`));
  // Markdown images: only local /... URLs satisfy the site's strict CSP.
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;([^&]*)&quot;)?\)/g, (_match, alt, href, title) => {
    const resolved = safeUrl(href, { image: true });
    if (!resolved) return alt;
    const titleAttr = title ? ` title="${title}"` : '';
    const uploaded = /^\/page-media\/[a-z0-9-]+\/[a-f0-9]{24}$/i.test(resolved);
    const source = uploaded ? resolved + '?w=640' : resolved;
    const responsive = uploaded ? ` srcset="${resolved}?w=320 320w, ${resolved}?w=640 640w, ${resolved}?w=960 960w" sizes="(max-width: 600px) 90vw, 640px"` : '';
    return stash(`<figure class="md-figure"><img src="${escapeHtml(source)}" alt="${alt}"${responsive} loading="lazy" decoding="async"${titleAttr}>${alt ? `<figcaption>${alt}</figcaption>` : ''}</figure>`);
  });
  // Markdown links
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label, href) => {
    const resolved = safeUrl(href, { image: false });
    if (!resolved) return label;
    const external = /^https?:\/\//i.test(resolved);
    const rel = external ? ' target="_blank" rel="noopener noreferrer"' : '';
    return stash(`<a href="${escapeHtml(resolved)}"${rel}>${label}</a>`);
  });
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  text = text.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s.,;:!?)]|$)/g, '$1<em>$2</em>');
  text = text.replace(/(^|[\s(])_([^_\n]+)_(?=[\s.,;:!?)]|$)/g, '$1<em>$2</em>');
  return text.replace(/%%MDTOKEN(\d+)%%/g, (_m, index) => tokens[Number(index)] || '');
}

const isTableRow = (line) => /^\|.*\|$/.test(line.trim());
const isTableSeparator = (line) => /^\|(?:\s*:?-{2,}:?\s*\|)+\s*$/.test(line.trim());
const splitCells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());

export function renderMarkdown(source, { headings } = {}) {
  const input = String(source ?? '').replace(/\r\n?/g, '\n').trim();
  if (!input) return '';
  const lines = input.split('\n');
  const html = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed) { index += 1; continue; }

    // Fenced code blocks
    if (trimmed.startsWith('```')) {
      index += 1;
      const codeLines = [];
      while (index < lines.length && !lines[index].trim().startsWith('```')) {
        codeLines.push(escapeHtml(lines[index]));
        index += 1;
      }
      if (index < lines.length) index += 1;
      html.push(`<pre><code>${codeLines.join('\n')}</code></pre>`);
      continue;
    }

    // Horizontal rule
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      html.push('<hr>');
      index += 1;
      continue;
    }

    // Headings (# starts at h2 because h1 is the page title)
    const heading = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = Math.min(5, heading[1].length + 1);
      let anchor = '';
      if (Array.isArray(headings) && level === 2) {
        const id = `policy-section-${headings.length + 1}`;
        headings.push({ id, title: markdownToPlainText(heading[2]) });
        anchor = ` id="${id}"`;
      }
      html.push(`<h${level}${anchor}>${renderInline(heading[2].trim())}</h${level}>`);
      index += 1;
      continue;
    }

    // Blockquotes
    if (trimmed.startsWith('>')) {
      const quoteLines = [];
      while (index < lines.length && lines[index].trim().startsWith('>')) {
        quoteLines.push(renderInline(lines[index].trim().replace(/^>\s?/, '')));
        index += 1;
      }
      html.push(`<blockquote><p>${quoteLines.join('<br>')}</p></blockquote>`);
      continue;
    }

    // Markdown table
    if (index + 1 < lines.length && isTableRow(line) && isTableSeparator(lines[index + 1])) {
      const headers = splitCells(line);
      index += 2;
      const rows = [];
      while (index < lines.length && isTableRow(lines[index])) {
        rows.push(splitCells(lines[index]));
        index += 1;
      }
      const headHtml = `<thead><tr>${headers.map((cell) => `<th>${renderInline(cell)}</th>`).join('')}</tr></thead>`;
      const bodyHtml = rows.length
        ? `<tbody>${rows.map((row) => `<tr>${headers.map((_, col) => `<td>${renderInline(row[col] || '')}</td>`).join('')}</tr>`).join('')}</tbody>`
        : '';
      html.push(`<div class="table-wrap"><table>${headHtml}${bodyHtml}</table></div>`);
      continue;
    }

    // Unordered list
    if (/^[-*]\s+/.test(trimmed)) {
      const items = [];
      while (index < lines.length && /^[-*]\s+/.test(lines[index].trim())) {
        items.push(`<li>${renderInline(lines[index].trim().replace(/^[-*]\s+/, ''))}</li>`);
        index += 1;
      }
      html.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (index < lines.length && /^\d+\.\s+/.test(lines[index].trim())) {
        items.push(`<li>${renderInline(lines[index].trim().replace(/^\d+\.\s+/, ''))}</li>`);
        index += 1;
      }
      html.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // Paragraph (stop before block starts)
    const paragraph = [];
    while (index < lines.length) {
      const current = lines[index];
      const curTrim = current.trim();
      if (!curTrim || curTrim.startsWith('```') || /^(?:-{3,}|\*{3,}|_{3,})$/.test(curTrim)
        || /^#{1,4}\s+/.test(curTrim) || curTrim.startsWith('>')
        || /^[-*]\s+/.test(curTrim) || /^\d+\.\s+/.test(curTrim)
        || (index + 1 < lines.length && isTableRow(current) && isTableSeparator(lines[index + 1]))) break;
      paragraph.push(renderInline(curTrim));
      index += 1;
    }
    if (paragraph.length) html.push(`<p>${paragraph.join('<br>')}</p>`);
  }

  return html.join('\n');
}

export function markdownToPlainText(source) {
  return String(source ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s*[-*]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/[*_`~|#>-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
