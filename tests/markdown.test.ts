import { describe, expect, it } from 'vitest';
import { escapeHtml, formatMessageBody } from '../src/markdown';

describe('markdown module', () => {
  it('escapes HTML tags safely', () => {
    expect(escapeHtml('<script>alert("xss")</script>')).toBe(
      '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'
    );
  });

  it('protects inline code asterisks from becoming italics', () => {
    const html = formatMessageBody('Check `a * b * c` and *real italic*');
    expect(html).toContain('<code class="msg-inline-code">a * b * c</code>');
    expect(html).toContain('<em>real italic</em>');
  });

  it('keeps multiplication asterisks literal without turning them into italics', () => {
    const html = formatMessageBody('2 * 3 * 4 and *real italic*');
    expect(html).toContain('2 * 3 * 4');
    expect(html).toContain('<em>real italic</em>');
  });

  it('protects fenced code blocks from bold/link conversion and HTML injection', () => {
    const html = formatMessageBody('```js\nconst x = "**not bold** <img onerror=1>";\n```');
    expect(html).toContain('<pre class="msg-code-block"><code>');
    expect(html).not.toContain('<strong>');
    expect(html).toContain('&lt;img onerror=1&gt;');
  });

  it('preserves URLs containing underscores or asterisks', () => {
    const html = formatMessageBody('See https://example.com/a_b*c and **bold**');
    expect(html).toContain('href="https://example.com/a_b*c"');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).not.toContain('<em>');
  });

  it('renders blockquotes, strikethrough, and highlights own @mention', () => {
    const html = formatMessageBody('> quoted line\n~~old~~ hello @Alice and @Bob', 'Alice');
    expect(html).toContain('<blockquote class="msg-blockquote">quoted line</blockquote>');
    expect(html).toContain('<del>old</del>');
    expect(html).toContain('<span class="chat-mention mention-me">@Alice</span>');
    expect(html).toContain('<span class="chat-mention">@Bob</span>');
  });

  it('renders spoilers safely while preserving code and ignoring empty ||||', () => {
    const html = formatMessageBody('||**secret** https://example.com|| and `||raw||` and ||||');
    expect(html).toContain(
      '<span class="msg-spoiler" role="button" tabindex="0" aria-label="Reveal spoiler"><strong>secret</strong> <a href="https://example.com" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">https://example.com</a></span>'
    );
    expect(html).toContain('<code class="msg-inline-code">||raw||</code>');
    expect(html).toContain('and ||||');
  });

  it('renders GFM tables with column alignments, inline formatting, and XSS escaping', () => {
    const md = [
      '| Name | Score | Ratio |',
      '| :--- | :---: | ---: |',
      '| **Alice** | `a | b` | ||100%|| |',
      '| <img onerror=1> | ok | 50% |',
    ].join('\n');
    const html = formatMessageBody(md);
    expect(html).toContain('<div class="msg-table-wrap"><table class="msg-table"><thead><tr>');
    expect(html).toContain('<th>Name</th><th class="align-center">Score</th><th class="align-right">Ratio</th>');
    expect(html).toContain('<td><strong>Alice</strong></td>');
    expect(html).toContain('<td class="align-center"><code class="msg-inline-code">a | b</code></td>');
    expect(html).toContain('<td class="align-right"><span class="msg-spoiler"');
    expect(html).toContain('<td>&lt;img onerror=1&gt;</td>');
    expect(html).not.toContain('\n');

    const plain = formatMessageBody('| just pipes | not a table |');
    expect(plain).toBe('| just pipes | not a table |');
  });

  it('renders headings, dividers, and bullet/numbered lists without breaking hashtags or italics', () => {
    const md = [
      '## Section 1',
      '',
      '#LOBBY and #123 stay plain',
      '',
      '---',
      '',
      '* **First** item',
      '',
      '- Second *italic* item',
      '',
      '1. Step one',
      '2. Step two',
    ].join('\n');
    const html = formatMessageBody(md);
    expect(html).toContain('<div class="msg-heading msg-h2">Section 1</div>');
    expect(html).toContain('#LOBBY and #123 stay plain');
    expect(html).toContain('<hr class="msg-hr" />');
    expect(html).toContain(
      '<ul class="msg-list"><li><strong>First</strong> item</li><li>Second <em>italic</em> item</li></ul>'
    );
    expect(html).toContain('<ol class="msg-list"><li>Step one</li><li>Step two</li></ol>');
  });

  it('renders markdown links safely and blocks unsafe protocols', () => {
    const html = formatMessageBody(
      'Visit [www.google.com](https://www.google.com) and [bad](javascript:alert(1))'
    );
    expect(html).toContain(
      '<a href="https://www.google.com" title="https://www.google.com" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">www.google.com</a>'
    );
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('and [bad](javascript:alert(1))');
  });

  it('handles balanced parentheses and preceding brackets in markdown links', () => {
    const wikiUrl = 'https://en.wikipedia.org/wiki/Python_(programming_language)';
    const wikiHtml = formatMessageBody(`[Python](${wikiUrl})`);
    expect(wikiHtml).toBe(
      `<a href="${wikiUrl}" title="${wikiUrl}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Python</a>`
    );

    const wrappedHtml = formatMessageBody(`(see [Python](${wikiUrl}))`);
    expect(wrappedHtml).toBe(
      `(see <a href="${wikiUrl}" title="${wikiUrl}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Python</a>)`
    );

    const nestedUrl = 'https://example.com/a(b(c))';
    const nestedHtml = formatMessageBody(`[Doc](${nestedUrl})`);
    expect(nestedHtml).toContain(`href="${nestedUrl}"`);

    const bracketHtml = formatMessageBody('[note [ok](https://example.com/ok)');
    expect(bracketHtml).toBe(
      '[note <a href="https://example.com/ok" title="https://example.com/ok" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">ok</a>'
    );
  });

  it('recovers AI-pasted tables with <br> line breaks and trailing pipes on following lines', () => {
    const md = [
      '| Event | Tahoe | Reno |',
      '| --- | --- | --- |',
      '| **Timeout** | `cwnd = 1`<br>',
      '',
      '<br>Slow Start | **OK**<br>',
      '',
      '<br>Fast Recovery',
      '',
      ' |',
    ].join('\n');
    const html = formatMessageBody(md);
    expect(html).toContain('<table class="msg-table">');
    expect(html).toContain(
      '<td><strong>Timeout</strong></td><td><code class="msg-inline-code">cwnd = 1</code><br>Slow Start</td><td><strong>OK</strong><br>Fast Recovery</td>'
    );
    expect(formatMessageBody('Outside <br> stays literal')).toBe('Outside &lt;br&gt; stays literal');
  });
});
