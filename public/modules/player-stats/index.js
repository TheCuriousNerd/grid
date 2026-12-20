// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// A source-installed external module. Deliberately self-contained: Grid imports
// reviewed source through a Blob URL, so relative imports are not portable.
export const manifest = {
    id: 'ext.player-stats', name: 'Player Stats', version: '0.3.1', icon: 'grid:activity',
    description: 'Owner-authoritative per-layer player statistics and gameplay dependency',
    dependencies: ['core.users', 'core.crypto', 'core.network', 'core.permissions', 'core.spaces', 'core.ui', 'core.console']
};
const ID = manifest.id;
const WIRE = `${ID}:v2`;
const KIND = `${ID}:panel`;
const HUD_KIND = `${ID}:hud`;
const EDITOR_KIND = `${ID}:panel-editor`;
const color = (value, fallback) => /^#[0-9a-f]{6}$/i.test(value || '') ? value : fallback;
const bounded = (value, low, high, fallback) => Number.isFinite(Number(value)) ? Math.min(high, Math.max(low, Number(value))) : fallback;
export function normalizePanel(value = {}) {
    if (!value || typeof value !== 'object') value = {};
    return {
        id: typeof value.id === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(value.id) ? value.id : uuid(),
        title: String(value.title || 'Vitals').slice(0, 48),
        subtitle: String(value.subtitle || '').slice(0, 80),
        player: value.player === 'self' || !keyOK(value.player) ? 'self' : value.player,
        stats: [...new Set((Array.isArray(value.stats) ? value.stats : ['health']).filter(statOK))].slice(0, 32),
        colors: Object.fromEntries(Object.entries(value.colors || {}).filter(([id]) => statOK(id)).slice(0, 32).map(([id, hex]) => [id, color(hex, '#34d399')])),
        style: ['bars', 'segments', 'numbers'].includes(value.style) ? value.style : 'bars',
        theme: ['glass', 'solid', 'minimal'].includes(value.theme) ? value.theme : 'glass',
        layout: value.layout === 'columns' ? 'columns' : 'stack',
        width: bounded(value.width, 180, 600, 300), radius: bounded(value.radius, 0, 28, 16),
        barHeight: bounded(value.barHeight, 4, 30, 10), opacity: bounded(value.opacity, 0.15, 1, 0.86),
        background: color(value.background, '#101827'), accent: color(value.accent, '#34d399'),
        text: color(value.text, '#edf5ff'), labels: value.labels !== false,
        values: value.values !== false, percent: value.percent === true
    };
}
export function normalizePolicy(value = {}) {
    const source = Array.isArray(value?.panels) ? value.panels : [];
    if (source.length > 8) throw new Error('8-panel limit');
    const panels = source.map(item => normalizePanel({ ...item, player: 'self' }));
    return { autoOpen: value?.autoOpen === true, panels: panels.filter((panel,index) => panels.findIndex(other => other.id === panel.id) === index) };
}
export function normalizeParty(party, signer) {
    if (!party || typeof party.id !== 'string' || !party.id || party.id.length > 128 || !keyOK(party.leader)
        || !Array.isArray(party.members) || party.members.length > 64) return null;
    const members = [...new Set(party.members.map(member => typeof member === 'string' ? member : member?.publicKey).filter(keyOK))];
    if (!members.includes(signer) || !members.includes(party.leader)) return null;
    return { id: party.id, leader: party.leader, members };
}
export function panelRows(panel, snapshot, self) {
    const player = snapshot.players?.[panel.player === 'self' ? self : panel.player];
    if (!snapshot.available || !player) return [];
    return panel.stats.flatMap(id => {
        const def = snapshot.definitions?.[id], value = player.values?.[id];
        if (!def?.enabled || !Number.isFinite(value) || !(def.max > def.min)) return [];
        return [{ id, label: def.label, value, max: def.max, min: def.min,
            fraction: Math.max(0, Math.min(1, (value - def.min) / (def.max - def.min))) }];
    });
}
const clone = value => JSON.parse(JSON.stringify(value));
const keyOK = value => typeof value === 'string' && /^[0-9a-f]{130}$/i.test(value);
const statOK = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value)
    && !['constructor', 'prototype', '__proto__'].includes(value);
const finite = value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e9;
const uuid = () => crypto.randomUUID();
const defaults = () => ({ version: 1, revision: 0, definitions: {
    health: { label: 'Health', min: 0, max: 100, default: 100, enabled: true },
    energy: { label: 'Energy', min: 0, max: 100, default: 100, enabled: false }
}, players: {} });
function definition(input) {
    if (!input || typeof input.label !== 'string' || !input.label.trim() || input.label.length > 40
        || !finite(input.min) || !finite(input.max) || !finite(input.default)
        || input.min >= input.max || input.default < input.min || input.default > input.max
        || typeof input.enabled !== 'boolean') throw new Error('Use a label, finite min < max, default within bounds, and enabled boolean');
    return { label: input.label.trim(), min: input.min, max: input.max, default: input.default, enabled: input.enabled };
}
const clamp = (value, def) => Math.max(def.min, Math.min(def.max, value));
// Exported for focused tests and tooling; downstream modules use the live API.
export function mutate(ledger, op) {
    if (!op || typeof op !== 'object') throw new Error('Invalid operation');
    if (op.type === 'define') {
        if (!statOK(op.stat)) throw new Error('Use a short lowercase stat id');
        if (!Object.hasOwn(ledger.definitions, op.stat) && Object.keys(ledger.definitions).length >= 32) throw new Error('32-stat limit');
        const def = definition(op.definition);
        if (op.stat === 'health' && !def.enabled) throw new Error('Health must remain enabled');
        ledger.definitions[op.stat] = def;
        for (const player of Object.values(ledger.players)) player.values[op.stat] = clamp(player.values[op.stat] ?? def.default, def);
    } else if (op.type === 'policy') {
        ledger.policy = normalizePolicy(op.policy);
    } else if (op.type === 'remove') {
        if (!statOK(op.stat) || !Object.hasOwn(ledger.definitions, op.stat)) throw new Error('Unknown stat');
        delete ledger.definitions[op.stat];
        for (const player of Object.values(ledger.players)) delete player.values[op.stat];
    } else if (op.type === 'set' || op.type === 'adjust' || op.type === 'reset') {
        const player = ledger.players[op.player];
        if (!keyOK(op.player) || !player) throw new Error('Unknown player; join the layer first');
        if (op.type === 'reset') {
            for (const [id, def] of Object.entries(ledger.definitions)) player.values[id] = def.default;
        } else {
            const def = Object.hasOwn(ledger.definitions, op.stat) && ledger.definitions[op.stat];
            if (!def || !def.enabled || !finite(op.value)) throw new Error('Unknown/disabled stat or invalid value');
            player.values[op.stat] = clamp(op.type === 'adjust' ? player.values[op.stat] + op.value : op.value, def);
        }
    } else throw new Error('Unknown operation');
    ledger.revision++;
    return ledger;
}
export function panelTitle(panel, snapshot, self) {
    const player = snapshot.players?.[panel.player === 'self' ? self : panel.player];
    return panel.title.replaceAll('{player}', player?.name || 'Player');
}
function el(tag, text = '') { const node = document.createElement(tag); node.textContent = text; return node; }
function button(label, run) { const node = el('button', label); node.type = 'button'; node.addEventListener('click', run); return node; }
export default {
    api: {},
    async onLoad(grid, ctx) {
        this.grid = grid; this.ctx = ctx; this.alive = true;
        this.pending = new Map(); this.challenges = new Map(); this.partyClaims = new Map(); this.hudWidgets = new Set();
        this.views = new Set(); this.ledger = null; this.scopeId = null; this.remote = null; this.lastSync = 0;
        this.hudViews = new Map(); this.editors = new Set();
        const savedPanels = grid.storage.get('panels:v1', null);
        this.panels = (Array.isArray(savedPanels) ? savedPanels : [{ id: 'vitals', title: 'Vitals', stats: ['health'] }]).slice(0, 8).map(normalizePanel);
        this.panels = this.panels.filter((panel, index, all) => all.findIndex(other => other.id === panel.id) === index);
        this.personalPanels = clone(this.panels); this.visitorPanelsWanted = false; this.presentationScope = null;
        this.message = ''; this.lastTick = 0; this.seq = 0;
        this.api = {
            version: 2,
            getSnapshot: () => this.snapshot(),
            refresh: () => this.refresh(),
            define: (stat, def) => this.request({ type: 'define', stat, definition: def }),
            configure: policy => this.request({ type: 'policy', policy }),
            remove: stat => this.request({ type: 'remove', stat }),
            set: (player, stat, value) => this.request({ type: 'set', player, stat, value }),
            adjust: (player, stat, value) => this.request({ type: 'adjust', player, stat, value }),
            reset: player => this.request({ type: 'reset', player }),
            open: () => this.open(),
            openPanels: () => this.openPanels()
        };
        this.wireHandler = event => this.receive(event).catch(error => { this.message = error.message; });
        this.bindNetwork();
        grid.modules.on('module:data-cleared', ({ id }) => {
            if (id !== ID) return;
            this.removePanelWidgets();
            this.panels = [normalizePanel({ id: 'vitals' })]; this.personalPanels = clone(this.panels);
            this.cancelPending('Stats data cleared'); this.challenges.clear();
            this.scopeId = null; this.ledger = null; this.remote = null;
            if (this.alive) { this.selectScope(); this.syncPanels(); this.changed('reset'); for (const editor of this.editors) this.buildPanelEditor(editor); }
        });
        grid.modules.on('module:loaded', ({ id }) => { if (id === 'core.network') this.bindNetwork(); });
        grid.modules.on('module:reloaded', ({ id }) => { if (id === 'core.network') this.bindNetwork(); });
        const ui = this.apiOf('core.ui');
        ctx.use(ui.registerWindowKind(KIND, () => this.windowOptions()));
        ctx.use(ui.registerWindowKind(EDITOR_KIND, () => this.editorOptions()));
        ctx.use(ui.registerWidgetKind(HUD_KIND, ({ panelId }) => this.hudDefinition(panelId), {
            owner: ID, label: 'Player stat panel', description: 'Customizable player statistics HUD', defaultPlacement: 'top-left', configurable: true
        }));
        grid.modules.on('module:loaded', ({ id }) => { if (id === 'core.ui' && this.alive) this.syncPanels(); });
        grid.modules.on('module:reloaded', ({ id }) => { if (id === 'core.ui' && this.alive) this.syncPanels(); });
        ctx.use(ui.registerModuleAction({ id: `${ID}:open`, label: 'Open Player Stats', icon: 'grid:activity', primary: true, run: () => this.open() }, { owner: ID }));
        ctx.use(this.apiOf('core.console').registerCommand('stats', () => this.open(), 'Open per-layer Player Stats', { owner: ID, usage: 'stats', category: 'Gameplay' }));
        const style = el('style');
        style.textContent = `.player-stats{font:14px/1.5 system-ui;color:#e2e8f0;padding:18px;background:#111827;min-height:100%;box-sizing:border-box}.player-stats h2{margin:0;color:#fff}.player-stats small{color:#94a3b8}.player-stats section{padding:12px 0;border-bottom:1px solid #334155}.player-stats .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.player-stats input,.player-stats select,.player-stats button{font:inherit;color:#e2e8f0;background:#1e293b;border:1px solid #475569;border-radius:6px;padding:7px;box-sizing:border-box}.player-stats button{cursor:pointer;background:#164e63}.player-stats button:disabled{opacity:.45;cursor:default}.player-stats input{width:95px}.player-stats input[type=text]{width:140px}.player-stats label{display:inline-flex;flex-direction:column;gap:3px;font-size:12px}.player-stats progress{width:110px;accent-color:#22d3ee}.player-stats .notice{color:#67e8f9;white-space:pre-wrap}.player-stats .stat{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:6px 0}.player-stats summary{cursor:pointer;padding:12px 0}.player-stats :focus-visible{outline:2px solid #22d3ee;outline-offset:2px}`;
        document.head.append(style); ctx.use(() => style.remove());
        const layoutStyle = el('style');
        layoutStyle.textContent = `
.player-stats{container-type:inline-size}
.player-stats button{min-height:36px;white-space:nowrap;padding:8px 12px}
.player-stats .ps-actions,.player-stats .ps-definition-toolbar{display:flex;align-items:center;flex-wrap:wrap;gap:10px;margin:14px 0}
.player-stats .ps-definition-toolbar select{flex:1 1 180px;min-width:0;min-height:36px}
.player-stats .stat{display:grid;grid-template-columns:minmax(150px,1fr) minmax(72px,110px) 96px 56px;gap:10px;margin:10px 0;align-items:center}
.player-stats .stat>span{min-width:0;overflow-wrap:anywhere}.player-stats .stat>progress{grid-column:2;grid-row:1;width:100%}
.player-stats .stat>input{grid-column:3;grid-row:1;width:100%}.player-stats .stat>button{grid-column:4;grid-row:1;width:100%}
.player-stats .ps-reset{margin-top:8px}
.player-stats .ps-policy{display:flex;flex-direction:column;align-items:flex-start;gap:12px}.player-stats .ps-policy h3,.player-stats .ps-policy p{margin:0}.player-stats .ps-policy small{display:block}.player-stats .ps-policy button{white-space:normal;text-align:left}
.player-stats .ps-definition-form{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:14px 12px;align-items:end;margin:16px 0}
.player-stats .ps-definition-form>label{grid-column:span 2;min-width:0}.player-stats .ps-definition-form>label:nth-child(-n+2){grid-column:span 3}
.player-stats .ps-definition-form input{width:100%!important;min-width:0}
.player-stats .ps-definition-actions{grid-column:1/-1;display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding-top:4px}
.player-stats label.ps-enabled{flex-direction:row;align-items:center;gap:8px;margin-right:auto;font-size:13px}
.player-stats .ps-enabled input{width:auto!important;margin:0;accent-color:#22d3ee}
.player-stats .ps-definition-delete{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.player-stats .ps-definition-delete:empty{display:none}
.player-stats .ps-definition-delete.ps-confirm{flex-basis:100%;background:#301d28;border:1px solid #784356;border-radius:8px;padding:12px}
.player-stats .ps-confirm p{flex-basis:100%;margin:0}.player-stats .ps-danger{background:#522333;border-color:#995067;color:#ffe2e9}
@container(max-width:500px){.player-stats .stat{grid-template-columns:minmax(0,1fr) 82px 56px}.player-stats .stat>progress{grid-column:1/-1;grid-row:2}.player-stats .stat>input{grid-column:2}.player-stats .stat>button{grid-column:3}}
`;
        document.head.append(layoutStyle); ctx.use(() => layoutStyle.remove());
        this.installPanelStyles(ctx);
        ctx.setInterval(() => { void this.refresh().catch(error => { this.message = error.message; this.render(); }); }, 3000);
        this.selectScope();
        this.syncPanels();
    },
    installPanelStyles(ctx) {
        const style = el('style');
        style.textContent = `
.player-stat-widget{border:1px solid #ffffff1f!important;box-shadow:0 16px 48px #0005!important;overflow:hidden;backdrop-filter:blur(18px)}
.player-stat-widget .grid-widget__header{background:transparent!important;border-color:#ffffff18!important;color:inherit;padding:10px 14px}
.player-stat-widget .grid-widget__title{color:inherit}.player-stat-widget .grid-widget__body{padding:0!important}
.ps-hud{padding:16px;color:var(--ps-text,#edf5ff);font:13px/1.5 system-ui;box-sizing:border-box}
.ps-hud__eyebrow{font-size:10px;letter-spacing:.12em;text-transform:uppercase;opacity:.6;margin-bottom:12px}
.ps-hud__rows{display:grid;gap:14px}.ps-hud[data-layout=columns] .ps-hud__rows{grid-template-columns:repeat(2,minmax(0,1fr))}
.ps-hud__caption{display:flex;gap:8px;justify-content:space-between;align-items:baseline;margin-bottom:7px}
.ps-hud__label{font-weight:600;overflow-wrap:anywhere}.ps-hud__value{font-variant-numeric:tabular-nums;white-space:nowrap;opacity:.86}
.ps-hud__track{background:#ffffff14;border-radius:99px;overflow:hidden;height:var(--ps-height,10px)}
.ps-hud__fill{height:100%;background:var(--ps-color);border-radius:inherit;transition:width .25s ease;box-shadow:0 0 16px color-mix(in srgb,var(--ps-color) 40%,transparent)}
.ps-hud[data-style=segments] .ps-hud__track{border-radius:3px;mask-image:repeating-linear-gradient(to right,#000 0,#000 calc(10% - 3px),transparent calc(10% - 3px),transparent 10%)}
.ps-hud[data-style=numbers] .ps-hud__value{font-size:28px;line-height:1.1;font-weight:700;color:var(--ps-color)}
.ps-hud[data-style=numbers] .ps-hud__caption{flex-direction:column;gap:6px}.ps-hud__status{font-size:11px;color:#fbbf24;margin:12px 0 0}
.ps-panel-editor{padding:22px;font:13px/1.5 system-ui;color:#e2e8f0;background:#101521;min-height:100%;box-sizing:border-box}
.ps-panel-editor h2{font-size:21px;margin:0}.ps-panel-editor p{color:#94a3b8}.ps-panel-editor button,.ps-panel-editor input,.ps-panel-editor select{font:inherit;background:#1d293c;color:#edf5ff;border:1px solid #ffffff26;border-radius:7px;padding:8px;box-sizing:border-box}
.ps-panel-editor button{cursor:pointer}.ps-panel-editor :focus-visible{outline:2px solid #6ee7b7;outline-offset:2px}.ps-panel-editor input[type=color]{width:44px;height:35px;padding:3px}
.ps-panel-editor input[type=checkbox]{accent-color:#34d399}.ps-editor-toolbar{display:flex;gap:8px;margin:18px 0;flex-wrap:wrap}.ps-editor-toolbar select{flex:1;min-width:160px}
.ps-editor-columns{display:grid;grid-template-columns:minmax(220px,1fr) minmax(200px,1fr);gap:24px;align-items:start}.ps-editor-fields{display:grid;grid-template-columns:1fr 1fr;gap:12px}.ps-editor-fields label{display:flex;flex-direction:column;gap:5px;color:#a8b5c9;font-size:11px}.ps-editor-fields input,.ps-editor-fields select{width:100%}
.ps-editor-stat{display:flex;gap:10px;align-items:center;padding:8px 0;border-bottom:1px solid #ffffff0b}.ps-editor-stat span{flex:1}.ps-editor-stat button{padding:3px 7px}.ps-editor-preview{border:1px solid #ffffff14;border-radius:14px;background:radial-gradient(ellipse at top,#23463d,#172034 65%);padding:18px;overflow:auto;position:sticky;top:0}
.ps-editor-preview small{display:block;color:#94a3b8;margin-bottom:15px}.ps-editor-preview-card{overflow:hidden;border:1px solid #ffffff20;max-width:100%;box-sizing:border-box}.ps-editor-preview-title{padding:10px 16px;border-bottom:1px solid #ffffff14;font-weight:600}
.ps-editor-status{color:#6ee7b7!important;min-height:20px}.ps-editor-empty{padding:20px;color:#94a3b8}
@media(prefers-reduced-motion:reduce){.ps-hud__fill{transition:none}}@media(max-width:700px){.ps-editor-columns{grid-template-columns:1fr}.ps-editor-preview{position:static}}
`;
        document.head.append(style); ctx.use(() => style.remove());
    },
    widgetId(panel) { const scope = this.scope(); const suffix = scope && !this.canManageHere() ? `${scope.owner.slice(0, 16)}-${scope.layer}:` : ''; return `${ID}:hud:${suffix}${panel.id}`; },
    hudDefinition(panelId) {
        const panel = this.panels.find(item => item.id === panelId);
        if (!panel || !this.alive) return null;
        const root = el('div'); const binding = { root, panelId, signature: null };
        this.hudViews.set(panelId, binding);
        return { title: panel.title, width: panel.width, className: 'player-stat-widget', content: root,
            contextMenuItems: () => this.canManageHere() ? [{ label: 'Customize panel', action: () => this.openPanels(panelId) }] : [{ label: 'View my / party stats', action: () => this.open() }],
            onDestroy: () => { if (this.hudViews.get(panelId) === binding) this.hudViews.delete(panelId); }
        };
    },
    syncPanels() {
        if (!this.alive || !this.panels) return;
        const scope = this.scope(); const manage = this.canManageHere();
        const context = `${this.scopeKey(scope)}:${manage}`;
        if (this.presentationScope !== context) { this.removePanelWidgets(); this.presentationScope = context; this.visitorPanelsWanted = false; }
        if (!scope) return;
        let autoReveal = false;
        if (!manage) {
            for (const win of [...(this.grid.modules.get('core.ui')?.windowManager?.windows || [])]) if (win.kind === EDITOR_KIND) win.close?.();
            const policy = normalizePolicy(this.remote?.policy);
            const next = policy.panels;
            const wanted = new Set(next.map(panel => this.widgetId(panel)));
            for (const id of [...(this.hudWidgets || [])]) if (!wanted.has(id)) { this.apiOf('core.ui')?.removeWidget(id); this.hudWidgets.delete(id); }
            this.panels = next;
            if (policy.autoOpen && !this.visitorPanelsWanted) { this.visitorPanelsWanted = true; autoReveal = true; }
            if (!this.visitorPanelsWanted) return;
        } else this.panels = this.personalPanels || this.panels;
        const ui = this.apiOf('core.ui'); this.hudWidgets ??= new Set();
        for (const panel of this.panels) {
            const id = this.widgetId(panel);
            if (!ui?.getWidget(id)) { const created = ui?.createWidget({ id, kind: HUD_KIND, params: { panelId: panel.id } }); this.hudWidgets.add(id); if (!manage && this.visitorPanelsWanted) created?.show?.(); }
            if (autoReveal) ui?.getWidget(id)?.show?.();
        }
        this.renderPanels();
    },
    removePanelWidgets() {
        for (const id of this.hudWidgets || []) this.apiOf('core.ui')?.removeWidget(id);
        this.hudWidgets?.clear(); this.hudViews?.clear();
    },
    savePanels(next) {
        if (!this.canManageHere()) throw new Error('Owner/admin required to change panel settings');
        const normalized = next.slice(0, 8).map(normalizePanel);
        this.grid.storage.set('panels:v1', normalized);
        const removed = this.panels.filter(panel => !normalized.some(item => item.id === panel.id));
        this.personalPanels = normalized; this.panels = normalized;
        for (const panel of removed) { const id = this.widgetId(panel); this.apiOf('core.ui')?.removeWidget(id); this.hudWidgets?.delete(id); }
        this.syncPanels();
    },
    applyPanelStyle(node, panel) {
        const rgb = panel.background.match(/[a-f0-9]{2}/gi).map(part => parseInt(part, 16));
        node.style.background = panel.theme === 'minimal' ? 'transparent' : `rgba(${rgb.join(',')},${panel.theme === 'solid' ? 1 : panel.opacity})`;
        node.style.color = panel.text; node.style.borderRadius = `${panel.radius}px`; node.style.width = `${panel.width}px`;
        node.style.setProperty('--ps-text', panel.text); node.style.setProperty('--ps-height', `${panel.barHeight}px`);
        node.style.backdropFilter = panel.theme === 'glass' ? 'blur(18px)' : 'none';
    },
    drawPanel(root, panel, snapshot) {
        root.className = 'ps-hud'; root.dataset.layout = panel.layout; root.dataset.style = panel.style;
        root.style.setProperty('--ps-text', panel.text); root.style.setProperty('--ps-height', `${panel.barHeight}px`);
        root.replaceChildren();
        const player = snapshot.players?.[panel.player === 'self' ? this.me() : panel.player];
        if (panel.subtitle) {
            const subtitle = el('div', panel.subtitle.replaceAll('{player}', player?.name || 'Player'));
            subtitle.className = 'ps-hud__eyebrow'; root.append(subtitle);
        }
        const rows = el('div'); rows.className = 'ps-hud__rows';
        for (const row of panelRows(panel, snapshot, this.me())) {
            const stat = el('div'); stat.style.setProperty('--ps-color', panel.colors[row.id] || panel.accent);
            const caption = el('div'); caption.className = 'ps-hud__caption';
            if (panel.labels) { const label = el('span', row.label); label.className = 'ps-hud__label'; caption.append(label); }
            if (panel.values) { const value = el('span', panel.percent ? `${Math.round(row.fraction * 100)}%` : `${Number(row.value.toFixed(2))} / ${row.max}`); value.className = 'ps-hud__value'; caption.append(value); }
            stat.append(caption);
            if (panel.style !== 'numbers') {
                const track = el('div'); track.className = 'ps-hud__track'; track.setAttribute('role', 'progressbar');
                track.setAttribute('aria-label', row.label); track.setAttribute('aria-valuemin', row.min); track.setAttribute('aria-valuemax', row.max); track.setAttribute('aria-valuenow', row.value);
                const fill = el('div'); fill.className = 'ps-hud__fill'; fill.style.width = `${row.fraction * 100}%`; track.append(fill); stat.append(track);
            }
            rows.append(stat);
        }
        if (!rows.childNodes.length) rows.append(el('small', snapshot.available ? player ? 'Choose enabled stats in Customize panel.' : 'Waiting for this player in the current layer.' : 'Waiting for player stats…'));
        root.append(rows);
        if (snapshot.stale) { const note = el('p', 'Connection interrupted · values may be out of date'); note.className = 'ps-hud__status'; root.append(note); }
    },
    renderPanels() {
        if (!this.alive || !this.panels || (!this.hudViews?.size && !this.editors?.size)) return;
        const snapshot = this.snapshot();
        for (const panel of this.panels) {
            const binding = this.hudViews.get(panel.id); if (!binding) continue;
            const signature = JSON.stringify([panel, snapshot]);
            if (binding.signature === signature) continue;
            binding.signature = signature;
            const widget = this.apiOf('core.ui')?.getWidget(this.widgetId(panel));
            if (widget) { widget.setTitle(panelTitle(panel, snapshot, this.me())); widget.el.setAttribute('aria-label', panelTitle(panel, snapshot, this.me())); this.applyPanelStyle(widget.el, panel); }
            this.drawPanel(binding.root, panel, snapshot);
        }
        for (const editor of this.editors || []) editor.preview?.(snapshot);
    },
    openPanels(panelId) {
        if (!this.canManageHere()) return this.open();
        this.selectedPanel = panelId || this.selectedPanel || this.panels[0]?.id;
        const existing = [...(this.grid.modules.get('core.ui')?.windowManager?.windows || [])].find(win => win.kind === EDITOR_KIND);
        if (existing) { for (const editor of this.editors) this.buildPanelEditor(editor); existing.activate?.(); return existing; }
        return this.apiOf('core.ui')?.createWindow({ kind: EDITOR_KIND, params: {}, ...this.editorOptions() });
    },
    editorOptions() {
        const root = el('div'); root.className = 'ps-panel-editor';
        const editor = { root }; this.editors.add(editor); this.buildPanelEditor(editor);
        return { title: 'Customize stat panels', width: 840, height: 700, minWidth: 380, minHeight: 400, content: root, placeable: false,
            onDispose: () => this.editors.delete(editor) };
    },
    buildPanelEditor(editor) {
        if (!this.canManageHere()) { editor.root.replaceChildren(el('p', 'Only the owner and space admins can change panel settings.')); return; }
        const root = editor.root; root.replaceChildren();
        root.append(el('h2', 'Make your stats your own'), el('p', 'Create panels for your HUD. Drag a panel by its title to move it. Changes save automatically for this profile.'));
        const toolbar = el('div'); toolbar.className = 'ps-editor-toolbar';
        const chooser = el('select'); chooser.setAttribute('aria-label', 'Stat panel');
        for (const panel of this.panels) { const option = el('option', panel.title); option.value = panel.id; chooser.append(option); }
        if (!this.panels.some(panel => panel.id === this.selectedPanel)) this.selectedPanel = this.panels[0]?.id;
        chooser.value = this.selectedPanel || ''; chooser.addEventListener('change', () => { this.selectedPanel = chooser.value; this.buildPanelEditor(editor); });
        const add = button('New panel', () => { if (this.panels.length >= 8) return; const panel = normalizePanel({ title: `Stats ${this.panels.length + 1}` }); this.savePanels([...this.panels, panel]); this.selectedPanel = panel.id; this.buildPanelEditor(editor); }); add.disabled = this.panels.length >= 8;
        toolbar.append(chooser, add); root.append(toolbar);
        let panel = this.panels.find(item => item.id === this.selectedPanel);
        if (!panel) { root.append(el('p', 'No panels yet. Create one to get started.')); editor.preview = null; return; }
        const columns = el('div'); columns.className = 'ps-editor-columns'; const controls = el('div');
        const fields = el('div'); fields.className = 'ps-editor-fields'; controls.append(fields);
        const preview = el('div'); preview.className = 'ps-editor-preview'; preview.append(el('small', 'LIVE PREVIEW · current layer values'));
        const card = el('div'); card.className = 'ps-editor-preview-card'; const heading = el('div'); heading.className = 'ps-editor-preview-title'; const content = el('div'); card.append(heading, content); preview.append(card);
        const status = el('p', 'All changes saved'); status.className = 'ps-editor-status'; status.setAttribute('role', 'status');
        const update = patch => {
            try { this.savePanels(this.panels.map(item => item.id === panel.id ? { ...item, ...patch } : item)); panel = this.panels.find(item => item.id === panel.id); chooser.selectedOptions[0].textContent = panel.title; editor.preview?.(this.snapshot()); status.textContent = 'All changes saved'; }
            catch (error) { status.textContent = `Could not save: ${error.message}`; }
        };
        const field = (label, key, type, options) => {
            const wrap = el('label', label); const input = el(options ? 'select' : 'input'); input.setAttribute('aria-label', label);
            if (options) for (const [value, name] of options) { const option = el('option', name); option.value = value; input.append(option); }
            else input.type = type;
            if (type === 'checkbox') input.checked = panel[key]; else input.value = panel[key];
            if (type === 'number') { const limits = { width: [180,600], radius: [0,28], barHeight: [4,30], opacity: [.15,1] }[key]; input.min = limits[0]; input.max = limits[1]; input.step = key === 'opacity' ? '.05' : '1'; }
            input.addEventListener(type === 'color' ? 'input' : 'change', () => update({ [key]: type === 'checkbox' ? input.checked : type === 'number' ? Number(input.value) : input.value }));
            wrap.append(input); fields.append(wrap); return input;
        };
        field('Panel title', 'title', 'text');
        field('Subtitle (optional)', 'subtitle', 'text');
        controls.append(el('p', 'Use {player} in the title or subtitle to show the selected player’s name.'));
        let snapshot = this.snapshot();
        field('Player', 'player', 'text', [['self','My stats'], ...Object.entries(snapshot.players || {}).map(([key,p])=>[key,p.name])]);
        field('Display', 'style', 'text', [['bars','Smooth bars'],['segments','Segmented bars'],['numbers','Number cards']]);
        field('Surface', 'theme', 'text', [['glass','Glass'],['solid','Solid'],['minimal','Minimal']]);
        field('Layout', 'layout', 'text', [['stack','Stacked'],['columns','Two columns']]);
        field('Panel width', 'width', 'number'); field('Corner radius', 'radius', 'number'); field('Bar height', 'barHeight', 'number');
        field('Glass opacity', 'opacity', 'number'); field('Background color', 'background', 'color'); field('Default bar color', 'accent', 'color'); field('Text color', 'text', 'color');
        field('Show labels', 'labels', 'checkbox'); field('Show values', 'values', 'checkbox'); field('Values as percent', 'percent', 'checkbox');
        controls.append(el('h3', 'Stats & colors'));
        if (snapshot.canManage) controls.append(button('Add custom stat', () => this.openStatDefinitions()));
        const statList = el('div'); controls.append(statList);
        const buildStats = () => {
            statList.replaceChildren();
            const ids = [...panel.stats, ...Object.keys(snapshot.definitions || {}).filter(id => !panel.stats.includes(id))];
            for (const id of ids) {
                const def = snapshot.definitions?.[id]; if (!def) continue;
                const row = el('div'); row.className = 'ps-editor-stat';
                const check = el('input'); check.type = 'checkbox'; check.checked = panel.stats.includes(id); check.setAttribute('aria-label', `Show ${def.label}`);
                check.addEventListener('change', () => { update({ stats: check.checked ? [...panel.stats, id] : panel.stats.filter(stat => stat !== id) }); buildStats(); });
                const tint = el('input'); tint.type = 'color'; tint.value = panel.colors[id] || panel.accent; tint.setAttribute('aria-label', `${def.label} bar color`);
                tint.addEventListener('input', () => update({ colors: { ...panel.colors, [id]: tint.value } }));
                const up = button('↑', () => { const next = [...panel.stats], i = next.indexOf(id); if(i > 0) { [next[i-1],next[i]] = [next[i],next[i-1]]; update({ stats: next }); buildStats(); } }); up.setAttribute('aria-label', `Move ${def.label} up`); up.disabled = panel.stats.indexOf(id) <= 0;
                row.append(check, el('span', def.label), tint, up); statList.append(row);
            }
        }; buildStats();
        controls.append(status);
        controls.append(button('Show panel', () => this.apiOf('core.ui')?.getWidget(this.widgetId(panel))?.show()), button('Remove panel', () => { this.savePanels(this.panels.filter(item => item.id !== panel.id)); this.buildPanelEditor(editor); }));
        columns.append(controls, preview); root.append(columns);
        let definitionsSignature = JSON.stringify(snapshot.definitions);
        editor.preview = current => {
            const nextSignature = JSON.stringify(current.definitions);
            snapshot = current;
            if (nextSignature !== definitionsSignature) { definitionsSignature = nextSignature; buildStats(); }
            this.applyPanelStyle(card, panel); heading.textContent = panelTitle(panel, current, this.me()); this.drawPanel(content, panel, current);
        };
        editor.preview(this.snapshot());
    },
    canManageHere() {
        const scope = this.scope();
        return !!scope && this.level(this.me(), scope) >= 3;
    },
    localParty() {
        return normalizeParty(this.apiOf('core.spaces')?.getParty?.(), this.me());
    },
    rememberParty(key, party) {
        this.partyClaims ??= new Map();
        const claim = normalizeParty(party, key);
        if (claim) this.partyClaims.set(key, { ...claim, expires: Date.now() + 7000 });
        else this.partyClaims.delete(key);
    },
    partyPeers(key) {
        this.partyClaims ??= new Map(); const claims = this.partyClaims;
        const scope = this.scope();
        if (scope?.owner === this.me()) this.rememberParty(this.me(), this.localParty());
        const own = claims.get(key);
        if (!own || own.expires <= Date.now()) return [];
        return own.members.filter(peer => {
            if (peer === key || !this.canView(peer, scope)) return false;
            const other = claims.get(peer);
            return other && other.expires > Date.now() && other.id === own.id
                && other.leader === own.leader && other.members.includes(key);
        });
    },
    viewFor(key, scope = this.scope()) {
        const allowed = this.level(key, scope) >= 3 ? Object.keys(this.ledger.players) : [key, ...this.partyPeers(key)];
        return {
            version: 1, revision: this.ledger.revision, definitions: clone(this.ledger.definitions),
            players: Object.fromEntries(allowed.filter(peer => Object.hasOwn(this.ledger.players, peer)).map(peer => [peer, clone(this.ledger.players[peer])])),
            policy: normalizePolicy(this.ledger.policy)
        };
    },
    showMyPanels() {
        this.syncPanels(); // Select the current presentation context before recording the explicit choice.
        this.visitorPanelsWanted = true; this.syncPanels();
        for (const panel of this.panels) this.apiOf('core.ui')?.getWidget(this.widgetId(panel))?.show();
    },
    policyControls(root, state, run) {
        const section = el('section'); section.className = 'ps-policy'; section.append(el('h3', 'Visitor panels'));
        section.append(el('p', 'Visitors can see their own stats and shared party stats. Only the owner and space admins can change settings.'));
        const label = el('label'); label.className = 'ps-enabled';
        const auto = el('input'); auto.type = 'checkbox'; auto.checked = state.policy?.autoOpen === true;
        auto.setAttribute('aria-label', 'Show visitor panels automatically');
        auto.addEventListener('change', () => void run(() => this.api.configure({ ...this.snapshot().policy, autoOpen: auto.checked })));
        label.append(auto, el('span', 'Show panels automatically when visitors enter')); section.append(label);
        section.append(el('p', 'Use your current panel designs as the default for this layer. Visitor panels always start with that visitor’s own stats.'));
        section.append(button('Use my panels as visitor defaults', () => void run(() => this.api.configure({ ...this.snapshot().policy, panels: this.personalPanels || this.panels }))));
        section.append(el('small', 'Required modules still use Grid’s normal source review and consent. Automatic display begins only after the module is active in the visited layer.'));
        root.append(section);
    },
    apiOf(id) { return this.grid.modules.get(id)?.api; },
    me() { return this.apiOf('core.users')?.getCurrentUser?.()?.publicKey; },
    scope() {
        const spaces = this.apiOf('core.spaces');
        const context = spaces?.getLayerContext?.(spaces.getActiveLayer());
        if (!context || context.type === 'plaza' || !keyOK(context.owner) || !Number.isInteger(context.targetLayer) || context.targetLayer < 0) return null;
        return { owner: context.owner, layer: context.targetLayer };
    },
    scopeKey(scope) { return scope ? `${scope.owner}:${scope.layer}` : null; },
    selectScope() {
        const scope = this.scope(); const next = this.scopeKey(scope);
        if (next === this.scopeId) return scope;
        this.removePanelWidgets(); this.partyClaims?.clear(); this.visitorPanelsWanted = false;
        this.cancelPending('Layer changed'); this.scopeId = next;
        this.remote = null; this.lastSync = 0; this.ledger = null; this.challenges.clear(); this.message = '';
        if (scope?.owner === this.me()) {
            const saved = this.grid.storage.get(`layer:${scope.layer}`, null);
            // Refuse unknown schema instead of silently overwriting newer data.
            if (saved && saved.version !== 1) throw new Error('Unsupported saved stats schema');
            this.ledger = saved ? clone(saved) : defaults();
            if (!this.ledger.policy) { const nextLedger = clone(this.ledger); nextLedger.policy = normalizePolicy({ panels: this.personalPanels || this.panels || [normalizePanel({ id: 'vitals' })] }); nextLedger.revision++; this.persist(nextLedger); }
            this.join(this.me(), this.apiOf('core.users')?.getCurrentUser?.()?.name || 'Owner');
        }
        this.render(); return scope;
    },
    join(key, name) {
        if (!Object.hasOwn(this.ledger.players, key)) {
            if (Object.keys(this.ledger.players).length >= 128) throw new Error('128-player limit reached');
            const next = clone(this.ledger);
            next.players[key] = { name: String(name || 'Player').slice(0, 48), values: Object.fromEntries(Object.entries(this.ledger.definitions).map(([id, def]) => [id, def.default])) };
            next.revision++; this.persist(next);
        }
    },
    persist(next) {
        this.grid.storage.set(`layer:${this.scope().layer}`, next);
        this.ledger = next;
    },
    level(key, scope) { if (key === scope.owner) return 4; return this.apiOf('core.permissions')?.getLevel?.(key, scope.layer, { ownerPublicKey: scope.owner }) ?? 0; },
    canView(key, scope) { return key === scope.owner || this.apiOf('core.permissions')?.canUserVisitLayer?.(key, scope.layer) === true; },
    snapshot() {
        const scope = this.selectScope();
        const state = scope?.owner === this.me() ? this.ledger : this.remote;
        let visible = state ? clone(state) : null;
        if (visible && scope && this.level(this.me(), scope) < 3) {
            const allowed = new Set([this.me(), ...(this.localParty()?.members || [])]);
            visible.players = Object.fromEntries(Object.entries(visible.players || {}).filter(([key]) => allowed.has(key)));
        }
        return { version: 1, scope, available: !!state, stale: scope?.owner !== this.me() && Date.now() - this.lastSync > 10000,
            canManage: !!scope && this.level(this.me(), scope) >= 3,
            ...(visible || { definitions: {}, players: {}, revision: 0 }) };
    },
    changed(reason) { this.grid.modules.emit(`${ID}:changed`, { reason, snapshot: this.snapshot() }); this.render(); },
    bindNetwork() {
        this.unbindNetwork(); const api = this.apiOf('core.network');
        api?.on(WIRE, this.wireHandler); this.boundNetwork = api;
    },
    unbindNetwork() { this.boundNetwork?.off(WIRE, this.wireHandler); this.boundNetwork = null; },
    async send(key, payload) {
        if (!this.alive) throw new Error('Player Stats inactive');
        const sent = await this.apiOf('core.network')?.sendSignedToPublicKey?.(key, WIRE, payload);
        if (!sent) throw new Error('Owner/peer unavailable; reconnect and retry');
    },
    async refresh() {
        if (!this.alive) return;
        const scope = this.selectScope();
        if (!scope || scope.owner === this.me()) { this.render(); return this.snapshot(); }
        if (this.refreshing) return this.refreshing;
        const operation = this.exchange('query', scope, { party: this.localParty(), challenge: this.challenge || null, name: this.apiOf('core.users')?.getCurrentUser?.()?.name || 'Player' });
        this.refreshing = operation;
        try { return await operation; } finally { if (this.refreshing === operation) this.refreshing = null; }
    },
    exchange(kind, scope, extra) {
        const id = uuid();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('Owner did not answer; stats may be stale')); }, 8000);
            this.pending.set(id, { resolve, reject, timer, kind, scope: this.scopeKey(scope), seq: ++this.seq });
            this.send(scope.owner, { kind, id, scope, ...extra }).catch(error => {
                const item = this.pending.get(id); if (!item) return;
                clearTimeout(item.timer); this.pending.delete(id); reject(error);
            });
        });
    },
    async request(op) {
        if (!this.alive) throw new Error('Player Stats inactive');
        const scope = this.selectScope(); if (!scope) throw new Error('Choose a personal or visiting layer; Plaza has no stat authority');
        if (scope.owner === this.me()) {
            if (this.level(this.me(), scope) < 3) throw new Error('Owner/admin required');
            const next = mutate(clone(this.ledger), op); this.persist(next); this.changed('mutation'); return this.snapshot();
        }
        // Query obtains a one-use challenge and current base revision from the owner.
        await this.refresh();
        if (!this.challenge) throw new Error('Refresh stats before editing');
        return this.exchange('mutate', scope, { challenge: this.challenge, baseRevision: this.remote.revision, op });
    },
    async receive(event) {
        if (!this.alive || event?.verified !== true || !keyOK(event.signer)) return;
        const msg = event.payload;
        if (!msg || JSON.stringify(msg).length > 250000 || typeof msg.id !== 'string' || msg.id.length > 64) return;
        const scope = this.selectScope(); if (!scope || this.scopeKey(msg.scope) !== this.scopeKey(scope)) return;
        if (msg.kind === 'reply') {
            if (event.signer !== scope.owner) return;
            const pending = this.pending.get(msg.id);
            if (!pending || pending.scope !== this.scopeId) return;
            clearTimeout(pending.timer); this.pending.delete(msg.id);
            if (msg.error) { pending.reject(new Error(msg.error)); return; }
            // Correlated query replies permit owner restart/revision reset; seq
            // prevents an older outstanding response replacing a newer one.
            if (pending.seq >= (this.acceptedSeq || 0)) {
                this.acceptedSeq = pending.seq; this.remote = clone(msg.state); this.challenge = msg.challenge;
                this.lastSync = Date.now(); this.syncPanels(); this.changed('synchronized');
            }
            pending.resolve(this.snapshot()); return;
        }
        if (scope.owner !== this.me() || !this.canView(event.signer, scope)) return;
        if (msg.kind !== 'query' && msg.kind !== 'mutate') return;
        let error = null;
        try {
            if (msg.kind === 'query') {
                const proof = this.challenges.get(event.signer);
                if (proof && proof.token === msg.challenge && proof.expires > Date.now()) this.rememberParty(event.signer, msg.party);
                this.join(event.signer, msg.name);
            } else {
                const challenge = this.challenges.get(event.signer);
                this.challenges.delete(event.signer);
                if (!challenge || challenge.token !== msg.challenge || Date.now() > challenge.expires) throw new Error('Expired/replayed edit; retry');
                // This is the mutation authority boundary, independent of UI state.
                if (this.level(event.signer, scope) < 3) throw new Error('Owner/admin required');
                if (msg.baseRevision !== this.ledger.revision) throw new Error('Stats changed; refresh and retry');
                const next = mutate(clone(this.ledger), msg.op); this.persist(next); this.changed('mutation');
            }
        } catch (failure) { error = failure.message; }
        const token = Object.hasOwn(this.ledger.players, event.signer) ? uuid() : null;
        if (token) this.challenges.set(event.signer, { token, expires: Date.now() + 10000 });
        await this.send(event.signer, { kind: 'reply', id: msg.id, scope, error, challenge: token, state: error ? undefined : this.viewFor(event.signer, scope) });
    },
    cancelPending(reason) {
        for (const item of this.pending?.values() || []) { clearTimeout(item.timer); item.reject(new Error(reason)); }
        this.partyClaims?.clear(); this.pending?.clear(); this.refreshing = null; this.challenge = null; this.acceptedSeq = 0;
    },
    onUpdate(delta) { this.lastTick += delta; if (this.lastTick >= 1) { this.lastTick = 0; this.selectScope(); const party = JSON.stringify(this.localParty()); if (party !== this.partySignature) { this.partySignature = party; if (this.scope()?.owner !== this.me()) void this.refresh().catch(() => {}); } this.syncPanels(); this.render(); } },
    onSpaceEnter() { if (this.alive) void this.refresh().catch(error => { this.message = error.message; }); },
    onSpaceLeave() { this.removePanelWidgets(); this.partyClaims?.clear(); this.visitorPanelsWanted = false; this.cancelPending('Leaving layer'); this.scopeId = null; this.remote = null; this.ledger = null; },
    onDisable() { this.alive = false; this.unbindNetwork(); this.cancelPending('Player Stats disabled'); this.remote = null; this.visitorPanelsWanted = false; this.closeViews(); this.removePanelWidgets(); },
    onEnable() { this.alive = true; this.bindNetwork(); this.scopeId = null; this.selectScope(); this.syncPanels(); void this.refresh().catch(error => { this.message = error.message; }); },
    onUnload() { this.alive = false; this.unbindNetwork(); this.cancelPending('Player Stats unloaded'); this.closeViews(); this.removePanelWidgets(); },
    closeViews() { for (const win of [...(this.grid.modules.get('core.ui')?.windowManager?.windows || [])]) if (win.kind === KIND || win.kind === EDITOR_KIND) win.close?.(); this.views.clear(); this.editors?.clear(); },
    openStatDefinitions() {
        const win = this.open();
        for (const view of this.views) view.newDefinition?.();
        return win;
    },
    open() {
        if (!this.alive) return null;
        const existing = [...(this.grid.modules.get('core.ui')?.windowManager?.windows || [])].find(win => win.kind === KIND);
        if (existing) { existing.activate?.(); return existing; }
        return this.apiOf('core.ui')?.createWindow({ kind: KIND, params: {}, ...this.windowOptions() });
    },
    windowOptions() {
        const root = el('div'); root.className = 'player-stats';
        const view = { root, signature: null }; this.views.add(view); this.render();
        return { title: 'Player Stats', width: 700, height: 640, content: root,
            minWidth: 360, minHeight: 320, resizable: true, placeable: false,
            onDispose: () => this.views.delete(view) };
    },
    render() {
        this.renderPanels();
        if (!this.views?.size) return;
        const snapshot = this.snapshot(); const scope = snapshot.scope; const state = snapshot.available ? snapshot : null;
        const canManage = snapshot.canManage;
        const stale = scope?.owner !== this.me() && Date.now() - this.lastSync > 10000;
        const signature = JSON.stringify([this.scopeId, state, canManage, stale, this.message]);
        for (const view of this.views) {
            // Keep editable forms and focus intact during polling with unchanged data.
            if (view.signature === signature || view.canManage === canManage && view.scopeId === this.scopeId && view.root.contains(document.activeElement) && document.activeElement.tagName !== 'BUTTON') continue;
            view.signature = signature; view.canManage = canManage; view.scopeId = this.scopeId; const root = view.root; root.replaceChildren();
            root.append(el('h2', 'Player Stats'), el('small', scope ? `Layer ${scope.layer} · ${scope.owner === this.me() ? 'You host the ledger' : stale ? 'Waiting for owner · stale' : 'Synced with owner'}` : 'Open a personal layer to start. Plaza has no owner.'));
            root.append(el('p', canManage ? 'Health, resources, and custom parameters for everyone in this layer.' : 'Your stats and the stats shared by your current party. Settings are managed by the space owner and admins.'));
            const actions = el('div'); actions.className = 'ps-actions';
            if (canManage) actions.append(button('Customize stat panels', () => this.openPanels()));
            else actions.append(button('Show my panels', () => this.showMyPanels()));
            if (canManage) actions.append(button('Add custom stat', () => this.openStatDefinitions()));
            root.append(actions);
            const notice = el('p', this.message); notice.className = 'notice'; notice.setAttribute('role', 'status'); root.append(notice);
            const run = async action => { try { this.message = ''; await action(); this.message = 'Saved'; } catch (error) { this.message = error.message; } this.render(); };
            if (!state) { root.append(button('Connect / refresh', () => void run(() => this.refresh()))); continue; }
            root.append(el('small', `Revision ${state.revision} · ${Object.keys(state.players).length}/128 players · ${canManage ? 'Owner/admin controls enabled' : 'View only — owner or layer admin adjusts values'}`));
            for (const [key, player] of Object.entries(state.players)) {
                const section = el('section'); section.append(el('strong', `${player.name}${key === this.me() ? ' (you)' : ''}`), el('small', ` · ${key.slice(0, 14)}…`));
                for (const [id, def] of Object.entries(state.definitions)) {
                    if (!def.enabled) continue;
                    const row = el('div'); row.className = 'stat';
                    const progress = el('progress'); progress.max = def.max - def.min; progress.value = player.values[id] - def.min; progress.setAttribute('aria-label', def.label);
                    row.append(el('span', `${def.label}: ${player.values[id]} / ${def.max}`), progress);
                    if (canManage) {
                        const value = el('input'); value.type = 'number'; value.step = 'any'; value.min = def.min; value.max = def.max; value.value = player.values[id]; value.setAttribute('aria-label', `${player.name} ${def.label}`);
                        row.append(value, button('Set', () => void run(() => this.api.set(key, id, Number(value.value)))));
                    }
                    section.append(row);
                }
                if (canManage) { const reset = button('Reset player', () => void run(() => this.api.reset(key))); reset.className = 'ps-reset'; section.append(reset); }
                root.append(section);
            }
            if (canManage) {
                this.policyControls(root, state, run);
                const details = el('details'); details.append(el('summary', 'Tune definitions / add a custom stat'));
                const form = el('form'); form.className = 'ps-definition-form';
                const fields = {};
                for (const [name, type, value] of [['id', 'text', ''], ['label', 'text', ''], ['min', 'number', '0'], ['max', 'number', '100'], ['default', 'number', '100']]) {
                    const label = el('label', name); const input = el('input'); input.type = type; input.value = value; input.required = true; if (type === 'number') input.step = 'any';
                    input.setAttribute('aria-label', `Stat ${name}`); label.append(input); fields[name] = input; form.append(label);
                }
                const enabled = el('input'); enabled.type = 'checkbox'; enabled.checked = true; const enabledLabel = el('label', 'Enabled'); enabledLabel.className = 'ps-enabled'; enabledLabel.append(enabled);
                const chooser = el('select'); chooser.setAttribute('aria-label', 'Existing definition');
                const newOption = el('option', 'New custom stat'); newOption.value = ''; chooser.append(newOption);
                for (const [id, def] of Object.entries(state.definitions)) { const option = el('option', `${def.label} (${id})`); option.value = id; option.selected = false; chooser.append(option); }
                const deletion = el('div'); deletion.className = 'ps-definition-delete';
                const showDelete = (id, def) => {
                    deletion.replaceChildren(); deletion.className = 'ps-definition-delete';
                    if (!def) return;
                    const removeButton = button('Delete stat', () => {
                        deletion.className = 'ps-definition-delete ps-confirm';
                        deletion.replaceChildren(el('p', `Delete ${def.label} and its values for all players in this layer?`),
                            button(`Delete ${def.label}`, () => void run(() => this.api.remove(id))),
                            button('Cancel', () => showDelete(id, def)));
                    }); removeButton.className = 'ps-danger'; deletion.append(removeButton);
                };
                const load = () => {
                    const id = chooser.value, def = state.definitions[id];
                    fields.id.value = id; fields.id.readOnly = !!def; fields.id.dataset.manual = def ? 'true' : 'false';
                    for (const name of ['label', 'min', 'max', 'default']) fields[name].value = def?.[name] ?? ({ label: '', min: 0, max: 100, default: 100 }[name]);
                    enabled.checked = def?.enabled ?? true;
                    submit.textContent = def ? 'Save changes' : 'Create stat';
                    showDelete(id, def);
                };
                fields.id.addEventListener('input', () => { fields.id.dataset.manual = 'true'; });
                fields.label.addEventListener('input', () => {
                    if (!fields.id.readOnly && fields.id.dataset.manual !== 'true') fields.id.value = fields.label.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/^[^a-z]+/, '').slice(0, 32);
                });
                const submit = el('button', 'Create stat'); submit.type = 'submit';
                const definitionActions = el('div'); definitionActions.className = 'ps-definition-actions'; definitionActions.append(enabledLabel, submit, deletion); form.append(definitionActions);
                chooser.addEventListener('change', load); chooser.value = ''; load();
                const definitionToolbar = el('div'); definitionToolbar.className = 'ps-definition-toolbar'; definitionToolbar.append(chooser);
                view.newDefinition = () => { details.open = true; chooser.value = ''; load(); fields.label.focus(); };
                definitionToolbar.append(button('New custom stat', view.newDefinition)); details.append(definitionToolbar);
                form.addEventListener('submit', event => { event.preventDefault(); if (!chooser.value && Object.hasOwn(state.definitions, fields.id.value)) { this.message = 'That stat id already exists. Select it above to edit, or choose a different id.'; notice.textContent = this.message; return; } void run(() => this.api.define(fields.id.value, { label: fields.label.value, min: Number(fields.min.value), max: Number(fields.max.value), default: Number(fields.default.value), enabled: enabled.checked })); });
                details.append(form, el('small', 'Defaults apply to new players and Reset. Existing values are clamped when bounds change. Disable optional stats to hide them; their values stay saved.'));
                root.append(details);
            }
        }
    }
};
