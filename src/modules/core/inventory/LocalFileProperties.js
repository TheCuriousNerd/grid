// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { resolveMimeType } from '../files/FileTypeSupport.js';
import { createFileDataView } from '../ui/FileDataView.js';
import {
    attachFilePreview,
    describeFileKind,
    describeFileStorageState,
    fileKindIcon,
    formatFileSize,
    formatTimestamp,
    makeCopyable
} from './FileInfoFormat.js';
import { renderIconValue } from '../ui/icons/GridIcon.js';

export const LOCAL_FILE_PROPERTIES_KIND = 'local-file-properties';

// Backoff for a catalog read that failed rather than came back empty.
export const CATALOG_RETRY_DELAYS_MS = [1000, 3000, 8000];

/**
 * Properties window for a Local Files catalog row.
 *
 * The catalog describes durable, content-addressed bytes rather than a stored
 * object, so there is nothing here to spawn-configure: the window is a live
 * read of one hash (Info) plus the shared transfer/storage view (Data), with
 * the same open/save actions the row's context menu offers.
 *
 * The row itself is never cached across renders — `getFile` re-reads it so a
 * reference that breaks, or bytes that arrive, show up on the next refresh.
 */
export class LocalFileProperties {
    constructor(grid, {
        hash,
        seed = null,
        getFile,
        canOpenInSpace = () => false,
        openInSpace = null,
        openExternal = null,
        saveToDisk = null,
        placeInWorld = null
    }) {
        this.grid = grid;
        this.hash = hash;
        this.seed = seed;
        this.getFile = getFile;
        this.canOpenInSpace = canOpenInSpace;
        this.openInSpace = openInSpace;
        this.openExternal = openExternal;
        this.saveToDisk = saveToDisk;
        this.placeInWorld = placeInWorld;
    }

    buildOptions(params) {
        const content = document.createElement('div');
        let file = this.seed;
        let resolved = !!this.seed;
        let failed = false;
        let retrying = false;
        let disposed = false;
        let generation = 0;
        let disposePane = () => {};
        let selectTab = null;

        const render = (win = this._openWindow()) => {
            disposePane();
            disposePane = () => {};
            content.replaceChildren();
            win?.setTitle?.(this._title(file));
            if (!file) {
                content.appendChild(this._message(failed
                    ? `Local storage did not answer. ${this._retryHint(retrying)}`
                    : resolved
                        ? 'These bytes are no longer in local storage.'
                        : 'Reading local storage…'));
                return;
            }
            if (failed) content.appendChild(this._staleNotice(retrying));

            const tabs = document.createElement('div');
            tabs.style.cssText =
                'display:flex;gap:2px;margin-bottom:10px;border-bottom:1px solid #444;';
            const pane = document.createElement('div');
            content.append(this._buildTools(file), tabs, pane);
            const builders = {
                Info: () => this._buildInfoPane(file),
                Data: () => this._buildDataPane(file)
            };
            const buttons = new Map();
            const select = (requested) => {
                const name = builders[requested] ? requested : 'Info';
                for (const [tabName, button] of buttons) {
                    const active = name === tabName;
                    button.style.color = active ? '#fff' : '#999';
                    button.style.borderBottomColor = active ? '#6366f1' : 'transparent';
                }
                pane.firstElementChild?._disposeFileDataView?.();
                pane.replaceChildren(builders[name]());
                params.tab = name;
            };
            selectTab = select;
            for (const name of Object.keys(builders)) {
                const button = document.createElement('button');
                button.type = 'button';
                button.textContent = name;
                button.style.cssText =
                    'flex:1;background:none;border:none;color:#999;padding:4px 8px;cursor:pointer;' +
                    'font:inherit;border-bottom:2px solid transparent;margin-bottom:-1px;';
                button.addEventListener('click', () => select(name));
                buttons.set(name, button);
                tabs.appendChild(button);
            }
            select(params.tab || 'Info');
            disposePane = () => pane.firstElementChild?._disposeFileDataView?.();
        };

        // The catalog read is asynchronous, so the first paint may be the
        // seed row (right-click) or a placeholder (window rebuilt from params).
        // A read that rejects is a service problem, not a missing row: keep the
        // last known row and retry, because reporting the bytes as gone while
        // core.files reloads would be a lie the window never corrects itself.
        const reload = (attempt = 0) => {
            const mine = ++generation;
            Promise.resolve().then(() => this.getFile()).then(
                (next) => {
                    if (disposed || mine !== generation) return;
                    file = next || null;
                    resolved = true;
                    failed = false;
                    retrying = false;
                    render();
                },
                () => {
                    if (disposed || mine !== generation) return;
                    const delay = CATALOG_RETRY_DELAYS_MS[attempt];
                    failed = true;
                    retrying = delay !== undefined;
                    render();
                    if (!retrying) return;
                    this._schedule(() => {
                        if (disposed || mine !== generation) return;
                        reload(attempt + 1);
                    }, delay);
                }
            );
        };

        render(null);
        reload();

        return {
            title: this._title(file),
            content,
            width: 380,
            height: 460,
            minWidth: 300,
            minHeight: 240,
            resizable: true,
            refresh: (win) => {
                render(win);
                reload();
            },
            setTab: (tab) => selectTab?.(tab),
            onDispose: () => {
                disposed = true;
                generation++;
                disposePane();
            }
        };
    }

    // Module-owned timer when one is available, so a retry cannot outlive the
    // module; the disposal guard covers the plain-timeout fallback.
    _schedule(callback, delay) {
        const ctx = this.grid?.ctx;
        if (typeof ctx?.setTimeout === 'function') ctx.setTimeout(callback, delay);
        else setTimeout(callback, delay);
    }

    _openWindow() {
        const manager = this.grid.modules.get('core.ui')?.windowManager;
        for (const win of manager?.windows || []) {
            if (win.kind === LOCAL_FILE_PROPERTIES_KIND && win.params?.hash === this.hash) {
                return win;
            }
        }
        return null;
    }

    _title(file) {
        const name = file?.name || this.seed?.name;
        return name ? `Properties — ${name}` : 'Properties — Local file';
    }

    _message(text) {
        const element = document.createElement('div');
        element.style.cssText =
            'padding:28px 16px;text-align:center;color:#cbd5e1;border:1px dashed #475569;' +
            'border-radius:8px;background:rgba(15,23,42,.55);';
        element.textContent = text;
        return element;
    }

    // Retries are bounded, so the copy has to stop promising one.
    _retryHint(retrying) {
        return retrying
            ? 'Retrying…'
            : 'Refresh Local Files in the Inventory to try again.';
    }

    _staleNotice(retrying = true) {
        const notice = document.createElement('div');
        notice.className = 'local-file-stale-notice';
        notice.textContent =
            'Local storage did not answer the last read — showing what it reported before. ' +
            this._retryHint(retrying);
        notice.style.cssText =
            'padding:7px 9px;margin-bottom:8px;border-radius:6px;font-size:10px;line-height:1.4;' +
            'color:#fde68a;background:rgba(180,83,9,.16);border:1px solid rgba(217,119,6,.35);';
        return notice;
    }

    _buildTools(file) {
        const tools = document.createElement('div');
        tools.style.cssText =
            'display:flex;justify-content:flex-end;align-items:center;gap:6px;flex-wrap:wrap;' +
            'margin-bottom:6px;';
        const unavailable = file.available === false;
        const action = (label, title, run) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = label;
            button.title = title;
            button.disabled = unavailable || typeof run !== 'function';
            button.style.cssText =
                'padding:4px 9px;border-radius:5px;font:inherit;border:1px solid #4b5563;' +
                'background:rgba(255,255,255,.04);color:#cbd5e1;' +
                `cursor:${button.disabled ? 'not-allowed' : 'pointer'};` +
                `opacity:${button.disabled ? '.55' : '1'};`;
            if (!button.disabled) button.addEventListener('click', () => void run(file));
            tools.appendChild(button);
        };
        if (this.canOpenInSpace(file)) {
            action('Open', 'Open this file in a viewer window', this.openInSpace);
        }
        action('Place in World', 'Place a copy of this file in front of you', this.placeInWorld);
        action('Open External', 'Open this file outside Grid', this.openExternal);
        action('Save to Disk', 'Download a copy of these bytes', this.saveToDisk);
        return tools;
    }

    _buildInfoPane(file) {
        const pane = document.createElement('div');
        pane.className = 'local-file-info-pane';

        const preview = document.createElement('div');
        preview.style.cssText =
            'display:flex;justify-content:center;align-items:center;min-height:48px;' +
            'margin-bottom:10px;';
        const icon = document.createElement('span');
        renderIconValue(icon, fileKindIcon(file.mimeType, file.name || ''), { size: 28 });
        icon.style.cssText = 'font-size:40px;line-height:1;';
        preview.appendChild(icon);
        pane.appendChild(preview);
        attachFilePreview(this.grid, preview, {
            id: `local:${file.hash}`,
            hash: file.hash,
            name: file.name,
            mimeType: file.mimeType,
            size: file.size
        });

        const row = (label, value, { mono = false, copy = false } = {}) => {
            if (value === null || value === undefined || value === '') return;
            const element = document.createElement('div');
            element.style.cssText =
                'display:flex;gap:8px;margin-bottom:6px;align-items:baseline;';
            const labelElement = document.createElement('span');
            labelElement.textContent = label;
            labelElement.style.cssText = 'width:70px;flex-shrink:0;color:#999;';
            const valueElement = document.createElement('span');
            valueElement.textContent = String(value);
            valueElement.style.cssText =
                'color:#eee;min-width:0;word-break:break-all;' +
                (mono ? 'font-family:monospace;font-size:11px;' : '');
            if (copy) makeCopyable(this.grid, valueElement, () => value);
            element.append(labelElement, valueElement);
            pane.appendChild(element);
        };

        const aliases = (file.aliases || []).filter(Boolean);
        row('Name', file.name);
        if (aliases.length) row('Also called', aliases.join(', '));
        row('Kind', describeFileKind(file.mimeType, file.name || ''));
        row('Type', resolveMimeType(file.mimeType, file.name));
        row('Size', formatFileSize(file.size));
        row('Storage', describeFileStorageState(file));
        if (file.available === false && file.reason) row('Reason', file.reason);
        if (file.inCurrentSpace) {
            const count = Math.max(1, Math.floor(Number(file.currentSpaceCount) || 1));
            row('In space', `${count} object${count === 1 ? '' : 's'} use these bytes`);
        }
        if (file.origin && file.origin !== 'unknown') row('Origin', file.origin);
        if (file.createdAt) row('Stored', formatTimestamp(file.createdAt));
        if (file.lastAccessAt) row('Last used', formatTimestamp(file.lastAccessAt));
        row('SHA-256', file.hash, { mono: true, copy: true });

        const note = document.createElement('div');
        note.textContent = file.storageKind === 'reference'
            ? 'Referenced files stay where you imported them from. Grid reads the original on disk, so moving or editing it breaks the reference.'
            : 'Local files are content-addressed bytes shared by every object with the same hash. Removing one of those objects does not delete them.';
        note.style.cssText =
            'margin-top:10px;padding:8px 9px;border-radius:6px;color:#94a3b8;font-size:10px;' +
            'line-height:1.4;background:rgba(71,85,105,.12);border:1px solid rgba(71,85,105,.3);';
        pane.appendChild(note);
        return pane;
    }

    // Read-only: a catalog row names bytes, not an owned file, so it has no
    // provider a transfer could be requested from — and requesting one would
    // record a failed transfer against a hash real file entities share.
    _buildDataPane(file) {
        const wrapper = document.createElement('div');
        wrapper.className = 'local-file-data-pane';
        const view = createFileDataView(this.grid, {
            id: `local:${file.hash}`,
            data: {
                name: file.name || 'File',
                size: file.size,
                hash: file.hash,
                mimeType: resolveMimeType(file.mimeType, file.name),
                state: file.available === false ? 'unavailable' : 'local'
            }
        }, { transferActions: false });
        wrapper.appendChild(view);
        wrapper._disposeFileDataView = () => view._disposeFileDataView?.();
        return wrapper;
    }
}
