export class PartyHUD {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get party() { return this.grid.modules.get('core.spaces')?.party; }
    get voice() { return this.grid.modules.get('core.voice'); }
    get presence() { return this.grid.modules.get('core.presence'); }
    get network() { return this.grid.modules.get('core.network'); }

    constructor(grid) {
        this.grid = grid;
        this.uiManager = null;
        this.uiApi = null;
        this.container = null;
        this.header = null;
        this.list = null;
        this.status = null;
        this.visible = true;
        this.activeParty = null;

        this._onPartyUpdate = this._onPartyUpdate.bind(this);
    }

    init(uiManager, uiApi) {
        this.uiManager = uiManager;
        this.uiApi = uiApi;

        if (!this.party) return;

        this._createUI();
        this._attachListeners();
        this._render(this.party.getParty());
    }

    destroy() {
        if (this.party) {
            this.party.off('party:update', this._onPartyUpdate);
            this.party.off('party:activity', this._onPartyUpdate);
            this.party.off('party:invite', this._onPartyUpdate);
        }
        if (this.container && this.uiManager) {
            this.uiManager.removeElement(this.container);
        }
    }

    toggle() {
        if (!this.container) return;
        this.visible = !this.visible;
        this.container.style.display = this.visible ? 'flex' : 'none';
    }

    show() {
        if (this.container) {
            this.visible = true;
            this.container.style.display = 'flex';
        }
    }

    hide() {
        if (this.container) {
            this.visible = false;
            this.container.style.display = 'none';
        }
    }

    _attachListeners() {
        this.party.on('party:update', this._onPartyUpdate);
        this.party.on('party:activity', this._onPartyUpdate);
        this.party.on('party:invite', this._onPartyUpdate);
    }

    _onPartyUpdate(party) {
        this._render(party || this.party.getParty());
    }

    _createUI() {
        this.container = document.createElement('div');
        this.container.className = 'party-hud';

        const header = document.createElement('div');
        header.className = 'party-hud__header';
        this.header = header;

        const title = document.createElement('div');
        title.className = 'party-hud__title';
        title.textContent = 'Party';
        header.appendChild(title);

        const actions = document.createElement('div');
        actions.className = 'party-hud__actions';

        const inviteBtn = document.createElement('button');
        inviteBtn.className = 'party-hud__btn';
        inviteBtn.textContent = 'Invite';
        inviteBtn.onclick = () => this._showInviteMenu(inviteBtn);
        actions.appendChild(inviteBtn);

        const muteBtn = document.createElement('button');
        muteBtn.className = 'party-hud__btn';
        muteBtn.textContent = 'Group Mute';
        muteBtn.onclick = () => {
            const enabled = !this.activeParty?.controls?.groupMute;
            this.party.setGroupMute(enabled);
        };
        actions.appendChild(muteBtn);

        header.appendChild(actions);

        const status = document.createElement('div');
        status.className = 'party-hud__status';
        this.status = status;

        const list = document.createElement('div');
        list.className = 'party-hud__list';
        this.list = list;

        this.container.appendChild(header);
        this.container.appendChild(status);
        this.container.appendChild(list);

        this._injectStyles();

        if (this.uiManager) {
            this.uiManager.addElement(this.container);
        }
    }

    _render(party) {
        this.activeParty = party;
        if (!party) {
            this.status.textContent = 'Not in a party';
            this.list.innerHTML = '';
            return;
        }

        const isLeader = party.leader && party.leader === this.party._getCurrentUser?.()?.publicKey;
        const memberCount = party.members?.length || 0;
        this.status.textContent = `${memberCount} members${isLeader ? ' • You are leader' : ''}`;

        this.list.innerHTML = '';
        (party.members || []).forEach(member => {
            const row = document.createElement('div');
            row.className = 'party-hud__row';

            const name = document.createElement('div');
            name.className = 'party-hud__name';
            name.textContent = member.name || member.publicKey?.slice(0, 6) || 'Member';

            const role = document.createElement('div');
            role.className = 'party-hud__role';
            role.textContent = member.role === 'leader' ? 'Leader' : 'Member';

            const status = document.createElement('div');
            status.className = 'party-hud__activity';

            const speaking = document.createElement('span');
            speaking.className = `pill pill--${member.activity?.speaking ? 'on' : 'off'}`;
            speaking.textContent = 'Speaking';
            status.appendChild(speaking);

            const typing = document.createElement('span');
            typing.className = `pill pill--${member.activity?.typing ? 'on' : 'off'}`;
            typing.textContent = 'Typing';
            status.appendChild(typing);

            const streaming = document.createElement('span');
            streaming.className = `pill pill--${member.activity?.streaming ? 'on' : 'off'}`;
            streaming.textContent = 'Streaming';
            status.appendChild(streaming);

            const voiceLevel = document.createElement('div');
            voiceLevel.className = 'party-hud__level';
            const level = Math.min(1, member.activity?.audioLevel || 0);
            voiceLevel.style.setProperty('--level', level);
            status.appendChild(voiceLevel);

            row.appendChild(name);
            row.appendChild(role);
            row.appendChild(status);

            this.list.appendChild(row);
        });
    }

    _showInviteMenu(anchor) {
        const targets = this.party.getInviteTargets();
        if (!targets.length) {
            if (this.uiApi?.showNotification) {
                this.uiApi.showNotification('No online friends found', 2500);
            }
            return;
        }

        const items = targets.map(target => ({
            label: target.name,
            action: () => this.party.inviteUser(target.publicKey)
        }));

        const { left, top, height } = anchor.getBoundingClientRect();
        if (this.uiApi?.showContextMenu) {
            this.uiApi.showContextMenu(left, top + height + 4, items, { source: 'party' });
        }
    }

    _injectStyles() {
        if (document.getElementById('party-hud-styles')) return;
        const style = document.createElement('style');
        style.id = 'party-hud-styles';
        style.textContent = `
            .party-hud {
                position: absolute;
                top: 20px;
                left: 20px;
                width: 320px;
                background: rgba(10, 12, 20, 0.7);
                backdrop-filter: blur(12px);
                border: 1px solid rgba(255, 255, 255, 0.08);
                border-radius: 12px;
                padding: 12px;
                color: #fff;
                font-family: 'Inter', system-ui, sans-serif;
                pointer-events: auto;
                z-index: 1001;
            }

            .party-hud__header {
                display: flex;
                justify-content: space-between;
                align-items: center;
                margin-bottom: 8px;
            }

            .party-hud__title {
                font-weight: 600;
                letter-spacing: 0.5px;
                color: rgba(255, 255, 255, 0.9);
            }

            .party-hud__actions {
                display: flex;
                gap: 6px;
            }

            .party-hud__btn {
                background: rgba(255, 255, 255, 0.08);
                border: 1px solid rgba(255, 255, 255, 0.12);
                border-radius: 8px;
                color: #fff;
                padding: 6px 10px;
                font-size: 12px;
                cursor: pointer;
                transition: all 0.2s ease;
            }

            .party-hud__btn:hover {
                border-color: rgba(255, 255, 255, 0.24);
                background: rgba(255, 255, 255, 0.12);
            }

            .party-hud__status {
                font-size: 12px;
                color: rgba(255, 255, 255, 0.7);
                margin-bottom: 10px;
            }

            .party-hud__list {
                display: flex;
                flex-direction: column;
                gap: 8px;
            }

            .party-hud__row {
                display: grid;
                grid-template-columns: 1fr auto;
                grid-template-rows: auto auto;
                gap: 4px;
                padding: 10px;
                background: rgba(255, 255, 255, 0.03);
                border: 1px solid rgba(255, 255, 255, 0.05);
                border-radius: 10px;
            }

            .party-hud__name {
                font-weight: 600;
                color: #fff;
                grid-column: 1 / 2;
            }

            .party-hud__role {
                grid-column: 2 / 3;
                text-align: right;
                font-size: 11px;
                color: rgba(255, 255, 255, 0.65);
            }

            .party-hud__activity {
                grid-column: 1 / 3;
                display: flex;
                gap: 6px;
                align-items: center;
                flex-wrap: wrap;
            }

            .pill {
                padding: 3px 8px;
                border-radius: 999px;
                font-size: 11px;
                border: 1px solid rgba(255, 255, 255, 0.14);
            }
            .pill--on {
                background: rgba(99, 255, 155, 0.15);
                color: #8ef7c4;
            }
            .pill--off {
                background: rgba(255, 255, 255, 0.05);
                color: rgba(255, 255, 255, 0.55);
            }

            .party-hud__level {
                position: relative;
                flex: 1;
                min-width: 80px;
                height: 6px;
                background: rgba(255, 255, 255, 0.08);
                border-radius: 999px;
                overflow: hidden;
            }
            .party-hud__level::after {
                content: '';
                position: absolute;
                top: 0;
                left: 0;
                height: 100%;
                width: calc(var(--level) * 100%);
                background: linear-gradient(90deg, #6ee7b7, #3b82f6);
                transition: width 0.15s ease;
            }
        `;
        document.head.appendChild(style);
    }
}
