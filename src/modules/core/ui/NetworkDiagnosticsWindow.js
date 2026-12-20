// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * NetworkDiagnosticsWindow - the tabbed Network Diagnostics window
 * (WindowManager kind 'network-diagnostics').
 *
 * Six panes over one live snapshot of NetworkManager:
 *   Overview  hero status, headline metrics, latency sparkline, health checks
 *   Link      probe statistics, distribution, thresholds, manual probe
 *   Peers     connected / blocked / recent rosters with per-peer quality
 *   Traffic   frame and byte counters per direction, broken down by message type
 *   Clock     server-clock synchronization state and its recent samples
 *   Events    the diagnostics log, filterable by group and free text
 *
 * Every value is written with textContent: peer names, close reasons and
 * message types all originate off the wire.
 *
 * The window rebuilds on a throttled schedule from NetworkManager metric and
 * log changes. Rebuilds preserve pane scroll and are skipped entirely while a
 * field inside the window has focus, so the Events search box stays usable.
 * The selected tab lives in the window's serializable params, so it survives
 * placement into 3D space and a reload.
 *
 * Pure presentation: this file computes nothing the manager does not already
 * measure. Its exported helpers are pure and unit tested.
 */

import { renderIconValue } from './icons/GridIcon.js';
import {
    captureTabStripOffset,
    enableTabStripWheelScroll,
    restoreTabStripOffset
} from './TabStripScroll.js';

const TABS = Object.freeze([
    { id: 'overview', label: 'Overview', icon: 'grid:network' },
    { id: 'link', label: 'Link', icon: 'grid:activity' },
    { id: 'peers', label: 'Peers', icon: 'grid:users' },
    { id: 'traffic', label: 'Traffic', icon: 'grid:package' },
    { id: 'clock', label: 'Clock', icon: 'grid:clock' },
    { id: 'events', label: 'Events', icon: 'grid:clipboard' }
]);

const EVENT_GROUPS = Object.freeze([
    { id: 'all', label: 'All' },
    { id: 'connection', label: 'Connection' },
    { id: 'peers', label: 'Peers' },
    { id: 'probes', label: 'Probes' },
    { id: 'errors', label: 'Errors' }
]);

// Same thresholds NetworkManager._updateHealthFromMetrics() grades against,
// surfaced so the Overview checks and the Link pane can explain themselves.
export const HEALTH_THRESHOLDS = Object.freeze({
    latencyMs: 250,
    jitterMs: 50,
    packetLoss: 5
});

const EVENT_STYLES = Object.freeze({
    connected: { group: 'connection', severity: 'good', label: 'Connected' },
    welcome: { group: 'connection', severity: 'good', label: 'Joined' },
    disconnected: { group: 'connection', severity: 'bad', label: 'Disconnected' },
    'reconnect-scheduled': { group: 'connection', severity: 'warn', label: 'Reconnect scheduled' },
    'manual-retry': { group: 'connection', severity: 'info', label: 'Manual retry' },
    'manual-retry-skipped': { group: 'connection', severity: 'info', label: 'Retry skipped' },
    error: { group: 'errors', severity: 'bad', label: 'Socket error' },
    'ping-timeout': { group: 'probes', severity: 'warn', label: 'Probe lost' },
    'peer-joined': { group: 'peers', severity: 'good', label: 'Peer joined' },
    'peer-left': { group: 'peers', severity: 'info', label: 'Peer left' },
    'peer-disconnected': { group: 'peers', severity: 'warn', label: 'Peer disconnected' },
    'peer-blocked': { group: 'peers', severity: 'warn', label: 'Peer blocked' },
    'peer-unblocked': { group: 'peers', severity: 'info', label: 'Peer unblocked' },
    // Peer connections the user started by address. Without entries here
    // these fall through to the unstyled 'other' group, which the Events
    // pane's group filter cannot select — so the one thing a user debugging
    // a failed connection would look for is the hardest thing to find.
    'direct-connect': { group: 'connection', severity: 'good', label: 'Direct connection' },
    'direct-connect-failed': { group: 'connection', severity: 'bad', label: 'Direct connection failed' },
    'public-connect': { group: 'connection', severity: 'good', label: 'Public connection' },
    'public-connect-refused': { group: 'connection', severity: 'bad', label: 'Public connection refused' },
    'server-claim-refreshed': { group: 'connection', severity: 'info', label: 'Server claim renewed' }
});

const RENDER_THROTTLE_MS = 250;
const TICK_MS = 1000;
const SPARK_WIDTH = 320;
const SPARK_HEIGHT = 64;

// --- Pure helpers (unit tested in test/network-diagnostics.test.mjs) ---

export function normalizeDiagnosticsTab(tab) {
    return TABS.some((entry) => entry.id === tab) ? tab : 'overview';
}

export function listDiagnosticsTabs() {
    return TABS.map((tab) => ({ ...tab }));
}

export function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '--';
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ${minutes % 60}m`;
    return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function formatTimeAgo(timestamp) {
    const value = timestamp instanceof Date ? timestamp.getTime() : timestamp;
    if (!Number.isFinite(value)) return 'unknown';
    const elapsed = Date.now() - value;
    if (elapsed < 0) return 'just now';
    if (elapsed < 60_000) return elapsed < 5_000 ? 'just now' : `${Math.floor(elapsed / 1000)}s ago`;
    return `${formatDuration(elapsed)} ago`;
}

export function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '--';
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function formatMs(value, { signed = false } = {}) {
    if (!Number.isFinite(value)) return '--';
    const rounded = Math.round(value);
    return `${signed && rounded > 0 ? '+' : ''}${rounded} ms`;
}

export function formatRate(total, elapsedMs, unit = '/s') {
    if (!Number.isFinite(total) || !Number.isFinite(elapsedMs) || elapsedMs < 1000) return '--';
    const perSecond = total / (elapsedMs / 1000);
    if (unit === 'B/s') return `${formatBytes(perSecond)}/s`;
    return `${perSecond >= 10 ? Math.round(perSecond) : perSecond.toFixed(1)}${unit}`;
}

/** Normalize one diagnostics log entry into its display shape. */
export function describeDiagnosticEvent(entry = {}) {
    const type = entry.type || 'event';
    const style = EVENT_STYLES[type] || { group: 'other', severity: 'info', label: type };

    const parts = [];
    if (entry.message) parts.push(String(entry.message));
    if (entry.reason) parts.push(String(entry.reason));
    if (Number.isFinite(entry.delay)) parts.push(`retry in ${Math.round(entry.delay / 1000)}s`);
    if (entry.code !== undefined && entry.code !== null) parts.push(`code ${entry.code}`);

    return {
        type,
        group: style.group,
        severity: style.severity,
        label: style.label,
        detail: parts.join(' · ') || style.label,
        timestamp: Number.isFinite(entry.timestamp) ? entry.timestamp : null
    };
}

/** Group + free-text filter behind the Events pane, newest entry order kept. */
export function filterDiagnosticEvents(entries = [], { group = 'all', query = '' } = {}) {
    const needle = String(query || '').trim().toLowerCase();

    return entries.reduce((matches, entry) => {
        const info = describeDiagnosticEvent(entry);
        if (group !== 'all' && info.group !== group) return matches;
        if (needle
            && !info.detail.toLowerCase().includes(needle)
            && !info.type.toLowerCase().includes(needle)
            && !info.label.toLowerCase().includes(needle)) return matches;
        matches.push({ entry, info });
        return matches;
    }, []);
}

/**
 * The Overview pass/warn/fail list. Each check reports the same thresholds
 * the manager grades health against, so a warning here always explains the
 * status shown in the hero and the status widget.
 */
export function buildHealthChecks({ connection = {}, latency = {}, clock = {} } = {}) {
    const open = connection.readyState === 1;
    const connecting = connection.status === 'connecting' || connection.status === 'reconnecting';

    const threshold = (value, limit, unit, name) => {
        if (!Number.isFinite(value)) return { state: 'unknown', detail: `No ${name} sample yet` };
        return {
            state: value <= limit ? 'good' : 'warn',
            detail: `${value}${unit} (warns above ${limit}${unit})`
        };
    };

    const latencyCheck = threshold(latency.last, HEALTH_THRESHOLDS.latencyMs, ' ms', 'latency');
    const jitterCheck = threshold(latency.jitterMs, HEALTH_THRESHOLDS.jitterMs, ' ms', 'jitter');
    const lossCheck = threshold(latency.packetLoss, HEALTH_THRESHOLDS.packetLoss, '%', 'loss');

    return [
        {
            id: 'socket',
            label: 'Server socket',
            state: open ? 'good' : connecting ? 'warn' : 'bad',
            detail: open
                ? `Open to ${connection.url || 'server'}`
                : [connection.readyStateLabel || 'Closed', connection.lastError].filter(Boolean).join(' · ')
        },
        { id: 'latency', label: 'Latency', ...latencyCheck },
        { id: 'jitter', label: 'Jitter', ...jitterCheck },
        { id: 'loss', label: 'Packet loss', ...lossCheck },
        {
            id: 'clock',
            label: 'Server clock',
            state: clock.synchronized ? 'good' : 'warn',
            detail: clock.synchronized
                ? `Offset ${formatMs(clock.offsetMs, { signed: true })} over ${clock.sampleCount} sample(s)`
                : 'Not synchronized — shared playback falls back to the local clock'
        },
        {
            id: 'discoverable',
            label: 'Discoverable',
            state: connection.discoverable
                ? 'good'
                : (connection.discoverabilityUnavailable ? 'warn' : 'info'),
            // Hidden because it could not be read is a different answer from
            // hidden because it was asked for, and only one of them is a fault
            // to chase when nobody appears on the network.
            detail: connection.discoverable
                ? 'Advertised to peers on this server'
                : (connection.discoverabilityUnavailable
                    ? 'Hidden: saved settings did not load, so Grid did not assume you wanted to be found'
                    : 'Hidden from the peer roster (the connection is still live)')
        }
    ];
}

/**
 * SVG geometry for the latency sparkline. Lost probes break the line rather
 * than interpolating across the gap, and come back as `gaps` so they can be
 * marked individually.
 */
export function buildSparkline(samples = [], {
    width = SPARK_WIDTH,
    height = SPARK_HEIGHT,
    padding = 4
} = {}) {
    const readings = samples.map((sample) => (
        Number.isFinite(sample) ? sample : Number.isFinite(sample?.ms) ? sample.ms : null
    ));
    const finite = readings.filter((value) => value !== null);
    if (!finite.length) return { path: '', area: '', gaps: [], min: null, max: null };

    const min = Math.min(...finite);
    const max = Math.max(...finite);
    const span = max - min || 1;
    const innerWidth = Math.max(1, width - padding * 2);
    const innerHeight = Math.max(1, height - padding * 2);
    const step = readings.length > 1 ? innerWidth / (readings.length - 1) : 0;

    const x = (index) => padding + index * step;
    const y = (value) => padding + innerHeight - ((value - min) / span) * innerHeight;
    const at = (value) => value.toFixed(2);
    const baseline = at(height - padding);

    // Contiguous runs of measured probes. A lost probe ENDS the run it
    // interrupts, so neither the stroke nor the filled area spans it — one
    // area closed across every segment would imply measurements that were
    // never taken.
    const segments = [];
    const gaps = [];
    let current = null;
    readings.forEach((value, index) => {
        if (value === null) {
            gaps.push(Number(at(x(index))));
            current = null;
            return;
        }
        if (!current) segments.push(current = []);
        current.push({ x: x(index), y: y(value) });
    });

    // A single reading has no line to draw; widen it into a flat baseline so
    // the pane shows something rather than an empty box.
    if (readings.length === 1) {
        segments[0].push({ x: width - padding, y: segments[0][0].y });
    }

    const path = segments.map((points) => {
        const head = `M${at(points[0].x)},${at(points[0].y)}`;
        // A lone reading between two lost probes has no line either; the
        // zero-length segment renders as a dot under the round line cap.
        if (points.length === 1) return `${head} L${at(points[0].x)},${at(points[0].y)}`;
        return `${head} ${points.slice(1).map((p) => `L${at(p.x)},${at(p.y)}`).join(' ')}`;
    }).join(' ');

    const area = segments.map((points) => (
        `M${at(points[0].x)},${baseline} `
        + points.map((p) => `L${at(p.x)},${at(p.y)}`).join(' ')
        + ` L${at(points[points.length - 1].x)},${baseline} Z`
    )).join(' ');

    return { path, area, gaps, min, max };
}

/** Plain-text report behind "Copy report" and the exported bundle's summary. */
export function redactedDiagnostics(snapshot = {}) {
    const numbers = (source, keys) => Object.fromEntries(keys.filter(k => Number.isFinite(source?.[k])).map(k => [k, source[k]]));
    const traffic = direction => numbers(snapshot.traffic?.[direction], ['messages', 'bytes']);
    return {
        connection: numbers(snapshot.connection, ['readyState', 'uptimeMs', 'peerCount', 'sessionCount', 'reconnectAttempts']),
        latency: numbers(snapshot.latency, ['last', 'median', 'p95', 'max', 'jitterMs', 'packetLoss', 'probesLost', 'probesSent']),
        clock: { ...numbers(snapshot.clock, ['offsetMs', 'rttMs']), synchronized: snapshot.clock?.synchronized === true },
        traffic: { sent: traffic('sent'), received: traffic('received') }
    };
}

export function buildDiagnosticsReport(snapshot = {}) {
    const { connection = {}, latency = {}, traffic = {}, clock = {}, log = [] } = snapshot;
    const lines = [
        'Grid network diagnostics',
        `Captured: ${new Date().toISOString()}`,
        '',
        `Status: ${connection.status || 'unknown'} (${connection.health || 'unknown'})`,
        `Endpoint: ${connection.url || 'unknown'} · socket ${connection.readyStateLabel || 'unknown'}`,
        `Client: ${connection.clientId || 'unassigned'} · discoverable ${connection.discoverable ? 'yes' : 'no'}`,
        `Uptime: ${connection.uptimeMs === null || connection.uptimeMs === undefined
            ? 'not connected'
            : formatDuration(connection.uptimeMs)} · sessions ${connection.sessionCount ?? 0}`
        + ` · reconnects ${connection.reconnectAttempts ?? 0}`,
        `Peers: ${connection.peerCount ?? 0} connected · ${connection.verifiedPeerCount ?? 0} verified`
        + ` · ${connection.blockedPeerCount ?? 0} blocked`,
        '',
        `Latency: last ${formatMs(latency.last)} · median ${formatMs(latency.median)}`
        + ` · p95 ${formatMs(latency.p95)} · max ${formatMs(latency.max)}`,
        `Jitter: ${formatMs(latency.jitterMs)} · loss ${latency.packetLoss ?? 0}%`
        + ` (${latency.probesLost ?? 0}/${latency.probesSent ?? 0} probes lost)`,
        `Clock: ${clock.synchronized ? 'synchronized' : 'not synchronized'}`
        + ` · offset ${formatMs(clock.offsetMs, { signed: true })} · rtt ${formatMs(clock.rttMs)}`,
        `Traffic: sent ${traffic.sent?.messages ?? 0} frames / ${formatBytes(traffic.sent?.bytes ?? 0)}`
        + ` · received ${traffic.received?.messages ?? 0} frames / ${formatBytes(traffic.received?.bytes ?? 0)}`,
        '',
        'Recent events:'
    ];

    const recent = log.slice(0, 20);
    if (!recent.length) lines.push('  (none)');
    for (const entry of recent) {
        const info = describeDiagnosticEvent(entry);
        const stamp = info.timestamp ? new Date(info.timestamp).toISOString() : '--';
        lines.push(`  ${stamp} · ${info.type} · ${info.detail}`);
    }

    return lines.join('\n');
}

// --- DOM helpers ---

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
}

function card(label, value, sub) {
    const node = el('div', 'gn-d-card');
    node.appendChild(el('div', 'gn-d-label', label));
    node.appendChild(el('div', 'gn-d-value', value));
    if (sub) node.appendChild(el('div', 'gn-d-sub', sub));
    return node;
}

function section(title, subtitle) {
    const node = el('section', 'gn-d-section');
    const head = el('div', 'gn-d-section-head');
    head.appendChild(el('h4', 'gn-d-section-title', title));
    if (subtitle) head.appendChild(el('span', 'gn-d-section-sub', subtitle));
    node.appendChild(head);
    return node;
}

function rows(pairs) {
    const table = el('div', 'gn-d-rows');
    for (const [label, value, tone] of pairs) {
        const row = el('div', 'gn-d-row');
        row.appendChild(el('span', 'gn-d-row-label', label));
        row.appendChild(el('span', `gn-d-row-value${tone ? ` ${tone}` : ''}`, value));
        table.appendChild(row);
    }
    return table;
}

function button(label, className, onClick) {
    const node = el('button', className, label);
    node.type = 'button';
    node.onclick = onClick;
    return node;
}

function emptyState(text) {
    return el('div', 'gn-empty-state', text);
}

export class NetworkDiagnosticsWindow {
    constructor(panel) {
        this.panel = panel;
        this.net = panel.net;
        this.grid = panel.grid;
        this._renderTimer = null;
        this._tickTimer = null;
    }

    destroy() {
        clearTimeout(this._renderTimer);
        this._renderTimer = null;
        this._stopTicker();
    }

    // --- Window-kind builder ---

    build(params = {}) {
        const root = el('div', 'gn-diag-root');
        root._diag = {
            tab: normalizeDiagnosticsTab(params.tab),
            group: EVENT_GROUPS.some((g) => g.id === params.group) ? params.group : 'all',
            query: ''
        };
        // Placed copies serialize their params, so the selected tab comes back
        // after a reload or after the window is pushed into 3D space.
        root._paramsRef = params && typeof params === 'object' ? params : null;

        this.render(root);
        this._startTicker();

        return {
            title: 'Network Diagnostics',
            content: root,
            width: 580,
            height: 540,
            minWidth: 380,
            minHeight: 320
        };
    }

    // Switch an already-open copy to a pane (used when something asks for a
    // specific view, e.g. the status widget's "Details" action).
    selectTab(scope, tab) {
        const root = scope?.querySelector?.('.gn-diag-root') || scope;
        if (!root?._diag) {
            this.renderAll();
            return false;
        }
        root._diag.tab = normalizeDiagnosticsTab(tab);
        this.render(root);
        return true;
    }

    // --- Render scheduling ---

    // Called on every metric and log change; coalesced so a burst of events
    // costs one rebuild.
    scheduleRender() {
        if (this._renderTimer) return;
        this._renderTimer = setTimeout(() => {
            this._renderTimer = null;
            this.renderAll();
        }, RENDER_THROTTLE_MS);
    }

    // Every open copy of the window — desktop and placed-in-world alike.
    // Returns nothing outside a real document so a lightweight DOM harness
    // can drive the panel without one.
    _roots() {
        const doc = globalThis.document;
        return typeof doc?.querySelectorAll === 'function'
            ? [...doc.querySelectorAll('.gn-diag-root')]
            : [];
    }

    renderAll() {
        const roots = this._roots();
        if (!roots.length) {
            this._stopTicker();
            return;
        }
        this._startTicker();
        roots.forEach((root) => this.render(root));
    }

    _startTicker() {
        if (this._tickTimer) return;
        // Uptime and the reconnect countdown are the only values that move
        // without an event, so they tick in place instead of rebuilding.
        this._tickTimer = setInterval(() => {
            const roots = this._roots();
            if (!roots.length) {
                this._stopTicker();
                return;
            }
            const connection = this.net.getConnectionInfo();
            const uptime = connection.uptimeMs === null ? 'offline' : formatDuration(connection.uptimeMs);
            const retry = connection.nextReconnectAt
                ? `retry in ${Math.max(0, Math.round((connection.nextReconnectAt - Date.now()) / 1000))}s`
                : '';
            roots.forEach((root) => {
                root.querySelectorAll('.gn-tick-uptime').forEach((node) => { node.textContent = uptime; });
                root.querySelectorAll('.gn-tick-retry').forEach((node) => { node.textContent = retry; });
            });
        }, TICK_MS);
    }

    _stopTicker() {
        clearInterval(this._tickTimer);
        this._tickTimer = null;
    }

    snapshot() {
        return {
            connection: this.net.getConnectionInfo(),
            latency: this.net.getLatencyStats(),
            traffic: this.net.getTrafficStats(),
            clock: this.net.getClockDiagnostics(),
            metrics: { ...this.net.metrics, health: this.net.connectionHealth },
            log: this.net.diagnosticsLog
        };
    }

    render(root) {
        const state = root?._diag;
        if (!state) return;

        // A scheduled rebuild must never eat a keystroke in the Events search
        // box; the live summary strip still refreshes.
        const focused = document.activeElement;
        if (focused && focused !== root && root.contains?.(focused)
            && ['INPUT', 'TEXTAREA', 'SELECT'].includes(focused.tagName)) {
            const summary = root.querySelector('.gn-d-summary');
            if (summary) this._renderSummary(summary, this.snapshot());
            return;
        }

        const previousPane = root.querySelector('.gn-d-pane');
        const previousTabStripOffset = root._diagRenderedTab === state.tab
            ? captureTabStripOffset(root.querySelector('.gn-d-tabs'))
            : null;
        const previousScroll = root._diagRenderedTab === state.tab
            && Number.isFinite(previousPane?.scrollTop)
            ? previousPane.scrollTop
            : 0;

        const snapshot = this.snapshot();
        if (root._paramsRef) {
            root._paramsRef.tab = state.tab;
            root._paramsRef.group = state.group;
        }

        root.innerHTML = '';

        const summary = el('div', 'gn-d-summary');
        this._renderSummary(summary, snapshot);
        root.appendChild(summary);

        const tabStrip = this._buildTabStrip(root, snapshot);
        root.appendChild(tabStrip);
        restoreTabStripOffset(tabStrip, previousTabStripOffset);

        const pane = el('div', 'gn-d-pane');
        root.appendChild(pane);

        switch (state.tab) {
            case 'link': this._renderLink(pane, snapshot); break;
            case 'peers': this._renderPeers(pane, snapshot); break;
            case 'traffic': this._renderTraffic(pane, snapshot); break;
            case 'clock': this._renderClock(pane, snapshot); break;
            case 'events': this._renderEvents(pane, root, snapshot); break;
            default: this._renderOverview(pane, snapshot); break;
        }

        root.appendChild(this._buildFooter(snapshot));

        root._diagRenderedTab = state.tab;
        pane.scrollTop = previousScroll;
    }

    _renderSummary(summary, { connection, latency }) {
        summary.innerHTML = '';

        const tone = statusTone(connection);
        const dot = el('div', 'gn-d-summary-dot');
        dot.style.background = tone.color;
        dot.style.boxShadow = `0 0 10px ${tone.color}`;
        summary.appendChild(dot);
        summary.appendChild(el('span', 'gn-d-summary-state', tone.label));

        const item = (label, value, tickClass) => {
            summary.appendChild(el('span', 'gn-d-summary-sep', '·'));
            const wrap = el('span', 'gn-d-summary-item');
            wrap.appendChild(el('span', null, `${label} `));
            wrap.appendChild(el('strong', tickClass || null, value));
            summary.appendChild(wrap);
        };

        item('latency', formatMs(latency.last));
        item('loss', `${latency.packetLoss ?? 0}%`);
        item('peers', `${connection.peerCount ?? 0}`);
        item('up', connection.uptimeMs === null ? 'offline' : formatDuration(connection.uptimeMs), 'gn-tick-uptime');

        if (connection.nextReconnectAt) {
            summary.appendChild(el('span', 'gn-d-summary-sep', '·'));
            summary.appendChild(el('span', 'gn-d-summary-retry gn-tick-retry',
                `retry in ${Math.max(0, Math.round((connection.nextReconnectAt - Date.now()) / 1000))}s`));
        }
    }

    _buildTabStrip(root, snapshot) {
        const strip = el('div', 'gn-d-tabs');
        strip.setAttribute('role', 'tablist');
        strip.setAttribute('aria-label', 'Network diagnostics views');
        enableTabStripWheelScroll(strip);

        const counts = {
            peers: snapshot.connection.peerCount,
            events: snapshot.log.length
        };

        for (const tab of TABS) {
            const active = root._diag.tab === tab.id;
            const node = el('button', `gn-d-tab${active ? ' active' : ''}`);
            node.type = 'button';
            node.setAttribute('role', 'tab');
            node.setAttribute('aria-selected', String(active));
            node.tabIndex = active ? 0 : -1;
            const icon = el('span', 'gn-d-tab-icon');
            renderIconValue(icon, tab.icon, { size: 17 });
            node.appendChild(icon);
            node.appendChild(el('span', null, tab.label));
            if (counts[tab.id]) node.appendChild(el('span', 'gn-d-tab-count', counts[tab.id]));

            node.onclick = () => {
                root._diag.tab = tab.id;
                this.render(root);
            };
            node.onkeydown = (event) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                const buttons = [...strip.querySelectorAll('[role="tab"]')];
                const index = buttons.indexOf(node);
                const next = event.key === 'Home' ? 0
                    : event.key === 'End' ? buttons.length - 1
                        : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
                buttons[next]?.click();
                queueMicrotask(() => root.querySelector('[role="tab"][aria-selected="true"]')?.focus());
            };
            strip.appendChild(node);
        }

        return strip;
    }

    _buildFooter(snapshot) {
        const footer = el('div', 'gn-d-footer');
        footer.appendChild(button('Retry now', 'gn-widget-btn primary', () => {
            if (this.net.retryConnection() === false) {
                this.grid.modules.get('core.ui')?.api?.showNotification?.(
                    'The connection is already active', 2000
                );
            }
        }));
        footer.appendChild(button('Copy report', 'gn-widget-btn', () => this.copyReport()));
        footer.appendChild(button('Export JSON', 'gn-widget-btn', () => this.panel.exportDiagnostics()));
        footer.appendChild(button('Full report…', 'gn-widget-btn', () => this.panel.exportDiagnostics(true)));
        return footer;
    }

    // --- Overview ---

    _renderOverview(pane, snapshot) {
        const { connection, latency, clock } = snapshot;
        const tone = statusTone(connection);

        const hero = el('div', 'gn-d-hero');
        const heroTop = el('div', 'gn-d-hero-top');
        const dot = el('div', 'gn-d-hero-dot');
        dot.style.background = tone.color;
        dot.style.boxShadow = `0 0 16px ${tone.color}`;
        heroTop.appendChild(dot);
        const heroText = el('div');
        heroText.appendChild(el('div', 'gn-d-hero-state', tone.label));
        heroText.appendChild(el('div', 'gn-d-hero-endpoint', connection.url || 'No endpoint resolved'));
        heroTop.appendChild(heroText);
        hero.appendChild(heroTop);

        const chips = el('div', 'gn-d-chip-row');
        chips.appendChild(el('span', 'gn-d-chip', `Socket ${connection.readyStateLabel}`));
        chips.appendChild(el('span', 'gn-d-chip', connection.discoverable ? 'Discoverable' : 'Hidden'));
        if (connection.online === false) chips.appendChild(el('span', 'gn-d-chip bad', 'Browser offline'));
        if (connection.clientId) chips.appendChild(el('span', 'gn-d-chip', `ID ${connection.clientId}`));
        hero.appendChild(chips);
        pane.appendChild(hero);

        const grid = el('div', 'gn-d-grid');
        grid.appendChild(card('Latency', formatMs(latency.last), `median ${formatMs(latency.median)}`));
        grid.appendChild(card('Jitter', formatMs(latency.jitterMs), `over ${latency.count} probe(s)`));
        grid.appendChild(card('Packet loss', `${latency.packetLoss ?? 0}%`,
            `${latency.probesLost ?? 0} of ${latency.probesSent ?? 0} lost`));
        grid.appendChild(card('Peers', `${connection.peerCount ?? 0}`,
            `${connection.verifiedPeerCount ?? 0} verified`));
        const uptime = card('Uptime',
            connection.uptimeMs === null ? 'offline' : formatDuration(connection.uptimeMs),
            `${connection.sessionCount ?? 0} session(s)`);
        uptime.querySelector('.gn-d-value').classList.add('gn-tick-uptime');
        grid.appendChild(uptime);
        // The attempt counter resets once a connection succeeds, so the drop
        // timestamp is what tells you the link flapped at all.
        grid.appendChild(card('Reconnects', `${connection.reconnectAttempts ?? 0}`,
            connection.lastDisconnect
                ? `last drop ${formatTimeAgo(connection.lastDisconnect)}`
                : 'no drops'));
        pane.appendChild(grid);

        const spark = section('Latency history', `${latency.history.length} probe(s)`);
        spark.appendChild(this._buildSparkline(latency));
        pane.appendChild(spark);

        const checks = section('Health checks');
        const list = el('div', 'gn-d-checks');
        for (const check of buildHealthChecks(snapshot)) {
            const row = el('div', `gn-d-check ${check.state}`);
            row.appendChild(el('span', 'gn-d-check-mark', checkGlyph(check.state)));
            const body = el('div', 'gn-d-check-body');
            body.appendChild(el('div', 'gn-d-check-label', check.label));
            body.appendChild(el('div', 'gn-d-check-detail', check.detail || '--'));
            row.appendChild(body);
            list.appendChild(row);
        }
        checks.appendChild(list);
        pane.appendChild(checks);

        if (connection.lastError) {
            const error = section('Last error');
            error.appendChild(el('div', 'gn-d-error', connection.lastError));
            pane.appendChild(error);
        }

        // Referenced so an unsynchronized clock is visible without leaving
        // the Overview pane.
        if (!clock.synchronized && connection.readyState === 1) {
            pane.appendChild(el('div', 'gn-d-note',
                'The server clock is not synchronized yet. Shared playback and timestamps use the local clock until probes settle.'));
        }
    }

    _buildSparkline(latency) {
        const wrap = el('div', 'gn-d-spark');
        const { path, area, gaps, min, max } = buildSparkline(latency.history);

        if (!path) {
            wrap.appendChild(emptyState('Waiting for the first latency probe...'));
            return wrap;
        }

        const marks = gaps.map((x) =>
            `<line x1="${x}" y1="4" x2="${x}" y2="${SPARK_HEIGHT - 4}" stroke="#ef4444" stroke-width="1.5" stroke-dasharray="2 2" opacity="0.7" />`
        ).join('');

        // Machine-generated numeric geometry only — no wire data reaches this
        // markup.
        wrap.innerHTML = `
            <svg class="gn-d-spark-svg" viewBox="0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}"
                 preserveAspectRatio="none" aria-hidden="true">
                <defs>
                    <linearGradient id="gn-spark-fill" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stop-color="#818cf8" stop-opacity="0.35" />
                        <stop offset="100%" stop-color="#818cf8" stop-opacity="0" />
                    </linearGradient>
                </defs>
                <path d="${area}" fill="url(#gn-spark-fill)" />
                <path d="${path}" fill="none" stroke="#818cf8" stroke-width="1.75"
                      stroke-linejoin="round" stroke-linecap="round" />
                ${marks}
            </svg>
        `;

        const legend = el('div', 'gn-d-spark-legend');
        legend.appendChild(el('span', null, `min ${formatMs(min)}`));
        legend.appendChild(el('span', null, `max ${formatMs(max)}`));
        legend.appendChild(el('span', null, gaps.length ? `${gaps.length} lost probe(s)` : 'no lost probes'));
        wrap.appendChild(legend);
        return wrap;
    }

    // --- Link ---

    _renderLink(pane, snapshot) {
        const { latency, connection } = snapshot;

        const spark = section('Latency history', `${latency.history.length} probe(s) retained`);
        spark.appendChild(this._buildSparkline(latency));
        pane.appendChild(spark);

        const grid = el('div', 'gn-d-grid');
        grid.appendChild(card('Last', formatMs(latency.last)));
        grid.appendChild(card('Median', formatMs(latency.median)));
        grid.appendChild(card('Average', formatMs(latency.avg)));
        grid.appendChild(card('p95', formatMs(latency.p95)));
        grid.appendChild(card('Min', formatMs(latency.min)));
        grid.appendChild(card('Max', formatMs(latency.max)));
        pane.appendChild(grid);

        const probes = section('Probes', 'Round-trip echo against the server');
        probes.appendChild(rows([
            ['Sent', `${latency.probesSent ?? 0}`],
            ['Lost', `${latency.probesLost ?? 0}`, latency.probesLost ? 'warn' : ''],
            ['In flight', `${latency.probesInflight ?? 0}`],
            ['Packet loss', `${latency.packetLoss ?? 0}%`,
                (latency.packetLoss ?? 0) > HEALTH_THRESHOLDS.packetLoss ? 'warn' : 'good'],
            ['Jitter', formatMs(latency.jitterMs),
                (latency.jitterMs ?? 0) > HEALTH_THRESHOLDS.jitterMs ? 'warn' : 'good'],
            ['Interval', formatMs(latency.intervalMs)],
            ['Timeout', formatMs(latency.timeoutMs)]
        ]));
        const actions = el('div', 'gn-d-actions');
        actions.appendChild(button('Probe now', 'gn-widget-btn', () => {
            const ui = this.grid.modules.get('core.ui')?.api;
            if (this.net.probeNow()) ui?.showNotification?.('Latency probe sent', 1500);
            else ui?.showNotification?.('The socket is not open', 2000);
        }));
        probes.appendChild(actions);
        pane.appendChild(probes);

        const link = section('Connection', 'Resolved endpoint and socket state');
        link.appendChild(rows([
            ['Endpoint', connection.url || '--'],
            ['Protocol', connection.protocol || '--'],
            ['Host', connection.host || '--'],
            ['Port', connection.port === null ? '--' : `${connection.port}`],
            ['Socket', connection.readyStateLabel],
            ['Send buffer', formatBytes(connection.bufferedBytes)],
            ['Client ID', connection.clientId || 'unassigned'],
            ['Sessions', `${connection.sessionCount ?? 0}`],
            ['Reconnect attempts', `${connection.reconnectAttempts ?? 0}`],
            ['Backoff', formatMs(connection.reconnectDelayMs)],
            ['Last disconnect', connection.lastDisconnect ? formatTimeAgo(connection.lastDisconnect) : 'never']
        ]));
        pane.appendChild(link);

        pane.appendChild(el('div', 'gn-d-note',
            `The link is graded unstable above ${HEALTH_THRESHOLDS.latencyMs} ms latency, `
            + `${HEALTH_THRESHOLDS.jitterMs} ms jitter, or ${HEALTH_THRESHOLDS.packetLoss}% packet loss.`));
    }

    // --- Peers ---

    _renderPeers(pane, snapshot) {
        const { connection } = snapshot;

        const grid = el('div', 'gn-d-grid');
        grid.appendChild(card('Connected', `${connection.peerCount ?? 0}`));
        grid.appendChild(card('Verified', `${connection.verifiedPeerCount ?? 0}`, 'signature checked'));
        grid.appendChild(card('Blocked', `${connection.blockedPeerCount ?? 0}`));
        grid.appendChild(card('Recent', `${connection.recentCount ?? 0}`));
        pane.appendChild(grid);

        const connected = section('Connected peers', 'Right-click a peer for the full menu');
        const list = el('div', 'gn-d-peer-list');
        if (!this.net.peers.length) {
            list.appendChild(emptyState('No peers on this server right now.'));
        } else {
            for (const peer of this.net.peers) list.appendChild(this._buildPeerRow(peer));
        }
        connected.appendChild(list);
        pane.appendChild(connected);

        const blocked = this.net.getBlockedPeers();
        if (blocked.length) {
            const blockedSection = section('Blocked', 'Ignored on every server');
            const blockedList = el('div', 'gn-d-peer-list');
            for (const key of blocked) {
                const row = el('div', 'gn-d-peer');
                const info = el('div', 'gn-d-peer-info');
                info.appendChild(el('div', 'gn-d-peer-name', `${String(key).slice(0, 16)}…`));
                info.appendChild(el('div', 'gn-d-peer-meta', 'blocked identity'));
                row.appendChild(info);
                row.appendChild(button('Unblock', 'gn-ping-btn', () => {
                    this.net.unblockPeer(key);
                    this.grid.modules.get('core.users')?.api?.unblockUser?.(key);
                    this.renderAll();
                }));
                blockedList.appendChild(row);
            }
            blockedSection.appendChild(blockedList);
            pane.appendChild(blockedSection);
        }

        const recent = this.net.getRecentConnections?.() || [];
        if (recent.length) {
            const recentSection = section('Recent connections', `${recent.length} remembered`);
            const recentList = el('div', 'gn-d-peer-list');
            for (const entry of recent.slice(0, 12)) {
                const row = el('div', 'gn-d-peer');
                const info = el('div', 'gn-d-peer-info');
                info.appendChild(el('div', 'gn-d-peer-name', entry.name || 'Unknown'));
                info.appendChild(el('div', 'gn-d-peer-meta', `last seen ${formatTimeAgo(entry.lastSeen)}`));
                row.appendChild(info);
                row.addEventListener('contextmenu', (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    this.panel.showPeerContextMenu(event.clientX, event.clientY, entry);
                });
                recentList.appendChild(row);
            }
            recentSection.appendChild(recentList);
            pane.appendChild(recentSection);
        }
    }

    _buildPeerRow(peer) {
        const row = el('div', 'gn-d-peer');
        row.style.cursor = 'context-menu';

        const info = el('div', 'gn-d-peer-info');
        info.appendChild(el('div', 'gn-d-peer-name', peer.name || 'Unknown user'));

        const meta = [];
        if (peer.id) meta.push(`id ${String(peer.id).slice(0, 8)}`);
        if (peer.publicKey) meta.push(`key ${String(peer.publicKey).slice(0, 8)}`);
        info.appendChild(el('div', 'gn-d-peer-meta', meta.join(' · ') || 'no identity advertised'));

        const quality = this.net.peerQuality.get(peer.id);
        const badges = el('div', 'gn-d-peer-badges');
        if (peer.publicKey && this.net.isPeerVerified(peer.publicKey)) {
            badges.appendChild(el('span', 'gn-d-badge good', 'verified'));
        }
        if (quality?.quality) {
            badges.appendChild(el('span', `gn-d-badge ${quality.quality === 'good' ? 'good'
                : quality.quality === 'poor' ? 'bad' : 'warn'}`, `voice ${quality.quality}`));
        }
        for (const [key, value] of Object.entries(quality?.metrics || {})) {
            if (!Number.isFinite(value)) continue;
            badges.appendChild(el('span', 'gn-d-badge', `${key} ${Math.round(value)}`));
        }
        if (badges.childElementCount) info.appendChild(badges);

        row.appendChild(info);

        const actions = el('div', 'gn-d-peer-actions');
        actions.appendChild(button('Ping', 'gn-ping-btn', (event) => {
            event.stopPropagation();
            this.net._pingPeer(peer);
        }));
        if (quality) actions.appendChild(this.panel.renderQualityBadge(quality.quality));
        row.appendChild(actions);

        row.addEventListener('contextmenu', (event) => {
            event.preventDefault();
            event.stopPropagation();
            this.panel.showPeerContextMenu(event.clientX, event.clientY, peer);
        });

        return row;
    }

    // --- Traffic ---

    _renderTraffic(pane, snapshot) {
        const { traffic } = snapshot;
        const elapsed = traffic.elapsedMs;

        const grid = el('div', 'gn-d-grid');
        grid.appendChild(card('Sent', `${traffic.sent.messages}`,
            `${formatBytes(traffic.sent.bytes)} · ${formatRate(traffic.sent.messages, elapsed, '/s')}`));
        grid.appendChild(card('Received', `${traffic.received.messages}`,
            `${formatBytes(traffic.received.bytes)} · ${formatRate(traffic.received.messages, elapsed, '/s')}`));
        grid.appendChild(card('Upstream', formatRate(traffic.sent.bytes, elapsed, 'B/s'),
            `${formatBytes(traffic.sent.bytes)} total`));
        grid.appendChild(card('Downstream', formatRate(traffic.received.bytes, elapsed, 'B/s'),
            `${formatBytes(traffic.received.bytes)} total`));
        pane.appendChild(grid);

        pane.appendChild(this._buildTrafficTable('Sent by type', traffic.sent));
        pane.appendChild(this._buildTrafficTable('Received by type', traffic.received));

        const actions = el('div', 'gn-d-actions');
        actions.appendChild(button('Reset counters', 'gn-widget-btn', () => {
            this.net.resetTraffic();
            this.renderAll();
        }));
        pane.appendChild(actions);

        pane.appendChild(el('div', 'gn-d-note',
            `Counting since ${new Date(traffic.since).toLocaleTimeString()} (${formatDuration(elapsed)}). `
            + 'Sizes are WebSocket frame payloads; voice media travels over WebRTC and is not counted here.'));
    }

    _buildTrafficTable(title, bucket) {
        const node = section(title, `${bucket.types.length} type(s)`);
        if (!bucket.types.length) {
            node.appendChild(emptyState('No frames counted yet.'));
            return node;
        }

        const table = el('div', 'gn-d-bars');
        const peak = Math.max(...bucket.types.map((entry) => entry.bytes), 1);
        for (const entry of bucket.types.slice(0, 15)) {
            const row = el('div', 'gn-d-bar-row');
            const head = el('div', 'gn-d-bar-head');
            head.appendChild(el('span', 'gn-d-bar-name', entry.type));
            head.appendChild(el('span', 'gn-d-bar-value',
                `${entry.messages} · ${formatBytes(entry.bytes)}`));
            row.appendChild(head);

            const track = el('div', 'gn-d-bar-track');
            const fill = el('div', 'gn-d-bar-fill');
            fill.style.width = `${Math.max(2, Math.round((entry.bytes / peak) * 100))}%`;
            track.appendChild(fill);
            row.appendChild(track);
            table.appendChild(row);
        }
        node.appendChild(table);
        return node;
    }

    // --- Clock ---

    _renderClock(pane, snapshot) {
        const { clock } = snapshot;

        const grid = el('div', 'gn-d-grid');
        grid.appendChild(card('State', clock.synchronized ? 'Synced' : 'Out of sync',
            clock.synchronized ? 'shared timestamps are server-aligned' : 'falling back to the local clock'));
        grid.appendChild(card('Offset', formatMs(clock.offsetMs, { signed: true }), 'local → server'));
        grid.appendChild(card('Best RTT', formatMs(clock.rttMs), 'lowest-delay sample'));
        grid.appendChild(card('Samples', `${clock.sampleCount ?? 0}`,
            clock.lastSampleAt ? `last ${formatTimeAgo(clock.lastSampleAt)}` : 'none yet'));
        pane.appendChild(grid);

        const detail = section('Clock domain');
        detail.appendChild(rows([
            ['Clock ID', clock.clockId || 'none'],
            ['Last sample', clock.lastSampleAt ? new Date(clock.lastSampleAt).toLocaleTimeString() : '--'],
            ['Local time', new Date().toLocaleTimeString()],
            ['Server time', clock.synchronized
                ? new Date(Date.now() + (clock.offsetMs || 0)).toLocaleTimeString()
                : 'unknown']
        ]));
        pane.appendChild(detail);

        const samples = [...(this.net.clockSamples || [])].reverse().slice(0, 12);
        const sampleSection = section('Recent samples', `${this.net.clockSamples?.length || 0} retained`);
        if (!samples.length) {
            sampleSection.appendChild(emptyState('No clock samples yet.'));
        } else {
            const table = el('div', 'gn-d-rows');
            const header = el('div', 'gn-d-row header');
            header.appendChild(el('span', 'gn-d-row-label', 'Received'));
            header.appendChild(el('span', 'gn-d-row-value', 'rtt · offset · server'));
            table.appendChild(header);
            for (const sample of samples) {
                const row = el('div', 'gn-d-row');
                row.appendChild(el('span', 'gn-d-row-label',
                    Number.isFinite(sample.receivedAt)
                        ? new Date(sample.receivedAt).toLocaleTimeString()
                        : '--'));
                row.appendChild(el('span', 'gn-d-row-value',
                    `${formatMs(sample.rttMs)} · ${formatMs(sample.offsetMs, { signed: true })}`
                    + ` · ${formatMs(sample.serverProcessingMs)}`));
                table.appendChild(row);
            }
            sampleSection.appendChild(table);
        }
        pane.appendChild(sampleSection);

        pane.appendChild(el('div', 'gn-d-note',
            'Offsets come from the latency probe exchange, NTP style: the lowest-delay sample wins because it '
            + 'carries the least asymmetric network time. Samples from a different server lifetime are never blended.'));
    }

    // --- Events ---

    _renderEvents(pane, root, snapshot) {
        const state = root._diag;

        const controls = el('div', 'gn-d-controls');
        const chips = el('div', 'gn-d-chip-row');
        for (const group of EVENT_GROUPS) {
            const chip = button(group.label,
                `gn-d-filter${state.group === group.id ? ' active' : ''}`,
                () => {
                    state.group = group.id;
                    if (root._paramsRef) root._paramsRef.group = group.id;
                    this.render(root);
                });
            chips.appendChild(chip);
        }
        controls.appendChild(chips);

        const search = el('input', 'gn-d-search');
        search.type = 'search';
        search.placeholder = 'Filter events...';
        search.value = state.query;
        search.oninput = () => {
            state.query = search.value;
            this._renderEventList(root, snapshot);
        };
        controls.appendChild(search);
        pane.appendChild(controls);

        const list = el('div', 'gn-log-list');
        pane.appendChild(list);
        this._renderEventList(root, snapshot);

        const actions = el('div', 'gn-d-actions');
        actions.appendChild(button('Clear log', 'gn-widget-btn', () => {
            this.net.clearDiagnosticsLog();
            this.renderAll();
        }));
        actions.appendChild(button('Export JSON', 'gn-widget-btn', () => this.panel.exportDiagnostics()));
        pane.appendChild(actions);
    }

    // Rebuilds only the log rows, so typing in the filter box keeps focus.
    _renderEventList(root, snapshot = this.snapshot()) {
        const list = root.querySelector('.gn-log-list');
        if (!list) return;

        const state = root._diag;
        const matches = filterDiagnosticEvents(snapshot.log, state);
        list.innerHTML = '';

        if (!matches.length) {
            list.appendChild(emptyState(snapshot.log.length
                ? 'No events match this filter.'
                : 'No network events recorded yet.'));
            return;
        }

        for (const { info } of matches.slice(0, 120)) {
            const item = el('div', `gn-log-item ${info.severity}`);
            const meta = el('div', 'gn-log-meta');
            meta.appendChild(el('span', null, info.timestamp
                ? new Date(info.timestamp).toLocaleTimeString()
                : '--'));
            meta.appendChild(el('span', 'gn-log-type', info.label));
            item.appendChild(meta);
            item.appendChild(el('div', 'gn-log-message', info.detail));
            list.appendChild(item);
        }

        if (matches.length > 120) {
            list.appendChild(el('div', 'gn-d-note', `${matches.length - 120} older matching event(s) not shown.`));
        }
    }

    // --- Actions ---

    async copyReport() {
        const safe = redactedDiagnostics(this.snapshot());
        const report = [
            'Grid network diagnostics (redacted)',
            'Peers ' + (safe.connection.peerCount ?? 0),
            'Latency ' + formatMs(safe.latency.last),
            'Jitter ' + formatMs(safe.latency.jitterMs),
            'Loss ' + (safe.latency.packetLoss ?? 0) + '%',
            'Clock offset ' + formatMs(safe.clock.offsetMs),
            'Sent ' + formatBytes(safe.traffic.sent.bytes),
            'Received ' + formatBytes(safe.traffic.received.bytes)
        ].join('\n');
        const ui = this.grid.modules.get('core.ui')?.api;
        try {
            await navigator.clipboard.writeText(report);
            ui?.showNotification?.('Diagnostics report copied', 2000);
        } catch (error) {
            console.warn('[Network] Clipboard unavailable:', error);
            ui?.showNotification?.('Could not copy — use Export JSON', 2500);
        }
    }
}

function statusTone(connection = {}) {
    const { status, health } = connection;
    if (status === 'disconnected') return { color: '#ff5252', label: 'Disconnected' };
    if (status === 'connecting') return { color: '#ffb300', label: 'Connecting' };
    if (status === 'reconnecting') return { color: '#ffb300', label: 'Reconnecting' };
    if (status === 'unstable' || health === 'unstable') return { color: '#ffb300', label: 'Unstable' };
    if (health === 'good' && status === 'connected') return { color: '#00e676', label: 'Connected' };
    return { color: '#9ca3af', label: status ? status.charAt(0).toUpperCase() + status.slice(1) : 'Unknown' };
}

function checkGlyph(state) {
    return state === 'good' ? '✓' : state === 'warn' ? '!' : state === 'bad' ? '✕' : '–';
}

export const NETWORK_DIAGNOSTICS_STYLES = `
    .gn-diag-root {
        display: flex;
        flex-direction: column;
        gap: 10px;
        height: 100%;
        min-height: 0;
        color: #fff;
        font-family: 'Inter', system-ui, sans-serif;
    }

    .gn-d-summary {
        display: flex;
        align-items: center;
        gap: 8px;
        flex: 0 0 auto;
        flex-wrap: wrap;
        padding: 9px 12px;
        border-radius: 12px;
        border: 1px solid rgba(255, 255, 255, 0.08);
        background: linear-gradient(135deg, rgba(99, 102, 241, 0.16), rgba(255, 255, 255, 0.03));
    }
    .gn-d-summary-dot { width: 9px; height: 9px; border-radius: 50%; flex: 0 0 auto; }
    .gn-d-summary-state { font-size: 13px; font-weight: 700; }
    .gn-d-summary-sep { color: rgba(255, 255, 255, 0.2); }
    .gn-d-summary-item { font-size: 11px; color: rgba(255, 255, 255, 0.55); }
    .gn-d-summary-item strong { color: #fff; font-weight: 600; }
    .gn-d-summary-retry {
        font-size: 11px;
        font-weight: 600;
        color: #fbbf24;
    }

    .gn-d-tabs {
        display: flex;
        gap: 3px;
        flex: 0 0 auto;
        overflow-x: auto;
        scrollbar-width: none;
        padding-bottom: 6px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.1);
    }
    .gn-d-tabs::-webkit-scrollbar { display: none; }
    .gn-d-tab {
        appearance: none;
        display: flex;
        align-items: center;
        gap: 6px;
        flex: 0 0 auto;
        border: 0;
        background: transparent;
        color: rgba(255, 255, 255, 0.55);
        font: 600 12px/1 'Inter', system-ui, sans-serif;
        padding: 6px 10px;
        border-radius: 7px;
        cursor: pointer;
        white-space: nowrap;
        transition: background 0.15s ease, color 0.15s ease;
    }
    .gn-d-tab:hover { background: rgba(255, 255, 255, 0.08); color: #fff; }
    .gn-d-tab.active { background: rgba(99, 102, 241, 0.25); color: #c7d2fe; }
    .gn-d-tab-icon { font-size: 12px; }
    .gn-d-tab-count {
        min-width: 16px;
        padding: 1px 5px;
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.12);
        font-size: 10px;
        font-weight: 700;
        text-align: center;
    }

    .gn-d-pane {
        display: flex;
        flex-direction: column;
        gap: 14px;
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        padding-right: 4px;
        scrollbar-width: thin;
        scrollbar-color: rgba(255, 255, 255, 0.15) transparent;
    }
    .gn-d-pane::-webkit-scrollbar { width: 6px; }
    .gn-d-pane::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.15); border-radius: 3px; }

    .gn-d-hero {
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding: 14px;
        border-radius: 14px;
        border: 1px solid rgba(255, 255, 255, 0.08);
        background: radial-gradient(120% 140% at 0% 0%, rgba(99, 102, 241, 0.22), rgba(255, 255, 255, 0.02));
    }
    .gn-d-hero-top { display: flex; align-items: center; gap: 12px; }
    .gn-d-hero-dot { width: 14px; height: 14px; border-radius: 50%; flex: 0 0 auto; }
    .gn-d-hero-state { font-size: 18px; font-weight: 700; letter-spacing: 0.2px; }
    .gn-d-hero-endpoint {
        font-size: 11px;
        color: rgba(255, 255, 255, 0.55);
        font-family: 'Monaco', ui-monospace, monospace;
        word-break: break-all;
    }

    .gn-d-chip-row { display: flex; flex-wrap: wrap; gap: 6px; }
    .gn-d-chip {
        padding: 3px 9px;
        border-radius: 999px;
        border: 1px solid rgba(255, 255, 255, 0.12);
        background: rgba(255, 255, 255, 0.05);
        font-size: 10px;
        color: rgba(255, 255, 255, 0.75);
        white-space: nowrap;
    }
    .gn-d-chip.bad { border-color: rgba(239, 68, 68, 0.4); color: #fca5a5; }

    .gn-d-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
        gap: 8px;
    }

    .gn-d-card {
        background: rgba(255, 255, 255, 0.03);
        border: 1px solid rgba(255, 255, 255, 0.07);
        border-radius: 12px;
        padding: 10px 12px;
        color: #fff;
        min-width: 0;
    }
    .gn-d-label {
        font-size: 10px;
        text-transform: uppercase;
        letter-spacing: 0.6px;
        color: rgba(255, 255, 255, 0.45);
    }
    .gn-d-value {
        font-size: 19px;
        font-weight: 700;
        margin-top: 2px;
        overflow-wrap: break-word;
    }
    .gn-d-sub { font-size: 10px; color: rgba(255, 255, 255, 0.45); margin-top: 2px; }

    .gn-d-section { display: flex; flex-direction: column; gap: 8px; }
    .gn-d-section-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
    .gn-d-section-title {
        margin: 0;
        font-size: 11px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 1px;
        color: rgba(255, 255, 255, 0.5);
    }
    .gn-d-section-sub { font-size: 10px; color: rgba(255, 255, 255, 0.35); }

    .gn-d-spark {
        border: 1px solid rgba(255, 255, 255, 0.07);
        border-radius: 12px;
        background: rgba(255, 255, 255, 0.03);
        padding: 8px 10px;
    }
    .gn-d-spark-svg { display: block; width: 100%; height: 64px; }
    .gn-d-spark-legend {
        display: flex;
        justify-content: space-between;
        gap: 8px;
        margin-top: 6px;
        font-size: 10px;
        color: rgba(255, 255, 255, 0.45);
    }

    .gn-d-checks { display: flex; flex-direction: column; gap: 6px; }
    .gn-d-check {
        display: flex;
        align-items: flex-start;
        gap: 10px;
        padding: 8px 10px;
        border-radius: 10px;
        border: 1px solid rgba(255, 255, 255, 0.06);
        background: rgba(255, 255, 255, 0.025);
    }
    .gn-d-check-mark {
        width: 18px;
        height: 18px;
        flex: 0 0 auto;
        display: grid;
        place-items: center;
        border-radius: 50%;
        font-size: 11px;
        font-weight: 700;
        background: rgba(255, 255, 255, 0.1);
        color: rgba(255, 255, 255, 0.7);
    }
    .gn-d-check.good .gn-d-check-mark { background: rgba(34, 197, 94, 0.18); color: #4ade80; }
    .gn-d-check.warn .gn-d-check-mark { background: rgba(245, 158, 11, 0.18); color: #fbbf24; }
    .gn-d-check.bad .gn-d-check-mark { background: rgba(239, 68, 68, 0.18); color: #f87171; }
    .gn-d-check-body { min-width: 0; }
    .gn-d-check-label { font-size: 12px; font-weight: 600; }
    .gn-d-check-detail { font-size: 11px; color: rgba(255, 255, 255, 0.5); overflow-wrap: anywhere; }

    .gn-d-rows {
        display: flex;
        flex-direction: column;
        border: 1px solid rgba(255, 255, 255, 0.07);
        border-radius: 12px;
        overflow: hidden;
    }
    .gn-d-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 7px 11px;
        font-size: 12px;
        background: rgba(255, 255, 255, 0.02);
    }
    .gn-d-row + .gn-d-row { border-top: 1px solid rgba(255, 255, 255, 0.05); }
    .gn-d-row.header { background: rgba(255, 255, 255, 0.05); }
    .gn-d-row.header .gn-d-row-label,
    .gn-d-row.header .gn-d-row-value {
        font-size: 10px;
        text-transform: uppercase;
        letter-spacing: 0.6px;
        color: rgba(255, 255, 255, 0.4);
    }
    .gn-d-row-label { color: rgba(255, 255, 255, 0.55); flex: 0 0 auto; }
    .gn-d-row-value {
        font-family: 'Monaco', ui-monospace, monospace;
        font-size: 11px;
        text-align: right;
        overflow-wrap: anywhere;
        min-width: 0;
    }
    .gn-d-row-value.good { color: #4ade80; }
    .gn-d-row-value.warn { color: #fbbf24; }
    .gn-d-row-value.bad { color: #f87171; }

    .gn-d-peer-list { display: flex; flex-direction: column; gap: 6px; }
    .gn-d-peer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 9px 11px;
        border-radius: 11px;
        border: 1px solid rgba(255, 255, 255, 0.06);
        background: rgba(255, 255, 255, 0.03);
        transition: background 0.15s ease, border-color 0.15s ease;
    }
    .gn-d-peer:hover { background: rgba(255, 255, 255, 0.07); border-color: rgba(255, 255, 255, 0.14); }
    .gn-d-peer-info { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
    .gn-d-peer-name { font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
    .gn-d-peer-meta {
        font-size: 10px;
        color: rgba(255, 255, 255, 0.4);
        font-family: 'Monaco', ui-monospace, monospace;
        overflow-wrap: anywhere;
    }
    .gn-d-peer-badges { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 2px; }
    .gn-d-badge {
        padding: 1px 7px;
        border-radius: 999px;
        font-size: 9px;
        font-weight: 600;
        background: rgba(255, 255, 255, 0.08);
        color: rgba(255, 255, 255, 0.65);
    }
    .gn-d-badge.good { background: rgba(34, 197, 94, 0.18); color: #4ade80; }
    .gn-d-badge.warn { background: rgba(245, 158, 11, 0.18); color: #fbbf24; }
    .gn-d-badge.bad { background: rgba(239, 68, 68, 0.18); color: #f87171; }
    .gn-d-peer-actions { display: flex; align-items: center; gap: 8px; flex: 0 0 auto; }

    .gn-d-bars { display: flex; flex-direction: column; gap: 8px; }
    .gn-d-bar-row { display: flex; flex-direction: column; gap: 4px; }
    .gn-d-bar-head { display: flex; justify-content: space-between; gap: 10px; font-size: 11px; }
    .gn-d-bar-name {
        font-family: 'Monaco', ui-monospace, monospace;
        color: rgba(255, 255, 255, 0.8);
        overflow-wrap: anywhere;
    }
    .gn-d-bar-value { color: rgba(255, 255, 255, 0.45); white-space: nowrap; }
    .gn-d-bar-track {
        height: 5px;
        border-radius: 3px;
        background: rgba(255, 255, 255, 0.06);
        overflow: hidden;
    }
    .gn-d-bar-fill {
        height: 100%;
        border-radius: 3px;
        background: linear-gradient(90deg, #6366f1, #a78bfa);
    }

    .gn-d-controls { display: flex; flex-direction: column; gap: 8px; }
    .gn-d-filter {
        appearance: none;
        border: 1px solid rgba(255, 255, 255, 0.1);
        background: rgba(255, 255, 255, 0.04);
        color: rgba(255, 255, 255, 0.6);
        font: 600 10px/1 'Inter', system-ui, sans-serif;
        padding: 5px 10px;
        border-radius: 999px;
        cursor: pointer;
    }
    .gn-d-filter:hover { background: rgba(255, 255, 255, 0.09); color: #fff; }
    .gn-d-filter.active {
        background: rgba(99, 102, 241, 0.25);
        border-color: rgba(99, 102, 241, 0.5);
        color: #c7d2fe;
    }
    .gn-d-search {
        width: 100%;
        box-sizing: border-box;
        padding: 7px 10px;
        border-radius: 9px;
        border: 1px solid rgba(255, 255, 255, 0.1);
        background: rgba(0, 0, 0, 0.25);
        color: #fff;
        font: 400 12px 'Inter', system-ui, sans-serif;
        outline: none;
    }
    .gn-d-search:focus { border-color: rgba(99, 102, 241, 0.6); }

    .gn-d-actions { display: flex; gap: 8px; flex-wrap: wrap; }

    .gn-d-footer {
        display: flex;
        gap: 8px;
        flex: 0 0 auto;
        flex-wrap: wrap;
        padding-top: 8px;
        border-top: 1px solid rgba(255, 255, 255, 0.08);
    }

    .gn-d-note {
        font-size: 10px;
        line-height: 1.5;
        color: rgba(255, 255, 255, 0.4);
    }

    .gn-d-error {
        font-size: 11px;
        color: #fca5a5;
        background: rgba(239, 68, 68, 0.1);
        border: 1px solid rgba(239, 68, 68, 0.25);
        border-radius: 10px;
        padding: 8px 10px;
        overflow-wrap: anywhere;
    }

    .gn-log-list {
        display: flex;
        flex-direction: column;
        gap: 6px;
    }

    .gn-log-item {
        background: rgba(255, 255, 255, 0.03);
        border: 1px solid rgba(255, 255, 255, 0.05);
        border-left: 3px solid rgba(255, 255, 255, 0.15);
        border-radius: 9px;
        padding: 8px 10px;
    }
    .gn-log-item.good { border-left-color: #22c55e; }
    .gn-log-item.warn { border-left-color: #f59e0b; }
    .gn-log-item.bad { border-left-color: #ef4444; }
    .gn-log-item.info { border-left-color: #6366f1; }

    .gn-log-meta {
        display: flex;
        justify-content: space-between;
        gap: 8px;
        font-size: 10px;
        color: rgba(255, 255, 255, 0.45);
    }
    .gn-log-type { font-weight: 600; color: rgba(255, 255, 255, 0.6); }
    .gn-log-message { margin-top: 3px; font-size: 12px; color: #fff; overflow-wrap: anywhere; }
`;
