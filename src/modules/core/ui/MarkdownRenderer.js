import { Marked } from 'marked';

const MARKDOWN_EXTENSIONS = /\.(?:md|markdown|mdown|mkd|mkdn)$/i;
const SAFE_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const SAFE_IMAGE_PROTOCOLS = new Set(['http:', 'https:', 'blob:']);

function escapeAttribute(value) {
    return String(value)
        .replaceAll('&', '&amp;')
        .replaceAll('"', '&quot;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');
}

function escapeHtml(value) {
    return String(value)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

function safeUrl(value, allowedProtocols) {
    const href = String(value || '').trim();
    if (!href) return null;
    if (href.startsWith('#')) return href;
    try {
        const url = new URL(href);
        return allowedProtocols.has(url.protocol) ? url.href : null;
    } catch {
        return null;
    }
}

const renderer = {
    // Markdown files are untrusted user content. Show embedded HTML as source
    // instead of allowing it to create active DOM in Grid's application origin.
    html({ text }) {
        return escapeHtml(text);
    },

    link({ href, title, tokens }) {
        const label = this.parser.parseInline(tokens);
        const safeHref = safeUrl(href, SAFE_LINK_PROTOCOLS);
        if (!safeHref) return label;
        const titleAttribute = title ? ` title="${escapeAttribute(title)}"` : '';
        const targetAttributes = safeHref.startsWith('#')
            ? ''
            : ' target="_blank" rel="noopener noreferrer"';
        return `<a href="${escapeAttribute(safeHref)}"${titleAttribute}${targetAttributes}>${label}</a>`;
    },

    image({ href, title, text }) {
        const safeHref = safeUrl(href, SAFE_IMAGE_PROTOCOLS)
            || (/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(href || '') ? href : null);
        const alt = escapeAttribute(text || '');
        if (!safeHref) return `<span class="file-markdown-image-alt">${escapeHtml(text || '')}</span>`;
        const titleAttribute = title ? ` title="${escapeAttribute(title)}"` : '';
        return `<img src="${escapeAttribute(safeHref)}" alt="${alt}"${titleAttribute}>`;
    }
};

const markdown = new Marked({
    async: false,
    breaks: false,
    gfm: true,
    renderer
});

export function isMarkdownFile(data = {}) {
    const mime = String(data.mimeType || '').toLowerCase().split(';', 1)[0].trim();
    return mime === 'text/markdown' || mime === 'text/x-markdown' ||
        MARKDOWN_EXTENSIONS.test(String(data.name || ''));
}

export function renderMarkdown(source) {
    return markdown.parse(String(source || ''));
}
