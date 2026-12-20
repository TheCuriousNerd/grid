// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Serialized into the opaque-origin classic Worker. No imported host bindings.
export function workerBootstrap() {
    const listen = self.addEventListener.bind(self);
    const interval = self.setInterval.bind(self);
    // Capture these before importing untrusted source; the module may replace
    // JSON globals, but cannot replace these bound intrinsic references.
    const stringify = JSON.stringify.bind(JSON);
    const parse = JSON.parse.bind(JSON);
    const pending = new Map();
    const handlers = new Map();
    let sequence = 0;
    listen('message', async function start(event) {
        if (!event.ports[0]) return;
        self.removeEventListener('message', start);
        const port = event.ports[0];
        const grantedPermissions = Object.freeze(Array.isArray(event.data.permissions)
            ? event.data.permissions.filter(permission => typeof permission === 'string') : []);
        const send = port.postMessage.bind(port);
        let module;
        const call = (op, args) => new Promise((resolve, reject) => {
            if (pending.size >= 32) return reject(new Error('Too many pending sandbox requests'));
            const request = ++sequence;
            // Serialize inside the untrusted Worker before crossing into Grid.
            // A giant object must never reach the host's structured-clone queue.
            let packet;
            try {
                const json = stringify({ request, op, args });
                if (typeof json !== 'string' || json.length > 20000) throw new Error('Sandbox request size exceeded');
                packet = parse(json);
            } catch (error) { reject(error); return; }
            pending.set(request, { resolve, reject });
            send(packet);
        });
        const ui = Object.freeze({
            open: (title, text) => call('ui.open', { title, text }),
            update: (handle, text) => call('ui.update', { handle, text }),
            close: handle => call('ui.close', { handle }),
            form: Object.freeze({ open: spec => call('ui.form.open', spec), update: (handle, controls) => call('ui.form.update', { handle, controls }), close: handle => call('ui.form.close', { handle }) }),
        });
        const world = Object.freeze(Object.fromEntries(['list','create','transform','presentation','rename','remove','components','configureComponent','removeComponent'].map(name => [name, args => call('world.' + name, args)])));
        const api = Object.freeze({ ui, world,
            permissions: Object.freeze({
                has: permission => grantedPermissions.includes(permission),
                list: () => [...grantedPermissions],
            }),
            files: Object.freeze({
                pick: () => call('files.pick', {}),
                readText: handle => call('files.readText', { handle }),
                release: handle => call('files.release', { handle }),
            }),
            media: Object.freeze({
                select: () => call('media.select', {}),
                status: handle => call('media.status', { handle }),
                toggle: handle => call('media.toggle', { handle }),
                seek: (handle, time) => call('media.seek', { handle, time }),
            }),
            widgets: Object.freeze({ create: spec => call('widget.create', spec), update: (handle, patch) => call('widget.update', {handle,...patch}), remove: handle => call('widget.remove', {handle}) }),
            storage: Object.freeze({ get: key => call('storage.get', {key}), set: (key,value) => call('storage.set', {key,value}), remove: key => call('storage.remove', {key}), keys: () => call('storage.keys', {}) }),
            network: Object.freeze({ request: request => call('network.request', request) }),
            events: Object.freeze({ on(name, handler) {
                if (!['ui.action','ui.closed','widget.action','world.changed','space.enter','space.leave'].includes(name) || typeof handler !== 'function') throw new Error('Unsupported sandbox event');
                if (!handlers.has(name)) handlers.set(name, new Set());
                const set = handlers.get(name);
                if (set.size >= 16) throw new Error('Sandbox listener quota exceeded');
                set.add(handler); return () => set.delete(handler);
            } }),
        });
        port.onmessage = async ({ data }) => {
            if (data?.event) {
                for (const handler of handlers.get(data.event) || []) {
                    try { await handler(data.value); } catch { /* Isolate user callbacks. */ }
                }
                return;
            }
            if (data?.control) {
                try {
                    let value = null;
                    if (data.control === 'update') await module?.onUpdate?.(data.value);
                    else if (data.control === 'ready') await module?.onReady?.();
                    else if (data.control === 'space.enter') await module?.onSpaceEnter?.(data.value);
                    else if (data.control === 'space.leave') await module?.onSpaceLeave?.(data.value);
                    else if (data.control === 'unload') value = await module?.onUnload?.(data.value) ?? null;
                    else if (data.control === 'disable') value = await module?.onDisable?.() ?? null;
                    else if (data.control === 'enable') value = await module?.onEnable?.() ?? null;
                    if (data.control === 'space.enter' || data.control === 'space.leave') {
                        for (const handler of handlers.get(data.control) || []) await handler(data.value);
                    }
                    // Lifecycle state is also bounded before a cross-process clone.
                    const json = stringify(value ?? null);
                    if (json.length > 8192) throw new Error('Sandbox lifecycle state exceeds 8192 characters');
                    send({ controlReply: data.id, value: parse(json) });
                } catch (error) { send({ controlReply: data.id, error: String(error?.message || error).slice(0,500) }); }
                return;
            }
            const p = pending.get(data?.request);
            if (!p) return;
            pending.delete(data.request);
            data.ok ? p.resolve(data.value) : p.reject(new Error(data.error));
        };
        try {
            if (self.origin !== 'null' || typeof window !== 'undefined' || typeof process !== 'undefined') throw new Error('Opaque Worker confinement unavailable');
            let denied = false;
            try { indexedDB.open('__grid_sandbox_bootstrap__'); } catch { denied = true; }
            if (!denied) throw new Error('Opaque Worker storage isolation unavailable');
            // Some engines expose CacheStorage even to opaque Workers. Do not
            // assume that storage partition is safe or silently weaken the API
            // boundary: refuse the runtime before importing any module source.
            if (typeof caches !== 'undefined') {
                denied = false;
                try { await caches.keys(); } catch { denied = true; }
                if (!denied) throw new Error('Opaque Worker CacheStorage isolation unavailable');
            }
            if (typeof navigator.storage?.getDirectory === 'function') {
                denied = false;
                try { await navigator.storage.getDirectory(); } catch { denied = true; }
                if (!denied) throw new Error('Opaque Worker filesystem isolation unavailable');
            }
            denied = false;
            try { await fetch('data:text/plain,grid-sandbox-policy-probe'); } catch { denied = true; }
            if (!denied) throw new Error('Worker network CSP unavailable');
            // Child-worker suppression is an immutable runtime guard. CSP and
            // opaque origin remain the network/storage security boundaries.
            for (const name of ['Worker','SharedWorker']) Object.defineProperty(self, name, { value: undefined, writable: false, configurable: false });
            interval(() => send({ heartbeat: true }), 250);
            // WebKit rejects dynamic imports of blob:null URLs even when the
            // Blob belongs to this opaque Worker. A data module keeps source in
            // this same realm and is imported exactly once on every engine.
            // Encode UTF-8 in chunks: spreading a 1 MiB source into fromCharCode
            // exceeds JavaScript argument limits on supported engines.
            const bytes = new TextEncoder().encode(event.data.code);
            const chunks = [];
            for (let offset = 0; offset < bytes.length; offset += 16384) {
                chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 16384)));
            }
            const url = 'data:text/javascript;base64,' + btoa(chunks.join(''));
            module = (await import(/* @vite-ignore */ url)).default;
            if (typeof module?.onLoad !== 'function') throw new Error('Sandbox module must export default { onLoad(api) }');
            await module.onLoad(api, Object.freeze({ previousState: event.data.previousState ?? null }));
            send({ ready: true });
        } catch (error) { send({ failed: String(error?.message || error).slice(0,500) }); }
    });
}
