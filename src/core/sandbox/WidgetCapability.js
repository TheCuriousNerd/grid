// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Managed widgets expose bounded text and button declarations. Their DOM,
// placement settings and owner-aware registrations stay entirely in the host.
const PLACEMENTS = new Set(['top-left', 'top-center', 'top-right', 'bottom-left', 'bottom-center', 'bottom-right']);
const ID = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;
const CONTROL = /[\p{Cc}\p{Cf}]/u;

function fields(value, required, optional = []) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
        required.some(key => !Object.hasOwn(value, key)) || Reflect.ownKeys(value).some(key =>
            typeof key !== 'string' || ![...required, ...optional].includes(key) ||
            !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))) {
        throw new Error('Invalid sandbox widget fields');
    }
}
function text(value, max, multiline = false) {
    if (typeof value !== 'string' || value.length > max || CONTROL.test(multiline ? value.replace(/[\n\r\t]/g, '') : value)) {
        throw new Error('Invalid sandbox widget text');
    }
    return value;
}
function actions(value) {
    if (!Array.isArray(value) || value.length > 4) throw new Error('Sandbox widget allows at most four actions');
    const ids = new Set();
    return Array.from(value, action => {
        fields(action, ['id', 'label'], ['disabled']);
        if (typeof action.id !== 'string' || !ID.test(action.id) || ids.has(action.id)) throw new Error('Invalid or duplicate widget action id');
        ids.add(action.id);
        const label = text(action.label, 80);
        if (!label.trim() || (Object.hasOwn(action, 'disabled') && typeof action.disabled !== 'boolean')) throw new Error('Invalid widget action');
        return { id: action.id, label, disabled: action.disabled === true };
    });
}
function spec(args, prior = null) {
    fields(args, prior ? ['handle'] : ['id', 'title', 'text'], prior ? ['title', 'text', 'actions'] : ['actions', 'placement']);
    if (prior && Reflect.ownKeys(args).length === 1) throw new Error('Choose a widget update');
    if (!prior && (typeof args.id !== 'string' || !ID.test(args.id))) throw new Error('Invalid widget id');
    const title = text(Object.hasOwn(args, 'title') ? args.title : prior.title, 80);
    if (!title.trim()) throw new Error('Widget title is required');
    const placement = prior?.placement || (Object.hasOwn(args, 'placement') ? args.placement : 'top-right');
    if (!PLACEMENTS.has(placement)) throw new Error('Invalid widget placement');
    return {
        id: prior?.id || args.id,
        title,
        text: text(Object.hasOwn(args, 'text') ? args.text : prior.text, 2048, true),
        actions: Object.hasOwn(args, 'actions') ? actions(args.actions) : (prior?.actions || []),
        placement,
    };
}

export function createWidgetCapability({ grid, ctx, moduleId, isCurrent, emit }) {
    const records = new Map();
    const handles = new Map();
    let disposed = false;
    const current = () => !disposed && !ctx.signal.aborted && isCurrent();
    const check = () => { if (!current()) { dispose(); throw new Error('Sandbox widget generation revoked'); } };
    const ui = () => {
        const api = grid.modules.get('core.ui')?.api;
        if (!api?.registerWidgetKind || !api?.createWidget || !api?.getWidget || !api?.removeWidget) throw new Error('Host managed widgets unavailable');
        return api;
    };
    const title = record => `${moduleId} · sandbox-v1 · ${record.spec.title}`;
    const live = (record, api = ui()) => {
        const widget = api.getWidget(record.stableId);
        return widget && widget.owner === moduleId && widget.kind === record.stableId && record.instances.has(widget) ? widget : null;
    };
    const retireViews = record => {
        for (const view of record.allViews) view.dispose();
        record.allViews.clear();
    };
    const remove = record => {
        handles.delete(record.handle);
        record.active = false;
        retireViews(record);
        // Never destroy an unrelated replacement at the same stable ID.
        const api = grid.modules.get('core.ui')?.api;
        if (api?.getWidget && api?.removeWidget && live(record, api)) api.removeWidget(record.stableId, { preserveGroups: true });
    };
    function dispose() {
        if (disposed) return;
        disposed = true;
        for (const record of records.values()) {
            remove(record);
            record.unregister?.();
        }
        handles.clear();
        ctx.signal.removeEventListener('abort', dispose);
    }
    ctx.signal.addEventListener('abort', dispose, { once: true });
    ctx.use(dispose);

    function render(record) {
        const content = document.createElement('div');
        content.style.cssText = 'display:flex;flex-direction:column;gap:8px;overflow-wrap:anywhere';
        const paragraph = document.createElement('p');
        paragraph.textContent = record.spec.text;
        paragraph.style.cssText = 'margin:0;white-space:pre-wrap';
        content.append(paragraph);
        let active = true;
        const listeners = [];
        const buttons = new Map();
        const view = { content, buttons, dispose() {
            if (!active) return;
            active = false;
            for (const [button, listener] of listeners) button.removeEventListener('click', listener);
            listeners.length = 0;
            record.allViews.delete(view);
        } };
        record.allViews.add(view);
        for (const action of record.spec.actions) {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = action.label;
            button.disabled = action.disabled;
            button.setAttribute('data-sandbox-widget-action', action.id);
            button.style.cssText = 'font:inherit;min-height:32px;max-width:100%';
            buttons.set(action.id, button);
            const listener = event => {
                if (!active || !current() || !record.active || handles.get(record.handle) !== record ||
                    action.disabled || button.disabled || event.isTrusted !== true || event.target !== button) return;
                const widget = live(record);
                if (!widget || record.views.get(widget) !== view || widget.visible === false || widget.collapsed === true || widget.temporarilyHidden) return;
                try { emit('widget.action', { handle: record.handle, id: action.id }); } catch { /* Runtime may have stopped. */ }
            };
            button.addEventListener('click', listener);
            listeners.push([button, listener]);
            content.append(button);
        }
        return view;
    }

    function build(record) {
        if (!current() || !record.active) return null;
        const view = render(record);
        return {
            title: title(record), content: view.content, width: 280,
            onCreate(widget) { record.instances.add(widget); record.views.set(widget, view); },
            onDestroy(widget) { record.views.get(widget)?.dispose(); record.views.delete(widget); record.instances.delete(widget); },
        };
    }

    function owned(args, updating) {
        check();
        if (!updating) fields(args, ['handle']);
        if (typeof args?.handle !== 'string') throw new Error('Invalid widget handle');
        const record = handles.get(args.handle);
        if (!record || !record.active) throw new Error('Unknown or stale widget handle');
        return record;
    }

    return {
        operations: {
            'widget.create': { permission: 'ui.widgets', run(args) {
                check();
                const next = spec(args);
                if (handles.size >= 2) throw new Error('Sandbox widget quota exceeded');
                let record = records.get(next.id);
                if (record?.active) throw new Error('Widget id is already active');
                if (!record && records.size >= 4) throw new Error('Sandbox widget identity quota exceeded');
                const api = ui();
                const stableId = `${moduleId}:sandbox-widget:${next.id}`;
                if (api.getWidget(stableId)) throw new Error('Host widget id is already occupied');
                if (!record) {
                    record = { stableId, spec: next, active: false, handle: null, unregister: null,
                        instances: new WeakSet(), views: new WeakMap(), allViews: new Set() };
                    records.set(next.id, record);
                }
                record.spec = next;
                record.active = true;
                record.handle = crypto.randomUUID();
                handles.set(record.handle, record);
                try {
                    if (!record.unregister) {
                        const unregister = api.registerWidgetKind(stableId, () => build(record), {
                            owner: moduleId, label: title(record), description: `Sandbox widget from ${moduleId}`,
                            defaultPlacement: next.placement, defaultVisible: true, defaultCollapsed: false,
                            configurable: true, singleton: true,
                        });
                        if (typeof unregister !== 'function') throw new Error('Sandbox widget registration refused');
                        record.unregister = unregister;
                        ctx.use(unregister);
                    }
                    const widget = api.createWidget({ id: stableId, kind: stableId, params: {} });
                    if (!widget || live(record, api) !== widget) throw new Error('Sandbox widget creation refused');
                    check();
                    return record.handle;
                } catch (error) { remove(record); throw error; }
            } },
            'widget.update': { permission: 'ui.widgets', run(args) {
                const record = owned(args, true);
                const next = spec(args, record.spec);
                const widget = live(record);
                if (!widget?.setContent || !widget?.setTitle) throw new Error('Owned widget unavailable');
                const previous = record.spec;
                record.spec = next;
                let view;
                try { view = render(record); }
                catch (error) { record.spec = previous; throw error; }
                const oldView = record.views.get(widget);
                const focused = document.activeElement;
                const focusedAction = [...(oldView?.buttons || [])].find(([, button]) => button === focused)?.[0];
                try {
                    widget.setContent(view.content);
                    widget.setTitle(title(record));
                    record.views.set(widget, view);
                    oldView?.dispose();
                    const replacement = focusedAction ? view.buttons.get(focusedAction) : null;
                    const afterReplacement = document.activeElement;
                    // Removing the focused button normally leaves focus on the
                    // document. Restore its enabled equivalent, but respect any
                    // other control that received focus during the replacement.
                    if (replacement && !replacement.disabled && widget.visible !== false && widget.collapsed !== true &&
                        !widget.temporarilyHidden && (!afterReplacement || afterReplacement === focused ||
                            afterReplacement === document.body || afterReplacement === document.documentElement)) {
                        replacement.focus({ preventScroll: true });
                    }
                } catch (error) { view.dispose(); record.spec = previous; throw error; }
                return null;
            } },
            'widget.remove': { permission: 'ui.widgets', run(args) { remove(owned(args)); return null; } },
        },
        dispose,
    };
}
