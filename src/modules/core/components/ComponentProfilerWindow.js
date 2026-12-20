// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const WINDOW_KIND = 'component-profiler';
const STYLE_ID = 'component-profiler-styles';

function number(value, digits = 2) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric.toFixed(digits) : '0.00';
}

function count(value) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? String(Math.round(numeric)) : '0';
}

function html(value) {
    return String(value ?? '').replace(/[&<>"']/g, (character) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[character]));
}

function object(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function text(value, fallback = '—') {
    if (typeof value === 'string') return value.trim() || fallback;
    if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
        return String(value);
    }
    return fallback;
}

function metric(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? String(Math.round(value)) : '—';
}

function decimalMetric(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—';
    return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

function bytes(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—';
    if (value < 1024) return `${Math.round(value)} B`;
    const units = ['KB', 'MB', 'GB'];
    let scaled = value / 1024;
    let unit = units[0];
    for (let index = 1; index < units.length && scaled >= 1024; index += 1) {
        scaled /= 1024;
        unit = units[index];
    }
    return `${scaled >= 10 ? scaled.toFixed(0) : scaled.toFixed(1)} ${unit}`;
}

function short(value, maximum = 22) {
    const normalized = text(value);
    return normalized.length > maximum ? `${normalized.slice(0, maximum - 1)}…` : normalized;
}

function codeUnitCompare(left, right) {
    const a = String(left);
    const b = String(right);
    if (a === b) return 0;
    return a < b ? -1 : 1;
}

function replicationSortKey(entry) {
    const identity = object(entry?.identity);
    return [
        text(identity.targetKind, ''),
        text(identity.targetId, ''),
        text(identity.componentId, ''),
        text(identity.layerOwner, ''),
        text(identity.layerId, ''),
        text(entry?.key, '')
    ].join('\u0000');
}

function replicationEntries(snapshot) {
    if (!Array.isArray(snapshot?.runtimes)) return [];
    return snapshot.runtimes
        .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
        .map((entry, index) => ({ entry, index, key: replicationSortKey(entry) }))
        .sort((left, right) => codeUnitCompare(left.key, right.key) || left.index - right.index)
        .map(({ entry }) => entry);
}

export class ComponentProfilerWindow {
    constructor(grid, getSnapshot) {
        this.grid = grid;
        this.getSnapshot = getSnapshot;
        this.roots = new Set();
        this.disposeKind = null;
        this.windowManager = null;
        this.destroyed = false;
    }

    init() {
        if (!globalThis.document?.createElement) return false;
        const ui = this.grid.modules.get('core.ui');
        const manager = ui?.windowManager;
        if (!manager || typeof ui?.api?.registerWindowKind !== 'function') return false;
        if (this.windowManager === manager && this.disposeKind) return true;
        this.disposeKind?.();
        this.windowManager = manager;
        this._injectStyles();
        this.disposeKind = ui.api.registerWindowKind(
            WINDOW_KIND,
            () => this._buildOptions()
        );
        return true;
    }

    open() {
        if (!this.init()) return null;
        const existing = [...(this.windowManager?.windows || [])].find(
            (win) => win.kind === WINDOW_KIND && !win.entityId
        );
        if (existing) {
            existing.activate?.();
            return existing;
        }
        const ui = this.grid.modules.get('core.ui');
        return ui?.api?.createWindow?.({
            ...this._buildOptions(),
            kind: WINDOW_KIND,
            params: {},
            x: Math.max(24, Math.round((globalThis.innerWidth || 1200) / 2 - 330)),
            y: 70
        }) || null;
    }

    _buildOptions() {
        const content = this._buildContent();
        return {
            title: 'Component Profiler',
            content,
            width: 660,
            height: 520,
            minWidth: 440,
            minHeight: 300,
            onDispose: () => content._disposeComponentProfiler?.()
        };
    }

    _buildContent() {
        const root = document.createElement('div');
        root.className = 'component-profiler';
        const controls = document.createElement('div');
        controls.className = 'cp-controls';
        const pauseLabel = document.createElement('label');
        const pause = document.createElement('input');
        pause.type = 'checkbox';
        pause.addEventListener('change', () => this.grid.modules.get('core.components')?.api
            ?.setSchedulerPaused?.(pause.checked, 'component-profiler'));
        pauseLabel.append(pause, ' Pause scheduled work');
        const scaleLabel = document.createElement('label');
        scaleLabel.textContent = 'Time scale ';
        const scale = document.createElement('input');
        scale.type = 'number';
        scale.min = '0';
        scale.max = '8';
        scale.step = '0.1';
        scale.addEventListener('change', () => {
            const accepted = this.grid.modules.get('core.components')?.api
                ?.setSchedulerTimeScale?.(Number(scale.value));
            if (accepted === false) this._render(root);
        });
        scaleLabel.appendChild(scale);
        const summary = document.createElement('span');
        summary.className = 'cp-summary';
        controls.append(pauseLabel, scaleLabel, summary);
        const body = document.createElement('div');
        body.className = 'cp-body';
        root.append(controls, body);
        root._parts = { pause, scale, summary, body };
        const refresh = () => this._render(root);
        const timer = setInterval(refresh, 500);
        root._disposeComponentProfiler = () => {
            clearInterval(timer);
            this.roots.delete(root);
        };
        this.roots.add(root);
        refresh();
        return root;
    }

    _render(root) {
        if (!root?.isConnected && !this.roots.has(root)) return;
        const components = this.grid.modules.get('core.components');
        let snapshot = null;
        let replicationSnapshot = null;
        try {
            snapshot = components?.api?.getComponentProfilerSnapshot?.() || null;
        } catch { /* a reload in flight should not stop future refreshes */ }
        if (!snapshot) {
            try {
                snapshot = this.getSnapshot?.() || {};
            } catch {
                snapshot = {};
            }
        }
        try {
            replicationSnapshot = components?.api?.getReplicationDiagnostics?.() || null;
        } catch { /* malformed or replacing APIs render as an empty snapshot */ }
        const { pause, scale, summary, body } = root._parts || {};
        if (!body) return;
        pause.checked = snapshot.clock?.paused === true;
        scale.value = String(snapshot.clock?.timeScale ?? 1);
        summary.textContent = [
            `frame ${count(snapshot.frame?.frameId)}`,
            `${count(snapshot.instances?.length)} instances`,
            `${number(snapshot.budgets?.usage?.global?.cpuMs)} ms CPU`,
            `${count(snapshot.eventQueues?.queued)} queued events`,
            // An oversubscribed layer now runs everything at a reduced rate
            // rather than switching part of it off, so say so — otherwise the
            // only symptom is that the scene feels sluggish for no visible
            // reason.
            `${count(snapshot.budgets?.deferredLastFrame)} deferred`
        ].join(' · ');

        const phaseRows = Object.values(snapshot.phases || {}).map((phase) => `
            <tr><td>${html(phase.phase)}</td><td>${number(phase.lastCpuMs)}</td>
            <td>${count(phase.lastUpdateCount)}</td><td>${count(phase.lastSkippedCount)}</td></tr>
        `).join('');
        const instanceRows = (snapshot.instances || []).map((entry) => `
            <tr class="status-${html(entry.status)}">
                <td title="${html(entry.id)}">${html(entry.type)}<small>${html(String(entry.id).slice(0, 12))}</small></td>
                <td>${html(entry.phases.join(' → '))}</td><td>${html(entry.status)}</td>
                <td>${number(entry.timing?.lastMs)} / ${number(entry.timing?.averageMs)}</td>
                <td>${count(entry.assetLeases)} / ${count(entry.particles)} / ${count(entry.drawCalls)}</td>
                <td>${count(entry.events?.queued)} / ${count(entry.events?.dropped)}</td>
                <td>${count(entry.network?.messages)} / ${count(entry.network?.bytes)}</td>
                <td>${entry.replication
                    ? `${html(entry.replication.status || entry.replication.role || 'follower')}<small>` +
                      `${html(String(entry.replication.authorityOwner || 'unassigned').slice(0, 12))} ` +
                      `e${count(entry.replication.authorityEpoch)} · r${count(entry.replication.revision)} ` +
                      `t${count(entry.replication.tick)} · ${count(entry.replication.latencyMs)} ms · ` +
                      `${count(entry.replication.rejectedCommands)} reject / ` +
                      `${count(entry.replication.divergence)} div</small>`
                    : '—'}</td>
            </tr>
        `).join('');
        const replicationRows = replicationEntries(replicationSnapshot).map((entry) => {
            const identity = object(entry.identity);
            const bandwidth = object(entry.bandwidth);
            const queues = object(entry.queues);
            const diagnostics = object(entry.diagnostics);
            const componentId = text(identity.componentId, 'Unknown component');
            const targetKind = text(identity.targetKind, 'unknown target');
            const targetId = text(identity.targetId, 'unknown');
            const layer = Number.isSafeInteger(identity.layerId)
                ? `layer ${identity.layerId}` : 'unknown layer';
            const authorityOwner = text(entry.authorityOwner, 'Unassigned');
            const latestError = text(diagnostics.lastError);
            return `
                <tr data-runtime-replication-row>
                    <td title="${html(text(entry.key, componentId))}">${html(short(componentId))}
                        <small title="${html(`${targetKind}:${targetId}`)}">${html(targetKind)} ${html(short(targetId))} · ${html(layer)}</small></td>
                    <td>${html(text(entry.mode))}<small>${html(text(entry.role))} · ${html(text(entry.status))}</small></td>
                    <td title="${html(authorityOwner)}">${html(short(authorityOwner))}<small>e${html(metric(entry.authorityEpoch))} · t${html(metric(entry.tick))} · r${html(metric(entry.revision))}</small></td>
                    <td>${html(metric(entry.latencyMs))}${metric(entry.latencyMs) === '—' ? '' : ' ms'}</td>
                    <td>${html(metric(bandwidth.sentMessages))} / ${html(metric(bandwidth.receivedMessages))}</td>
                    <td>${html(bytes(bandwidth.sentBytes))} / ${html(bytes(bandwidth.receivedBytes))}</td>
                    <td>${html(metric(entry.rejectedCommands))} / ${html(decimalMetric(entry.divergence))}</td>
                    <td>${html(metric(queues.gaps))} / ${html(metric(queues.interpolation))} / ${html(metric(queues.predictions))}</td>
                    <td class="cp-diagnostic-error" title="${html(latestError)}"><span>${html(latestError)}</span></td>
                </tr>
            `;
        }).join('');
        body.innerHTML = `
            <section><h3>Frame phases</h3><div class="cp-table-scroll"><table><thead><tr><th>Phase</th><th>CPU ms</th>
                <th>Runs</th><th>Skipped</th></tr></thead><tbody>${phaseRows}</tbody></table></div></section>
            <section><h3>Instances</h3><div class="cp-table-scroll"><table><thead><tr><th>Type / ID</th><th>Phases</th>
                <th>Status</th><th>Last / avg ms</th><th>Assets / particles / draws</th>
                <th>Events queued / dropped</th><th>Network msgs / bytes</th>
                <th>Replication</th></tr></thead>
                <tbody>${instanceRows || '<tr><td colspan="8">No scheduled component work.</td></tr>'}</tbody></table></div></section>
            <section><h3>Runtime replication</h3><div class="cp-table-scroll"><table class="cp-replication-table"><thead><tr>
                <th>Component / target</th><th>Mode / role · status</th><th>Authority owner / epoch · tick · rev</th>
                <th>Latency</th><th>Messages sent / received</th><th>Bytes sent / received</th>
                <th>Rejected / divergence</th><th>Queues gap / interp / predict</th><th>Latest error</th>
                </tr></thead><tbody>${replicationRows
                    || '<tr><td colspan="9" class="cp-empty">No replicated component runtimes.</td></tr>'}</tbody></table></div></section>
        `;
    }

    _injectStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            .component-profiler{height:100%;box-sizing:border-box;display:flex;flex-direction:column;background:#080d19;color:#e2e8f0;font:11px/1.35 Inter,system-ui,sans-serif}
            .cp-controls{display:flex;align-items:center;gap:14px;padding:9px;border-bottom:1px solid rgba(255,255,255,.1)}
            .cp-controls label{display:flex;align-items:center;gap:5px;color:#cbd5e1}.cp-controls input[type=number]{width:58px;background:#111827;border:1px solid #334155;border-radius:5px;color:#f8fafc;padding:4px}
            .cp-summary{margin-left:auto;color:#94a3b8}.cp-body{flex:1;min-height:0;padding:10px;overflow:auto}.cp-body section+section{margin-top:14px}.cp-body h3{margin:0 0 6px;color:#a5b4fc;font-size:11px;text-transform:uppercase;letter-spacing:.07em}
            .cp-table-scroll{max-width:100%;overflow-x:auto}.cp-body table{width:max-content;min-width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}.cp-body th,.cp-body td{padding:5px 6px;border-bottom:1px solid rgba(255,255,255,.08);text-align:left;white-space:nowrap}.cp-body th{position:sticky;top:0;background:#111827;color:#94a3b8;font-size:9px}.cp-body small{display:block;color:#64748b}.cp-body .status-error,.cp-body .status-disabled{color:#fca5a5}.cp-body .status-throttled{color:#fde68a}.cp-empty{color:#64748b}.cp-diagnostic-error{max-width:240px}.cp-diagnostic-error span{display:block;overflow:hidden;text-overflow:ellipsis}
        `;
        document.head.appendChild(style);
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        for (const root of [...this.roots]) root._disposeComponentProfiler?.();
        this.disposeKind?.();
        this.disposeKind = null;
        this.windowManager = null;
        globalThis.document?.getElementById?.(STYLE_ID)?.remove?.();
    }
}
