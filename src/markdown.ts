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

type TableAlign = 'left' | 'center' | 'right';

function lineStartsWithPipe(line: string): boolean {
  const t = line.trim();
  return t.startsWith('|') && !t.startsWith('||');
}

function lineEndsWithPipe(line: string): boolean {
  const t = line.trim();
  if (t.length <= 1 && lineStartsWithPipe(line)) return false;
  return t.endsWith('|') && !t.endsWith('||') && !t.endsWith('\\|');
}

function formatTableCellBr(input: string): string {
  return input.replace(/(?:&lt;br\s*\/?&gt;\s*)+/gi, '<br>');
}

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
  if (expectedCols < 1) return null;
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

function matchHeadingLine(line: string): RegExpMatchArray | null {
  return line.match(/^(#{1,4})\s+(.+)$/);
}

function isHrLine(line: string): boolean {
  return /^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line);
}

function matchUlItem(line: string): RegExpMatchArray | null {
  return line.match(/^\s*[-*]\s+(.+)$/);
}

function matchOlItem(line: string): RegExpMatchArray | null {
  return line.match(/^\s*\d+\.\s+(.+)$/);
}

function replaceMarkdownLinks(
  input: string,
  renderLink: (label: string, url: string) => string
): string {
  let out = '';
  let pos = 0;

  while (pos < input.length) {
    const openBracket = input.indexOf('[', pos);
    if (openBracket === -1) {
      out += input.slice(pos);
      break;
    }

    const closeBracket = input.indexOf(']', openBracket + 1);
    if (closeBracket === -1) {
      out += input.slice(pos);
      break;
    }

    const rawLabel = input.slice(openBracket + 1, closeBracket);
    const innerBracket = rawLabel.indexOf('[');
    if (innerBracket !== -1) {
      const nextPos = openBracket + 1 + innerBracket;
      out += input.slice(pos, nextPos);
      pos = nextPos;
      continue;
    }

    if (!rawLabel || rawLabel.includes('\n') || input[closeBracket + 1] !== '(') {
      out += input.slice(pos, openBracket + 1);
      pos = openBracket + 1;
      continue;
    }

    const urlStart = closeBracket + 2;
    const schemeLen = input.startsWith('https://', urlStart)
      ? 8
      : input.startsWith('http://', urlStart)
        ? 7
        : 0;
    if (schemeLen === 0) {
      out += input.slice(pos, openBracket + 1);
      pos = openBracket + 1;
      continue;
    }

    let j = urlStart;
    let depth = 0;
    let closeParen = -1;
    while (j < input.length) {
      const ch = input[j];
      if (/[\s<>"'`\uE000\uE001]/.test(ch)) break;
      if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        if (depth === 0) {
          closeParen = j;
          break;
        }
        depth--;
      }
      j++;
    }

    if (closeParen === -1 || closeParen - urlStart <= schemeLen) {
      out += input.slice(pos, openBracket + 1);
      pos = openBracket + 1;
      continue;
    }

    const url = input.slice(urlStart, closeParen);
    out += input.slice(pos, openBracket) + renderLink(rawLabel, url);
    pos = closeParen + 1;
  }

  return out;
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
 * 3. Renders tables (| a | b |), headings (#-####), dividers (---), lists (- / 1.),
 *    blockquotes (> ...), Markdown & bare https?:// links (protected from emphasis mangling),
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

  const myLower = myNickname ? myNickname.toLowerCase() : '';

  // 4a. Markdown links [text](https?://...) with balanced parentheses
  safe = replaceMarkdownLinks(safe, (label, url) => {
    const renderedLabel = applyInlineFormatting(label, myLower);
    const anchor = `<a href="${url}" title="${url}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${renderedLabel}</a>`;
    return stash(anchor);
  });

  // 4b. Protect bare links before emphasis parsing so URLs with * or _ stay intact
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

  // 5. Block elements (tables, dividers, headings, lists, blockquotes)
  const lines = safe.split(/\r?\n/);
  const built: string[] = [];
  let quoteBuf: string[] = [];
  let listBuf: { tag: 'ul' | 'ol'; items: string[] } | null = null;

  const flushQuote = () => {
    if (quoteBuf.length > 0) {
      built.push(`<blockquote class="msg-blockquote">${quoteBuf.join('\n')}</blockquote>`);
      quoteBuf = [];
    }
  };
  const flushList = () => {
    if (listBuf && listBuf.items.length > 0) {
      const { tag, items } = listBuf;
      const listHtml = `<${tag} class="msg-list">${items
        .map((it) => `<li>${applyInlineFormatting(it, myLower)}</li>`)
        .join('')}</${tag}>`;
      built.push(stash(listHtml));
    }
    listBuf = null;
  };
  const flushAllBlocks = () => {
    flushQuote();
    flushList();
  };

  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    const headerCells = i + 1 < lines.length ? splitTableRow(line) : [];
    const aligns =
      headerCells.length >= 1
        ? parseTableSeparator(lines[i + 1], headerCells.length)
        : null;

    if (aligns && !line.startsWith('&gt;')) {
      flushAllBlocks();
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length) {
        const startLine = lines[i];
        if (!startLine.trim() || !startLine.includes('|') || startLine.startsWith('&gt;')) {
          break;
        }
        let rowBuf = startLine;
        let nextIdx = i + 1;
        if (lineStartsWithPipe(rowBuf) && !lineEndsWithPipe(rowBuf)) {
          let candidate = rowBuf;
          const maxLook = Math.min(lines.length, nextIdx + 24);
          for (let look = nextIdx; look < maxLook; look++) {
            const lookLine = lines[look];
            if (!lookLine.trim()) continue;
            if (matchHeadingLine(lookLine) || isHrLine(lookLine) || lookLine.startsWith('&gt;')) {
              break;
            }
            if (
              lineStartsWithPipe(lookLine) &&
              lineEndsWithPipe(lookLine) &&
              splitTableRow(lookLine).length === headerCells.length
            ) {
              break;
            }
            candidate = `${candidate} ${lookLine.trim()}`;
            if (lineEndsWithPipe(candidate)) {
              rowBuf = candidate;
              nextIdx = look + 1;
              break;
            }
          }
        }
        const rawCells = splitTableRow(rowBuf);
        if (rawCells.length === 0) break;
        const padded = headerCells.map((_, colIdx) => rawCells[colIdx] ?? '');
        bodyRows.push(padded);
        i = nextIdx;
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
            `<th${alignClass(colIdx)}>${formatTableCellBr(applyInlineFormatting(cell, myLower))}</th>`
        )
        .join('');
      const tbodyHtml = bodyRows
        .map(
          (row) =>
            `<tr>${row
              .map(
                (cell, colIdx) =>
                  `<td${alignClass(colIdx)}>${formatTableCellBr(applyInlineFormatting(cell, myLower))}</td>`
              )
              .join('')}</tr>`
        )
        .join('');

      const tableHtml = `<div class="msg-table-wrap"><table class="msg-table"><thead><tr>${theadHtml}</tr></thead>${tbodyHtml ? `<tbody>${tbodyHtml}</tbody>` : ''}</table></div>`;
      built.push(stash(tableHtml));
      continue;
    }

    if (isHrLine(line)) {
      flushAllBlocks();
      built.push(stash('<hr class="msg-hr" />'));
      i++;
      continue;
    }

    const hMatch = matchHeadingLine(line);
    if (hMatch) {
      flushAllBlocks();
      const level = hMatch[1].length;
      built.push(
        stash(`<div class="msg-heading msg-h${level}">${applyInlineFormatting(hMatch[2].trim(), myLower)}</div>`)
      );
      i++;
      continue;
    }

    const ulMatch = matchUlItem(line);
    if (ulMatch) {
      flushQuote();
      if (listBuf && listBuf.tag !== 'ul') flushList();
      if (!listBuf) listBuf = { tag: 'ul', items: [] };
      listBuf.items.push(ulMatch[1]);
      i++;
      continue;
    }

    const olMatch = matchOlItem(line);
    if (olMatch) {
      flushQuote();
      if (listBuf && listBuf.tag !== 'ol') flushList();
      if (!listBuf) listBuf = { tag: 'ol', items: [] };
      listBuf.items.push(olMatch[1]);
      i++;
      continue;
    }

    if (!line.trim() && listBuf) {
      let peek = i + 1;
      while (peek < lines.length && !lines[peek].trim()) peek++;
      const sameList =
        peek < lines.length &&
        (listBuf.tag === 'ul' ? Boolean(matchUlItem(lines[peek])) : Boolean(matchOlItem(lines[peek])));
      if (sameList) {
        i++;
        continue;
      }
      flushList();
    }

    if (line.startsWith('&gt; ')) {
      flushList();
      quoteBuf.push(line.slice(5));
    } else if (line === '&gt;') {
      flushList();
      quoteBuf.push('');
    } else {
      flushAllBlocks();
      built.push(line);
    }
    i++;
  }
  flushAllBlocks();

  const isBlockItem = (item: string): boolean => {
    if (item.startsWith('<blockquote')) return true;
    if (/^\uE000TOK\d+\uE001$/.test(item)) {
      const html = placeholders[Number(item.slice(4, -1))] ?? '';
      return (
        html.startsWith('<pre') ||
        html.startsWith('<div class="msg-table-wrap"') ||
        html.startsWith('<div class="msg-heading') ||
        html.startsWith('<hr class="msg-hr"') ||
        html.startsWith('<ul class="msg-list"') ||
        html.startsWith('<ol class="msg-list"')
      );
    }
    return false;
  };

  const compactBuilt = built.filter((item, idx) => {
    if (item !== '') return true;
    const prevBlock = idx > 0 && isBlockItem(built[idx - 1]);
    const nextBlock = idx + 1 < built.length && isBlockItem(built[idx + 1]);
    return !prevBlock && !nextBlock;
  });

  safe = '';
  for (let i = 0; i < compactBuilt.length; i++) {
    const cur = compactBuilt[i];
    if (i > 0 && !isBlockItem(compactBuilt[i - 1]) && !isBlockItem(cur)) {
      safe += '\n';
    }
    safe += cur;
  }

  // 6. Inline emphasis, spoiler, and mentions
  safe = applyInlineFormatting(safe, myLower);

  // 7. Restore placeholders (loop once more for nested tokens inside stashed tables/lists/headings)
  while (/\uE000TOK(\d+)\uE001/.test(safe)) {
    safe = safe.replace(/\uE000TOK(\d+)\uE001/g, (_m, idxStr) => placeholders[Number(idxStr)] ?? '');
  }
  return safe;
}
