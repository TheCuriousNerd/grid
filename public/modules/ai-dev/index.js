// AI Dev: a private, in-world Codex development surface for Grid.
//
// Install from the Grid console (` key):
//   mod install /modules/ai-dev/index.js
// Open it with:
//   ai_dev
//
// The browser never receives OAuth tokens or raw Codex app-server RPC. It
// talks only to Grid's loopback-only /api/addons/ai-dev capability channel. The
// generic add-on host activates its server half on the first trusted connection.

export const manifest = {
    id: 'ext.ai-dev',
    name: 'AI Dev',
    version: '0.1.0',
    description: 'Private Codex presence, development workspace, review, and module sharing',
    dependencies: [
        'core.console', 'core.ui', 'core.entities', 'core.scene',
        'core.spaces', 'core.files', 'core.components', 'core.storage',
        'core.users', 'core.crypto'
    ]
};

const WINDOW_KIND = 'ai-dev-agent';
const SESSION_STORAGE_KEY = 'aiDevCapabilitySession:v1';
const MAX_RENDERED_EVENTS = 250;
const ALLOWED_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

function makeElement(tag, className = '', style = '') {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (style) element.style.cssText = style;
    return element;
}

function button(label, title = '') {
    const element = makeElement(
        'button',
        '',
        'border:1px solid #3b4054;background:#202436;color:#e8eaf2;border-radius:6px;' +
        'padding:6px 9px;font:12px system-ui;cursor:pointer;white-space:nowrap;'
    );
    element.type = 'button';
    element.textContent = label;
    if (title) element.title = title;
    return element;
}

function setButtonEnabled(element, enabled) {
    element.disabled = !enabled;
    element.style.opacity = enabled ? '1' : '0.45';
    element.style.cursor = enabled ? 'pointer' : 'not-allowed';
}

function shortIntegrity(value) {
    if (typeof value !== 'string') return '';
    return value.length > 28 ? `${value.slice(0, 20)}…${value.slice(-8)}` : value;
}

function safeClone(value) {
    try { return JSON.parse(JSON.stringify(value)); } catch { return null; }
}

export function resolveAgentWebSocketURL(locationLike = window.location) {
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
    return `${protocol}//localhost:${port}/api/addons/ai-dev`;
}

export function parseReviewedManifestId(source) {
    if (typeof source !== 'string') return null;
    const manifest = source.match(/export\s+const\s+manifest\s*=\s*\{([\s\S]{0,6000}?)\}\s*;?/m);
    const id = manifest?.[1]?.match(/(?:^|[,\n])\s*id\s*:\s*['"]([^'"\r\n]{1,160})['"]/m)?.[1];
    return id && /^(?!core\.)[a-z0-9][a-z0-9._-]*$/i.test(id) ? id : null;
}

function eventTitle(event) {
    switch (event.kind) {
        case 'user-message': return 'You';
        case 'assistant-delta': return 'Codex';
        case 'command-output': return 'Command output';
        case 'item-started': return event.item?.type === 'commandExecution' ? 'Running command' : 'Working';
        case 'item-completed': return 'Completed item';
        case 'diff-updated': return 'Current diff';
        case 'patch-updated': return 'File changes';
        case 'approval-requested': return 'Approval needed';
        case 'approval-resolved': return 'Approval resolved';
        case 'approval-expired': return 'Approval expired';
        case 'approval-denied-policy': return 'Blocked by module sandbox';
        case 'user-input-requested': return 'Codex has a question';
        case 'user-input-resolved': return 'Question answered';
        case 'user-input-expired': return 'Question expired';
        case 'turn-started': return 'Turn started';
        case 'turn-completed': return 'Turn completed';
        default: return 'Activity';
    }
}

function eventText(event) {
    switch (event.kind) {
        case 'user-message': return event.text || '';
        case 'assistant-delta': return event.delta || '';
        case 'command-output': return event.delta || '';
        case 'item-started':
        case 'item-completed': {
            const command = event.item?.command;
            if (Array.isArray(command)) return command.join(' ');
            return command || event.item?.text || event.item?.output || event.item?.type || '';
        }
        case 'diff-updated': return event.diff || '';
        case 'patch-updated': return (event.changes || [])
            .map((change) => `${change.kind || 'change'} ${change.path}\n${change.diff || ''}`)
            .join('\n');
        case 'approval-requested': {
            const primary = event.approvalType === 'command'
                ? (Array.isArray(event.command) ? event.command.join(' ') : event.command || 'Command')
                : event.approvalType === 'file-change'
                    ? (event.reason || 'Codex wants to change files.')
                    : `Requested permissions:\n${JSON.stringify(event.permissions || {}, null, 2)}`;
            const securityContext = [
                event.reason && event.approvalType === 'command' ? `Reason: ${event.reason}` : '',
                event.cwd ? `Working directory: ${event.cwd}` : '',
                event.grantRoot ? `Requested write root: ${event.grantRoot}` : '',
                event.additionalPermissions
                    ? `Additional permissions:\n${JSON.stringify(event.additionalPermissions, null, 2)}`
                    : '',
                event.networkApprovalContext
                    ? `Network context:\n${JSON.stringify(event.networkApprovalContext, null, 2)}`
                    : '',
                event.proposedExecpolicyAmendment
                    ? `Execution policy change:\n${JSON.stringify(event.proposedExecpolicyAmendment, null, 2)}`
                    : '',
                event.proposedNetworkPolicyAmendments
                    ? `Network policy changes:\n${JSON.stringify(event.proposedNetworkPolicyAmendments, null, 2)}`
                    : ''
            ].filter(Boolean);
            return [primary, ...securityContext].join('\n\n');
        }
        case 'approval-resolved': return event.decision ? `Decision: ${event.decision}` : 'Resolved';
        case 'approval-expired': return 'No decision was made before the approval expired.';
        case 'approval-denied-policy': return event.reason || 'The module sandbox denied expanded authority.';
        case 'user-input-requested': return (event.questions || [])
            .map((question) => `${question.header || 'Question'}: ${question.question || ''}`)
            .join('\n');
        case 'user-input-resolved': return 'Your answer was sent privately to Codex.';
        case 'user-input-expired': return 'The question expired without an answer.';
        case 'turn-completed': return event.error || event.status || 'completed';
        case 'turn-started': return event.status || 'in progress';
        default: return '';
    }
}

// App-server message/output notifications are deltas, often only a few words
// each. Keep the transport history lossless, but present adjacent chunks for
// one item as a single transcript card so a normal answer does not become
// hundreds of tiny cards (or push its own beginning out of the render cap).
export function coalesceTranscriptEvents(events = []) {
    const coalesced = [];
    for (const event of events) {
        const previous = coalesced[coalesced.length - 1];
        const isDelta = event?.kind === 'assistant-delta' || event?.kind === 'command-output';
        if (isDelta && previous?.kind === event.kind &&
            previous.threadId === event.threadId && previous.turnId === event.turnId &&
            previous.itemId === event.itemId) {
            coalesced[coalesced.length - 1] = {
                ...previous,
                ...event,
                delta: `${previous.delta || ''}${event.delta || ''}`
            };
        } else {
            coalesced.push(event);
        }
    }
    return coalesced;
}

const aiDev = {
    async onLoad(grid, ctx) {
        this.grid = grid;
        this.ctx = ctx;
        this.socket = null;
        this.socketReady = false;
        this.connectPromise = null;
        this.connectResolve = null;
        this.connectReject = null;
        this.pending = new Map();
        this.nextRequestId = 1;
        this.reconnectAttempt = 0;
        this.bootstrapChallenge = null;
        this.bootstrapProofPending = false;
        this.pairingRequired = false;
        this.pairingMode = null;
        this.pairingConfirmationToken = '';
        this.pairingCode = '';
        this.connectCredentialsSent = false;
        this.views = new Set();
        this.status = {
            connected: false,
            authenticated: false,
            adapter: 'codex',
            message: 'Connecting to the local Grid agent host…'
        };
        this.models = [];
        this.repoAvailable = false;
        this.threads = new Map();
        this.currentThreadId = null;
        this.events = new Map();
        this.review = null;
        this.loginInfo = null;
        this.embodimentId = ctx.previousState?.embodimentId || null;
        this.busy = false;
        this.disposed = false;

        const ui = grid.modules.get('core.ui')?.api;
        const kindDisposer = ui?.registerWindowKind?.(WINDOW_KIND, (params, context) => {
            const owner = grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
            if (context?.entity && context.entity.data?.owner !== owner) return null;
            return this._buildWindowOptions(params);
        });
        ctx.use(kindDisposer);

        const commandDisposer = grid.modules.get('core.console')?.api?.registerCommand?.(
            'ai_dev',
            async (args = []) => {
                const subcommand = String(args[0] || 'open').toLowerCase();
                if (subcommand === 'status') {
                    const status = await this._request('status/read').catch((error) => ({
                        unavailable: true,
                        error: error.message
                    }));
                    const consoleApi = grid.modules.get('core.console')?.api;
                    consoleApi?.log?.(
                        status.unavailable
                            ? `AI Dev unavailable: ${status.error}`
                            : `AI Dev: ${status.authenticated ? 'authenticated' : 'sign-in needed'} · ${status.adapter || 'codex'}`,
                        status.unavailable ? '#ff7272' : '#67d8ef',
                        status.unavailable ? 'error' : 'info'
                    );
                    return;
                }
                this.open({ mode: subcommand === 'repo' ? 'repo' : 'module' });
            },
            'Open the private Codex development surface',
            {
                owner: grid.moduleId,
                usage: 'ai_dev [open|module|repo|status]',
                examples: ['ai_dev', 'ai_dev module', 'ai_dev repo', 'ai_dev status'],
                category: 'Development'
            }
        );
        ctx.use(commandDisposer);

        grid.modules.on('entity:removed', ({ id }) => {
            if (id === this.embodimentId) this.embodimentId = null;
        });
        grid.modules.on('module-artifact:review-requested', ({ entityId }) => {
            void this.reviewSharedModule(entityId);
        });

        ctx.use(() => this._closeSocket());
        void this._connect().catch(() => {});
        ui?.showNotification?.('AI Dev loaded — run ai_dev to open Codex', 3500);
    },

    async onReady() {
        // At boot, onReady runs just before the startup space is loaded; the
        // documented onSpaceEnter hook below is authoritative. This short
        // fallback is for installing AI Dev into an already-running world.
        this.ctx.setTimeout(() => void this._ensureEmbodiment(), 300);
    },

    async onSpaceLeave() {
        await this._removeEmbodiment();
    },

    async onSpaceEnter() {
        await this._ensureEmbodiment();
    },

    async onDisable() {
        await this._removeEmbodiment();
    },

    async onEnable() {
        await this._ensureEmbodiment();
    },

    async onUnload(grid, { reloading } = {}) {
        this.disposed = true;
        this._closeSocket();
        this.views.clear();
        if (!reloading) {
            await this._removeEmbodiment(grid);
            return null;
        }
        return { embodimentId: this.embodimentId };
    },

    open({ mode = null } = {}) {
        const uiModule = this.grid.modules.get('core.ui');
        const existing = [...(uiModule?.windowManager?.windows || [])]
            .find((win) => win.kind === WINDOW_KIND);
        if (existing) {
            existing.activate?.();
            const view = [...this.views].find((candidate) => candidate.root === existing.body?.firstChild);
            if (view && mode) view.mode.value = mode;
            return existing;
        }
        const ownerKey = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
        const options = this._buildWindowOptions({ ownerKey, initialMode: mode || 'module' });
        return this.grid.modules.get('core.ui')?.api?.createWindow?.({
            kind: WINDOW_KIND,
            params: { ownerKey },
            ...options
        });
    },

    _buildWindowOptions(params = {}) {
        const view = this._buildView(params.initialMode || 'module');
        return {
            title: 'AI Dev · Codex',
            content: view.root,
            width: 780,
            height: 640,
            minWidth: 560,
            minHeight: 420,
            resizable: true,
            privatePlacement: true,
            onDispose: () => this.views.delete(view)
        };
    },

    _buildView(initialMode) {
        const root = makeElement(
            'div',
            'ai-dev-root',
            'height:100%;min-height:390px;display:flex;flex-direction:column;gap:8px;' +
            'color:#e8eaf2;font:12px/1.45 system-ui;background:#11131c;'
        );
        const top = makeElement('div', '', 'display:flex;align-items:center;gap:7px;flex-wrap:wrap;');
        const status = makeElement(
            'span',
            '',
            'border:1px solid #34394b;border-radius:999px;padding:4px 8px;color:#aeb6cc;'
        );
        const mode = makeElement('select', '', 'background:#202436;color:#eef;border:1px solid #3b4054;border-radius:6px;padding:5px;');
        mode.append(new Option('Module workspace', 'module'), new Option('Grid repository', 'repo'));
        mode.value = initialMode === 'repo' ? 'repo' : 'module';
        const model = makeElement('select', '', 'max-width:180px;background:#202436;color:#eef;border:1px solid #3b4054;border-radius:6px;padding:5px;');
        model.append(new Option('Default model', ''));
        const effort = makeElement('select', '', 'background:#202436;color:#eef;border:1px solid #3b4054;border-radius:6px;padding:5px;');
        for (const value of ALLOWED_EFFORTS) effort.append(new Option(value, value));
        effort.value = 'high';
        const newThread = button('New thread', 'Start a separate Codex thread in the selected sandbox');
        const threadSelect = makeElement('select', '', 'max-width:180px;background:#202436;color:#eef;border:1px solid #3b4054;border-radius:6px;padding:5px;');
        threadSelect.append(new Option('No thread', ''));
        const closeThread = button('Close thread', 'Archive the selected Codex thread');
        const login = button('Sign in', 'Authenticate Codex using ChatGPT OAuth');
        const stop = button('Stop', 'Interrupt the active Codex turn');
        top.append(status, mode, model, effort, newThread, threadSelect, closeThread, login, stop);

        const privacy = makeElement(
            'div',
            '',
            'padding:6px 8px;border:1px solid #353047;background:#1c1828;border-radius:6px;color:#c8b6ff;'
        );
        privacy.textContent = '🔒 Private surface: other users see a blank plane. Module mode can write only its isolated workspace; repo mode can edit this checkout.';

        const pairingInfo = makeElement(
            'div',
            '',
            'display:none;align-items:center;gap:7px;flex-wrap:wrap;padding:7px;border:1px solid #705d2d;background:#2a2414;border-radius:6px;color:#f2d48c;'
        );
        const pairingLabel = makeElement('span');
        pairingLabel.textContent = 'Authorize AI Dev for this unlocked Grid profile.';
        const pairingInput = makeElement('input', '', 'min-width:180px;background:#111522;color:#eef;border:1px solid #756334;border-radius:5px;padding:5px;font:12px ui-monospace,monospace;');
        pairingInput.type = 'password';
        pairingInput.autocomplete = 'off';
        pairingInput.spellcheck = false;
        const pair = button('Authorize profile');
        pairingInfo.append(pairingLabel, pairingInput, pair);

        const body = makeElement('div', '', 'display:grid;grid-template-columns:minmax(0,1fr) 260px;gap:8px;min-height:0;flex:1;');
        const conversation = makeElement('div', '', 'display:flex;flex-direction:column;min-width:0;min-height:0;border:1px solid #292e3d;border-radius:8px;overflow:hidden;');
        const transcript = makeElement('div', '', 'min-height:0;flex:1;overflow:auto;padding:9px;background:#0d0f16;');
        const promptRow = makeElement('div', '', 'display:flex;gap:6px;padding:7px;border-top:1px solid #292e3d;background:#171a25;');
        const prompt = makeElement('textarea', '', 'flex:1;min-height:58px;max-height:140px;resize:vertical;background:#0d0f16;color:#f3f4f8;border:1px solid #363c4f;border-radius:6px;padding:7px;font:12px/1.4 ui-monospace,monospace;');
        prompt.placeholder = 'Ask Codex to build, change, test, or inspect…';
        const send = button('Send', 'Start a Codex turn');
        promptRow.append(prompt, send);
        conversation.append(transcript, promptRow);

        const workspace = makeElement('div', '', 'display:flex;flex-direction:column;gap:6px;min-width:0;min-height:0;border:1px solid #292e3d;border-radius:8px;padding:8px;background:#151823;');
        const workspaceTitle = makeElement('strong');
        workspaceTitle.textContent = 'Module review';
        const fileSelect = makeElement('select', '', 'width:100%;background:#202436;color:#eef;border:1px solid #3b4054;border-radius:6px;padding:5px;');
        fileSelect.append(new Option('module.js', 'module.js'));
        const fileActions = makeElement('div', '', 'display:flex;gap:5px;flex-wrap:wrap;');
        const refreshFiles = button('Refresh');
        const reviewFile = button('Review');
        const testFile = button('Syntax test');
        fileActions.append(refreshFiles, reviewFile, testFile);
        const reviewMeta = makeElement('div', '', 'min-height:34px;color:#9fa8bf;word-break:break-all;');
        const source = makeElement('pre', '', 'margin:0;min-height:100px;flex:1;overflow:auto;white-space:pre-wrap;word-break:break-word;background:#0c0e14;border:1px solid #292e3d;border-radius:6px;padding:7px;color:#cbd5e1;font:10px/1.35 ui-monospace,monospace;');
        source.textContent = 'Select Review to inspect module.js. Nothing is evaluated automatically.';
        const applyActions = makeElement('div', '', 'display:grid;grid-template-columns:1fr 1fr;gap:5px;');
        const load = button('Load / reload', 'Run the reviewed source for this session');
        const install = button('Install', 'Run and persist the exact hash-pinned reviewed source');
        const share = button('Share chip', 'Create a transferable source artifact and an inert module chip');
        const clear = button('Clear review');
        applyActions.append(load, install, share, clear);
        const warning = makeElement('small', '', 'color:#e9b86b;');
        warning.textContent = 'Loading executes reviewed JavaScript in Grid. Sharing never executes it for recipients.';
        workspace.append(workspaceTitle, fileSelect, fileActions, reviewMeta, source, applyActions, warning);
        body.append(conversation, workspace);

        const loginInfo = makeElement('div', '', 'display:none;padding:7px;border:1px solid #384568;border-radius:6px;background:#172036;');
        root.append(top, privacy, pairingInfo, loginInfo, body);

        const view = {
            root, status, mode, model, effort, newThread, threadSelect, closeThread, login, stop,
            transcript, prompt, send, fileSelect, refreshFiles, reviewFile,
            testFile, reviewMeta, source, load, install, share, clear, loginInfo,
            pairingInfo, pairingLabel, pairingInput, pair
        };
        this.views.add(view);

        send.onclick = () => void this._sendPrompt(view);
        prompt.onkeydown = (event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void this._sendPrompt(view);
            }
        };
        newThread.onclick = () => void this._createThread(view);
        threadSelect.onchange = () => {
            this.currentThreadId = threadSelect.value || null;
            this._renderAll();
        };
        closeThread.onclick = () => void this._closeCurrentThread();
        stop.onclick = () => void this._stopTurn();
        login.onclick = () => void this._startLogin();
        mode.onchange = () => this._renderView(view);
        model.onchange = () => this._syncEffortOptions(view);
        refreshFiles.onclick = () => void this._refreshWorkspaceFiles();
        reviewFile.onclick = () => void this._reviewWorkspaceFile(fileSelect.value);
        testFile.onclick = () => void this._syntaxTestReview();
        load.onclick = () => void this._applyReview(false);
        install.onclick = () => void this._applyReview(true);
        share.onclick = () => void this._shareReview();
        clear.onclick = () => {
            this.review = null;
            this._renderAll();
        };
        pair.onclick = () => {
            if (this.pairingMode === 'code') {
                this.pairingCode = pairingInput.value.trim();
            }
            void this._sendBootstrapProof().catch((error) => this._notify(error.message));
        };

        this._renderView(view);
        void this._connect().then(() => {
            void this._loadModels();
            void this._refreshWorkspaceFiles();
        }).catch(() => {});
        return view;
    },

    async _connect() {
        if (this.disposed) throw new Error('AI Dev is unloaded');
        if (this.socketReady && this.socket?.readyState === WebSocket.OPEN) return true;
        if (this.connectPromise) return await this.connectPromise;

        this.connectPromise = new Promise((resolve, reject) => {
            this.connectResolve = resolve;
            this.connectReject = reject;
        });
        const socket = new WebSocket(resolveAgentWebSocketURL());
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
            this.status = {
                ...this.status,
                connected: false,
                message: 'The local AI Dev host is unavailable.'
            };
            this._renderAll();
        };
        socket.onclose = (event) => {
            const wasReady = this.socketReady;
            this.socketReady = false;
            this.socket = null;
            this.bootstrapChallenge = null;
            this.bootstrapProofPending = false;
            this.pairingRequired = false;
            this.pairingMode = null;
            this.pairingConfirmationToken = '';
            this.pairingCode = '';
            this.connectCredentialsSent = false;
            const rejection = new Error(event.reason || 'AI Dev connection closed');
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
            if (!this.disposed) {
                const delay = Math.min(10_000, 500 * (2 ** this.reconnectAttempt++));
                this.ctx.setTimeout(() => void this._connect().catch(() => {}), delay);
            }
            if (!wasReady) this.connectReject?.(rejection);
        };
        return await this.connectPromise;
    },

    _closeSocket() {
        this.disposed = true;
        const socket = this.socket;
        this.socket = null;
        this.socketReady = false;
        this.bootstrapChallenge = null;
        this.bootstrapProofPending = false;
        this.pairingRequired = false;
        this.pairingMode = null;
        this.pairingConfirmationToken = '';
        this.pairingCode = '';
        if (socket) {
            socket.onclose = null;
            socket.onerror = null;
            socket.onmessage = null;
            try { socket.close(); } catch { /* already closed */ }
        }
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error('AI Dev unloaded'));
        }
        this.pending.clear();
    },

    async _sendBootstrapProof() {
        const challenge = this.bootstrapChallenge;
        if (!challenge || this.socket?.readyState !== WebSocket.OPEN) {
            throw new Error('The AI Dev pairing challenge is unavailable; reconnect and try again');
        }
        if (this.bootstrapProofPending) {
            throw new Error('AI Dev is already verifying this Grid profile');
        }
        const pairing = {};
        if (this.pairingMode === 'confirm') {
            if (!this.pairingConfirmationToken) {
                throw new Error('The AI Dev authorization request expired; reconnect and try again');
            }
            pairing.confirmationToken = this.pairingConfirmationToken;
        } else if (this.pairingMode === 'code') {
            if (!this.pairingCode) throw new Error('Enter the configured AI Dev pairing code');
            pairing.pairingCode = this.pairingCode;
        }
        this.bootstrapProofPending = true;
        try {
            const profileId = this.grid.profileManager?.getSession?.()?.profileId || null;
            const data = { ...challenge, profileId };
            const cryptoApi = this.grid.modules.get('core.crypto')?.api;
            const proof = await cryptoApi?.sign?.(data);
            if (!proof?.signature || !proof?.signer) {
                throw new Error('The active Grid profile could not sign the AI Dev pairing challenge');
            }
            this.bootstrapChallenge = null;
            this.pairingRequired = false;
            this.pairingMode = null;
            this.pairingConfirmationToken = '';
            this.pairingCode = '';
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
            const mode = message.payload?.mode;
            const confirmationToken = typeof message.payload?.confirmationToken === 'string' &&
                /^[A-Za-z0-9_-]{24,128}$/.test(message.payload.confirmationToken)
                ? message.payload.confirmationToken
                : '';
            if (mode !== 'code' && (mode !== 'confirm' || !confirmationToken)) {
                this.pairingRequired = false;
                this.pairingMode = null;
                this.pairingConfirmationToken = '';
                this.pairingCode = '';
                this.status = {
                    ...this.status,
                    connected: false,
                    message: 'The local AI Dev host sent an invalid authorization request'
                };
                this._renderAll();
                return;
            }
            this.pairingRequired = true;
            this.pairingMode = mode;
            this.pairingConfirmationToken = mode === 'confirm' ? confirmationToken : '';
            this.pairingCode = '';
            this.status = {
                ...this.status,
                connected: false,
                message: message.payload?.message || 'Pair this Grid profile with the local server'
            };
            this._renderAll();
            return;
        }
        if (message.type === 'session/ready') {
            this.socketReady = true;
            this.reconnectAttempt = 0;
            this.pairingRequired = false;
            this.pairingMode = null;
            this.pairingConfirmationToken = '';
            this.pairingCode = '';
            this.bootstrapChallenge = null;
            this.repoAvailable = message.payload?.repoAvailable === true;
            if (message.payload?.sessionSecret) {
                this.grid.modules.get('core.storage')?.api?.set?.(SESSION_STORAGE_KEY, {
                    sessionId: message.payload.sessionId,
                    sessionSecret: message.payload.sessionSecret
                });
            }
            for (const summary of message.payload?.threads || []) {
                this.threads.set(summary.threadId, summary);
                if (!this.currentThreadId) this.currentThreadId = summary.threadId;
                if (summary.activeTurnId) this.busy = true;
            }
            this.status = { ...this.status, connected: true, message: 'Connected' };
            this.connectResolve?.(true);
            this.connectPromise = null;
            this.connectResolve = this.connectReject = null;
            this._setEmbodimentBusy(this.busy);
            this._renderAll();
            return;
        }
        if (message.type === 'request/result') {
            const pending = this.pending.get(message.requestId);
            if (!pending) return;
            this.pending.delete(message.requestId);
            clearTimeout(pending.timer);
            if (message.ok) pending.resolve(message.value);
            else pending.reject(new Error(message.error?.message || 'AI Dev request failed'));
            return;
        }
        if (message.type === 'status/updated') {
            this.status = { ...message.payload, connected: true, message: message.payload?.unavailable ? message.payload.error : 'Connected' };
            this._renderAll();
            return;
        }
        if (message.type === 'thread/snapshot') {
            const threadId = message.payload?.threadId;
            if (threadId) this.events.set(threadId, message.payload.events || []);
            this._renderAll();
            return;
        }
        if (message.type === 'thread/event') {
            const event = message.payload;
            if (!event?.threadId) return;
            const events = this.events.get(event.threadId) || [];
            events.push(event);
            if (events.length > 500) events.splice(0, events.length - 500);
            this.events.set(event.threadId, events);
            if (event.kind === 'turn-started') this._setEmbodimentBusy(true);
            if (event.kind === 'turn-completed') this._setEmbodimentBusy(false);
            this._renderAll();
            return;
        }
        if (message.type === 'agent/error') {
            this.status = { ...this.status, unavailable: true, message: message.payload?.message || 'Codex stopped' };
            this._setEmbodimentBusy(false);
            this._renderAll();
        }
    },

    async _request(type, payload = {}) {
        await this._connect();
        if (!this.socketReady || this.socket?.readyState !== WebSocket.OPEN) {
            throw new Error('AI Dev is not connected');
        }
        const requestId = `grid-ai-${this.nextRequestId++}`;
        return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                reject(new Error(`${type} timed out`));
            }, 45_000);
            this.pending.set(requestId, { resolve, reject, timer });
            this.socket.send(JSON.stringify({ type, requestId, payload }));
        });
    },

    async _loadModels() {
        try {
            const result = await this._request('models/list');
            this.models = Array.isArray(result?.models) ? result.models : [];
            this._renderAll();
        } catch { /* status surface already explains unavailable host */ }
    },

    async _createThread(view) {
        const mode = view?.mode?.value === 'repo' ? 'repo' : 'module';
        if (mode === 'repo' && !this.repoAvailable) {
            this._notify('Repository mode is unavailable in this Grid build');
            return null;
        }
        if (mode === 'repo' && !window.confirm(
            'Repository mode lets Codex edit this Grid checkout inside a restricted-read workspace-write sandbox. This confirmation is signed by your active Grid profile. Continue?'
        )) return null;
        try {
            let repoProof = null;
            if (mode === 'repo') {
                const challenge = await this._request('repo/authorization/challenge');
                repoProof = await this.grid.modules.get('core.crypto')?.api?.sign?.(challenge);
                if (!repoProof?.signature || !repoProof?.signer) {
                    throw new Error('The active Grid profile could not authorize repository mode');
                }
            }
            const result = await this._request('thread/start', {
                mode,
                model: view?.model?.value || null,
                ...(repoProof ? { repoProof } : {})
            });
            this.threads.set(result.threadId, result);
            this.currentThreadId = result.threadId;
            if (!this.events.has(result.threadId)) this.events.set(result.threadId, []);
            this._renderAll();
            if (mode === 'module') void this._refreshWorkspaceFiles();
            return result;
        } catch (error) {
            this._notify(error.message);
            return null;
        }
    },

    async _closeCurrentThread() {
        const threadId = this.currentThreadId;
        if (!threadId) return;
        try {
            await this._request('thread/close', { threadId });
            this.threads.delete(threadId);
            this.events.delete(threadId);
            this.currentThreadId = this.threads.keys().next().value || null;
            this.busy = false;
            this._setEmbodimentBusy(false);
            this._renderAll();
        } catch (error) {
            this._notify(error.message);
        }
    },

    async _sendPrompt(view) {
        const prompt = view.prompt.value.trim();
        if (!prompt || this.busy) return;
        let thread = this.currentThreadId && this.threads.get(this.currentThreadId);
        if (!thread || thread.mode !== view.mode.value) {
            thread = await this._createThread(view);
        }
        if (!thread) return;
        view.prompt.value = '';
        this._setEmbodimentBusy(true);
        this._renderAll();
        try {
            await this._request('turn/start', {
                threadId: thread.threadId,
                prompt,
                model: view.model.value || null,
                effort: view.effort.value || null
            });
        } catch (error) {
            this._setEmbodimentBusy(false);
            this._notify(error.message);
        }
    },

    async _stopTurn() {
        const thread = this.currentThreadId && this.threads.get(this.currentThreadId);
        if (!thread) return;
        try {
            await this._request('turn/interrupt', { threadId: thread.threadId });
        } catch (error) {
            this._notify(error.message);
        }
    },

    async _startLogin() {
        try {
            this.loginInfo = await this._request('auth/login/start', { deviceCode: false });
            this._renderAll();
        } catch (error) {
            this._notify(error.message);
        }
    },

    async _refreshWorkspaceFiles() {
        try {
            const result = await this._request('workspace/list');
            this.workspaceFiles = (result.files || []).filter((file) => /\.m?js$/i.test(file.path));
            this._renderAll();
        } catch (error) {
            this._notify(error.message);
        }
    },

    async _reviewWorkspaceFile(relativePath) {
        try {
            const result = await this._request('workspace/read', { path: relativePath || 'module.js' });
            this.review = {
                origin: 'workspace',
                path: result.path,
                name: result.name,
                source: result.source,
                integrity: result.integrity,
                moduleId: parseReviewedManifestId(result.source),
                testOk: false,
                testOutput: 'Not syntax checked yet'
            };
            this._renderAll();
        } catch (error) {
            this._notify(error.message);
        }
    },

    async _syntaxTestReview() {
        if (!this.review?.source) {
            this._notify('Review a module source first');
            return;
        }
        try {
            const result = await this._request('module/check', {
                source: this.review.source,
                integrity: this.review.integrity
            });
            this.review.testOk = result.ok === true;
            this.review.testOutput = result.output;
            this.review.integrity = result.integrity;
            this._renderAll();
            this._notify(result.ok ? 'Module syntax is valid' : 'Module syntax check failed');
        } catch (error) {
            this.review.testOk = false;
            this.review.testOutput = error.message;
            this._renderAll();
            this._notify(error.message);
        }
    },

    async _applyReview(persist) {
        const review = this.review;
        if (!review?.source) {
            this._notify('Review a module source first');
            return;
        }
        if (!review.testOk) {
            this._notify('Run the syntax test before loading reviewed code');
            return;
        }
        if (!review.moduleId) {
            this._notify('The reviewed source needs an exported non-core manifest id');
            return;
        }
        if (review.moduleId === this.grid.moduleId) {
            this._notify('AI Dev cannot replace itself from its active review window');
            return;
        }
        const action = persist ? 'install and persist' : 'load for this session';
        if (!window.confirm(
            `This will ${action} ${review.moduleId}. JavaScript can act with your Grid module permissions. Continue?`
        )) return;
        try {
            if (persist) {
                await this.grid.modules.installFromCode(review.source, {
                    id: review.moduleId,
                    integrity: review.integrity,
                    artifact: {
                        origin: review.origin,
                        name: review.name,
                        integrity: review.integrity
                    }
                });
            } else {
                await this.grid.modules.loadOrReloadFromCode(review.source, {
                    id: review.moduleId,
                    integrity: review.integrity,
                    externalOnly: true
                });
            }
            this._notify(`${review.moduleId} ${persist ? 'installed' : 'loaded'}`);
            this._renderAll();
        } catch (error) {
            this._notify(`${persist ? 'Install' : 'Load'} failed: ${error.message}`);
        }
    },

    async _shareReview() {
        const review = this.review;
        if (!review?.source || !review.testOk || !review.moduleId) {
            this._notify('Review a module with an exported id and pass its syntax test before sharing');
            return;
        }
        try {
            const files = this.grid.modules.get('core.files');
            const entities = this.grid.modules.get('core.entities');
            const scene = this.grid.modules.get('core.scene');
            if (!files?.api?.spawnFileEntity || !entities?.api?.spawn || !scene?.camera) {
                throw new Error('Grid file sharing is unavailable');
            }
            const direction = scene.camera.getWorldDirection(new window.THREE.Vector3());
            const center = scene.camera.position.clone().addScaledVector(direction, 3);
            center.y = Math.max(0.7, center.y);
            const filename = `${review.moduleId.replace(/[^a-z0-9._-]+/gi, '-')}.grid-module.js`;
            const file = new File([review.source], filename, { type: 'text/javascript', lastModified: Date.now() });
            const fileEntity = await files.api.spawnFileEntity(file, {
                x: center.x - 0.7, y: center.y, z: center.z
            });
            if (!fileEntity) throw new Error('Could not create the shared source artifact');
            const prepared = await this._waitForPreparedFile(fileEntity.id, 30_000);
            const artifact = {
                fileId: prepared.id,
                hash: prepared.data.hash,
                name: prepared.data.name,
                size: prepared.data.size,
                mimeType: prepared.data.mimeType,
                lastModified: prepared.data.lastModified,
                owner: prepared.data.owner,
                shareCapability: safeClone(prepared.data.shareCapability)
            };
            const chip = await entities.api.spawn('core:module', {
                position: { x: center.x + 0.7, y: center.y, z: center.z },
                moduleId: review.moduleId,
                name: review.moduleId,
                moduleType: 'user',
                version: this.grid.modules.manifests.get(review.moduleId)?.version || null,
                source: `grid-artifact:${artifact.hash}`,
                integrity: review.integrity,
                artifact,
                movementLocked: false
            });
            if (!chip) throw new Error('Could not create the module chip');
            this._notify(`Shared ${review.moduleId} as a source file and inert review chip`);
        } catch (error) {
            this._notify(`Share failed: ${error.message}`);
        }
    },

    _waitForPreparedFile(fileId, timeoutMs) {
        return new Promise((resolve, reject) => {
            let settled = false;
            const cleanup = () => {
                this.ctx.clearTimer(timer);
                this.ctx.clearTimer(pollTimer);
                this.ctx.signal.removeEventListener('abort', onAbort);
            };
            const finish = (error, entity = null) => {
                if (settled) return;
                settled = true;
                cleanup();
                if (error) reject(error);
                else resolve(entity);
            };
            const poll = () => {
                const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
                if (entity?.data?.hash && !entity.data.preparing) {
                    finish(null, entity);
                    return;
                }
                if (!settled) pollTimer = this.ctx.setTimeout(poll, 100);
            };
            const onAbort = () => finish(new Error('AI Dev unloaded while sharing'));
            const timer = this.ctx.setTimeout(
                () => finish(new Error('Preparing the shared source timed out')),
                timeoutMs
            );
            let pollTimer = this.ctx.setTimeout(poll, 0);
            this.ctx.signal.addEventListener('abort', onAbort, { once: true });
        });
    },

    async _ensureSharedArtifactBlob(artifact, timeoutMs = 30_000) {
        if (!artifact || !/^[a-f0-9]{64}$/.test(artifact.hash || '')) {
            throw new Error('The shared module artifact has an invalid SHA-256 hash');
        }
        const currentFiles = () => this.grid.modules.get('core.files')?.api;
        let blob = await currentFiles()?.ensureBlob?.(null, artifact);
        if (blob) return blob;

        const transferFileId = artifact.fileId || `module-artifact-${artifact.hash}`;
        const transfer = await currentFiles()?.requestTransfer?.(
            transferFileId,
            artifact.owner || null,
            { manifest: artifact, userInitiated: true }
        );
        if (!transfer?.ok) {
            throw new Error(`The module source could not be requested (${transfer?.reason || 'unavailable'})`);
        }

        const startedAt = Date.now();
        while (!this.ctx.signal.aborted && Date.now() - startedAt < timeoutMs) {
            if (await currentFiles()?.hasBlobFor?.(artifact.hash)) {
                blob = await currentFiles()?.ensureBlob?.(null, artifact);
                if (blob) return blob;
            }
            await this._contextDelay(100);
        }
        if (this.ctx.signal.aborted) throw new Error('AI Dev unloaded while downloading the module source');
        throw new Error('Downloading the shared module source timed out');
    },

    _contextDelay(ms) {
        return new Promise((resolve, reject) => {
            const signal = this.ctx.signal;
            if (signal.aborted) {
                reject(new Error('AI Dev unloaded while downloading the module source'));
                return;
            }
            let settled = false;
            let timer = 0;
            const finish = (error = null) => {
                if (settled) return;
                settled = true;
                this.ctx.clearTimer(timer);
                signal.removeEventListener('abort', onAbort);
                if (error) reject(error);
                else resolve();
            };
            const onAbort = () => finish(
                new Error('AI Dev unloaded while downloading the module source')
            );
            signal.addEventListener('abort', onAbort, { once: true });
            timer = this.ctx.setTimeout(() => finish(), ms);
        });
    },

    async reviewSharedModule(entityId) {
        this.open();
        try {
            const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
            const artifact = entity?.data?.artifact;
            const integrity = entity?.data?.integrity;
            if (entity?.type !== 'core:module' || !artifact?.hash || !integrity) {
                throw new Error('This chip does not contain a reviewable shared artifact');
            }
            const blob = await this._ensureSharedArtifactBlob(artifact);
            if (blob.size > 1024 * 1024) throw new Error('Shared module exceeds the 1 MiB review limit');
            const source = await blob.text();
            this.review = {
                origin: 'shared-chip',
                entityId,
                name: artifact.name || `${entity.data.moduleId}.js`,
                source,
                integrity,
                moduleId: parseReviewedManifestId(source),
                testOk: false,
                testOutput: 'Hash and syntax have not been verified yet'
            };
            this._renderAll();
            this._notify('Shared source downloaded for review; it has not been executed');
        } catch (error) {
            this._notify(error.message);
        }
    },

    async _ensureEmbodiment() {
        if (this.disposed) return null;
        const spaces = this.grid.modules.get('core.spaces')?.api;
        if (spaces?.getContext?.()?.type === 'visiting') return null;
        const entities = this.grid.modules.get('core.entities');
        const owner = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        if (!entities?.api?.spawn || !owner) return null;
        let entity = this.embodimentId && entities.api.get(this.embodimentId);
        if (!entity) {
            entity = (entities.api.getAll?.() || []).find((candidate) =>
                candidate.data?.aiDevAgent === true && candidate.data?.owner === owner);
        }
        if (entity) {
            this.embodimentId = entity.id;
            this._setEmbodimentBusy(this.busy);
            return entity;
        }
        const scene = this.grid.modules.get('core.scene');
        if (!scene?.camera) return null;
        const direction = scene.camera.getWorldDirection(new window.THREE.Vector3());
        const position = scene.camera.position.clone().addScaledVector(direction, 2.4);
        position.y = Math.max(0.75, position.y);
        entity = await entities.api.spawn('core:capsule', {
            position: { x: position.x, y: position.y, z: position.z },
            scale: { x: 0.72, y: 0.72, z: 0.72 },
            owner,
            color: '#18c7ff',
            opacity: 0.94,
            bob: true,
            rotate: this.busy,
            rotationSpeed: 90,
            movementLocked: true,
            mutationAccess: { mode: 'owner', users: [] },
            aiDevAgent: true,
            aiDevProvider: 'codex',
            components: [{
                id: crypto.randomUUID(),
                type: 'text-sign',
                version: 1,
                enabled: true,
                properties: {
                    text: 'Codex',
                    fontSize: 92,
                    color: '#dffbff',
                    backgroundColor: '#07131c',
                    backgroundOpacity: 0.78,
                    alignment: 'center',
                    billboard: true,
                    width: 1.25,
                    height: 0.38,
                    offsetX: 0,
                    offsetY: 1.1,
                    offsetZ: 0
                }
            }]
        });
        if (entity) this.embodimentId = entity.id;
        return entity;
    },

    async _removeEmbodiment(grid = this.grid) {
        const entities = grid?.modules?.get('core.entities');
        const owner = grid?.modules?.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        if (!entities?.api || !owner) {
            this.embodimentId = null;
            return;
        }
        for (const entity of entities.api.getAll?.() || []) {
            if (entity.data?.aiDevAgent === true && entity.data?.owner === owner) {
                entities.api.remove(entity.id);
            }
        }
        this.embodimentId = null;
    },

    _setEmbodimentBusy(busy) {
        this.busy = busy === true;
        const entity = this.embodimentId && this.grid.modules.get('core.entities')?.api?.get?.(this.embodimentId);
        if (!entity) {
            if (this.busy) void this._ensureEmbodiment();
            this._renderAll();
            return;
        }
        if (entity.data.rotate !== this.busy) {
            entity.data.rotate = this.busy;
            this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);
        }
        this._renderAll();
    },

    _syncEffortOptions(view) {
        const selected = this.models.find((candidate) => candidate.id === view.model.value);
        const efforts = selected?.supportedReasoningEfforts?.length
            ? selected.supportedReasoningEfforts
            : ALLOWED_EFFORTS;
        const previous = view.effort.value;
        view.effort.replaceChildren();
        for (const effort of efforts) view.effort.append(new Option(effort, effort));
        view.effort.value = efforts.includes(previous)
            ? previous
            : selected?.defaultReasoningEffort || efforts[0] || 'high';
    },

    _renderAll() {
        for (const view of this.views) this._renderView(view);
    },

    _renderView(view) {
        const connected = this.status.connected === true;
        const authenticated = this.status.authenticated === true;
        view.status.textContent = this.status.unavailable
            ? '● unavailable'
            : connected
                ? authenticated ? '● Codex ready' : '● sign-in needed'
                : '○ disconnected';
        view.status.style.color = this.status.unavailable
            ? '#ff8585'
            : connected && authenticated ? '#66e4aa' : '#e9b86b';
        view.status.title = this.status.message || '';
        view.login.hidden = authenticated;
        view.login.style.display = authenticated ? 'none' : '';
        view.pairingInfo.style.display = this.pairingRequired ? 'flex' : 'none';
        const codePairing = this.pairingMode === 'code';
        view.pairingLabel.textContent = codePairing
            ? 'Enter the AI Dev pairing code configured for this Grid server:'
            : 'Allow AI Dev to use this unlocked Grid profile on this Mac?';
        view.pairingInput.style.display = codePairing ? '' : 'none';
        view.pair.textContent = codePairing ? 'Pair profile' : 'Authorize profile';
        if (!this.pairingRequired || !codePairing) view.pairingInput.value = '';
        setButtonEnabled(
            view.pair,
            this.pairingRequired && !!this.bootstrapChallenge &&
                (codePairing || !!this.pairingConfirmationToken) &&
                !this.bootstrapProofPending
        );
        view.mode.options[1].disabled = !this.repoAvailable;
        if (!this.repoAvailable && view.mode.value === 'repo') view.mode.value = 'module';

        const modelValue = view.model.value;
        view.model.replaceChildren(new Option('Default model', ''));
        for (const model of this.models) {
            view.model.append(new Option(
                `${model.displayName || model.id}${model.isDefault ? ' · default' : ''}`,
                model.id
            ));
        }
        if ([...view.model.options].some((option) => option.value === modelValue)) {
            view.model.value = modelValue;
        }
        this._syncEffortOptions(view);

        setButtonEnabled(view.send, connected && authenticated && !this.busy);
        setButtonEnabled(view.stop, connected && this.busy);
        setButtonEnabled(view.newThread, connected && authenticated);
        const selectedThread = view.threadSelect.value || this.currentThreadId || '';
        view.threadSelect.replaceChildren(new Option('No thread', ''));
        let threadNumber = 0;
        for (const [threadId, thread] of this.threads) {
            threadNumber += 1;
            view.threadSelect.append(new Option(
                `Thread ${threadNumber} · ${thread.mode || 'module'}`,
                threadId
            ));
        }
        if ([...view.threadSelect.options].some((option) => option.value === selectedThread)) {
            view.threadSelect.value = selectedThread;
        } else if (this.currentThreadId && this.threads.has(this.currentThreadId)) {
            view.threadSelect.value = this.currentThreadId;
        }
        setButtonEnabled(view.threadSelect, this.threads.size > 0);
        setButtonEnabled(view.closeThread, connected && !!this.currentThreadId && !this.busy);
        view.prompt.disabled = !connected || !authenticated || this.busy;

        const nearBottom = view.transcript.scrollHeight - view.transcript.scrollTop - view.transcript.clientHeight < 70;
        view.transcript.replaceChildren();
        const events = coalesceTranscriptEvents(
            this.events.get(this.currentThreadId) || []
        ).slice(-MAX_RENDERED_EVENTS);
        const resolvedApprovals = new Set(events
            .filter((event) => event.kind === 'approval-resolved' || event.kind === 'approval-expired')
            .map((event) => event.requestId));
        const resolvedQuestions = new Set(events
            .filter((event) => event.kind === 'user-input-resolved' || event.kind === 'user-input-expired')
            .map((event) => event.requestId));
        if (!events.length) {
            const empty = makeElement('div', '', 'padding:20px;color:#7f899f;text-align:center;');
            empty.textContent = authenticated
                ? 'Start a thread and ask Codex to build something in Grid.'
                : 'Connect and sign in to Codex. OAuth stays in the local app-server.';
            view.transcript.append(empty);
        }
        for (const event of events) {
            const card = makeElement(
                'div',
                '',
                `margin:0 0 7px;padding:7px;border-radius:6px;border:1px solid ${event.kind === 'approval-requested' ? '#7b5b25' : '#252a38'};` +
                `background:${event.kind === 'user-message' ? '#17263a' : event.kind === 'approval-requested' ? '#2b2112' : '#141720'};`
            );
            const title = makeElement('strong', '', 'display:block;color:#aab6d0;margin-bottom:3px;');
            title.textContent = eventTitle(event);
            const text = makeElement('pre', '', 'margin:0;white-space:pre-wrap;word-break:break-word;color:#e0e5ee;font:11px/1.4 ui-monospace,monospace;');
            text.textContent = eventText(event);
            card.append(title, text);
            if (event.kind === 'approval-requested' && !resolvedApprovals.has(event.requestId)) {
                const actions = makeElement('div', '', 'display:flex;gap:5px;margin-top:6px;');
                const once = button('Allow once');
                const session = button('Allow for session');
                const deny = button('Decline');
                const cancel = button('Decline & stop');
                once.onclick = () => void this._answerApproval(event.requestId, 'accept');
                session.onclick = () => void this._answerApproval(event.requestId, 'acceptForSession');
                deny.onclick = () => void this._answerApproval(event.requestId, 'decline');
                cancel.onclick = () => void this._answerApproval(event.requestId, 'cancel');
                const available = event.availableDecisions || [
                    'accept', 'acceptForSession', 'decline', 'cancel'
                ];
                if (available.includes('accept')) actions.append(once);
                if (available.includes('acceptForSession')) actions.append(session);
                if (available.includes('decline')) actions.append(deny);
                if (available.includes('cancel')) actions.append(cancel);
                card.append(actions);
            }
            if (event.kind === 'user-input-requested' && !resolvedQuestions.has(event.requestId)) {
                const fields = [];
                const form = makeElement('div', '', 'display:flex;flex-direction:column;gap:6px;margin-top:7px;');
                for (const question of event.questions || []) {
                    const label = makeElement('label', '', 'display:flex;flex-direction:column;gap:3px;color:#cbd5e1;');
                    const caption = makeElement('span');
                    caption.textContent = question.question || question.header || 'Answer';
                    let input;
                    if (question.options?.length && !question.isOther) {
                        input = makeElement('select', '', 'background:#111522;color:#eef;border:1px solid #4a5268;border-radius:5px;padding:5px;');
                        for (const option of question.options) {
                            const choice = new Option(option.label, option.label);
                            choice.title = option.description || '';
                            input.append(choice);
                        }
                    } else {
                        input = makeElement('input', '', 'background:#111522;color:#eef;border:1px solid #4a5268;border-radius:5px;padding:5px;');
                        input.type = question.isSecret ? 'password' : 'text';
                        input.placeholder = question.options?.length
                            ? `Choose or enter: ${question.options.map((option) => option.label).join(', ')}`
                            : 'Type your answer';
                    }
                    label.append(caption, input);
                    form.append(label);
                    fields.push({ id: question.id, input });
                }
                const submit = button('Send answer');
                submit.onclick = () => {
                    const answers = {};
                    for (const field of fields) answers[field.id] = [field.input.value];
                    void this._answerUserInput(event.requestId, answers);
                };
                form.append(submit);
                card.append(form);
            }
            view.transcript.append(card);
        }
        if (nearBottom) view.transcript.scrollTop = view.transcript.scrollHeight;

        const selectedPath = view.fileSelect.value;
        view.fileSelect.replaceChildren();
        const files = this.workspaceFiles?.length
            ? this.workspaceFiles
            : [{ path: 'module.js', size: 0 }];
        for (const file of files) view.fileSelect.append(new Option(file.path, file.path));
        if ([...view.fileSelect.options].some((option) => option.value === selectedPath)) {
            view.fileSelect.value = selectedPath;
        }

        const review = this.review;
        view.source.textContent = review?.source || 'Select Review to inspect module.js. Nothing is evaluated automatically.';
        view.reviewMeta.textContent = review
            ? `${review.moduleId || 'missing exported manifest id'} · ${shortIntegrity(review.integrity)} · ${review.testOk ? 'syntax valid' : review.testOutput || 'not tested'}`
            : 'No reviewed source';
        setButtonEnabled(view.testFile, !!review?.source && connected);
        setButtonEnabled(view.load, !!review?.source && review.testOk && !!review.moduleId);
        setButtonEnabled(view.install, !!review?.source && review.testOk && !!review.moduleId);
        setButtonEnabled(view.share, !!review?.source && review.testOk && !!review.moduleId);

        if (this.loginInfo?.authUrl || this.loginInfo?.verificationUrl) {
            view.loginInfo.style.display = 'block';
            view.loginInfo.replaceChildren();
            const copy = makeElement('span');
            copy.textContent = this.loginInfo.userCode
                ? `Enter code ${this.loginInfo.userCode} at `
                : 'Continue ChatGPT sign-in: ';
            const link = makeElement('a');
            link.href = this.loginInfo.authUrl || this.loginInfo.verificationUrl;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.style.color = '#8ec5ff';
            link.textContent = 'Open secure login';
            view.loginInfo.append(copy, link);
        } else {
            view.loginInfo.style.display = 'none';
        }
    },

    async _answerApproval(requestId, decision) {
        try {
            await this._request('approval/respond', { requestId, decision });
        } catch (error) {
            this._notify(error.message);
        }
    },

    async _answerUserInput(requestId, answers) {
        try {
            await this._request('user-input/respond', { requestId, answers });
        } catch (error) {
            this._notify(error.message);
        }
    },

    _notify(message) {
        this.grid.modules.get('core.ui')?.api?.showNotification?.(String(message), 4200);
    }
};

export default aiDev;
