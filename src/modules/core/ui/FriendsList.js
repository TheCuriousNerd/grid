export class FriendsList {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get users() { return this.grid.modules.get('core.users'); }
    get presence() { return this.grid.modules.get('core.presence'); }
    get network() { return this.grid.modules.get('core.network'); }
    get voice() { return this.grid.modules.get('core.voice'); }
    get spaces() { return this.grid.modules.get('core.spaces'); }
    get chat() { return this.grid.modules.get('core.chat'); }

    constructor(grid) {
        this.grid = grid;
        this.container = null;
        this.listEl = null;

        this._onFriendUpdate = this._onFriendUpdate.bind(this);
        this._onPresenceChange = this._onPresenceChange.bind(this);
    }

    init(uiManager) {
        this.uiManager = uiManager;

        this._createContainer();
        this._injectStyles();
        this.render();

        // Hidden by default; visibility persists across sessions (toggle with F).
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.get?.('friendsListVisible', false)) {
            this.hide();
        }

        const input = this.grid.modules.get('core.input');
        if (input?.api?.bind) {
            input.api.bind('KeyF', 'toggleFriends');
            this._toggleHandler = () => this.toggle();
            input.api.on('toggleFriends', this._toggleHandler);
        }

        // Subscribe to updates
        this.users?.friends?.on?.('friend-status-changed', this._onFriendUpdate);
        this.users?.friends?.on?.('friend-added', this._onFriendUpdate);
        this.users?.friends?.on?.('request-received', this._onFriendUpdate);
        this.presence?.api?.on?.('presence-update', this._onPresenceChange);
        this.presence?.api?.on?.('status-change', this._onPresenceChange);
    }

    destroy() {
        const input = this.grid.modules.get('core.input');
        if (input?.api && this._toggleHandler) {
            input.api.off('toggleFriends', this._toggleHandler);
            this._toggleHandler = null;
        }
        document.getElementById('friends-list-styles')?.remove();
        this.users?.friends?.off?.('friend-status-changed', this._onFriendUpdate);
        this.users?.friends?.off?.('friend-added', this._onFriendUpdate);
        this.users?.friends?.off?.('request-received', this._onFriendUpdate);
        this.presence?.api?.off?.('presence-update', this._onPresenceChange);
        this.presence?.api?.off?.('status-change', this._onPresenceChange);
        if (this.container && this.uiManager) {
            this.uiManager.removeElement(this.container);
        }
    }

    toggle() {
        if (!this.container) return;
        const isVisible = this.container.style.display !== 'none';
        this.container.style.display = isVisible ? 'none' : 'block';
        this.grid.modules.get('core.storage')?.api?.set?.('friendsListVisible', !isVisible);
    }

    show() {
        if (this.container) {
            this.container.style.display = 'block';
        }
    }

    hide() {
        if (this.container) {
            this.container.style.display = 'none';
        }
    }

    _createContainer() {
        this.container = document.createElement('div');
        this.container.className = 'friends-list';

        const header = document.createElement('div');
        header.className = 'friends-header';
        header.innerHTML = `<span>Friends</span>`;

        const requestsBadge = document.createElement('span');
        requestsBadge.className = 'friends-requests';
        this.requestsBadge = requestsBadge;
        header.appendChild(requestsBadge);

        this.listEl = document.createElement('div');
        this.listEl.className = 'friends-items';

        this.container.appendChild(header);
        this.container.appendChild(this.listEl);

        if (this.uiManager) {
            this.uiManager.addElement(this.container);
        }
    }

    _injectStyles() {
        if (document.getElementById('friends-list-styles')) return;
        const style = document.createElement('style');
        style.id = 'friends-list-styles';
        style.textContent = `
            .friends-list {
                position: absolute;
                right: 20px;
                top: 120px;
                width: 320px;
                background: rgba(15, 17, 26, 0.7);
                border: 1px solid rgba(255, 255, 255, 0.08);
                border-radius: 12px;
                padding: 12px;
                color: #fff;
                font-family: 'Inter', sans-serif;
                backdrop-filter: blur(20px);
                pointer-events: auto;
                z-index: 1200;
                box-shadow: 0 12px 30px rgba(0,0,0,0.35);
            }
            .friends-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                font-weight: 600;
                font-size: 14px;
                margin-bottom: 10px;
            }
            .friends-requests {
                background: rgba(255,255,255,0.08);
                padding: 4px 8px;
                border-radius: 10px;
                font-size: 11px;
                color: rgba(255,255,255,0.8);
            }
            .friend-row {
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 10px;
                border-radius: 10px;
                background: rgba(255,255,255,0.02);
                border: 1px solid rgba(255,255,255,0.05);
                margin-bottom: 8px;
            }
            .friend-info {
                display: flex;
                flex-direction: column;
                gap: 3px;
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
            .status-dot {
                width: 8px;
                height: 8px;
                border-radius: 999px;
                display: inline-block;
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
            .friend-empty {
                color: rgba(255,255,255,0.5);
                font-size: 12px;
                text-align: center;
                padding: 10px 0;
            }
        `;
        document.head.appendChild(style);
    }

    render() {
        if (!this.listEl) return;
        const friends = this.users?.api?.getFriends?.() || [];
        const requests = this.users?.api?.getFriendRequests?.() || { incoming: [] };
        const incomingCount = requests.incoming?.length || 0;
        this.requestsBadge.textContent = incomingCount ? `${incomingCount} requests` : 'No requests';

        this.listEl.innerHTML = '';

        if (!friends.length) {
            const empty = document.createElement('div');
            empty.className = 'friend-empty';
            empty.textContent = 'No friends yet';
            this.listEl.appendChild(empty);
            return;
        }

        friends.forEach(friend => {
            const row = document.createElement('div');
            row.className = 'friend-row';

            const info = document.createElement('div');
            info.className = 'friend-info';

            const name = document.createElement('div');
            name.className = 'friend-name';

            const statusDot = document.createElement('span');
            const presence = friend.presence || {};
            const availability = presence.availability || friend.status || 'offline';
            statusDot.className = `status-dot status-${availability}`;

            const label = document.createElement('span');
            label.textContent = friend.alias || presence.name || friend.publicKey?.slice(0, 8) || 'Friend';

            name.appendChild(statusDot);
            name.appendChild(label);

            const status = document.createElement('div');
            status.className = 'friend-status';
            status.textContent = presence.activity?.label || presence.status || friend.status || 'Offline';

            info.appendChild(name);
            info.appendChild(status);

            const actions = document.createElement('div');
            actions.className = 'friend-actions';

            actions.appendChild(this._buildAction('Join', () => this._joinFriend(friend, presence)));
            actions.appendChild(this._buildAction('Invite', () => this._inviteFriend(friend)));
            actions.appendChild(this._buildAction('DM', () => this._dmFriend(friend)));
            actions.appendChild(this._buildAction('Voice', () => this._startVoice(friend)));
            actions.appendChild(this._buildAction('Share', () => this._shareScreen(friend)));
            actions.appendChild(this._buildAction('More', () => this._showContext(friend, presence)));

            row.appendChild(info);
            row.appendChild(actions);
            this.listEl.appendChild(row);
        });
    }

    _buildAction(label, handler) {
        const btn = document.createElement('button');
        btn.className = 'friend-action';
        btn.textContent = label;
        btn.onclick = handler;
        return btn;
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

    _dmFriend(friend) {
        const sendDM = this.chat?.api?.sendDM || this.chat?.api?.sendDirectMessage;
        sendDM?.call(this.chat?.api, friend.publicKey, 'Hey! 👋');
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

    _showContext(friend, presence) {
        const network = this.network;
        const ui = this.ui;
        if (!ui?.api?.showContextMenu) return;
        const { menuItems } = network?.api?.buildPeerContextMenu?.(
            network.api.getPeerByPublicKey(friend.publicKey) || { name: friend.alias, publicKey: friend.publicKey },
            { onAction: () => {} }
        ) || { menuItems: [] };
        ui.api.showContextMenu(window.innerWidth - 180, 150, menuItems, { friend, presence });
    }

    _onFriendUpdate() {
        this.render();
    }

    _onPresenceChange() {
        this.render();
    }
}
