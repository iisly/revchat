export function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeAttr(str: string): string {
  return escapeHtml(str);
}

const MAX_TABLE_COLS = 12;
const MAX_TABLE_ROWS = 50;

type TableAlign = 'left' | 'center' | 'right';

function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return [];

  let start = 0;
  let end = trimmed.length;
  if (trimmed.startsWith('|') && !trimmed.startsWith('||')) {
    start = 1;
  }
  if (
    end > start &&
    trimmed.endsWith('|') &&
    !trimmed.endsWith('||') &&
    !trimmed.endsWith('\\|')
  ) {
    end -= 1;
  }

  const inner = trimmed.slice(start, end);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '\\' && inner[i + 1] === '|') {
      cur += '|';
      i += 1;
    } else if (ch === '|' && inner[i + 1] === '|') {
      cur += '||';
      i += 1;
    } else if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableSeparator(line: string, expectedCols: number): TableAlign[] | null {
  if (expectedCols < 1 || expectedCols > MAX_TABLE_COLS) return null;
  const cells = splitTableRow(line);
  if (cells.length !== expectedCols) return null;

  const aligns: TableAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    if (cell.startsWith(':') && cell.endsWith(':')) {
      aligns.push('center');
    } else if (cell.endsWith(':')) {
      aligns.push('right');
    } else {
      aligns.push('left');
    }
  }
  return aligns;
}

function applyInlineFormatting(input: string, myLower: string): string {
  let res = input;
  res = res.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  res = res.replace(/(^|[^*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?!\*)/g, '$1<em>$2</em>');
  res = res.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  res = res.replace(
    /\|\|([^\n|]+(?:\|[^\n|]+)*)\|\|/g,
    '<span class="msg-spoiler" role="button" tabindex="0" aria-label="Reveal spoiler">$1</span>'
  );
  res = res.replace(/(^|\s)(@[a-zA-Z0-9_\-\uAC00-\uD7A3]+)/g, (_m, lead, mention) => {
    const isMe = myLower && mention.slice(1).toLowerCase() === myLower;
    return `${lead}<span class="chat-mention${isMe ? ' mention-me' : ''}">${mention}</span>`;
  });
  return res;
}

/**
 * Tokenizer-based formatter:
 * 1. Protects fenced code blocks (```...```) and inline code (`...`) before escaping/inline rules.
 * 2. Escapes HTML safely.
 * 3. Renders tables (| a | b |), blockquotes (> ...), safe https?:// links (protected from italic/bold mangling),
 *    **bold**, *italic*, ~~strike~~, ||spoiler||, and @mentions.
 */
export function formatMessageBody(raw: string, myNickname?: string): string {
  const placeholders: string[] = [];
  const token = (idx: number) => `\uE000TOK${idx}\uE001`;
  const stash = (html: string) => {
    const idx = placeholders.length;
    placeholders.push(html);
    return token(idx);
  };

  let text = String(raw).replace(/[\uE000\uE001]/g, '');

  // 1. Fenced code blocks (multiline)
  text = text.replace(/```([a-zA-Z0-9_+-]*)\r?\n([\s\S]*?)```/g, (_m, _lang, code) =>
    stash(`<pre class="msg-code-block"><code>${escapeHtml(String(code).replace(/\n$/, ''))}</code></pre>`)
  );
  // Single-line fenced fallback ```code```
  text = text.replace(/```([^`\n]+)```/g, (_m, code) =>
    stash(`<pre class="msg-code-block"><code>${escapeHtml(String(code).trim())}</code></pre>`)
  );

  // 2. Inline code
  text = text.replace(/`([^`\n]+)`/g, (_m, code) =>
    stash(`<code class="msg-inline-code">${escapeHtml(String(code))}</code>`)
  );

  // 3. Escape all remaining HTML
  let safe = escapeHtml(text);

  // 4. Protect links before emphasis parsing so URLs with * or _ stay intact
  safe = safe.replace(/\b(https?:\/\/[^\s<>"'`\uE000\uE001]+)/g, (match) => {
    let url = match;
    let suffix = '';
    while (/[.,;:!?)|]$/.test(url)) {
      const last = url.slice(-1);
      if (last === ')' && (url.match(/\(/g)?.length || 0) >= (url.match(/\)/g)?.length || 0)) {
        break;
      }
      suffix = last + suffix;
      url = url.slice(0, -1);
    }
    const anchor = `<a href="${url}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${url}</a>`;
    return `${stash(anchor)}${suffix}`;
  });

  const myLower = myNickname ? myNickname.toLowerCase() : '';

  // 5. Tables and blockquotes
  const lines = safe.split(/\r?\n/);
  const built: string[] = [];
  let quoteBuf: string[] = [];
  const flushQuote = () => {
    if (quoteBuf.length > 0) {
      built.push(`<blockquote class="msg-blockquote">${quoteBuf.join('\n')}</blockquote>`);
      quoteBuf = [];
    }
  };

  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    const headerCells = i + 1 < lines.length ? splitTableRow(line) : [];
    const aligns =
      headerCells.length >= 1 && headerCells.length <= MAX_TABLE_COLS
        ? parseTableSeparator(lines[i + 1], headerCells.length)
        : null;

    if (aligns && !line.startsWith('&gt;')) {
      flushQuote();
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && bodyRows.length < MAX_TABLE_ROWS) {
        const rowLine = lines[i];
        if (!rowLine.trim() || !rowLine.includes('|') || rowLine.startsWith('&gt;')) {
          break;
        }
        const rawCells = splitTableRow(rowLine);
        if (rawCells.length === 0) break;
        const padded = headerCells.map((_, colIdx) => rawCells[colIdx] ?? '');
        bodyRows.push(padded);
        i++;
      }

      const alignClass = (colIdx: number) => {
        const align = aligns[colIdx];
        if (align === 'center') return ' class="align-center"';
        if (align === 'right') return ' class="align-right"';
        return '';
      };

      const theadHtml = headerCells
        .map(
          (cell, colIdx) =>
            `<th${alignClass(colIdx)}>${applyInlineFormatting(cell, myLower)}</th>`
        )
        .join('');
      const tbodyHtml = bodyRows
        .map(
          (row) =>
            `<tr>${row
              .map(
                (cell, colIdx) =>
                  `<td${alignClass(colIdx)}>${applyInlineFormatting(cell, myLower)}</td>`
              )
              .join('')}</tr>`
        )
        .join('');

      const tableHtml = `<div class="msg-table-wrap"><table class="msg-table"><thead><tr>${theadHtml}</tr></thead>${tbodyHtml ? `<tbody>${tbodyHtml}</tbody>` : ''}</table></div>`;
      built.push(stash(tableHtml));
      continue;
    }

    if (line.startsWith('&gt; ')) {
      quoteBuf.push(line.slice(5));
    } else if (line === '&gt;') {
      quoteBuf.push('');
    } else {
      flushQuote();
      built.push(line);
    }
    i++;
  }
  flushQuote();

  const isBlockItem = (item: string): boolean => {
    if (item.startsWith('<blockquote')) return true;
    if (/^\uE000TOK\d+\uE001$/.test(item)) {
      const html = placeholders[Number(item.slice(4, -1))] ?? '';
      return html.startsWith('<pre') || html.startsWith('<div class="msg-table-wrap"');
    }
    return false;
  };

  safe = '';
  for (let i = 0; i < built.length; i++) {
    const cur = built[i];
    if (i > 0 && !isBlockItem(built[i - 1]) && !isBlockItem(cur)) {
      safe += '\n';
    }
    safe += cur;
  }

  // 6. Inline emphasis, spoiler, and mentions
  safe = applyInlineFormatting(safe, myLower);

  // 7. Restore placeholders (loop once more for nested tokens inside stashed tables)
  while (/\uE000TOK(\d+)\uE001/.test(safe)) {
    safe = safe.replace(/\uE000TOK(\d+)\uE001/g, (_m, idxStr) => placeholders[Number(idxStr)] ?? '');
  }
  return safe;
}
