export class NetworkManager {
    constructor(grid) {
        this.grid = grid;
        this.ui = null;
        this.users = null;
        this.panel = null;
        this.listContainer = null;
        this.visible = false;

        this.ws = null;
        this.clientId = null;
        this.peers = []; // Array of { id, name, status, etc }

        this.onKeyDown = this.onKeyDown.bind(this);
    }

    async init() {
        this.ui = this.grid.modules.get('core.ui');
        this.users = this.grid.modules.get('core.users');

        this._connect();
        this._createPanel();

        window.addEventListener('keydown', this.onKeyDown);
    }

    _connect() {
        // TODO: Make host configurable
        this.ws = new WebSocket('ws://localhost:312');

        this.ws.onopen = () => {
            console.log('Connected to Grid Network');
            this._identify();
        };

        this.ws.onmessage = (event) => {
            try {
                const msg = JSON.parse(event.data);
                this._handleMessage(msg);
            } catch (err) {
                console.error('Network error:', err);
            }
        };

        this.ws.onclose = () => {
            console.log('Disconnected from Grid Network');
            this.peers = [];
            this._renderPeerList();
            // Simple reconnect logic could go here
            setTimeout(() => this._connect(), 5000);
        };
    }

    _identify() {
        const currentUser = this.users?.api?.getCurrentUser?.() || { name: 'Unknown', status: 'Online' };
        this.send({
            type: 'identify',
            payload: currentUser
        });
    }

    send(msg) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(msg));
        }
    }

    _handleMessage(msg) {
        console.log('Network Message Received:', msg);
        const ui = this.ui?.api;

        switch (msg.type) {
            case 'welcome':
                this.clientId = msg.payload.id;
                this.peers = msg.payload.peers;
                this._renderPeerList();
                if (ui?.showNotification) ui.showNotification('Joined Network');
                break;

            case 'peer-joined':
                // Check if already exists to avoid dupes (though server shouldn't send dupes)
                if (!this.peers.find(p => p.id === msg.payload.id)) {
                    this.peers.push(msg.payload);
                    this._renderPeerList();
                    if (ui?.showNotification) ui.showNotification(`${msg.payload.name} joined`);
                }
                break;

            case 'peer-left':
                const peer = this.peers.find(p => p.id === msg.payload.id);
                this.peers = this.peers.filter(p => p.id !== msg.payload.id);
                this._renderPeerList();
                if (peer && ui?.showNotification) ui.showNotification(`${peer.name} left`);
                break;

            case 'ping':
                if (ui?.showNotification) {
                    // Try to find name, otherwise use ID
                    const sender = this.peers.find(p => p.id === msg.from);
                    const name = sender ? sender.name : 'Unknown';
                    ui.showNotification(`Ping from ${name}!`);
                    console.log('Showing notification for ping');
                }
                break;
        }
    }

    _createPanel() {
        if (!this.ui?.api) return;

        this.panel = document.createElement('div');
        this.panel.id = 'network-panel';
        this.panel.style.position = 'absolute';
        this.panel.style.top = '20px';
        this.panel.style.left = '20px';
        this.panel.style.width = '340px';
        this.panel.style.background = 'rgba(0, 0, 0, 0.8)';
        this.panel.style.border = '1px solid #444';
        this.panel.style.borderRadius = '8px';
        this.panel.style.padding = '12px';
        this.panel.style.display = 'none';
        this.panel.style.flexDirection = 'column';
        this.panel.style.gap = '10px';
        this.panel.style.color = '#e0e0e0';
        this.panel.style.fontFamily = 'monospace';
        this.panel.style.pointerEvents = 'auto';
        this.panel.style.zIndex = '1200';

        const header = document.createElement('div');
        header.style.display = 'flex';
        header.style.justifyContent = 'space-between';
        header.style.alignItems = 'center';

        const title = document.createElement('div');
        title.textContent = 'Networking';
        title.style.fontWeight = 'bold';
        title.style.fontSize = '16px';

        const hint = document.createElement('div');
        hint.textContent = 'Press N to close';
        hint.style.fontSize = '12px';
        hint.style.color = '#aaa';

        header.appendChild(title);
        header.appendChild(hint);

        const description = document.createElement('div');
        description.textContent = 'Discover nearby Grid users. Connect or send quick pings.';
        description.style.fontSize = '12px';
        description.style.color = '#ccc';

        this.listContainer = document.createElement('div');
        this.listContainer.style.display = 'flex';
        this.listContainer.style.flexDirection = 'column';
        this.listContainer.style.gap = '8px';

        this.panel.appendChild(header);
        this.panel.appendChild(description);
        this.panel.appendChild(this.listContainer);

        this.ui.api.addElement(this.panel);
        this._renderPeerList();
    }

    _renderPeerList() {
        if (!this.listContainer) return;

        this.listContainer.innerHTML = '';

        if (!this.peers.length) {
            const empty = document.createElement('div');
            empty.textContent = 'No other users detected on the network.';
            empty.style.color = '#aaa';
            empty.style.fontSize = '12px';
            this.listContainer.appendChild(empty);
            return;
        }

        for (const peer of this.peers) {
            const row = document.createElement('div');
            row.style.display = 'flex';
            row.style.alignItems = 'center';
            row.style.justifyContent = 'space-between';
            row.style.padding = '8px';
            row.style.background = 'rgba(255, 255, 255, 0.04)';
            row.style.border = '1px solid #333';
            row.style.borderRadius = '6px';

            const info = document.createElement('div');
            info.style.display = 'flex';
            info.style.flexDirection = 'column';
            info.style.gap = '2px';

            const name = document.createElement('div');
            name.textContent = peer.name || 'Unknown';
            name.style.fontWeight = 'bold';
            name.style.color = '#fff';

            const meta = document.createElement('div');
            meta.textContent = peer.status || 'Online';
            meta.style.fontSize = '12px';
            meta.style.color = '#9ad';

            info.appendChild(name);
            info.appendChild(meta);

            const actions = document.createElement('div');
            actions.style.display = 'flex';
            actions.style.gap = '6px';

            const pingBtn = document.createElement('button');
            pingBtn.textContent = 'Ping';
            pingBtn.style.padding = '6px 10px';
            pingBtn.style.background = '#26a69a';
            pingBtn.style.border = '1px solid #00695c';
            pingBtn.style.color = '#fff';
            pingBtn.style.borderRadius = '4px';
            pingBtn.style.cursor = 'pointer';
            pingBtn.onclick = () => this._pingPeer(peer);

            actions.appendChild(pingBtn);

            row.appendChild(info);
            row.appendChild(actions);

            this.listContainer.appendChild(row);
        }
    }

    _pingPeer(peer) {
        this.send({
            type: 'ping',
            targetId: peer.id
        });

        const ui = this.ui?.api;
        if (ui?.showNotification) {
            ui.showNotification(`Ping sent to ${peer.name}`);
        }
    }

    onKeyDown(event) {
        if (event.code === 'KeyN' && !event.repeat) {
            event.preventDefault();
            this.toggle();
        }
    }

    toggle() {
        if (!this.panel) return;

        this.visible = !this.visible;
        this.panel.style.display = this.visible ? 'flex' : 'none';

        if (this.visible) {
            this._renderPeerList();
        }
    }
}
