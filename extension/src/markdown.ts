// Minimal markdown-to-HTML renderer (no external dependencies).
// Runs on the extension host (TypeScript), not inside the webview template.
// The webview receives ready HTML and just sets innerHTML.

export function renderMarkdown(md: string): string {
    if (!md) return '';

    // Escape HTML first for safety
    let text = escapeHtml(md);

    // Preprocess: merge "// File: <path>" headers that appear OUTSIDE code fences
    // (on the line before the opening ```) into the code block content.
    // Some LLMs (e.g. qwen3-coder) put the header outside, others inside.
    // This normalizes both patterns to the inside-fence format.
    text = text.replace(/(\/\/\s*(?:File|file|FILE):\s*[^\n]+)\n(```)/g, '$2\n$1\n');

    // Extract code blocks (```...```) before other processing to protect their content
    const codeBlocks: string[] = [];
    text = text.replace(/```(\w*)\n?([\s\S]*?)```/g, (_m, _lang, code) => {
        const idx = codeBlocks.length;
        codeBlocks.push(code.replace(/\n$/, ''));
        return `\x00CB${idx}\x00`;
    });

    // Extract inline code (`code`) before other processing
    const inlineCodes: string[] = [];
    text = text.replace(/`([^`\n]+)`/g, (_m, code) => {
        const idx = inlineCodes.length;
        inlineCodes.push(code);
        return `\x00IL${idx}\x00`;
    });

    // Headers
    text = text.replace(/^### (.+)$/gm, '<h3>$1</h3>');
    text = text.replace(/^## (.+)$/gm, '<h2>$1</h2>');
    text = text.replace(/^# (.+)$/gm, '<h1>$1</h1>');

    // Horizontal rule
    text = text.replace(/^---+$/gm, '<hr>');

    // Blockquote
    text = text.replace(/^&gt; (.+)$/gm, '<blockquote>$1</blockquote>');

    // Bold and italic
    text = text.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    text = text.replace(/__(.+?)__/g, '<strong>$1</strong>');
    text = text.replace(/\*(.+?)\*/g, '<em>$1</em>');
    text = text.replace(/_(.+?)_/g, '<em>$1</em>');

    // Links [text](url)
    text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank">$1</a>');

    // Process line by line for lists, tables, and paragraphs
    const lines = text.split('\n');
    const result: string[] = [];
    let inList = false;
    let listType: string | null = null;
    let inTable = false;
    let tableRows: string[] = [];

    function flushList() {
        if (inList && listType) { result.push(`</${listType}>`); inList = false; listType = null; }
    }
    function flushTable() {
        if (inTable && tableRows.length > 0) {
            let html = '<table>';
            tableRows.forEach((row, i) => {
                const tag = i === 0 ? 'th' : 'td';
                const cells = row.split('|').map(c => c.trim()).filter(c => c !== '');
                // Skip separator row (|---|---|)
                if (i === 1 && cells.every(c => /^:?-+:?$/.test(c))) return;
                html += '<tr>' + cells.map(c => `<${tag}>${c}</${tag}>`).join('') + '</tr>';
            });
            html += '</table>';
            result.push(html);
            tableRows = [];
            inTable = false;
        }
    }

    for (const line of lines) {
        // Skip lines already processed into HTML tags
        if (/^<h[1-3]>/.test(line)) { flushList(); flushTable(); result.push(line); continue; }
        if (/^<hr>/.test(line)) { flushList(); flushTable(); result.push(line); continue; }
        if (/^<blockquote>/.test(line)) { flushList(); flushTable(); result.push(line); continue; }

        // Table detection: require at least 2 pipe characters and a separator row
        // to avoid false positives on prose with pipes
        if (line.includes('|') && !line.startsWith('\x00') && line.split('|').length >= 3) {
            if (!inTable) { flushList(); inTable = true; tableRows = []; }
            tableRows.push(line);
            continue;
        } else if (inTable) {
            flushTable();
        }

        // Unordered list
        if (/^[\t ]*[-*+]\s+/.test(line)) {
            if (!inList || listType !== 'ul') { flushList(); inList = true; listType = 'ul'; result.push('<ul>'); }
            result.push('<li>' + line.replace(/^[\t ]*[-*+]\s+/, '') + '</li>');
            continue;
        }
        // Ordered list
        if (/^[\t ]*\d+\.\s+/.test(line)) {
            if (!inList || listType !== 'ol') { flushList(); inList = true; listType = 'ol'; result.push('<ol>'); }
            result.push('<li>' + line.replace(/^[\t ]*\d+\.\s+/, '') + '</li>');
            continue;
        }

        // Blank line = paragraph break
        if (line.trim() === '') {
            flushList(); flushTable();
            result.push('');
            continue;
        }

        // Regular text line
        flushList();
        flushTable();
        result.push(line);
    }
    flushList();
    flushTable();

    // Join and wrap text blocks in <p> tags
    let html = result.join('\n');
    // Wrap lines that aren't already HTML tags in <p> tags
    html = html.replace(/^(?!<[hubtpla])(.+)$/gm, (m) => `<p>${m}</p>`);
    // Clean up extra newlines between paragraphs
    html = html.replace(/<\/p>\n+<p>/g, '</p>\n<p>');
    html = html.replace(/\n+/g, '\n');
    // Remove empty paragraphs
    html = html.replace(/<p><\/p>/g, '');

    // Restore code blocks - add data-file attribute if the code starts with // File:
    html = html.replace(/\x00CB(\d+)\x00/g, (_m, idx) => {
        const code = codeBlocks[parseInt(idx)];
        // Check if this code block has a // File: header
        const fileMatch = code.match(/^\/\/\s*(?:File|file|FILE):\s*(.+?)(?:\n|$)/);
        if (fileMatch) {
            // Extract the clean file path (strip "selected lines" suffix)
            let filePath = fileMatch[1].trim().replace(/\s*\(selected lines.*\)\s*$/, '').trim();
            // Escape quotes in the path for the attribute
            filePath = filePath.replace(/"/g, '&quot;');
            return '<pre data-file="' + filePath + '"><code>' + code + '</code></pre>';
        }
        return '<pre><code>' + code + '</code></pre>';
    });

    // Restore inline code
    html = html.replace(/\x00IL(\d+)\x00/g, (_m, idx) => {
        return '<code>' + inlineCodes[parseInt(idx)] + '</code>';
    });

    return html;
}

function escapeHtml(s: string): string {
    return s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}