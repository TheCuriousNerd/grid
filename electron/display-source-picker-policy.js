// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const MAX_SOURCES = 128;
const MAX_NAME_LENGTH = 160;
const MAX_IMAGE_DATA_URL_LENGTH = 400_000;
const MAX_TOTAL_IMAGE_DATA_URL_LENGTH = 1_200_000;
const PICKER_SCHEME = 'grid-capture-source:';
const PICKER_DATA_URL_PREFIX = 'data:text/html;charset=utf-8,';

// Chromium rejects URLs at roughly 2 MiB. Leave ample room below that hard
// boundary because the encoded HTML grows beyond the raw image-data length.
export const DISPLAY_SOURCE_PICKER_MAX_URL_LENGTH = 1_800_000;

function normalizeText(value, fallback) {
    const text = String(value || '');
    const wellFormed = typeof text.toWellFormed === 'function'
        ? text.toWellFormed()
        : text.replace(
            /[\ud800-\udbff](?![\udc00-\udfff])|(^|[^\ud800-\udbff])[\udc00-\udfff]/g,
            (match, prefix = '') => `${prefix}\ufffd`
        );
    const clean = wellFormed
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!clean) return fallback;
    const characters = [...clean];
    return characters.length <= MAX_NAME_LENGTH
        ? clean
        : `${characters.slice(0, MAX_NAME_LENGTH - 1).join('')}…`;
}

function safeImageDataUrl(image) {
    try {
        const value = image?.isEmpty?.() === false ? image.toDataURL?.() : null;
        return typeof value === 'string'
            && /^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/=]+$/i.test(value)
            && value.length <= MAX_IMAGE_DATA_URL_LENGTH
            ? value
            : null;
    } catch {
        return null;
    }
}

function escapeHtml(value) {
    return String(value)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

export function describeDisplaySources(sources) {
    const candidates = Array.isArray(sources) ? sources.slice(0, MAX_SOURCES) : [];
    let remainingImageBytes = MAX_TOTAL_IMAGE_DATA_URL_LENGTH;
    const takeImage = (image) => {
        const value = safeImageDataUrl(image);
        if (!value || value.length > remainingImageBytes) return null;
        remainingImageBytes -= value.length;
        return value;
    };
    const duplicateCounts = new Map();
    for (const source of candidates) {
        const kind = source?.id?.startsWith('screen:') ? 'Screen' : 'Window';
        const name = normalizeText(source?.name, `Unnamed ${kind.toLowerCase()}`);
        const key = `${kind}\0${name}`;
        duplicateCounts.set(key, (duplicateCounts.get(key) || 0) + 1);
    }
    const seen = new Map();
    return candidates.map((source, index) => {
        const kind = source?.id?.startsWith('screen:') ? 'Screen' : 'Window';
        const name = normalizeText(source?.name, `Unnamed ${kind.toLowerCase()}`);
        const key = `${kind}\0${name}`;
        const ordinal = (seen.get(key) || 0) + 1;
        seen.set(key, ordinal);
        const count = duplicateCounts.get(key) || 1;
        return {
            index,
            kind,
            name,
            duplicateLabel: count > 1 ? `${ordinal} of ${count}` : null,
            thumbnail: takeImage(source?.thumbnail),
            appIcon: kind === 'Window' ? takeImage(source?.appIcon) : null
        };
    });
}

export function parseDisplaySourceChoice(url, sourceCount) {
    if (!Number.isInteger(sourceCount) || sourceCount < 0) return undefined;
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== PICKER_SCHEME || parsed.search || parsed.hash) return undefined;
        if (parsed.hostname === 'cancel' && parsed.pathname === '/') return null;
        if (parsed.hostname !== 'select') return undefined;
        const match = parsed.pathname.match(/^\/(\d+)$/);
        if (!match) return undefined;
        const index = Number(match[1]);
        return Number.isSafeInteger(index) && index >= 0 && index < sourceCount
            ? index
            : undefined;
    } catch {
        return undefined;
    }
}

export function buildDisplaySourcePickerHtml(descriptors, {
    target = 'Grid',
    shared = false,
    shareComputerAudio = false,
    audioUnavailable = false,
    privacyMessage = ''
} = {}) {
    const cards = descriptors.map((source) => `
        <a class="source" href="${PICKER_SCHEME}//select/${source.index}">
            <span class="preview">
                ${source.thumbnail
                    ? `<img class="thumbnail" src="${source.thumbnail}" alt="">`
                    : '<span class="placeholder">No preview</span>'}
            </span>
            <span class="source-copy">
                <span class="kind">
                    ${source.appIcon ? `<img class="app-icon" src="${source.appIcon}" alt="">` : ''}
                    ${escapeHtml(source.kind)}
                    ${source.duplicateLabel
                        ? `<span class="duplicate">${escapeHtml(source.duplicateLabel)}</span>`
                        : ''}
                </span>
                <span class="name">${escapeHtml(source.name)}</span>
            </span>
        </a>`).join('');
    const audioNote = shareComputerAudio
        ? 'Computer audio will also be shared and may include sound from other applications.'
        : audioUnavailable
            ? 'Computer audio is unavailable on this platform.'
            : '';
    const safeTarget = normalizeText(target, 'Grid');
    const safePrivacyMessage = normalizeText(privacyMessage, '');
    return `<!doctype html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta
        http-equiv="Content-Security-Policy"
        content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'"
    >
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Share a screen or window</title>
    <style>
        :root { color-scheme: dark; font: 14px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
        * { box-sizing: border-box; }
        body { margin: 0; color: #f5f7fb; background: #12151b; }
        header {
            position: sticky; top: 0; z-index: 1; padding: 20px 24px 16px;
            background: rgba(18, 21, 27, .96); border-bottom: 1px solid #303641;
        }
        h1 { margin: 0 0 6px; font-size: 20px; }
        p { margin: 4px 0 0; color: #b8c0cc; line-height: 1.4; }
        .privacy { color: #f1c875; }
        main {
            display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
            gap: 14px; padding: 20px 24px 88px;
        }
        .source {
            min-width: 0; overflow: hidden; color: inherit; text-decoration: none;
            background: #1b2029; border: 1px solid #353d49; border-radius: 10px;
        }
        .source:hover { border-color: #6da8ff; background: #202938; }
        .source:focus-visible { outline: 3px solid #78adff; outline-offset: 2px; }
        .preview {
            display: grid; place-items: center; width: 100%; aspect-ratio: 16 / 9;
            overflow: hidden; background: #090b0f;
        }
        .thumbnail { width: 100%; height: 100%; object-fit: cover; }
        .placeholder { color: #77808e; }
        .source-copy { display: block; padding: 11px 12px 13px; }
        .kind {
            display: flex; align-items: center; gap: 6px; color: #9ea8b6;
            font-size: 12px; text-transform: uppercase; letter-spacing: .05em;
        }
        .app-icon { width: 16px; height: 16px; object-fit: contain; }
        .duplicate {
            margin-left: auto; padding: 2px 6px; color: #d8dee8; background: #343c48;
            border-radius: 999px; font-size: 10px; letter-spacing: 0;
        }
        .name {
            display: block; margin-top: 6px; overflow: hidden; font-weight: 600;
            text-overflow: ellipsis; white-space: nowrap;
        }
        footer {
            position: fixed; right: 0; bottom: 0; left: 0; display: flex;
            justify-content: flex-end; padding: 14px 24px; background: #12151bf2;
            border-top: 1px solid #303641;
        }
        .cancel {
            padding: 8px 16px; color: #f5f7fb; text-decoration: none; background: #2a303a;
            border: 1px solid #464f5d; border-radius: 7px;
        }
        .cancel:hover { background: #343c48; }
        .cancel:focus-visible { outline: 3px solid #78adff; outline-offset: 2px; }
    </style>
</head>
<body>
    <header>
        <h1>Choose what to share with ${escapeHtml(safeTarget)}</h1>
        <p>${shared ? 'This request came from a shared browser. ' : ''}Nothing is shared until you choose a source.</p>
        ${safePrivacyMessage ? `<p class="privacy">${escapeHtml(safePrivacyMessage)}</p>` : ''}
        ${audioNote ? `<p class="privacy">${escapeHtml(audioNote)}</p>` : ''}
    </header>
    <main>${cards}</main>
    <footer><a class="cancel" href="${PICKER_SCHEME}//cancel/">Cancel</a></footer>
</body>
</html>`;
}

function pickerDataUrl(descriptors, options) {
    return `${PICKER_DATA_URL_PREFIX}${encodeURIComponent(
        buildDisplaySourcePickerHtml(descriptors, options)
    )}`;
}

/**
 * Build a URL that Chromium can always accept. NativeImage data URLs are
 * already bounded, but percent-encoding can still make pathological base64
 * payloads exceed Chromium's URL limit. When that happens the picker retains
 * every source and its labels while falling back to placeholder previews.
 */
export function buildDisplaySourcePickerDataUrl(descriptors, options = {}) {
    const initial = pickerDataUrl(descriptors, options);
    if (initial.length <= DISPLAY_SOURCE_PICKER_MAX_URL_LENGTH) return initial;

    const withoutIcons = descriptors.map((descriptor) => ({
        ...descriptor,
        appIcon: null
    }));
    const iconless = pickerDataUrl(withoutIcons, options);
    if (iconless.length <= DISPLAY_SOURCE_PICKER_MAX_URL_LENGTH) return iconless;

    const withoutImages = withoutIcons.map((descriptor) => ({
        ...descriptor,
        thumbnail: null
    }));
    const fallback = pickerDataUrl(withoutImages, options);
    return fallback.length <= DISPLAY_SOURCE_PICKER_MAX_URL_LENGTH
        ? fallback
        : null;
}
