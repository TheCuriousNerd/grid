// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { listSceneObjects, sceneObjectLabel } from '../ui/SceneTargetOptions.js';
import { buildTargetPicker, TARGET_PICKER_STYLES } from '../ui/TargetPicker.js';
import { normalizeCreatorGrants } from './CreatorRuntimeABI.js';
import {
    analyzeVisualGraph,
    createVisualGraphNode,
    emptyVisualGraph,
    instantiateVisualGraphRecipe,
    isBindingValue,
    readVisualGraphNodeArgs,
    summarizeVisualGraphNode,
    VISUAL_GRAPH_EVENTS,
    VISUAL_GRAPH_NODE_WIDTH,
    VISUAL_GRAPH_OPERATIONS,
    VISUAL_GRAPH_RECIPES,
    visualGraphEvent,
    visualGraphNodeGrant,
    visualGraphOperation,
    writeVisualGraphNodeArgs
} from './VisualGraphModel.js';

export const VISUAL_GRAPH_WINDOW_KIND = 'visual-graph-editor';
const STYLE_ID = 'visual-graph-editor-styles';
const PLANE_SIZE = 4000;
const NODE_FALLBACK_HEIGHT = 64;
const PORT_Y = { in: 30, next: 30, then: 24, else: 48 };
const EDGE_COLORS = { next: '#818cf8', then: '#4ade80', else: '#f87171' };

function cloneJSON(value, fallback = null) {
    try {
        return value === undefined ? fallback : structuredClone(value);
    } catch {
        try {
            return JSON.parse(JSON.stringify(value));
        } catch {
            return fallback;
        }
    }
}

function stableStringify(value) {
    try {
        return JSON.stringify(value ?? null);
    } catch {
        return 'null';
    }
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function button(className, label, onClick) {
    const control = el('button', className, label);
    control.type = 'button';
    if (onClick) control.addEventListener('click', onClick);
    return control;
}

/**
 * Give hand-authored graphs (no `ui` metadata) a readable initial layout:
 * events in the first column, each step one column deeper than the longest
 * chain that reaches it, stacked rows per column. Existing positions win.
 */
export function ensureVisualGraphLayout(graph) {
    const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
    const byId = new Map(nodes.map((node) => [node?.id, node]));
    const depths = new Map();
    const visit = (id, depth, trail) => {
        const node = byId.get(id);
        if (!node || trail.has(id)) return;
        if ((depths.get(id) ?? -1) >= depth) return;
        depths.set(id, depth);
        trail.add(id);
        for (const edge of ['next', 'then', 'else']) {
            if (typeof node[edge] === 'string' && node[edge]) {
                visit(node[edge], depth + 1, trail);
            }
        }
        trail.delete(id);
    };
    for (const node of nodes) {
        if (node?.type === 'event') visit(node.id, 0, new Set());
    }
    const rows = new Map();
    for (const node of nodes) {
        if (!node || typeof node !== 'object') continue;
        const hasPosition = Number.isFinite(Number(node.ui?.x))
            && Number.isFinite(Number(node.ui?.y));
        if (hasPosition) {
            node.ui = { x: Math.round(Number(node.ui.x)), y: Math.round(Number(node.ui.y)) };
            continue;
        }
        const depth = depths.get(node.id) ?? 0;
        const row = rows.get(depth) || 0;
        rows.set(depth, row + 1);
        node.ui = { x: 40 + depth * (VISUAL_GRAPH_NODE_WIDTH + 60), y: 40 + row * 130 };
    }
    return graph;
}

export function visualGraphSessionKey(params) {
    return [
        params?.targetKind === 'space' ? 'space' : 'object',
        String(params?.targetId ?? ''),
        String(params?.componentId ?? '')
    ].join(':');
}

export class VisualGraphSession {
    constructor(owner, params) {
        this.owner = owner;
        this.grid = owner.grid;
        this.target = {
            kind: params?.targetKind === 'space' ? 'space' : 'object',
            id: String(params?.targetId ?? '')
        };
        this.componentId = String(params?.componentId ?? '');
        this.root = null;
        this.win = null;
        this.working = emptyVisualGraph();
        this.baseline = 'null';
        this.dirty = false;
        this.selectedId = null;
        this.pan = { x: 0, y: 0 };
        this.analysis = null;
        this.status = null;
        this.overlay = null; // 'recipes' | 'json' | null
        this.componentGone = false;
        this.conflict = false;
        this.destroyed = false;
        this._paletteQuery = '';
        this._documentListeners = [];
    }

    _api() {
        return this.grid.modules.get('core.components')?.api || null;
    }

    _component() {
        const components = this._api()?.getComponents?.(this.target);
        return (Array.isArray(components) ? components : [])
            .find((component) => component?.id === this.componentId && component.type === 'behavior')
            || null;
    }

    _definitions() {
        const list = this._api()?.listDefinitions?.(this.target.kind);
        return Array.isArray(list) ? list : [];
    }

    build() {
        this.root = el('div', 'vge-root');
        this.root.tabIndex = 0;
        this.root.dataset.vge = 'root';
        this.root.addEventListener('keydown', (event) => {
            if (this.overlay || event.target !== this.root) return;
            if ((event.key === 'Delete' || event.key === 'Backspace') && this.selectedId) {
                event.preventDefault();
                this.deleteNode(this.selectedId);
            } else if (event.key === 'Escape' && this.selectedId) {
                this.selectedId = null;
                this.render();
            }
        });
        this.load();
        this._consumeCarriedState();
        this.render();
        return this.root;
    }

    _carryKey() {
        return visualGraphSessionKey({
            targetKind: this.target.kind,
            targetId: this.target.id,
            componentId: this.componentId
        });
    }

    /**
     * Adopt reload-carried view state stashed by the previous module
     * instance. The fresh component load stays authoritative unless the
     * carried session had unsaved edits.
     */
    _consumeCarriedState() {
        const carried = this.owner?._carriedState?.get(this._carryKey());
        if (!carried) return false;
        this.owner._carriedState.delete(this._carryKey());
        this.pan = {
            x: Math.min(0, Math.round(Number(carried.pan?.x) || 0)),
            y: Math.min(0, Math.round(Number(carried.pan?.y) || 0))
        };
        this.selectedId = typeof carried.selectedId === 'string' && carried.selectedId
            ? carried.selectedId
            : null;
        if (carried.dirty === true && carried.working
            && typeof carried.working === 'object' && !Array.isArray(carried.working)) {
            this.working = ensureVisualGraphLayout(cloneJSON(carried.working, this.working));
            this.dirty = true;
        }
        return true;
    }

    exportCarriedState(placed) {
        return {
            params: {
                targetKind: this.target.kind,
                targetId: this.target.id,
                componentId: this.componentId
            },
            working: cloneJSON(this.working, null),
            dirty: this.dirty === true,
            pan: { x: this.pan.x, y: this.pan.y },
            selectedId: this.selectedId,
            placed: placed === true
        };
    }

    load() {
        const component = this._component();
        this.componentGone = !component;
        const graph = component?.properties?.visualGraph;
        this.baseline = stableStringify(graph ?? null);
        this.working = graph ? ensureVisualGraphLayout(cloneJSON(graph, emptyVisualGraph())) : emptyVisualGraph();
        this.dirty = false;
        this.conflict = false;
    }

    onComponentChanged() {
        if (this.destroyed) return;
        if (!this.root?.isConnected) return;
        const component = this._component();
        const gone = !component;
        const incoming = stableStringify(component?.properties?.visualGraph ?? null);
        if (gone !== this.componentGone) this.componentGone = gone;
        if (!gone && incoming !== this.baseline) {
            if (this.dirty) {
                this.conflict = true;
            } else {
                this.load();
            }
        }
        this.render();
    }

    markDirty() {
        this.dirty = true;
        this.status = null;
    }

    _grants() {
        return normalizeCreatorGrants(this._component()?.properties?.grants);
    }

    _analyze() {
        const component = this._component();
        this.analysis = analyzeVisualGraph(this.working, {
            quotas: component?.properties?.quotas || null,
            grants: this._grants(),
            // Interact/enter/exit only reach objects through sibling
            // affordance components; spaces have no such gate.
            hostComponents: this.target.kind === 'object'
                ? this._api()?.getComponents?.(this.target) || []
                : null
        });
        return this.analysis;
    }

    async apply() {
        const api = this._api();
        const component = this._component();
        if (!api || !component) {
            this.status = { kind: 'error', message: 'The Behavior component is gone.' };
            this.render();
            return;
        }
        const graph = this.working.nodes.length ? cloneJSON(this.working, null) : null;
        const updates = { visualGraph: graph };
        if (graph && String(component.properties?.behaviorType || '').trim()) {
            updates.behaviorType = '';
        }
        if (graph && component.properties?.scriptAsset) updates.scriptAsset = null;
        let applied = false;
        try {
            applied = await api.setComponentProperties(this.target, this.componentId, updates);
        } catch (error) {
            this.status = { kind: 'error', message: error?.message || String(error) };
            this.render();
            return;
        }
        if (applied === false) {
            this.status = { kind: 'error', message: 'The change was rejected (permissions or validation).' };
        } else {
            this.baseline = stableStringify(graph);
            this.dirty = false;
            this.conflict = false;
            this.status = {
                kind: 'ok',
                message: graph ? 'Graph applied to the component.' : 'Graph cleared from the component.'
            };
        }
        this.render();
    }

    revert() {
        this.load();
        this.selectedId = null;
        this.status = null;
        this.render();
    }

    async enableGrants(grants) {
        const api = this._api();
        const component = this._component();
        if (!api || !component || !grants?.length) return;
        const merged = normalizeCreatorGrants([...this._grants(), ...grants]);
        try {
            const applied = await api.setComponentProperty(
                this.target, this.componentId, 'grants', merged);
            this.status = applied === false
                ? { kind: 'error', message: 'Grant change was rejected.' }
                : { kind: 'ok', message: `Enabled ${grants.join(', ')}.` };
        } catch (error) {
            this.status = { kind: 'error', message: error?.message || String(error) };
        }
        this.render();
    }

    _takenIds() {
        return new Set(this.working.nodes.map((node) => node?.id).filter(Boolean));
    }

    _viewCenter() {
        const rect = this.canvas?.getBoundingClientRect?.();
        const width = Number(rect?.width) || 640;
        const height = Number(rect?.height) || 420;
        return {
            x: Math.max(16, Math.round(-this.pan.x + width / 2 - VISUAL_GRAPH_NODE_WIDTH / 2)),
            y: Math.max(16, Math.round(-this.pan.y + height / 2 - 40))
        };
    }

    addNode(kind, name) {
        const center = this._viewCenter();
        const stagger = (this.working.nodes.length % 5) * 24;
        const node = createVisualGraphNode(kind, {
            name,
            takenIds: this._takenIds(),
            position: { x: center.x + stagger, y: center.y + stagger }
        });
        if (!node) return;
        this.working.nodes.push(node);
        this.selectedId = node.id;
        this.markDirty();
        this.render();
    }

    deleteNode(id) {
        const index = this.working.nodes.findIndex((node) => node?.id === id);
        if (index < 0) return;
        this.working.nodes.splice(index, 1);
        for (const node of this.working.nodes) {
            for (const edge of ['next', 'then', 'else']) {
                if (node?.[edge] === id) node[edge] = null;
            }
        }
        if (this.selectedId === id) this.selectedId = null;
        this.markDirty();
        this.render();
    }

    setEdge(fromId, port, toId) {
        const from = this.working.nodes.find((node) => node?.id === fromId);
        if (!from) return;
        const value = toId && toId !== fromId ? toId : null;
        if (from[port] === value) return;
        from[port] = value;
        this.markDirty();
        this.render();
    }

    insertRecipe(recipe, { replace = false } = {}) {
        if (replace) {
            this.working = { ...emptyVisualGraph(), nodes: [] };
        }
        const bottom = this.working.nodes.reduce((max, node) =>
            Math.max(max, (Number(node?.ui?.y) || 0) + 140), 40);
        const nodes = instantiateVisualGraphRecipe(recipe, {
            takenIds: this._takenIds(),
            offset: replace ? null : { x: 0, y: bottom }
        });
        this.working.nodes.push(...nodes);
        this.overlay = null;
        this.selectedId = nodes[0]?.id || null;
        this.markDirty();
        this.render();
    }

    // ------------------------------------------------------------- rendering

    render() {
        if (!this.root || this.destroyed) return;
        const analysis = this._analyze();
        this.root.replaceChildren(
            this._buildToolbar(analysis),
            this._buildBanners(),
            this._buildMain(analysis)
        );
    }

    _buildToolbar(analysis) {
        const bar = el('div', 'vge-toolbar');
        const title = el('div', 'vge-title');
        title.append(el('span', 'vge-title-name', 'Visual graph'));
        const componentLabel = this.target.kind === 'space'
            ? `space ${this.target.id}`
            : `object ${this.target.id.slice(0, 8)}`;
        title.append(el('span', 'vge-title-target', `Behavior on ${componentLabel}`));
        bar.append(title);

        const stats = el('div', 'vge-stats');
        const errors = analysis.errors.length
            + [...analysis.nodeIssues.values()].flat()
                .filter((issue) => issue.severity === 'error').length;
        const warnings = [...analysis.nodeIssues.values()].flat()
            .filter((issue) => issue.severity === 'warning').length
            + analysis.graphIssues.filter((issue) => issue.severity === 'warning').length;
        const statusChip = el(
            'span',
            `vge-chip ${analysis.valid && !warnings ? 'ok' : analysis.valid ? 'warn' : 'error'}`,
            analysis.valid
                ? warnings ? `${warnings} warning${warnings === 1 ? '' : 's'}` : 'Valid'
                : `${errors || analysis.errors.length} error${errors === 1 ? '' : 's'}`
        );
        statusChip.dataset.vge = 'status';
        const countChip = el('span', 'vge-chip', `${analysis.nodeCount} / ${analysis.nodeLimit} nodes`);
        stats.append(statusChip, countChip);
        if (this.dirty) stats.append(el('span', 'vge-chip dirty', 'Unsaved'));
        bar.append(stats);

        const actions = el('div', 'vge-actions');
        actions.append(button('vge-btn', 'Recipes', () => {
            this.overlay = this.overlay === 'recipes' ? null : 'recipes';
            this.render();
        }));
        actions.append(button('vge-btn', 'JSON', () => {
            this.overlay = this.overlay === 'json' ? null : 'json';
            this.render();
        }));
        const revert = button('vge-btn', 'Revert', () => this.revert());
        revert.disabled = !this.dirty;
        actions.append(revert);
        const apply = button('vge-btn primary', 'Apply', () => void this.apply());
        apply.disabled = !this.dirty || this.componentGone;
        apply.dataset.vge = 'apply';
        actions.append(apply);
        bar.append(actions);
        return bar;
    }

    _buildBanners() {
        const wrap = el('div', 'vge-banners');
        if (this.componentGone) {
            wrap.append(el('div', 'vge-banner error',
                'This Behavior component no longer exists. Applying is disabled.'));
        }
        if (this.conflict) {
            const banner = el('div', 'vge-banner warn');
            banner.append(el('span', null,
                'The component changed elsewhere while you were editing. '));
            banner.append(button('vge-btn small', 'Load theirs', () => {
                this.load();
                this.render();
            }));
            wrap.append(banner);
        }
        const component = this._component();
        if (component && this.working.nodes.length
            && (String(component.properties?.behaviorType || '').trim()
                || component.properties?.scriptAsset)) {
            wrap.append(el('div', 'vge-banner info',
                'This Behavior currently uses a built-in behavior or script. Applying switches it to this graph.'));
        }
        if (this.status) {
            wrap.append(el('div', `vge-banner ${this.status.kind === 'ok' ? 'ok' : 'error'}`,
                this.status.message));
        }
        return wrap;
    }

    _buildMain(analysis) {
        const main = el('div', 'vge-main');
        main.append(this._buildPalette());
        main.append(this._buildCanvas(analysis));
        main.append(this._buildInspector(analysis));
        if (this.overlay === 'recipes') main.append(this._buildRecipesOverlay());
        else if (this.overlay === 'json') main.append(this._buildJsonOverlay());
        return main;
    }

    // -------------------------------------------------------------- palette

    _buildPalette() {
        const palette = el('div', 'vge-palette');
        const search = el('input', 'vge-search');
        search.type = 'search';
        search.placeholder = 'Search nodes…';
        search.value = this._paletteQuery;
        search.addEventListener('keydown', (event) => event.stopPropagation());
        search.addEventListener('input', () => {
            this._paletteQuery = search.value;
            renderEntries();
        });
        palette.append(search);
        const list = el('div', 'vge-palette-list');
        palette.append(list);

        const entries = [
            ...VISUAL_GRAPH_EVENTS.map((descriptor) => ({
                group: 'Events',
                label: descriptor.label,
                description: descriptor.description,
                grant: null,
                add: () => this.addNode('event', descriptor.event)
            })),
            {
                group: 'Flow',
                label: 'Branch',
                description: 'Compare two values; follow then/else.',
                grant: null,
                add: () => this.addNode('branch')
            },
            ...VISUAL_GRAPH_OPERATIONS.map((descriptor) => ({
                group: descriptor.group,
                label: descriptor.label,
                description: descriptor.description,
                grant: descriptor.grant,
                add: () => this.addNode('operation', descriptor.name)
            }))
        ];

        const renderEntries = () => {
            const query = this._paletteQuery.trim().toLocaleLowerCase();
            list.replaceChildren();
            let currentGroup = null;
            for (const entry of entries) {
                if (query && ![entry.label, entry.description, entry.group, entry.grant]
                    .some((value) => String(value || '').toLocaleLowerCase().includes(query))) {
                    continue;
                }
                if (entry.group !== currentGroup) {
                    currentGroup = entry.group;
                    list.append(el('div', 'vge-palette-group', entry.group));
                }
                const item = button('vge-palette-item', '', () => entry.add());
                item.append(el('span', 'vge-palette-label', entry.label));
                if (entry.grant) item.append(el('span', 'vge-grant-tag', entry.grant));
                item.title = entry.description || '';
                item.dataset.vge = `add:${entry.label}`;
                list.append(item);
            }
            if (!list.children.length) {
                list.append(el('div', 'vge-empty', 'No nodes match.'));
            }
        };
        renderEntries();
        return palette;
    }

    // --------------------------------------------------------------- canvas

    _nodeHeight(node) {
        return node?.type === 'branch' ? 72 : NODE_FALLBACK_HEIGHT;
    }

    _portPoint(node, port) {
        const x = Number(node?.ui?.x) || 0;
        const y = Number(node?.ui?.y) || 0;
        if (port === 'in') return { x, y: y + PORT_Y.in };
        return { x: x + VISUAL_GRAPH_NODE_WIDTH, y: y + (PORT_Y[port] ?? PORT_Y.next) };
    }

    _buildCanvas(analysis) {
        const canvas = el('div', 'vge-canvas');
        this.canvas = canvas;
        const plane = el('div', 'vge-plane');
        plane.style.width = `${PLANE_SIZE}px`;
        plane.style.height = `${PLANE_SIZE}px`;
        plane.style.transform = `translate(${this.pan.x}px, ${this.pan.y}px)`;
        this.plane = plane;
        canvas.append(plane);

        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'vge-wires');
        svg.setAttribute('width', String(PLANE_SIZE));
        svg.setAttribute('height', String(PLANE_SIZE));
        this.svg = svg;
        plane.append(svg);
        this._drawWires();

        for (const node of this.working.nodes) {
            plane.append(this._buildNode(node, analysis));
        }

        if (!this.working.nodes.length) {
            canvas.append(el('div', 'vge-canvas-hint',
                'Add an event from the palette, or open Recipes for a working starting point.'));
        }

        canvas.addEventListener('pointerdown', (event) => {
            if (event.button !== 0) return;
            const port = event.target.closest?.('.vge-port.out');
            const nodeEl = event.target.closest?.('.vge-node');
            if (port && nodeEl) {
                this._beginWireDrag(event, nodeEl.dataset.nodeId, port.dataset.port);
                return;
            }
            if (nodeEl) {
                if (event.target.closest?.('input,select,textarea,button')) return;
                this._beginNodeDrag(event, nodeEl);
                return;
            }
            this._beginPan(event);
        });
        return canvas;
    }

    _buildNode(node, analysis) {
        const card = el('div', 'vge-node');
        card.dataset.nodeId = node.id;
        card.dataset.vge = `node:${node.id}`;
        card.style.left = `${Number(node.ui?.x) || 0}px`;
        card.style.top = `${Number(node.ui?.y) || 0}px`;
        card.style.width = `${VISUAL_GRAPH_NODE_WIDTH}px`;
        card.classList.add(`kind-${node.type}`);
        if (node.id === this.selectedId) card.classList.add('selected');
        const issues = analysis.nodeIssues.get(node.id) || [];
        if (issues.some((issue) => issue.severity === 'error')) card.classList.add('has-error');
        else if (issues.length) card.classList.add('has-warning');

        const header = el('div', 'vge-node-head');
        const label = node.type === 'event'
            ? (visualGraphEvent(node.event)?.label || `On ${node.event}`)
            : node.type === 'branch'
                ? 'Branch'
                : (visualGraphOperation(node.command || node.query)?.label
                    || node.command || node.query || 'Node');
        header.append(el('span', 'vge-node-title', label));
        const grant = visualGraphNodeGrant(node);
        if (grant) {
            const granted = this._grants().includes(grant);
            const dot = el('span', `vge-grant-dot ${granted ? 'ok' : 'missing'}`);
            dot.title = granted ? `Grant '${grant}' is enabled` : `Needs grant '${grant}'`;
            header.append(dot);
        }
        card.append(header);
        card.append(el('div', 'vge-node-sub', summarizeVisualGraphNode(node)));
        if (node.type === 'query' && node.assign) {
            card.append(el('div', 'vge-node-assign', `→ ${node.assign}`));
        }

        const input = el('span', 'vge-port in');
        input.title = 'Input';
        card.append(input);
        if (node.type === 'branch') {
            const thenPort = el('span', 'vge-port out then');
            thenPort.dataset.port = 'then';
            thenPort.title = 'then';
            const elsePort = el('span', 'vge-port out else');
            elsePort.dataset.port = 'else';
            elsePort.title = 'else';
            card.append(thenPort, elsePort);
        } else {
            const nextPort = el('span', 'vge-port out next');
            nextPort.dataset.port = 'next';
            nextPort.title = 'next';
            card.append(nextPort);
        }
        return card;
    }

    _wirePath(from, to) {
        const bend = Math.max(40, Math.min(120, Math.abs(to.x - from.x) / 2));
        return `M ${from.x} ${from.y} C ${from.x + bend} ${from.y}, ${to.x - bend} ${to.y}, ${to.x} ${to.y}`;
    }

    _drawWires(preview = null) {
        if (!this.svg) return;
        this.svg.replaceChildren();
        const byId = new Map(this.working.nodes.map((node) => [node?.id, node]));
        for (const node of this.working.nodes) {
            for (const port of node.type === 'branch' ? ['then', 'else'] : ['next']) {
                const targetId = node?.[port];
                const target = typeof targetId === 'string' ? byId.get(targetId) : null;
                if (!target) continue;
                const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
                path.setAttribute('d', this._wirePath(
                    this._portPoint(node, port), this._portPoint(target, 'in')));
                path.setAttribute('class', 'vge-wire');
                path.setAttribute('stroke', EDGE_COLORS[port]);
                this.svg.append(path);
            }
        }
        if (preview) {
            const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            path.setAttribute('d', this._wirePath(preview.from, preview.to));
            path.setAttribute('class', 'vge-wire preview');
            path.setAttribute('stroke', EDGE_COLORS[preview.port] || EDGE_COLORS.next);
            this.svg.append(path);
        }
    }

    _planePoint(event) {
        const rect = this.plane.getBoundingClientRect();
        return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    }

    /**
     * Gesture tracking via document listeners only. Selection re-renders the
     * whole session mid-gesture, so pointer capture must not be used: capturing
     * on an element the render just detached would retarget every later event
     * to a node with no ancestors and the gesture would silently die.
     */
    _trackPointer(event, { move, up }) {
        const pointerId = event.pointerId;
        const onMove = (moveEvent) => {
            if (moveEvent.pointerId !== pointerId) return;
            move(moveEvent);
        };
        const onUp = (upEvent) => {
            if (upEvent.pointerId !== pointerId) return;
            document.removeEventListener('pointermove', onMove);
            document.removeEventListener('pointerup', onUp);
            document.removeEventListener('pointercancel', onUp);
            this._documentListeners = this._documentListeners
                .filter((entry) => entry[1] !== onMove && entry[1] !== onUp);
            up(upEvent);
        };
        document.addEventListener('pointermove', onMove);
        document.addEventListener('pointerup', onUp);
        document.addEventListener('pointercancel', onUp);
        this._documentListeners.push(
            ['pointermove', onMove], ['pointerup', onUp], ['pointercancel', onUp]);
    }

    _beginPan(event) {
        event.preventDefault();
        const start = { x: event.clientX, y: event.clientY };
        const origin = { ...this.pan };
        let moved = false;
        this._trackPointer(event, {
            move: (moveEvent) => {
                const dx = moveEvent.clientX - start.x;
                const dy = moveEvent.clientY - start.y;
                if (Math.abs(dx) + Math.abs(dy) > 2) moved = true;
                this.pan = {
                    x: Math.min(0, Math.max(-(PLANE_SIZE - 200), origin.x + dx)),
                    y: Math.min(0, Math.max(-(PLANE_SIZE - 200), origin.y + dy))
                };
                if (this.plane) {
                    this.plane.style.transform = `translate(${this.pan.x}px, ${this.pan.y}px)`;
                }
            },
            up: () => {
                if (!moved && this.selectedId) {
                    this.selectedId = null;
                    this.render();
                }
            }
        });
    }

    _beginNodeDrag(event, nodeEl) {
        event.preventDefault();
        const id = nodeEl.dataset.nodeId;
        const node = this.working.nodes.find((candidate) => candidate?.id === id);
        if (!node) return;
        if (this.selectedId !== id) {
            this.selectedId = id;
            this.render();
            // render() rebuilt the DOM; keep dragging against fresh geometry.
            nodeEl = this.plane?.querySelector?.(`[data-node-id="${CSS.escape(id)}"]`) || nodeEl;
        }
        const start = { x: event.clientX, y: event.clientY };
        const origin = { x: Number(node.ui?.x) || 0, y: Number(node.ui?.y) || 0 };
        let moved = false;
        this._trackPointer(event, {
            move: (moveEvent) => {
                moved = true;
                const x = Math.max(0, Math.min(PLANE_SIZE - VISUAL_GRAPH_NODE_WIDTH,
                    origin.x + moveEvent.clientX - start.x));
                const y = Math.max(0, Math.min(PLANE_SIZE - 90,
                    origin.y + moveEvent.clientY - start.y));
                node.ui = { x: Math.round(x), y: Math.round(y) };
                nodeEl.style.left = `${node.ui.x}px`;
                nodeEl.style.top = `${node.ui.y}px`;
                this._drawWires();
            },
            up: () => {
                if (moved) {
                    this.markDirty();
                    this.render();
                }
            }
        });
    }

    _beginWireDrag(event, fromId, port) {
        event.preventDefault();
        event.stopPropagation();
        const from = this.working.nodes.find((candidate) => candidate?.id === fromId);
        if (!from) return;
        const origin = this._portPoint(from, port);
        this._trackPointer(event, {
            move: (moveEvent) => {
                this._drawWires({ from: origin, to: this._planePoint(moveEvent), port });
            },
            up: (upEvent) => {
                const under = document.elementFromPoint?.(upEvent.clientX, upEvent.clientY);
                const targetEl = under?.closest?.('.vge-node');
                this.setEdge(fromId, port, targetEl?.dataset?.nodeId || null);
                if (!targetEl) this._drawWires();
            }
        });
    }

    // ------------------------------------------------------------ inspector

    _buildInspector(analysis) {
        const inspector = el('div', 'vge-inspector');
        const node = this.working.nodes.find((candidate) => candidate?.id === this.selectedId);
        inspector.append(node
            ? this._buildNodeInspector(node, analysis)
            : this._buildGraphInspector(analysis));
        return inspector;
    }

    _field(label, control, description = null) {
        const field = el('div', 'vge-field');
        field.setAttribute('role', 'group');
        field.setAttribute('aria-label', label);
        field.append(el('span', 'vge-field-label', label));
        const input = control.querySelector?.('input, textarea, select') || control;
        if (['INPUT', 'TEXTAREA', 'SELECT'].includes(input.tagName)
            && !input.getAttribute?.('aria-label')) input.setAttribute('aria-label', label);
        field.append(control);
        if (description) field.append(el('span', 'vge-field-note', description));
        return field;
    }

    _textInput(value, onChange, { placeholder = '', list = null, number = false } = {}) {
        const input = el('input', 'vge-input');
        input.type = number ? 'number' : 'text';
        input.value = value === undefined || value === null ? '' : String(value);
        input.placeholder = placeholder;
        if (list) input.setAttribute('list', list);
        input.addEventListener('keydown', (event) => event.stopPropagation());
        input.addEventListener('change', () => {
            if (number) {
                const numeric = Number(input.value);
                if (Number.isFinite(numeric)) onChange(numeric);
            } else {
                onChange(input.value);
            }
        });
        return input;
    }

    _jsonInput(value, onChange) {
        const area = el('textarea', 'vge-textarea');
        area.rows = 3;
        try {
            area.value = JSON.stringify(value ?? null, null, 2);
        } catch {
            area.value = 'null';
        }
        area.addEventListener('keydown', (event) => event.stopPropagation());
        area.addEventListener('change', () => {
            try {
                onChange(JSON.parse(area.value));
                area.setCustomValidity?.('');
            } catch {
                area.setCustomValidity?.('Enter valid JSON.');
                area.reportValidity?.();
            }
        });
        return area;
    }

    _bindingEditor(value, onChange) {
        const wrap = el('div', 'vge-binding');
        const from = el('select', 'vge-select');
        for (const source of ['event', 'variables', 'storage']) {
            from.append(new Option(source, source));
        }
        from.value = value.from;
        from.addEventListener('change', () => onChange({ ...value, from: from.value }));
        const path = this._textInput(value.path, (next) => onChange({ ...value, path: next }), {
            placeholder: 'path.to.value'
        });
        wrap.append(from, path);
        return wrap;
    }

    /**
     * Literal-or-binding editor. `kind` selects the literal widget; a source
     * select swaps the value between a literal and a `{ from, path }` binding.
     */
    _valueEditor(value, kind, onChange, context = {}) {
        const wrap = el('div', 'vge-value');
        const binding = isBindingValue(value);
        const source = el('select', 'vge-select vge-source');
        source.append(new Option('Literal', 'literal'));
        source.append(new Option('Bound', 'binding'));
        source.value = binding ? 'binding' : 'literal';
        source.addEventListener('change', () => {
            if (source.value === 'binding') {
                onChange({ from: 'event', path: '' });
            } else {
                onChange(kind === 'number' ? 0 : kind === 'boolean' ? false
                    : kind === 'json' ? {} : '');
            }
        });
        wrap.append(source);
        if (binding) {
            wrap.append(this._bindingEditor(value, onChange));
            wrap.append(el('span', 'vge-field-note',
                'event: this event\'s fields · variables: earlier query results · storage: stored values'));
            return wrap;
        }
        if (kind === 'boolean') {
            const input = el('input', 'vge-checkbox');
            input.type = 'checkbox';
            input.checked = value === true;
            input.addEventListener('change', () => onChange(input.checked));
            wrap.append(input);
        } else if (kind === 'number') {
            wrap.append(this._textInput(value, onChange, { number: true }));
        } else if (kind === 'json') {
            wrap.append(this._jsonInput(value, onChange));
        } else if (kind === 'any') {
            wrap.append(this._anyEditor(value, onChange));
        } else if (kind === 'object-id' || kind === 'object-label') {
            wrap.append(this._objectPicker(value, onChange, { byLabel: kind === 'object-label' }));
        } else if (kind === 'component-id') {
            wrap.append(this._componentPicker(value, onChange));
        } else {
            wrap.append(this._textInput(value, onChange, {
                placeholder: context.placeholder || '',
                list: context.list || null
            }));
        }
        return wrap;
    }

    _anyEditor(value, onChange) {
        const wrap = el('div', 'vge-any');
        const type = el('select', 'vge-select');
        const current = typeof value === 'number' ? 'number'
            : typeof value === 'boolean' ? 'boolean'
                : typeof value === 'string' ? 'text' : 'json';
        for (const [key, label] of [
            ['text', 'Text'], ['number', 'Number'], ['boolean', 'True/false'], ['json', 'JSON']
        ]) {
            type.append(new Option(label, key));
        }
        type.value = current;
        type.addEventListener('change', () => {
            onChange(type.value === 'number' ? 0
                : type.value === 'boolean' ? true
                    : type.value === 'json' ? null : '');
        });
        wrap.append(type);
        if (current === 'number') {
            wrap.append(this._textInput(value, onChange, { number: true }));
        } else if (current === 'boolean') {
            const input = el('input', 'vge-checkbox');
            input.type = 'checkbox';
            input.checked = value === true;
            input.addEventListener('change', () => onChange(input.checked));
            wrap.append(input);
        } else if (current === 'text') {
            wrap.append(this._textInput(value, onChange));
        } else {
            wrap.append(this._jsonInput(value, onChange));
        }
        return wrap;
    }

    _objectPicker(value, onChange, { byLabel = false } = {}) {
        const picker = buildTargetPicker({
            value: value || '', label: byLabel ? 'Graph target object label' : 'Graph target object',
            options: () => [
                ...(!byLabel ? [{ value: '', label: 'This object' }] : []),
                ...listSceneObjects(this.grid)
                    .filter((entity) => !byLabel || entity.data?.displayLabel?.trim())
                    .map((entity) => ({
                        value: byLabel ? entity.data.displayLabel.trim() : entity.id,
                        label: sceneObjectLabel(entity)
                    }))
            ],
            allowCustom: true,
            customLabel: byLabel ? 'Use label' : 'Use ID',
            onChange: (next) => onChange(byLabel ? next : next || null)
        });
        return picker.root;
    }

    _componentPicker(value, onChange) {
        const wrap = el('div', 'vge-component-pick');
        const definitions = new Map(this._definitions()
            .map((definition) => [definition.type, definition]));
        const picker = buildTargetPicker({
            value: value || '', label: 'Graph target component',
            placeholder: 'Search components…',
            options: () => [
                { value: '', label: 'Choose a component…' },
                ...(this._api()?.getComponents?.(this.target) || [])
                    .filter((component) => component?.id && component.id !== this.componentId)
                    .map((component) => ({
                        value: component.id,
                        label: `${definitions.get(component.type)?.displayName || component.type} · ${String(component.id).slice(0, 8)}`
                    }))
            ],
            onChange
        });
        wrap.append(picker.root);
        return wrap;
    }

    _transformPatchEditor(value, onChange) {
        const wrap = el('div', 'vge-transform-patch');
        const patch = value && typeof value === 'object' && !Array.isArray(value)
            && !isBindingValue(value) ? value : {};
        for (const section of ['position', 'rotation', 'scale']) {
            const row = el('div', 'vge-patch-row');
            const mode = el('select', 'vge-select');
            mode.append(new Option(`${section}: off`, 'off'));
            mode.append(new Option(`${section}: values`, 'values'));
            mode.append(new Option(`${section}: bound`, 'binding'));
            const current = patch[section];
            mode.value = current === undefined ? 'off'
                : isBindingValue(current) ? 'binding' : 'values';
            const commit = (next) => {
                const patched = { ...patch };
                if (next === undefined) delete patched[section];
                else patched[section] = next;
                onChange(patched);
            };
            mode.addEventListener('change', () => {
                if (mode.value === 'off') commit(undefined);
                else if (mode.value === 'binding') commit({ from: 'variables', path: '' });
                else commit({ x: 0, y: 0, z: 0 });
            });
            row.append(mode);
            if (isBindingValue(current)) {
                row.append(this._bindingEditor(current, commit));
            } else if (current !== undefined) {
                const axes = el('div', 'vge-axes');
                for (const axis of ['x', 'y', 'z']) {
                    const input = el('input', 'vge-input');
                    input.type = 'number';
                    input.placeholder = axis;
                    input.title = `${section}.${axis} (blank leaves the axis unchanged)`;
                    input.value = Number.isFinite(Number(current?.[axis]))
                        && current?.[axis] !== undefined ? String(current[axis]) : '';
                    input.addEventListener('keydown', (event) => event.stopPropagation());
                    input.addEventListener('change', () => {
                        const next = { ...current };
                        if (!input.value.trim()) delete next[axis];
                        else if (Number.isFinite(Number(input.value))) {
                            next[axis] = Number(input.value);
                        }
                        commit(next);
                    });
                    axes.append(input);
                }
                row.append(axes);
            }
            wrap.append(row);
        }
        return wrap;
    }

    _timerOptionsEditor(value, onChange) {
        const options = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
        const wrap = el('div', 'vge-timer-options');
        const repeatLabel = el('label', 'vge-inline');
        const repeat = el('input', 'vge-checkbox');
        repeat.type = 'checkbox';
        repeat.checked = options.repeat === true;
        repeat.addEventListener('change', () =>
            onChange({ ...options, repeat: repeat.checked }));
        repeatLabel.append(repeat, el('span', null, 'Repeat'));
        wrap.append(repeatLabel);
        wrap.append(this._textInput(options.id || '', (next) => {
            const nextOptions = { ...options };
            if (next.trim()) nextOptions.id = next.trim();
            else delete nextOptions.id;
            onChange(nextOptions);
        }, { placeholder: 'Stable id (optional)' }));
        return wrap;
    }

    _buildNodeInspector(node, analysis) {
        const panel = el('div', 'vge-panel');
        const heading = el('div', 'vge-panel-title');
        const label = node.type === 'event'
            ? (visualGraphEvent(node.event)?.label || `On ${node.event}`)
            : node.type === 'branch' ? 'Branch'
                : (visualGraphOperation(node.command || node.query)?.label || 'Node');
        heading.append(el('span', null, label));
        heading.append(el('code', 'vge-node-id', node.id));
        panel.append(heading);

        const issues = analysis.nodeIssues.get(node.id) || [];
        for (const issue of issues) {
            panel.append(el('div', `vge-banner ${issue.severity === 'error' ? 'error' : 'warn'}`,
                issue.message));
        }

        const grant = visualGraphNodeGrant(node);
        if (grant && !this._grants().includes(grant)) {
            panel.append(button('vge-btn small', `Enable '${grant}' grant`,
                () => void this.enableGrants([grant])));
        }

        const mutate = (mutator) => {
            mutator(node);
            this.markDirty();
            this.render();
        };

        if (node.type === 'event') {
            const select = el('select', 'vge-select');
            for (const descriptor of VISUAL_GRAPH_EVENTS) {
                select.append(new Option(descriptor.label, descriptor.event));
            }
            select.value = node.event;
            select.addEventListener('change', () => mutate((target) => {
                target.event = select.value;
            }));
            panel.append(this._field('Event', select,
                visualGraphEvent(node.event)?.description));
            panel.append(el('div', 'vge-field-note',
                `Event fields for bindings: ${visualGraphEvent(node.event)?.payloadHint || '—'}`));
        } else if (node.type === 'branch') {
            panel.append(this._field('Value', this._valueEditor(node.value, 'any',
                (next) => mutate((target) => { target.value = next; }))));
            panel.append(this._field('Equals', this._valueEditor(node.equals, 'any',
                (next) => mutate((target) => { target.equals = next; }))));
            panel.append(el('div', 'vge-field-note',
                'Comparison is exact equality. Drag the green then / red else ports to route each outcome.'));
        } else {
            const descriptor = visualGraphOperation(node.command || node.query);
            if (descriptor) {
                panel.append(el('div', 'vge-panel-description', descriptor.description));
                const values = readVisualGraphNodeArgs(node, descriptor);
                descriptor.args.forEach((arg, index) => {
                    const context = {};
                    if (arg.kind === 'action-name' || arg.kind === 'property-name') {
                        context.list = this._suggestionListFor(node, descriptor, arg, values);
                        context.placeholder = arg.placeholder || '';
                    }
                    let editor;
                    if (arg.kind === 'transform-patch') {
                        editor = isBindingValue(values[index])
                            ? this._bindingEditor(values[index], (next) => {
                                values[index] = next;
                                mutate((target) =>
                                    writeVisualGraphNodeArgs(target, descriptor, values));
                            })
                            : this._transformPatchEditor(values[index], (next) => {
                                values[index] = next;
                                mutate((target) =>
                                    writeVisualGraphNodeArgs(target, descriptor, values));
                            });
                    } else if (arg.kind === 'timer-options') {
                        editor = this._timerOptionsEditor(values[index], (next) => {
                            values[index] = next;
                            mutate((target) =>
                                writeVisualGraphNodeArgs(target, descriptor, values));
                        });
                    } else {
                        editor = this._valueEditor(values[index], arg.kind, (next) => {
                            values[index] = next;
                            mutate((target) =>
                                writeVisualGraphNodeArgs(target, descriptor, values));
                        }, context);
                    }
                    panel.append(this._field(arg.label, editor, arg.description));
                });
                if (node.type === 'query') {
                    panel.append(this._field('Save result as',
                        this._textInput(node.assign || '', (next) => mutate((target) => {
                            const trimmed = next.trim();
                            if (trimmed) target.assign = trimmed;
                            else delete target.assign;
                        }), { placeholder: descriptor.defaultAssign || 'result' }),
                        'Later nodes read it with a variables binding.'));
                }
            }
        }

        panel.append(button('vge-btn danger', 'Delete node', () => this.deleteNode(node.id)));
        return panel;
    }

    _suggestionListFor(node, descriptor, arg, values) {
        const componentIndex = descriptor.args.findIndex((entry) => entry.kind === 'component-id');
        const componentId = componentIndex >= 0 ? values[componentIndex] : null;
        const component = (this._api()?.getComponents?.(this.target) || [])
            .find((candidate) => candidate?.id === componentId);
        const definition = component
            ? this._definitions().find((entry) => entry.type === component.type)
            : null;
        const names = arg.kind === 'action-name'
            ? Object.keys(definition?.actions || {})
            : Object.keys(definition?.propertySchema || {});
        if (!names.length) return null;
        const listId = `vge-list-${this.componentId}-${node.id}-${arg.key}`;
        let list = this.root.querySelector?.(`#${CSS.escape(listId)}`);
        if (!list) {
            list = el('datalist');
            list.id = listId;
            this.root.append(list);
        }
        list.replaceChildren();
        for (const name of names) list.append(new Option(name, name));
        return listId;
    }

    _buildGraphInspector(analysis) {
        const panel = el('div', 'vge-panel');
        panel.append(el('div', 'vge-panel-title', 'Graph'));
        panel.append(el('div', 'vge-panel-description',
            'Select a node to edit it. Drag from a node\'s right port onto another node to connect; drop on empty space to disconnect.'));

        const grants = this._grants();
        const grantsBox = el('div', 'vge-grants');
        grantsBox.append(el('div', 'vge-panel-subtitle', 'Grants'));
        if (!analysis.requiredGrants.length) {
            grantsBox.append(el('div', 'vge-field-note', 'This graph needs no grants yet.'));
        }
        for (const grant of analysis.requiredGrants) {
            const row = el('div', 'vge-grant-row');
            row.append(el('span', `vge-grant-dot ${grants.includes(grant) ? 'ok' : 'missing'}`));
            row.append(el('code', null, grant));
            grantsBox.append(row);
        }
        if (analysis.missingGrants.length) {
            grantsBox.append(button('vge-btn small', 'Enable missing grants',
                () => void this.enableGrants(analysis.missingGrants)));
        }
        panel.append(grantsBox);

        const issues = [
            ...analysis.graphIssues.map((issue) => ({ ...issue, nodeId: null })),
            ...[...analysis.nodeIssues].flatMap(([nodeId, list]) =>
                list.map((issue) => ({ ...issue, nodeId })))
        ];
        panel.append(el('div', 'vge-panel-subtitle',
            issues.length ? `Diagnostics (${issues.length})` : 'Diagnostics'));
        if (!issues.length) {
            panel.append(el('div', 'vge-field-note', 'No issues. The graph validates cleanly.'));
        }
        for (const issue of issues.slice(0, 30)) {
            const row = button(`vge-issue ${issue.severity}`,
                issue.nodeId ? `${issue.nodeId}: ${issue.message}` : issue.message,
                issue.nodeId ? () => {
                    this.selectedId = issue.nodeId;
                    this.render();
                } : null);
            panel.append(row);
        }
        return panel;
    }

    // -------------------------------------------------------------- overlays

    _buildRecipesOverlay() {
        const overlay = el('div', 'vge-overlay');
        const box = el('div', 'vge-overlay-box');
        const head = el('div', 'vge-overlay-head');
        head.append(el('span', 'vge-panel-title', 'Recipes'));
        head.append(button('vge-btn small', 'Close', () => {
            this.overlay = null;
            this.render();
        }));
        box.append(head);
        box.append(el('div', 'vge-field-note',
            'Working starting points for common builds. Insert adds below your current nodes; Replace starts over.'));
        const list = el('div', 'vge-recipe-list');
        for (const recipe of VISUAL_GRAPH_RECIPES) {
            const card = el('div', 'vge-recipe');
            card.append(el('div', 'vge-recipe-name', recipe.name));
            card.append(el('div', 'vge-recipe-description', recipe.description));
            const meta = el('div', 'vge-recipe-meta');
            for (const grant of recipe.grants) meta.append(el('span', 'vge-grant-tag', grant));
            card.append(meta);
            for (const fill of recipe.fill) {
                card.append(el('div', 'vge-recipe-fill', `Fill in: ${fill}`));
            }
            for (const requirement of recipe.requires || []) {
                card.append(el('div', 'vge-recipe-fill', `Pair with: ${requirement}`));
            }
            const actions = el('div', 'vge-recipe-actions');
            actions.append(button('vge-btn small', 'Insert',
                () => this.insertRecipe(recipe)));
            actions.append(button('vge-btn small primary', 'Replace',
                () => this.insertRecipe(recipe, { replace: true })));
            card.append(actions);
            list.append(card);
        }
        box.append(list);
        overlay.append(box);
        return overlay;
    }

    _buildJsonOverlay() {
        const overlay = el('div', 'vge-overlay');
        const box = el('div', 'vge-overlay-box');
        const head = el('div', 'vge-overlay-head');
        head.append(el('span', 'vge-panel-title', 'Graph JSON'));
        head.append(button('vge-btn small', 'Close', () => {
            this.overlay = null;
            this.render();
        }));
        box.append(head);
        const area = el('textarea', 'vge-textarea vge-json');
        try {
            area.value = JSON.stringify(this.working, null, 2);
        } catch {
            area.value = '{}';
        }
        area.addEventListener('keydown', (event) => event.stopPropagation());
        box.append(area);
        const actions = el('div', 'vge-overlay-actions');
        actions.append(button('vge-btn primary', 'Load into editor', () => {
            try {
                const parsed = JSON.parse(area.value);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    throw new Error('Graph JSON must be an object');
                }
                this.working = ensureVisualGraphLayout({
                    ...parsed,
                    version: parsed.version ?? 1,
                    nodes: Array.isArray(parsed.nodes) ? parsed.nodes : []
                });
                this.overlay = null;
                this.selectedId = null;
                this.markDirty();
                this.render();
            } catch (error) {
                area.setCustomValidity?.(error?.message || 'Enter valid JSON.');
                area.reportValidity?.();
            }
        }));
        box.append(actions);
        overlay.append(box);
        return overlay;
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        for (const [type, listener] of this._documentListeners) {
            document.removeEventListener(type, listener);
        }
        this._documentListeners = [];
        this.owner.sessions.delete(this);
        this.root = null;
        this.canvas = null;
        this.plane = null;
        this.svg = null;
        this.win = null;
    }
}

/**
 * Managed-window owner for the Behavior visual graph editor. One window per
 * (target, component); the components module owns the instance so grant and
 * property writes always go through the live permission-checked API.
 */
export class VisualGraphEditorWindow {
    constructor(grid) {
        this.grid = grid;
        this.sessions = new Set();
        this.windowManager = null;
        this.disposeKind = null;
        this.destroyed = false;
        this._onComponentChanged = null;
        // Reload-carried view state keyed by session, consumed exactly once
        // by the next session built for the same component (whether that
        // build comes from placed-window adoption or the reopen pass).
        this._carriedState = new Map();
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
            VISUAL_GRAPH_WINDOW_KIND,
            (params) => this._buildOptions(params || {})
        );
        if (!this._onComponentChanged) {
            this._onComponentChanged = ({ target } = {}) => {
                for (const session of [...this.sessions]) {
                    if (!session.root?.isConnected) {
                        session.destroy();
                        continue;
                    }
                    if (target && (target.kind !== session.target.kind
                        || String(target.id) !== session.target.id)) continue;
                    session.onComponentChanged();
                }
            };
            this.grid.modules.on?.('component:changed', this._onComponentChanged);
        }
        // Placed windows were re-adopted by registerWindowKind above and
        // consumed their carried state inside the builder; whatever remains
        // belonged to desktop windows the kind disposer discarded on unload.
        this._reopenCarriedSessions();
        return true;
    }

    _windowFor(params) {
        const key = visualGraphSessionKey(params);
        return [...(this.windowManager?.windows || [])].find((win) =>
            win.kind === VISUAL_GRAPH_WINDOW_KIND
            && visualGraphSessionKey(win.params || {}) === key) || null;
    }

    _reopenCarriedSessions() {
        for (const [key, carried] of [...this._carriedState]) {
            if (carried.placed === true) {
                // Its anchor was not re-adopted (entity gone or still
                // loading); a placed view cannot be conjured from here.
                this._carriedState.delete(key);
                continue;
            }
            if (this._windowFor(carried.params)) {
                this._carriedState.delete(key);
                continue;
            }
            this.open(
                {
                    kind: carried.params.targetKind,
                    id: carried.params.targetId
                },
                carried.params.componentId
            );
        }
        this._carriedState.clear();
    }

    /** Serializable view state of every open editor, for reload carry-over. */
    exportSessions() {
        return [...this.sessions]
            .filter((session) => !session.destroyed && session.root?.isConnected)
            .map((session) => session.exportCarriedState(
                !!this._windowFor({
                    targetKind: session.target.kind,
                    targetId: session.target.id,
                    componentId: session.componentId
                })?.entityId));
    }

    /** Stash carried state; call before init() so adoption can consume it. */
    restoreSessions(snapshots) {
        for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
            if (!snapshot?.params) continue;
            this._carriedState.set(visualGraphSessionKey(snapshot.params), snapshot);
        }
    }

    open(target, componentId) {
        if (!this.init()) return null;
        const params = {
            targetKind: target?.kind === 'space' ? 'space' : 'object',
            targetId: String(target?.id ?? ''),
            componentId: String(componentId ?? '')
        };
        const existing = [...(this.windowManager?.windows || [])].find((win) =>
            win.kind === VISUAL_GRAPH_WINDOW_KIND
            && win.params?.targetKind === params.targetKind
            && String(win.params?.targetId) === params.targetId
            && String(win.params?.componentId) === params.componentId);
        if (existing) {
            existing.activate?.();
            return existing;
        }
        return this.grid.modules.get('core.ui')?.api?.createWindow?.({
            ...this._buildOptions(params),
            kind: VISUAL_GRAPH_WINDOW_KIND,
            params,
            x: Math.max(16, Math.round((globalThis.innerWidth || 1280) / 2 - 470)),
            y: 48
        }) || null;
    }

    _buildOptions(params) {
        const session = new VisualGraphSession(this, params);
        this.sessions.add(session);
        const content = session.build();
        return {
            title: 'Visual Graph',
            content,
            width: 940,
            height: 620,
            minWidth: 700,
            minHeight: 440,
            privatePlacement: true,
            onDispose: () => session.destroy()
        };
    }

    /**
     * No window is ever close()d from lifecycle teardown: closing an owned
     * placed window retracts its core:window entity and persists/broadcasts
     * the removal, which a module reload or unload must not do. The kind
     * disposer takes the platform path instead — it discards this kind's
     * desktop windows (running their onDispose) and detaches placed views
     * while PRESERVING their anchors for re-adoption. Reload continuity is
     * state-based: exportSessions() before this, restoreSessions() after.
     */
    destroy({ reloading = false } = {}) {
        if (this.destroyed) return;
        this.destroyed = true;
        this.disposeKind?.();
        this.disposeKind = null;
        for (const session of [...this.sessions]) session.destroy();
        this.sessions.clear();
        this._carriedState.clear();
        if (this._onComponentChanged) {
            this.grid.modules.off?.('component:changed', this._onComponentChanged);
            this._onComponentChanged = null;
        }
        this.windowManager = null;
        if (!reloading) {
            globalThis.document?.getElementById?.(STYLE_ID)?.remove?.();
        }
    }

    _injectStyles() {
        if (document.getElementById?.(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            ${TARGET_PICKER_STYLES}
            .vge-root { display:flex;flex-direction:column;height:100%;min-height:0;color:#e5e7eb;font:12px/1.4 Inter,system-ui,sans-serif;outline:none; }
            .vge-toolbar { display:flex;align-items:center;gap:10px;padding:8px 10px;border-bottom:1px solid rgba(255,255,255,.1);flex-wrap:wrap; }
            .vge-title { display:flex;flex-direction:column;min-width:0; }
            .vge-title-name { font-weight:700;color:#f8fafc; }
            .vge-title-target { color:#64748b;font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis; }
            .vge-stats { display:flex;align-items:center;gap:6px;flex:1;flex-wrap:wrap; }
            .vge-chip { border:1px solid rgba(255,255,255,.14);border-radius:999px;padding:2px 8px;font-size:10px;color:#cbd5e1;background:rgba(255,255,255,.05); }
            .vge-chip.ok { border-color:rgba(74,222,128,.5);color:#bbf7d0; }
            .vge-chip.warn { border-color:rgba(251,191,36,.5);color:#fde68a; }
            .vge-chip.error { border-color:rgba(248,113,113,.55);color:#fecaca; }
            .vge-chip.dirty { border-color:rgba(129,140,248,.55);color:#c7d2fe; }
            .vge-actions { display:flex;align-items:center;gap:6px; }
            .vge-btn { border:1px solid rgba(255,255,255,.16);border-radius:6px;background:rgba(255,255,255,.08);color:#e5e7eb;padding:5px 10px;font:inherit;cursor:pointer; }
            .vge-btn:hover:not(:disabled) { background:rgba(99,102,241,.24);border-color:rgba(129,140,248,.5); }
            .vge-btn.primary { background:#4f46e5;border-color:#6366f1;color:#fff; }
            .vge-btn.danger { color:#fecaca; }
            .vge-btn.small { padding:3px 8px;font-size:11px; }
            .vge-btn:disabled { opacity:.45;cursor:not-allowed; }
            .vge-banners:empty { display:none; }
            .vge-banners { display:flex;flex-direction:column;gap:4px;padding:6px 10px 0; }
            .vge-banner { border-radius:6px;padding:5px 8px;font-size:11px;display:flex;align-items:center;gap:8px; }
            .vge-banner.error { background:rgba(239,68,68,.12);border:1px solid rgba(248,113,113,.3);color:#fecaca; }
            .vge-banner.warn { background:rgba(245,158,11,.12);border:1px solid rgba(251,191,36,.3);color:#fde68a; }
            .vge-banner.info { background:rgba(59,130,246,.1);border:1px solid rgba(96,165,250,.25);color:#bfdbfe; }
            .vge-banner.ok { background:rgba(34,197,94,.12);border:1px solid rgba(74,222,128,.3);color:#bbf7d0; }
            .vge-main { position:relative;display:grid;grid-template-columns:190px minmax(0,1fr) 250px;gap:0;flex:1;min-height:0; }
            .vge-palette { border-right:1px solid rgba(255,255,255,.1);display:flex;flex-direction:column;min-height:0; }
            .vge-search { margin:8px;box-sizing:border-box;width:calc(100% - 16px);border:1px solid rgba(255,255,255,.16);border-radius:6px;background:#111827;color:#f8fafc;padding:5px 8px;font:inherit; }
            .vge-palette-list { overflow:auto;flex:1;min-height:0;padding:0 8px 8px; }
            .vge-palette-group { color:#94a3b8;text-transform:uppercase;letter-spacing:.08em;font-size:9px;font-weight:700;margin:9px 0 4px; }
            .vge-palette-item { display:flex;flex-direction:column;align-items:flex-start;gap:1px;width:100%;text-align:left;border:1px solid transparent;border-radius:6px;background:transparent;color:#e5e7eb;padding:4px 6px;font:inherit;cursor:pointer; }
            .vge-palette-item:hover { background:rgba(99,102,241,.16);border-color:rgba(129,140,248,.4); }
            .vge-palette-label { min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
            .vge-grant-tag { color:#818cf8;font-size:9px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap; }
            .vge-canvas { position:relative;overflow:hidden;background:radial-gradient(rgba(148,163,184,.14) 1px, transparent 1px);background-size:22px 22px;background-color:#0b1120;min-width:0;min-height:0;touch-action:none; }
            .vge-plane { position:absolute;left:0;top:0; }
            .vge-wires { position:absolute;left:0;top:0;pointer-events:none; }
            .vge-wire { fill:none;stroke-width:1.8;opacity:.85; }
            .vge-wire.preview { stroke-dasharray:5 4;opacity:.7; }
            .vge-canvas-hint { position:absolute;left:50%;top:44%;transform:translate(-50%,-50%);color:#64748b;max-width:280px;text-align:center;pointer-events:none; }
            .vge-node { position:absolute;box-sizing:border-box;border:1px solid rgba(255,255,255,.16);border-radius:8px;background:rgba(15,23,42,.94);padding:6px 10px;cursor:grab;user-select:none;box-shadow:0 3px 10px rgba(0,0,0,.35); }
            .vge-node:active { cursor:grabbing; }
            .vge-node.selected { border-color:#818cf8;box-shadow:0 0 0 1px #818cf8,0 3px 10px rgba(0,0,0,.35); }
            .vge-node.has-error { border-color:rgba(248,113,113,.75); }
            .vge-node.has-warning { border-color:rgba(251,191,36,.6); }
            .vge-node.kind-event { background:rgba(30,27,75,.94); }
            .vge-node.kind-branch { background:rgba(45,31,20,.94); }
            .vge-node-head { display:flex;align-items:center;gap:6px; }
            .vge-node-title { font-weight:650;color:#f8fafc;min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
            .vge-node-sub { color:#94a3b8;font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-height:13px; }
            .vge-node-assign { color:#a5b4fc;font-size:10px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
            .vge-grant-dot { width:8px;height:8px;border-radius:999px;flex:none; }
            .vge-grant-dot.ok { background:#4ade80; }
            .vge-grant-dot.missing { background:#fbbf24; }
            .vge-port { position:absolute;width:12px;height:12px;border-radius:999px;border:2px solid #0b1120;background:#64748b;cursor:crosshair; }
            .vge-port.in { left:-7px;top:${PORT_Y.in - 6}px;background:#94a3b8;cursor:default; }
            .vge-port.out.next { right:-7px;top:${PORT_Y.next - 6}px;background:${EDGE_COLORS.next}; }
            .vge-port.out.then { right:-7px;top:${PORT_Y.then - 6}px;background:${EDGE_COLORS.then}; }
            .vge-port.out.else { right:-7px;top:${PORT_Y.else - 6}px;background:${EDGE_COLORS.else}; }
            .vge-inspector { border-left:1px solid rgba(255,255,255,.1);overflow:auto;min-height:0; }
            .vge-panel { display:flex;flex-direction:column;gap:8px;padding:10px; }
            .vge-panel-title { font-weight:700;color:#f8fafc;display:flex;align-items:center;gap:6px;justify-content:space-between; }
            .vge-panel-subtitle { color:#94a3b8;text-transform:uppercase;letter-spacing:.08em;font-size:9px;font-weight:700;margin-top:4px; }
            .vge-panel-description { color:#94a3b8;font-size:11px; }
            .vge-node-id { color:#64748b;font-size:10px;overflow:hidden;text-overflow:ellipsis; }
            .vge-field { display:flex;flex-direction:column;gap:3px; }
            .vge-field-label { color:#cbd5e1;font-size:11px; }
            .vge-field-note { color:#64748b;font-size:9px; }
            .vge-input, .vge-select, .vge-textarea { box-sizing:border-box;width:100%;border:1px solid rgba(255,255,255,.16);border-radius:6px;background:#111827;color:#f8fafc;padding:5px 7px;font:inherit; }
            .vge-textarea { resize:vertical;min-height:52px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px; }
            .vge-textarea.vge-json { flex:1;min-height:200px; }
            .vge-input:focus, .vge-select:focus, .vge-textarea:focus, .vge-search:focus { outline:2px solid rgba(129,140,248,.55);outline-offset:1px; }
            .vge-checkbox { accent-color:#6366f1; }
            .vge-inline { display:flex;align-items:center;gap:6px; }
            .vge-value, .vge-any, .vge-binding, .vge-component-pick, .vge-timer-options { display:flex;flex-direction:column;gap:4px; }
            .vge-source { width:auto;align-self:flex-start;padding:2px 6px;font-size:10px; }
            .vge-transform-patch { display:flex;flex-direction:column;gap:6px; }
            .vge-patch-row { display:flex;flex-direction:column;gap:4px;border:1px solid rgba(255,255,255,.08);border-radius:6px;padding:5px; }
            .vge-axes { display:grid;grid-template-columns:1fr 1fr 1fr;gap:4px; }
            .vge-grants { display:flex;flex-direction:column;gap:4px; }
            .vge-grant-row { display:flex;align-items:center;gap:6px;font-size:10px;color:#cbd5e1; }
            .vge-issue { text-align:left;border:1px solid rgba(255,255,255,.1);border-radius:6px;background:rgba(255,255,255,.03);color:#e5e7eb;padding:4px 7px;font:10px/1.35 inherit;cursor:pointer; }
            .vge-issue.error { border-color:rgba(248,113,113,.4);color:#fecaca; }
            .vge-issue.warning { border-color:rgba(251,191,36,.35);color:#fde68a; }
            .vge-issue:hover { background:rgba(99,102,241,.15); }
            .vge-empty { color:#64748b;padding:8px; }
            .vge-overlay { position:absolute;inset:0;background:rgba(2,6,23,.72);display:flex;align-items:center;justify-content:center;padding:16px;z-index:5; }
            .vge-overlay-box { display:flex;flex-direction:column;gap:8px;background:#0f172a;border:1px solid rgba(129,140,248,.35);border-radius:10px;padding:12px;max-width:640px;width:100%;max-height:100%;overflow:auto; }
            .vge-overlay-head { display:flex;align-items:center;justify-content:space-between;gap:8px; }
            .vge-overlay-actions { display:flex;justify-content:flex-end;gap:6px; }
            .vge-recipe-list { display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:8px; }
            .vge-recipe { border:1px solid rgba(255,255,255,.12);border-radius:8px;background:rgba(15,23,42,.85);padding:8px;display:flex;flex-direction:column;gap:5px; }
            .vge-recipe-name { font-weight:650;color:#f8fafc; }
            .vge-recipe-description { color:#94a3b8;font-size:10px; }
            .vge-recipe-meta { display:flex;flex-wrap:wrap;gap:5px; }
            .vge-recipe-fill { color:#fde68a;font-size:9px; }
            .vge-recipe-actions { display:flex;gap:6px;margin-top:2px; }
        `;
        document.head.appendChild(style);
    }
}
