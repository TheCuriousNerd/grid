// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { privacy } from '../users/Privacy.js';
import { Marked } from 'marked';

const MARKDOWN_EXTENSIONS = /\.(?:md|markdown|mdown|mkd|mkdn)$/i;
const SAFE_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
// Only bytes Grid already holds render on their own. Remote images are kept
// behind an explicit click; see the `image` renderer below.
const INLINE_IMAGE_PROTOCOLS = new Set(['blob:']);
const REMOTE_IMAGE_PROTOCOLS = new Set(['http:', 'https:']);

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

function inlineImageUrl(href) {
    return safeUrl(href, INLINE_IMAGE_PROTOCOLS)
        || (/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(href || '') ? String(href).trim() : null);
}

function remoteImageLabel(href, text) {
    let host = '';
    try {
        host = new URL(href).host;
    } catch { /* label falls back to the alt text alone */ }
    const alt = String(text || '').trim();
    if (alt && host) return `Show image from ${host} — ${alt}`;
    return alt ? `Show image — ${alt}` : `Show image from ${host || 'a remote server'}`;
}

const renderer = {
    // Markdown files are untrusted user content. Show embedded HTML as source
    // instead of allowing it to create active DOM in Grid's application origin.
    html({ text }) {
        return escapeHtml(text);
    },

    // Links carry their target in `data-markdown-href`, never in `href`. A
    // real href would let a document from another profile or peer navigate
    // Grid's own window, and `target="_blank"` in the desktop app spawns an
    // unmanaged Electron popup — the main window installs no window-open
    // handler. hydrateMarkdownView() routes clicks through the managed
    // browser instead; without it a link is inert rather than dangerous.
    link({ href, title, tokens }) {
        const label = this.parser.parseInline(tokens);
        const safeHref = safeUrl(href, SAFE_LINK_PROTOCOLS);
        if (!safeHref) return label;
        const titleAttribute = ` title="${escapeAttribute(title || safeHref)}"`;
        const anchor = safeHref.startsWith('#');
        return `<a class="file-markdown-link" role="link" tabindex="0" ` +
            `data-markdown-href="${escapeAttribute(safeHref)}"` +
            `${anchor ? '' : ' rel="noopener noreferrer"'}${titleAttribute}>${label}</a>`;
    },

    // A remote image would beacon the reader's IP — and reach LAN/internal
    // URLs — the moment an untrusted document is previewed, so nothing is
    // fetched until the reader asks for it. Bytes Grid already holds
    // (`blob:`, inline `data:`) render immediately.
    image({ href, title, text }) {
        const alt = escapeAttribute(text || '');
        const titleAttribute = title ? ` title="${escapeAttribute(title)}"` : '';
        const inline = inlineImageUrl(href);
        if (inline) {
            return `<img src="${escapeAttribute(inline)}" alt="${alt}"${titleAttribute}>`;
        }
        const remote = safeUrl(href, REMOTE_IMAGE_PROTOCOLS);
        if (remote) {
            return `<button type="button" class="file-markdown-remote-image" ` +
                `data-markdown-image="${escapeAttribute(remote)}" ` +
                `data-markdown-alt="${alt}" title="${escapeAttribute(remote)}">` +
                `🖼 ${escapeHtml(remoteImageLabel(remote, text))}</button>`;
        }
        return `<span class="file-markdown-image-alt">${escapeHtml(text || '')}</span>`;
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

// Makes rendered Markdown interactive: link clicks are handed to `openUrl`
// (the caller routes them through Grid's managed browser) and blocked remote
// images load only on the click that asks for them. Rendered output is inert
// until this runs, so a viewer that never calls it simply has dead links.
export function hydrateMarkdownView(root, { openUrl, grid } = {}) {
    if (typeof root?.querySelectorAll !== 'function') return;
    const doc = root.ownerDocument || globalThis.document;

    for (const link of root.querySelectorAll('.file-markdown-link')) {
        const href = link.getAttribute?.('data-markdown-href');
        if (!href) continue;
        const activate = (event) => {
            event?.preventDefault?.();
            if (href.startsWith('#')) {
                const id = href.slice(1);
                const escaped = globalThis.CSS?.escape?.(id) ?? id;
                const target = id && root.querySelector?.(`#${escaped}`);
                target?.scrollIntoView?.({ block: 'start' });
                return;
            }
            openUrl?.(href);
        };
        link.addEventListener('click', activate);
        link.addEventListener('keydown', (event) => {
            if (event?.key === 'Enter' || event?.key === ' ') activate(event);
        });
    }

    const placeholders = [...root.querySelectorAll('.file-markdown-remote-image')];
    for (const placeholder of placeholders) {
        const src = placeholder.getAttribute?.('data-markdown-image');
        if (!src) continue;
        placeholder.addEventListener('click', async (event) => {
            event?.preventDefault?.();
            const policy = privacy(grid);
            if (policy && !await policy.allowScreen(null, src,
                placeholders.map(item => item.getAttribute('data-markdown-image')))) return;
            const image = doc?.createElement?.('img');
            if (!image) return;
            image.alt = placeholder.getAttribute?.('data-markdown-alt') || '';
            image.referrerPolicy = 'no-referrer';
            image.src = src;
            if (typeof placeholder.replaceWith === 'function') placeholder.replaceWith(image);
            else placeholder.parentNode?.replaceChild?.(image, placeholder);
        });
    }
}
