// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const BROADCAST_OUTPUT_TITLE = 'Grid Zero Broadcast';

// The parent renders its existing scene into the child's canvas. The child
// loads no Grid engine, so avatar tracking and simulation keep one authority.
export class BroadcastOutput {
    constructor(grid, { onStateChange = () => {}, windowObject = globalThis.window,
        desktop = globalThis.gridDesktop } = {}) {
        this.grid = grid;
        this.window = windowObject;
        this.desktop = desktop;
        this.onStateChange = onStateChange;
        this.child = null;
        this.canvas = null;
        this.options = {};
        this.timer = null;
        this.pending = null;
        this.generation = 0;
        this.destroyed = false;
        this.error = null;
        this._beforeUnload = () => this.close();
        this.window?.addEventListener('beforeunload', this._beforeUnload);
    }

    get available() { return typeof this.desktop?.broadcastOutput === 'function'; }

    _scene() {
        const state = this.grid.modules.getState?.('core.scene');
        if (state !== undefined && state !== 'active') return null;
        return this.grid.modules.get('core.scene')?.api;
    }

    getState() {
        return {
            ...this._scene()?.getBroadcastState?.(),
            available: this.available,
            open: !!this.child && !this.child.closed,
            borderless: this.options.borderless === true,
            transparent: this.options.transparent === true,
            error: this.error || this._scene()?.getBroadcastState?.()?.error || null
        };
    }

    _notify() {
        if (!this.destroyed) this.onStateChange(this.getState());
        return this.getState();
    }

    async open(sceneApi = this._scene(), options = {}) {
        if (this.destroyed) throw new Error('Broadcast controls are closed');
        if (!this.available) throw new Error('Broadcast output requires the Grid Zero desktop app');
        if (this.child && !this.child.closed) {
            await this.configure(options);
            await this.desktop.broadcastOutput({ action: 'show' });
            return this.getState();
        }
        if (this.pending) return this.pending;
        const generation = ++this.generation;
        this.error = null;
        this.options = { width: 1280, height: 720, fps: 30, borderless: false, transparent: false, ...options };
        if (this.options.transparent) this.options.borderless = true;
        const pending = this._open(generation).catch(async (error) => {
            if (generation === this.generation) {
                this.error = error?.message || 'Broadcast output could not open';
                await this.close();
                this._notify();
            }
            throw error;
        }).finally(() => { if (this.pending === pending) this.pending = null; });
        this.pending = pending;
        return this.pending;
    }

    async _open(generation) {
        const prepared = await this.desktop.broadcastOutput({ action: 'prepare', ...this.options });
        if (this.destroyed || generation !== this.generation) return this.getState();
        const child = this.window.open(prepared.url, prepared.frameName,
            `popup,width=${this.options.width},height=${this.options.height}`);
        if (!child) throw new Error('Grid could not open the broadcast window');
        this.child = child;
        const canvas = await new Promise((resolve, reject) => {
            let attempts = 0;
            const check = () => {
                if (this.destroyed || generation !== this.generation || child.closed) {
                    reject(new Error('Broadcast output was closed'));
                    return;
                }
                try {
                    const found = child.document.getElementById('grid-broadcast-canvas');
                    if (found) { resolve(found); return; }
                } catch { /* the initial about:blank is still navigating */ }
                if (++attempts >= 100) { reject(new Error('Broadcast output did not become ready')); return; }
                this.window.setTimeout(check, 50);
            };
            check();
        });
        if (this.destroyed || generation !== this.generation) return this.getState();
        this.canvas = canvas;
        child.document.title = BROADCAST_OUTPUT_TITLE;
        const liveScene = this._scene();
        if (!liveScene?.startBroadcastOutput) throw new Error('This core does not support broadcast output');
        liveScene.startBroadcastOutput(canvas, this.options);
        if (!liveScene.getBroadcastState?.()?.running) {
            throw new Error(liveScene.getBroadcastState?.()?.error || 'Broadcast rendering could not start');
        }
        this.timer = this.window.setInterval(() => this._check(), 500);
        return this._notify();
    }

    _check() {
        if (this.destroyed) return;
        if (!this.child || this.child.closed) { void this.close(); return; }
        const sceneApi = this._scene();
        if (this.grid.modules.getState?.('core.scene') === 'disabled') {
            void this.close();
            return;
        }
        // A scene dependency reload stops the old GL context. Rebind only to
        // the current module, retaining the native window being captured.
        const state = sceneApi?.getBroadcastState?.();
        if (state && !state.running && !state.error && this.canvas) {
            try {
                // A destroyed WebGLRenderer releases its old context. A fresh
                // canvas avoids reusing that context across a scene reload.
                const replacement = this.child.document.createElement('canvas');
                replacement.id = 'grid-broadcast-canvas';
                replacement.setAttribute('aria-label', 'Grid Zero broadcast camera output');
                this.canvas.replaceWith(replacement);
                this.canvas = replacement;
                const { width, height, fps, cameraId, transparent } = state;
                const retained = { ...this.options };
                for (const [key, value] of Object.entries({ width, height, fps, cameraId, transparent })) {
                    if (value !== undefined) retained[key] = value;
                }
                sceneApi.startBroadcastOutput(this.canvas, retained);
                this.error = null;
            }
            catch (error) { this.error = error.message; }
        }
        this._notify();
    }

    async configure(options = {}) {
        const next = { ...this.options, ...options };
        if (next.transparent) next.borderless = true;
        if (this.child && !this.child.closed) {
            await this.desktop.broadcastOutput({ action: 'configure', ...next });
            this._scene()?.configureBroadcastOutput?.(next);
        }
        this.options = next;
        return this._notify();
    }

    async close() {
        ++this.generation;
        if (this.timer !== null) this.window.clearInterval(this.timer);
        this.timer = null;
        this._scene()?.stopBroadcastOutput?.();
        const child = this.child;
        this.child = null;
        this.canvas = null;
        if (child && !child.closed) child.close();
        try { await this.desktop?.broadcastOutput?.({ action: 'close' }); }
        catch { /* owner teardown also closes the native child */ }
        return this._notify();
    }

    destroy() {
        this.destroyed = true;
        this.window?.removeEventListener('beforeunload', this._beforeUnload);
        void this.close();
    }
}
