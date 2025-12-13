export class NetworkManager {
    constructor(grid) {
        this.grid = grid;
        this.ui = null;
        this.users = null;
        this.panel = null;
        this.listContainer = null;
        this.visible = false;
        this.peers = [];

        this.onKeyDown = this.onKeyDown.bind(this);
    }

    async init() {
        this.ui = this.grid.modules.get('core.ui');
        this.users = this.grid.modules.get('core.users');

        this._seedPeers();
        this._createPanel();

        window.addEventListener('keydown', this.onKeyDown);
    }

    _seedPeers() {
        const currentUser = this.users?.api?.getCurrentUser?.();
        const templates = [
            { id: 'atlas', name: 'Atlas', status: 'Online' },
            { id: 'nova', name: 'Nova', status: 'Online' },
            { id: 'zenith', name: 'Zenith', status: 'Idle' },
            { id: 'axiom', name: 'Axiom', status: 'Busy' }
        ];

        this.peers = templates
            .filter(peer => peer.id !== currentUser?.id)
            .map(peer => ({ ...peer, latency: this._randomLatency(), lastPing: null }));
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
            name.textContent = peer.name;
            name.style.fontWeight = 'bold';
            name.style.color = '#fff';

            const meta = document.createElement('div');
            meta.textContent = `${peer.status} · ${peer.latency}ms`;
            meta.style.fontSize = '12px';
            meta.style.color = '#9ad';

            info.appendChild(name);
            info.appendChild(meta);

            const actions = document.createElement('div');
            actions.style.display = 'flex';
            actions.style.gap = '6px';

            const connectBtn = document.createElement('button');
            connectBtn.textContent = 'Connect';
            connectBtn.style.padding = '6px 10px';
            connectBtn.style.background = '#1e88e5';
            connectBtn.style.border = '1px solid #0d47a1';
            connectBtn.style.color = '#fff';
            connectBtn.style.borderRadius = '4px';
            connectBtn.style.cursor = 'pointer';
            connectBtn.onclick = () => this._connectToPeer(peer);

            const pingBtn = document.createElement('button');
            pingBtn.textContent = 'Ping';
            pingBtn.style.padding = '6px 10px';
            pingBtn.style.background = '#26a69a';
            pingBtn.style.border = '1px solid #00695c';
            pingBtn.style.color = '#fff';
            pingBtn.style.borderRadius = '4px';
            pingBtn.style.cursor = 'pointer';
            pingBtn.onclick = () => this._pingPeer(peer);

            actions.appendChild(connectBtn);
            actions.appendChild(pingBtn);

            row.appendChild(info);
            row.appendChild(actions);

            this.listContainer.appendChild(row);
        }
    }

    _connectToPeer(peer) {
        const ui = this.ui?.api;
        if (ui?.showNotification) {
            ui.showNotification(`Connecting to ${peer.name}...`);
            setTimeout(() => {
                peer.status = 'Connected';
                ui.showNotification(`Connected to ${peer.name}`);
                this._renderPeerList();
            }, 400);
        }
    }

    _pingPeer(peer) {
        const ui = this.ui?.api;
        const latency = this._randomLatency();
        peer.latency = latency;
        peer.lastPing = Date.now();

        if (ui?.showNotification) {
            ui.showNotification(`Ping to ${peer.name}: ${latency}ms`, 2000);
        }

        this._renderPeerList();
    }

    _randomLatency() {
        return Math.floor(Math.random() * 80) + 20; // 20-99ms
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
