// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    PUSH_TO_TALK_ACTION,
    PUSH_TO_TALK_MODE,
    VOICE_ACTIVITY_MODE,
    VOICE_TRANSMIT_MODE_SETTING,
    normalizeTransmitMode,
    readSoundPreferences
} from '../../../core/soundPreferences.js';
import { setGridIcon } from './icons/GridIcon.js';

export const PTT_WIDGET_KIND = 'core.ui:push-to-talk';
export const PTT_WIDGET_ID = 'core.ui:push-to-talk';

// Circular launchers share the same corner-slot geometry. Chat starts in the
// corner and this widget starts one slot above it.
const BUTTON_SIZE = 48;
const SCREEN_EDGE = 20;
const STACK_GAP = 10;
const CORNER_SNAP_DISTANCE = 80;

// How far the pointer has to travel before a press is read as a drag instead
// of as talking. Below this, small hand movement during a held press would
// walk the button across the screen.
const DRAG_THRESHOLD = 5;

/**
 * PushToTalkWidget - a round microphone button, and nothing else.
 *
 * It is the same transmission state the push-to-talk keybind and Settings →
 * Sound drive, shown and driven from one place:
 *
 *   push to talk   — press and hold the circle (or the key) to be heard
 *   voice activity — click to mute or unmute; it lights up when you speak
 *
 * It has no title bar, so hiding it is a right-click away, or the Widgets
 * sub-tab of Settings like every other widget. The same menu switches
 * transmission mode, which writes the stored preference — the Hardware Sound section and
 * core.voice both follow from there rather than from here.
 */
export class PushToTalkWidget {
    constructor(grid, widgetManager, ctx) {
        this.grid = grid;
        this.widgetManager = widgetManager;
        this.ctx = ctx;
        this.button = null;
        this.mode = VOICE_ACTIVITY_MODE;
        this._unregisterKind = null;
        this._voiceHandlers = null;
        this._pressListeners = null;
        this._drag = null;
        this._pressing = false;
        this._pressSequence = 0;
        this._pressPointerId = null;
        this._capturedPointer = null;
        this._ignoreMouseUntil = 0;
        this._rafId = null;
        this._destroyed = false;
    }

    init() {
        this._destroyed = false;
        this._injectStyles();

        this._unregisterKind = this.widgetManager.registerKind(
            PTT_WIDGET_KIND,
            () => this._buildWidget(),
            {
                owner: this.grid.moduleId || 'core.ui',
                label: 'Push-to-talk button',
                description:
                    'Movable round microphone button. Hold it to talk in '
                    + 'push-to-talk, or click it to mute in voice activation.',
                defaultPlacement: 'bottom-right',
                defaultVisible: true,
                configurable: true
            }
        );

        // A reload may have restored the stable instance against the previous
        // core.ui's builder; rebuild it from this one. The saved layout is
        // manager-owned and survives the removal, and preserveGroups keeps a
        // rebuild of a group's lead from ungrouping the members it leads.
        this.widgetManager.remove?.(PTT_WIDGET_ID, { preserveGroups: true });
        this.widgetManager.create({
            id: PTT_WIDGET_ID,
            kind: PTT_WIDGET_KIND,
            params: {}
        });

        this._bindVoice();
        // core.voice loads after core.ui on boot, and can reload on its own
        // afterwards, so the first bind usually finds nothing. Without this the
        // button would sit there reporting voice chat as unavailable forever.
        this._onModuleChanged = ({ id }) => {
            if (id !== 'core.voice') return;
            this._bindVoice();
            this._render();
        };
        this.grid.modules.on('module:loaded', this._onModuleChanged);
        this.grid.modules.on('module:unloaded', this._onModuleChanged);

        this._onSettingChanged = ({ key, value } = {}) => {
            if (key !== VOICE_TRANSMIT_MODE_SETTING) return;
            this.mode = normalizeTransmitMode(value);
            this._render();
        };
        this.grid.modules.on('settings:changed', this._onSettingChanged);
        this.grid.modules.on('widget:visibility-changed', this._onVisibilityChanged = ({ id }) => {
            if (id === PTT_WIDGET_ID) this._ensureMeterLoop();
        });
        void this._loadMode();
    }

    destroy() {
        this._destroyed = true;
        this._endPress({ persist: false });
        this._unbindVoice();
        this.grid.modules.off?.('settings:changed', this._onSettingChanged);
        this.grid.modules.off?.('widget:visibility-changed', this._onVisibilityChanged);
        this.grid.modules.off?.('module:loaded', this._onModuleChanged);
        this.grid.modules.off?.('module:unloaded', this._onModuleChanged);
        this._onSettingChanged = null;
        this._onVisibilityChanged = null;
        this._onModuleChanged = null;
        this._rafId = null;
        this._unregisterKind?.();
        this._unregisterKind = null;
        this.button = null;
        document.getElementById('grid-ptt-widget-styles')?.remove();
    }

    // --- state ---

    async _loadMode() {
        const settings = await this.grid.modules.get('core.storage')?.api?.getUserSettings?.();
        if (this._destroyed) return;
        this.mode = readSoundPreferences(settings || {})[VOICE_TRANSMIT_MODE_SETTING];
        this._render();
    }

    get _voice() {
        return this.grid.modules.get('core.voice')?.api || null;
    }

    _bindVoice() {
        const voice = this._voice;
        // Re-binding after a core.voice reload must not leave handlers on the
        // old api object, and must not double up on the new one.
        if (this._voiceHandlers) this._unbindVoice();
        if (!voice?.on) return;
        const refresh = () => this._render();
        this._voiceHandlers = {
            'microphone-enabled': refresh,
            'microphone-disabled': refresh,
            'muted': refresh,
            'unmuted': refresh,
            'speaking-start': refresh,
            'speaking-stop': refresh,
            'push-to-talk-start': refresh,
            'push-to-talk-stop': refresh,
            'transmit-mode-changed': ({ mode }) => {
                this.mode = normalizeTransmitMode(mode);
                this._render();
            }
        };
        for (const [event, handler] of Object.entries(this._voiceHandlers)) {
            voice.on(event, handler);
        }
    }

    _unbindVoice() {
        const voice = this._voice;
        if (voice?.off && this._voiceHandlers) {
            for (const [event, handler] of Object.entries(this._voiceHandlers)) {
                voice.off(event, handler);
            }
        }
        this._voiceHandlers = null;
    }

    /** What the circle should look like right now. */
    state() {
        const voice = this._voice;
        const enabled = voice?.isEnabled?.() === true;
        const muted = voice?.isMuted?.() === true;
        const transmitting = voice?.isTransmitting?.() === true;
        const speaking = voice?.isSpeaking?.() === true;
        const pushToTalk = this.mode === PUSH_TO_TALK_MODE;
        return {
            available: !!voice,
            enabled,
            muted,
            transmitting,
            speaking,
            pushToTalk,
            // "Live" is the ring lighting up: the microphone is actually open.
            // In push to talk that means held; in voice activation it means
            // the gate is open and something is being heard.
            live: transmitting && (pushToTalk || speaking)
        };
    }

    _render() {
        if (!this.button) return;
        const state = this.state();
        const button = this.button;

        button.classList.toggle('grid-ptt--live', state.live);
        button.classList.toggle('grid-ptt--open', state.transmitting && !state.live);
        button.classList.toggle('grid-ptt--muted', state.enabled && state.muted);
        button.classList.toggle('grid-ptt--off', !state.enabled);
        button.dataset.mode = state.pushToTalk ? 'push-to-talk' : 'voice-activity';
        button.setAttribute('aria-pressed', String(state.transmitting));
        if (!state.live) button.style.setProperty('--ptt-level', '0');

        const label = !state.available ? 'Voice chat is unavailable'
            : !state.enabled ? 'Microphone off — click to turn it on'
                : state.pushToTalk
                    ? (state.transmitting ? 'Talking — release to stop' : 'Hold to talk')
                    : (state.muted ? 'Muted — click to unmute' : 'Click to mute');
        button.title = `${label}\nRight-click for options`;
        button.setAttribute('aria-label', label);
        // Keep the native button enabled so an unavailable launcher still
        // emits mousedown and can be moved (including when it is promoted to
        // the face of a temporarily hidden widget group). aria-disabled
        // exposes the inactive action without disabling the drag surface.
        button.disabled = false;
        button.setAttribute('aria-disabled', String(!state.available));

        this._ensureMeterLoop();
    }

    // The ring's brightness follows the live microphone level. It only runs
    // while the widget is visible and something is actually being transmitted,
    // so a hidden or idle button costs nothing.
    _ensureMeterLoop() {
        if (this._destroyed || this._rafId !== null) return;
        if (!this.widgetManager?.get?.(PTT_WIDGET_ID)?.visible) return;
        if (!this.state().live || !this.ctx?.requestAnimationFrame) return;

        this._rafId = this.ctx.requestAnimationFrame(() => {
            this._rafId = null;
            if (this._destroyed || !this.button) return;
            const state = this.state();
            if (!state.live) {
                this.button.style.setProperty('--ptt-level', '0');
                return;
            }
            // The VAD level is a smoothed RMS and rarely passes ~0.3, so it is
            // stretched to fill the ring rather than shown raw.
            const level = Math.min(1, (this._voice?.getAudioLevel?.() || 0) * 3.5);
            this.button.style.setProperty('--ptt-level', level.toFixed(3));
            this._ensureMeterLoop();
        });
    }

    // --- interaction ---

    /** Press: hold to talk, or toggle mute when voice-activated. */
    async _beginPress(event) {
        const pressSequence = ++this._pressSequence;
        const widget = this.widgetManager?.get?.(PTT_WIDGET_ID);
        if (!widget) return;
        this._drag = {
            widget,
            startX: event.clientX,
            startY: event.clientY,
            moved: false,
            offsetX: 0,
            offsetY: 0
        };

        const voice = this._voice;
        if (!voice) return;

        // A microphone that was never turned on is the common first press.
        // Turning it on IS the action, in either mode.
        if (!voice.isEnabled?.()) {
            let enabled = false;
            try {
                await voice.enableMicrophone?.();
                enabled = voice.isEnabled?.() === true;
            } catch (error) {
                this.grid.modules.get('core.ui')?.api?.showNotification?.(
                    `Microphone unavailable: ${error?.message || error}`, 4000);
            }
            this._render();
            // The press may already be over, or have become a drag.
            if (!this._pressing || this._pressSequence !== pressSequence
                || this._drag?.moved || this._voice !== voice) return;
            // Turning it on was the whole action. Falling through would mute
            // the microphone the click just opened, in the one mode where
            // clicking means mute — a button that says "click to turn it on"
            // must not need a second click before anyone can hear you.
            // Push to talk still falls through, because there the press has to
            // start the hold it was already making.
            if (enabled && this.mode !== PUSH_TO_TALK_MODE) return;
        }

        if (this.mode === PUSH_TO_TALK_MODE) {
            voice.setPushToTalkActive?.(true);
        } else if (voice.isMuted?.()) {
            voice.unmute?.();
        } else {
            voice.mute?.();
        }
        this._render();
    }

    /**
     * Everything that can end a mouse press, for as long as one is live.
     *
     * mouseup alone is not enough. The window can lose focus mid-press — an
     * Alt-Tab, a click into another app, the OS taking over — and then the
     * release happens somewhere this document never hears about. Nothing else
     * would close the hold, so the microphone would stay open until some later
     * mouseup wandered back into this window. The button's own blur cannot
     * cover it either, because mousedown suppresses the default that would
     * have focused it in the first place.
     */
    _attachPressListeners(pointerId = null) {
        if (this._pressListeners) return;
        this._pressPointerId = pointerId;
        const isOwner = (event) => pointerId === null || event?.pointerId === pointerId;
        const end = (event) => {
            if (event?.type !== 'blur' && !isOwner(event)) return;
            const cancelled = event?.type === 'pointercancel' || event?.type === 'lostpointercapture';
            this._endPress({ persist: !cancelled });
        };
        const listeners = pointerId === null ? {
            mousemove: (event) => this._onPointerMove(event),
            mouseup: end,
            blur: () => this._endPress()
        } : {
            pointermove: (event) => { if (isOwner(event)) this._onPointerMove(event); },
            pointerup: end,
            pointercancel: end,
            lostpointercapture: end,
            blur: () => this._endPress({ persist: false })
        };
        for (const [type, handler] of Object.entries(listeners)) {
            globalThis.window?.addEventListener?.(type, handler);
        }
        // A hidden page cannot deliver a reliable release on every platform.
        const onVisibility = () => {
            if (globalThis.document?.visibilityState === 'hidden') this._endPress({ persist: false });
        };
        globalThis.document?.addEventListener?.('visibilitychange', onVisibility);
        this._pressListeners = { ...listeners, visibilitychange: onVisibility };
    }

    _detachPressListeners() {
        const listeners = this._pressListeners;
        if (!listeners) return;
        this._pressListeners = null;
        for (const [type, handler] of Object.entries(listeners)) {
            if (type === 'visibilitychange') {
                globalThis.document?.removeEventListener?.(type, handler);
            } else {
                globalThis.window?.removeEventListener?.(type, handler);
            }
        }
    }

    // Releasing always closes a push-to-talk hold, whatever ended it — the
    // button being released, focus leaving the window, the widget being
    // hidden, core.ui reloading. An unreported release leaves the microphone
    // open.
    _endPress({ persist = true } = {}) {
        this._pressing = false;
        this._pressSequence++;
        const pointerId = this._pressPointerId;
        const captured = this._capturedPointer;
        this._pressPointerId = null;
        this._capturedPointer = null;
        if (pointerId !== null) this._ignoreMouseUntil = Date.now() + 800;
        this._detachPressListeners();
        // Remove the listener before releasing capture: lostpointercapture may
        // arrive synchronously, and cannot finish this press for a second time.
        try { if (pointerId !== null) captured?.releasePointerCapture?.(pointerId); } catch {}
        this._stopDrag({ persist });
        this._voice?.setPushToTalkActive?.(false);
        this._render();
    }

    // Drag arbitration: the press starts as talking and only becomes a move
    // once the pointer has travelled far enough that it cannot be a click.
    _onPointerMove(event) {
        const drag = this._drag;
        if (!drag || drag.widget.movementLocked) return;

        if (!drag.moved) {
            const travelled = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
            if (travelled < DRAG_THRESHOLD) return;
            drag.moved = true;
            // Moving the button is not talking through it.
            this._voice?.setPushToTalkActive?.(false);
            this._render();

            const rect = drag.widget.el.getBoundingClientRect();
            drag.offsetX = drag.startX - rect.left;
            drag.offsetY = drag.startY - rect.top;
            drag.widget.el.classList.add('grid-widget--dragging');
        }

        const layer = drag.widget.el.closest?.('.grid-widget-layer');
        const layerRect = layer?.getBoundingClientRect?.() || { left: 0, top: 0 };
        this.widgetManager.setPosition(
            PTT_WIDGET_ID,
            event.clientX - layerRect.left - drag.offsetX,
            event.clientY - layerRect.top - drag.offsetY,
            { persist: false, notify: false }
        );
    }

    _stopDrag({ persist = true } = {}) {
        const drag = this._drag;
        this._drag = null;
        if (!drag) return;
        drag.widget.el.classList.remove('grid-widget--dragging');
        // One write at the end of the gesture rather than one per mousemove.
        if (drag.moved) {
            const snapped = this.widgetManager.snapToCorner(
                PTT_WIDGET_ID,
                { distance: CORNER_SNAP_DISTANCE, grouping: persist, persist, notify: persist }
            );
            if (!snapped && persist) {
                this.widgetManager.setPosition(PTT_WIDGET_ID, drag.widget.x, drag.widget.y);
            }
        }
    }

    _contextMenuItems(widget) {
        const pushToTalk = this.mode === PUSH_TO_TALK_MODE;
        return [
            {
                label: pushToTalk ? 'Switch to voice activation' : 'Switch to push to talk',
                icon: pushToTalk ? 'grid:microphone' : 'grid:volumeOff',
                action: () => this._setMode(pushToTalk ? VOICE_ACTIVITY_MODE : PUSH_TO_TALK_MODE)
            },
            {
                label: 'Hide this button',
                icon: 'grid:close',
                action: () => widget.hide()
            }
        ];
    }

    async _setMode(mode) {
        const next = normalizeTransmitMode(mode);
        this.mode = next;
        this._render();
        // Persist through the same path Settings → Hardware → Sound uses, so core.voice
        // and any open Hardware pane hear about it exactly once.
        await this.grid.modules.get('core.storage')?.api
            ?.setUserSetting?.(VOICE_TRANSMIT_MODE_SETTING, next);
        this.grid.modules.emit('settings:changed', {
            key: VOICE_TRANSMIT_MODE_SETTING,
            value: next
        });

        if (next !== PUSH_TO_TALK_MODE) return;
        const bound = (this.grid.modules.get('core.input')?.api?.getBindings?.() || [])
            .some(({ action }) => action === PUSH_TO_TALK_ACTION);
        if (!bound) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                'Push to talk: hold this button, or bind a key in Settings → Keybinds', 4000);
        }
    }

    // --- building ---

    _buildWidget() {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'grid-ptt';
        // Touching this button already talks, mutes or unmutes. A long press
        // must not do that on its way to a menu; Settings has the same choices.
        button.setAttribute('data-grid-long-press', 'off');
        // The manager drags a bare widget by its body; this button is the
        // whole body, and it arbitrates press-versus-drag itself so a hold can
        // mean "talk". Being a <button> is what makes the manager stand aside.
        const ring = document.createElement('span');
        ring.className = 'grid-ptt__ring';
        ring.setAttribute('aria-hidden', 'true');
        const glyph = document.createElement('span');
        glyph.className = 'grid-ptt__glyph';
        glyph.setAttribute('aria-hidden', 'true');
        setGridIcon(glyph, 'microphone', { size: 22 });
        button.append(ring, glyph);

        button.addEventListener('pointerdown', (event) => {
            if (event.pointerType === 'mouse') {
                this._ignoreMouseUntil = 0;
                return;
            }
            if (!['touch', 'pen'].includes(event.pointerType) || event.button !== 0) return;
            // This widget owns a hold action as well as movement. Keep one
            // pointer owner, and suppress its compatibility mouse press so a
            // pen or delayed touch mousedown cannot toggle the microphone twice.
            event.preventDefault();
            event.stopPropagation();
            this._ignoreMouseUntil = Date.now() + 800;
            if (this._pressing) return;
            this._pressing = true;
            this._attachPressListeners(event.pointerId);
            this._capturedPointer = button;
            try { button.setPointerCapture?.(event.pointerId); } catch {}
            void this._beginPress(event);
        });
        button.addEventListener('mousedown', (event) => {
            if (event.button !== 0 || this._pressing || Date.now() < this._ignoreMouseUntil
                || event.sourceCapabilities?.firesTouchEvents) return;
            // Suppressing the default is what stops the browser focusing the
            // button, which is also why this button's own blur event cannot be
            // what ends a mouse press — see _attachPressListeners.
            event.preventDefault();
            event.stopPropagation();
            this._pressing = true;
            this._attachPressListeners();
            void this._beginPress(event);
        });

        // Keyboard parity: Space/Enter on a focused button hold to talk too.
        button.addEventListener('keydown', (event) => {
            if (!['Space', 'Enter', 'NumpadEnter'].includes(event.code) || event.repeat) return;
            event.preventDefault();
            this._pressing = true;
            void this._beginPress({ clientX: 0, clientY: 0 });
        });
        button.addEventListener('keyup', (event) => {
            if (!['Space', 'Enter', 'NumpadEnter'].includes(event.code)) return;
            this._stopDrag();
            this._endPress();
        });
        button.addEventListener('blur', () => {
            if (this._pressing) this._endPress();
        });

        this.button = button;

        return {
            chrome: 'bare',
            // Hold-to-talk arbitrates its own pointer press versus movement.
            pointerDrag: false,
            content: button,
            width: BUTTON_SIZE,
            className: 'grid-ptt-widget',
            ariaLabel: 'Push to talk',
            cornerSnapping: {
                size: BUTTON_SIZE,
                gap: STACK_GAP,
                edge: SCREEN_EDGE,
                snapDistance: CORNER_SNAP_DISTANCE
            },
            // The chat launcher owns the corner itself. The microphone begins
            // in the first vertical slot above it, but dragging can detach it
            // or snap it into any inward row/column at any screen corner.
            cornerSlot: {
                corner: 'bottom-right',
                axis: 'vertical',
                index: 1
            },
            contextMenuItems: (widget) => this._contextMenuItems(widget),
            onCreate: () => this._render(),
            onVisibilityChange: (visible) => {
                // A button that is no longer on screen cannot be released.
                if (!visible) this._endPress({ persist: false });
                this._ensureMeterLoop();
            },
            onDestroy: () => {
                if (this.button === button) {
                    this._endPress({ persist: false });
                    this.button = null;
                }
            }
        };
    }

    _injectStyles() {
        document.getElementById('grid-ptt-widget-styles')?.remove();
        const style = document.createElement('style');
        style.id = 'grid-ptt-widget-styles';
        style.textContent = `
            .grid-ptt-widget { width: ${BUTTON_SIZE}px; }
            .grid-ptt {
                --ptt-level: 0;
                position: relative;
                display: grid;
                place-items: center;
                width: ${BUTTON_SIZE}px;
                height: ${BUTTON_SIZE}px;
                padding: 0;
                box-sizing: border-box;
                color: #fff;
                background: rgba(19, 22, 30, 0.92);
                border: 1px solid rgba(255, 255, 255, 0.14);
                border-radius: 50%;
                box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
                cursor: pointer;
                touch-action: none;
                transition: border-color 120ms ease, transform 120ms ease;
            }
            .grid-ptt:hover:not([aria-disabled="true"]) { border-color: rgba(255, 255, 255, 0.34); transform: translateY(-1px); }
            .grid-ptt:focus-visible { outline: 2px solid #818cf8; outline-offset: 3px; }
            .grid-ptt[aria-disabled="true"] { cursor: grab; opacity: 0.5; }
            .grid-ptt[aria-disabled="true"]:active { cursor: grabbing; }
            .grid-widget--dragging .grid-ptt { cursor: grabbing; transform: none; }

            .grid-ptt__glyph { font-size: 19px; line-height: 1; pointer-events: none; }
            .grid-ptt--off .grid-ptt__glyph, .grid-ptt--muted .grid-ptt__glyph { opacity: 0.45; }

            /* Muted is unmistakable at a glance: a red slash across the glyph. */
            .grid-ptt--muted { border-color: rgba(239, 68, 68, 0.55); }
            .grid-ptt--muted::after {
                content: '';
                position: absolute;
                width: 26px;
                height: 2px;
                background: #ef4444;
                border-radius: 2px;
                transform: rotate(-45deg);
                pointer-events: none;
            }

            /* Open but silent: ready, not lit. */
            .grid-ptt--open { border-color: rgba(129, 140, 248, 0.6); }

            /* Talking. The ring's opacity and spread follow the live level. */
            .grid-ptt__ring {
                position: absolute;
                inset: -3px;
                border: 2px solid #22c55e;
                border-radius: 50%;
                opacity: 0;
                pointer-events: none;
                transition: opacity 90ms linear;
            }
            .grid-ptt--live { border-color: #22c55e; background: rgba(20, 45, 30, 0.94); }
            .grid-ptt--live .grid-ptt__ring {
                opacity: calc(0.35 + 0.65 * var(--ptt-level));
                box-shadow: 0 0 calc(4px + 16px * var(--ptt-level)) rgba(34, 197, 94, 0.75);
            }

            @media (prefers-reduced-motion: reduce) {
                .grid-ptt, .grid-ptt__ring { transition: none; }
            }
        `;
        document.head.appendChild(style);
    }
}
