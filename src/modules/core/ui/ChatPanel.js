export class ChatPanel {
    // Live lookup (never cached): survives a core.network hot reload.
    get chat() {
        const network = this.grid.modules.get('core.network');
        if (!network?.chat) return null;
        return network.chat.getPublicAPI ? network.chat.getPublicAPI() : network.chat;
    }

    constructor(grid) {
        this.grid = grid;
        this.container = null;
        this.messageList = null;
        this.input = null;
        this.roomSelect = null;
        this.toggleButton = null;
        this.expanded = false;
        this.unreadCount = 0;
        // When null the panel follows the active space/layer room;
        // set when the user picks a room from the dropdown
        this.selectedRoomId = null;
    }

    async init() {
        await this._waitForChatManager();
        if (!this.chat) return;

        this._injectStyles();
        this._buildToggle();
        this._buildPanel();
        this._bindEvents();
        this.render();
    }

    async _waitForChatManager() {
        // UI loads before network, so wait until chat is available
        for (let i = 0; i < 30; i++) {
            if (this._destroyed) return;
            if (this.chat) return;
            await new Promise(res => setTimeout(res, 100));
        }
        console.error('[ChatPanel] Failed to find chat manager after waiting');
    }

    destroy() {
        this._destroyed = true; // stops the _waitForChatManager poll
        if (this._onRoomUpdate) {
            this.chat?.off?.('room-update', this._onRoomUpdate);
            this._onRoomUpdate = null;
        }
        this.toggleButton?.remove();
        this.container?.remove();
        this.toggleButton = null;
        this.container = null;
        document.getElementById('chat-panel-styles')?.remove();
    }

    _buildToggle() {
        this.toggleButton = document.createElement('button');
        this.toggleButton.className = 'chat-toggle';
        this.toggleButton.innerHTML = `💬<span class="chat-unread" style="display:none;"></span>`;
        this.toggleButton.onclick = () => this.toggle(true);

        const ui = this.grid.modules.get('core.ui');
        ui?.api?.addElement?.(this.toggleButton);
    }

    _buildPanel() {
        this.container = document.createElement('div');
        this.container.className = 'chat-panel';
        this.container.style.display = 'none';

        this.container.innerHTML = `
            <div class="chat-header">
                <div class="chat-header-left">
                    <span class="chat-status-dot" id="chat-status-dot"></span>
                    <select class="chat-room-select" id="chat-room-select" title="Switch room"></select>
                </div>
                <div class="chat-header-actions">
                    <button class="chat-clear" id="chat-clear" title="Clear chat">🗑</button>
                    <button class="chat-minimize" id="chat-minimize" title="Minimize">—</button>
                </div>
            </div>
            <div class="chat-messages" id="chat-messages"></div>
            <div class="chat-footer">
                <input id="chat-input" class="chat-input" type="text" placeholder="Message..." maxlength="1000" />
                <button class="chat-send" id="chat-send-btn">Send</button>
            </div>
        `;

        this.messageList = this.container.querySelector('#chat-messages');
        this.input = this.container.querySelector('#chat-input');
        this.roomSelect = this.container.querySelector('#chat-room-select');

        this.container.querySelector('#chat-send-btn').onclick = () => this._handleSend();
        this.container.querySelector('#chat-minimize').onclick = () => this.toggle(false);
        this.container.querySelector('#chat-clear').onclick = () => this._handleClear();
        this.roomSelect.onchange = () => {
            this.selectedRoomId = this.roomSelect.value;
            this.render();
        };
        this.input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                this._handleSend();
            }
        });

        const ui = this.grid.modules.get('core.ui');
        ui?.api?.addElement?.(this.container);
    }

    _bindEvents() {
        // Kept so destroy() can unhook it from the chat emitter (which
        // outlives this panel across ui reloads via listener carry-over).
        this._onRoomUpdate = ({ message, remote } = {}) => {
            if (!this.expanded && remote) {
                this.unreadCount++;
                this._updateUnread();
            }
            this.render();
        };
        this.chat.on('room-update', this._onRoomUpdate);

        // Chat room follows the active layer unless the user picked one manually
        this.grid.modules.on('layer:changed', () => {
            this.selectedRoomId = null;
            this.render();
        });
        this.grid.modules.on('context:changed', () => {
            this.selectedRoomId = null;
            this.render();
        });

        // Keep the room dropdown in sync with the layer set
        this.grid.modules.on('layer:created', () => this.render());
        this.grid.modules.on('layer:deleted', () => this.render());
        this.grid.modules.on('layer:renamed', () => this.render());
    }

    toggle(expand) {
        this.expanded = expand;
        this.container.style.display = expand ? 'flex' : 'none';
        this.toggleButton.style.display = expand ? 'none' : 'grid';

        if (expand) {
            this.unreadCount = 0;
            this._updateUnread();
            this.render();
            this.input.focus();
        }
    }

    _updateUnread() {
        const badge = this.toggleButton.querySelector('.chat-unread');
        if (this.unreadCount > 0) {
            badge.textContent = this.unreadCount > 99 ? '99+' : String(this.unreadCount);
            badge.style.display = 'grid';
        } else {
            badge.style.display = 'none';
        }
    }

    _activeRoomId() {
        return this.selectedRoomId || this.chat.getActiveRoomId();
    }

    render() {
        if (!this.chat || !this.container || !this.expanded) return;

        const roomId = this._activeRoomId();
        const room = this.chat.getRoomState(roomId);

        this._renderRoomOptions(roomId);
        const isConnected = this.grid.modules.get('core.network')?.api?.getConnectionStatus?.() === 'connected';
        this.container.querySelector('#chat-status-dot').classList.toggle('connected', isConnected);

        this._renderMessages(room.messages || []);
    }

    // Rooms the user can chat in: the public Plaza, their own layers, and
    // the visiting room while in someone else's layer
    _getRoomOptions() {
        const spaces = this.grid.modules.get('core.spaces');

        // Plaza lives on layer -1 (see SpaceManager), so its room id is 'layer--1'
        const options = [{ id: 'layer--1', label: 'Plaza' }];

        const layers = spaces?.api?.listLayers?.() || [];
        for (const layer of layers) {
            options.push({ id: `layer-${layer.id}`, label: layer.name || `Layer ${layer.id}` });
        }

        const ctx = spaces?.api?.getContext?.();
        if (ctx?.type === 'visiting') {
            const presence = this.grid.modules.get('core.presence');
            const ownerName = presence?.api?.getPresence?.(ctx.owner)?.name
                || (ctx.owner ? `${ctx.owner.slice(0, 8)}...` : 'Unknown');
            options.push({ id: this.chat.getActiveRoomId(), label: `Visiting ${ownerName}` });
        }

        return options;
    }

    _renderRoomOptions(activeId) {
        const options = this._getRoomOptions();
        if (!options.some(o => o.id === activeId)) {
            options.push({ id: activeId, label: activeId });
        }

        // Only rebuild when the room list changes so an open dropdown isn't closed
        const current = Array.from(this.roomSelect.options).map(o => `${o.value}|${o.textContent}`);
        const next = options.map(o => `${o.id}|${o.label}`);
        if (current.length !== next.length || current.some((v, i) => v !== next[i])) {
            this.roomSelect.innerHTML = '';
            for (const { id, label } of options) {
                const opt = document.createElement('option');
                opt.value = id;
                opt.textContent = label;
                this.roomSelect.appendChild(opt);
            }
        }
        this.roomSelect.value = activeId;
    }

    _renderMessages(messages) {
        this.messageList.innerHTML = '';

        const visible = messages
            .filter(m => m.status !== 'deleted')
            .sort((a, b) => a.createdAt - b.createdAt)
            .slice(-100);

        for (const msg of visible) {
            const meta = this.chat.getMessageMeta(msg);
            const item = document.createElement('div');
            item.className = 'chat-message';

            const name = document.createElement('span');
            name.className = 'chat-name';
            name.style.color = meta.color || '#a5b4fc';
            name.textContent = meta.name || 'Unknown';

            const time = document.createElement('span');
            time.className = 'chat-time';
            time.textContent = new Date(msg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

            const text = document.createElement('div');
            text.className = 'chat-text';
            text.textContent = msg.text || '';

            const metaRow = document.createElement('div');
            metaRow.className = 'chat-meta';
            metaRow.appendChild(name);
            metaRow.appendChild(time);
            if (msg.authentication?.verified) {
                const authentication = document.createElement('span');
                authentication.className = 'chat-authenticated';
                authentication.textContent = 'SIGNED';
                authentication.title = `Verified signature from ${String(msg.authentication.signer || '').slice(0, 12)}…`;
                metaRow.appendChild(authentication);
            }

            item.appendChild(metaRow);
            item.appendChild(text);
            this.messageList.appendChild(item);
        }

        this.messageList.scrollTop = this.messageList.scrollHeight;
    }

    _handleSend() {
        const text = this.input.value.trim();
        if (!text) return;

        this.chat.sendMessage(text, { roomId: this._activeRoomId() });
        this.input.value = '';
    }

    _handleClear() {
        this.chat.clearRoom?.(this._activeRoomId());
    }

    _injectStyles() {
        if (document.getElementById('chat-panel-styles')) return;
        const style = document.createElement('style');
        style.id = 'chat-panel-styles';
        style.textContent = `
            .chat-toggle {
                position: absolute;
                right: 20px;
                bottom: 20px;
                width: 48px;
                height: 48px;
                display: grid;
                place-items: center;
                font-size: 20px;
                background: rgba(19, 22, 30, 0.9);
                border: 1px solid rgba(255,255,255,0.12);
                border-radius: 50%;
                cursor: pointer;
                z-index: 9600;
                backdrop-filter: blur(18px);
                box-shadow: 0 6px 24px rgba(0,0,0,0.35);
                transition: 0.15s;
            }
            .chat-toggle:hover {
                border-color: rgba(255,255,255,0.3);
                transform: translateY(-1px);
            }
            .chat-unread {
                position: absolute;
                top: -4px;
                right: -4px;
                min-width: 18px;
                height: 18px;
                padding: 0 4px;
                display: grid;
                place-items: center;
                background: #ef4444;
                color: #fff;
                border-radius: 999px;
                font-size: 11px;
                font-weight: 700;
                font-family: 'Inter', system-ui, sans-serif;
            }
            .chat-panel {
                position: absolute;
                right: 20px;
                bottom: 20px;
                width: 320px;
                height: 400px;
                display: flex;
                flex-direction: column;
                background: rgba(19, 22, 30, 0.9);
                border: 1px solid rgba(255,255,255,0.08);
                border-radius: 12px;
                backdrop-filter: blur(18px);
                color: #fff;
                font-family: 'Inter', system-ui, sans-serif;
                overflow: hidden;
                box-shadow: 0 10px 40px rgba(0,0,0,0.35);
                z-index: 9600;
            }
            .chat-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 10px 12px;
                border-bottom: 1px solid rgba(255,255,255,0.08);
            }
            .chat-header-left {
                display: flex;
                align-items: center;
                gap: 8px;
                min-width: 0;
            }
            .chat-status-dot {
                width: 8px;
                height: 8px;
                border-radius: 50%;
                background: rgba(255,255,255,0.25);
                flex-shrink: 0;
            }
            .chat-status-dot.connected { background: #4ade80; }
            .chat-room-select {
                font-size: 13px;
                font-weight: 600;
                font-family: inherit;
                color: #fff;
                background: transparent;
                border: none;
                cursor: pointer;
                max-width: 200px;
                padding: 2px 4px;
                border-radius: 6px;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .chat-room-select:hover {
                background: rgba(255,255,255,0.08);
            }
            .chat-room-select:focus { outline: none; }
            .chat-room-select option {
                background: #13161e;
                color: #fff;
                font-weight: 400;
            }
            .chat-header-actions {
                display: flex;
                align-items: center;
                gap: 2px;
                flex-shrink: 0;
            }
            .chat-minimize, .chat-clear {
                background: transparent;
                border: none;
                color: rgba(255,255,255,0.6);
                font-size: 14px;
                cursor: pointer;
                padding: 2px 6px;
                border-radius: 6px;
            }
            .chat-clear { font-size: 12px; }
            .chat-minimize:hover, .chat-clear:hover {
                background: rgba(255,255,255,0.08);
                color: #fff;
            }
            .chat-messages {
                flex: 1;
                overflow-y: auto;
                padding: 10px 12px;
                display: flex;
                flex-direction: column;
                gap: 8px;
            }
            .chat-message { font-size: 13px; }
            .chat-meta {
                display: flex;
                align-items: baseline;
                gap: 6px;
            }
            .chat-name {
                font-weight: 600;
                font-size: 12px;
            }
            .chat-time {
                color: rgba(255,255,255,0.35);
                font-size: 10px;
            }
            .chat-authenticated {
                padding: 1px 4px;
                border: 1px solid rgba(74,222,128,0.28);
                border-radius: 4px;
                color: rgba(134,239,172,0.72);
                font-size: 8px;
                font-weight: 700;
                letter-spacing: 0.08em;
            }
            .chat-text {
                color: rgba(255,255,255,0.9);
                line-height: 1.4;
                word-break: break-word;
            }
            .chat-footer {
                display: flex;
                gap: 6px;
                padding: 10px 12px;
                border-top: 1px solid rgba(255,255,255,0.08);
            }
            .chat-input {
                flex: 1;
                border-radius: 8px;
                border: 1px solid rgba(255,255,255,0.12);
                background: rgba(255,255,255,0.04);
                color: #fff;
                padding: 8px 10px;
                font-size: 13px;
                font-family: inherit;
            }
            .chat-input:focus {
                outline: none;
                border-color: rgba(99,102,241,0.5);
            }
            .chat-send {
                border: none;
                background: linear-gradient(90deg, #6366f1, #8b5cf6);
                color: #fff;
                border-radius: 8px;
                padding: 8px 12px;
                font-size: 13px;
                cursor: pointer;
            }
            .chat-send:hover { filter: brightness(1.1); }
        `;
        document.head.appendChild(style);
    }
}
