import { ModuleEntity } from './ModuleEntity.js';
import { ESSENTIAL_MODULES } from '../../../core/ModuleManager.js';
import {
    AVATAR_DISC_STYLES,
    normalizeAvatarDisc
} from '../../../core/avatarDisc.js';
import { serializeColor, splitSerializedColor } from '../../../core/color.js';
import {
    createDataManagerView,
    removeFileDataStyles
} from './FileDataView.js';
import {
    DEFAULT_CAMERA_FOV,
    MIN_CAMERA_FOV,
    MAX_CAMERA_FOV,
    DEFAULT_THIRD_PERSON_POSITION_OFFSET,
    DEFAULT_THIRD_PERSON_ROTATION_OFFSET,
    MIN_THIRD_PERSON_DISTANCE,
    MAX_THIRD_PERSON_DISTANCE,
    MAX_THIRD_PERSON_POSITION_OFFSET,
    MAX_THIRD_PERSON_ROTATION_OFFSET
} from '../scene/index.js';

export const MODULE_MIME = 'application/x-grid-module';

/**
 * CyberdeckWindow - your deck (C key, rebindable as 'toggleCyberdeck').
 *
 * Four tabs for yourself:
 * - Profile: editable display name, bio, identity key.
 * - Avatar: layered disc design, color, display name,
 *   first/third-person camera switching, Walk/Fly movement, and field-of-view
 *   controls.
 * - Modules: the runtime module manager — every loaded module with its
 *   live state, core modules marked ⬢, enable/disable/reload controls,
 *   uninstall for external modules, and install-from-URL. Rows drag out
 *   into the space as core:module "chips" (ModuleEntity) that behave like
 *   regular objects; drag a chip back onto the tab to reclaim it.
 * - Data: local-only traffic, storage, current-space file progress, model
 *   preview limits, cache cleanup, and automatic download/storage-cap settings.
 *
 * Opened for another user (View Profile anywhere) it shows their profile
 * read-only, built from the roster and live presence.
 *
 * Registered as window kind 'cyberdeck' with params { user, tab, dataTab }, so a
 * placed-in-world copy rebuilds after reload — and peers adopting it see
 * a read-only profile of the same user, never their own data in it.
 */

// Preset avatar colors offered in the Avatar tab.
const AVATAR_PRESETS = [
    '#6366f1', '#8b5cf6', '#ec4899', '#ef4444', '#f97316', '#f59e0b',
    '#facc15', '#22c55e', '#10b981', '#06b6d4', '#3b82f6', '#e5e7eb'
];

const AVAILABILITY = {
    online: { label: 'Online', color: '#22c55e' },
    away: { label: 'Away', color: '#f59e0b' },
    dnd: { label: 'Do Not Disturb', color: '#ef4444' },
    offline: { label: 'Offline', color: '#777' }
};

const MODULE_STATE_META = {
    active: { label: 'active', color: '#22c55e' },
    disabled: { label: 'disabled', color: '#f59e0b' },
    loading: { label: 'loading', color: '#60a5fa' },
    unloading: { label: 'unloading', color: '#60a5fa' },
    error: { label: 'error', color: '#ef4444' },
    missing: { label: 'not loaded', color: '#777' }
};

export class CyberdeckWindow {
    constructor(grid, windowManager) {
        this.grid = grid;
        this.windowManager = windowManager;
        this._moduleErrors = new Map(); // moduleId -> last error message
        // Live module-row drag (dataTransfer is unreadable during dragover,
        // so validity checks ride instance state instead).
        this._modDrag = null;
        this._refreshDeferred = false; // refresh requested mid-drag
        this._focusHandle = null; // { id, root }: restore keyboard focus after reorder
    }

    init() {
        this._injectStyles();

        const input = this.grid.modules.get('core.input');
        if (input?.api) {
            input.api.bind('KeyC', 'toggleCyberdeck');
            // Modified presses stay with the browser: Ctrl/Cmd+C is copy.
            this._toggleHandler = (e) => {
                if (e?.ctrlKey || e?.metaKey || e?.altKey) return;
                this.toggle();
            };
            input.api.on('toggleCyberdeck', this._toggleHandler);
        }

        this.windowManager?.registerKind?.('cyberdeck', (params, context) =>
            this._buildOptions(params, context));

        // Open windows re-render when profiles or presence change. These are
        // foreign private emitters, so the handlers are kept for destroy().
        this._refreshHandler = () => this._refreshAll();
        const users = this.grid.modules.get('core.users');
        if (users?.api?.on) {
            for (const event of ['profile-updated', 'user-joined', 'user-updated', 'user-left']) {
                users.api.on(event, this._refreshHandler);
            }
        }

        // core.presence loads AFTER core.ui (and its listener map resets on
        // its hot reload), so its subscription binds via the module bus —
        // same pattern as ObjectsMenu. Bus registrations are auto-removed
        // when core.ui unloads.
        this._bindPresence();
        this.grid.modules.on('module:loaded', ({ id }) => {
            if (id === 'core.presence') {
                this._bindPresence();
                this._refreshAll(); // catch up windows opened before presence loaded
            }
        });
        this.grid.modules.on('module:before-unload', ({ id }) => {
            if (id === 'core.presence') this._unbindPresence();
        });

        for (const event of ['camera:mode-changed', 'camera:fov-changed']) {
            this.grid.modules.on(event, () => this._refreshAll());
        }
        this.grid.modules.on(
            'camera:third-person-offsets-changed',
            (offsets) => this._syncThirdPersonOffsetControls(offsets)
        );
        // Walk Mode has a focused in-place sync so every desktop/placed copy
        // updates even when another control in that window currently has focus
        // (the general refresh deliberately skips roots with active inputs).
        this.grid.modules.on('camera:walk-mode-changed', ({ enabled } = {}) =>
            this._syncWalkModeControls(enabled));

        // Modules tab live refresh + error capture (bus, auto-cleaned).
        for (const event of ['module:loaded', 'module:unloaded', 'module:reloaded',
            'module:enabled', 'module:disabled', 'modules:ready',
            'modules:order-changed', 'modules:safe-mode']) {
            this.grid.modules.on(event, this._refreshHandler);
        }
        this.grid.modules.on('module:error', ({ id, error, phase }) => {
            this._moduleErrors.set(id, `${phase}: ${error?.message || error}`);
            this._refreshAll();
        });
        // A module that loads, reloads, or re-enables cleanly has recovered.
        for (const event of ['module:loaded', 'module:reloaded', 'module:enabled']) {
            this.grid.modules.on(event, ({ id }) => this._moduleErrors.delete(id));
        }

        // Module rows drag out via HTML5 DnD; releasing anywhere on the
        // 3D canvas places the chip in front of the camera.
        this._onDocDragOver = (e) => {
            if (!e.dataTransfer?.types?.includes(MODULE_MIME)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
        };
        this._onDocDrop = (e) => {
            if (!e.dataTransfer?.types?.includes(MODULE_MIME)) return;
            e.preventDefault();
            if (e.target?.closest?.('.cyb-root')) return; // internal drop
            this._dropModuleIntoWorld(e);
        };
        document.addEventListener('dragover', this._onDocDragOver);
        document.addEventListener('drop', this._onDocDrop);

        // dragend always fires on the drag source (even for cancelled or
        // world drops) and bubbles here: sweep drag classes and run any
        // refresh that was deferred while the drag was in flight.
        this._onDocDragEnd = () => {
            if (!this._modDrag) return;
            this._modDrag = null;
            for (const el of document.querySelectorAll(
                '.cyb-mod-drag-source, .cyb-mod-drop-hover, .cyb-drop-before, .cyb-drop-after')) {
                el.classList.remove('cyb-mod-drag-source', 'cyb-mod-drop-hover',
                    'cyb-drop-before', 'cyb-drop-after');
                delete el.dataset.dropPosition;
            }
            if (this._refreshDeferred) {
                this._refreshDeferred = false;
                this._refreshAll();
            }
        };
        document.addEventListener('dragend', this._onDocDragEnd);
    }

    // Called from the ui module's onReady: core.entities loads after
    // core.ui, so the chip type registers once every module is up (and
    // again after a core.ui hot reload — replace:true refreshes the class).
    registerEntityType() {
        this.grid.modules.get('core.entities')?.api?.registerType?.(
            'core:module', ModuleEntity, { owner: 'core.ui', replace: true });
    }

    destroy() {
        const input = this.grid.modules.get('core.input');
        if (input?.api && this._toggleHandler) {
            input.api.off('toggleCyberdeck', this._toggleHandler);
            this._toggleHandler = null;
        }
        if (this._refreshHandler) {
            const users = this.grid.modules.get('core.users');
            if (users?.api?.off) {
                for (const event of ['profile-updated', 'user-joined', 'user-updated', 'user-left']) {
                    users.api.off(event, this._refreshHandler);
                }
            }
            this._unbindPresence();
            this._refreshHandler = null;
        }
        document.removeEventListener('dragover', this._onDocDragOver);
        document.removeEventListener('drop', this._onDocDrop);
        document.removeEventListener('dragend', this._onDocDragEnd);
        document.getElementById('cyberdeck-styles')?.remove();
        removeFileDataStyles();
    }

    _bindPresence() {
        const presence = this.grid.modules.get('core.presence');
        if (!presence?.api?.on || !this._refreshHandler) return;
        for (const event of ['user-enter', 'user-leave', 'status-change']) {
            presence.api.on(event, this._refreshHandler);
        }
    }

    _unbindPresence() {
        const presence = this.grid.modules.get('core.presence');
        if (!presence?.api?.off || !this._refreshHandler) return;
        for (const event of ['user-enter', 'user-leave', 'status-change']) {
            presence.api.off(event, this._refreshHandler);
        }
    }

    // C toggles the desktop copy of YOUR deck; placed copies and other
    // users' profile windows stay.
    toggle() {
        const me = this.grid.modules.get('core.users')?.api?.getCurrentUser?.();
        const myKey = me?.publicKey || me?.id || null;
        const desktopWin = [...this.windowManager.windows].find(
            (w) => w.kind === 'cyberdeck' && !w.entityId && w.params?.user === myKey);
        if (desktopWin) {
            desktopWin.close();
            return;
        }
        this.open();
    }

    // Open the deck: own (all tabs) by default, or any user's read-only
    // profile by public key (falls back to user id for peers without one).
    open(userKey = null, tab = null) {
        const me = this.grid.modules.get('core.users')?.api?.getCurrentUser?.();
        const key = userKey || me?.publicKey || me?.id || null;
        if (!key) return null;

        // One desktop window per user: re-focus instead of stacking copies.
        const existing = [...this.windowManager.windows].find(
            (w) => w.kind === 'cyberdeck' && !w.entityId && w.params?.user === key);
        if (existing) {
            existing.el.dispatchEvent(new MouseEvent('mousedown')); // bring to front
            if (tab) {
                const root = existing.el.querySelector('.cyb-root');
                if (root?._cyb) {
                    root._cyb.tab = tab;
                    this._render(root);
                }
            }
            return existing;
        }

        const params = { user: key, tab: tab || 'profile', dataTab: 'overview' };
        return this.windowManager.create({
            ...this._buildOptions(params),
            x: Math.max(20, Math.round(window.innerWidth / 2 - 210)),
            y: 90,
            kind: 'cyberdeck',
            params
        });
    }

    // Window-kind builder. params.user is always a concrete key, so a copy
    // placed into the world shows the same user on every client.
    _buildOptions(params = {}, context = {}) {
        const me = this.grid.modules.get('core.users')?.api?.getCurrentUser?.();
        const myKeys = new Set([me?.publicKey, me?.id].filter(Boolean));
        // A peer-controlled placed window must never gain private tabs by
        // setting params.user to this client's public key. Adopted windows
        // show private data only when their authoritative anchor is ours.
        const privateTabs = !context.adopting || myKeys.has(context.entity?.data?.owner);
        const root = document.createElement('div');
        root.className = 'cyb-root';
        root._cyb = {
            user: params.user || null,
            tab: params.tab || 'profile',
            dataTab: params.dataTab || 'overview',
            privateTabs
        };
        // Read-only peer adoptions never rewrite the serialized owner view.
        root._paramsRef = privateTabs ? params : null;
        this._render(root);

        const info = this._resolveUser(root._cyb.user);
        return {
            title: info.isSelf && privateTabs ? 'Cyberdeck' : `Profile — ${info.name}`,
            content: root,
            width: 420,
            height: 500,
            minWidth: 340,
            minHeight: 360
        };
    }

    // Gather everything known about a user from the users roster and live
    // presence. Tolerates unknown keys (peer left, never announced).
    _resolveUser(key) {
        const users = this.grid.modules.get('core.users')?.api;
        const presenceApi = this.grid.modules.get('core.presence')?.api;
        const me = users?.getCurrentUser?.();

        if (me && (key === me.publicKey || key === me.id)) {
            return {
                isSelf: true,
                key: me.publicKey || me.id,
                profile: me,
                presence: presenceApi?.getLocalPresence?.() || null,
                name: me.name || 'You',
                online: true
            };
        }

        const profile = (users?.getRemoteUsers?.() || []).find(
            (u) => u.publicKey === key || u.id === key) || null;
        const presence = presenceApi?.getPresence?.(key) || null;
        return {
            isSelf: false,
            key,
            profile,
            presence,
            // Live presence beats the roster: renames ride the presence
            // ticks, while the roster only refreshes on the change diff.
            name: presence?.name || profile?.name || `User ${String(key).slice(0, 8)}`,
            online: !!presence
        };
    }

    _color(info) {
        if (info.isSelf) return info.profile?.color || '#6366f1';
        return info.presence?.color || info.profile?.color || '#6366f1';
    }

    // --- Rendering ---

    // Re-render every open deck window (they share no state). Skipped for
    // windows the user is currently typing in — those refresh on the next
    // event after the field commits on blur. Debounced with a timeout, not
    // rAF: the engine keeps running while the page is hidden, and rAF
    // wouldn't fire there.
    _refreshAll() {
        // ctx.setTimeout: auto-cleared on unload, so a refresh queued by a
        // continuation that outlives this instance (e.g. reloading core.ui
        // from its own Modules tab) can't re-render with dead closures.
        if (this._refreshQueued || this.grid.ctx?.disposed) return;
        this._refreshQueued = true;
        const schedule = this.grid.ctx?.setTimeout?.bind(this.grid.ctx) || setTimeout;
        schedule(() => {
            this._refreshQueued = false;
            // Rebuilding the rows mid-drag would destroy the drag source and
            // cancel the drag (in ANY window — the source may live in a
            // different deck than the drop target). The doc-level dragend
            // flushes this deferral. A source that was destroyed mid-drag
            // never fires dragend, so treat a disconnected source as a dead
            // drag rather than deferring refreshes forever.
            if (this._modDrag) {
                if (this._modDrag.sourceEl?.isConnected === false) {
                    this._modDrag = null;
                } else {
                    this._refreshDeferred = true;
                    return;
                }
            }
            for (const root of document.querySelectorAll('.cyb-root')) {
                const active = document.activeElement;
                if (active && root.contains(active) &&
                    (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
                    continue;
                }
                this._render(root);
            }
        }, 50);
    }

    _render(root) {
        const state = root._cyb;
        if (!state) return;
        const previousPane = root.querySelector('.cyb-pane');
        const previousScrollTop = root._cybRenderedTab === state.tab
            && Number.isFinite(previousPane?.scrollTop)
            ? previousPane.scrollTop
            : 0;
        const info = this._resolveUser(state.user);

        const tabs = info.isSelf && state.privateTabs
            ? [['profile', '👤 Profile'], ['avatar', '🎨 Avatar'],
                ['modules', '🧩 Modules'], ['data', '💾 Data']]
            : [['profile', '👤 Profile']];
        if (!tabs.some(([id]) => id === state.tab)) state.tab = 'profile';
        this._syncParams(root);

        root.querySelector('.file-data-manager')?._disposeFileDataView?.();
        root.innerHTML = '';

        if (tabs.length > 1) {
            const strip = document.createElement('div');
            strip.className = 'cyb-tabs';
            strip.setAttribute('role', 'tablist');
            strip.setAttribute('aria-label', 'Cyberdeck views');
            for (const [id, label] of tabs) {
                const tab = document.createElement('button');
                tab.type = 'button';
                tab.setAttribute('role', 'tab');
                tab.setAttribute('aria-selected', String(state.tab === id));
                tab.tabIndex = state.tab === id ? 0 : -1;
                tab.className = 'cyb-tab' + (state.tab === id ? ' active' : '');
                tab.textContent = label;
                tab.onclick = () => {
                    state.tab = id;
                    this._render(root);
                };
                tab.onkeydown = (event) => {
                    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                    event.preventDefault();
                    const buttons = [...strip.querySelectorAll('[role="tab"]')];
                    const index = buttons.indexOf(tab);
                    const nextIndex = event.key === 'Home' ? 0
                        : event.key === 'End' ? buttons.length - 1
                            : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
                    buttons[nextIndex]?.click();
                    queueMicrotask(() => root.querySelector('[role="tab"][aria-selected="true"]')?.focus());
                };
                strip.appendChild(tab);
            }
            root.appendChild(strip);
        }

        const pane = document.createElement('div');
        pane.className = 'cyb-pane';
        root.appendChild(pane);

        if (state.tab === 'avatar' && info.isSelf && state.privateTabs) {
            this._renderAvatarPane(pane, info);
        } else if (state.tab === 'modules' && info.isSelf && state.privateTabs) {
            this._renderModulesPane(pane);
        } else if (state.tab === 'data' && info.isSelf && state.privateTabs) {
            this._renderDataPane(pane, root);
        } else {
            this._renderProfilePane(pane, info);
        }
        root._cybRenderedTab = state.tab;
        pane.scrollTop = previousScrollTop;
    }

    _syncParams(root) {
        if (!root._paramsRef) return;
        root._paramsRef.user = root._cyb.user;
        root._paramsRef.tab = root._cyb.tab;
        root._paramsRef.dataTab = root._cyb.dataTab;
    }

    // --- Data tab ---

    _renderDataPane(pane, root) {
        pane.classList.add('cyb-pane-data');
        pane.appendChild(createDataManagerView(this.grid, {
            initialTab: root._cyb.dataTab,
            onTabChange: (dataTab) => {
                root._cyb.dataTab = dataTab;
                this._syncParams(root);
            },
            notify: (message) => this._notify(message)
        }));
    }

    // --- Profile tab ---

    _renderProfilePane(pane, info) {
        pane.appendChild(this._buildHeader(info));

        const form = document.createElement('div');
        form.className = 'cyb-fields';

        if (info.isSelf) {
            form.appendChild(this._buildNameField(info));
            form.appendChild(this._buildBioField(info));
        } else {
            const availability = info.presence?.availability || info.presence?.status
                || (info.online ? 'online' : 'offline');
            form.appendChild(this._readonlyField('Status', this._availabilityLabel(availability)));
            if (info.presence?.activity?.label) {
                form.appendChild(this._readonlyField('Activity', info.presence.activity.label));
            }
            const bio = info.presence?.bio || info.profile?.bio;
            if (bio) form.appendChild(this._readonlyField('Bio', bio, { multiline: true }));
            if (!info.online && info.profile?.lastSeen) {
                form.appendChild(this._readonlyField('Last seen', this._formatWhen(info.profile.lastSeen)));
            }
        }

        form.appendChild(this._buildIdentityField(info));
        if (info.profile?.created) {
            form.appendChild(this._readonlyField('Member since', this._formatWhen(info.profile.created)));
        }

        pane.appendChild(form);

        if (info.isSelf) {
            pane.appendChild(this._buildSecuritySection());

            const hint = document.createElement('div');
            hint.className = 'cyb-hint';
            hint.textContent = 'Changes save automatically and update your avatar for everyone in the space.';
            pane.appendChild(hint);
        } else if (!info.online) {
            const hint = document.createElement('div');
            hint.className = 'cyb-hint';
            hint.textContent = 'This user is not currently connected — showing the last known profile.';
            pane.appendChild(hint);
        }
    }

    _buildHeader(info) {
        const header = document.createElement('div');
        header.className = 'cyb-header';

        header.appendChild(this._avatarPreview(
            this._color(info),
            64,
            info.presence?.avatarDisc || info.profile?.avatarDisc
        ));

        const idBlock = document.createElement('div');
        idBlock.className = 'cyb-header-id';

        const name = document.createElement('div');
        name.className = 'cyb-header-name';
        name.textContent = info.name;
        name.title = info.name;

        const status = document.createElement('div');
        status.className = 'cyb-header-status';
        const availability = info.isSelf
            ? (info.presence?.availability || 'online')
            : (info.presence?.availability || info.presence?.status || (info.online ? 'online' : 'offline'));
        const meta = AVAILABILITY[availability] || AVAILABILITY.online;
        const dot = document.createElement('span');
        dot.className = 'cyb-status-dot';
        dot.style.background = meta.color;
        status.append(dot, document.createTextNode(info.isSelf ? `${meta.label} (you)` : meta.label));

        idBlock.append(name, status);
        header.appendChild(idBlock);
        return header;
    }

    // Disc-avatar likeness: colored ring with a facing notch, seen at an angle.
    // The color can come from a remote peer's broadcast, so it is validated
    // before being interpolated into markup.
    _avatarPreview(color, size = 64, avatarDisc = null) {
        const safe = splitSerializedColor(color, '#6366f1').serialized;
        const appearance = normalizeAvatarDisc(avatarDisc, safe);
        const body = appearance.body;
        const accent = appearance.accent;
        const marker = appearance.marker;
        const detail = appearance.detail / 100;
        const wrap = document.createElement('div');
        wrap.className = 'cyb-avatar';
        wrap.style.width = `${size}px`;
        wrap.style.height = `${size}px`;
        const ellipse = (rx, ry, stroke, width, opacity, dash = '', offset = '') =>
            `<ellipse cx="60" cy="66" rx="${rx}" ry="${ry}" fill="none" ` +
            `stroke="${stroke}" stroke-width="${width}" opacity="${opacity}"` +
            `${dash ? ` stroke-dasharray="${dash}"` : ''}` +
            `${offset ? ` stroke-dashoffset="${offset}"` : ''}/>`;
        let tracks = ellipse(46, 18, safe, 6, 0.9);
        if (appearance.style === 'data') {
            tracks = ellipse(46, 18, safe, 5, 0.92)
                + ellipse(35, 13.5, safe, 7, 0.7,
                    `${8 + Math.round(detail * 6)} ${4 - detail}`)
                + ellipse(25, 9.5, accent, 4, 0.92);
        } else if (appearance.style === 'relay') {
            tracks = ellipse(46, 18, safe, 6, 0.88,
                `${5 + Math.round(detail * 6)} ${2 + (1 - detail) * 3}`)
                + ellipse(35, 13.5, accent, 7, 0.88,
                    `${4 + Math.round(detail * 4)} 3`, '7')
                + ellipse(24, 9, safe, 4, 0.9);
        } else if (appearance.style === 'orbit') {
            tracks = ellipse(46, 18, safe, 6, 0.78, '55 28', '8')
                + ellipse(35, 13.5, accent, 6, 0.94, '28 32', '21')
                + ellipse(24, 9, safe, 4, 0.86, '18 24', '4');
        }
        wrap.dataset.discStyle = appearance.style;
        wrap.innerHTML = `<svg viewBox="0 0 120 120" width="${size}" height="${size}" ` +
            'aria-hidden="true">' +
            `<ellipse cx="60" cy="66" rx="49" ry="20" fill="${body}" opacity="0.96"/>` +
            '<ellipse cx="60" cy="66" rx="43" ry="16.5" fill="#090b18" opacity="0.88"/>' +
            tracks +
            `<circle cx="60" cy="48" r="4.5" fill="${marker}"/>` +
            '</svg>';
        return wrap;
    }

    _buildNameField(info) {
        const row = this._fieldRow('Display name');
        const input = document.createElement('input');
        input.className = 'cyb-input';
        input.type = 'text';
        input.maxLength = 32;
        input.value = info.profile?.name || '';
        input.placeholder = 'Display name';

        input.addEventListener('keydown', (e) => {
            e.stopPropagation(); // keep typing away from world hotkeys
            if (e.key === 'Enter') input.blur();
            if (e.key === 'Escape') {
                input.value = info.profile?.name || '';
                input.blur();
            }
        });
        input.addEventListener('blur', () => {
            const name = input.value.trim();
            if (!name || name === info.profile?.name) {
                input.value = info.profile?.name || '';
                return;
            }
            this._commit({ name });
        });

        row.appendChild(input);
        return row;
    }

    _buildBioField(info) {
        const row = this._fieldRow('Bio');
        const input = document.createElement('textarea');
        input.className = 'cyb-input cyb-textarea';
        input.maxLength = 200;
        input.rows = 3;
        input.value = info.profile?.bio || '';
        input.placeholder = 'Say something about yourself…';

        input.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Escape') {
                input.value = info.profile?.bio || '';
                input.blur();
            }
        });
        input.addEventListener('blur', () => {
            const bio = input.value.trim();
            if (bio === (info.profile?.bio || '')) return;
            this._commit({ bio });
        });

        row.appendChild(input);
        return row;
    }

    _buildIdentityField(info) {
        const row = this._fieldRow('Identity');
        const line = document.createElement('div');
        line.className = 'cyb-identity';

        const key = document.createElement('code');
        key.className = 'cyb-key';
        const keyText = String(info.key || '');
        key.textContent = keyText.length > 20
            ? `${keyText.slice(0, 12)}…${keyText.slice(-6)}`
            : keyText;
        key.title = keyText;

        const copy = document.createElement('button');
        copy.className = 'cyb-btn cyb-btn-small';
        copy.textContent = '⧉ Copy';
        copy.title = 'Copy full public key';
        copy.onclick = () => {
            navigator.clipboard?.writeText(keyText).then(() => {
                this.grid.modules.get('core.ui')?.api?.showNotification?.('Public key copied', 2000);
            }).catch(() => {});
        };

        line.append(key, copy);
        row.appendChild(line);
        return row;
    }

    _buildSecuritySection() {
        const section = document.createElement('section');
        section.className = 'cyb-security';

        const isGuest = this.grid.profileManager?.getSession?.()?.isGuest === true;

        const heading = document.createElement('div');
        heading.className = 'cyb-security-heading';
        heading.textContent = 'Security & recovery';

        const copy = document.createElement('div');
        copy.className = 'cyb-security-copy';
        copy.textContent = isGuest
            ? 'This guest has no password, so anyone with access to this machine can open it. Turn it into a full profile to protect the same identity, worlds, messages, and inventory with a password.'
            : 'Your private identity key is encrypted with your profile password. Keep an encrypted backup off this machine; it restores the identity, not worlds, messages, or files.';

        const actions = document.createElement('div');
        actions.className = 'cyb-security-actions';

        const changeButton = document.createElement('button');
        changeButton.type = 'button';
        changeButton.className = 'cyb-btn';
        changeButton.textContent = isGuest ? 'Turn Guest into Full Profile' : 'Change password';

        const exportButton = document.createElement('button');
        exportButton.type = 'button';
        exportButton.className = 'cyb-btn';
        exportButton.textContent = 'Export encrypted backup';

        const status = document.createElement('div');
        status.className = 'cyb-security-status';
        status.setAttribute('role', 'status');

        const changeForm = isGuest
            ? this._buildGuestUpgradeForm(status, changeButton)
            : this._buildPasswordChangeForm(status, changeButton);
        changeButton.onclick = () => {
            const opening = changeForm.hidden;
            changeForm.hidden = !opening;
            changeButton.textContent = opening
                ? (isGuest ? 'Cancel profile upgrade' : 'Cancel password change')
                : (isGuest ? 'Turn Guest into Full Profile' : 'Change password');
            status.textContent = '';
            if (opening) changeForm.querySelector('input')?.focus();
        };
        exportButton.onclick = () => this._exportProfileBackup(status, exportButton);

        actions.append(changeButton);
        if (!isGuest) actions.append(exportButton);
        section.append(heading, copy, actions, changeForm, status);
        return section;
    }

    _buildGuestUpgradeForm(status, toggleButton) {
        const form = document.createElement('form');
        form.className = 'cyb-password-form';
        form.hidden = true;

        const next = this._passwordInput('New password', 'new-password');
        const confirm = this._passwordInput('Confirm new password', 'new-password');

        const submit = document.createElement('button');
        submit.type = 'submit';
        submit.className = 'cyb-btn cyb-btn-primary';
        submit.textContent = 'Upgrade Profile';

        form.append(next.row, confirm.row, submit);
        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (next.input.value !== confirm.input.value) {
                status.textContent = 'Passwords do not match.';
                status.dataset.tone = 'error';
                confirm.input.focus();
                return;
            }

            submit.disabled = true;
            status.textContent = 'Protecting the guest identity…';
            status.dataset.tone = '';
            try {
                await this.grid.profileManager?.upgradeGuestProfile?.(next.input.value);
                form.reset();
                form.hidden = true;
                toggleButton.textContent = 'Change password';
                status.textContent = 'Profile upgraded. Your identity and local data were kept.';
                status.dataset.tone = 'success';
                this._refreshAll();
            } catch (error) {
                status.textContent = error?.message || 'Could not upgrade the guest profile.';
                status.dataset.tone = 'error';
            } finally {
                submit.disabled = false;
            }
        });
        form.addEventListener('keydown', (event) => event.stopPropagation());
        return form;
    }

    _buildPasswordChangeForm(status, toggleButton) {
        const form = document.createElement('form');
        form.className = 'cyb-password-form';
        form.hidden = true;

        const current = this._passwordInput('Current password', 'current-password');
        const next = this._passwordInput('New password', 'new-password');
        const confirm = this._passwordInput('Confirm new password', 'new-password');

        const submit = document.createElement('button');
        submit.type = 'submit';
        submit.className = 'cyb-btn cyb-btn-primary';
        submit.textContent = 'Update password';

        form.append(current.row, next.row, confirm.row, submit);
        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (next.input.value !== confirm.input.value) {
                status.textContent = 'New passwords do not match.';
                status.dataset.tone = 'error';
                confirm.input.focus();
                return;
            }

            submit.disabled = true;
            status.textContent = 'Updating encrypted vault…';
            status.dataset.tone = '';
            try {
                await this.grid.profileManager?.changePassword?.(
                    current.input.value,
                    next.input.value
                );
                form.reset();
                form.hidden = true;
                toggleButton.textContent = 'Change password';
                status.textContent = 'Password updated.';
                status.dataset.tone = 'success';
            } catch (error) {
                status.textContent = error?.message || 'Could not change the password.';
                status.dataset.tone = 'error';
            } finally {
                submit.disabled = false;
            }
        });
        form.addEventListener('keydown', (event) => event.stopPropagation());
        return form;
    }

    _passwordInput(label, autocomplete) {
        const row = document.createElement('label');
        row.className = 'cyb-password-field';
        const text = document.createElement('span');
        text.textContent = label;
        const input = document.createElement('input');
        input.className = 'cyb-input';
        input.type = 'password';
        input.required = true;
        input.minLength = 10;
        input.autocomplete = autocomplete;
        row.append(text, input);
        return { row, input };
    }

    async _exportProfileBackup(status, button) {
        button.disabled = true;
        status.textContent = 'Preparing encrypted backup…';
        status.dataset.tone = '';
        try {
            const backup = await this.grid.profileManager?.exportCurrentProfile?.();
            if (!backup) throw new Error('Profile backup is unavailable');

            const blob = new Blob([JSON.stringify(backup, null, 2)], {
                type: 'application/json'
            });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            const profileName = String(backup.profile?.name || 'profile')
                .trim()
                .replace(/[^a-zA-Z0-9_-]+/g, '-')
                .replace(/^-|-$/g, '') || 'profile';
            link.href = url;
            link.download = `${profileName}.grid-profile.json`;
            link.click();
            URL.revokeObjectURL(url);
            status.textContent = 'Encrypted backup exported. Import it from the profile picker.';
            status.dataset.tone = 'success';
        } catch (error) {
            status.textContent = error?.message || 'Could not export the profile backup.';
            status.dataset.tone = 'error';
        } finally {
            button.disabled = false;
        }
    }

    // --- Avatar tab ---

    _renderAvatarPane(pane, info) {
        const color = splitSerializedColor(this._color(info), '#6366f1');
        let currentRgb = color.rgb;
        let currentAlpha = color.alpha;
        let currentDisc = normalizeAvatarDisc(info.profile?.avatarDisc, color.serialized);
        let defaultCopy = null;

        const updateDefaultCopy = () => {
            if (!defaultCopy) return;
            const defaults = normalizeAvatarDisc(null,
                serializeColor(currentRgb, currentAlpha));
            defaultCopy.textContent = `Default: Relay · graphite shell ${defaults.body.toUpperCase()} · ` +
                `secondary derived from Identity glow (${defaults.accent.toUpperCase()}) · ` +
                `forward marker matches Identity glow (${defaults.marker.toUpperCase()}) · ` +
                `${defaults.detail}% detail · ${defaults.motion}% motion`;
        };

        // Live preview: swatch clicks and picker drags update it before commit.
        const preview = document.createElement('div');
        preview.className = 'cyb-avatar-stage';
        const previewAvatar = this._avatarPreview(color.serialized, 96, currentDisc);
        preview.appendChild(previewAvatar);
        const previewName = document.createElement('div');
        previewName.className = 'cyb-avatar-stage-name';
        previewName.textContent = info.name;
        preview.appendChild(previewName);
        pane.appendChild(preview);

        const repaint = (value) => {
            const resolved = splitSerializedColor(value, '#6366f1');
            currentRgb = resolved.rgb;
            currentAlpha = resolved.alpha;
            const refreshed = this._avatarPreview(resolved.serialized, 96, currentDisc);
            previewAvatar.innerHTML = refreshed.innerHTML;
            previewAvatar.dataset.discStyle = refreshed.dataset.discStyle;
            updateDefaultCopy();
        };

        const repaintDisc = (value) => {
            currentDisc = normalizeAvatarDisc(value,
                serializeColor(currentRgb, currentAlpha));
            repaint(serializeColor(currentRgb, currentAlpha));
        };

        const commitDisc = (value) => {
            repaintDisc(value);
            this._commit({ avatarDisc: currentDisc });
        };

        const form = document.createElement('div');
        form.className = 'cyb-fields';

        form.appendChild(this._buildNameField(info));

        // Four readable starting points share the same compact schema. Colors,
        // detail, and motion remain independently adjustable after selection.
        const patternRow = this._fieldRow('Disc pattern');
        const patterns = document.createElement('div');
        patterns.className = 'cyb-disc-patterns';
        for (const style of AVATAR_DISC_STYLES) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'cyb-disc-pattern' +
                (style.id === currentDisc.style ? ' active' : '');
            button.dataset.discStyle = style.id;
            const title = document.createElement('strong');
            title.textContent = style.label;
            const description = document.createElement('span');
            description.textContent = style.description;
            button.append(title, description);
            button.onclick = () => commitDisc({
                ...currentDisc,
                style: style.id,
                detail: style.detail,
                motion: style.motion
            });
            patterns.appendChild(button);
        }
        patternRow.appendChild(patterns);
        form.appendChild(patternRow);

        const designRow = this._fieldRow('Disc materials & signal');
        const designHelp = document.createElement('div');
        designHelp.className = 'cyb-disc-explainer';
        designHelp.textContent = 'Identity glow colors the primary tracks. Shell colors the ' +
            'physical rim. Secondary glow colors the supporting data tracks. Forward marker ' +
            'colors the small dot that shows which way your avatar is facing.';
        designRow.appendChild(designHelp);
        const designGrid = document.createElement('div');
        designGrid.className = 'cyb-disc-design';

        const colorControl = (label, className, value, field) => {
            const control = document.createElement('label');
            control.className = `cyb-disc-control ${className}-control`;
            const line = document.createElement('span');
            const text = document.createElement('span');
            text.textContent = label;
            const output = document.createElement('output');
            output.textContent = value.toUpperCase();
            line.append(text, output);
            const picker = document.createElement('input');
            picker.type = 'color';
            picker.className = className;
            picker.value = value;
            picker.setAttribute('aria-label', `Avatar disc ${label.toLowerCase()} color`);
            picker.addEventListener('input', () => {
                output.textContent = picker.value.toUpperCase();
                repaintDisc({ ...currentDisc, [field]: picker.value });
            });
            picker.addEventListener('change', () =>
                commitDisc({ ...currentDisc, [field]: picker.value }));
            control.append(line, picker);
            return control;
        };
        const bodyControl = colorControl(
            'Shell', 'cyb-disc-body', currentDisc.body, 'body');
        const accentControl = colorControl(
            'Secondary glow', 'cyb-disc-accent', currentDisc.accent, 'accent');
        const markerControl = colorControl(
            'Forward marker', 'cyb-disc-marker', currentDisc.marker, 'marker');

        const rangeControl = (label, className, value, onInput, onChange) => {
            const control = document.createElement('label');
            control.className = `cyb-disc-control ${className}`;
            const line = document.createElement('span');
            const name = document.createElement('span');
            name.textContent = label;
            const output = document.createElement('output');
            output.textContent = `${value}%`;
            line.append(name, output);
            const range = document.createElement('input');
            range.type = 'range';
            range.min = '0';
            range.max = '100';
            range.step = '1';
            range.value = String(value);
            range.setAttribute('aria-label', `Avatar disc ${label.toLowerCase()}`);
            range.addEventListener('input', () => {
                output.textContent = `${range.value}%`;
                onInput(Number(range.value));
            });
            range.addEventListener('change', () => onChange(Number(range.value)));
            control.append(line, range);
            return control;
        };
        const detailControl = rangeControl('Detail', 'cyb-disc-detail', currentDisc.detail,
            (detail) => repaintDisc({ ...currentDisc, detail }),
            (detail) => commitDisc({ ...currentDisc, detail }));
        const motionControl = rangeControl('Motion', 'cyb-disc-motion', currentDisc.motion,
            (motion) => repaintDisc({ ...currentDisc, motion }),
            (motion) => commitDisc({ ...currentDisc, motion }));

        const resetDisc = document.createElement('button');
        resetDisc.type = 'button';
        resetDisc.className = 'cyb-btn cyb-btn-small cyb-disc-reset';
        resetDisc.textContent = '↺ Reset disc signature';
        resetDisc.title = 'Restore Relay, graphite shell, identity-derived secondary glow, ' +
            'an Identity-glow forward marker, 76% detail, and 34% motion';
        resetDisc.onclick = () => commitDisc(null);

        designGrid.append(
            bodyControl,
            accentControl,
            markerControl,
            detailControl,
            motionControl,
            resetDisc
        );
        designRow.appendChild(designGrid);
        defaultCopy = document.createElement('div');
        defaultCopy.className = 'cyb-disc-default-copy';
        updateDefaultCopy();
        designRow.appendChild(defaultCopy);
        form.appendChild(designRow);

        // Color: preset swatches + free picker + identity reset.
        const colorRow = this._fieldRow('Identity glow');
        const identityHelp = document.createElement('div');
        identityHelp.className = 'cyb-disc-explainer';
        identityHelp.textContent = 'Your primary luminous tracks and public profile color. ' +
            'Transparency applies to the luminous tracks, not the physical shell.';
        colorRow.appendChild(identityHelp);

        const swatches = document.createElement('div');
        swatches.className = 'cyb-swatches';
        for (const preset of AVATAR_PRESETS) {
            const swatch = document.createElement('button');
            swatch.className = 'cyb-swatch' + (preset.toLowerCase() === color.rgb ? ' active' : '');
            swatch.style.background = preset;
            swatch.title = preset;
            swatch.onclick = () => {
                picker.value = preset;
                const serialized = serializeColor(preset, currentAlpha);
                repaint(serialized);
                this._commit({ color: serialized });
            };
            swatches.appendChild(swatch);
        }
        colorRow.appendChild(swatches);

        const pickerLine = document.createElement('div');
        pickerLine.className = 'cyb-picker-line';

        const picker = document.createElement('input');
        picker.type = 'color';
        picker.className = 'cyb-color-picker';
        picker.value = color.rgb;
        picker.title = 'Pick the primary identity glow color';
        picker.setAttribute('aria-label', 'Avatar identity glow color');
        picker.addEventListener('input', () =>
            repaint(serializeColor(picker.value, currentAlpha))); // live preview while dragging
        picker.addEventListener('change', () =>
            this._commit({ color: serializeColor(picker.value, currentAlpha) }));

        const alphaRange = document.createElement('input');
        alphaRange.type = 'range';
        alphaRange.min = '0';
        alphaRange.max = '100';
        alphaRange.step = '1';
        alphaRange.value = String(Math.round(color.alpha * 100));
        alphaRange.className = 'cyb-color-alpha';
        alphaRange.title = 'Avatar color transparency';
        alphaRange.setAttribute('aria-label', 'Avatar color alpha percent');

        const alphaNumber = document.createElement('input');
        alphaNumber.type = 'number';
        alphaNumber.min = '0';
        alphaNumber.max = '100';
        alphaNumber.step = '1';
        alphaNumber.value = alphaRange.value;
        alphaNumber.className = 'cyb-input cyb-color-alpha-number';
        alphaNumber.title = 'Avatar color alpha percentage';
        alphaNumber.setAttribute('aria-label', 'Avatar color alpha percent');

        const alphaUnit = document.createElement('span');
        alphaUnit.className = 'cyb-color-alpha-unit';
        alphaUnit.textContent = '%';

        const setAlpha = (percent) => {
            const numeric = Number(percent);
            if (!Number.isFinite(numeric)) return false;
            const serialized = serializeColor(currentRgb,
                Math.min(100, Math.max(0, numeric)) / 100);
            repaint(serialized);
            const display = String(Math.round(currentAlpha * 100));
            alphaRange.value = display;
            alphaNumber.value = display;
            return true;
        };
        alphaRange.addEventListener('input', () => setAlpha(alphaRange.value));
        alphaRange.addEventListener('change', () =>
            this._commit({ color: serializeColor(currentRgb, currentAlpha) }));
        alphaNumber.addEventListener('change', () => {
            if (!setAlpha(alphaNumber.value)) {
                alphaNumber.value = String(Math.round(currentAlpha * 100));
                return;
            }
            this._commit({ color: serializeColor(currentRgb, currentAlpha) });
        });
        alphaNumber.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') alphaNumber.blur();
            event.stopPropagation();
        });

        const reset = document.createElement('button');
        reset.className = 'cyb-btn cyb-btn-small';
        reset.textContent = '↺ Identity color';
        reset.title = 'Back to the color derived from your public key';
        reset.onclick = () => {
            const derived = this.grid.modules.get('core.crypto')?.api
                ?.generateColorFromKey?.(info.profile?.publicKey);
            if (!derived) return;
            picker.value = splitSerializedColor(derived, '#6366f1').rgb;
            const serialized = serializeColor(picker.value, currentAlpha);
            repaint(serialized);
            this._commit({ color: serialized });
        };

        pickerLine.append(picker, alphaRange, alphaNumber, alphaUnit, reset);
        colorRow.appendChild(pickerLine);
        form.appendChild(colorRow);

        // Camera: first vs third person view of your avatar, Walk/Fly movement,
        // plus a live FOV preview that only writes settings when the slider
        // gesture commits.
        const camRow = this._fieldRow('Camera & movement');
        const sceneApi = this.grid.modules.get('core.scene')?.api;
        const mode = sceneApi?.getCameraMode?.() || 'first';

        const camButtons = document.createElement('div');
        camButtons.className = 'cyb-cam-buttons';
        for (const [value, label] of [['first', '🧿 First Person'], ['third', '🛸 Third Person']]) {
            const btn = document.createElement('button');
            btn.className = 'cyb-btn cyb-cam-btn' + (mode === value ? ' active' : '');
            btn.textContent = label;
            btn.disabled = !sceneApi?.setCameraMode;
            // Live lookup: core.scene can hot-swap under this closure.
            btn.onclick = () =>
                this.grid.modules.get('core.scene')?.api?.setCameraMode?.(value); // camera:mode-changed re-renders
            camButtons.appendChild(btn);
        }
        camRow.appendChild(camButtons);

        const walkButtons = document.createElement('div');
        walkButtons.className = 'cyb-cam-buttons';
        const walkButton = document.createElement('button');
        walkButton.type = 'button';
        walkButton.className = 'cyb-btn cyb-cam-btn cyb-walk-mode-btn';
        walkButton.setAttribute('aria-label', 'Walk Mode');
        walkButton.title =
            'Walk Mode adds gravity and jumping. Double-press your Jump/Fly Up key ' +
            '(Space by default) to switch between Walk and Fly.';
        this._setWalkModeButtonState(walkButton, sceneApi);
        const stopWorldSpace = (event) => {
            if (event.code === 'Space' || event.key === ' ' || event.key === 'Spacebar') {
                // Keep native keyboard button activation, but do not let that
                // Space press become a world jump or half of a Walk/Fly toggle.
                event.stopPropagation();
            }
        };
        walkButton.addEventListener('keydown', stopWorldSpace);
        walkButton.onclick = () => {
            // Live lookup: core.scene may hot-swap while this window remains.
            const liveApi = this.grid.modules.get('core.scene')?.api;
            if (typeof liveApi?.toggleWalkMode === 'function') {
                liveApi.toggleWalkMode();
            } else if (typeof liveApi?.setWalkMode === 'function') {
                liveApi.setWalkMode(liveApi.getWalkMode?.() !== true);
            }
        };
        walkButtons.appendChild(walkButton);
        camRow.appendChild(walkButtons);

        const fov = sceneApi?.getCameraFov?.() ?? DEFAULT_CAMERA_FOV;
        const fovControls = document.createElement('div');
        fovControls.className = 'cyb-fov-controls';

        const fovHeader = document.createElement('div');
        fovHeader.className = 'cyb-fov-header';
        const fovLabel = document.createElement('label');
        fovLabel.className = 'cyb-fov-label';
        fovLabel.textContent = 'Field of view';
        const fovValue = document.createElement('output');
        fovValue.className = 'cyb-fov-value';
        fovValue.textContent = `${fov}°`;
        fovHeader.append(fovLabel, fovValue);

        const fovLine = document.createElement('div');
        fovLine.className = 'cyb-fov-line';
        const fovSlider = document.createElement('input');
        fovSlider.className = 'cyb-fov-slider';
        fovSlider.type = 'range';
        fovSlider.min = String(MIN_CAMERA_FOV);
        fovSlider.max = String(MAX_CAMERA_FOV);
        fovSlider.step = '1';
        fovSlider.value = String(fov);
        fovSlider.setAttribute('aria-label', 'Camera field of view');
        fovSlider.setAttribute('aria-valuetext', `${fov} degrees`);
        fovSlider.disabled = !sceneApi?.setCameraFov;

        const updateFovControl = (value) => {
            fovSlider.value = String(value);
            fovSlider.setAttribute('aria-valuetext', `${value} degrees`);
            fovValue.textContent = `${value}°`;
        };
        fovSlider.addEventListener('input', () => {
            // Live lookup: core.scene may hot-swap while this window remains.
            const value = this.grid.modules.get('core.scene')?.api
                ?.setCameraFov?.(fovSlider.value, { persist: false });
            if (value != null) updateFovControl(value);
        });
        fovSlider.addEventListener('change', () => {
            const value = this.grid.modules.get('core.scene')?.api
                ?.setCameraFov?.(fovSlider.value);
            if (value != null) updateFovControl(value);
        });

        const resetFov = document.createElement('button');
        resetFov.className = 'cyb-btn cyb-btn-small';
        resetFov.textContent = '↺ 75°';
        resetFov.title = 'Reset field of view to 75 degrees';
        resetFov.disabled = !sceneApi?.setCameraFov;
        resetFov.onclick = () => {
            const value = this.grid.modules.get('core.scene')?.api
                ?.setCameraFov?.(DEFAULT_CAMERA_FOV);
            if (value != null) updateFovControl(value);
        };

        fovLine.append(fovSlider, resetFov);
        fovControls.append(fovHeader, fovLine);
        camRow.appendChild(fovControls);
        camRow.appendChild(this._buildThirdPersonOffsetControls(sceneApi));

        const camHint = document.createElement('div');
        camHint.className = 'cyb-hint';
        camHint.textContent = 'Third person keeps your avatar at your player position. Scroll over ' +
            'the world to move the camera closer or farther away, including smooth first-person ' +
            'handoffs at the near limit; scroll back to pull out into third person. Hold Ctrl while ' +
            'scrolling to raise or lower it. Position X and Y are measured from the active viewing ' +
            'origin (disc center in Fly Mode, eye height in Walk Mode); their reset value is 0. ' +
            'Walk Mode adds gravity: press your Jump/Fly Up key once to jump, or double-press ' +
            'it to switch between Walk and Fly (Space by default). FOV changes how wide the ' +
            'world appears in both camera modes.';
        camRow.appendChild(camHint);
        form.appendChild(camRow);

        pane.appendChild(form);
    }

    _buildThirdPersonOffsetControls(
        sceneApi = this.grid.modules.get('core.scene')?.api
    ) {
        const offsets = sceneApi?.getThirdPersonOffsets?.() || {
            position: DEFAULT_THIRD_PERSON_POSITION_OFFSET,
            rotation: DEFAULT_THIRD_PERSON_ROTATION_OFFSET
        };
        const section = document.createElement('div');
        section.className = 'cyb-third-person-offsets';

        const header = document.createElement('div');
        header.className = 'cyb-third-person-offset-header';
        const title = document.createElement('span');
        title.className = 'cyb-fov-label';
        title.textContent = 'Third-person camera offsets';
        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'cyb-btn cyb-btn-small';
        reset.textContent = '↺ Reset';
        reset.title = 'Reset third-person position and rotation offsets';
        reset.disabled = typeof sceneApi?.resetThirdPersonOffsets !== 'function';
        reset.onclick = () => this.grid.modules.get('core.scene')?.api
            ?.resetThirdPersonOffsets?.();
        header.append(title, reset);
        section.appendChild(header);

        const buildGroup = (group, label, values) => {
            const wrapper = document.createElement('div');
            wrapper.className = 'cyb-third-person-offset-group';
            const groupLabel = document.createElement('span');
            groupLabel.className = 'cyb-third-person-offset-label';
            groupLabel.textContent = label;
            wrapper.appendChild(groupLabel);

            const grid = document.createElement('div');
            grid.className = 'cyb-third-person-offset-grid';
            for (const axis of ['x', 'y', 'z']) {
                const field = document.createElement('label');
                field.className = 'cyb-third-person-axis';
                const axisLabel = document.createElement('span');
                axisLabel.textContent = axis.toUpperCase();
                const input = document.createElement('input');
                input.type = 'number';
                input.className = 'cyb-input cyb-third-person-offset-input';
                input.dataset.offsetGroup = group;
                input.dataset.offsetAxis = axis;
                input.value = String(values?.[axis] ?? 0);
                input.step = group === 'position' ? '0.1' : '1';
                input.min = String(group === 'position' && axis === 'z'
                    ? MIN_THIRD_PERSON_DISTANCE
                    : group === 'position'
                        ? -MAX_THIRD_PERSON_POSITION_OFFSET
                        : -MAX_THIRD_PERSON_ROTATION_OFFSET);
                input.max = String(group === 'position' && axis === 'z'
                    ? MAX_THIRD_PERSON_DISTANCE
                    : group === 'position'
                        ? MAX_THIRD_PERSON_POSITION_OFFSET
                        : MAX_THIRD_PERSON_ROTATION_OFFSET);
                input.setAttribute(
                    'aria-label',
                    `Third person ${group} ${axis.toUpperCase()} offset`
                );

                let lastPersistedValue = input.value;
                const apply = (persist) => {
                    if (input.value.trim() === '') return;
                    if (persist && input.value === lastPersistedValue) return;
                    const numeric = Number(input.value);
                    if (!Number.isFinite(numeric)) return;
                    const liveApi = this.grid.modules.get('core.scene')?.api;
                    const current = liveApi?.getThirdPersonOffsets?.()?.[group]
                        || values
                        || {};
                    const next = { ...current, [axis]: numeric };
                    const result = group === 'position'
                        ? liveApi?.setThirdPersonPositionOffset?.(next, { persist })
                        : liveApi?.setThirdPersonRotationOffset?.(next, { persist });
                    if (result) {
                        input.value = String(result[axis]);
                        if (persist) lastPersistedValue = input.value;
                    }
                };
                input.addEventListener('input', () => apply(false));
                input.addEventListener('change', () => apply(true));
                input.addEventListener('blur', () => apply(true));
                input.addEventListener('keydown', (event) => {
                    event.stopPropagation();
                    if (event.key === 'Enter') input.blur();
                });
                field.append(axisLabel, input);
                grid.appendChild(field);
            }
            wrapper.appendChild(grid);
            return wrapper;
        };

        section.append(
            buildGroup('position', 'Position', offsets.position),
            buildGroup('rotation', 'Rotation (degrees)', offsets.rotation)
        );
        return section;
    }

    _syncThirdPersonOffsetControls(offsets = undefined) {
        const current = offsets || this.grid.modules.get('core.scene')?.api
            ?.getThirdPersonOffsets?.();
        if (!current) return;
        for (const input of document.querySelectorAll?.('.cyb-third-person-offset-input') || []) {
            if (document.activeElement === input) continue;
            const group = input.dataset?.offsetGroup;
            const axis = input.dataset?.offsetAxis;
            const value = current?.[group]?.[axis];
            if (Number.isFinite(value)) input.value = String(value);
        }
    }

    _setWalkModeButtonState(
        button,
        sceneApi = this.grid.modules.get('core.scene')?.api,
        enabled = sceneApi?.getWalkMode?.() === true
    ) {
        if (!button) return;
        const available = typeof sceneApi?.toggleWalkMode === 'function'
            || typeof sceneApi?.setWalkMode === 'function';
        button.className = 'cyb-btn cyb-cam-btn cyb-walk-mode-btn' +
            (enabled ? ' active' : '');
        button.textContent = enabled ? '🚶 Walk Mode: On' : '🚶 Walk Mode: Off';
        button.disabled = !available;
        button.title =
            'Walk Mode adds gravity and jumping. Double-press your Jump/Fly Up key ' +
            '(Space by default) to switch between Walk and Fly.';
        button.setAttribute('aria-pressed', String(enabled));
    }

    _syncWalkModeControls(enabled = undefined) {
        const sceneApi = this.grid.modules.get('core.scene')?.api;
        const active = typeof enabled === 'boolean'
            ? enabled
            : sceneApi?.getWalkMode?.() === true;
        for (const button of document.querySelectorAll?.('.cyb-walk-mode-btn') || []) {
            this._setWalkModeButtonState(button, sceneApi, active);
        }
    }

    // --- Modules tab ---

    // Loaded modules from the manager, merged with installed-but-not-loaded
    // externals (their boot load may have failed or been disabled), plus
    // the persisted disable flag and the entry's slot in the load order.
    _moduleRows() {
        const loaded = this.grid.modules.list?.() || [];
        const loadedIds = new Set(loaded.map((m) => m.id));
        const installed = this.grid.modules.getInstalled?.() || [];
        const disabledIds = new Set(this.grid.modules.getDisabledIds?.() || []);
        const installedById = new Map(installed.map((entry) => [entry.id, entry]));
        const orderIndex = new Map(installed.map((entry, index) => [entry.id, index]));
        const describeInstalled = (entry) => {
            const pinnedCode = entry?.kind === 'code' ||
                Object.prototype.hasOwnProperty.call(entry || {}, 'code');
            return {
                installKind: pinnedCode ? 'code' : entry?.url ? 'url' : null,
                code: pinnedCode && typeof entry?.code === 'string' ? entry.code : null,
                integrity: pinnedCode ? entry?.integrity || null : null,
                artifact: entry?.artifact || null,
                source: pinnedCode
                    ? (entry?.integrity ? `pinned:${entry.integrity}` : 'pinned source')
                    : entry?.url || null
            };
        };

        const rows = loaded.map(({ id, state, manifest }) => {
            const entry = installedById.get(id);
            const details = describeInstalled(entry);
            return {
                id,
                state,
                manifest,
                isCore: manifest?.type === 'core',
                ...details,
                source: manifest?.source && manifest.source !== 'inline'
                    ? manifest.source
                    : details.source,
                installed: !!entry,
                orderIndex: orderIndex.has(id) ? orderIndex.get(id) : null,
                disabledPersistent: disabledIds.has(id)
            };
        });
        for (const entry of installed) {
            if (loadedIds.has(entry.id)) continue;
            rows.push({
                id: entry.id, state: null, manifest: null,
                isCore: false, ...describeInstalled(entry), installed: true,
                orderIndex: orderIndex.get(entry.id),
                disabledPersistent: disabledIds.has(entry.id)
            });
        }
        return rows;
    }

    _renderModulesPane(pane) {
        pane.classList.add('cyb-pane-modules');

        // Install bar.
        const bar = document.createElement('div');
        bar.className = 'cyb-mod-bar';

        const urlInput = document.createElement('input');
        urlInput.className = 'cyb-input cyb-mod-url';
        urlInput.type = 'text';
        urlInput.placeholder = 'Module URL (e.g. /modules/hello-grid.js)';
        urlInput.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') installBtn.click();
            if (e.key === 'Escape') urlInput.blur();
        });

        const installBtn = document.createElement('button');
        installBtn.className = 'cyb-btn';
        installBtn.textContent = '+ Install';
        installBtn.title = 'Load the module now and on every boot';
        installBtn.onclick = async () => {
            const url = urlInput.value.trim();
            if (!url) return;
            installBtn.disabled = true;
            try {
                const resolved = new URL(url, window.location.origin).href;
                const module = await this.grid.modules.install(resolved);
                this._notify(module ? 'Module installed' : 'Module load was vetoed');
            } catch (e) {
                this._notify(`Install failed: ${e.message}`, 4000);
            } finally {
                installBtn.disabled = false;
                this._refreshAll();
            }
        };

        bar.append(urlInput, installBtn);
        pane.appendChild(bar);

        const rows = this._moduleRows();
        const violations = this.grid.modules.checkInstalledOrder?.() || [];
        const violationsById = new Map();
        for (const violation of violations) {
            if (!violationsById.has(violation.id)) violationsById.set(violation.id, []);
            violationsById.get(violation.id).push(violation);
        }
        // Ordering violations are fixable by the sorter; missing/disabled
        // dependencies are not — they need an install or an enable.
        const sortable = violations.some(
            (violation) => violation.kind === 'dependency' || violation.kind === 'loadAfter');

        // Toolbar: safe mode + auto-sort.
        const toolbar = document.createElement('div');
        toolbar.className = 'cyb-mod-toolbar';

        const safeBtn = document.createElement('button');
        safeBtn.className = 'cyb-btn';
        safeBtn.textContent = '🛟 Safe mode';
        safeBtn.title = 'Unload every external module now, skip them all at the next launch, and re-enable every core module';
        safeBtn.onclick = () => this._confirmSafeMode(safeBtn);

        const sortBtn = document.createElement('button');
        sortBtn.className = 'cyb-btn' + (sortable ? ' cyb-btn-warn' : '');
        sortBtn.textContent = '⇅ Auto-sort';
        sortBtn.title = 'Order external modules so anything they depend on loads first (applies at the next launch)';
        sortBtn.onclick = () => this._moduleOp(async () => {
            const result = this.grid.modules.autoSortInstalled();
            if (result.warnings?.length) {
                this._notify(`Auto-sort: ${result.warnings[0].message}`, 4000);
            } else {
                this._notify(result.changed
                    ? 'Load order updated — applies at the next launch'
                    : 'Load order already satisfies every constraint');
            }
        });

        toolbar.append(safeBtn, sortBtn);
        pane.appendChild(toolbar);

        if (violations.length) {
            const warnbar = document.createElement('div');
            warnbar.className = 'cyb-mod-warnbar';
            warnbar.textContent =
                `⚠ ${violations.length} load-order issue${violations.length === 1 ? '' : 's'}` +
                (sortable ? ' — Auto-sort fixes ordering problems' : '');
            warnbar.title = violations.map((violation) => violation.message).join('\n');
            pane.appendChild(warnbar);
        }

        // Module list: one scroll container split into sections. It still
        // accepts module chips dragged back from the world (the dataset
        // value declares the accepted entity types).
        const list = document.createElement('div');
        list.className = 'cyb-mod-list';
        list.dataset.gridEntityDrop = 'core:module';
        list.addEventListener('grid:entity-drop', (e) => this._onChipDrop(e));

        // A row is "disabled" when paused right now or flagged to be
        // skipped at launch; an ACTIVE row with the flag stays in the
        // enabled section with an "off at launch" badge instead of showing
        // a running module under Disabled.
        const isDisabledRow = (row) =>
            row.state === 'disabled' || (!row.state && row.disabledPersistent);
        const coreRows = rows.filter((row) => row.isCore && !isDisabledRow(row));
        const externalRows = rows.filter((row) => !row.isCore && !isDisabledRow(row))
            .sort((a, b) => (a.orderIndex ?? Infinity) - (b.orderIndex ?? Infinity));
        const disabledRows = rows.filter(isDisabledRow);

        const sectionTitle = (text, hintText) => {
            const el = document.createElement('div');
            el.className = 'cyb-mod-section-title';
            el.textContent = text;
            if (hintText) el.title = hintText;
            return el;
        };

        list.appendChild(sectionTitle('Core',
            'Core load order is fixed by the engine and cannot be changed.'));
        const coreSection = document.createElement('div');
        coreSection.className = 'cyb-mod-core';
        for (const row of coreRows) {
            coreSection.appendChild(this._buildModuleRow(row, {
                section: 'core',
                violations: violationsById.get(row.id)
            }));
        }
        list.appendChild(coreSection);

        list.appendChild(sectionTitle('External — load order',
            'Drag rows (or focus ⠿ and use Arrow Up/Down) to reorder; the order applies at the next launch.'));
        const externalSection = document.createElement('div');
        externalSection.className = 'cyb-mod-externals';
        // Visible orderable sequence: keyboard reorder swaps against THESE
        // neighbors (the full installed array may hold hidden disabled
        // entries between them).
        const orderableIds = externalRows.filter((row) => row.installed).map((row) => row.id);
        const rootEl = pane.closest?.('.cyb-root') || null;
        for (const row of externalRows) {
            externalSection.appendChild(this._buildModuleRow(row, {
                section: 'external',
                orderable: row.installed,
                orderableIds,
                root: rootEl,
                violations: violationsById.get(row.id)
            }));
        }
        if (!externalRows.length) {
            externalSection.appendChild(this._sectionEmpty('No external modules enabled.'));
        }
        this._makeEnabledDropTarget(externalSection);
        list.appendChild(externalSection);

        list.appendChild(sectionTitle('Disabled',
            'Disabled external modules are skipped at launch; disabled core modules load paused. Essential core modules cannot be disabled persistently.'));
        const disabledSection = document.createElement('div');
        disabledSection.className = 'cyb-mod-disabled';
        for (const row of disabledRows) {
            disabledSection.appendChild(this._buildModuleRow(row, {
                section: 'disabled',
                violations: violationsById.get(row.id)
            }));
        }
        if (!disabledRows.length) {
            disabledSection.appendChild(this._sectionEmpty('Drag a module here to disable it.'));
        }
        this._makeDisabledDropTarget(disabledSection);
        list.appendChild(disabledSection);

        pane.appendChild(list);

        const hint = document.createElement('div');
        hint.className = 'cyb-hint';
        hint.textContent = `${rows.length} modules · order and disables apply at the next launch · drag a row into the space to inspect it as an object.`;
        pane.appendChild(hint);
    }

    _sectionEmpty(text) {
        const el = document.createElement('div');
        el.className = 'cyb-mod-empty';
        el.textContent = text;
        return el;
    }

    _installedIds() {
        return (this.grid.modules.getInstalled?.() || []).map((entry) => entry.id);
    }

    _moveInstalledToEnd(id) {
        const all = this._installedIds();
        if (!all.includes(id)) return;
        const ids = all.filter((other) => other !== id);
        ids.push(id);
        this._moduleOp(() => this.grid.modules.setInstalledOrder(ids));
    }

    _moveInstalledNextTo(id, targetId, after) {
        const all = this._installedIds();
        if (!all.includes(id) || !all.includes(targetId) || id === targetId) return;
        const ids = all.filter((other) => other !== id);
        ids.splice(ids.indexOf(targetId) + (after ? 1 : 0), 0, id);
        this._moduleOp(() => this.grid.modules.setInstalledOrder(ids));
    }

    _clearModDropIndicators() {
        for (const el of document.querySelectorAll('.cyb-drop-before, .cyb-drop-after')) {
            el.classList.remove('cyb-drop-before', 'cyb-drop-after');
            delete el.dataset.dropPosition;
        }
    }

    // The enabled-externals background accepts a disabled row (enable it)
    // or an orderable row (move it to the end of the load order). Drops on
    // the rows themselves are handled by the rows (reorder targets).
    _makeEnabledDropTarget(section) {
        const accepts = (drag) => !!drag &&
            (drag.fromDisabled || (drag.orderable && !drag.isCore));
        // Only yield to rows that actually handle drops themselves —
        // non-orderable rows fall through to the section behavior instead
        // of becoming dead-zones with a valid-drop cursor.
        section.addEventListener('dragover', (e) => {
            if (!e.dataTransfer?.types?.includes(MODULE_MIME)) return;
            if (e.target?.closest?.('.cyb-mod-row-orderable')) return;
            if (!accepts(this._modDrag)) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            section.classList.add('cyb-mod-drop-hover');
        });
        section.addEventListener('dragleave', (e) => {
            if (e.relatedTarget && section.contains(e.relatedTarget)) return;
            section.classList.remove('cyb-mod-drop-hover');
        });
        section.addEventListener('drop', (e) => {
            if (!e.dataTransfer?.types?.includes(MODULE_MIME)) return;
            if (e.target?.closest?.('.cyb-mod-row-orderable')) return;
            const drag = this._modDrag;
            if (!accepts(drag)) return;
            e.preventDefault();
            e.stopPropagation();
            section.classList.remove('cyb-mod-drop-hover');
            if (drag.fromDisabled) {
                this._moduleOp(() => this.grid.modules.enableInstalled(drag.id));
            } else {
                this._moveInstalledToEnd(drag.id);
            }
        });
    }

    // The disabled section accepts any enabled, non-essential row — drops
    // directly on its rows included (they are not reorder targets).
    _makeDisabledDropTarget(section) {
        const accepts = (drag) => !!drag && !drag.fromDisabled && !drag.isEssential;
        section.addEventListener('dragover', (e) => {
            if (!e.dataTransfer?.types?.includes(MODULE_MIME)) return;
            if (!accepts(this._modDrag)) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            section.classList.add('cyb-mod-drop-hover');
        });
        section.addEventListener('dragleave', (e) => {
            if (e.relatedTarget && section.contains(e.relatedTarget)) return;
            section.classList.remove('cyb-mod-drop-hover');
        });
        section.addEventListener('drop', (e) => {
            if (!e.dataTransfer?.types?.includes(MODULE_MIME)) return;
            const drag = this._modDrag;
            if (!accepts(drag)) return;
            e.preventDefault();
            e.stopPropagation();
            section.classList.remove('cyb-mod-drop-hover');
            this._moduleOp(async () => {
                await this.grid.modules.setEnabled(drag.id, false, { persist: true });
                this._notify(`${drag.id} disabled — ${drag.isCore
                    ? 'loads paused at the next launch'
                    : 'skipped at the next launch'}`);
            });
        });
    }

    _confirmSafeMode(btn) {
        const externals = this._moduleRows().filter((row) => !row.isCore);
        const rect = btn.getBoundingClientRect();
        this.grid.modules.get('core.ui')?.api?.showContextMenu?.(rect.left, rect.bottom + 4, [
            {
                label: `Safe mode: disable all ${externals.length} external module${externals.length === 1 ? '' : 's'}, run core only`,
                icon: '⚠️',
                action: () => this._moduleOp(async () => {
                    const result = await this.grid.modules.enterSafeMode();
                    if (result.alreadyRunning) {
                        this._notify('Safe mode is already in progress');
                        return;
                    }
                    const failed = result.failures?.length
                        ? ` (${result.failures.length} failed to unload — see console)`
                        : '';
                    this._notify(
                        `Safe mode: ${result.unloaded.length} unloaded, ` +
                        `${result.disabledPersisted.length} skipped at next launch, ` +
                        `${result.reenabled.length} core re-enabled${failed}`, 5000);
                })
            }
        ]);
    }

    _buildModuleRow(row, options = {}) {
        const el = document.createElement('div');
        el.className = 'cyb-mod-row';
        el.draggable = true;

        el.addEventListener('dragstart', (e) => {
            // Sweep any stale drag record (a source destroyed mid-drag never
            // fires dragend) before starting a new one.
            this._onDocDragEnd?.();
            e.dataTransfer.setData(MODULE_MIME, JSON.stringify({
                moduleId: row.id,
                moduleType: row.isCore ? 'core' : 'user',
                source: row.source,
                version: row.manifest?.version || null,
                integrity: row.integrity || null,
                artifact: row.artifact || null
            }));
            // copyMove: copy for world chip drops, move for the internal
            // section/reorder targets ('copy' alone makes Chromium treat a
            // 'move' drop target as invalid and never fire its drop).
            e.dataTransfer.effectAllowed = 'copyMove';
            this._modDrag = {
                id: row.id,
                isCore: row.isCore,
                isEssential: ESSENTIAL_MODULES.includes(row.id),
                fromDisabled: options.section === 'disabled',
                orderable: !!options.orderable,
                installed: !!row.installed,
                sourceEl: el
            };
            // Class change in place — re-rendering here would remove the
            // dragged node and cancel the drag.
            el.classList.add('cyb-mod-drag-source');
        });

        if (options.orderable) {
            // Marks the row as a drop-handling target: the section
            // background only yields to rows carrying this class, so
            // non-orderable rows are not silent dead-zones.
            el.classList.add('cyb-mod-row-orderable');
            // The row doubles as a reorder target (midpoint decides
            // before/after); a drag from the Disabled section dropped on a
            // row simply enables it.
            el.addEventListener('dragover', (e) => {
                if (!e.dataTransfer?.types?.includes(MODULE_MIME)) return;
                const drag = this._modDrag;
                if (!drag || drag.id === row.id) return;
                const reorder = drag.orderable && !drag.fromDisabled;
                if (!reorder && !drag.fromDisabled) return;
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = 'move';
                if (reorder) {
                    const rect = el.getBoundingClientRect();
                    const after = e.clientY >= rect.top + rect.height / 2;
                    this._clearModDropIndicators();
                    el.classList.add(after ? 'cyb-drop-after' : 'cyb-drop-before');
                    el.dataset.dropPosition = after ? 'after' : 'before';
                }
            });
            el.addEventListener('dragleave', (e) => {
                if (e.relatedTarget && el.contains(e.relatedTarget)) return;
                el.classList.remove('cyb-drop-before', 'cyb-drop-after');
                delete el.dataset.dropPosition;
            });
            el.addEventListener('drop', (e) => {
                if (!e.dataTransfer?.types?.includes(MODULE_MIME)) return;
                const drag = this._modDrag;
                if (!drag || drag.id === row.id) return;
                e.preventDefault();
                e.stopPropagation();
                if (drag.fromDisabled) {
                    this._moduleOp(() => this.grid.modules.enableInstalled(drag.id));
                } else if (drag.orderable) {
                    const after = el.dataset.dropPosition === 'after';
                    this._moveInstalledNextTo(drag.id, row.id, after);
                }
                this._clearModDropIndicators();
            });
        }

        const meta = MODULE_STATE_META[row.state] || MODULE_STATE_META.missing;
        const dot = document.createElement('span');
        dot.className = 'cyb-mod-dot';
        dot.style.background = meta.color;
        dot.title = meta.label;

        const main = document.createElement('div');
        main.className = 'cyb-mod-main';

        const nameLine = document.createElement('div');
        nameLine.className = 'cyb-mod-name';
        nameLine.textContent = row.id;
        nameLine.title = row.source ? `${row.id} — ${row.source}` : row.id;

        if (row.isCore) {
            const badge = document.createElement('span');
            badge.className = 'cyb-mod-badge cyb-mod-badge-core';
            badge.textContent = '⬢ core';
            badge.title = 'Built-in core module';
            nameLine.appendChild(badge);
        } else {
            const badge = document.createElement('span');
            badge.className = 'cyb-mod-badge';
            badge.textContent = row.installed ? 'installed' : 'ext';
            badge.title = row.source || 'External module';
            nameLine.appendChild(badge);
        }
        if (row.manifest?.version) {
            const version = document.createElement('span');
            version.className = 'cyb-mod-version';
            version.textContent = `v${row.manifest.version}`;
            nameLine.appendChild(version);
        }
        if (row.state === 'active' && row.disabledPersistent) {
            const badge = document.createElement('span');
            badge.className = 'cyb-mod-badge cyb-mod-badge-warn';
            badge.textContent = 'off at launch';
            badge.title = 'Running now, but flagged disabled — it will not load at the next launch. Enable it to clear the flag.';
            nameLine.appendChild(badge);
        }
        if (options.violations?.length) {
            const severe = options.violations.some(
                (violation) => violation.kind === 'missing-dependency');
            const badge = document.createElement('span');
            badge.className = 'cyb-mod-badge ' +
                (severe ? 'cyb-mod-badge-error' : 'cyb-mod-badge-warn');
            badge.textContent = '⚠ order';
            badge.title = options.violations.map((violation) => violation.message).join('\n');
            nameLine.appendChild(badge);
        }

        const sub = document.createElement('div');
        sub.className = 'cyb-mod-sub';
        const error = this._moduleErrors.get(row.id);
        if (error) {
            sub.textContent = `⚠ ${error}`;
            sub.classList.add('cyb-mod-error');
            sub.title = error;
        } else if (row.state === 'disabled') {
            // Same section, different durability — say which one this is.
            // (A disabled core module still loads at boot, just paused;
            // only externals are skipped outright.)
            sub.textContent = row.disabledPersistent
                ? (row.isCore
                    ? 'disabled — paused at next launch'
                    : 'disabled — skipped at next launch')
                : 'paused (this session only)';
        } else if (!row.state && row.disabledPersistent) {
            sub.textContent = 'disabled — not loaded';
        } else {
            sub.textContent = meta.label;
        }

        main.append(nameLine, sub);

        const actions = document.createElement('div');
        actions.className = 'cyb-mod-actions';

        const actionBtn = (label, title, handler) => {
            const btn = document.createElement('button');
            btn.className = 'cyb-btn cyb-btn-icon';
            btn.textContent = label;
            btn.title = title;
            btn.onclick = (e) => {
                e.stopPropagation();
                handler(btn);
            };
            return btn;
        };

        const isEssential = ESSENTIAL_MODULES.includes(row.id);
        if (row.state === 'active' || row.state === 'disabled') {
            if (row.state === 'active') {
                if (row.disabledPersistent) {
                    // The 'off at launch' badge says "enable to clear the
                    // flag" — give the row the affordance to do exactly that.
                    actions.appendChild(actionBtn('▶', 'Keep at launch (clear the disable flag)',
                        () => this._moduleOp(() =>
                            this.grid.modules.setEnabled(row.id, true, { persist: true }))));
                }
                actions.appendChild(actionBtn('⏸',
                    isEssential
                        ? 'Pause until restart (essential — cannot be disabled persistently)'
                        : row.isCore
                            ? 'Disable (loads paused at the next launch)'
                            : 'Disable (skipped at the next launch)',
                    () => this._moduleOp(() => isEssential
                        ? this.grid.modules.setEnabled(row.id, false)
                        : this.grid.modules.setEnabled(row.id, false, { persist: true }))));
            } else {
                actions.appendChild(actionBtn('▶', 'Enable',
                    () => this._moduleOp(() => this.grid.modules.enableInstalled(row.id))));
            }
            actions.appendChild(actionBtn('↺', 'Reload (hot swap)', (btn) => {
                btn.disabled = true;
                this._moduleOp(async () => {
                    if (row.installKind === 'code' && row.code) {
                        await this.grid.modules.reloadFromCode(row.code, {
                            id: row.id,
                            integrity: row.integrity,
                            externalOnly: true
                        });
                    } else {
                        await this.grid.modules.reloadModule(row.id);
                    }
                    // A reload lands the module ACTIVE; clear a disable flag
                    // so the row cannot claim one thing and boot another.
                    if (row.disabledPersistent) {
                        await this.grid.modules.setEnabled(row.id, true, { persist: true });
                    }
                });
            }));
        } else if (!row.state && row.installed && (
            (row.installKind === 'code' && row.code) ||
            (row.installKind !== 'code' && row.source)
        )) {
            // Route through enableInstalled for every installed record: it
            // clears a disable flag, keeps the stamp fresh, and — unlike a
            // direct loadOrReloadFromCode — always verifies the sha256 pin
            // via _loadInstalledEntry (a record missing its pin must fail
            // closed, not get a fresh pin computed).
            actions.appendChild(actionBtn('▶',
                row.disabledPersistent ? 'Enable and load now' : 'Load now',
                () => this._moduleOp(() => this.grid.modules.enableInstalled(row.id))));
        }

        if (!row.isCore) {
            // Uninstall drops the persisted entry too; a loaded-but-not-
            // installed external is just unloaded.
            actions.appendChild(actionBtn('🗑', row.installed ? 'Uninstall' : 'Unload', (btn) => {
                const rect = btn.getBoundingClientRect();
                this.grid.modules.get('core.ui')?.api?.showContextMenu?.(rect.left, rect.bottom + 4, [
                    {
                        label: row.installed ? `Uninstall ${row.id}` : `Unload ${row.id}`,
                        icon: '⚠️',
                        action: () => this._moduleOp(() => row.installed
                            ? this.grid.modules.uninstall(row.id)
                            : this.grid.modules.unloadModule(row.id))
                    }
                ]);
            }));
        }

        if (options.orderable) {
            // Focusable handle: the keyboard path for reordering (also the
            // only path in a placed window whose list cannot auto-scroll
            // mid-drag).
            const handle = document.createElement('button');
            handle.type = 'button';
            handle.className = 'cyb-mod-handle';
            handle.textContent = '⠿';
            handle.title = 'Load order: drag the row, or focus this and use Arrow Up/Down';
            handle.setAttribute('aria-label', `Load order for ${row.id}`);
            handle.addEventListener('keydown', (e) => {
                if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
                e.preventDefault();
                e.stopPropagation();
                // Move relative to the VISIBLE neighbor — swapping raw
                // installed-array indices would trade places with hidden
                // disabled entries and look like a dead keypress.
                const visible = options.orderableIds || [];
                const index = visible.indexOf(row.id);
                const neighbor = e.key === 'ArrowUp'
                    ? visible[index - 1] : visible[index + 1];
                if (index === -1 || !neighbor) return;
                this._focusHandle = { id: row.id, root: options.root || null };
                this._moveInstalledNextTo(row.id, neighbor, e.key === 'ArrowDown');
            });
            if (this._focusHandle?.id === row.id &&
                (!this._focusHandle.root || !options.root ||
                    this._focusHandle.root === options.root)) {
                this._focusHandle = null;
                queueMicrotask(() => handle.focus());
            }
            el.append(handle, dot, main, actions);
        } else {
            el.append(dot, main, actions);
        }
        return el;
    }

    // Run a module lifecycle op; errors (dependents, fetch failures) go to
    // a notification. Bus events refresh the rows either way.
    async _moduleOp(fn) {
        try {
            await fn();
        } catch (e) {
            this._notify(e?.message || String(e), 4000);
        }
        this._refreshAll();
    }

    _notify(text, duration = 2500) {
        this.grid.modules.get('core.ui')?.api?.showNotification?.(text, duration);
    }

    // --- Module chips: drag out / drag in ---

    // Module chips dragged out of the Cyberdeck materialize in front of the
    // user, matching files and inventory objects.
    _dropPosition(_clientX, _clientY) {
        const scene = this.grid.modules.get('core.scene');
        if (scene?.camera) {
            const dir = scene.camera.getWorldDirection(
                scene.camera.position.clone().set(0, 0, 0));
            const p = scene.camera.position.clone().addScaledVector(dir, 3);
            return { x: p.x, y: Math.max(0.6, p.y), z: p.z };
        }
        return { x: 0, y: 0.6, z: -3 };
    }

    async _dropModuleIntoWorld(e) {
        let payload = null;
        try {
            payload = JSON.parse(e.dataTransfer.getData(MODULE_MIME));
        } catch (err) { /* not ours */ }
        if (!payload?.moduleId) return;

        const permissions = this.grid.modules.get('core.permissions');
        const spaces = this.grid.modules.get('core.spaces');
        const visiting = spaces?.api?.getContext?.()?.type === 'visiting';
        if (!visiting && permissions?.api?.can &&
            !permissions.api.can('entity:spawn', { layerId: spaces?.api?.getActiveLayer?.() })) {
            this._notify('You cannot place objects here', 3000);
            return;
        }

        const entities = this.grid.modules.get('core.entities');
        const entity = await entities?.api?.spawn?.('core:module', {
            position: this._dropPosition(e.clientX, e.clientY),
            moduleId: payload.moduleId,
            name: payload.moduleId,
            moduleType: payload.moduleType || 'user',
            source: payload.source || null,
            version: payload.version || null,
            ...(payload.integrity ? { integrity: payload.integrity } : {}),
            ...(payload.artifact ? { artifact: payload.artifact } : {})
        });
        if (entity) {
            spaces?.api?.commitEntityTransform?.(entity.id);
            // A placed chip is a world spawn like any other: undoable.
            this.grid.modules.get('core.ui')?.worldInteractions
                ?._pushSpawnUndo?.('place module chip', [entity]);
            this._notify(`Placed ${payload.moduleId} — double-click it to look inside`, 3000);
        }
    }

    // A world entity was dropped on the modules list: reclaim module chips
    // (the module itself is always listed — the chip is just its handle).
    _onChipDrop(e) {
        const entities = this.grid.modules.get('core.entities');
        const chips = (e.detail?.entityIds || [])
            .map((id) => entities?.api?.get?.(id))
            .filter((entity) => entity?.type === 'core:module');
        if (!chips.length) return; // leave the drop to the world

        e.preventDefault(); // consumed: WorldInteractions skips world placement
        // Canonical undo snapshots (WorldInteractions folds the full
        // transform into data and keeps stable ids): undo restores each
        // chip with its rotation/scale under its original id, so redo
        // removes exactly those — never a sibling chip that happens to
        // reference the same module.
        const world = this.grid.modules.get('core.ui')?.worldInteractions;
        const snapshots = chips
            .map((chip) => world?._serializeEntity?.(chip))
            .filter(Boolean);
        e.detail.respondWith?.((async () => {
            for (const chip of chips) {
                entities.api.remove(chip.id);
            }
            if (snapshots.length) {
                e.detail.registerUndo?.({
                    label: 'reclaim module chip',
                    undo: () => this.grid.modules.get('core.ui')
                        ?.worldInteractions?._respawnSnapshots?.(snapshots),
                    redo: () => {
                        const live = this.grid.modules.get('core.entities');
                        for (const snap of snapshots) {
                            live?.api?.remove?.(snap.id);
                        }
                    }
                });
            }
            this._notify(`Reclaimed ${chips.length} module chip${chips.length === 1 ? '' : 's'}`);
        })());
    }

    // --- Shared helpers ---

    _fieldRow(label) {
        const row = document.createElement('div');
        row.className = 'cyb-field';
        const labelEl = document.createElement('label');
        labelEl.className = 'cyb-label';
        labelEl.textContent = label;
        row.appendChild(labelEl);
        return row;
    }

    _readonlyField(label, value, { multiline = false } = {}) {
        const row = this._fieldRow(label);
        const el = document.createElement('div');
        el.className = 'cyb-value' + (multiline ? ' cyb-value-multiline' : '');
        el.textContent = value;
        row.appendChild(el);
        return row;
    }

    _availabilityLabel(availability) {
        return (AVAILABILITY[availability] || AVAILABILITY.online).label;
    }

    _formatWhen(timestamp) {
        try {
            return new Date(timestamp).toLocaleDateString(undefined, {
                year: 'numeric', month: 'short', day: 'numeric'
            });
        } catch (e) {
            return '';
        }
    }

    // Persist profile fields; the users module emits 'profile-updated',
    // which refreshes every open window and (via core.presence) pushes the
    // change into the live broadcast so peers see it immediately.
    _commit(fields) {
        this.grid.modules.get('core.users')?.api?.updateProfile?.(fields);
    }

    _injectStyles() {
        if (document.getElementById('cyberdeck-styles')) return;

        const style = document.createElement('style');
        style.id = 'cyberdeck-styles';
        style.textContent = `
            .cyb-root {
                display: flex;
                flex-direction: column;
                gap: 8px;
                height: 100%;
                font-family: 'Inter', system-ui, sans-serif;
            }

            .cyb-tabs {
                display: flex;
                gap: 4px;
                flex-shrink: 0;
                border-bottom: 1px solid rgba(255,255,255,0.1);
                padding-bottom: 6px;
            }
            .cyb-tab {
                appearance: none;
                border: 0;
                background: transparent;
                color: rgba(255,255,255,0.55);
                font-size: 12px;
                font-weight: 600;
                padding: 5px 12px;
                border-radius: 6px;
                cursor: pointer;
                user-select: none;
            }
            .cyb-tab:hover { background: rgba(255,255,255,0.08); color: #fff; }
            .cyb-tab.active {
                background: rgba(99,102,241,0.25);
                color: #c7d2fe;
            }

            .cyb-pane {
                flex: 1 1 auto;
                min-height: 0;
                overflow-y: auto;
                scrollbar-width: thin;
                scrollbar-color: #555 transparent;
                padding-right: 4px;
            }
            .cyb-pane::-webkit-scrollbar { width: 5px; }
            .cyb-pane::-webkit-scrollbar-thumb { background: #555; border-radius: 3px; }
            .cyb-pane-modules { display: flex; flex-direction: column; overflow: hidden; }

            .cyb-header {
                display: flex;
                align-items: center;
                gap: 14px;
                padding: 6px 2px 12px 2px;
                border-bottom: 1px solid rgba(255,255,255,0.08);
                margin-bottom: 10px;
            }
            .cyb-avatar { flex-shrink: 0; }
            .cyb-header-id { min-width: 0; }
            .cyb-header-name {
                font-size: 16px;
                font-weight: 600;
                color: #fff;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .cyb-header-status {
                display: flex;
                align-items: center;
                gap: 6px;
                margin-top: 4px;
                font-size: 12px;
                color: rgba(255,255,255,0.6);
            }
            .cyb-status-dot {
                width: 8px;
                height: 8px;
                border-radius: 50%;
                flex-shrink: 0;
            }

            .cyb-fields { display: flex; flex-direction: column; gap: 12px; }
            .cyb-field { display: flex; flex-direction: column; gap: 5px; }
            .cyb-label {
                font-size: 11px;
                text-transform: uppercase;
                letter-spacing: 1px;
                color: rgba(255,255,255,0.4);
            }
            .cyb-value {
                font-size: 13px;
                color: rgba(255,255,255,0.85);
            }
            .cyb-value-multiline { white-space: pre-wrap; line-height: 1.5; }

            .cyb-input {
                background: rgba(255,255,255,0.06);
                border: 1px solid rgba(255,255,255,0.2);
                border-radius: 6px;
                color: #fff;
                font-size: 13px;
                font-family: inherit;
                padding: 6px 10px;
            }
            .cyb-input:focus {
                outline: none;
                border-color: rgba(99,102,241,0.6);
            }
            .cyb-input::placeholder { color: rgba(255,255,255,0.3); }
            .cyb-textarea { resize: vertical; min-height: 48px; }

            .cyb-identity {
                display: flex;
                align-items: center;
                gap: 8px;
            }
            .cyb-key {
                background: rgba(255,255,255,0.08);
                border-radius: 4px;
                padding: 3px 7px;
                font-size: 12px;
                color: rgba(255,255,255,0.75);
            }

            .cyb-btn {
                background: rgba(255,255,255,0.06);
                border: 1px solid rgba(255,255,255,0.15);
                color: rgba(255,255,255,0.75);
                border-radius: 6px;
                cursor: pointer;
                font-size: 12px;
                font-family: inherit;
                padding: 6px 12px;
            }
            .cyb-btn:hover:not(:disabled) {
                background: rgba(255,255,255,0.15);
                color: #fff;
            }
            .cyb-btn:disabled { opacity: 0.4; cursor: default; }
            .cyb-btn-small { padding: 3px 9px; flex-shrink: 0; }
            .cyb-btn-icon { padding: 3px 7px; font-size: 12px; line-height: 1.4; }
            .cyb-btn-primary {
                background: rgba(99,102,241,0.28);
                border-color: rgba(99,102,241,0.65);
                color: #e0e7ff;
            }

            .cyb-security {
                display: flex;
                flex-direction: column;
                gap: 8px;
                margin-top: 16px;
                padding: 12px;
                border: 1px solid rgba(99,102,241,0.28);
                border-radius: 9px;
                background: rgba(99,102,241,0.07);
            }
            .cyb-security-heading {
                color: #e0e7ff;
                font-size: 12px;
                font-weight: 700;
                letter-spacing: 0.08em;
                text-transform: uppercase;
            }
            .cyb-security-copy {
                color: rgba(255,255,255,0.55);
                font-size: 11px;
                line-height: 1.5;
            }
            .cyb-security-actions { display: flex; flex-wrap: wrap; gap: 7px; }
            .cyb-password-form {
                display: grid;
                grid-template-columns: repeat(3, minmax(0, 1fr));
                align-items: end;
                gap: 7px;
                margin-top: 2px;
                padding-top: 9px;
                border-top: 1px solid rgba(255,255,255,0.09);
            }
            .cyb-password-form[hidden] { display: none; }
            .cyb-password-field {
                display: flex;
                flex-direction: column;
                gap: 4px;
                color: rgba(255,255,255,0.48);
                font-size: 10px;
            }
            .cyb-password-field .cyb-input { min-width: 0; }
            .cyb-security-status {
                min-height: 1.4em;
                color: rgba(255,255,255,0.55);
                font-size: 11px;
                line-height: 1.4;
            }
            .cyb-security-status[data-tone="error"] { color: #fca5a5; }
            .cyb-security-status[data-tone="success"] { color: #86efac; }
            @media (max-width: 560px) {
                .cyb-password-form { grid-template-columns: 1fr; }
            }

            .cyb-avatar-stage {
                display: flex;
                flex-direction: column;
                align-items: center;
                gap: 4px;
                padding: 10px 0 14px 0;
                margin-bottom: 12px;
                background: rgba(255,255,255,0.03);
                border: 1px solid rgba(255,255,255,0.08);
                border-radius: 10px;
            }
            .cyb-avatar-stage-name {
                font-size: 13px;
                font-weight: 600;
                color: #fff;
            }

            .cyb-disc-patterns {
                display: grid;
                grid-template-columns: repeat(4, minmax(0, 1fr));
                gap: 6px;
            }
            .cyb-disc-pattern {
                min-width: 0;
                padding: 8px;
                border: 1px solid rgba(255,255,255,0.11);
                border-radius: 8px;
                background: rgba(255,255,255,0.035);
                color: rgba(255,255,255,0.72);
                text-align: left;
                cursor: pointer;
            }
            .cyb-disc-pattern strong,
            .cyb-disc-pattern span { display: block; }
            .cyb-disc-pattern strong { color: #f8fafc; font-size: 11px; }
            .cyb-disc-pattern span {
                margin-top: 3px;
                color: rgba(255,255,255,0.42);
                font-size: 9px;
                line-height: 1.35;
            }
            .cyb-disc-pattern:hover,
            .cyb-disc-pattern:focus-visible {
                border-color: rgba(129,140,248,0.55);
                background: rgba(99,102,241,0.11);
                outline: none;
            }
            .cyb-disc-pattern.active {
                border-color: rgba(103,232,249,0.72);
                box-shadow: inset 0 0 18px rgba(34,211,238,0.08);
            }
            .cyb-disc-design {
                display: grid;
                grid-template-columns: repeat(3, minmax(92px, 1fr));
                gap: 10px;
                align-items: end;
            }
            .cyb-disc-explainer,
            .cyb-disc-default-copy {
                color: rgba(255,255,255,0.46);
                font-size: 10px;
                line-height: 1.45;
            }
            .cyb-disc-default-copy {
                margin-top: 1px;
                color: rgba(165,243,252,0.58);
            }
            .cyb-disc-reset { grid-column: 1 / -1; }
            .cyb-disc-control {
                display: flex;
                min-width: 0;
                flex-direction: column;
                gap: 6px;
                color: rgba(255,255,255,0.52);
                font-size: 10px;
            }
            .cyb-disc-control > span {
                display: flex;
                justify-content: space-between;
                gap: 8px;
            }
            .cyb-disc-control output {
                color: rgba(255,255,255,0.34);
                font: 9px ui-monospace, SFMono-Regular, Menlo, monospace;
            }
            .cyb-disc-control input[type="range"] {
                width: 100%;
                margin: 0;
                accent-color: #67e8f9;
            }
            .cyb-disc-body,
            .cyb-disc-accent,
            .cyb-disc-marker {
                width: 100%;
                height: 28px;
                padding: 0;
                border: 1px solid rgba(255,255,255,0.2);
                border-radius: 6px;
                background: transparent;
                cursor: pointer;
            }
            @media (max-width: 620px) {
                .cyb-disc-patterns { grid-template-columns: repeat(2, minmax(0, 1fr)); }
                .cyb-disc-design { grid-template-columns: repeat(2, minmax(0, 1fr)); }
            }

            .cyb-swatches {
                display: flex;
                flex-wrap: wrap;
                gap: 6px;
            }
            .cyb-swatch {
                width: 24px;
                height: 24px;
                border-radius: 6px;
                border: 2px solid transparent;
                cursor: pointer;
                padding: 0;
            }
            .cyb-swatch:hover { transform: scale(1.12); }
            .cyb-swatch.active {
                border-color: #fff;
                box-shadow: 0 0 0 2px rgba(99,102,241,0.7);
            }

            .cyb-picker-line {
                display: flex;
                align-items: center;
                gap: 8px;
                margin-top: 6px;
            }
            .cyb-color-picker {
                width: 42px;
                height: 28px;
                padding: 0;
                border: 1px solid rgba(255,255,255,0.2);
                border-radius: 6px;
                background: transparent;
                cursor: pointer;
            }
            .cyb-color-alpha {
                flex: 1;
                min-width: 70px;
                accent-color: #6366f1;
                cursor: pointer;
            }
            .cyb-color-alpha-number {
                width: 50px;
                flex-shrink: 0;
                box-sizing: border-box;
                padding: 4px 5px;
                text-align: right;
                font-variant-numeric: tabular-nums;
            }
            .cyb-color-alpha-unit {
                margin-left: -5px;
                font-size: 11px;
                color: rgba(255,255,255,0.45);
            }

            .cyb-cam-buttons { display: flex; gap: 8px; }
            .cyb-cam-btn { flex: 1; }
            .cyb-cam-btn.active {
                background: rgba(99,102,241,0.25);
                border-color: rgba(99,102,241,0.6);
                color: #c7d2fe;
            }

            .cyb-fov-controls {
                display: flex;
                flex-direction: column;
                gap: 6px;
                margin-top: 7px;
                padding-top: 8px;
                border-top: 1px solid rgba(255,255,255,0.08);
            }
            .cyb-fov-header,
            .cyb-fov-line {
                display: flex;
                align-items: center;
                gap: 10px;
            }
            .cyb-fov-header { justify-content: space-between; }
            .cyb-fov-label {
                font-size: 12px;
                color: rgba(255,255,255,0.72);
            }
            .cyb-fov-value {
                min-width: 34px;
                text-align: right;
                font-size: 12px;
                font-variant-numeric: tabular-nums;
                color: #c7d2fe;
            }
            .cyb-fov-slider {
                flex: 1;
                min-width: 0;
                accent-color: #6366f1;
                cursor: pointer;
            }
            .cyb-fov-slider:disabled { opacity: 0.4; cursor: default; }

            .cyb-third-person-offsets {
                display: flex;
                flex-direction: column;
                gap: 8px;
                margin-top: 7px;
                padding-top: 8px;
                border-top: 1px solid rgba(255,255,255,0.08);
            }
            .cyb-third-person-offset-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 10px;
            }
            .cyb-third-person-offset-group {
                display: flex;
                flex-direction: column;
                gap: 4px;
            }
            .cyb-third-person-offset-label {
                color: rgba(255,255,255,0.48);
                font-size: 10px;
                letter-spacing: 0.05em;
                text-transform: uppercase;
            }
            .cyb-third-person-offset-grid {
                display: grid;
                grid-template-columns: repeat(3, minmax(0, 1fr));
                gap: 6px;
            }
            .cyb-third-person-axis {
                display: grid;
                grid-template-columns: auto minmax(0, 1fr);
                align-items: center;
                gap: 5px;
                color: rgba(255,255,255,0.42);
                font-size: 10px;
            }
            .cyb-third-person-offset-input {
                min-width: 0;
                width: 100%;
                box-sizing: border-box;
                padding: 4px 5px;
                text-align: right;
                font-variant-numeric: tabular-nums;
            }

            .cyb-hint {
                margin-top: 10px;
                font-size: 11px;
                line-height: 1.5;
                color: rgba(255,255,255,0.4);
                flex-shrink: 0;
            }

            /* Modules tab */
            .cyb-mod-bar {
                display: flex;
                gap: 6px;
                flex-shrink: 0;
                margin-bottom: 8px;
            }
            .cyb-mod-url { flex: 1; min-width: 0; }
            .cyb-mod-list {
                flex: 1 1 auto;
                min-height: 0;
                overflow-y: auto;
                scrollbar-width: thin;
                scrollbar-color: #555 transparent;
                display: flex;
                flex-direction: column;
                gap: 3px;
                padding: 2px;
                border-radius: 8px;
            }
            .cyb-mod-list::-webkit-scrollbar { width: 5px; }
            .cyb-mod-list::-webkit-scrollbar-thumb { background: #555; border-radius: 3px; }
            .cyb-mod-list.grid-entity-drop-hover {
                outline: 2px dashed #6366f1;
                outline-offset: -3px;
                background: rgba(99,102,241,0.08);
            }
            .cyb-mod-row {
                display: flex;
                align-items: center;
                gap: 9px;
                padding: 6px 8px;
                border-radius: 7px;
                background: rgba(255,255,255,0.03);
                border: 1px solid rgba(255,255,255,0.06);
                cursor: grab;
                user-select: none;
            }
            .cyb-mod-row:hover {
                background: rgba(99,102,241,0.1);
                border-color: rgba(99,102,241,0.4);
            }
            .cyb-mod-row:active { cursor: grabbing; }
            .cyb-mod-dot {
                width: 9px;
                height: 9px;
                border-radius: 50%;
                flex-shrink: 0;
                box-shadow: 0 0 6px currentColor;
            }
            .cyb-mod-main { flex: 1; min-width: 0; }
            .cyb-mod-name {
                display: flex;
                align-items: center;
                gap: 7px;
                font-size: 12px;
                font-weight: 600;
                color: #eee;
                overflow: hidden;
                white-space: nowrap;
            }
            .cyb-mod-badge {
                font-size: 9px;
                font-weight: 700;
                text-transform: uppercase;
                letter-spacing: 0.5px;
                padding: 1px 6px;
                border-radius: 4px;
                background: rgba(6,182,212,0.15);
                color: #67e8f9;
                flex-shrink: 0;
            }
            .cyb-mod-badge-core {
                background: rgba(99,102,241,0.2);
                color: #c7d2fe;
            }
            .cyb-mod-version {
                font-size: 10px;
                color: rgba(255,255,255,0.4);
                flex-shrink: 0;
            }
            .cyb-mod-sub {
                font-size: 10px;
                color: rgba(255,255,255,0.4);
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .cyb-mod-error { color: #fca5a5; }
            .cyb-mod-actions {
                display: flex;
                gap: 4px;
                flex-shrink: 0;
            }
            .cyb-mod-toolbar {
                display: flex;
                gap: 6px;
                flex-shrink: 0;
                margin-bottom: 8px;
            }
            .cyb-btn-warn {
                border-color: rgba(245,158,11,0.55);
                color: #fbbf24;
            }
            .cyb-mod-warnbar {
                flex-shrink: 0;
                font-size: 11px;
                color: #fbbf24;
                background: rgba(245,158,11,0.08);
                border: 1px solid rgba(245,158,11,0.25);
                border-radius: 6px;
                padding: 6px 8px;
                margin-bottom: 8px;
            }
            .cyb-mod-section-title {
                font-size: 10px;
                font-weight: 700;
                text-transform: uppercase;
                letter-spacing: 0.08em;
                color: rgba(255,255,255,0.45);
                margin: 8px 2px 2px;
                flex-shrink: 0;
            }
            .cyb-mod-core, .cyb-mod-externals, .cyb-mod-disabled {
                display: flex;
                flex-direction: column;
                gap: 3px;
                border-radius: 8px;
                padding: 2px;
                border: 1px dashed transparent;
                min-height: 30px;
                /* The outer .cyb-mod-list scrolls; sections must never be
                   flex-squeezed or their rows overflow onto later sections. */
                flex-shrink: 0;
            }
            .cyb-mod-row { flex-shrink: 0; }
            .cyb-mod-disabled { border-color: rgba(255,255,255,0.08); }
            .cyb-mod-drop-hover {
                border-color: rgba(99,102,241,0.6);
                background: rgba(99,102,241,0.08);
            }
            .cyb-mod-empty {
                font-size: 11px;
                color: rgba(255,255,255,0.35);
                padding: 6px 8px;
            }
            .cyb-mod-drag-source { opacity: 0.5; }
            .cyb-mod-row.cyb-drop-before { box-shadow: inset 0 3px 0 #818cf8; }
            .cyb-mod-row.cyb-drop-after { box-shadow: inset 0 -3px 0 #818cf8; }
            .cyb-mod-handle {
                background: none;
                border: none;
                color: rgba(255,255,255,0.4);
                cursor: grab;
                font-size: 12px;
                padding: 2px 2px 2px 0;
                flex-shrink: 0;
            }
            .cyb-mod-handle:focus-visible {
                outline: 1px solid #6366f1;
                border-radius: 4px;
                color: #fff;
            }
            .cyb-mod-badge-warn {
                background: rgba(245,158,11,0.15);
                color: #fbbf24;
            }
            .cyb-mod-badge-error {
                background: rgba(239,68,68,0.15);
                color: #fca5a5;
            }
        `;
        document.head.appendChild(style);
    }
}
