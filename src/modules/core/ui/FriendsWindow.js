const FRIENDS_WINDOW_KIND = 'friends';
const ROSTER_EVENTS = [
    'friend-status-changed', 'friend-added', 'friend-removed',
    'request-received', 'request-sent', 'request-rejected',
    'request-cancelled', 'user-blocked', 'user-unblocked'
];
// Roster events arrive in bursts (presence updates fire whenever anyone moves).
// One frame's worth of coalescing turns a burst into a single rebuild.
const RENDER_COALESCE_MS = 16;
const TABS = [
    ['friends', 'Friends'],
    ['requests', 'Requests'],
    ['blocked', 'Blocked']
];

/**
 * FriendsWindow - the social roster as a first-class window.
 *
 * Three tabs: the friends list with its per-friend actions, incoming and
 * outgoing requests, and the block list. Adding a friend works two ways,
 * because both are real: pick someone already discovered on the LAN, or paste
 * a public key for someone who is not currently visible.
 *
 * Every open copy of this window (including copies placed into 3D space) is
 * re-rendered from the same live state, so each keeps its own tab selection on
 * its own root rather than in one shared field. The selection is mirrored into
 * the window's params, which is what reconstruction reads when a placed copy is
 * restored.
 */
export class FriendsWindow {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get users() { return this.grid.modules.get('core.users'); }
    get presence() { return this.grid.modules.get('core.presence'); }
    get network() { return this.grid.modules.get('core.network'); }
    get voice() { return this.grid.modules.get('core.voice'); }
    get spaces() { return this.grid.modules.get('core.spaces'); }
    get chat() { return this.grid.modules.get('core.chat'); }
    get ui() { return this.grid.modules.get('core.ui'); }

    constructor(grid) {
        this.grid = grid;
        this.windowManager = null;
        // Root element -> the params object WindowManager holds for its window,
        // so a re-render triggered from outside can still record tab changes.
        this._rootParams = new WeakMap();
        this._renderQueued = false;
        this._renderTimer = null;

        this._onRosterChanged = this._onRosterChanged.bind(this);
    }

    init(windowManager) {
        this.windowManager = windowManager;
        this._injectStyles();

        this.windowManager?.registerKind?.(
            FRIENDS_WINDOW_KIND,
            (params) => this._buildOptions(params)
        );

        const input = this.grid.modules.get('core.input');
        if (input?.api?.bind) {
            input.api.bind('KeyF', 'toggleFriends');
            this._toggleHandler = () => this.toggle();
            input.api.on('toggleFriends', this._toggleHandler);
        }

        // core.ui loads before core.network and core.presence, so binding only
        // here would silently subscribe to nothing on a cold boot and an open
        // window would never notice a peer joining or leaving. Bind now for the
        // hot-reload case, and again as each source arrives; every emitter here
        // keys listeners by reference, so re-binding the same handler is a
        // no-op.
        this._bindSources();
        this._onModuleLoaded = ({ id }) => {
            if (id === 'core.network' || id === 'core.presence' || id === 'core.users') {
                this._bindSources();
            }
        };
        this.grid.modules.on?.('module:loaded', this._onModuleLoaded);
    }

    _bindSources() {
        for (const event of ROSTER_EVENTS) {
            this.users?.friends?.on?.(event, this._onRosterChanged);
        }
        this.presence?.api?.on?.('presence-update', this._onRosterChanged);
        this.presence?.api?.on?.('status-change', this._onRosterChanged);
        this.network?.api?.on?.('peer-joined', this._onRosterChanged);
        this.network?.api?.on?.('peer-left', this._onRosterChanged);
    }

    destroy() {
        this._cancelQueuedRender();
        const input = this.grid.modules.get('core.input');
        if (input?.api && this._toggleHandler) {
            input.api.off('toggleFriends', this._toggleHandler);
            this._toggleHandler = null;
        }
        if (this._onModuleLoaded) {
            this.grid.modules.off?.('module:loaded', this._onModuleLoaded);
            this._onModuleLoaded = null;
        }
        for (const event of ROSTER_EVENTS) {
            this.users?.friends?.off?.(event, this._onRosterChanged);
        }
        this.presence?.api?.off?.('presence-update', this._onRosterChanged);
        this.presence?.api?.off?.('status-change', this._onRosterChanged);
        this.network?.api?.off?.('peer-joined', this._onRosterChanged);
        this.network?.api?.off?.('peer-left', this._onRosterChanged);
        document.getElementById('friends-window-styles')?.remove();
        for (const win of [...(this.windowManager?.windows || [])]) {
            if (win.kind === FRIENDS_WINDOW_KIND) win.close();
        }
        this.windowManager?.unregisterKind?.(FRIENDS_WINDOW_KIND);
        this.windowManager = null;
    }

    // F toggles the desktop copy only; copies placed into 3D space stay put.
    toggle(tab = null) {
        if (!this.windowManager) return;

        const desktopWin = [...this.windowManager.windows].find(
            (w) => w.kind === FRIENDS_WINDOW_KIND && !w.entityId
        );
        if (desktopWin) {
            if (desktopWin.minimized || tab) {
                desktopWin.activate();
                if (tab) desktopWin.setTab?.(tab);
            } else {
                desktopWin.close();
            }
            return;
        }

        const params = tab ? { tab } : {};
        this.windowManager.create({
            ...this._buildOptions(params),
            x: 80,
            y: 80,
            kind: FRIENDS_WINDOW_KIND
        });
    }

    show(tab = null) {
        const desktopWin = [...(this.windowManager?.windows || [])].find(
            (w) => w.kind === FRIENDS_WINDOW_KIND && !w.entityId
        );
        if (!desktopWin) return this.toggle(tab);
        desktopWin.activate();
        if (tab) desktopWin.setTab?.(tab);
    }

    hide() {
        for (const win of [...(this.windowManager?.windows || [])]) {
            if (win.kind === FRIENDS_WINDOW_KIND && !win.entityId) win.close();
        }
    }

    // --- Window kind ---

    // `params` is the same object WindowManager keeps on the window and
    // serializes when it is placed into 3D space or restored, so the selected
    // tab is written back into it — otherwise reconstruction would rebuild the
    // window on whatever tab it was first opened with.
    _buildOptions(params = {}) {
        const root = document.createElement('div');
        root.className = 'friends-root';
        root.dataset.tab = TABS.some(([id]) => id === params?.tab) ? params.tab : 'friends';
        params.tab = root.dataset.tab;
        this._rootParams.set(root, params);
        this._render(root, params);

        return {
            title: 'Friends',
            content: root,
            width: 360,
            height: 460,
            minWidth: 280,
            params,
            refresh: () => this._render(root, params),
            setTab: (name) => {
                if (!TABS.some(([id]) => id === name)) return;
                root.dataset.tab = name;
                params.tab = name;
                this._render(root, params);
            }
        };
    }

    // Presence updates arrive whenever anyone moves, so roster events come in
    // bursts. Rendering each one rebuilds the whole tree — visibly flickering,
    // resetting scroll, and interrupting whatever is being typed. Coalesce a
    // burst into one render on the next frame instead.
    _onRosterChanged() {
        if (this._renderQueued) return;
        this._renderQueued = true;
        // A timer, not requestAnimationFrame: rAF is paused entirely while the
        // window is hidden, which leaves this coalescer armed and swallowing
        // every later event. A timer still fires (throttled) when hidden, so
        // the roster always converges, and it is the same path under test.
        this._renderTimer = setTimeout(() => {
            this._renderQueued = false;
            this._renderTimer = null;
            // Teardown can land between scheduling and running.
            if (this.windowManager) this._renderAll();
        }, RENDER_COALESCE_MS);
    }

    // Drop a render that has been scheduled but not run.
    _cancelQueuedRender() {
        if (this._renderTimer !== null) clearTimeout(this._renderTimer);
        this._renderTimer = null;
        this._renderQueued = false;
    }

    _renderAll() {
        for (const root of document.querySelectorAll('.friends-root')) {
            this._render(root, this._paramsFor(root));
        }
    }

    _paramsFor(root) {
        return this._rootParams.get(root) || null;
    }

    // --- Rendering ---

    // Called on a root that is not in the document yet (the builder renders
    // before the window is assembled), so no connectedness check here.
    _render(root, params = null) {
        if (!root) return;
        const tab = root.dataset.tab || 'friends';
        const requests = this.users?.api?.getFriendRequests?.() || { incoming: [], outgoing: [] };
        const blocked = this.users?.api?.getBlockedUsers?.() || [];

        // A rebuild throws away live UI state. A peer moving must not wipe a
        // half-typed public key, drop focus mid-keystroke, or jump the list
        // back to the top, so carry those across.
        const previousInput = root.querySelector?.('.friends-key-input') || null;
        const carried = previousInput
            ? {
                value: previousInput.value,
                focused: root.ownerDocument?.activeElement === previousInput,
                selectionStart: previousInput.selectionStart,
                selectionEnd: previousInput.selectionEnd
            }
            : null;
        const previousScroll = root.querySelector?.('.friends-body')?.scrollTop || 0;

        root.innerHTML = '';

        const strip = document.createElement('div');
        strip.className = 'friends-tabs';
        for (const [id, label] of TABS) {
            const count = id === 'requests' ? (requests.incoming?.length || 0)
                : id === 'blocked' ? blocked.length
                    : 0;
            const btn = document.createElement('button');
            btn.className = `friends-tab${id === tab ? ' active' : ''}`;
            btn.textContent = count ? `${label} ${count}` : label;
            btn.onclick = () => {
                root.dataset.tab = id;
                if (params) params.tab = id;
                this._render(root, params);
            };
            strip.appendChild(btn);
        }
        root.appendChild(strip);

        const body = document.createElement('div');
        body.className = 'friends-body';
        root.appendChild(body);

        if (tab === 'friends') this._renderFriendsTab(body, root);
        else if (tab === 'requests') this._renderRequestsTab(body, requests);
        else this._renderBlockedTab(body, blocked);

        if (previousScroll) body.scrollTop = previousScroll;

        const input = root.querySelector?.('.friends-key-input');
        if (input && carried) {
            input.value = carried.value;
            if (carried.focused) {
                input.focus?.();
                input.setSelectionRange?.(carried.selectionStart, carried.selectionEnd);
            }
        }
    }

    // A friend's stored record is only {publicKey, status, added}; the durable
    // known-peer directory is what still has a name once they disconnect.
    _displayName(publicKey, fallbacks = {}) {
        const known = this.users?.api?.getKnownPeer?.(publicKey);
        return fallbacks.alias || fallbacks.presenceName || fallbacks.name
            || known?.name || publicKey?.slice(0, 8) || 'Unknown';
    }

    _renderFriendsTab(body, root) {
        body.appendChild(this._buildAddSection(root));

        const friends = this.users?.api?.getFriends?.() || [];
        const label = document.createElement('div');
        label.className = 'friends-section-label';
        label.textContent = friends.length ? `Friends · ${friends.length}` : 'Friends';
        body.appendChild(label);

        if (!friends.length) {
            body.appendChild(this._buildEmpty('No friends yet — add someone above.'));
            return;
        }

        for (const friend of friends) {
            const presence = friend.presence || {};
            const availability = presence.availability || friend.status || 'offline';
            const name = this._displayName(friend.publicKey, {
                alias: friend.alias,
                presenceName: presence.name,
                name: friend.name
            });

            const row = document.createElement('div');
            row.className = 'friend-row';

            const info = document.createElement('div');
            info.className = 'friend-info';

            const nameEl = document.createElement('div');
            nameEl.className = 'friend-name';
            const dot = document.createElement('span');
            dot.className = `status-dot status-${availability}`;
            const nameText = document.createElement('span');
            nameText.textContent = name;
            nameEl.appendChild(dot);
            nameEl.appendChild(nameText);

            const status = document.createElement('div');
            status.className = 'friend-status';
            status.textContent = presence.activity?.label || presence.status
                || friend.status || 'Offline';

            info.appendChild(nameEl);
            info.appendChild(status);

            const actions = document.createElement('div');
            actions.className = 'friend-actions';
            actions.appendChild(this._buildAction('Join', () => this._joinFriend(friend, presence)));
            actions.appendChild(this._buildAction('Invite', () => this._inviteFriend(friend)));
            actions.appendChild(this._buildAction('DM', () => this._dmFriend(friend, name)));
            actions.appendChild(this._buildAction('Voice', () => this._startVoice(friend)));
            actions.appendChild(this._buildAction('Share', () => this._shareScreen(friend)));
            actions.appendChild(this._buildAction('More', () => this._showContext(friend, presence, name)));
            actions.appendChild(this._buildAction('Remove', () => this._removeFriend(friend, name), 'danger'));

            row.appendChild(info);
            row.appendChild(actions);
            body.appendChild(row);
        }
    }

    // Two ways in, because both happen: someone already discovered on the LAN,
    // or a key pasted for somebody who is not currently visible.
    _buildAddSection(root) {
        const section = document.createElement('div');
        section.className = 'friends-add';

        const label = document.createElement('div');
        label.className = 'friends-section-label';
        label.textContent = 'Add a friend';
        section.appendChild(label);

        const composeRow = document.createElement('div');
        composeRow.className = 'friends-compose';
        const input = document.createElement('input');
        input.className = 'friends-key-input';
        input.type = 'text';
        input.placeholder = 'Paste a public key';
        input.spellcheck = false;
        const send = document.createElement('button');
        send.className = 'friend-action';
        send.textContent = 'Send Request';
        const submit = () => {
            const key = input.value.trim();
            if (!key) return;
            input.value = '';
            this._sendRequest(key);
        };
        send.onclick = submit;
        input.onkeydown = (event) => {
            if (event.key === 'Enter') submit();
            event.stopPropagation();
        };
        composeRow.appendChild(input);
        composeRow.appendChild(send);
        section.appendChild(composeRow);

        const candidates = this._addablePeers();
        if (candidates.length) {
            const nearbyLabel = document.createElement('div');
            nearbyLabel.className = 'friends-section-label';
            nearbyLabel.textContent = 'Nearby';
            section.appendChild(nearbyLabel);

            for (const peer of candidates) {
                const name = this._displayName(peer.publicKey, { name: peer.name });
                const row = document.createElement('div');
                row.className = 'friend-row friends-nearby-row';

                const info = document.createElement('div');
                info.className = 'friend-info';
                const nameEl = document.createElement('div');
                nameEl.className = 'friend-name';
                nameEl.textContent = name;
                const key = document.createElement('div');
                key.className = 'friend-status friend-key';
                key.textContent = peer.publicKey.slice(0, 16) + '…';
                info.appendChild(nameEl);
                info.appendChild(key);

                const actions = document.createElement('div');
                actions.className = 'friends-nearby-actions';
                actions.appendChild(this._buildAction('Add', () => this._sendRequest(peer.publicKey, name)));
                actions.appendChild(this._buildAction('Block', () => this._blockUser(peer.publicKey, name), 'danger'));

                row.appendChild(info);
                row.appendChild(actions);
                section.appendChild(row);
            }
        }

        return section;
    }

    // Peers on the network who are not already a friend, already asked, or
    // blocked — and never yourself.
    _addablePeers() {
        const peers = this.network?.api?.getPeers?.() || [];
        const requests = this.users?.api?.getFriendRequests?.() || { incoming: [], outgoing: [] };
        const pending = new Set([
            ...(requests.incoming || []).map((r) => r.publicKey),
            ...(requests.outgoing || []).map((r) => r.publicKey)
        ]);
        const blocked = new Set(this.users?.api?.getBlockedUsers?.() || []);
        const self = this.users?.api?.getPublicKey?.();

        const seen = new Set();
        return peers.filter((peer) => {
            const key = peer?.publicKey;
            if (!key || key === self || seen.has(key)) return false;
            if (this.users?.api?.isFriend?.(key)) return false;
            if (pending.has(key) || blocked.has(key)) return false;
            seen.add(key);
            return true;
        });
    }

    _renderRequestsTab(body, requests) {
        const incoming = requests.incoming || [];
        const outgoing = requests.outgoing || [];

        const incomingLabel = document.createElement('div');
        incomingLabel.className = 'friends-section-label';
        incomingLabel.textContent = 'Incoming';
        body.appendChild(incomingLabel);

        if (!incoming.length) {
            body.appendChild(this._buildEmpty('No incoming requests'));
        } else {
            for (const request of incoming) {
                const name = this._displayName(request.publicKey);
                const row = document.createElement('div');
                row.className = 'friend-row';

                const info = document.createElement('div');
                info.className = 'friend-info';
                const nameEl = document.createElement('div');
                nameEl.className = 'friend-name';
                nameEl.textContent = name;
                const message = document.createElement('div');
                message.className = 'friend-status';
                message.textContent = request.message || 'Wants to be friends';
                info.appendChild(nameEl);
                info.appendChild(message);

                const actions = document.createElement('div');
                actions.className = 'friends-nearby-actions';
                actions.appendChild(this._buildAction('Accept', async () => {
                    await this.users?.api?.acceptFriendRequest?.(request.publicKey);
                    this._renderAll();
                }));
                actions.appendChild(this._buildAction('Reject', () => {
                    this.users?.api?.rejectFriendRequest?.(request.publicKey);
                    this._renderAll();
                }));
                actions.appendChild(this._buildAction('Block',
                    () => this._blockUser(request.publicKey, name), 'danger'));

                row.appendChild(info);
                row.appendChild(actions);
                body.appendChild(row);
            }
        }

        const outgoingLabel = document.createElement('div');
        outgoingLabel.className = 'friends-section-label';
        outgoingLabel.textContent = 'Sent';
        body.appendChild(outgoingLabel);

        if (!outgoing.length) {
            body.appendChild(this._buildEmpty('No sent requests'));
            return;
        }
        for (const request of outgoing) {
            const row = document.createElement('div');
            row.className = 'friend-row';
            const info = document.createElement('div');
            info.className = 'friend-info';
            const nameEl = document.createElement('div');
            nameEl.className = 'friend-name';
            nameEl.textContent = this._displayName(request.publicKey);
            const status = document.createElement('div');
            status.className = 'friend-status';
            // Distinguish "they have it, no answer yet" from "not delivered".
            status.textContent = request.undelivered
                ? 'Waiting for them to come online'
                : 'Pending';
            info.appendChild(nameEl);
            info.appendChild(status);

            const actions = document.createElement('div');
            actions.className = 'friends-nearby-actions';
            actions.appendChild(this._buildAction('Cancel', () => {
                this.users?.api?.cancelFriendRequest?.(request.publicKey);
                this._renderAll();
            }));

            row.appendChild(info);
            row.appendChild(actions);
            body.appendChild(row);
        }
    }

    _renderBlockedTab(body, blocked) {
        const label = document.createElement('div');
        label.className = 'friends-section-label';
        label.textContent = blocked.length ? `Blocked · ${blocked.length}` : 'Blocked';
        body.appendChild(label);

        if (!blocked.length) {
            body.appendChild(this._buildEmpty('Nobody is blocked'));
            return;
        }

        for (const publicKey of blocked) {
            const name = this._displayName(publicKey);
            const row = document.createElement('div');
            row.className = 'friend-row';

            const info = document.createElement('div');
            info.className = 'friend-info';
            const nameEl = document.createElement('div');
            nameEl.className = 'friend-name';
            nameEl.textContent = name;
            const key = document.createElement('div');
            key.className = 'friend-status friend-key';
            // The whole key, because unblocking the wrong person is worse than
            // a wrapped line — a short prefix is not enough to tell two apart.
            key.textContent = publicKey;
            info.appendChild(nameEl);
            info.appendChild(key);

            const actions = document.createElement('div');
            actions.className = 'friends-nearby-actions';
            actions.appendChild(this._buildAction('Unblock', () => {
                this.users?.api?.unblockUser?.(publicKey);
                this.ui?.api?.showNotification?.(`Unblocked ${name}`, 2000);
                this._renderAll();
            }));

            row.appendChild(info);
            row.appendChild(actions);
            body.appendChild(row);
        }
    }

    _buildEmpty(text) {
        const empty = document.createElement('div');
        empty.className = 'friend-empty';
        empty.textContent = text;
        return empty;
    }

    _buildAction(label, handler, variant = '') {
        const btn = document.createElement('button');
        btn.className = `friend-action${variant ? ` friend-action-${variant}` : ''}`;
        btn.textContent = label;
        btn.onclick = handler;
        return btn;
    }

    // --- Actions ---

    async _sendRequest(publicKey, name = null) {
        const key = publicKey?.trim?.() || publicKey;
        if (!key) return;
        const label = name || this._displayName(key);

        if (key === this.users?.api?.getPublicKey?.()) {
            this.ui?.api?.showNotification?.('That is your own key', 2500);
            return;
        }
        if (this.users?.api?.isFriend?.(key)) {
            this.ui?.api?.showNotification?.(`${label} is already a friend`, 2500);
            return;
        }
        if ((this.users?.api?.getBlockedUsers?.() || []).includes(key)) {
            this.ui?.api?.showNotification?.(`${label} is blocked — unblock them first`, 3000);
            return;
        }

        const result = await this.users?.api?.sendFriendRequest?.(key);
        if (result === 'sent') {
            this.ui?.api?.showNotification?.(`Friend request sent to ${label}`, 2500);
        } else if (result === 'queued') {
            // A pasted key is usually somebody who is not on the network right
            // now. Say so, rather than reporting a send that did not happen.
            this.ui?.api?.showNotification?.(
                `${label} is not online — the request will be sent when they are`, 3500
            );
        }
        this._renderAll();
    }

    async _removeFriend(friend, name) {
        if (!this._confirm(`Remove ${name} from your friends?`)) return;
        await this.users?.api?.removeFriend?.(friend.publicKey);
        this._renderAll();
    }

    _blockUser(publicKey, name) {
        if (!this._confirm(
            `Block ${name}? They are removed from your friends and cannot reach you.`
        )) return;
        this.users?.api?.blockUser?.(publicKey);
        this._renderAll();
    }

    // Removing and blocking cannot be undone from the other side's view, so
    // they ask first — same mechanism object deletion uses. Where there is no
    // dialog at all (headless), the action proceeds rather than silently
    // doing nothing.
    _confirm(message) {
        if (typeof globalThis.confirm !== 'function') return true;
        return globalThis.confirm(message) === true;
    }

    _joinFriend(friend, presence) {
        if (!presence?.publicKey && !friend.publicKey) {
            this.ui?.api?.showNotification?.('No session to join', 2500);
            return;
        }
        const targetKey = presence?.publicKey || friend.publicKey;
        const layerId = presence?.activity?.layerId || 0;
        this.spaces?.api?.enterUserLayer?.(targetKey, layerId);
        this.ui?.api?.showNotification?.('Attempting to join friend session', 2500);
    }

    _inviteFriend(friend) {
        const peer = this.network?.api?.getPeerByPublicKey?.(friend.publicKey);
        if (!peer?.id) {
            this.ui?.api?.showNotification?.('Friend not online', 2500);
            return;
        }
        const context = this.spaces?.api?.getContext?.() || {};
        this.network.api.sendFriendEvent(peer.id, {
            event: 'status',
            from: this.users?.api?.getPublicKey?.(),
            presence: {
                activity: this.presence?.api?.getLocalPresence?.()?.activity,
                availability: this.presence?.api?.getLocalPresence?.()?.availability,
                context
            }
        });
        this.ui?.api?.showNotification?.('Invite sent', 2000);
    }

    _dmFriend(friend, name) {
        if (!friend?.publicKey) return;
        const opened = this.ui?.api?.openChat?.({
            type: 'dm',
            publicKey: friend.publicKey,
            title: name
        });
        if (!opened) {
            this.ui?.api?.showNotification?.('Chat is not available yet', 2000);
        }
    }

    _startVoice(friend) {
        const peer = this.network?.api?.getPeerByPublicKey?.(friend.publicKey);
        if (!peer?.id) {
            this.ui?.api?.showNotification?.('Friend not connected to voice', 2500);
            return;
        }
        this.voice?.api?.startCall?.(peer.id);
        this.ui?.api?.showNotification?.('Starting voice call', 2000);
    }

    _shareScreen(friend) {
        const peer = this.network?.api?.getPeerByPublicKey?.(friend.publicKey);
        if (!peer?.id) {
            this.ui?.api?.showNotification?.('Friend not online for share', 2500);
            return;
        }
        const sendDM = this.chat?.api?.sendDM || this.chat?.api?.sendDirectMessage;
        sendDM?.call(this.chat?.api, peer.id, '[Screen Share] Request to start screen sharing');
        this.ui?.api?.showNotification?.('Screen share request sent', 2500);
    }

    _showContext(friend, presence, name) {
        const network = this.network;
        const ui = this.ui;
        if (!ui?.api?.showContextMenu) return;
        const { menuItems } = network?.api?.buildPeerContextMenu?.(
            network.api.getPeerByPublicKey(friend.publicKey)
                || { name, publicKey: friend.publicKey },
            { onAction: () => this._renderAll() }
        ) || { menuItems: [] };
        menuItems.push(
            { separator: true },
            {
                label: 'Remove Friend',
                icon: '➖',
                action: () => this._removeFriend(friend, name)
            }
        );
        ui.api.showContextMenu(window.innerWidth - 180, 150, menuItems, { friend, presence });
    }

    _injectStyles() {
        if (document.getElementById('friends-window-styles')) return;
        const style = document.createElement('style');
        style.id = 'friends-window-styles';
        style.textContent = `
            .friends-root {
                display: flex;
                flex-direction: column;
                height: 100%;
                min-height: 0;
            }
            .friends-tabs {
                display: flex;
                gap: 4px;
                padding-bottom: 8px;
                border-bottom: 1px solid rgba(255,255,255,0.08);
                flex: 0 0 auto;
            }
            .friends-tab {
                flex: 1;
                background: rgba(255,255,255,0.04);
                border: 1px solid rgba(255,255,255,0.08);
                border-radius: 8px;
                color: rgba(255,255,255,0.7);
                font-size: 12px;
                padding: 6px 4px;
                cursor: pointer;
            }
            .friends-tab.active {
                background: rgba(99,102,241,0.25);
                border-color: rgba(99,102,241,0.45);
                color: #fff;
            }
            .friends-body {
                flex: 1 1 auto;
                min-height: 0;
                overflow-y: auto;
                padding-top: 8px;
            }
            .friends-section-label {
                font-size: 11px;
                text-transform: uppercase;
                letter-spacing: 0.04em;
                color: rgba(255,255,255,0.45);
                margin: 10px 0 6px;
            }
            .friends-compose {
                display: flex;
                gap: 6px;
            }
            .friends-key-input {
                flex: 1 1 auto;
                min-width: 0;
                background: rgba(255,255,255,0.05);
                border: 1px solid rgba(255,255,255,0.12);
                border-radius: 8px;
                color: #fff;
                font-size: 12px;
                padding: 6px 8px;
            }
            .friends-key-input:focus {
                outline: none;
                border-color: rgba(99,102,241,0.6);
            }
            .friend-row {
                padding: 10px;
                border-radius: 10px;
                background: rgba(255,255,255,0.02);
                border: 1px solid rgba(255,255,255,0.05);
                margin-bottom: 8px;
            }
            .friends-nearby-row {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
            }
            .friend-info {
                display: flex;
                flex-direction: column;
                gap: 3px;
                min-width: 0;
            }
            .friend-name {
                font-weight: 600;
                font-size: 13px;
                display: flex;
                align-items: center;
                gap: 6px;
            }
            .friend-status {
                font-size: 11px;
                color: rgba(255,255,255,0.65);
            }
            .friend-key {
                font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
                font-size: 10px;
                color: rgba(255,255,255,0.4);
                word-break: break-all;
            }
            .status-dot {
                width: 8px;
                height: 8px;
                border-radius: 999px;
                display: inline-block;
                flex: 0 0 auto;
            }
            .status-online { background: #22c55e; box-shadow: 0 0 6px rgba(34,197,94,0.6);}
            .status-away { background: #f59e0b; box-shadow: 0 0 6px rgba(245,158,11,0.6);}
            .status-dnd { background: #ef4444; box-shadow: 0 0 6px rgba(239,68,68,0.6);}
            .status-offline { background: #6b7280; }
            .friend-actions {
                display: grid;
                grid-template-columns: repeat(3, minmax(0, 1fr));
                gap: 6px;
                margin-top: 8px;
            }
            .friends-nearby-actions {
                display: flex;
                gap: 6px;
                flex: 0 0 auto;
            }
            .friend-action {
                background: rgba(255,255,255,0.06);
                border: 1px solid rgba(255,255,255,0.1);
                border-radius: 8px;
                color: #fff;
                font-size: 11px;
                padding: 6px;
                cursor: pointer;
                transition: background 0.2s, transform 0.1s;
            }
            .friend-action:hover {
                background: rgba(99,102,241,0.25);
                border-color: rgba(99,102,241,0.4);
            }
            .friend-action:active {
                transform: translateY(1px);
            }
            .friend-action-danger:hover {
                background: rgba(239,68,68,0.25);
                border-color: rgba(239,68,68,0.45);
            }
            .friend-empty {
                color: rgba(255,255,255,0.5);
                font-size: 12px;
                text-align: center;
                padding: 10px 0;
            }
        `;
        document.head.appendChild(style);
    }
}
