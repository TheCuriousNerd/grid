// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { isStandaloneRuntime, resolveServerApiBase } from '../../../core/serverEndpoint.js';
import { openOutboundLink } from '../ui/OutboundLinks.js';

export function combineAbortSignals(...values) {
    const signals = values.filter((signal) => signal?.aborted !== undefined);
    if (!signals.length) return { signal: undefined, dispose() {} };
    if (signals.length === 1) return { signal: signals[0], dispose() {} };
    if (typeof globalThis.AbortSignal?.any === 'function') {
        return {
            signal: globalThis.AbortSignal.any(signals),
            dispose() {}
        };
    }

    const controller = new AbortController();
    let listening = true;
    const dispose = () => {
        if (!listening) return;
        listening = false;
        for (const signal of signals) {
            signal.removeEventListener?.('abort', abort);
        }
    };
    const abort = () => {
        dispose();
        controller.abort();
    };
    for (const signal of signals) {
        if (signal.aborted) {
            abort();
            break;
        }
        signal.addEventListener('abort', abort, { once: true });
    }
    return { signal: controller.signal, dispose };
}

async function responsePayload(response) {
    try {
        return await response.json();
    } catch {
        return null;
    }
}

export class FeedbackManager {
    constructor(grid, ctx) {
        this.grid = grid;
        this.ctx = ctx;
        this.apiBase = resolveServerApiBase('/api/feedback');
        this.lastStatus = null;
    }

    async _fetch(path, init = {}, signal = null) {
        const combined = combineAbortSignals(this.ctx?.signal, signal);
        try {
            const response = await fetch(`${this.apiBase}${path}`, {
                ...init,
                signal: combined.signal
            });
            const payload = await responsePayload(response);
            if (!response.ok) {
                throw new Error(payload?.error || `Feedback service failed (${response.status})`);
            }
            return payload;
        } finally {
            combined.dispose();
        }
    }

    async getStatus({ signal = null, refresh = false } = {}) {
        if (this.lastStatus && !refresh) return this.lastStatus;
        // The relay lives on the Grid server; a standalone page reports the
        // same disabled shape the server does when no transport is configured,
        // so the panel's "not configured" notice explains the state.
        if (isStandaloneRuntime()) {
            this.lastStatus = {
                enabled: false,
                mode: null,
                standalone: true,
                repositoryUrl: null,
                repositoryPrivate: null,
                limits: {}
            };
            return this.lastStatus;
        }
        this.lastStatus = await this._fetch('/status', {}, signal);
        return this.lastStatus;
    }

    collectEnvironment() {
        const navigatorRef = globalThis.navigator || {};
        const width = Number(globalThis.innerWidth);
        const height = Number(globalThis.innerHeight);
        return {
            runtime: globalThis.gridDesktop ? 'Electron' : 'Browser',
            platform: String(navigatorRef.userAgentData?.platform
                || navigatorRef.platform
                || 'Unknown'),
            userAgent: String(navigatorRef.userAgent || ''),
            language: String(navigatorRef.language || ''),
            viewport: Number.isFinite(width) && Number.isFinite(height)
                ? `${Math.round(width)}×${Math.round(height)}`
                : ''
        };
    }

    async submit(fields, { signal = null } = {}) {
        if (isStandaloneRuntime()) {
            throw new Error('Sending feedback needs a Grid server; this page runs standalone');
        }
        return await this._fetch('', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                ...fields,
                environment: fields.includeSystemInfo === false
                    ? null
                    : this.collectEnvironment()
            })
        }, signal);
    }

    async openRepository(url = null) {
        let target = url || this.lastStatus?.repositoryUrl || null;
        if (!target) {
            try {
                target = (await this.getStatus({ refresh: true }))?.repositoryUrl || null;
            } catch {
                return false;
            }
        }
        if (!target) return false;
        return await openOutboundLink(this.grid, target);
    }
}
