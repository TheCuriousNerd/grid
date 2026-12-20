// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { getLayerChatRoomId } from '../network/RoomChatManager.js';
import { setGridIcon } from './icons/GridIcon.js';
import { enableTabStripWheelScroll } from './TabStripScroll.js';
import { parseEmoteCommand } from '../../../../shared/avatar-emotes.js';

const CHAT_WINDOW_KIND = 'chat';
export const CHAT_TOGGLE_WIDGET_KIND = 'core.ui:chat-toggle';
export const CHAT_TOGGLE_WIDGET_ID = 'core.ui:chat-toggle';
const CHAT_STATE_KEY = 'chatWindow:v1';
const CHAT_TAB_DRAG_MIME = 'application/x-grid-chat-tab';
const MAX_TABS = 32;
const TOGGLE_SIZE = 48;
const TOGGLE_EDGE = 20;
const TOGGLE_GAP = 10;
const TOGGLE_DRAG_THRESHOLD = 5;
const TOGGLE_SNAP_DISTANCE = 80;
const CHAT_BOTTOM_THRESHOLD = 24;
const WINDOW_MARGIN = 28;
const WINDOW_EDGE = 20;

// The launcher outlives the window it opens. Although desktop windows draw
// above the circular widget layer, opening clear of the launcher rail keeps
// both the launchers and the new window controls separately reachable: above
// the rail when there is headroom, otherwise beside it. Clearing only chat's
// own button is not enough — it usually sits at the foot of a rail of them, so
// the blockers are taken together and rechecked after each move. A window the
// user has placed keeps its own coordinates; this is only where a new one opens.
export function placeClearOfWidgets(desired, rects = []) {
    const { width, height } = desired;
    const blockers = rects.filter((rect) => rect?.width > 0 && rect?.height > 0);
    let { x, y } = desired;
    for (let pass = 0; pass < 3; pass++) {
        const inTheWay = blockers.filter((rect) => x < rect.right && x + width > rect.left
            && y < rect.bottom && y + height > rect.top);
        if (!inTheWay.length) return { x, y };
        const lifted = Math.min(...inTheWay.map((rect) => rect.top)) - TOGGLE_GAP - height;
        if (lifted >= WINDOW_EDGE) {
            y = lifted;
            continue;
        }
        const beside = Math.min(...inTheWay.map((rect) => rect.left)) - TOGGLE_GAP - width;
        if (beside < WINDOW_EDGE) break;
        x = beside;
        y = desired.y;
    }
    return { x: desired.x, y: desired.y };
}

function cleanLabel(value, fallback = 'Chat') {
    return String(value || fallback).trim().slice(0, 80) || fallback;
}

export function normalizeChatTab(value) {
    if (!value || typeof value !== 'object') return null;
    const type = value.type === 'whisper' ? 'dm' : value.type;
    if (type === 'layer') {
        const roomId = String(value.roomId || '').trim().slice(0, 220);
        if (!roomId) return null;
        return {
            id: `layer:${roomId}`,
            type,
            roomId,
            title: cleanLabel(value.title, 'Layer'),
            draft: String(value.draft || '').slice(0, 8000),
            ...(value.autoJoined === true ? { autoJoined: true } : {})
        };
    }
    if (type === 'party') {
        const partyId = String(value.partyId || '').trim().slice(0, 120);
        if (!partyId) return null;
        return {
            id: `party:${partyId}`,
            type,
            partyId,
            title: cleanLabel(value.title, 'Party'),
            draft: String(value.draft || '').slice(0, 8000)
        };
    }
    if (type === 'dm') {
        const publicKey = String(value.publicKey || value.target || '').trim().slice(0, 256);
        if (!publicKey) return null;
        return {
            id: `dm:${publicKey}`,
            type,
            publicKey,
            title: cleanLabel(value.title, 'Direct message'),
            draft: String(value.draft || '').slice(0, 8000)
        };
    }
    return null;
}

export class ChatPanel {
    get ui() { return this.grid.modules.get('core.ui'); }
    get windowManager() { return this.ui?.windowManager; }
    get widgetManager() { return this.ui?.widgetManager; }
    get storage() { return this.grid.modules.get('core.storage'); }
    get users() { return this.grid.modules.get('core.users'); }
    get spaces() { return this.grid.modules.get('core.spaces'); }
    get party() { return this.spaces?.party; }
    get network() { return this.grid.modules.get('core.network'); }
    get roomChat() { return this.network?.api?.chat || null; }
    get directChat() { return this.grid.modules.get('core.chat')?.api || null; }
    get presence() { return this.grid.modules.get('core.presence'); }

    constructor(grid) {
        this.grid = grid;
        this.toggleButton = null;
        this.tabs = [];
        this.activeTabId = null;
        this.unread = new Map();
        this.views = new Set();
        this._sources = new Set();
        this._draggedTabId = null;
        this._toggleDrag = null;
        this._toggleDragListeners = null;
        this._suppressToggleClick = false;
        this._disposeToggleKind = null;
        this._joinedLayerRooms = new Set();

        this._onRoomUpdate = (detail = {}) => this._handleRoomUpdate(detail);
        this._onDirectMessage = (detail = {}) => this._handleDirectMessage(detail);
        this._onPartyMessage = (detail = {}) => this._handlePartyMessage(detail);
        this._onPartyState = () => {
            this._refreshPartyTabTitle();
            this._renderAll();
        };
        this._onConnection = () => this._renderAll();
    }

    init() {
        this._injectStyles();
        this._loadState();
        this._registerWindowKind();
        this._buildToggle();
        this._installApi();
        this._bindForeignSources();

        const refreshLayers = () => {
            this._syncLayerTabs();
            this._ensureDefaultTab();
            this._renderAll();
        };
        for (const event of [
            'layer:changed', 'layer:created', 'layer:deleted', 'layer:renamed',
            'context:changed', 'layer:runtime-loaded', 'layer:runtime-released',
            'layer:runtime-backgrounded'
        ]) {
            this.grid.modules.on(event, refreshLayers);
        }
        this.grid.modules.on('module:loaded', ({ id }) => {
            if (!['core.network', 'core.chat', 'core.spaces', 'core.presence'].includes(id)) return;
            this._bindForeignSources();
            refreshLayers();
        });
        this.grid.modules.on('module:reloaded', ({ id }) => {
            if (!['core.network', 'core.chat', 'core.spaces', 'core.presence'].includes(id)) return;
            this._bindForeignSources();
            refreshLayers();
        });

        this._syncLayerTabs();
        this._ensureDefaultTab();
        this._syncToggle();
    }

    destroy() {
        this._persistState();
        this.roomChat?.off?.('room-update', this._onRoomUpdate);
        this.directChat?.off?.('message', this._onDirectMessage);
        for (const event of ['party:message', 'party:created', 'party:joined', 'party:left', 'party:update']) {
            this.party?.off?.(event, event === 'party:message' ? this._onPartyMessage : this._onPartyState);
        }
        for (const event of ['status-changed', 'connected']) {
            this.network?.api?.off?.(event, this._onConnection);
        }
        if (this.ui?.api?.openChat === this._openChatApi) delete this.ui.api.openChat;
        this._disposeKind?.();
        this._disposeKind = null;
        this._detachToggleDragListeners();
        this._disposeToggleKind?.();
        this._disposeToggleKind = null;
        this.toggleButton?.remove();
        this.toggleButton = null;
        this.views.clear();
        document.getElementById('chat-panel-styles')?.remove();
    }

    _installApi() {
        this._openChatApi = (target = null) => this.open(target);
        if (this.ui?.api) this.ui.api.openChat = this._openChatApi;
    }

    _registerWindowKind() {
        if (!this.windowManager || this._registeredWindowManager === this.windowManager) return;
        this._disposeKind?.();
        this._registeredWindowManager = this.windowManager;
        this._disposeKind = this.windowManager.registerKind(
            CHAT_WINDOW_KIND,
            (params, context) => this._buildWindowOptions(params, context)
        );
    }

    _buildToggle() {
        if (!this.widgetManager) {
            this.toggleButton = this._createToggleButton();
            this.ui?.manager?.addElement?.(this.toggleButton);
            return;
        }
        this._disposeToggleKind?.();
        this._disposeToggleKind = this.widgetManager.registerKind(
            CHAT_TOGGLE_WIDGET_KIND,
            () => ({
                chrome: 'bare',
                content: this._createToggleButton(),
                width: TOGGLE_SIZE,
                className: 'chat-toggle-widget',
                // The shell names the region; the button inside it names the
                // action, which changes with chat's state. Naming both would
                // leave this one stale the moment the other moved on.
                ariaLabel: 'Chat',
                cornerSnapping: {
                    size: TOGGLE_SIZE,
                    gap: TOGGLE_GAP,
                    edge: TOGGLE_EDGE,
                    snapDistance: TOGGLE_SNAP_DISTANCE
                },
                cornerSlot: {
                    corner: 'bottom-right',
                    axis: 'vertical',
                    index: 0
                },
                contextMenuItems: (widget) => [{
                    label: 'Hide chat button',
                    icon: 'grid:close',
                    action: () => widget.hide()
                }],
                onDestroy: () => {
                    this._detachToggleDragListeners();
                    this.toggleButton = null;
                }
            }),
            {
                owner: this.grid.moduleId || 'core.ui',
                label: 'Chat button',
                description: 'Round launcher that opens and closes chat. Drag it freely or snap it into a corner row or column.',
                defaultPlacement: 'bottom-right',
                defaultVisible: true,
                configurable: true
            }
        );
        // Rebuilt against this instance's builder, not removed: preserveGroups
        // keeps a group the bubble leads from being dissolved by the rebuild.
        this.widgetManager.remove?.(CHAT_TOGGLE_WIDGET_ID, { preserveGroups: true });
        this.widgetManager.create({
            id: CHAT_TOGGLE_WIDGET_ID,
            kind: CHAT_TOGGLE_WIDGET_KIND,
            params: {}
        });
    }

    _createToggleButton() {
        this.toggleButton = document.createElement('button');
        this.toggleButton.type = 'button';
        this.toggleButton.className = 'chat-toggle';
        this.toggleButton.title = 'Open chat';
        this.toggleButton.setAttribute('aria-label', 'Open chat');
        const icon = document.createElement('span');
        icon.className = 'chat-toggle-icon';
        icon.setAttribute('aria-hidden', 'true');
        setGridIcon(icon, 'messages', { size: 22 });
        const unread = document.createElement('span');
        unread.className = 'chat-unread';
        unread.hidden = true;
        this.toggleButton.append(icon, unread);
        this.toggleButton.addEventListener('mousedown', (event) => this._beginToggleDrag(event));
        this.toggleButton.addEventListener('click', (event) => {
            if (this._suppressToggleClick) {
                this._suppressToggleClick = false;
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            this.toggle();
        });
        return this.toggleButton;
    }

    _beginToggleDrag(event) {
        const widget = this.widgetManager?.get?.(CHAT_TOGGLE_WIDGET_ID);
        if (event.button !== 0 || !widget || widget.movementLocked) return;
        event.preventDefault();
        event.stopPropagation();
        this._detachToggleDragListeners();
        this._toggleDrag = {
            widget,
            startX: event.clientX,
            startY: event.clientY,
            moved: false,
            offsetX: 0,
            offsetY: 0
        };
        const move = (moveEvent) => this._moveToggleDrag(moveEvent);
        const up = () => this._finishToggleDrag();
        const blur = () => this._finishToggleDrag();
        globalThis.window?.addEventListener?.('mousemove', move);
        globalThis.window?.addEventListener?.('mouseup', up);
        globalThis.window?.addEventListener?.('blur', blur);
        this._toggleDragListeners = { move, up, blur };
    }

    _moveToggleDrag(event) {
        const drag = this._toggleDrag;
        if (!drag || drag.widget.movementLocked) return;
        if (!drag.moved) {
            const travelled = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
            if (travelled < TOGGLE_DRAG_THRESHOLD) return;
            drag.moved = true;
            const rect = drag.widget.el.getBoundingClientRect();
            drag.offsetX = drag.startX - rect.left;
            drag.offsetY = drag.startY - rect.top;
            drag.widget.el.classList.add('grid-widget--dragging');
        }
        const layerRect = this.widgetManager.layer?.getBoundingClientRect?.() || { left: 0, top: 0 };
        this.widgetManager.setPosition(
            CHAT_TOGGLE_WIDGET_ID,
            event.clientX - layerRect.left - drag.offsetX,
            event.clientY - layerRect.top - drag.offsetY,
            { persist: false, notify: false }
        );
    }

    _finishToggleDrag() {
        const drag = this._toggleDrag;
        this._toggleDrag = null;
        this._detachToggleDragListeners();
        if (!drag) return;
        drag.widget.el.classList.remove('grid-widget--dragging');
        if (!drag.moved) return;
        this._suppressToggleClick = true;
        setTimeout(() => {
            this._suppressToggleClick = false;
        }, 0);
        if (!this.widgetManager.snapToCorner(
            CHAT_TOGGLE_WIDGET_ID,
            { distance: TOGGLE_SNAP_DISTANCE, grouping: true }
        )) {
            this.widgetManager.setPosition(
                CHAT_TOGGLE_WIDGET_ID,
                drag.widget.x,
                drag.widget.y
            );
        }
    }

    _detachToggleDragListeners() {
        const listeners = this._toggleDragListeners;
        if (!listeners) return;
        globalThis.window?.removeEventListener?.('mousemove', listeners.move);
        globalThis.window?.removeEventListener?.('mouseup', listeners.up);
        globalThis.window?.removeEventListener?.('blur', listeners.blur);
        this._toggleDragListeners = null;
    }

    _bindForeignSources() {
        // These emitters are manager-owned rather than ModuleContext-owned.
        // Re-adding a Set-backed handler is harmless and reconnects us after a
        // dependency reload whose API object itself was reused.
        this.roomChat?.on?.('room-update', this._onRoomUpdate);
        this.directChat?.on?.('message', this._onDirectMessage);
        this.party?.on?.('party:message', this._onPartyMessage);
        for (const event of ['party:created', 'party:joined', 'party:left', 'party:update']) {
            this.party?.on?.(event, this._onPartyState);
        }
        for (const event of ['status-changed', 'connected']) {
            this.network?.api?.on?.(event, this._onConnection);
        }
    }

    _loadState() {
        const saved = this.storage?.api?.get?.(CHAT_STATE_KEY, null);
        if (!saved || saved.version !== 1 || !Array.isArray(saved.tabs)) return;
        const seen = new Set();
        for (const raw of saved.tabs.slice(0, MAX_TABS)) {
            const tab = normalizeChatTab(raw);
            if (!tab || seen.has(tab.id)) continue;
            seen.add(tab.id);
            this.tabs.push(tab);
        }
        this.activeTabId = this.tabs.some((tab) => tab.id === saved.activeTabId)
            ? saved.activeTabId
            : this.tabs[0]?.id || null;
        if (Array.isArray(saved.joinedLayerRooms)) {
            this._joinedLayerRooms = new Set(saved.joinedLayerRooms.filter((roomId) =>
                typeof roomId === 'string' && roomId.startsWith('layer-') && roomId.length <= 220));
        }
    }

    _persistState() {
        this.storage?.api?.set?.(CHAT_STATE_KEY, {
            version: 1,
            tabs: this.tabs.slice(0, MAX_TABS).map((tab) => ({ ...tab })),
            activeTabId: this.activeTabId,
            // Remember which rooms were already joined even when their tabs
            // were closed, so a UI reload does not act like a new layer join.
            joinedLayerRooms: [...this._joinedLayerRooms]
        });
    }

    _findWindow() {
        for (const win of this.windowManager?.windows || []) {
            if (win.kind === CHAT_WINDOW_KIND) return win;
        }
        return null;
    }

    open(target = null) {
        this._registerWindowKind();
        if (target) this._openTab(target, { activate: true });
        this._ensureDefaultTab();
        this._retainTab(this._activeTab());
        const existing = this._findWindow();
        if (existing?.entityId) {
            // Chat lives in the world. Make the launcher useful by retracting
            // that singleton surface back to the desktop instead of focusing a
            // composer that may be off-camera.
            const restoring = existing.toggle3D();
            void Promise.resolve(restoring).finally(() => {
                const desktop = this._findWindow();
                if (desktop && !desktop.entityId) {
                    desktop.activate();
                    this._focusComposer();
                }
                this._syncToggle();
            });
            return existing;
        }
        if (existing) {
            existing.activate();
            this._focusComposer();
            this._syncToggle();
            return existing;
        }
        if (!this.windowManager) return null;

        const owner = this.users?.api?.getCurrentUser?.()?.publicKey || null;
        const options = this._buildWindowOptions({ owner });
        if (!options) return null;
        const placement = placeClearOfWidgets({
            x: Math.max(WINDOW_EDGE, window.innerWidth - options.width - WINDOW_MARGIN),
            y: Math.max(WINDOW_EDGE, window.innerHeight - options.height - WINDOW_MARGIN),
            width: options.width,
            height: options.height
        }, this._widgetRects());
        const win = this.windowManager.create({
            ...options,
            x: placement.x,
            y: placement.y,
            kind: CHAT_WINDOW_KIND,
            params: { owner },
            // Chat history and recipients are personal UI state. A private
            // anchor stores reconstruction data only in the owner's profile.
            privatePlacement: true
        });
        this._syncToggle();
        this._focusComposer();
        return win;
    }

    // The circle is a door, not a one-way switch: the same click that opened
    // chat closes it again, like every other launcher and its key. Only the
    // desktop copy is closed — a window the user placed into the world is
    // retracted rather than deleted, and a minimized one comes back up.
    toggle() {
        const existing = this._findWindow();
        if (!existing || existing.entityId || existing.minimized) return this.open();
        existing.close();
        this._syncToggle();
        return null;
    }

    openDM(publicKey, title = null) {
        return this.open({ type: 'dm', publicKey, title });
    }

    _widgetRects() {
        // Measured rather than read off the layout model: a widget that is
        // hidden, collapsed, or folded into a group measures zero here and so
        // blocks nothing, whatever its saved placement says.
        return (this.widgetManager?.list?.() || [])
            .map((widget) => widget.el?.getBoundingClientRect?.())
            .filter(Boolean);
    }

    _buildWindowOptions(params = {}, context = null) {
        const ownKey = this.users?.api?.getCurrentUser?.()?.publicKey || null;
        if (context?.adopting) {
            if (!ownKey || context.entity?.data?.owner !== ownKey) return null;
            const existing = this._findWindow();
            if (existing && existing.entityId !== context.entity?.id) return null;
        }
        if (params.owner && params.owner !== ownKey) return null;

        const root = this._buildContent();
        return {
            title: 'Chat',
            contentPadding: false,
            content: root,
            width: 560,
            height: 440,
            minWidth: 360,
            minHeight: 260,
            onPlacementChange: () => this._syncToggle(),
            // Minimizing is the other way the button's next click changes
            // meaning, and it is the only signal that reports it.
            onVisibilityChange: () => this._syncToggle(),
            onDispose: () => {
                this.views.delete(root);
                this._persistState();
                queueMicrotask(() => this._syncToggle());
            }
        };
    }

    _buildContent() {
        const root = document.createElement('div');
        root.className = 'chat-window-root';

        const top = document.createElement('div');
        top.className = 'chat-window-top';
        const status = document.createElement('span');
        status.className = 'chat-status-dot';
        status.title = 'Network status';
        const tabs = document.createElement('div');
        tabs.className = 'chat-tabs';
        tabs.setAttribute('role', 'tablist');
        tabs.setAttribute('aria-label', 'Chat tabs');
        enableTabStripWheelScroll(tabs);
        const add = document.createElement('button');
        add.type = 'button';
        add.className = 'chat-tab-add';
        setGridIcon(add, 'plus', { size: 16 });
        add.title = 'Open chat tab';
        add.setAttribute('aria-label', 'Open chat tab');
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'chat-clear';
        setGridIcon(clear, 'delete', { size: 16 });
        clear.title = 'Clear this local chat history';
        clear.setAttribute('aria-label', 'Clear this local chat history');
        top.append(status, tabs, add, clear);

        const picker = document.createElement('div');
        picker.className = 'chat-picker';
        picker.hidden = true;
        const messages = document.createElement('div');
        messages.className = 'chat-messages';
        messages.setAttribute('role', 'log');
        messages.setAttribute('aria-live', 'polite');
        const messageArea = document.createElement('div');
        messageArea.className = 'chat-message-area';
        const jumpToLatest = document.createElement('button');
        jumpToLatest.type = 'button';
        jumpToLatest.className = 'chat-jump-latest';
        jumpToLatest.textContent = '↓';
        jumpToLatest.title = 'Jump to latest message';
        jumpToLatest.setAttribute('aria-label', 'Jump to latest message');
        jumpToLatest.hidden = true;
        messageArea.append(messages, jumpToLatest);

        const footer = document.createElement('div');
        footer.className = 'chat-footer';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'chat-input';
        input.maxLength = 8000;
        input.autocomplete = 'off';
        input.placeholder = 'Message…';
        input.setAttribute('aria-label', 'Chat message');
        const send = document.createElement('button');
        send.type = 'button';
        send.className = 'chat-send';
        send.textContent = 'Send';
        const emotes = document.createElement('button'); emotes.type = 'button'; emotes.className = 'chat-send'; emotes.textContent = 'Emotes';
        emotes.setAttribute('aria-label', 'Open Avatar Emotes');
        emotes.addEventListener('click', () => this.ui?.api?.openAvatarEmotes?.());
        footer.append(input, emotes, send);
        root.append(top, picker, messageArea, footer);
        root._els = {
            status, tabs, add, clear, picker, messageArea, messages, jumpToLatest, input, send
        };

        add.addEventListener('click', () => {
            picker.hidden = !picker.hidden;
            if (!picker.hidden) this._renderPicker(root);
        });
        messages.addEventListener('scroll', () => {
            this._syncJumpToLatest(messages, jumpToLatest);
        });
        jumpToLatest.addEventListener('click', () => {
            this._scrollMessagesToBottom(messages, jumpToLatest);
        });
        clear.addEventListener('click', () => this._clearActive());
        send.addEventListener('click', () => void this._sendActive());
        input.addEventListener('input', () => {
            const tab = this._activeTab();
            if (!tab) return;
            this._retainTab(tab);
            tab.draft = input.value;
            this._persistState();
        });
        input.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' && !event.isComposing) {
                event.preventDefault();
                void this._sendActive();
            }
        });
        root.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && !picker.hidden) {
                event.preventDefault();
                picker.hidden = true;
            }
        });
        root.addEventListener('pointerdown', (event) => {
            this._retainTab(this._activeTab());
            if (!picker.hidden && !picker.contains(event.target) && event.target !== add) picker.hidden = true;
        });

        this.views.add(root);
        this._renderView(root, { scroll: true });
        return root;
    }

    _activeTab() {
        return this.tabs.find((tab) => tab.id === this.activeTabId) || this.tabs[0] || null;
    }

    _openTab(value, { activate = true } = {}) {
        let tab = normalizeChatTab(value);
        if (!tab && typeof value === 'string') {
            tab = normalizeChatTab({ type: 'dm', publicKey: value, title: this._userName(value) });
        }
        if (!tab) return null;
        const existing = this.tabs.find((candidate) => candidate.id === tab.id);
        if (existing) {
            if (tab.title) existing.title = tab.title;
            tab = existing;
        } else {
            if (!this._makeTabRoom()) {
                this.ui?.api?.showNotification?.(`Chat supports up to ${MAX_TABS} tabs`, 2500);
                return null;
            }
            this.tabs.push(tab);
        }
        if (tab.type === 'layer') this._joinedLayerRooms.add(tab.roomId);
        if (activate) {
            this._retainTab(tab);
            this.activeTabId = tab.id;
            this.unread.delete(tab.id);
        } else if (!this.tabs.some((candidate) => candidate.id === this.activeTabId)) {
            this.activeTabId = tab.id;
        }
        this._persistState();
        this._renderAll({ focus: activate, scroll: activate });
        return tab;
    }

    _closeTab(tabId) {
        const index = this.tabs.findIndex((tab) => tab.id === tabId);
        if (index < 0) return;
        this.tabs.splice(index, 1);
        this.unread.delete(tabId);
        if (this.activeTabId === tabId) {
            this.activeTabId = this.tabs[Math.min(index, this.tabs.length - 1)]?.id || null;
        }
        this._syncLayerTabs();
        this._ensureDefaultTab();
        this._persistState();
        this._renderAll({ focus: true, scroll: true });
    }

    _switchTab(tabId) {
        const next = this.tabs.find((tab) => tab.id === tabId);
        if (!next) return;
        this._retainTab(next);
        const active = this._activeTab();
        for (const root of this.views) {
            if (active && root._els?.input) active.draft = root._els.input.value;
        }
        this.activeTabId = tabId;
        this.unread.delete(tabId);
        this._persistState();
        this._renderAll({ focus: true, scroll: true });
    }

    _moveTabNextTo(tabId, targetId, after = false) {
        if (!tabId || !targetId || tabId === targetId) return false;
        if (!this.tabs.some((tab) => tab.id === tabId)
            || !this.tabs.some((tab) => tab.id === targetId)) {
            return false;
        }
        const moved = this.tabs.find((tab) => tab.id === tabId);
        this._retainTab(moved);
        const reordered = this.tabs.filter((tab) => tab.id !== tabId);
        const targetIndex = reordered.findIndex((tab) => tab.id === targetId);
        reordered.splice(targetIndex + (after ? 1 : 0), 0, moved);
        if (reordered.every((tab, index) => tab === this.tabs[index])) return false;
        this.tabs = reordered;
        this._persistState();
        this._renderAll();
        return true;
    }

    _clearTabDropIndicators(root = null, { dragging = false } = {}) {
        const scope = root?._els?.tabs || root || null;
        for (const tab of scope?.querySelectorAll?.('.chat-tab') || []) {
            tab.classList.remove('drop-before', 'drop-after');
            if (dragging) tab.classList.remove('dragging');
            delete tab.dataset.dropPosition;
        }
    }

    _ensureDefaultTab() {
        if (this.tabs.length) {
            if (!this.tabs.some((tab) => tab.id === this.activeTabId)) this.activeTabId = this.tabs[0].id;
            return;
        }
        const descriptor = this._currentLayerDescriptor();
        if (descriptor && !this._joinedLayerRooms.has(descriptor.roomId)) {
            const tab = this._openTab({ ...descriptor, autoJoined: true }, { activate: false });
            this.activeTabId = tab?.id || null;
        }
    }

    _currentLayerDescriptor() {
        const context = this.spaces?.api?.getContext?.();
        if (!context) return null;
        if (context.type === 'plaza') {
            return { type: 'layer', roomId: getLayerChatRoomId(null, -1), title: 'Plaza' };
        }
        const layerId = context.targetLayer ?? this.spaces?.api?.getActiveLayer?.() ?? 0;
        const owner = context.owner || this.users?.api?.getCurrentUser?.()?.publicKey;
        if (!owner) return null;
        const info = context.type === 'personal' ? this.spaces?.api?.getLayerInfo?.(layerId) : null;
        const ownerName = context.type === 'visiting' ? this._userName(owner) : null;
        return {
            type: 'layer',
            roomId: getLayerChatRoomId(owner, layerId),
            title: context.type === 'visiting'
                ? `${ownerName}'s Layer ${layerId}`
                : (info?.name || `Layer ${layerId}`)
        };
    }

    _availableChannels() {
        const channels = [{
            type: 'layer',
            roomId: getLayerChatRoomId(null, -1),
            title: 'Plaza'
        }];
        const ownKey = this.users?.api?.getCurrentUser?.()?.publicKey;
        for (const layer of this.spaces?.api?.listLayers?.() || []) {
            if (!ownKey || layer.loaded === false) continue;
            channels.push({
                type: 'layer',
                roomId: getLayerChatRoomId(ownKey, layer.id),
                title: layer.name || `Layer ${layer.id}`
            });
        }
        const current = this._currentLayerDescriptor();
        if (current && !channels.some((channel) => channel.roomId === current.roomId)) channels.push(current);

        const party = this.party?.getParty?.();
        if (party?.id) channels.push({ type: 'party', partyId: party.id, title: 'Party' });

        const dmKeys = new Set();
        for (const thread of this.directChat?.listThreads?.() || []) dmKeys.add(thread.publicKey);
        for (const friend of this.users?.api?.getFriends?.() || []) if (friend?.publicKey) dmKeys.add(friend.publicKey);
        for (const peer of this.network?.api?.getPeers?.() || []) if (peer?.publicKey) dmKeys.add(peer.publicKey);
        for (const publicKey of dmKeys) {
            channels.push({ type: 'dm', publicKey, title: this._userName(publicKey) });
        }
        return channels;
    }

    _retainTab(tab) {
        if (!tab?.autoJoined) return;
        delete tab.autoJoined;
        this._persistState();
    }

    _isUnusedAutoTab(tab) {
        return tab.autoJoined === true && !tab.draft && !this.unread.get(tab.id)
            && !this.roomChat?.getRoomState?.(tab.roomId)?.messages?.length;
    }

    _makeTabRoom() {
        if (this.tabs.length < MAX_TABS) return true;
        const activeId = this._activeTab()?.id;
        const unusedIndex = this.tabs.findIndex((tab) =>
            tab.id !== activeId && this._isUnusedAutoTab(tab));
        if (unusedIndex < 0) return false;
        // Manual opens, incoming conversations, and the newly joined current
        // layer take priority over untouched, unselected background tabs.
        this.tabs.splice(unusedIndex, 1);
        return true;
    }

    _syncLayerTabs() {
        // UI loads before spaces. A dependency being absent during boot/reload
        // is not evidence that the user has left their layers.
        if (!this.spaces?.api?.getContext?.()) return;
        const available = this._availableChannels().filter((channel) => channel.type === 'layer');
        const joined = new Set(available.map((channel) => channel.roomId));
        const handled = new Set([...this._joinedLayerRooms].filter((roomId) => joined.has(roomId)));
        this.tabs = this.tabs.filter((tab) => joined.has(tab.roomId) || !this._isUnusedAutoTab(tab));

        // Put the current layer first on a fresh profile, and never activate a
        // new tab over an existing conversation or open/focus the chat window.
        const current = this._currentLayerDescriptor();
        for (const channel of [current, ...available]) {
            if (!channel || handled.has(channel.roomId)) continue;
            if (!this.tabs.some((tab) => tab.roomId === channel.roomId)) {
                if (this.tabs.length >= MAX_TABS
                    && (channel.roomId !== current?.roomId || !this._makeTabRoom())) continue;
                this.tabs.push(normalizeChatTab({ ...channel, autoJoined: true }));
            }
            handled.add(channel.roomId);
        }
        // Capacity-skipped rooms remain eligible for a later refresh. Only
        // handled rooms suppress restoration of closed or evicted tabs.
        this._joinedLayerRooms = handled;
        for (const tab of this.tabs) {
            if (tab.type !== 'layer') continue;
            const match = available.find((channel) => channel.roomId === tab.roomId);
            if (match) tab.title = match.title;
        }
        if (!this.tabs.some((tab) => tab.id === this.activeTabId)) {
            this.activeTabId = this.tabs[0]?.id || null;
        }
        this._persistState();
    }

    _refreshPartyTabTitle() {
        const activeParty = this.party?.getParty?.();
        for (const tab of this.tabs) {
            if (tab.type === 'party' && tab.partyId === activeParty?.id) tab.title = 'Party';
        }
    }

    _userName(publicKey) {
        const presence = this.presence?.api?.getPresence?.(publicKey);
        if (presence?.name) return presence.name;
        const friend = (this.users?.api?.getFriends?.() || [])
            .find((candidate) => candidate.publicKey === publicKey);
        const peer = this.network?.api?.getPeerByPublicKey?.(publicKey);
        const known = this.users?.api?.getKnownPeer?.(publicKey);
        return friend?.alias || peer?.name || known?.name
            || `${String(publicKey || '').slice(0, 8)}…`;
    }

    _handleRoomUpdate({ roomId, remote = false } = {}) {
        let tab = this.tabs.find((candidate) => candidate.type === 'layer' && candidate.roomId === roomId);
        if (!tab && remote) {
            const channel = this._availableChannels().find((candidate) =>
                candidate.type === 'layer' && candidate.roomId === roomId);
            if (channel) tab = this._openTab({ ...channel, autoJoined: true }, { activate: false });
        }
        if (tab && remote) this._markUnread(tab.id);
        this._renderAll({ follow: true });
    }

    _handleDirectMessage({ publicKey, message, cleared = false } = {}) {
        if (!publicKey) return;
        let tab = this.tabs.find((candidate) => candidate.type === 'dm' && candidate.publicKey === publicKey);
        if (!tab && message?.direction === 'in') {
            tab = this._openTab({ type: 'dm', publicKey, title: this._userName(publicKey) }, { activate: false });
        }
        if (tab && message?.direction === 'in') this._markUnread(tab.id);
        if (tab || cleared) this._renderAll({ follow: true });
    }

    _handlePartyMessage({ partyId, message } = {}) {
        if (!partyId) return;
        let tab = this.tabs.find((candidate) => candidate.type === 'party' && candidate.partyId === partyId);
        if (!tab && message?.direction === 'in') {
            tab = this._openTab({ type: 'party', partyId, title: 'Party' }, { activate: false });
        }
        if (tab && message?.direction === 'in') this._markUnread(tab.id);
        this._renderAll({ follow: true });
    }

    _markUnread(tabId) {
        const win = this._findWindow();
        if (tabId === this.activeTabId && win && !win.minimized) return;
        this.unread.set(tabId, (this.unread.get(tabId) || 0) + 1);
        this._syncToggle();
    }

    _messagesFor(tab) {
        if (!tab) return [];
        if (tab.type === 'layer') {
            return (this.roomChat?.getRoomState?.(tab.roomId)?.messages || []).map((message) => {
                const meta = this.roomChat?.getMessageMeta?.(message) || {};
                return {
                    id: message.id,
                    text: message.text,
                    timestamp: message.createdAt,
                    name: meta.name || 'Unknown',
                    publicKey: meta.publicKey || message.author?.publicKey || null,
                    color: meta.color,
                    verified: message.authentication?.verified === true,
                    status: message.status
                };
            });
        }
        if (tab.type === 'party') {
            return (this.party?.getPartyMessages?.(tab.partyId) || []).map((message) => ({
                id: message.id,
                text: message.text,
                timestamp: message.timestamp,
                name: message.direction === 'out' ? 'You' : this._userName(message.from),
                publicKey: message.direction === 'out'
                    ? this.users?.api?.getCurrentUser?.()?.publicKey || null
                    : message.from || null,
                verified: message.verified === true
            }));
        }
        return (this.directChat?.getThread?.(tab.publicKey) || []).map((message) => ({
            id: message.id,
            text: message.text,
            timestamp: message.timestamp,
            name: message.direction === 'out' ? 'You' : this._userName(tab.publicKey),
            publicKey: message.direction === 'out'
                ? this.users?.api?.getCurrentUser?.()?.publicKey || null
                : tab.publicKey,
            verified: message.verified === true
        }));
    }

    _renderAll(options = {}) {
        for (const root of [...this.views]) {
            if (!root.isConnected) {
                this.views.delete(root);
                continue;
            }
            this._renderView(root, options);
        }
        this._syncToggle();
    }

    _renderView(root, { focus = false, scroll = false, follow = false } = {}) {
        if (!root?._els) return;
        const { status, tabs, messages, jumpToLatest, input, send, clear } = root._els;
        const previousScrollTop = Number(messages.scrollTop) || 0;
        const wasNearBottom = this._isNearBottom(messages);
        const connected = this.network?.api?.getConnectionStatus?.() === 'connected';
        status.classList.toggle('connected', connected);

        tabs.innerHTML = '';
        this.tabs.forEach((tab, index) => {
            const wrap = document.createElement('div');
            wrap.className = `chat-tab${tab.id === this.activeTabId ? ' active' : ''}`;
            wrap.draggable = true;
            wrap.dataset.tabId = tab.id;
            wrap.addEventListener('dragstart', (event) => {
                if (event.target?.closest?.('.chat-tab-close')) {
                    event.preventDefault();
                    return;
                }
                if (!event.dataTransfer) return;
                this._clearTabDropIndicators(root, { dragging: true });
                this._draggedTabId = tab.id;
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData(CHAT_TAB_DRAG_MIME, tab.id);
                wrap.classList.add('dragging');
            });
            wrap.addEventListener('dragover', (event) => {
                if (!this._draggedTabId || this._draggedTabId === tab.id) return;
                event.preventDefault();
                event.stopPropagation();
                if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
                const rect = wrap.getBoundingClientRect();
                const after = event.clientX >= rect.left + rect.width / 2;
                this._clearTabDropIndicators(root);
                wrap.classList.add(after ? 'drop-after' : 'drop-before');
                wrap.dataset.dropPosition = after ? 'after' : 'before';
            });
            wrap.addEventListener('dragleave', (event) => {
                if (event.relatedTarget && wrap.contains(event.relatedTarget)) return;
                wrap.classList.remove('drop-before', 'drop-after');
                delete wrap.dataset.dropPosition;
            });
            wrap.addEventListener('drop', (event) => {
                if (!this._draggedTabId || this._draggedTabId === tab.id) return;
                event.preventDefault();
                event.stopPropagation();
                const draggedTabId = this._draggedTabId;
                const after = wrap.dataset.dropPosition === 'after';
                this._draggedTabId = null;
                this._clearTabDropIndicators(root, { dragging: true });
                this._moveTabNextTo(draggedTabId, tab.id, after);
            });
            wrap.addEventListener('dragend', () => {
                this._draggedTabId = null;
                this._clearTabDropIndicators(root, { dragging: true });
            });
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'chat-tab-button';
            button.setAttribute('role', 'tab');
            button.setAttribute('aria-selected', String(tab.id === this.activeTabId));
            button.tabIndex = tab.id === this.activeTabId ? 0 : -1;
            button.textContent = tab.title;
            const unread = this.unread.get(tab.id) || 0;
            if (unread) {
                const badge = document.createElement('span');
                badge.className = 'chat-tab-unread';
                badge.textContent = unread > 99 ? '99+' : String(unread);
                button.appendChild(badge);
            }
            button.addEventListener('click', () => this._switchTab(tab.id));
            button.addEventListener('keydown', (event) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                let target = index;
                if (event.key === 'ArrowLeft') target = (index - 1 + this.tabs.length) % this.tabs.length;
                if (event.key === 'ArrowRight') target = (index + 1) % this.tabs.length;
                if (event.key === 'Home') target = 0;
                if (event.key === 'End') target = this.tabs.length - 1;
                this._switchTab(this.tabs[target].id);
                root._els.tabs.querySelectorAll('[role="tab"]')[target]?.focus();
            });
            const close = document.createElement('button');
            close.type = 'button';
            close.className = 'chat-tab-close';
            close.textContent = '×';
            close.title = `Close ${tab.title}`;
            close.setAttribute('aria-label', close.title);
            close.addEventListener('click', (event) => {
                event.stopPropagation();
                this._closeTab(tab.id);
            });
            wrap.append(button, close);
            tabs.appendChild(wrap);
        });

        const active = this._activeTab();
        input.value = active?.draft || '';
        const unavailable = active?.type === 'party' && this.party?.getParty?.()?.id !== active.partyId;
        input.disabled = !active || unavailable;
        send.disabled = !active || unavailable;
        clear.disabled = !active;
        input.placeholder = unavailable ? 'This party is no longer active' : 'Message…';

        const visible = this._messagesFor(active)
            .filter((message) => message.status !== 'deleted')
            .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
            .slice(-200);
        const viewportAnchor = scroll || (follow && wasNearBottom)
            ? null
            : this._captureMessageViewportAnchor(messages, visible);
        messages.innerHTML = '';
        if (!visible.length) {
            const empty = document.createElement('div');
            empty.className = 'chat-empty';
            empty.textContent = unavailable ? 'This party chat is read-only.' : 'No messages yet.';
            messages.appendChild(empty);
        } else {
            for (const message of visible) messages.appendChild(this._renderMessage(message));
        }
        if (scroll || (follow && wasNearBottom)) {
            this._scrollMessagesToBottom(messages, jumpToLatest, { defer: true });
        } else {
            if (!this._restoreMessageViewportAnchor(messages, viewportAnchor)) {
                const maxScrollTop = Math.max(0,
                    (Number(messages.scrollHeight) || 0) - (Number(messages.clientHeight) || 0));
                messages.scrollTop = Math.min(previousScrollTop, maxScrollTop);
            }
            this._syncJumpToLatest(messages, jumpToLatest);
        }
        if (focus && !input.disabled) queueMicrotask(() => input.focus());
    }

    _captureMessageViewportAnchor(messages, nextMessages = []) {
        if (!messages || typeof messages.getBoundingClientRect !== 'function') return null;
        const retainedIds = new Set(nextMessages
            .map((message) => message?.id)
            .filter((id) => id !== null && id !== undefined)
            .map(String));
        if (!retainedIds.size) return null;

        const viewport = messages.getBoundingClientRect();
        for (const child of Array.from(messages.children || [])) {
            const messageId = child.dataset?.messageId;
            if (!messageId || !retainedIds.has(messageId)
                || typeof child.getBoundingClientRect !== 'function') {
                continue;
            }
            const rect = child.getBoundingClientRect();
            if (rect.bottom <= viewport.top) continue;
            if (rect.top >= viewport.bottom) break;
            return {
                messageId,
                offset: rect.top - viewport.top
            };
        }
        return null;
    }

    _restoreMessageViewportAnchor(messages, anchor) {
        if (!messages || !anchor || typeof messages.getBoundingClientRect !== 'function') {
            return false;
        }
        const child = Array.from(messages.children || [])
            .find((candidate) => candidate.dataset?.messageId === anchor.messageId);
        if (!child || typeof child.getBoundingClientRect !== 'function') return false;

        const viewport = messages.getBoundingClientRect();
        const rect = child.getBoundingClientRect();
        const maxScrollTop = Math.max(0,
            (Number(messages.scrollHeight) || 0) - (Number(messages.clientHeight) || 0));
        const target = (Number(messages.scrollTop) || 0)
            + (rect.top - viewport.top)
            - anchor.offset;
        messages.scrollTop = Math.max(0, Math.min(target, maxScrollTop));
        return true;
    }

    _isNearBottom(messages) {
        if (!messages) return true;
        const scrollHeight = Number(messages.scrollHeight) || 0;
        const clientHeight = Number(messages.clientHeight) || 0;
        const scrollTop = Number(messages.scrollTop) || 0;
        return scrollHeight - clientHeight - scrollTop <= CHAT_BOTTOM_THRESHOLD;
    }

    _syncJumpToLatest(messages, jumpToLatest) {
        if (!jumpToLatest) return;
        jumpToLatest.hidden = this._isNearBottom(messages);
    }

    _scrollMessagesToBottom(messages, jumpToLatest, { defer = false } = {}) {
        if (!messages) return;
        const apply = () => {
            messages.scrollTop = Number(messages.scrollHeight) || 0;
            this._syncJumpToLatest(messages, jumpToLatest);
        };
        apply();
        // A freshly built managed window is still detached during its first
        // render, so scrollHeight may be zero until the builder returns.
        if (defer) queueMicrotask(apply);
    }

    _renderMessage(message) {
        const item = document.createElement('div');
        item.className = 'chat-message';
        if (message.id !== null && message.id !== undefined) {
            item.dataset.messageId = String(message.id);
        }
        const meta = document.createElement('div');
        meta.className = 'chat-meta';
        const name = document.createElement('span');
        name.className = 'chat-name';
        name.textContent = message.name || 'Unknown';
        if (message.color) name.style.color = message.color;
        if (message.publicKey) {
            name.classList.add('chat-user');
            name.tabIndex = 0;
            name.setAttribute('role', 'button');
            name.setAttribute('aria-label', `User actions for ${name.textContent}`);
            name.title = 'Right-click for user actions';
            const openUserMenu = (event) => {
                event.preventDefault();
                event.stopPropagation();
                const rect = name.getBoundingClientRect();
                this._showUserContextMenu(
                    Number.isFinite(event.clientX) && event.clientX > 0 ? event.clientX : rect.left,
                    Number.isFinite(event.clientY) && event.clientY > 0 ? event.clientY : rect.bottom,
                    { publicKey: message.publicKey, name: message.name }
                );
            };
            name.addEventListener('contextmenu', openUserMenu);
            name.addEventListener('keydown', (event) => {
                if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')
                    && event.key !== 'Enter' && event.key !== ' ') return;
                openUserMenu(event);
            });
        }
        const time = document.createElement('span');
        time.className = 'chat-time';
        time.textContent = new Date(message.timestamp || Date.now())
            .toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        meta.append(name, time);
        if (message.verified) {
            const signed = document.createElement('span');
            signed.className = 'chat-authenticated';
            signed.textContent = 'SIGNED';
            meta.appendChild(signed);
        }
        const text = document.createElement('div');
        text.className = 'chat-text';
        text.textContent = message.text || '';
        if (/^\/me\s+/.test(message.text || '')) {
            text.textContent = `* ${message.name || 'Unknown'} ${message.text.replace(/^\/me\s+/, '')}`;
            text.style.fontStyle = 'italic';
        }
        item.append(meta, text);
        return item;
    }

    _buildUserContextMenu(publicKey, name = null) {
        if (!publicKey) return [];
        const label = cleanLabel(name || this._userName(publicKey), 'User');
        const ownKey = this.users?.api?.getCurrentUser?.()?.publicKey
            || this.users?.api?.getPublicKey?.()
            || null;
        if (publicKey === ownKey) {
            const openProfile = (tab = null) => {
                this.grid.modules.get('core.ui')?.api?.showUserProfile?.(publicKey, tab);
            };
            return [
                { header: `${label} (you)` },
                { separator: true },
                { label: 'View Profile', icon: 'grid:profile', action: () => openProfile() },
                { label: 'Customize Avatar', icon: 'grid:palette', action: () => openProfile('avatar') }
            ];
        }

        const networkApi = this.network?.api;
        const peer = networkApi?.getPeerByPublicKey?.(publicKey)
            || (networkApi?.getPeers?.() || []).find((candidate) => candidate?.publicKey === publicKey)
            || { publicKey, name: label };
        const built = networkApi?.buildPeerContextMenu?.(peer);
        if (Array.isArray(built?.menuItems) && built.menuItems.length) return built.menuItems;

        return [
            { header: label },
            { separator: true },
            {
                label: 'View Profile',
                icon: 'grid:profile',
                action: () => this.grid.modules.get('core.ui')?.api?.showUserProfile?.(publicKey)
            },
            {
                label: 'Send Message',
                icon: 'grid:messages',
                action: () => this.grid.modules.get('core.ui')?.api?.openChat?.({
                    type: 'dm', publicKey, title: label
                })
            },
            {
                label: 'Block User',
                icon: 'grid:ban',
                action: () => this.grid.modules.get('core.users')?.api?.blockUser?.(publicKey)
            }
        ];
    }

    _showUserContextMenu(x, y, user) {
        if (!user?.publicKey || !this.ui?.api?.showContextMenu) return;
        const items = this._buildUserContextMenu(user.publicKey, user.name);
        if (!items.length) return;
        this.ui.api.showContextMenu(x, y, items, {
            publicKey: user.publicKey,
            source: 'chat'
        });
    }

    _renderPicker(root) {
        const picker = root?._els?.picker;
        if (!picker) return;
        picker.innerHTML = '';
        const channels = this._availableChannels();
        for (const type of ['layer', 'party', 'dm']) {
            const matching = channels.filter((channel) => channel.type === type);
            if (!matching.length) continue;
            const heading = document.createElement('div');
            heading.className = 'chat-picker-heading';
            heading.textContent = type === 'layer' ? 'Layers' : type === 'party' ? 'Party' : 'Direct messages / whispers';
            picker.appendChild(heading);
            for (const channel of matching) {
                const normalized = normalizeChatTab(channel);
                if (!normalized || this.tabs.some((tab) => tab.id === normalized.id)) continue;
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'chat-picker-item';
                button.textContent = channel.title;
                button.addEventListener('click', () => {
                    this._openTab(channel, { activate: true });
                    picker.hidden = true;
                });
                picker.appendChild(button);
            }
        }
        if (!picker.querySelector('.chat-picker-item')) {
            const empty = document.createElement('div');
            empty.className = 'chat-picker-empty';
            empty.textContent = 'All available conversations are already open.';
            picker.appendChild(empty);
        }
    }

    async _sendActive() {
        const active = this._activeTab();
        const root = [...this.views].find((view) => view.isConnected);
        const input = root?._els?.input;
        let text = String(input?.value || active?.draft || '').trim();
        const submittedText = text;
        if (!active || !text) return;
        this._retainTab(active);

        const api = this.presence?.api;
        const command = typeof api?.resolveEmoteCommand === 'function' ? api.resolveEmoteCommand(text) : parseEmoteCommand(text);
        try {
            if (command?.type === 'open') this.ui?.api?.openAvatarEmotes?.();
            if (command?.type === 'stop') this.presence?.api?.stopEmote?.();
            if (command?.type === 'action') {
                if (!command.text) throw new Error('Use /me followed by an action.');
                text = `/me ${command.text}`;
            }
            if (command?.type === 'play') {
                if (active.type !== 'layer' || active.roomId !== this.roomChat?.getActiveRoomId?.()) throw new Error('Use animated emotes in the current space chat. /me works in any conversation.');
                const entry = await this.presence?.api?.playEmote?.(command.id, { loop: false, preview: false });
                if (!entry) return;
                text = `/me ${entry.action || `performs ${entry.label}`}`;
            }
        } catch (error) { this.ui?.api?.showNotification?.(error.message); return; }

        let sent = ['open', 'stop'].includes(command?.type) ? true : null;
        if (sent) { /* Local commands do not create chat messages. */ }
        else if (active.type === 'layer') {
            sent = this.roomChat?.sendMessage?.(text, { roomId: active.roomId }) || null;
        } else if (active.type === 'party') {
            sent = await this.party?.sendPartyMessage?.(text);
        } else if (active.type === 'dm') {
            sent = await this.directChat?.sendDirectMessage?.(active.publicKey, text);
        }
        if (!sent) return;
        if (String(active.draft || '').trim() === submittedText) active.draft = '';
        if (active.id === this.activeTabId && !active.draft) {
            for (const view of this.views) if (view._els?.input) view._els.input.value = '';
        }
        this._persistState();
        this._renderAll({ focus: active.id === this.activeTabId, scroll: active.id === this.activeTabId });
    }

    _clearActive() {
        const active = this._activeTab();
        if (!active) return;
        this._retainTab(active);
        if (active.type === 'layer') this.roomChat?.clearRoom?.(active.roomId);
        if (active.type === 'party') this.party?.clearPartyMessages?.(active.partyId);
        if (active.type === 'dm') this.directChat?.clearThread?.(active.publicKey);
        this._renderAll();
    }

    _focusComposer() {
        setTimeout(() => {
            const root = [...this.views].find((view) => view.isConnected);
            root?._els?.input?.focus?.();
        }, 10);
    }

    _syncToggle() {
        if (!this.toggleButton) return;
        // The launcher stays put whatever chat is doing. A widget the user
        // turned on is theirs to place, and one that disappears the moment it
        // works leaves a hole in its corner row and drops any group it leads.
        const chatWindow = this._findWindow();
        const label = !chatWindow
            ? 'Open chat'
            : chatWindow.entityId
                ? 'Bring chat back to the desktop'
                : chatWindow.minimized
                    ? 'Show chat'
                    : 'Close chat';
        this.toggleButton.title = label;
        this.toggleButton.setAttribute?.('aria-label', label);
        const count = [...this.unread.values()].reduce((sum, value) => sum + value, 0);
        const badge = this.toggleButton.querySelector('.chat-unread');
        if (!badge) return;
        badge.hidden = count === 0;
        badge.textContent = count > 99 ? '99+' : String(count);
    }

    _injectStyles() {
        if (document.getElementById('chat-panel-styles')) return;
        const style = document.createElement('style');
        style.id = 'chat-panel-styles';
        style.textContent = `
            .chat-toggle-widget{width:48px}
            .chat-toggle{position:relative;width:48px;height:48px;display:grid;place-items:center;padding:0;font-size:20px;background:rgba(19,22,30,.92);border:1px solid rgba(255,255,255,.14);border-radius:50%;cursor:pointer;color:#fff;box-shadow:0 6px 24px rgba(0,0,0,.35)}
            .chat-toggle[hidden]{display:none}
            .chat-toggle:hover{border-color:rgba(255,255,255,.34);transform:translateY(-1px)}
            .chat-unread,.chat-tab-unread{display:inline-grid;place-items:center;min-width:18px;height:18px;padding:0 4px;background:#ef4444;color:#fff;border-radius:999px;font-size:10px;font-weight:700;box-sizing:border-box}
            .chat-unread{position:absolute;top:-4px;right:-4px}.chat-unread[hidden]{display:none}
            .chat-window-root{display:flex;flex-direction:column;position:relative;height:100%;min-height:0;margin:0;background:rgba(11,14,21,.92);overflow:hidden}
            .chat-window-top{display:flex;align-items:center;gap:7px;flex:0 0 auto;min-height:39px;padding:0 8px;border-bottom:1px solid rgba(255,255,255,.1)}
            .chat-status-dot{width:8px;height:8px;flex:0 0 auto;border-radius:50%;background:#64748b}.chat-status-dot.connected{background:#4ade80;box-shadow:0 0 7px rgba(74,222,128,.5)}
            .chat-tabs{display:flex;align-items:stretch;gap:3px;min-width:0;flex:1;overflow-x:auto;scrollbar-width:thin}.chat-tab{display:flex;align-items:center;flex:0 0 auto;border-radius:6px 6px 0 0;background:rgba(255,255,255,.035);cursor:grab}.chat-tab:active{cursor:grabbing}.chat-tab.active{background:rgba(99,102,241,.2)}.chat-tab.dragging{opacity:.45}.chat-tab.drop-before{box-shadow:inset 3px 0 0 #818cf8}.chat-tab.drop-after{box-shadow:inset -3px 0 0 #818cf8}
            .chat-tab-button,.chat-tab-close,.chat-tab-add,.chat-clear{border:0;background:transparent;color:#aab2c1;cursor:pointer}.chat-tab-button{display:flex;align-items:center;gap:6px;max-width:190px;padding:8px 7px 7px 10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.chat-tab.active .chat-tab-button{color:#fff}.chat-tab-close{padding:7px 7px 7px 2px}.chat-tab-add,.chat-clear{font-size:17px;padding:5px 7px}.chat-clear{font-size:12px}.chat-tab-button:hover,.chat-tab-close:hover,.chat-tab-add:hover,.chat-clear:hover{color:#fff;background:rgba(255,255,255,.07)}
            .chat-picker{position:absolute;z-index:4;top:40px;right:8px;width:min(310px,calc(100% - 16px));max-height:300px;overflow:auto;padding:8px;background:#151927;border:1px solid rgba(255,255,255,.14);border-radius:9px;box-shadow:0 12px 32px rgba(0,0,0,.45)}.chat-picker[hidden]{display:none}.chat-picker-heading{padding:7px 8px 4px;color:#78849a;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.08em}.chat-picker-item{display:block;width:100%;padding:8px;border:0;border-radius:6px;background:transparent;color:#e5e7eb;text-align:left;cursor:pointer}.chat-picker-item:hover{background:rgba(99,102,241,.2)}.chat-picker-empty{padding:14px;color:#778196;text-align:center}
            .chat-message-area{position:relative;display:flex;flex:1 1 auto;min-height:0}.chat-messages{display:flex;flex:1 1 auto;min-width:0;min-height:0;overflow:auto;flex-direction:column;gap:9px;padding:12px 14px}.chat-jump-latest{position:absolute;z-index:2;left:50%;bottom:10px;display:grid;place-items:center;width:34px;height:34px;padding:0;transform:translateX(-50%);border:1px solid rgba(255,255,255,.18);border-radius:50%;background:rgba(28,33,46,.96);box-shadow:0 5px 18px rgba(0,0,0,.4);color:#eef2ff;font-size:19px;line-height:1;cursor:pointer}.chat-jump-latest:hover{border-color:rgba(129,140,248,.75);background:rgba(49,46,129,.96)}.chat-jump-latest:focus-visible{outline:2px solid #a5b4fc;outline-offset:2px}.chat-jump-latest[hidden]{display:none}.chat-empty{margin:auto;color:#667085;font-style:italic}.chat-message{font-size:13px}.chat-meta{display:flex;align-items:center;gap:7px}.chat-name{font-size:12px;font-weight:650;color:#a5b4fc}.chat-user{cursor:context-menu;border-radius:3px}.chat-user:hover{filter:brightness(1.25);text-decoration:underline}.chat-user:focus-visible{outline:2px solid rgba(129,140,248,.75);outline-offset:2px}.chat-time{color:#5c6575;font-size:10px}.chat-authenticated{padding:1px 4px;border:1px solid rgba(74,222,128,.28);border-radius:4px;color:rgba(134,239,172,.72);font-size:8px;font-weight:700;letter-spacing:.08em}.chat-text{margin-top:2px;color:rgba(255,255,255,.9);line-height:1.4;word-break:break-word}
            .chat-footer{display:flex;gap:7px;flex:0 0 auto;padding:10px 12px;border-top:1px solid rgba(255,255,255,.1);background:rgba(13,16,23,.96)}.chat-input{flex:1;min-width:0;border:1px solid rgba(255,255,255,.13);border-radius:8px;background:rgba(255,255,255,.045);color:#fff;padding:8px 10px}.chat-input:focus{outline:none;border-color:rgba(99,102,241,.7)}.chat-send{border:0;border-radius:8px;padding:8px 13px;background:linear-gradient(90deg,#6366f1,#8b5cf6);color:#fff;cursor:pointer}.chat-send:disabled,.chat-input:disabled{opacity:.5;cursor:not-allowed}
        `;
        document.head.appendChild(style);
    }
}
