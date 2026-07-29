import { resolveServerApiBase } from '../../../core/serverEndpoint.js';
import { openOutboundLink } from '../ui/OutboundLinks.js';

export const DEFAULT_REPOSITORY_URL = 'https://github.com/TheCuriousNerd/grid';

function combinedSignal(...values) {
    const signals = values.filter((signal) => signal?.aborted !== undefined);
    if (!signals.length) return undefined;
    if (signals.length === 1) return signals[0];
    if (typeof globalThis.AbortSignal?.any === 'function') {
        return globalThis.AbortSignal.any(signals);
    }

    const controller = new AbortController();
    const abort = () => controller.abort();
    for (const signal of signals) {
        if (signal.aborted) {
            controller.abort();
            break;
        }
        signal.addEventListener('abort', abort, { once: true });
    }
    return controller.signal;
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
        const response = await fetch(`${this.apiBase}${path}`, {
            ...init,
            signal: combinedSignal(this.ctx?.signal, signal)
        });
        const payload = await responsePayload(response);
        if (!response.ok) {
            throw new Error(payload?.error || `Feedback service failed (${response.status})`);
        }
        return payload;
    }

    async getStatus({ signal = null, refresh = false } = {}) {
        if (this.lastStatus && !refresh) return this.lastStatus;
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
        const target = url
            || this.lastStatus?.repositoryUrl
            || DEFAULT_REPOSITORY_URL;
        return await openOutboundLink(this.grid, target);
    }
}
