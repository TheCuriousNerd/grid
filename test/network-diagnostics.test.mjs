// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    DIAGNOSTICS_LIMITS,
    NetworkManager,
    describeReadyState,
    measurePayloadBytes,
    summarizeLatencySamples
} from '../src/modules/core/network/NetworkManager.js';
import {
    HEALTH_THRESHOLDS,
    buildDiagnosticsReport,
    buildHealthChecks,
    buildSparkline,
    describeDiagnosticEvent,
    filterDiagnosticEvents,
    formatBytes,
    formatDuration,
    formatMs,
    formatRate,
    listDiagnosticsTabs,
    normalizeDiagnosticsTab
} from '../src/modules/core/ui/NetworkDiagnosticsWindow.js';

// NetworkManager's constructor only touches the grid handle, so the counters
// and getters can be exercised without a socket or a DOM.
function manager() {
    const instance = new NetworkManager({ modules: { get: () => null, on: () => {} } });
    instance._renderDiagnostics = () => {};
    instance._renderPeerList = () => {};
    instance._updateStatusWidget = () => {};
    return instance;
}

test('LAN diagnostics refresh uses the selected server and ignores completion after unload', async (t) => {
    const net = manager();
    net.connectionEndpoint = { url: 'ws://localhost:54321/?profile=test', protocol: 'ws' };
    let finish;
    t.mock.method(globalThis, 'fetch', (url, options) => {
        assert.equal(url.href, 'http://localhost:54321/api/network/discovery');
        assert.ok(options.signal);
        return new Promise(resolve => { finish = resolve; });
    });
    const checking = net._refreshLanDiscovery();
    await net._refreshLanDiscovery(); // overlapping checks are coalesced
    net._destroyed = true;
    net._lanCheckController.abort();
    finish({ ok: true, json: async () => ({ state: 'access-failed', platform: 'darwin' }) });
    await checking;
    assert.equal(net.lanDiscovery, null);
    assert.equal(net._lanCheckController, null);
});

test('LAN checks refresh empty-state guidance without rebuilding a populated roster', async (t) => {
    const net = manager();
    net.connectionEndpoint = { url: 'ws://localhost:54321', protocol: 'ws' };
    let renders = 0;
    net._renderPeerList = () => renders++;
    let status = { state: 'access-failed', platform: 'darwin' };
    t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => status }));
    await net._refreshLanDiscovery();
    assert.equal(net.lanDiscovery.state, 'access-failed');
    assert.equal(renders, 1);
    status = { state: 'connected', platform: 'darwin' };
    net.peers = [{ id: 'friend' }];
    await net._refreshLanDiscovery();
    assert.equal(net.lanDiscovery.state, 'connected');
    assert.equal(renders, 1, 'a diagnostic poll must leave peer buttons and their focus intact');
});

test('payload sizes count UTF-8 bytes and short-circuit above the scan limit', () => {
    assert.equal(measurePayloadBytes('abc'), 3);
    assert.equal(measurePayloadBytes('é'), 2); // two-byte code point
    assert.equal(measurePayloadBytes('☃'), 3); // three-byte code point
    assert.equal(measurePayloadBytes('😀'), 4); // surrogate pair, one code point
    assert.equal(measurePayloadBytes(null), 0);
    assert.equal(measurePayloadBytes({ byteLength: 42 }), 42);

    const huge = 'a'.repeat(DIAGNOSTICS_LIMITS.exactSizeScan + 10);
    assert.equal(measurePayloadBytes(huge), huge.length);
});

test('traffic counters split by direction and message type', () => {
    const net = manager();
    net._recordTraffic('sent', 'broadcast', 100);
    net._recordTraffic('sent', 'broadcast', 50);
    net._recordTraffic('sent', 'latency-ping', 20);
    net._recordTraffic('received', 'welcome', 400);

    const traffic = net.getTrafficStats(net.traffic.since + 2000);
    assert.equal(traffic.sent.messages, 3);
    assert.equal(traffic.sent.bytes, 170);
    assert.equal(traffic.received.messages, 1);
    assert.equal(traffic.received.bytes, 400);
    assert.equal(traffic.elapsedMs, 2000);

    // Sorted by bytes, so the dominant type leads the table.
    assert.deepEqual(traffic.sent.types.map((entry) => entry.type), ['broadcast', 'latency-ping']);
    assert.deepEqual(traffic.sent.types[0], { type: 'broadcast', messages: 2, bytes: 150 });
});

test('an unbounded stream of wire types cannot grow the traffic table', () => {
    const net = manager();
    for (let i = 0; i < DIAGNOSTICS_LIMITS.trafficTypes + 25; i++) {
        net._recordTraffic('received', `type-${i}`, 10);
    }

    const { received } = net.getTrafficStats();
    assert.equal(received.types.length, DIAGNOSTICS_LIMITS.trafficTypes + 1); // + the 'other' bucket
    assert.equal(received.messages, DIAGNOSTICS_LIMITS.trafficTypes + 25);
    assert.equal(received.types.find((entry) => entry.type === 'other').messages, 25);

    // Long type names are truncated rather than stored verbatim.
    net._recordTraffic('sent', 'x'.repeat(200), 1);
    const [long] = net.getTrafficStats().sent.types;
    assert.ok(long.type.length <= DIAGNOSTICS_LIMITS.trafficTypeLength + 1);
});

test('latency history keeps lost probes as gaps and stays bounded', () => {
    const net = manager();
    net._recordLatencySample(10, 1);
    net._recordLatencySample(null, 2);
    net._recordLatencySample(30, 3);

    assert.deepEqual(net.latencyHistory, [
        { at: 1, ms: 10 },
        { at: 2, ms: null },
        { at: 3, ms: 30 }
    ]);

    for (let i = 0; i < DIAGNOSTICS_LIMITS.latencyHistory + 40; i++) net._recordLatencySample(i);
    assert.equal(net.latencyHistory.length, DIAGNOSTICS_LIMITS.latencyHistory);
    // Oldest entries are dropped, so the newest probe is still last.
    assert.equal(net.latencyHistory.at(-1).ms, DIAGNOSTICS_LIMITS.latencyHistory + 39);
});

test('latency summaries ignore lost probes and report order statistics', () => {
    assert.deepEqual(summarizeLatencySamples([]), {
        count: 0, min: null, max: null, avg: null, median: null, p95: null
    });

    const summary = summarizeLatencySamples([
        { ms: 30 }, { ms: null }, { ms: 10 }, { ms: 20 }, { ms: 100 }
    ]);
    assert.equal(summary.count, 4);
    assert.equal(summary.min, 10);
    assert.equal(summary.max, 100);
    assert.equal(summary.avg, 40);
    assert.equal(summary.median, 20);
    assert.equal(summary.p95, 100);

    // Raw numbers are accepted alongside history entries.
    assert.equal(summarizeLatencySamples([5, 7, 9]).median, 7);
});

test('getLatencyStats reports probe accounting alongside the summary', () => {
    const net = manager();
    net.metrics.latencyMs = 42;
    net.metrics.jitterMs = 7;
    net.metrics.packetLoss = 25;
    net.totalPings = 4;
    net.lostPings = 1;
    net._recordLatencySample(42);
    net._recordLatencySample(null);

    const stats = net.getLatencyStats();
    assert.equal(stats.last, 42);
    assert.equal(stats.count, 1);
    assert.equal(stats.probesSent, 4);
    assert.equal(stats.probesLost, 1);
    assert.equal(stats.probesInflight, 0);
    assert.equal(stats.intervalMs, net.pingFrequencyMs);
    assert.equal(stats.history.length, 2);

    // The returned history is a copy; mutating it must not touch the manager.
    stats.history[0].ms = 999;
    assert.equal(net.latencyHistory[0].ms, 42);
});

test('connection info describes the socket, endpoint, and roster', () => {
    const net = manager();
    net.connectionEndpoint = { protocol: 'ws', host: 'localhost', port: 312, url: 'ws://localhost:312' };
    net.ws = { readyState: 1, bufferedAmount: 128 };
    net.clientId = 'client-7';
    net.connectedAt = 1_000;
    net.sessionCount = 2;
    net.peers = [{ id: 'a' }, { id: 'b' }];
    net.verifiedPeers.set('key-a', true);
    net.blockedPeers.add('key-z');

    const info = net.getConnectionInfo(6_000);
    assert.equal(info.url, 'ws://localhost:312');
    assert.equal(info.port, 312);
    assert.equal(info.readyStateLabel, 'Open');
    assert.equal(info.uptimeMs, 5_000);
    assert.equal(info.sessionCount, 2);
    assert.equal(info.bufferedBytes, 128);
    assert.equal(info.peerCount, 2);
    assert.equal(info.verifiedPeerCount, 1);
    assert.equal(info.blockedPeerCount, 1);

    net.ws = null;
    net.connectedAt = null;
    const offline = net.getConnectionInfo();
    assert.equal(offline.readyStateLabel, 'No socket');
    assert.equal(offline.uptimeMs, null);
});

test('readyState labels cover every socket state', () => {
    assert.deepEqual([0, 1, 2, 3, null].map(describeReadyState),
        ['Connecting', 'Open', 'Closing', 'Closed', 'No socket']);
});

test('probeNow only samples while the socket is open', () => {
    const net = manager();
    let sent = 0;
    net._sendLatencyPing = () => { sent += 1; };

    assert.equal(net.probeNow(), false);
    net.ws = { readyState: 0 };
    assert.equal(net.probeNow(), false);
    net.ws = { readyState: 1 };
    assert.equal(net.probeNow(), true);
    assert.equal(sent, 1);
});

test('the diagnostics log is bounded and clearable', () => {
    const net = manager();
    for (let i = 0; i < DIAGNOSTICS_LIMITS.log + 30; i++) {
        net._logDiagnostic('peer-joined', { message: `peer ${i}` });
    }
    assert.equal(net.diagnosticsLog.length, DIAGNOSTICS_LIMITS.log);
    // Newest first.
    assert.match(net.diagnosticsLog[0].message, /peer 229$/);

    net.clearDiagnosticsLog();
    assert.deepEqual(net.diagnosticsLog, []);
});

test('unblocking reports whether anything changed', () => {
    const net = manager();
    net._saveBlockedPeers = () => {};
    net.blockedPeers.add('key-1');

    assert.equal(net.unblockPeer('key-1'), true);
    assert.equal(net.unblockPeer('key-1'), false);
    assert.equal(net.diagnosticsLog.length, 1);
    assert.equal(net.diagnosticsLog[0].type, 'peer-unblocked');
});

test('tab ids fall back to the overview pane', () => {
    assert.equal(normalizeDiagnosticsTab('traffic'), 'traffic');
    assert.equal(normalizeDiagnosticsTab('nonsense'), 'overview');
    assert.equal(normalizeDiagnosticsTab(undefined), 'overview');
    assert.deepEqual(listDiagnosticsTabs().map((tab) => tab.id),
        ['overview', 'link', 'peers', 'traffic', 'clock', 'events']);
});

test('formatters degrade to placeholders instead of NaN', () => {
    assert.equal(formatDuration(4_000), '4s');
    assert.equal(formatDuration(125_000), '2m 5s');
    assert.equal(formatDuration(3 * 3_600_000 + 60_000), '3h 1m');
    assert.equal(formatDuration(50 * 3_600_000), '2d 2h');
    assert.equal(formatDuration(undefined), '--');

    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(2048), '2.0 KB');
    assert.equal(formatBytes(20 * 1024 * 1024), '20 MB');
    assert.equal(formatBytes(-1), '--');

    assert.equal(formatMs(12.4), '12 ms');
    assert.equal(formatMs(12, { signed: true }), '+12 ms');
    assert.equal(formatMs(-12, { signed: true }), '-12 ms');
    assert.equal(formatMs(null), '--');

    assert.equal(formatRate(20, 10_000), '2.0/s');
    assert.equal(formatRate(2048, 2_000, 'B/s'), '1.0 KB/s');
    assert.equal(formatRate(5, 200), '--'); // too short a window to be meaningful
});

test('log entries map to a group, a severity, and a joined detail', () => {
    const scheduled = describeDiagnosticEvent({
        type: 'reconnect-scheduled', reason: 'close', delay: 4000, timestamp: 5
    });
    assert.equal(scheduled.group, 'connection');
    assert.equal(scheduled.severity, 'warn');
    assert.equal(scheduled.detail, 'close · retry in 4s');
    assert.equal(scheduled.timestamp, 5);

    const closed = describeDiagnosticEvent({ type: 'disconnected', code: 1006 });
    assert.equal(closed.severity, 'bad');
    assert.equal(closed.detail, 'code 1006');

    // A close code of 0 is still a code, not a missing one.
    assert.equal(describeDiagnosticEvent({ type: 'disconnected', code: 0 }).detail, 'code 0');

    // Unknown types stay visible rather than being dropped.
    const unknown = describeDiagnosticEvent({ type: 'invented' });
    assert.equal(unknown.group, 'other');
    assert.equal(unknown.detail, 'invented');
});

test('event filtering combines group and free text over the log', () => {
    const log = [
        { type: 'connected', message: 'Connection established' },
        { type: 'peer-joined', message: 'Alex joined' },
        { type: 'ping-timeout', message: 'Latency probe timed out' },
        { type: 'error', message: 'socket failure' }
    ];

    assert.equal(filterDiagnosticEvents(log).length, 4);
    assert.deepEqual(filterDiagnosticEvents(log, { group: 'peers' }).map((m) => m.info.type),
        ['peer-joined']);
    assert.deepEqual(filterDiagnosticEvents(log, { group: 'errors' }).map((m) => m.info.type),
        ['error']);
    assert.deepEqual(filterDiagnosticEvents(log, { query: 'PROBE' }).map((m) => m.info.type),
        ['ping-timeout']);
    // The label is searchable too, not only the message.
    assert.deepEqual(filterDiagnosticEvents(log, { query: 'peer joined' }).map((m) => m.info.type),
        ['peer-joined']);
    assert.equal(filterDiagnosticEvents(log, { group: 'peers', query: 'socket' }).length, 0);
});

test('health checks grade against the same thresholds the manager uses', () => {
    const healthy = buildHealthChecks({
        connection: { readyState: 1, url: 'ws://localhost:312', discoverable: true },
        latency: { last: 40, jitterMs: 5, packetLoss: 0 },
        clock: { synchronized: true, offsetMs: 3, sampleCount: 8 }
    });
    assert.deepEqual(healthy.map((check) => check.state),
        ['good', 'good', 'good', 'good', 'good', 'good']);

    const degraded = buildHealthChecks({
        connection: { readyState: 3, readyStateLabel: 'Closed', lastError: 'boom', discoverable: false },
        latency: { last: HEALTH_THRESHOLDS.latencyMs + 1, jitterMs: null, packetLoss: 40 },
        clock: { synchronized: false }
    });
    const byId = Object.fromEntries(degraded.map((check) => [check.id, check]));
    assert.equal(byId.socket.state, 'bad');
    assert.match(byId.socket.detail, /Closed · boom/);
    assert.equal(byId.latency.state, 'warn');
    assert.equal(byId.jitter.state, 'unknown');
    assert.equal(byId.loss.state, 'warn');
    assert.equal(byId.clock.state, 'warn');
    assert.equal(byId.discoverable.state, 'info');

    // A socket mid-handshake warns rather than failing.
    const connecting = buildHealthChecks({ connection: { readyState: 0, status: 'reconnecting' } });
    assert.equal(connecting[0].state, 'warn');
});

test('the sparkline breaks the line at lost probes instead of interpolating', () => {
    const spark = buildSparkline([{ ms: 10 }, { ms: null }, { ms: 30 }], { width: 100, height: 50, padding: 5 });
    assert.equal(spark.min, 10);
    assert.equal(spark.max, 30);
    assert.equal(spark.gaps.length, 1);
    // Two move commands: the gap starts a new subpath rather than joining across.
    assert.equal(spark.path.match(/M/g).length, 2);

    // The FILL must break at the gap too. One area closed across both
    // segments would shade the lost-probe interval, implying a measurement
    // that was never taken.
    assert.equal(spark.area.match(/M/g).length, 2);
    assert.equal(spark.area.match(/Z/g).length, 2);
    // Each closed shape spans only its own segment: the first ends at the
    // left-hand sample, never carrying across to the right-hand one.
    const [firstArea, secondArea] = spark.area.split('Z').slice(0, 2).map((part) => part.trim());
    assert.ok(firstArea.startsWith('M5.00,45.00'), firstArea);
    assert.ok(firstArea.endsWith('L5.00,45.00'), firstArea);
    assert.ok(secondArea.startsWith('M95.00,45.00'), secondArea);

    // The same, with runs of several probes either side of the gap: the
    // left-hand shape must not reach any x belonging to the right-hand run.
    const runs = buildSparkline(
        [{ ms: 10 }, { ms: 20 }, { ms: null }, { ms: 30 }, { ms: 40 }],
        { width: 100, height: 50, padding: 5 }
    );
    const [leftArea, rightArea] = runs.area.split('Z').slice(0, 2).map((part) => part.trim());
    assert.ok(!leftArea.includes('72.50') && !leftArea.includes('95.00'), leftArea);
    assert.ok(leftArea.endsWith('L27.50,45.00'), leftArea);
    assert.ok(rightArea.startsWith('M72.50,45.00'), rightArea);
    assert.ok(rightArea.endsWith('L95.00,45.00'), rightArea);

    // Every probe lost: nothing to draw, and the caller gets an empty path.
    assert.deepEqual(buildSparkline([{ ms: null }]), { path: '', area: '', gaps: [], min: null, max: null });
    assert.deepEqual(buildSparkline([]).path, '');

    // A lone reading between two lost probes still renders, as a dot.
    const isolated = buildSparkline([{ ms: null }, { ms: 12 }, { ms: null }], { width: 100, height: 50, padding: 5 });
    assert.equal(isolated.path, 'M50.00,45.00 L50.00,45.00');
    assert.equal(isolated.gaps.length, 2);

    // A single reading is widened into a flat baseline so the pane is not blank.
    const single = buildSparkline([{ ms: 25 }], { width: 100, height: 50, padding: 5 });
    assert.equal(single.min, 25);
    assert.ok(single.path.includes('L95.00'));
    assert.equal(single.area.match(/Z/g).length, 1);
});

test('the copyable report covers every pane and survives an empty session', () => {
    const report = buildDiagnosticsReport({
        connection: {
            status: 'connected', health: 'good', url: 'ws://localhost:312', readyStateLabel: 'Open',
            clientId: 'client-7', discoverable: true, uptimeMs: 65_000, sessionCount: 1,
            reconnectAttempts: 0, peerCount: 2, verifiedPeerCount: 1, blockedPeerCount: 0
        },
        latency: { last: 41, median: 38, p95: 90, max: 120, jitterMs: 6, packetLoss: 0, probesLost: 0, probesSent: 12 },
        traffic: { sent: { messages: 30, bytes: 4096 }, received: { messages: 44, bytes: 8192 } },
        clock: { synchronized: true, offsetMs: 4, rttMs: 30 },
        log: [{ type: 'connected', message: 'Connection established', timestamp: 1_700_000_000_000 }]
    });

    assert.match(report, /Status: connected \(good\)/);
    assert.match(report, /Endpoint: ws:\/\/localhost:312 · socket Open/);
    assert.match(report, /Uptime: 1m 5s · sessions 1 · reconnects 0/);
    assert.match(report, /Peers: 2 connected · 1 verified · 0 blocked/);
    assert.match(report, /Latency: last 41 ms · median 38 ms · p95 90 ms · max 120 ms/);
    assert.match(report, /Traffic: sent 30 frames \/ 4\.0 KB · received 44 frames \/ 8\.0 KB/);
    assert.match(report, /connected · Connection established/);

    const empty = buildDiagnosticsReport({});
    assert.match(empty, /Status: unknown/);
    assert.match(empty, /Recent events:\n {2}\(none\)/);
});
