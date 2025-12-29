export class ChatPanel {
    constructor(grid) {
        this.grid = grid;
        this.chat = null;
        this.container = null;
        this.messageList = null;
        this.planContainer = null;
        this.input = null;
        this.replyTarget = null;
        this.selectedRoomId = null; // null means use current layer
    }

    async init() {
        await this._waitForChatManager();
        if (!this.chat) return;

        this._injectStyles();
        this._buildPanel();
        this._bindChatEvents();
        this.render();
    }

    async _waitForChatManager() {
        // UI loads before network, so wait until chat is available
        for (let i = 0; i < 30; i++) {
            const network = this.grid.modules.get('core.network');
            if (network?.chat) {
                this.chat = network.chat.getPublicAPI ? network.chat.getPublicAPI() : network.chat;
                console.log('[ChatPanel] Found chat manager via network.chat');
                break;
            }
            if (network?.api?.chat) {
                this.chat = network.api.chat;
                console.log('[ChatPanel] Found chat manager via network.api.chat');
                break;
            }
            await new Promise(res => setTimeout(res, 100));
        }

        if (!this.chat) {
            console.error('[ChatPanel] Failed to find chat manager after waiting');
        } else {
            console.log('[ChatPanel] Chat manager methods:', Object.keys(this.chat));
        }
    }

    _buildPanel() {
        this.container = document.createElement('div');
        this.container.className = 'chat-panel';
        console.log('[ChatPanel] Building panel');

        this.container.innerHTML = `
            <div class="chat-header">
                <div>
                    <div class="chat-title">Collaboration Chat</div>
                    <div class="chat-subtitle" id="chat-room-label"></div>
                </div>
                <div class="chat-header-actions">
                    <div class="chat-status-pill" id="chat-connection-status">Offline</div>
                    <button class="chat-btn ghost" id="chat-clear-btn">Clear</button>
                    <button class="chat-btn ghost" id="chat-export-btn">Export</button>
                </div>
            </div>
            <div class="chat-layer-selector">
                <label for="chat-layer-select">Target Layer:</label>
                <select id="chat-layer-select" class="chat-layer-select">
                    <option value="">Current Layer (Auto)</option>
                </select>
            </div>
            <div class="chat-body">
                <div class="chat-plan" id="chat-plan"></div>
                <div class="chat-messages" id="chat-messages"></div>
            </div>
            <div class="chat-footer">
                <div class="chat-reply-target" id="chat-reply-target" style="display:none;"></div>
                <textarea id="chat-input" class="chat-input" placeholder="Share an update, decision, or question..."></textarea>
                <div class="chat-footer-actions">
                    <button class="chat-btn secondary" id="chat-clear-reply">Clear Reply</button>
                    <button class="chat-btn primary" id="chat-send-btn">Send</button>
                </div>
            </div>
        `;

        this.planContainer = this.container.querySelector('#chat-plan');
        this.messageList = this.container.querySelector('#chat-messages');
        this.input = this.container.querySelector('#chat-input');
        this.layerSelect = this.container.querySelector('#chat-layer-select');

        const ui = this.grid.modules.get('core.ui');
        ui?.api?.addElement?.(this.container);
        console.log('[ChatPanel] Panel added to DOM, container:', this.container);

        // Layer selector
        this.layerSelect.onchange = () => {
            this.selectedRoomId = this.layerSelect.value || null;
            this.render();
        };

        // Update layer list when layers change
        this.grid.modules.on('layer:created', () => this._updateLayerList());
        this.grid.modules.on('layer:deleted', () => this._updateLayerList());
        this.grid.modules.on('layer:changed', () => this._updateLayerList());

        this._updateLayerList();

        // Footer actions
        this.container.querySelector('#chat-send-btn').onclick = () => this._handleSend();
        this.container.querySelector('#chat-clear-reply').onclick = () => this._clearReply();
        this.container.querySelector('#chat-export-btn').onclick = async () => {
            await this.chat.exportChat(this._getTargetRoomId());
            ui?.api?.showNotification?.('Chat exported');
        };
        this.container.querySelector('#chat-clear-btn').onclick = () => {
            if (confirm('Clear all messages in this room?')) {
                this._clearChat();
            }
        };
    }

    _bindChatEvents() {
        console.log('[ChatPanel] Binding chat events');
        this.chat.on('room-update', () => this.render());
        this.chat.on('plan-update', () => this.render());
        this.chat.on('moderation', () => this.render());
    }

    render() {
        if (!this.chat) return;
        const roomId = this._getTargetRoomId();
        const room = this.chat.getRoomState(roomId);
        console.log('[ChatPanel] Rendering room:', roomId, room);
        const statusEl = this.container.querySelector('#chat-connection-status');
        const roomLabel = this.container.querySelector('#chat-room-label');

        roomLabel.textContent = `Room: ${roomId}`;
        const isConnected = this.grid.modules.get('core.network')?.api?.getConnectionStatus?.() === 'connected';
        statusEl.textContent = isConnected ? 'Live' : 'Offline';
        statusEl.classList.toggle('connected', isConnected);

        this._renderPlan(room.plan);
        this._renderMessages(room.messages, room.threads);
    }

    _renderPlan(plan) {
        this.planContainer.innerHTML = '';
        this.planContainer.appendChild(this._renderPlanCard('Agenda', plan.agenda, 'agenda'));
        this.planContainer.appendChild(this._renderPlanCard('Objectives', plan.objectives, 'objectives'));
        this.planContainer.appendChild(this._renderPlanCard('Pinned Links', plan.pinnedLinks, 'pinnedLinks'));
    }

    _renderPlanCard(title, items, type) {
        const card = document.createElement('div');
        card.className = 'chat-plan-card';

        const list = (items || []).map(item => `
            <div class="plan-item ${item.resolved ? 'resolved' : ''}">
                <div class="plan-text">${this._escape(item.text || item.label || '')}</div>
                <div class="plan-actions">
                    ${!item.resolved ? `<button class="chat-btn ghost small" data-type="${type}" data-id="${item.id}">Mark resolved</button>` : '<span class="plan-resolved">Done</span>'}
                </div>
            </div>
        `).join('') || '<div class="plan-empty">No items yet</div>';

        card.innerHTML = `
            <div class="plan-header">
                <div class="plan-title">${title}</div>
                ${type !== 'pinnedLinks' ? `<button class="chat-btn ghost small" data-add="${type}">Add</button>` : ''}
            </div>
            <div class="plan-list">${list}</div>
        `;

        card.querySelectorAll('[data-id]').forEach(btn => {
            btn.onclick = () => {
                const itemId = btn.getAttribute('data-id');
                this.chat.markPlanResolved(this._getTargetRoomId(), btn.getAttribute('data-type'), itemId);
            };
        });

        card.querySelectorAll('[data-add]').forEach(btn => {
            btn.onclick = () => {
                const typeToAdd = btn.getAttribute('data-add');
                const text = prompt(`Add ${typeToAdd === 'agenda' ? 'agenda item' : 'objective'}`);
                if (text) {
                    this.chat.updatePlanItem(this._getTargetRoomId(), typeToAdd, text);
                }
            };
        });

        return card;
    }

    _renderMessages(messages, threads = new Map()) {
        if (!Array.isArray(messages)) return;
        this.messageList.innerHTML = '';

        const roots = messages.filter(m => !m.threadId).sort((a, b) => a.createdAt - b.createdAt);

        roots.forEach(msg => {
            const el = this._createMessageElement(msg);
            this.messageList.appendChild(el);

            const replies = (threads.get(msg.id) || []).map(id => messages.find(m => m.id === id)).filter(Boolean);
            replies.sort((a, b) => a.createdAt - b.createdAt).forEach(reply => {
                const replyEl = this._createMessageElement(reply, true);
                this.messageList.appendChild(replyEl);
            });
        });
    }

    _createMessageElement(message, isReply = false) {
        const meta = this.chat.getMessageMeta(message);
        const item = document.createElement('div');
        item.className = `chat-message ${isReply ? 'reply' : ''} ${message.status || 'sent'}`;

        const flags = message.flags?.filtered ? `<span class="badge warning">${this._escape(message.flags.reason || 'Filtered')}</span>` : '';
        const safeText = this._escape(message.status === 'deleted' ? 'Message deleted' : message.text || '');

        item.innerHTML = `
            <div class="chat-avatar" style="background:${meta.color}">${(meta.name || '?').charAt(0)}</div>
            <div class="chat-content">
                <div class="chat-meta">
                    <span class="chat-name">${this._escape(meta.name || '')}</span>
                    <span class="badge role">${this._escape(meta.role || '')}</span>
                    <span class="badge status">${this._escape(meta.status || '')}</span>
                    <span class="chat-time">${new Date(message.createdAt).toLocaleTimeString()}</span>
                    ${flags}
                </div>
                <div class="chat-text">${message.status === 'deleted' ? `<span class="chat-deleted">${safeText}</span>` : safeText}</div>
                <div class="chat-actions">
                    <button class="chat-btn ghost small" data-action="reply">Reply</button>
                    <button class="chat-btn ghost small" data-action="pin">Pin to plan</button>
                    <button class="chat-btn ghost small" data-action="resolve">Mark resolved</button>
                    <button class="chat-btn ghost small danger" data-action="delete">Delete</button>
                    <button class="chat-btn ghost small" data-action="mute">Mute</button>
                    <button class="chat-btn ghost small danger" data-action="block">Block</button>
                </div>
            </div>
        `;

        item.querySelectorAll('[data-action]').forEach(btn => {
            const action = btn.getAttribute('data-action');
            btn.onclick = () => {
                const roomId = this._getTargetRoomId();
                switch (action) {
                    case 'reply':
                        this.replyTarget = message.id;
                        this._updateReplyTarget(message, meta);
                        break;
                    case 'pin':
                        this.chat.pinToPlan(roomId, { messageId: message.id, text: message.text, label: message.text });
                        break;
                    case 'resolve':
                        this.chat.markMessageResolved(roomId, message.id);
                        break;
                    case 'delete':
                        this.chat.deleteMessage(roomId, message.id, 'removed by moderator');
                        break;
                    case 'mute':
                        this.chat.muteUser(message.author?.id);
                        break;
                    case 'block':
                        this.chat.blockUser(message.author?.publicKey);
                        break;
                }
            };
        });

        return item;
    }

    _handleSend() {
        const text = this.input.value.trim();
        if (!text) return;

        console.log('[ChatPanel] Sending message:', text);
        const roomId = this._getTargetRoomId();
        this.chat.sendMessage(text, {
            roomId: roomId,
            threadId: this.replyTarget || null
        });
        this.input.value = '';
        this._clearReply();
    }

    _getTargetRoomId() {
        // Use selected room if set, otherwise use current layer
        return this.selectedRoomId || this.chat.getActiveRoomId();
    }

    _updateLayerList() {
        if (!this.layerSelect) return;

        const spaces = this.grid.modules.get('core.spaces');
        const currentLayer = spaces?.api?.getActiveLayer?.() ?? 0;
        const layers = spaces?.api?.getLayers?.() || new Map();

        // Clear existing options except the first one (current layer)
        this.layerSelect.innerHTML = '<option value="">Current Layer (Auto)</option>';

        // Add global option
        const globalOption = document.createElement('option');
        globalOption.value = 'global';
        globalOption.textContent = 'Global Chat';
        this.layerSelect.appendChild(globalOption);

        // Add all layers
        layers.forEach((spaceId, layerId) => {
            const option = document.createElement('option');
            const layerInfo = spaces?.api?.getLayerInfo?.(layerId);
            const layerName = layerInfo?.name || `Layer ${layerId}`;

            option.value = `layer-${layerId}`;
            option.textContent = `${layerName}${layerId === currentLayer ? ' (current)' : ''}`;
            this.layerSelect.appendChild(option);
        });

        // Set selected value to match current selection
        if (this.selectedRoomId) {
            this.layerSelect.value = this.selectedRoomId;
        }
    }

    _updateReplyTarget(message, meta) {
        const replyEl = this.container.querySelector('#chat-reply-target');
        replyEl.style.display = 'flex';
        replyEl.textContent = `Replying to ${meta.name}: ${message.text.substring(0, 80)}`;
    }

    _clearReply() {
        this.replyTarget = null;
        const replyEl = this.container.querySelector('#chat-reply-target');
        if (replyEl) replyEl.style.display = 'none';
    }

    _clearChat() {
        const roomId = this._getTargetRoomId();

        // Get the ChatManager instance to call internal methods
        const network = this.grid.modules.get('core.network');
        const chatManager = network?.chat;

        if (chatManager) {
            // Access the internal room and clear it
            const room = chatManager.rooms?.get(roomId);
            if (room) {
                room.messages.length = 0;
                room.threads.clear();

                // Persist the cleared state
                if (chatManager._persistCache) {
                    chatManager._persistCache();
                }
            }
        }

        // Re-render to show empty chat
        this.render();

        const ui = this.grid.modules.get('core.ui');
        ui?.api?.showNotification?.('Chat cleared');
    }

    _escape(value) {
        const div = document.createElement('div');
        div.textContent = value || '';
        return div.innerHTML;
    }

    _injectStyles() {
        if (document.getElementById('chat-panel-styles')) return;
        const style = document.createElement('style');
        style.id = 'chat-panel-styles';
        style.textContent = `
            .chat-panel {
                position: absolute;
                right: 20px;
                bottom: 20px;
                width: 420px;
                max-height: 80vh;
                display: flex;
                flex-direction: column;
                background: rgba(19, 22, 30, 0.9);
                border: 1px solid rgba(255,255,255,0.08);
                border-radius: 16px;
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
                padding: 16px;
                border-bottom: 1px solid rgba(255,255,255,0.08);
            }
            .chat-layer-selector {
                padding: 12px 16px;
                border-bottom: 1px solid rgba(255,255,255,0.08);
                display: flex;
                align-items: center;
                gap: 10px;
                font-size: 12px;
            }
            .chat-layer-selector label {
                font-weight: 600;
                color: rgba(255,255,255,0.8);
            }
            .chat-layer-select {
                flex: 1;
                background: rgba(255,255,255,0.08);
                border: 1px solid rgba(255,255,255,0.12);
                border-radius: 8px;
                padding: 6px 10px;
                color: #fff;
                font-size: 12px;
                font-family: inherit;
                cursor: pointer;
            }
            .chat-layer-select:focus {
                outline: none;
                border-color: rgba(99,102,241,0.5);
                background: rgba(99,102,241,0.1);
            }
            .chat-layer-select option {
                background: #13161e;
                color: #fff;
            }
            .chat-title {
                font-weight: 700;
                letter-spacing: 0.4px;
            }
            .chat-subtitle {
                color: rgba(255,255,255,0.6);
                font-size: 12px;
            }
            .chat-status-pill {
                padding: 6px 10px;
                border-radius: 999px;
                background: rgba(255,255,255,0.08);
                font-size: 12px;
                border: 1px solid rgba(255,255,255,0.1);
            }
            .chat-status-pill.connected {
                background: rgba(34,197,94,0.1);
                color: #4ade80;
                border-color: rgba(34,197,94,0.3);
            }
            .chat-body {
                display: grid;
                grid-template-rows: auto 1fr;
                gap: 12px;
                padding: 12px 16px 0 16px;
                overflow: hidden;
            }
            .chat-plan {
                display: grid;
                grid-template-columns: repeat(3, 1fr);
                gap: 10px;
            }
            .chat-plan-card {
                background: rgba(255,255,255,0.04);
                border: 1px solid rgba(255,255,255,0.06);
                border-radius: 10px;
                padding: 10px;
            }
            .plan-header {
                display: flex;
                justify-content: space-between;
                align-items: center;
                margin-bottom: 8px;
                font-weight: 600;
                font-size: 13px;
            }
            .plan-list {
                display: flex;
                flex-direction: column;
                gap: 6px;
            }
            .plan-item {
                display: flex;
                justify-content: space-between;
                align-items: center;
                background: rgba(255,255,255,0.03);
                border-radius: 8px;
                padding: 6px 8px;
                font-size: 12px;
            }
            .plan-item.resolved {
                opacity: 0.7;
                text-decoration: line-through;
            }
            .plan-empty {
                color: rgba(255,255,255,0.4);
                font-size: 12px;
            }
            .chat-messages {
                overflow-y: auto;
                padding-bottom: 8px;
                display: flex;
                flex-direction: column;
                gap: 8px;
            }
            .chat-message {
                display: grid;
                grid-template-columns: 36px 1fr;
                gap: 8px;
                background: rgba(255,255,255,0.03);
                border: 1px solid rgba(255,255,255,0.05);
                border-radius: 12px;
                padding: 10px;
            }
            .chat-message.reply {
                margin-left: 20px;
                border-color: rgba(99,102,241,0.35);
            }
            .chat-message.deleted .chat-text {
                color: rgba(255,255,255,0.5);
                font-style: italic;
            }
            .chat-avatar {
                width: 36px;
                height: 36px;
                border-radius: 10px;
                display: grid;
                place-items: center;
                font-weight: 700;
                color: #0b0c10;
            }
            .chat-meta {
                display: flex;
                align-items: center;
                gap: 6px;
                font-size: 12px;
            }
            .chat-name { font-weight: 600; }
            .badge {
                border-radius: 999px;
                padding: 2px 8px;
                font-size: 10px;
                background: rgba(255,255,255,0.06);
                border: 1px solid rgba(255,255,255,0.1);
                text-transform: capitalize;
            }
            .badge.role { background: rgba(99,102,241,0.15); border-color: rgba(99,102,241,0.3); color: #c7d2fe; }
            .badge.status { background: rgba(16,185,129,0.15); border-color: rgba(16,185,129,0.3); color: #a7f3d0; }
            .badge.warning { background: rgba(234,179,8,0.18); color: #facc15; border-color: rgba(234,179,8,0.35); }
            .chat-time { color: rgba(255,255,255,0.6); }
            .chat-text { margin-top: 4px; margin-bottom: 6px; line-height: 1.4; }
            .chat-actions { display: flex; flex-wrap: wrap; gap: 6px; }
            .chat-footer {
                padding: 12px 16px 16px 16px;
                display: flex;
                flex-direction: column;
                gap: 8px;
                border-top: 1px solid rgba(255,255,255,0.08);
            }
            .chat-input {
                width: 100%;
                min-height: 70px;
                border-radius: 12px;
                border: 1px solid rgba(255,255,255,0.12);
                background: rgba(255,255,255,0.04);
                color: #fff;
                padding: 10px;
                resize: vertical;
                font-family: inherit;
            }
            .chat-btn {
                border: 1px solid rgba(255,255,255,0.15);
                background: rgba(255,255,255,0.05);
                color: #fff;
                border-radius: 10px;
                padding: 6px 10px;
                font-size: 12px;
                cursor: pointer;
                transition: 0.15s;
            }
            .chat-btn.primary { background: linear-gradient(90deg, #6366f1, #8b5cf6); border-color: transparent; }
            .chat-btn.secondary { background: rgba(255,255,255,0.08); }
            .chat-btn.ghost { background: transparent; }
            .chat-btn.small { padding: 4px 8px; font-size: 11px; }
            .chat-btn.danger { color: #fca5a5; border-color: rgba(248,113,113,0.4); }
            .chat-btn:hover { transform: translateY(-1px); border-color: rgba(255,255,255,0.35); }
            .chat-header-actions { display: flex; align-items: center; gap: 8px; }
            .chat-reply-target {
                background: rgba(99,102,241,0.15);
                border: 1px dashed rgba(99,102,241,0.4);
                padding: 6px 10px;
                border-radius: 10px;
                font-size: 12px;
            }
            .chat-footer-actions { display: flex; justify-content: space-between; align-items: center; }
            .chat-deleted { color: rgba(255,255,255,0.5); font-style: italic; }
        `;
        document.head.appendChild(style);
    }
}
