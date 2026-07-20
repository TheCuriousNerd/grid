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
        const snapshot = this.getSnapshot?.() || {};
        const { pause, scale, summary, body } = root._parts || {};
        if (!body) return;
        pause.checked = snapshot.clock?.paused === true;
        scale.value = String(snapshot.clock?.timeScale ?? 1);
        summary.textContent = [
            `frame ${count(snapshot.frame?.frameId)}`,
            `${count(snapshot.instances?.length)} instances`,
            `${number(snapshot.budgets?.usage?.global?.cpuMs)} ms CPU`,
            `${count(snapshot.eventQueues?.queued)} queued events`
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
        body.innerHTML = `
            <section><h3>Frame phases</h3><table><thead><tr><th>Phase</th><th>CPU ms</th>
                <th>Runs</th><th>Skipped</th></tr></thead><tbody>${phaseRows}</tbody></table></section>
            <section><h3>Instances</h3><table><thead><tr><th>Type / ID</th><th>Phases</th>
                <th>Status</th><th>Last / avg ms</th><th>Assets / particles / draws</th>
                <th>Events queued / dropped</th><th>Network msgs / bytes</th>
                <th>Replication</th></tr></thead>
                <tbody>${instanceRows || '<tr><td colspan="8">No scheduled component work.</td></tr>'}</tbody></table></section>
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
            .cp-summary{margin-left:auto;color:#94a3b8}.cp-body{padding:10px;overflow:auto}.cp-body section+section{margin-top:14px}.cp-body h3{margin:0 0 6px;color:#a5b4fc;font-size:11px;text-transform:uppercase;letter-spacing:.07em}
            .cp-body table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}.cp-body th,.cp-body td{padding:5px 6px;border-bottom:1px solid rgba(255,255,255,.08);text-align:left;white-space:nowrap}.cp-body th{position:sticky;top:0;background:#111827;color:#94a3b8;font-size:9px}.cp-body small{display:block;color:#64748b}.cp-body .status-error,.cp-body .status-disabled{color:#fca5a5}.cp-body .status-throttled{color:#fde68a}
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
