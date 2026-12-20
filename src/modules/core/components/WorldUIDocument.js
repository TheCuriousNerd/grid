// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const NODE_TYPES = new Set([
    'canvas', 'panel', 'text', 'image', 'button', 'input', 'scroll'
]);
const EVENT_KINDS = Object.freeze(['activate', 'input', 'change', 'focus', 'blur']);
const NAVIGATION_DIRECTIONS = Object.freeze([
    'next', 'previous', 'up', 'down', 'left', 'right'
]);
const EVENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export const WORLD_UI_LIMITS = Object.freeze({
    maxNodes: 256,
    maxDepth: 16,
    maxChildren: 64,
    maxTextLength: 4096,
    maxInputLength: 1024,
    maxEventsPerSecond: 32,
    maxPayloadBytes: 4096
});
export const WORLD_UI_LOCALIZATION_HOOK = 'world-ui:localize';

function plainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function finite(value, fallback, min = -Infinity, max = Infinity) {
    const number = value === null || value === undefined
        || (typeof value === 'string' && value.trim() === '')
        ? NaN
        : Number(value);
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function integer(value, fallback, min, max) {
    return Math.round(finite(value, fallback, min, max));
}

function text(value, maxLength) {
    return String(value ?? '').slice(0, maxLength);
}

function eventName(value, path) {
    const name = text(value, 128).trim();
    if (!name) return '';
    if (!EVENT_NAME_PATTERN.test(name)) {
        throw new TypeError(`${path} must use letters, numbers, '.', ':', '_' or '-'`);
    }
    return name;
}

function nodeId(value, fallback, path) {
    const id = text(value || fallback, 128).trim();
    if (!EVENT_NAME_PATTERN.test(id)) {
        throw new TypeError(`${path} must be a stable identifier`);
    }
    return id;
}

function clone(value, fallback = null) {
    try {
        return typeof structuredClone === 'function'
            ? structuredClone(value)
            : JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

function normalizeLocalizedText(value, limits) {
    if (plainObject(value)) {
        return {
            key: text(value.key, 256),
            fallback: text(value.fallback, limits.maxTextLength)
        };
    }
    return { key: '', fallback: text(value, limits.maxTextLength) };
}

function normalizeAnchor(value) {
    if (!plainObject(value)) return null;
    return {
        x: finite(value.x, 0.5, 0, 1),
        y: finite(value.y, 0.5, 0, 1),
        pivotX: finite(value.pivotX, 0.5, 0, 1),
        pivotY: finite(value.pivotY, 0.5, 0, 1),
        offsetX: finite(value.offsetX, 0, -4096, 4096),
        offsetY: finite(value.offsetY, 0, -4096, 4096)
    };
}

function normalizeNavigation(value = {}) {
    const source = plainObject(value) ? value : {};
    return Object.fromEntries(NAVIGATION_DIRECTIONS.map((direction) => [
        direction,
        text(source[direction], 128).trim()
    ]));
}

function normalizeEvents(value = {}, legacy = '', type = 'panel', path = 'event') {
    const source = plainObject(value) ? value : {};
    const fallback = eventName(legacy, path);
    return Object.fromEntries(EVENT_KINDS.map((kind) => [
        kind,
        eventName(
            source[kind] ?? (
                (type === 'button' && kind === 'activate')
                || (type === 'input' && (kind === 'input' || kind === 'change'))
                    ? fallback
                    : ''
            ),
            `${path}s.${kind}`
        )
    ]));
}

function normalizeStyle(value = {}) {
    const source = plainObject(value) ? value : {};
    const result = {
        display: ['block', 'flex', 'grid'].includes(source.display) ? source.display : 'block',
        direction: ['row', 'column'].includes(source.direction) ? source.direction : 'column',
        align: ['start', 'center', 'end', 'stretch'].includes(source.align)
            ? source.align : 'stretch',
        justify: ['start', 'center', 'end', 'space-between', 'space-around'].includes(source.justify)
            ? source.justify : 'start',
        wrap: source.wrap === true,
        gridColumns: integer(source.gridColumns, 1, 1, 16),
        gridRows: integer(source.gridRows, 1, 1, 16),
        overflow: ['visible', 'hidden', 'auto', 'scroll'].includes(source.overflow)
            ? source.overflow : 'visible',
        textAlign: ['left', 'center', 'right'].includes(source.textAlign)
            ? source.textAlign : 'left',
        flexGrow: finite(source.flexGrow, 0, 0, 100),
        zIndex: integer(source.zIndex, 0, -1000, 1000),
        width: finite(source.width, null, 0, 4096),
        height: finite(source.height, null, 0, 4096),
        minWidth: finite(source.minWidth, null, 0, 4096),
        minHeight: finite(source.minHeight, null, 0, 4096),
        gap: finite(source.gap, 0, 0, 256),
        padding: finite(source.padding, 0, 0, 256),
        radius: finite(source.radius, 0, 0, 512),
        fontSize: finite(source.fontSize, 16, 8, 128),
        color: /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(source.color || '')
            ? source.color : '#f8fafc',
        background: /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(source.background || '')
            ? source.background : '#00000000',
        opacity: finite(source.opacity, 1, 0, 1),
        pointerEvents: source.pointerEvents !== false
    };
    return result;
}

function normalizeNode(raw, state, depth) {
    if (!plainObject(raw)) throw new TypeError('World UI nodes must be objects');
    if (depth > state.limits.maxDepth) {
        throw new RangeError(`World UI depth exceeds ${state.limits.maxDepth}`);
    }
    if (++state.count > state.limits.maxNodes) {
        throw new RangeError(`World UI node count exceeds ${state.limits.maxNodes}`);
    }
    const type = String(raw.type || 'panel');
    if (!NODE_TYPES.has(type)) throw new TypeError(`Unsupported World UI node type '${type}'`);
    const id = nodeId(raw.id, `node-${state.count}`, 'World UI node id');
    if (state.ids.has(id)) throw new TypeError(`Duplicate World UI node id '${id}'`);
    state.ids.add(id);

    const children = Array.isArray(raw.children) ? raw.children : [];
    if (children.length > state.limits.maxChildren) {
        throw new RangeError(
            `World UI node '${id}' exceeds ${state.limits.maxChildren} children`
        );
    }
    const node = {
        id,
        type,
        label: normalizeLocalizedText(raw.label ?? raw.text ?? '', state.limits),
        ariaLabel: normalizeLocalizedText(raw.ariaLabel ?? raw.label ?? raw.text ?? '', state.limits),
        style: normalizeStyle(raw.style),
        anchor: normalizeAnchor(raw.anchor),
        visible: raw.visible !== false,
        enabled: raw.enabled !== false,
        tabIndex: integer(raw.tabIndex, type === 'button' || type === 'input' ? 0 : -1, -1, 32767),
        event: eventName(raw.event, `World UI node '${id}' event`),
        events: normalizeEvents(
            raw.events,
            raw.event,
            type,
            `World UI node '${id}' event`
        ),
        navigation: normalizeNavigation(raw.navigation),
        value: text(raw.value, state.limits.maxInputLength),
        placeholder: normalizeLocalizedText(raw.placeholder || '', state.limits),
        inputType: ['text', 'number', 'email', 'password', 'search'].includes(raw.inputType)
            ? raw.inputType : 'text',
        maxLength: integer(
            raw.maxLength,
            state.limits.maxInputLength,
            1,
            state.limits.maxInputLength
        ),
        asset: plainObject(raw.asset) && /^[a-f0-9]{64}$/i.test(raw.asset.hash || '')
            ? {
                hash: String(raw.asset.hash).toLowerCase(),
                name: text(raw.asset.name, 512),
                type: text(raw.asset.type, 128),
                size: Math.max(0, Number(raw.asset.size) || 0)
            }
            : null,
        alt: normalizeLocalizedText(raw.alt || '', state.limits),
        children: children.map((child) => normalizeNode(child, state, depth + 1))
    };
    if (type === 'text' || type === 'button') node.value = '';
    if (type !== 'image') node.asset = null;
    if (type !== 'input') {
        node.placeholder = { key: '', fallback: '' };
        node.maxLength = state.limits.maxInputLength;
    }
    return node;
}

function validateReferences(root, state, initialFocus) {
    if (initialFocus && !state.ids.has(initialFocus)) {
        throw new TypeError(`World UI initial focus references unknown node '${initialFocus}'`);
    }
    const visit = (node) => {
        for (const direction of NAVIGATION_DIRECTIONS) {
            const target = node.navigation[direction];
            if (target && !state.ids.has(target)) {
                throw new TypeError(
                    `World UI node '${node.id}' navigation.${direction} references unknown node '${target}'`
                );
            }
        }
        for (const child of node.children) visit(child);
    };
    visit(root);
}

export function normalizeWorldUIDocument(raw = {}, options = {}) {
    const limits = { ...WORLD_UI_LIMITS, ...(options.limits || {}) };
    const source = plainObject(raw) ? raw : {};
    if (source.version !== undefined && Number(source.version) !== 1) {
        throw new TypeError(`Unsupported World UI document version '${String(source.version)}'`);
    }
    const state = { limits, count: 0, ids: new Set() };
    const root = normalizeNode(source.root || {
        id: 'root',
        type: 'canvas',
        children: []
    }, state, 0);
    if (root.type !== 'canvas') {
        throw new TypeError('A World UI document root must be a canvas node');
    }
    const initialFocus = text(source.initialFocus, 128).trim();
    validateReferences(root, state, initialFocus);
    return {
        version: 1,
        id: text(source.id || 'world-ui', 128),
        localeNamespace: text(source.localeNamespace, 128),
        initialFocus,
        width: integer(source.width, 640, 64, 2048),
        height: integer(source.height, 360, 64, 2048),
        pixelsPerUnit: finite(source.pixelsPerUnit, 100, 10, 1000),
        root,
        nodeCount: state.count
    };
}

function localized(
    value,
    localize,
    namespace,
    metadata = {},
    maxLength = WORLD_UI_LIMITS.maxTextLength
) {
    const fallback = String(value?.fallback || '');
    if (!value?.key || typeof localize !== 'function') return fallback;
    const key = namespace ? `${namespace}.${value.key}` : value.key;
    try {
        const translated = localize(key, fallback, metadata);
        if (translated && typeof translated.then === 'function') {
            return Promise.resolve(translated)
                .then((result) => typeof result === 'string'
                    ? text(result, maxLength)
                    : fallback)
                .catch(() => fallback);
        }
        return typeof translated === 'string' ? text(translated, maxLength) : fallback;
    } catch {
        return fallback;
    }
}

function assignLocalized(element, property, value, context, node) {
    const result = localized(
        value,
        context.localize,
        context.model.localeNamespace,
        {
            documentId: context.model.id,
            nodeId: node.id,
            property
        },
        context.limits.maxTextLength
    );
    if (result && typeof result.then === 'function') {
        element[property] = String(value?.fallback || '');
        void result.then((translation) => {
            if (!context.destroyed && context.nodes.get(node.id) === element) {
                element[property] = translation;
            }
        });
    } else {
        element[property] = result;
    }
}

function setStyles(element, style, anchor = null) {
    element.style.boxSizing = 'border-box';
    element.style.display = style.display;
    element.style.position = anchor ? 'absolute' : 'relative';
    if (anchor) {
        element.style.left = `${anchor.x * 100}%`;
        element.style.top = `${anchor.y * 100}%`;
        element.style.transform = `translate(${-anchor.pivotX * 100}%, ${-anchor.pivotY * 100}%) ` +
            `translate(${anchor.offsetX}px, ${anchor.offsetY}px)`;
    }
    if (style.display === 'flex') {
        element.style.flexDirection = style.direction;
        element.style.flexWrap = style.wrap ? 'wrap' : 'nowrap';
    }
    if (style.display === 'grid') {
        element.style.gridTemplateColumns = `repeat(${style.gridColumns}, minmax(0, 1fr))`;
        element.style.gridTemplateRows = `repeat(${style.gridRows}, minmax(0, auto))`;
    }
    element.style.alignItems = style.align === 'start' ? 'flex-start'
        : style.align === 'end' ? 'flex-end' : style.align;
    element.style.justifyContent = style.justify === 'start' ? 'flex-start'
        : style.justify === 'end' ? 'flex-end' : style.justify;
    if (style.width !== null) element.style.width = `${style.width}px`;
    if (style.height !== null) element.style.height = `${style.height}px`;
    if (style.minWidth !== null) element.style.minWidth = `${style.minWidth}px`;
    if (style.minHeight !== null) element.style.minHeight = `${style.minHeight}px`;
    element.style.gap = `${style.gap}px`;
    element.style.padding = `${style.padding}px`;
    element.style.borderRadius = `${style.radius}px`;
    element.style.fontSize = `${style.fontSize}px`;
    element.style.color = style.color;
    element.style.background = style.background;
    element.style.opacity = String(style.opacity);
    element.style.overflow = style.overflow;
    element.style.textAlign = style.textAlign;
    element.style.flexGrow = String(style.flexGrow);
    element.style.zIndex = String(style.zIndex);
    element.style.pointerEvents = style.pointerEvents ? 'auto' : 'none';
}

function payloadBytes(value) {
    try {
        return new TextEncoder().encode(JSON.stringify(value)).byteLength;
    } catch {
        return Infinity;
    }
}

class EventBudget {
    constructor(limits, now = () => Date.now()) {
        this.limits = limits;
        this.now = now;
        this.times = [];
        this.dropped = 0;
    }

    accept(payload) {
        if (payloadBytes(payload) > this.limits.maxPayloadBytes) {
            this.dropped++;
            return false;
        }
        const cutoff = this.now() - 1000;
        while (this.times.length && this.times[0] <= cutoff) this.times.shift();
        if (this.times.length >= this.limits.maxEventsPerSecond) {
            this.dropped++;
            return false;
        }
        this.times.push(this.now());
        return true;
    }
}

function renderNode(node, context, parentAvailable = true) {
    const document = context.document;
    const available = parentAvailable && node.visible && node.enabled;
    let element;
    if (node.type === 'button') element = document.createElement('button');
    else if (node.type === 'input') element = document.createElement('input');
    else if (node.type === 'image') element = document.createElement('img');
    else element = document.createElement('div');

    element.dataset.gridWorldUiNode = node.id;
    element.hidden = !node.visible;
    element.tabIndex = node.tabIndex;
    context.nodes.set(node.id, element);
    if (available) context.availableNodes.add(node.id);
    if (!node.enabled) element.setAttribute('aria-disabled', 'true');
    const ariaLabel = localized(node.ariaLabel, context.localize,
        context.model.localeNamespace, {
            documentId: context.model.id,
            nodeId: node.id,
            property: 'ariaLabel'
        }, context.limits.maxTextLength);
    if (ariaLabel && typeof ariaLabel.then === 'function') {
        element.setAttribute('aria-label', String(node.ariaLabel?.fallback || ''));
        void ariaLabel.then((translation) => {
            if (!context.destroyed && context.nodes.get(node.id) === element) {
                element.setAttribute('aria-label', translation);
            }
        });
    } else {
        element.setAttribute('aria-label', ariaLabel);
    }
    setStyles(element, node.style, node.anchor);
    if (!node.enabled) element.style.pointerEvents = 'none';
    if (node.type === 'canvas') {
        element.className = 'grid-world-ui';
        element.style.width = `${context.model.width}px`;
        element.style.height = `${context.model.height}px`;
        element.setAttribute('role', 'group');
    } else if (node.type === 'panel') {
        element.setAttribute('role', 'group');
    } else if (node.type === 'scroll') {
        if (node.style.overflow === 'visible') element.style.overflow = 'auto';
        element.setAttribute('role', 'region');
    } else if (node.type === 'text') {
        assignLocalized(element, 'textContent', node.label, context, node);
    } else if (node.type === 'button') {
        element.type = 'button';
        element.disabled = !node.enabled;
        assignLocalized(element, 'textContent', node.label, context, node);
        element.addEventListener('click', () => context.emit(node, 'activate', null));
    } else if (node.type === 'input') {
        element.type = node.inputType;
        element.disabled = !node.enabled;
        element.maxLength = node.maxLength;
        element.value = node.value;
        assignLocalized(element, 'placeholder', node.placeholder, context, node);
        element.addEventListener('input', () => context.emit(node, 'input', {
            value: String(element.value).slice(0, node.maxLength)
        }));
        element.addEventListener('change', () => context.emit(node, 'change', {
            value: String(element.value).slice(0, node.maxLength)
        }));
    } else if (node.type === 'image') {
        assignLocalized(element, 'alt', node.alt, context, node);
        if (node.asset && typeof context.resolveAssetURL === 'function') {
            Promise.resolve(context.resolveAssetURL(clone(node.asset)))
                .then((url) => {
                    if (!context.destroyed && typeof url === 'string') element.src = url;
                })
                .catch(() => {});
        }
    }
    if (node.tabIndex >= 0 && available) {
        context.focusable.push(node.id);
        element.addEventListener('focus', () => {
            context.activeNodeId = node.id;
            if (!context.suppressEvents) context.emit(node, 'focus', null);
        });
        element.addEventListener('blur', () => {
            if (context.activeNodeId === node.id) context.activeNodeId = null;
            if (!context.suppressEvents) context.emit(node, 'blur', null);
        });
        element.addEventListener('keydown', (event) => context.handleKeydown(node, event));
    }
    for (const child of node.children) {
        element.appendChild(renderNode(child, context, available));
    }
    return element;
}

/**
 * Render a validated document with native DOM constructors. Authored values
 * never become HTML, CSS text, script, or a remote URL.
 */
export function renderWorldUIDocument(raw, options = {}) {
    const model = normalizeWorldUIDocument(raw, options);
    const document = options.document || globalThis.document;
    if (!document?.createElement) throw new Error('World UI rendering requires a DOM document');
    const limits = { ...WORLD_UI_LIMITS, ...(options.limits || {}) };
    const budget = new EventBudget(limits, options.now);
    const context = {
        document,
        model,
        limits,
        localize: options.localize,
        resolveAssetURL: options.resolveAssetURL,
        nodes: new Map(),
        modelNodes: new Map(),
        availableNodes: new Set(),
        focusable: [],
        activeNodeId: null,
        suppressEvents: false,
        interactive: options.interactive !== false,
        destroyed: false,
        emit(node, kind, value) {
            if (context.destroyed || !context.interactive
                || !context.availableNodes.has(node.id)) return false;
            const payload = {
                version: 1,
                documentId: model.id,
                nodeId: node.id,
                event: node.events?.[kind] || kind,
                kind,
                value: clone(value, null)
            };
            if (!budget.accept(payload)) return false;
            try {
                options.onEvent?.(clone(payload));
            } catch {
                budget.dropped++;
                return false;
            }
            return true;
        },
        focus(nodeId) {
            if (context.destroyed || !context.interactive) return false;
            const id = String(nodeId || '');
            if (!context.focusable.includes(id)) return false;
            const node = context.nodes.get(id);
            if (!node?.focus) return false;
            node.focus();
            // Lightweight test DOMs do not dispatch native focus events.
            context.activeNodeId = id;
            return true;
        },
        moveFocus(direction, fromNodeId = null) {
            if (context.destroyed || !context.interactive
                || !NAVIGATION_DIRECTIONS.includes(direction)
                || context.focusable.length === 0) return false;
            const from = String(fromNodeId || context.activeNodeId || '');
            const authored = context.modelNodes.get(from)?.navigation?.[direction];
            if (authored && context.focus(authored)) return true;
            const currentIndex = context.focusable.indexOf(from);
            const backwards = direction === 'previous' || direction === 'left' || direction === 'up';
            const delta = backwards ? -1 : 1;
            const start = currentIndex >= 0
                ? currentIndex
                : backwards ? 0 : -1;
            const nextIndex = (start + delta + context.focusable.length)
                % context.focusable.length;
            return context.focus(context.focusable[nextIndex]);
        },
        handleKeydown(node, event) {
            if (!context.interactive || event?.defaultPrevented) return false;
            const direction = {
                ArrowUp: 'up',
                ArrowDown: 'down',
                ArrowLeft: 'left',
                ArrowRight: 'right',
                Home: 'next',
                End: 'previous'
            }[event?.key];
            if (!direction) return false;
            // Inputs retain native cursor/editing keys unless an explicit
            // authored edge asks navigation to leave that control.
            if (node.type === 'input' && !node.navigation?.[direction]) return false;
            const moved = event?.key === 'Home'
                ? context.focus(context.focusable[0])
                : event?.key === 'End'
                    ? context.focus(context.focusable.at(-1))
                    : context.moveFocus(direction, node.id);
            if (moved) {
                event?.preventDefault?.();
                event?.stopPropagation?.();
            }
            return moved;
        }
    };
    const indexModel = (node) => {
        context.modelNodes.set(node.id, node);
        for (const child of node.children) indexModel(child);
    };
    indexModel(model.root);
    const element = renderNode(model.root, context);
    element.inert = !context.interactive;
    element.dataset.gridWorldUiInteractive = context.interactive ? 'true' : 'false';
    const authoredFocusOrder = new Map(context.focusable.map((id, index) => [id, index]));
    context.focusable.sort((left, right) => {
        const a = context.modelNodes.get(left)?.tabIndex || 0;
        const b = context.modelNodes.get(right)?.tabIndex || 0;
        const aRank = a > 0 ? a : Number.MAX_SAFE_INTEGER;
        const bRank = b > 0 ? b : Number.MAX_SAFE_INTEGER;
        return aRank - bRank
            || authoredFocusOrder.get(left) - authoredFocusOrder.get(right);
    });
    return {
        model,
        element,
        nodes: context.nodes,
        get diagnostics() {
            return {
                nodeCount: model.nodeCount,
                focusableNodes: context.focusable.length,
                activeNodeId: context.activeNodeId,
                droppedEvents: budget.dropped,
                interactive: context.interactive
            };
        },
        setInteractive(enabled = true) {
            if (context.destroyed) return false;
            context.interactive = enabled !== false;
            element.inert = !context.interactive;
            element.dataset.gridWorldUiInteractive = context.interactive ? 'true' : 'false';
            if (!context.interactive && element.contains?.(document.activeElement)) {
                document.activeElement?.blur?.();
            }
            return true;
        },
        focus(nodeId) {
            return context.focus(nodeId);
        },
        focusInitial() {
            return (model.initialFocus && context.focus(model.initialFocus))
                || context.focus(context.focusable[0]);
        },
        navigate(direction, fromNodeId = null) {
            return context.moveFocus(String(direction || ''), fromNodeId);
        },
        activate(nodeId = context.activeNodeId) {
            const id = String(nodeId || '');
            const node = context.modelNodes.get(id);
            if (node?.type !== 'button' || !context.availableNodes.has(id)) return false;
            return context.emit(node, 'activate', null);
        },
        setValue(nodeId, value, { emit = false } = {}) {
            const id = String(nodeId || '');
            const node = context.modelNodes.get(id);
            const input = context.nodes.get(id);
            if (node?.type !== 'input' || !context.availableNodes.has(id) || !input) return false;
            input.value = text(value, node.maxLength);
            if (emit) context.emit(node, 'input', { value: input.value });
            return true;
        },
        captureState() {
            const inputs = {};
            const scroll = {};
            for (const [id, node] of context.modelNodes) {
                const rendered = context.nodes.get(id);
                if (!rendered) continue;
                if (node.type === 'input') {
                    inputs[id] = {
                        value: text(rendered.value, node.maxLength),
                        authoredValue: node.value
                    };
                }
                if (node.type === 'scroll') {
                    scroll[id] = {
                        left: finite(rendered.scrollLeft, 0, 0, 1_000_000),
                        top: finite(rendered.scrollTop, 0, 0, 1_000_000)
                    };
                }
            }
            return clone({
                version: 1,
                documentId: model.id,
                activeNodeId: context.activeNodeId,
                inputs,
                scroll
            }, null);
        },
        restoreState(state, { focus = true } = {}) {
            if (!plainObject(state) || state.version !== 1 || state.documentId !== model.id) {
                return false;
            }
            for (const [id, entry] of Object.entries(plainObject(state.inputs) ? state.inputs : {})) {
                const node = context.modelNodes.get(id);
                const rendered = context.nodes.get(id);
                if (node?.type !== 'input' || !rendered || !plainObject(entry)) continue;
                // A newly authored value wins over stale transient input.
                if (node.value !== text(entry.authoredValue, node.maxLength)) continue;
                rendered.value = text(entry.value, node.maxLength);
            }
            for (const [id, entry] of Object.entries(plainObject(state.scroll) ? state.scroll : {})) {
                const node = context.modelNodes.get(id);
                const rendered = context.nodes.get(id);
                if (node?.type !== 'scroll' || !rendered || !plainObject(entry)) continue;
                rendered.scrollLeft = finite(entry.left, 0, 0, 1_000_000);
                rendered.scrollTop = finite(entry.top, 0, 0, 1_000_000);
            }
            if (focus && state.activeNodeId) {
                context.suppressEvents = true;
                try {
                    context.focus(state.activeNodeId);
                } finally {
                    context.suppressEvents = false;
                }
            }
            return true;
        },
        destroy({ removeElement = true } = {}) {
            if (context.destroyed) return false;
            context.destroyed = true;
            if (removeElement) element.remove?.();
            context.nodes.clear();
            context.modelNodes.clear();
            context.availableNodes.clear();
            context.focusable.length = 0;
            context.activeNodeId = null;
            return true;
        }
    };
}
