const PARTY_WIDGET_KIND = 'core.ui:party';
const PARTY_WIDGET_ID = 'core.ui:party';

export class PartyHUD {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get party() { return this.grid.modules.get('core.spaces')?.party; }
    get voice() { return this.grid.modules.get('core.voice'); }
    get presence() { return this.grid.modules.get('core.presence'); }
    get network() { return this.grid.modules.get('core.network'); }

    constructor(grid) {
        this.grid = grid;
        this.widgetManager = null;
        this.uiApi = null;
        this.widget = null;
        this.list = null;
        this.status = null;
        this.activeParty = null;

        this._onPartyUpdate = this._onPartyUpdate.bind(this);
    }

    init(widgetManager, uiApi) {
        this.widgetManager = widgetManager;
        this.uiApi = uiApi;

        const input = this.grid.modules.get('core.input');
        if (input?.api?.bind) {
            input.api.bind('KeyP', 'toggleParty');
            this._toggleHandler = (event) => {
                if (!event?.repeat) this.toggle();
            };
            input.api.on('toggleParty', this._toggleHandler);
        }

        if (this.party) {
            this._start();
        } else {
            // core.ui loads before core.spaces during boot.
            this.grid.modules.on?.('module:loaded', ({ id }) => {
                if (id === 'core.spaces') this._start();
            });
        }
        this.grid.modules.on?.('module:reloaded', ({ id }) => {
            if (id === 'core.spaces') this._start();
        });
    }

    destroy() {
        const input = this.grid.modules.get('core.input');
        if (input?.api && this._toggleHandler) {
            input.api.off('toggleParty', this._toggleHandler);
            this._toggleHandler = null;
        }
        if (this._partySource) {
            for (const event of this._partyEvents || []) {
                this._partySource.off(event, this._onPartyUpdate);
            }
        }
        this._partySource = null;
        document.getElementById('party-hud-styles')?.remove();
        this.widgetManager?.unregisterKind(PARTY_WIDGET_KIND);
        this.widget = null;
        this.widgetManager = null;
    }

    toggle() {
        this.widget?.toggle();
    }

    show() {
        this.widget?.show();
    }

    hide() {
        this.widget?.hide();
    }

    _start() {
        if (!this.party || !this.widgetManager) return;
        if (!this.widget) this._createUI();
        this._attachListeners();
        this._render(this.party.getParty());
    }

    _attachListeners() {
        this._partyEvents = [
            'party:created', 'party:joined', 'party:left', 'party:update',
            'party:activity', 'party:invite'
        ];
        if (this._partySource === this.party) return;
        if (this._partySource) {
            for (const event of this._partyEvents) {
                this._partySource.off(event, this._onPartyUpdate);
            }
        }
        this._partySource = this.party;
        for (const event of this._partyEvents) {
            this._partySource.on(event, this._onPartyUpdate);
        }
    }

    _onPartyUpdate() {
        this._render(this.party?.getParty?.() || null);
    }

    _createUI() {
        this._injectStyles();
        this.widgetManager.registerKind(
            PARTY_WIDGET_KIND,
            () => this._buildWidgetOptions(),
            {
                owner: this.grid.moduleId || 'core.ui',
                replace: true,
                label: 'Party',
                description: 'Party members, activity, invites, and group voice controls.',
                defaultPlacement: 'top-left',
                defaultVisible: true
            }
        );
        this.widget = this.widgetManager.create({
            id: PARTY_WIDGET_ID,
            kind: PARTY_WIDGET_KIND,
            params: {}
        });
    }

    _buildWidgetOptions() {
        const content = document.createElement('div');
        content.className = 'party-hud__content';

        this.status = document.createElement('div');
        this.status.className = 'party-hud__status';
        this.list = document.createElement('div');
        this.list.className = 'party-hud__list';
        content.append(this.status, this.list);

        return {
            title: 'Party',
            content,
            width: 320,
            collapsible: true,
            dismissible: true,
            className: 'party-hud',
            actions: [
                {
                    id: 'invite',
                    label: 'Invite',
                    onClick: (event) => this._showInviteMenu(event.currentTarget)
                },
                {
                    id: 'group-mute',
                    label: 'Group mute',
                    onClick: () => {
                        const enabled = !this.activeParty?.controls?.groupMute;
                        this.party.setGroupMute(enabled);
                    }
                }
            ]
        };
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
