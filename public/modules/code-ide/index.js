// Grid Code IDE — embedded code-server over a private per-profile workspace.
//
// Install it at runtime from the in-game console (` key):
//   mod install /modules/code-ide/index.js
// Remove it again with:
//   mod uninstall ext.code-ide
//
// The module talks to its server add-on (public/modules/code-ide/server) over
// the loopback add-on WebSocket, proves the active profile's identity against
// a signed challenge, and embeds the spawned code-server in an iframe inside
// a private managed window. Files move between the Grid inventory and the
// IDE workspace only through explicit user actions in this window: the
// Import picker, a drag from the Inventory window, or Send to inventory.

const WINDOW_KIND = 'code-ide';
const SESSION_STORAGE_KEY = 'codeIde:session:v1';
const MAX_TRANSFER_BYTES = 25 * 1024 * 1024;

// core.inventory's drag payloads: stored inventory records, and durable
// content-addressed rows from the window's Local Files tab.
const INVENTORY_DRAG_MIME = 'application/x-grid-inventory';
const LOCAL_FILE_DRAG_MIME = 'application/x-grid-local-file';
const MAX_DROP_FILES = 64;
const MAX_DROP_DEPTH = 8;
const OVERSIZED_IMPORT_MESSAGE = 'Files over 25 MB cannot be imported into the workspace';

export const manifest = {
    id: 'ext.code-ide',
    name: 'Code IDE',
    icon: 'grid:code',
    version: '0.1.0',
    description: 'Embedded code-server IDE with explicit inventory import/export',
    dependencies: [
        'core.ui', 'core.console', 'core.storage', 'core.users',
        'core.crypto', 'core.files', 'core.inventory'
    ]
};

export function resolveIdeWebSocketURL(locationLike = window.location) {
    const params = new URLSearchParams(locationLike.search || '');
    const configured = Number(params.get('serverPort'));
    let port = Number.isSafeInteger(configured) && configured > 0 ? configured : null;
    if (!port) {
        const current = Number(locationLike.port);
        // Vite and its preview server are renderer-only; the Grid backend
        // remains on its default port unless Electron supplied serverPort.
        port = Number.isSafeInteger(current) && current > 0 && ![4173, 5173].includes(current)
            ? current
            : 312;
    }
    const protocol = locationLike.protocol === 'https:' ? 'wss:' : 'ws:';
    // Deliberately ignore serverHost/network preferences. This authority is
    // local-only even when the normal Grid world connects to another host.
    return `${protocol}//localhost:${port}/api/addons/code-ide`;
}

export function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunk));
    }
    return btoa(binary);
}

export function base64ToBytes(encoded) {
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
}

export function dragCarriesInventoryFiles(types) {
    const list = Array.from(types || []);
    return list.includes(INVENTORY_DRAG_MIME) || list.includes(LOCAL_FILE_DRAG_MIME);
}

// Read core.inventory's drag payload without trusting its shape. A Local
// Files row carries durable bytes by hash; an inventory drag carries stored
// records that still have to be resolved against the live item tree.
export function readInventoryDragPayload(dataTransfer) {
    const parse = (mime) => {
        try {
            const raw = dataTransfer?.getData?.(mime) || '';
            return raw ? JSON.parse(raw) : null;
        } catch {
            return null;
        }
    };
    const localFile = parse(LOCAL_FILE_DRAG_MIME)?.file;
    if (localFile && /^[a-f0-9]{64}$/i.test(String(localFile.hash || ''))) {
        return {
            records: [],
            localFiles: [{
                hash: String(localFile.hash).toLowerCase(),
                name: typeof localFile.name === 'string' ? localFile.name : 'file',
                mimeType: typeof localFile.mimeType === 'string' ? localFile.mimeType : '',
                size: Number(localFile.size) || 0
            }]
        };
    }
    const records = parse(INVENTORY_DRAG_MIME)?.records;
    return {
        records: (Array.isArray(records) ? records : [])
            .filter((record) => typeof record?.cid === 'string' && record.cid)
            .map((record) => ({
                cid: record.cid,
                path: Array.isArray(record.path)
                    ? record.path.filter((cid) => typeof cid === 'string')
                    : []
            })),
        localFiles: []
    };
}

// Expand dragged records into a flat, bounded import plan. Dropped folders
// keep their shape as `directory` segments; module chips are inert handles
// with no importable bytes, so they are skipped as in the Import picker.
export function planWorkspaceImports(records = [], {
    listItems = () => [],
    maxFiles = MAX_DROP_FILES,
    maxDepth = MAX_DROP_DEPTH
} = {}) {
    const entries = [];
    const skipped = { modules: 0, folders: 0 };
    const seen = new Set();
    let truncated = false;

    const visit = (meta, parentPath, directory, depth) => {
        if (!meta) return;
        if (meta.isDirectory) {
            if (depth >= maxDepth) {
                skipped.folders += 1;
                return;
            }
            const childPath = [...parentPath, meta.cid];
            const childDirectory = [...directory, meta.name || 'folder'];
            for (const child of listItems(childPath) || []) {
                visit(child, childPath, childDirectory, depth + 1);
            }
            return;
        }
        if (meta.itemType === 'module') {
            skipped.modules += 1;
            return;
        }
        const key = `${parentPath.join('/')}:${meta.cid}`;
        if (seen.has(key)) return;
        if (entries.length >= maxFiles) {
            truncated = true;
            return;
        }
        seen.add(key);
        entries.push({
            cid: meta.cid,
            path: [...parentPath],
            name: meta.name || 'file',
            directory: [...directory],
            size: Number(meta.size) || 0
        });
    };

    for (const record of records) {
        const parentPath = Array.isArray(record?.path) ? record.path : [];
        const meta = (listItems(parentPath) || []).find((item) => item?.cid === record?.cid);
        visit(meta, parentPath, [], 0);
    }
    return { entries, truncated, skipped };
}

// Split a drop plan on the transfer cap using the sizes the inventory already
// listed. Reading first would materialize every blob through ensureBlob — a
// referenced or peer-held file is fetched in full — only for the import to
// refuse it afterwards. The Import picker disables the same rows by item.size.
export function partitionOversizedImports(jobs = [], maxBytes = MAX_TRANSFER_BYTES) {
    const ready = [];
    const oversized = [];
    for (const job of jobs) {
        if (Number(job?.size) > maxBytes) oversized.push(job);
        else ready.push(job);
    }
    return { ready, oversized };
}

function formatBytes(size) {
    if (!Number.isFinite(size)) return '';
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function makeElement(tag, className = '', style = '') {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (style) element.style.cssText = style;
    return element;
}

function makeButton(label, style = '') {
    const button = makeElement(
        'button',
        'code-ide-button',
        'background:#1d2333;color:#dfe6ff;border:1px solid #37415c;border-radius:5px;' +
        'padding:4px 10px;font:12px system-ui;cursor:pointer;white-space:nowrap;' + style
    );
    button.type = 'button';
    button.textContent = label;
    return button;
}

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        this.ctx = ctx;
        this.views = new Set();
        this.disposed = false;

        this.socket = null;
        this.socketReady = false;
        this.connectPromise = null;
        this.connectResolve = null;
        this.connectReject = null;
        this.connectCredentialsSent = false;
        this.reconnectAttempt = 0;
        this.pending = new Map();
        this.nextRequestId = 1;
        this.bootstrapChallenge = null;
        this.bootstrapProofPending = false;
        this.pairingRequired = false;
        this.pairingMode = null;
        this.pairingConfirmationToken = '';
        this.sessionOwnerKey = null;

        this.status = { connected: false, message: 'Not connected' };
        this.workspaceFiles = [];
        this.workspaceTruncated = false;
        this.busy = false;
        this.provisioning = null;
        this.installing = false;
        this.autoFlowFailed = false;
        this.dropActive = false;
        this.importProgress = null;

        // The Inventory window lives outside this module's DOM, so the drop
        // overlay is armed from the drag's own start: once the pointer is over
        // the code-server iframe the parent document stops seeing drag events,
        // and an overlay raised on dragover would never appear.
        const onDragStart = (event) => this._setDropActive(
            dragCarriesInventoryFiles(event.dataTransfer?.types));
        const onDragFinished = () => this._setDropActive(false);
        ctx.addDOMListener(document, 'dragstart', onDragStart);
        ctx.addDOMListener(document, 'dragend', onDragFinished);
        ctx.addDOMListener(document, 'drop', onDragFinished);

        const ui = grid.modules.get('core.ui')?.api;
        ctx.use(ui?.registerWindowKind?.(WINDOW_KIND, (params, context) => {
            const owner = grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
            if (context?.entity && context.entity.data?.owner !== owner) return null;
            return this._buildWindowOptions(params);
        }));

        ctx.use(grid.modules.get('core.console')?.api?.registerCommand?.(
            'ide',
            async (args = []) => {
                const consoleApi = grid.modules.get('core.console')?.api;
                const subcommand = String(args[0] || 'open').toLowerCase();
                if (subcommand === 'status') {
                    const status = await this._request('status/read').catch((error) => ({
                        unavailable: true, error: error.message
                    }));
                    consoleApi?.log?.(
                        status.unavailable
                            ? `Code IDE unavailable: ${status.error}`
                            : status.running
                                ? `Code IDE running behind ${status.url?.split('/t/')[0] || 'a local proxy'}`
                                : status.binary?.available
                                    ? `Code IDE ready (${status.binary.version}); run "ide" to open`
                                    : status.managed?.supported
                                        ? `${status.managed.product} ${status.managed.version} will be installed automatically (~${status.managed.sizeMb} MB) on first open`
                                        : `IDE backend missing: ${status.binary?.error || 'unknown'}`,
                        status.unavailable ? '#ff7272' : '#67d8ef',
                        status.unavailable ? 'error' : 'info'
                    );
                    return;
                }
                if (subcommand === 'stop') {
                    await this._request('ide/stop').catch((error) => {
                        consoleApi?.log?.(`Code IDE stop failed: ${error.message}`, '#ff7272', 'error');
                    });
                    await this._refreshStatus().catch(() => {});
                    return;
                }
                this.open();
                if (subcommand === 'start') void this._startIde();
            },
            'Open the embedded code-server IDE window',
            {
                owner: grid.moduleId,
                usage: 'ide [open|start|status|stop]',
                examples: ['ide', 'ide status', 'ide stop'],
                category: 'Development'
            }
        ));

        // The same entry points from the module's own Cyberdeck → Modules
        // row: the primary action is the row's launch button, and both appear
        // in the row's right-click menu.
        ctx.use(ui?.registerModuleAction?.({
            id: `${grid.moduleId}:open`,
            label: 'Open IDE',
            icon: '⌨',
            description: 'Open the embedded code-server IDE window',
            primary: true,
            run: () => this.open()
        }, { owner: grid.moduleId }));
        ctx.use(ui?.registerModuleAction?.({
            id: `${grid.moduleId}:stop`,
            label: 'Stop IDE backend',
            icon: '⏹',
            description: 'Stop the code-server process; opening the IDE starts it again',
            run: async () => {
                try {
                    await this._request('ide/stop');
                } catch (error) {
                    grid.modules.get('core.ui')?.api?.showNotification?.(
                        `Code IDE stop failed: ${error.message}`, 5000);
                }
                await this._refreshStatus().catch(() => {});
            }
        }, { owner: grid.moduleId }));

        ctx.use(ui?.registerHelpPage?.({
            id: `${grid.moduleId}:manual`,
            icon: '⌨',
            title: 'Code IDE',
            blurb: 'Embedded code-server over a private per-profile workspace.',
            section: 'Extensions',
            order: 1010,
            keywords: ['ide', 'code-server', 'editor', 'terminal', 'workspace'],
            related: ['extensions', 'console'],
            html: `
                <p><code>ext.code-ide</code> embeds
                <a href="https://github.com/coder/code-server" target="_blank" rel="noreferrer">code-server</a>
                (VS Code in the browser) in a private Grid window. Run <code>ide</code> in the
                Console to open it — setup is automatic: on first open the module downloads a
                pinned code-server release, verifies its SHA-256 against the digest baked into
                this module, installs it under the Grid data directory, and starts it. No
                terminal steps and no login screen; the window signs in through a private
                capability URL.</p>
                <p>The IDE opens a private per-profile workspace directory. Files move between
                your Grid inventory and that workspace only when you ask for it: drag items
                from the Inventory window (I) onto the IDE window, use <em>Import from
                inventory…</em>, or press <em>Send to inventory</em> on a workspace file.
                Nothing syncs automatically. Dropped files land in the workspace's
                <code>inventory/</code> folder — a dropped folder keeps its shape — and your
                inventory keeps its own copy.</p>
                <p><strong>Authorization is host access.</strong> The first use asks you to
                authorize the IDE for your profile. code-server includes an integrated
                terminal that runs as your OS user on the machine hosting the Grid backend,
                so only authorize profiles you trust with this computer. The IDE backend
                listens on a private unix socket behind a token-guarded 127.0.0.1 proxy and
                is never reachable from the LAN.</p>
                <p>An existing install is used automatically when found — set
                <code>GRID_CODE_SERVER_BIN</code> or have <code>code-server</code> on PATH to
                skip the download.</p>
            `
        }, { owner: grid.moduleId }));

        ctx.use(() => this._closeSocket());
        ui?.showNotification?.('Code IDE loaded — run "ide" in the Console to open it', 4200);
    },

    async onUnload(grid, { reloading } = {}) {
        this.disposed = true;
        for (const view of [...this.views]) this._disposeView(view);
        this.views.clear();
        this._closeSocket();
        return reloading ? {} : null;
    },

    open() {
        const uiModule = this.grid.modules.get('core.ui');
        const existing = [...(uiModule?.windowManager?.windows || [])]
            .find((win) => win.kind === WINDOW_KIND);
        if (existing) {
            existing.activate?.();
            return existing;
        }
        const ownerKey = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
        return uiModule?.api?.createWindow?.({
            kind: WINDOW_KIND,
            params: { ownerKey },
            ...this._buildWindowOptions({ ownerKey })
        });
    },

    _buildWindowOptions() {
        const view = this._buildView();
        return {
            title: 'IDE',
            content: view.root,
            width: 1020,
            height: 720,
            minWidth: 560,
            minHeight: 420,
            resizable: true,
            privatePlacement: true,
            onDispose: () => this._disposeView(view)
        };
    },

    // --- Networking -------------------------------------------------------

    async _connect() {
        if (this.disposed) throw new Error('The Code IDE module is unloaded');
        if (this.socketReady && this.socket?.readyState === WebSocket.OPEN) return true;
        if (this.connectPromise) return await this.connectPromise;

        this.connectPromise = new Promise((resolve, reject) => {
            this.connectResolve = resolve;
            this.connectReject = reject;
        });
        const socket = new WebSocket(resolveIdeWebSocketURL());
        this.socket = socket;
        socket.onopen = () => {
            const credentials = this.grid.modules.get('core.storage')?.api?.get?.(
                SESSION_STORAGE_KEY, null
            ) || {};
            this.connectCredentialsSent = !!(credentials.sessionId && credentials.sessionSecret);
            if (this.connectCredentialsSent) {
                socket.send(JSON.stringify({ type: 'session/connect', payload: credentials }));
            }
        };
        socket.onmessage = (event) => void this._onSocketMessage(event.data);
        socket.onerror = () => {
            this.status = { ...this.status, connected: false, message: 'The local Code IDE host is unavailable.' };
            this._renderAll();
        };
        socket.onclose = (event) => {
            this.socketReady = false;
            this.socket = null;
            this.bootstrapChallenge = null;
            this.bootstrapProofPending = false;
            this.pairingRequired = false;
            this.pairingMode = null;
            this.pairingConfirmationToken = '';
            this.connectCredentialsSent = false;
            this.sessionOwnerKey = null;
            const rejection = new Error(event.reason || 'The Code IDE connection closed');
            this.connectReject?.(rejection);
            this.connectPromise = null;
            this.connectResolve = this.connectReject = null;
            for (const pending of this.pending.values()) {
                clearTimeout(pending.timer);
                pending.reject(rejection);
            }
            this.pending.clear();
            if (event.code === 1008) {
                this.grid.modules.get('core.storage')?.api?.remove?.(SESSION_STORAGE_KEY);
            }
            this.status = { ...this.status, connected: false, message: rejection.message };
            this._renderAll();
            if (!this.disposed && this.views.size > 0) {
                const delay = Math.min(10_000, 500 * (2 ** this.reconnectAttempt++));
                this.ctx.setTimeout(() => void this._connect().catch(() => {}), delay);
            }
        };
        return await this.connectPromise;
    },

    _closeSocket() {
        this.disposed = true;
        this._teardownSocket();
    },

    // Soft close: drop the add-on connection without unloading the module.
    // The server schedules its runtime idle-stop when the last socket for a
    // profile closes, and any later request reconnects and resumes the
    // stored session on demand.
    _teardownSocket() {
        const socket = this.socket;
        this.socket = null;
        this.socketReady = false;
        this.bootstrapChallenge = null;
        this.bootstrapProofPending = false;
        this.pairingRequired = false;
        this.pairingMode = null;
        this.pairingConfirmationToken = '';
        this.sessionOwnerKey = null;
        if (socket) {
            socket.onclose = null;
            socket.onerror = null;
            socket.onmessage = null;
            try { socket.close(); } catch { /* already closed */ }
        }
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error('The Code IDE connection closed'));
        }
        this.pending.clear();
        this.reconnectAttempt = 0;
    },

    async _sendBootstrapProof(pairingCode = '') {
        const challenge = this.bootstrapChallenge;
        if (!challenge || this.socket?.readyState !== WebSocket.OPEN) {
            throw new Error('The Code IDE pairing challenge is unavailable; reconnect and try again');
        }
        if (this.bootstrapProofPending) {
            throw new Error('The Code IDE is already verifying this Grid profile');
        }
        const pairing = {};
        if (this.pairingMode === 'confirm') {
            if (!this.pairingConfirmationToken) {
                throw new Error('The Code IDE authorization request expired; reconnect and try again');
            }
            pairing.confirmationToken = this.pairingConfirmationToken;
        } else if (this.pairingMode === 'code') {
            if (!pairingCode) throw new Error('Enter the configured Code IDE pairing code');
            pairing.pairingCode = pairingCode;
        }
        this.bootstrapProofPending = true;
        try {
            const profileId = this.grid.profileManager?.getSession?.()?.profileId || null;
            const data = { ...challenge, profileId };
            const cryptoApi = this.grid.modules.get('core.crypto')?.api;
            const proof = await cryptoApi?.sign?.(data);
            if (!proof?.signature || !proof?.signer) {
                throw new Error('The active Grid profile could not sign the Code IDE pairing challenge');
            }
            this.bootstrapChallenge = null;
            this.pairingRequired = false;
            this.pairingMode = null;
            this.pairingConfirmationToken = '';
            this.socket.send(JSON.stringify({
                type: 'session/connect',
                payload: { profileId, proof, ...pairing }
            }));
            this._renderAll();
        } finally {
            this.bootstrapProofPending = false;
        }
    },

    async _onSocketMessage(raw) {
        let message;
        try { message = JSON.parse(raw); } catch { return; }
        if (message.type === 'session/challenge') {
            this.bootstrapChallenge = message.payload || null;
            if (!this.connectCredentialsSent && !this.pairingRequired) {
                await this._sendBootstrapProof().catch((error) => {
                    this.status = { ...this.status, connected: false, message: error.message };
                    this._renderAll();
                });
            }
            return;
        }
        if (message.type === 'session/pairing-required') {
            const mode = message.payload?.mode === 'code' ? 'code' : 'confirm';
            const confirmationToken = typeof message.payload?.confirmationToken === 'string' &&
                /^[A-Za-z0-9_-]{24,128}$/.test(message.payload.confirmationToken)
                ? message.payload.confirmationToken
                : '';
            if (mode === 'confirm' && !confirmationToken) return;
            this.pairingRequired = true;
            this.pairingMode = mode;
            this.pairingConfirmationToken = mode === 'confirm' ? confirmationToken : '';
            this.status = {
                ...this.status,
                connected: false,
                message: message.payload?.message || 'Authorize the Code IDE for this profile.'
            };
            this._renderAll();
            return;
        }
        if (message.type === 'session/ready') {
            const payload = message.payload || {};
            this.socketReady = true;
            this.reconnectAttempt = 0;
            this.sessionOwnerKey = payload.ownerPublicKey || null;
            if (payload.sessionSecret) {
                this.grid.modules.get('core.storage')?.api?.set?.(SESSION_STORAGE_KEY, {
                    sessionId: payload.sessionId,
                    sessionSecret: payload.sessionSecret
                });
            }
            this.status = { ...this.status, connected: true, message: 'Connected' };
            this.connectResolve?.(true);
            this.connectPromise = null;
            this.connectResolve = this.connectReject = null;
            void this._refreshStatus().catch(() => {});
            void this._refreshWorkspaceFiles().catch(() => {});
            return;
        }
        if (message.type === 'runtime/progress') {
            const payload = message.payload || {};
            this.provisioning = payload;
            if (payload.phase === 'done') {
                this.provisioning = null;
                this.installing = false;
                void this._refreshStatus().catch(() => {});
            } else if (payload.phase === 'error') {
                this.installing = false;
                this.status = { ...this.status, message: payload.message || 'Installing code-server failed' };
            }
            this._renderAll();
            return;
        }
        if (message.type === 'request/result') {
            const pending = this.pending.get(message.requestId);
            if (!pending) return;
            this.pending.delete(message.requestId);
            clearTimeout(pending.timer);
            if (message.ok) pending.resolve(message.value ?? null);
            else pending.reject(new Error(message.error?.message || 'The Code IDE request failed'));
        }
    },

    async _request(type, payload = {}, timeoutMs = 45_000) {
        if (!this.socketReady || this.socket?.readyState !== WebSocket.OPEN) {
            await this._connect();
        }
        if (!this.socketReady || this.socket?.readyState !== WebSocket.OPEN) {
            throw new Error('The Code IDE is not connected');
        }
        const requestId = `grid-ide-${this.nextRequestId++}`;
        return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                reject(new Error(`${type} timed out`));
            }, timeoutMs);
            this.pending.set(requestId, { resolve, reject, timer });
            this.socket.send(JSON.stringify({ type, requestId, payload }));
        });
    },

    // --- IDE + bridge actions --------------------------------------------

    async _refreshStatus() {
        const status = await this._request('status/read');
        this.status = { ...this.status, connected: true, message: 'Connected', ...status };
        if (status.provisioning?.active) this.provisioning = status.provisioning;
        this._renderAll();
        this._ensureIdeUp();
        return status;
    },

    // Automatic setup: with an open window and an authorized session, install
    // the pinned code-server when missing and start it when present, so
    // opening the IDE needs no clicks after the one-time authorization.
    _ensureIdeUp() {
        if (this.disposed || this.busy || this.installing || this.autoFlowFailed) return;
        if (this.views.size === 0 || !this.status.connected) return;
        if (this.status.running) return;
        if (this.status.binary?.available) {
            void this._startIde();
            return;
        }
        if (this.status.managed?.supported && !this.status.provisioning?.active) {
            void this._installRuntime();
        }
    },

    async _installRuntime() {
        if (this.installing) return;
        this.installing = true;
        this._renderAll();
        try {
            await this._request('runtime/install', {}, 20 * 60 * 1000);
            this.provisioning = null;
            await this._refreshStatus();
        } catch (error) {
            this.autoFlowFailed = true;
            this.provisioning = null;
            this.status = { ...this.status, message: error.message };
            this.grid.modules.get('core.ui')?.api?.showNotification?.(error.message, 5200);
        } finally {
            this.installing = false;
            this._renderAll();
        }
    },

    async _startIde() {
        this.busy = true;
        this._renderAll();
        try {
            // serve-web's first start downloads VS Code server components;
            // the host enforces its own per-flavor timeout below this one.
            const status = await this._request('ide/start', {}, 11 * 60_000);
            this.status = { ...this.status, connected: true, message: 'Connected', ...status };
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `IDE running on localhost:${status.port}`, 3200
            );
        } catch (error) {
            this.autoFlowFailed = true;
            this.status = { ...this.status, message: error.message };
            this.grid.modules.get('core.ui')?.api?.showNotification?.(error.message, 5200);
        } finally {
            this.busy = false;
            this._renderAll();
        }
    },

    async _stopIde() {
        this.busy = true;
        this._renderAll();
        try {
            const status = await this._request('ide/stop');
            this.status = { ...this.status, connected: true, message: 'Connected', ...status };
        } catch (error) {
            this.status = { ...this.status, message: error.message };
        } finally {
            this.busy = false;
            this._renderAll();
        }
    },

    async _refreshWorkspaceFiles() {
        const result = await this._request('workspace/list');
        this.workspaceFiles = Array.isArray(result?.files) ? result.files : [];
        this.workspaceTruncated = !!result?.truncated;
        this._renderAll();
    },

    async _exportToInventory(file) {
        const ui = this.grid.modules.get('core.ui')?.api;
        try {
            const result = await this._request('workspace/read', { path: file.path }, 90_000);
            const bytes = base64ToBytes(result.data || '');
            const browserFile = new File([bytes], result.name || file.name, {
                type: result.mimeType || 'application/octet-stream',
                lastModified: Number(result.modifiedAt) || Date.now()
            });
            const meta = await this.grid.modules.get('core.inventory')?.api?.addFile?.(browserFile, []);
            if (!meta) throw new Error('The inventory rejected this file');
            ui?.showNotification?.(`Saved ${browserFile.name} to your inventory`, 3200);
        } catch (error) {
            ui?.showNotification?.(`Send to inventory failed: ${error.message}`, 5200);
        }
    },

    async _importBlob(name, blob, directory = []) {
        // Still checked after the read: a drop preflights on listed sizes, but
        // an entry can arrive without usable size metadata.
        if (blob.size > MAX_TRANSFER_BYTES) throw new Error(OVERSIZED_IMPORT_MESSAGE);
        const buffer = new Uint8Array(await blob.arrayBuffer());
        return await this._request('workspace/import', {
            name,
            ...(directory.length ? { directory } : {}),
            data: bytesToBase64(buffer)
        }, 90_000);
    },

    async _importFromInventory(record, view) {
        const ui = this.grid.modules.get('core.ui')?.api;
        try {
            const files = await this.grid.modules.get('core.inventory')?.api
                ?.readFiles?.([{ path: record.path, cid: record.cid }]) || [];
            const entry = files[0];
            if (!entry?.blob) throw new Error('The inventory file bytes are unavailable');
            const result = await this._importBlob(
                entry.meta?.name || record.name || 'file', entry.blob);
            ui?.showNotification?.(`Imported ${result.name} into the IDE workspace`, 3200);
            this._hideImportOverlay(view);
            await this._refreshWorkspaceFiles();
        } catch (error) {
            ui?.showNotification?.(`Import failed: ${error.message}`, 5200);
        }
    },

    // A drop from the Inventory window. Copy semantics in both directions:
    // the inventory keeps every record, and the workspace gets fresh bytes
    // under inventory/, folders included.
    async _importDrop(payload, view) {
        const ui = this.grid.modules.get('core.ui')?.api;
        const inventory = this.grid.modules.get('core.inventory')?.api;
        const files = this.grid.modules.get('core.files')?.api;
        const plan = payload.records.length && inventory?.getItems
            ? planWorkspaceImports(payload.records, {
                listItems: (path) => inventory.getItems(path)
            })
            : { entries: [], truncated: false, skipped: { modules: 0, folders: 0 } };

        const jobs = [
            ...plan.entries.map((entry) => ({
                name: entry.name,
                directory: entry.directory,
                size: entry.size,
                read: async () => {
                    const [stored] = await inventory
                        ?.readFiles?.([{ cid: entry.cid, path: entry.path }]) || [];
                    if (!stored?.blob) throw new Error('The stored bytes are unavailable');
                    return { name: stored.meta?.name || entry.name, blob: stored.blob };
                }
            })),
            ...payload.localFiles.map((file) => ({
                name: file.name,
                directory: [],
                size: file.size,
                read: async () => {
                    const blob = await files?.ensureBlob?.(
                        null, { hash: file.hash, mimeType: file.mimeType });
                    if (!blob) throw new Error('The local bytes are unavailable');
                    return { name: file.name, blob };
                }
            }))
        ];

        if (!jobs.length) {
            ui?.showNotification?.(
                plan.skipped.modules
                    ? 'Module chips have no file bytes to import'
                    : 'Nothing in that drop could be imported',
                3600
            );
            return;
        }

        // Refused before a single byte is read, so an oversized drop never
        // makes the renderer or the backend fetch the blob behind it.
        const { ready, oversized } = partitionOversizedImports(jobs);
        const failures = oversized.map((job) => `${job.name} — ${OVERSIZED_IMPORT_MESSAGE}`);
        let imported = 0;
        let lastResult = null;
        this.importProgress = { done: failures.length, total: jobs.length };
        this._renderAll();
        try {
            for (const job of ready) {
                try {
                    const { name, blob } = await job.read();
                    lastResult = await this._importBlob(name, blob, job.directory);
                    imported += 1;
                } catch (error) {
                    failures.push(`${job.name} — ${error.message}`);
                }
                if (this.disposed) return;
                this.importProgress = { done: imported + failures.length, total: jobs.length };
                this._renderAll();
            }
        } finally {
            this.importProgress = null;
            this._renderAll();
        }

        if (imported) await this._refreshWorkspaceFiles().catch(() => {});
        this._hideImportOverlay(view);

        const parts = [];
        if (imported === 1 && !failures.length) {
            parts.push(`Imported ${lastResult?.path || jobs[0].name} into the IDE workspace`);
        } else if (imported) {
            parts.push(`Imported ${imported} files into the IDE workspace`);
        }
        if (failures.length === 1) parts.push(`1 failed: ${failures[0]}`);
        else if (failures.length) parts.push(`${failures.length} failed: ${failures[0]}`);
        if (plan.truncated) parts.push(`only the first ${MAX_DROP_FILES} files were taken`);
        if (plan.skipped.modules) parts.push(`${plan.skipped.modules} module chip(s) skipped`);
        if (plan.skipped.folders) parts.push('some folders were nested too deeply');
        ui?.showNotification?.(parts.join(' · '), failures.length ? 5200 : 3200);
    },

    // --- View -------------------------------------------------------------

    _buildView() {
        const root = makeElement(
            'div',
            'code-ide-root',
            'position:relative;height:100%;min-height:380px;display:flex;flex-direction:column;gap:8px;' +
            'padding:2px;color:#e8eaf2;font:13px/1.5 system-ui;background:#10131c;'
        );

        const header = makeElement('div', '', 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;');
        const statusDot = makeElement('span', '',
            'width:9px;height:9px;border-radius:50%;background:#5b6478;flex:none;');
        const statusText = makeElement('span', '', 'flex:1;min-width:120px;color:#aeb7d0;');
        const startButton = makeButton('Start IDE');
        const stopButton = makeButton('Stop');
        const reloadButton = makeButton('Reload');
        const openButton = makeButton('Open in browser');
        header.append(statusDot, statusText, startButton, stopButton, reloadButton, openButton);

        const progressRow = makeElement('div', '',
            'display:none;align-items:center;gap:10px;color:#aeb7d0;font-size:12px;' +
            'background:#141b2c;border:1px solid #26304a;border-radius:6px;padding:7px 10px;');
        const progressLabel = makeElement('span', '', 'flex:none;white-space:nowrap;');
        const progressTrack = makeElement('div', '',
            'flex:1;height:6px;border-radius:3px;background:#1d2438;overflow:hidden;');
        const progressBar = makeElement('div', '',
            'height:100%;width:0%;background:#4f7bff;border-radius:3px;transition:width 0.3s;');
        progressTrack.append(progressBar);
        const progressCancel = makeButton('Cancel', 'padding:2px 8px;font-size:11px;');
        progressRow.append(progressLabel, progressTrack, progressCancel);

        const pairingRow = makeElement('div', '',
            'display:none;align-items:center;gap:8px;flex-wrap:wrap;background:#221d10;' +
            'border:1px solid #756334;border-radius:6px;padding:8px 10px;');
        const pairingMessage = makeElement('span', '', 'flex:1;min-width:200px;color:#e8d9a8;');
        const pairingInput = makeElement('input', '',
            'display:none;min-width:170px;background:#111522;color:#eef;border:1px solid #756334;' +
            'border-radius:5px;padding:5px;font:12px ui-monospace,monospace;');
        pairingInput.type = 'password';
        pairingInput.autocomplete = 'off';
        pairingInput.spellcheck = false;
        const authorizeButton = makeButton('Authorize IDE', 'border-color:#756334;');
        pairingRow.append(pairingMessage, pairingInput, authorizeButton);

        const frameWrap = makeElement('div', '',
            'position:relative;flex:1;min-height:0;border:1px solid #232a3d;border-radius:6px;' +
            'overflow:hidden;background:#0b0e15;display:flex;');
        const placeholder = makeElement('div', '',
            'flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;' +
            'gap:8px;padding:18px;text-align:center;color:#8f99b4;');
        frameWrap.append(placeholder);

        const bridge = makeElement('div', '',
            'display:flex;flex-direction:column;gap:6px;border:1px solid #232a3d;border-radius:6px;' +
            'padding:8px;background:#141827;');
        const bridgeHeader = makeElement('div', '', 'display:flex;align-items:center;gap:8px;');
        const bridgeTitle = makeElement('span', '', 'flex:1;color:#aeb7d0;font-size:12px;');
        bridgeTitle.textContent = 'Workspace files';
        const refreshButton = makeButton('Refresh');
        const importButton = makeButton('Import from inventory…');
        bridgeHeader.append(bridgeTitle, refreshButton, importButton);
        const filesList = makeElement('div', '',
            'max-height:132px;overflow:auto;display:flex;flex-direction:column;gap:2px;');
        bridge.append(bridgeHeader, filesList);

        const overlay = makeElement('div', '',
            'position:absolute;inset:0;display:none;flex-direction:column;gap:8px;padding:12px;' +
            'background:rgba(9,11,18,0.96);z-index:5;');
        const overlayHeader = makeElement('div', '', 'display:flex;align-items:center;gap:8px;');
        const overlayTitle = makeElement('span', '', 'flex:1;color:#dfe6ff;');
        overlayTitle.textContent = 'Import a file from your inventory';
        const overlayClose = makeButton('Close');
        overlayHeader.append(overlayTitle, overlayClose);
        const overlayList = makeElement('div', '',
            'flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:2px;');
        overlay.append(overlayHeader, overlayList);

        // Raised for the whole window — including over the iframe, which would
        // otherwise swallow the drag — while an inventory drag is in flight.
        const dropZone = makeElement('div', 'code-ide-dropzone',
            'position:absolute;inset:0;display:none;flex-direction:column;align-items:center;' +
            'justify-content:center;gap:6px;z-index:7;padding:18px;text-align:center;' +
            'border-radius:8px;background:rgba(10,14,22,0.86);border:2px dashed #37415c;');
        const dropTitle = makeElement('div', '', 'font-size:15px;color:#dfe6ff;');
        dropTitle.textContent = 'Drop to import into the IDE workspace';
        const dropHint = makeElement('div', '', 'max-width:420px;font-size:12px;color:#8f99b4;');
        dropHint.textContent =
            'Files land in the workspace inventory/ folder; folders keep their shape. ' +
            'Your inventory keeps its copy.';
        dropZone.append(dropTitle, dropHint);

        root.append(header, progressRow, pairingRow, frameWrap, bridge, overlay, dropZone);

        const view = {
            root, statusDot, statusText, startButton, stopButton, reloadButton, openButton,
            progressRow, progressLabel, progressBar, progressCancel,
            pairingRow, pairingMessage, pairingInput, authorizeButton,
            frameWrap, placeholder, iframe: null, currentFrameUrl: null,
            filesList, refreshButton, importButton,
            overlay, overlayList, expandedFolders: new Set(),
            dropZone,
            disposed: false
        };

        startButton.addEventListener('click', () => {
            this.autoFlowFailed = false;
            if (this.status.binary?.available || !this.status.managed?.supported) {
                void this._startIde();
            } else {
                this._ensureIdeUp();
            }
        });
        stopButton.addEventListener('click', () => void this._stopIde());
        reloadButton.addEventListener('click', () => {
            if (view.iframe) view.iframe.src = view.iframe.src;
        });
        openButton.addEventListener('click', () => {
            if (this.status.url) window.open(this._frameUrl(), '_blank', 'noopener');
        });
        progressCancel.addEventListener('click', () => {
            void this._request('runtime/cancel').catch(() => {});
        });
        authorizeButton.addEventListener('click', () => {
            void this._sendBootstrapProof(pairingInput.value.trim()).catch((error) => {
                this.status = { ...this.status, message: error.message };
                this._renderAll();
            });
        });
        refreshButton.addEventListener('click', () => void this._refreshWorkspaceFiles().catch(() => {}));
        importButton.addEventListener('click', () => this._showImportOverlay(view));
        overlayClose.addEventListener('click', () => this._hideImportOverlay(view));

        for (const type of ['dragenter', 'dragover']) {
            dropZone.addEventListener(type, (event) => {
                if (!dragCarriesInventoryFiles(event.dataTransfer?.types)) return;
                // core.inventory places anything dropped outside its own window
                // into the world; consuming the event keeps this drop an import.
                event.preventDefault();
                event.stopPropagation();
                event.dataTransfer.dropEffect = 'copy';
                this._setDropHover(view, true);
            });
        }
        dropZone.addEventListener('dragleave', (event) => {
            if (event.relatedTarget && dropZone.contains(event.relatedTarget)) return;
            this._setDropHover(view, false);
        });
        dropZone.addEventListener('drop', (event) => {
            if (!dragCarriesInventoryFiles(event.dataTransfer?.types)) return;
            event.preventDefault();
            event.stopPropagation();
            // dataTransfer is only readable inside the event, so parse now.
            const payload = readInventoryDragPayload(event.dataTransfer);
            this._setDropActive(false);
            void this._importDrop(payload, view);
        });

        this.views.add(view);
        this._syncDropZones();
        this._renderView(view);
        void this._connect().then(() => this._refreshStatus()).catch(() => this._renderAll());
        return view;
    },

    _disposeView(view) {
        if (!view || view.disposed) return;
        view.disposed = true;
        if (view.iframe) {
            try { view.iframe.src = 'about:blank'; } catch { /* already detached */ }
        }
        view.root.replaceChildren();
        this.views.delete(view);
        // Dropping the last window releases the add-on connection so the
        // server can begin its runtime idle-stop countdown; console commands
        // and a reopened window reconnect and resume on demand.
        if (this.views.size === 0 && !this.disposed) this._teardownSocket();
    },

    _frameUrl() {
        if (!this.status.url) return null;
        const folder = this.status.workspaceFolder
            ? `/?folder=${encodeURIComponent(this.status.workspaceFolder)}`
            : '/';
        return `${this.status.url}${folder}`;
    },

    _setDropActive(active) {
        const next = !!active;
        if (this.dropActive === next) return;
        this.dropActive = next;
        this._syncDropZones();
    },

    _setDropHover(view, hovering) {
        if (view.disposed) return;
        view.dropZone.style.borderColor = hovering ? '#4f7bff' : '#37415c';
        view.dropZone.style.background = hovering
            ? 'rgba(18,28,52,0.9)'
            : 'rgba(10,14,22,0.86)';
    },

    _syncDropZones() {
        for (const view of this.views) {
            if (view.disposed) continue;
            view.dropZone.style.display = this.dropActive ? 'flex' : 'none';
            if (!this.dropActive) this._setDropHover(view, false);
        }
    },

    _renderAll() {
        for (const view of this.views) this._renderView(view);
    },

    _renderView(view) {
        if (view.disposed) return;
        const status = this.status;
        const running = !!status.running && !!status.url;

        const provisioning = this.installing || this.provisioning?.phase === 'download' ||
            this.provisioning?.phase === 'verify' || this.provisioning?.phase === 'extract';

        view.statusDot.style.background = running
            ? '#39d98a'
            : status.connected ? '#e8c268' : '#5b6478';
        const product = status.managed?.product || 'code-server';
        view.statusText.textContent = this.importProgress
            ? `Importing ${Math.min(this.importProgress.done + 1, this.importProgress.total)} ` +
                `of ${this.importProgress.total} file(s)…`
            : provisioning
                ? `Setting up ${product}…`
                : this.busy
                ? 'Working…'
                : running
                    ? `Running on localhost:${status.port}`
                    : status.connected
                        ? status.binary?.available
                            ? `Ready — ${status.binary.version}`
                            : status.managed?.supported
                                ? `${product} will be installed automatically`
                                : 'No IDE backend is available on this platform'
                        : status.message || 'Not connected';

        view.startButton.style.display = !running ? '' : 'none';
        view.startButton.disabled = this.busy || provisioning || !status.connected;
        view.startButton.textContent = status.binary?.available || !status.managed?.supported
            ? 'Start IDE'
            : `Install & start (~${status.managed?.sizeMb || '?'} MB)`;
        view.stopButton.style.display = running ? '' : 'none';
        view.stopButton.disabled = this.busy;
        view.reloadButton.style.display = running ? '' : 'none';
        view.openButton.style.display = running ? '' : 'none';

        view.progressRow.style.display = provisioning ? 'flex' : 'none';
        if (provisioning) {
            const phase = this.provisioning?.phase || 'download';
            const received = Number(this.provisioning?.receivedBytes) || 0;
            const total = Number(this.provisioning?.totalBytes) || 0;
            const percent = total ? Math.min(100, Math.round(received / total * 100)) : 0;
            view.progressLabel.textContent = phase === 'download'
                ? `Downloading ${product} ${this.provisioning?.version || ''} — ${percent}%`
                : phase === 'verify'
                    ? 'Verifying the download against its pinned digest…'
                    : `Unpacking ${product}…`;
            view.progressBar.style.width = phase === 'download' ? `${percent}%` : '100%';
            view.progressCancel.style.display = phase === 'download' ? '' : 'none';
        }

        view.pairingRow.style.display = this.pairingRequired ? 'flex' : 'none';
        if (this.pairingRequired) {
            view.pairingMessage.textContent = status.message ||
                'Authorize the Code IDE for this unlocked Grid profile.';
            view.pairingInput.style.display = this.pairingMode === 'code' ? '' : 'none';
        }

        if (running) {
            const url = this._frameUrl();
            if (!view.iframe) {
                view.placeholder.style.display = 'none';
                const iframe = makeElement('iframe', '', 'flex:1;border:0;background:#0b0e15;');
                iframe.setAttribute('allow', 'clipboard-read; clipboard-write');
                iframe.referrerPolicy = 'no-referrer';
                iframe.src = url;
                view.iframe = iframe;
                view.currentFrameUrl = url;
                view.frameWrap.append(iframe);
            } else if (view.currentFrameUrl !== url) {
                view.iframe.src = url;
                view.currentFrameUrl = url;
            }
        } else {
            if (view.iframe) {
                view.iframe.remove();
                view.iframe = null;
                view.currentFrameUrl = null;
            }
            view.placeholder.style.display = 'flex';
            view.placeholder.replaceChildren();
            const headline = makeElement('div', '', 'font-size:14px;color:#c6cde2;');
            const detail = makeElement('div', '', 'max-width:460px;font-size:12px;');
            if (!status.connected) {
                headline.textContent = this.pairingRequired
                    ? 'Authorize the Code IDE to continue'
                    : 'Connecting to the local Code IDE host…';
                detail.textContent = this.pairingRequired
                    ? 'Authorizing grants the IDE window — including its terminal — access to this computer as your OS user.'
                    : (status.message || '');
            } else if (provisioning) {
                const product = status.managed?.product || 'code-server';
                headline.textContent = `Setting up ${product}`;
                detail.textContent = `Grid is downloading the pinned ${product} release, verifying ` +
                    'its digest, and installing it under the Grid data directory. The IDE starts ' +
                    'automatically when this finishes.';
            } else if (!status.binary?.available) {
                if (status.managed?.supported) {
                    headline.textContent = this.autoFlowFailed
                        ? 'Automatic setup did not finish'
                        : 'Preparing automatic setup…';
                    detail.textContent = this.autoFlowFailed
                        ? `${status.message || 'The install failed.'} Press "Install & start" to try again.`
                        : `${status.managed.product} ${status.managed.version} (~${status.managed.sizeMb} MB) ` +
                            `will be downloaded from ${status.managed.host || 'its pinned release host'} ` +
                            'and verified against a pinned digest.';
                } else {
                    headline.textContent = 'No IDE backend is available on this platform';
                    detail.textContent = status.binary?.error || '';
                }
            } else {
                headline.textContent = 'The IDE is not running';
                detail.textContent = this.autoFlowFailed
                    ? `${status.message || 'Starting failed.'} Press Start IDE to try again.`
                    : status.flavor === 'serve-web'
                        ? 'Starting VS Code with your per-profile workspace. The very first start ' +
                            'downloads VS Code server components from Microsoft and can take a few minutes.'
                        : 'Starting code-server with your per-profile workspace…';
            }
            view.placeholder.append(headline, detail);
        }

        view.filesList.replaceChildren();
        if (!this.workspaceFiles.length) {
            const empty = makeElement('div', '', 'color:#5f6880;font-size:12px;padding:2px 4px;');
            empty.textContent = status.connected
                ? 'No workspace files yet — drag files here from your inventory, ' +
                    'use Import, or create files in the IDE.'
                : 'Connect to list workspace files.';
            view.filesList.append(empty);
        }
        for (const file of this.workspaceFiles) {
            const row = makeElement('div', '',
                'display:flex;align-items:center;gap:8px;padding:2px 4px;border-radius:4px;');
            const name = makeElement('span', '',
                'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' +
                'font:12px ui-monospace,monospace;color:#dfe6ff;');
            name.textContent = file.path;
            name.title = file.path;
            const size = makeElement('span', '', 'color:#5f6880;font-size:11px;flex:none;');
            size.textContent = formatBytes(file.size);
            const exportButton = makeButton('Send to inventory', 'padding:2px 8px;font-size:11px;');
            exportButton.disabled = file.exportable === false;
            exportButton.addEventListener('click', () => void this._exportToInventory(file));
            row.append(name, size, exportButton);
            view.filesList.append(row);
        }
        if (this.workspaceTruncated) {
            const note = makeElement('div', '', 'color:#8a793f;font-size:11px;padding:2px 4px;');
            note.textContent = 'The listing was truncated; use the IDE for the full tree.';
            view.filesList.append(note);
        }
    },

    // --- Inventory import overlay ----------------------------------------

    _showImportOverlay(view) {
        view.overlay.style.display = 'flex';
        this._renderImportOverlay(view);
    },

    _hideImportOverlay(view) {
        view.overlay.style.display = 'none';
    },

    _renderImportOverlay(view) {
        const inventory = this.grid.modules.get('core.inventory')?.api;
        view.overlayList.replaceChildren();
        if (!inventory?.getItems) {
            const missing = makeElement('div', '', 'color:#8f99b4;');
            missing.textContent = 'The inventory module is unavailable.';
            view.overlayList.append(missing);
            return;
        }
        const renderLevel = (path, depth) => {
            const items = inventory.getItems(path) || [];
            if (!items.length && depth === 0) {
                const empty = makeElement('div', '', 'color:#5f6880;');
                empty.textContent = 'Your inventory is empty.';
                view.overlayList.append(empty);
                return;
            }
            for (const item of items) {
                const key = [...path, item.cid].join('/');
                const row = makeElement('div', '',
                    `display:flex;align-items:center;gap:8px;padding:3px 4px;border-radius:4px;` +
                    `margin-left:${depth * 16}px;`);
                if (item.isDirectory) {
                    const expanded = view.expandedFolders.has(key);
                    const toggle = makeButton(expanded ? '▾' : '▸', 'padding:1px 7px;');
                    const name = makeElement('span', '', 'flex:1;color:#c6cde2;cursor:pointer;');
                    name.textContent = item.name || 'Folder';
                    const flip = () => {
                        if (expanded) view.expandedFolders.delete(key);
                        else view.expandedFolders.add(key);
                        this._renderImportOverlay(view);
                    };
                    toggle.addEventListener('click', flip);
                    name.addEventListener('click', flip);
                    row.append(toggle, name);
                    view.overlayList.append(row);
                    if (expanded) renderLevel([...path, item.cid], depth + 1);
                    continue;
                }
                if (item.itemType === 'module') continue;
                const name = makeElement('span', '',
                    'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' +
                    'font:12px ui-monospace,monospace;color:#dfe6ff;');
                name.textContent = item.name || 'file';
                name.title = item.name || 'file';
                const size = makeElement('span', '', 'color:#5f6880;font-size:11px;flex:none;');
                size.textContent = formatBytes(item.size);
                const importButton = makeButton('Import', 'padding:2px 8px;font-size:11px;');
                if (Number(item.size) > MAX_TRANSFER_BYTES) {
                    importButton.disabled = true;
                    importButton.title = 'Files over 25 MB cannot be imported';
                }
                importButton.addEventListener('click', () => void this._importFromInventory({
                    path, cid: item.cid, name: item.name
                }, view));
                row.append(name, size, importButton);
                view.overlayList.append(row);
            }
        };
        renderLevel([], 0);
    }
};
