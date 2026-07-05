export class ChatPanel {
    constructor(grid) {
        this.grid = grid;
        this.chat = null;
        this.container = null;
        this.messageList = null;
        this.input = null;
        this.toggleButton = null;
        this.expanded = false;
        this.unreadCount = 0;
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
            const network = this.grid.modules.get('core.network');
            if (network?.chat) {
                this.chat = network.chat.getPublicAPI ? network.chat.getPublicAPI() : network.chat;
                return;
            }
            await new Promise(res => setTimeout(res, 100));
        }
        console.error('[ChatPanel] Failed to find chat manager after waiting');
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
                    <span class="chat-room-label" id="chat-room-label">Chat</span>
                </div>
                <button class="chat-minimize" id="chat-minimize" title="Minimize">—</button>
            </div>
            <div class="chat-messages" id="chat-messages"></div>
            <div class="chat-footer">
                <input id="chat-input" class="chat-input" type="text" placeholder="Message..." maxlength="1000" />
                <button class="chat-send" id="chat-send-btn">Send</button>
            </div>
        `;

        this.messageList = this.container.querySelector('#chat-messages');
        this.input = this.container.querySelector('#chat-input');

        this.container.querySelector('#chat-send-btn').onclick = () => this._handleSend();
        this.container.querySelector('#chat-minimize').onclick = () => this.toggle(false);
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
        this.chat.on('room-update', ({ message, remote } = {}) => {
            if (!this.expanded && remote) {
                this.unreadCount++;
                this._updateUnread();
            }
            this.render();
        });

        // Chat room follows the active layer
        this.grid.modules.on('layer:changed', () => this.render());
        this.grid.modules.on('context:changed', () => this.render());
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

    render() {
        if (!this.chat || !this.container || !this.expanded) return;

        const roomId = this.chat.getActiveRoomId();
        const room = this.chat.getRoomState(roomId);

        this.container.querySelector('#chat-room-label').textContent = roomId;
        const isConnected = this.grid.modules.get('core.network')?.api?.getConnectionStatus?.() === 'connected';
        this.container.querySelector('#chat-status-dot').classList.toggle('connected', isConnected);

        this._renderMessages(room.messages || []);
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

            item.appendChild(metaRow);
            item.appendChild(text);
            this.messageList.appendChild(item);
        }

        this.messageList.scrollTop = this.messageList.scrollHeight;
    }

    _handleSend() {
        const text = this.input.value.trim();
        if (!text) return;

        this.chat.sendMessage(text, { roomId: this.chat.getActiveRoomId() });
        this.input.value = '';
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
            .chat-room-label {
                font-size: 13px;
                font-weight: 600;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .chat-minimize {
                background: transparent;
                border: none;
                color: rgba(255,255,255,0.6);
                font-size: 14px;
                cursor: pointer;
                padding: 2px 6px;
                border-radius: 6px;
            }
            .chat-minimize:hover {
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
