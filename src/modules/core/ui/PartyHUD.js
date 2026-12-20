// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { setGridIcon } from './icons/GridIcon.js';

const PARTY_WINDOW_KIND = 'party';
const LEGACY_PARTY_WIDGET_KIND = 'core.ui:party';
const PARTY_EVENTS = [
    'party:created',
    'party:joined',
    'party:left',
    'party:update',
    'party:invite',
    'party:invite-sent',
    'party:invite-accepting',
    'party:invite-declined',
    'party:invite-revoked',
    'party:invite-response',
    'party:member-left',
    'party:waypoint'
];
const PARTY_ACTIVITY_EVENT = 'party:activity';

/**
 * PartyHUD - the party roster as a first-class managed window.
 *
 * The class name is retained for compatibility with core.ui and callers that
 * already resolve `ui.partyHUD`, but the old fixed widget has been replaced by
 * a resizable, placeable window kind. P toggles only the desktop copy; a copy
 * placed in the world remains where the user put it.
 */
export class PartyHUD {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get party() { return this.grid.modules.get('core.spaces')?.party; }
    get users() { return this.grid.modules.get('core.users'); }

    constructor(grid) {
        this.grid = grid;
        this._confirmationLifetime = new AbortController();
        this.windowManager = null;
        this.uiApi = null;
        this.widgetManager = null;
        this._roots = new Set();
        this._partySource = null;
        this._partyUnavailable = false;
        this._disposeKind = null;

        this._onPartyUpdate = this._onPartyUpdate.bind(this);
        this._onPartyActivity = this._onPartyActivity.bind(this);
    }

    init(windowManager, uiApi, widgetManager = null) {
        this.windowManager = windowManager;
        this.uiApi = uiApi;
        this.widgetManager = widgetManager;
        this._injectStyles();

        this._disposeKind = this.windowManager?.registerKind?.(
            PARTY_WINDOW_KIND,
            (params) => this._buildOptions(params)
        );

        // A core.ui hot reload can carry the old Party widget descriptor into
        // the new WidgetManager. Explicitly retire that kind during migration
        // so it cannot come back alongside the formal window.
        this.widgetManager?.unregisterKind?.(LEGACY_PARTY_WIDGET_KIND);

        const input = this.grid.modules.get('core.input');
        if (input?.api?.bind) {
            input.api.bind('KeyP', 'toggleParty');
            this._toggleHandler = (event) => {
                if (!event?.repeat) this.toggle();
            };
            input.api.on('toggleParty', this._toggleHandler);
        }

        this._onModuleLoaded = ({ id }) => {
            if (id === 'core.spaces') this._attachPartySource();
        };
        this._onModuleReloaded = ({ id }) => {
            if (id === 'core.spaces') this._attachPartySource();
        };
        this._onModuleUnloaded = ({ id }) => {
            if (id !== 'core.spaces') return;
            this._partyUnavailable = true;
            this._detachPartySource();
            this._renderAll();
        };
        this.grid.modules.on?.('module:loaded', this._onModuleLoaded);
        this.grid.modules.on?.('module:reloaded', this._onModuleReloaded);
        this.grid.modules.on?.('module:unloaded', this._onModuleUnloaded);
        this._attachPartySource();
    }

    destroy() {
        this._confirmationLifetime.abort();
        const input = this.grid.modules.get('core.input');
        if (input?.api && this._toggleHandler) {
            input.api.off('toggleParty', this._toggleHandler);
            this._toggleHandler = null;
        }
        if (this._onModuleLoaded) {
            this.grid.modules.off?.('module:loaded', this._onModuleLoaded);
            this._onModuleLoaded = null;
        }
        if (this._onModuleReloaded) {
            this.grid.modules.off?.('module:reloaded', this._onModuleReloaded);
            this._onModuleReloaded = null;
        }
        if (this._onModuleUnloaded) {
            this.grid.modules.off?.('module:unloaded', this._onModuleUnloaded);
            this._onModuleUnloaded = null;
        }
        this._detachPartySource();

        // The registered-kind disposer detaches placed copies without
        // retracting their persisted anchors and discards desktop copies.
        // Closing every window directly would delete owned placed windows
        // during a routine core.ui reload.
        this._disposeKind?.();
        this._disposeKind = null;
        this._roots.clear();
        document.getElementById('party-window-styles')?.remove();
        this.windowManager = null;
        this.widgetManager = null;
        this.uiApi = null;
    }

    toggle() {
        if (!this.windowManager) return null;
        const desktopWin = this._desktopWindow();
        if (desktopWin) {
            if (desktopWin.minimized) desktopWin.activate();
            else desktopWin.close();
            return desktopWin;
        }
        return this._openDesktopWindow();
    }

    show() {
        const desktopWin = this._desktopWindow();
        if (desktopWin) {
            desktopWin.activate();
            return desktopWin;
        }
        return this._openDesktopWindow();
    }

    hide() {
        const desktopWin = this._desktopWindow();
        if (!desktopWin) return false;
        desktopWin.close();
        return true;
    }

    _desktopWindow() {
        return [...(this.windowManager?.windows || [])].find(
            (win) => win.kind === PARTY_WINDOW_KIND && !win.entityId
        ) || null;
    }

    _openDesktopWindow() {
        const params = {};
        return this.windowManager?.create?.({
            ...this._buildOptions(params),
            x: 72,
            y: 64,
            kind: PARTY_WINDOW_KIND,
            params
        }) || null;
    }

    _buildOptions(params = {}) {
        const root = document.createElement('div');
        root.className = 'party-window__root';
        this._roots.add(root);
        this._render(root);

        return {
            title: 'Party',
            contentPadding: false,
            content: root,
            width: 420,
            height: 560,
            minWidth: 290,
            minHeight: 320,
            resizable: true,
            placeable: true,
            privatePlacement: true,
            params,
            refresh: () => this._render(root),
            onDispose: () => this._roots.delete(root)
        };
    }

    _attachPartySource() {
        const source = this.party;
        this._partyUnavailable = !source;
        if (source === this._partySource) {
            this._renderAll();
            return;
        }
        this._detachPartySource();
        this._partySource = source || null;
        for (const event of PARTY_EVENTS) {
            this._partySource?.on?.(event, this._onPartyUpdate);
        }
        this._partySource?.on?.(PARTY_ACTIVITY_EVENT, this._onPartyActivity);
        this._renderAll();
    }

    _detachPartySource() {
        if (!this._partySource) return;
        for (const event of PARTY_EVENTS) {
            this._partySource.off?.(event, this._onPartyUpdate);
        }
        this._partySource.off?.(PARTY_ACTIVITY_EVENT, this._onPartyActivity);
        this._partySource = null;
    }

    _onPartyUpdate() {
        this._renderAll();
    }

    _onPartyActivity() {
        const party = this._partyManager()?.getParty?.() || null;
        if (!party) {
            this._renderAll();
            return;
        }
        const members = new Map(
            (party.members || []).map((member) => [member.publicKey, member])
        );
        const currentKey = this.users?.api?.getCurrentUser?.()?.publicKey;
        for (const root of this._roots) {
            const rows = [...(root.querySelectorAll?.('.party-window__member') || [])];
            if (rows.length !== members.size || rows.some(
                (row) => !members.has(row.dataset?.publicKey)
            )) {
                this._render(root);
                continue;
            }
            for (const row of rows) {
                this._renderMember(row, members.get(row.dataset.publicKey), currentKey);
            }
        }
    }

    _renderAll() {
        for (const root of this._roots) this._render(root);
    }

    _partyManager() {
        return this._partyUnavailable ? null : this.party;
    }

    _render(root) {
        if (!root) return;
        const previousScroll = root.querySelector?.('.party-window__members')?.scrollTop || 0;
        root.innerHTML = '';

        const manager = this._partyManager();
        const party = manager?.getParty?.() || null;
        const capabilities = manager?.getCapabilities?.() || {
            inParty: !!party,
            isLeader: false,
            canInvite: false,
            canControl: false
        };
        const invites = manager?.getPendingInvites?.() || [];
        const incoming = invites.filter((invite) => invite.direction === 'incoming');
        const outgoing = invites.filter(
            (invite) => invite.direction === 'outgoing' && invite.method !== 'link'
        );

        root.appendChild(this._buildSummary(party, capabilities));

        const body = document.createElement('div');
        body.className = 'party-window__body';
        if (incoming.length) body.appendChild(this._buildInviteInbox(incoming, party));
        if (party) {
            body.appendChild(this._buildControls(party, capabilities));
            body.appendChild(this._buildRoster(party, previousScroll));
            if (outgoing.length) body.appendChild(this._buildOutgoing(outgoing));
        } else {
            body.appendChild(this._buildEmptyState(incoming.length));
        }
        root.appendChild(body);
        root.appendChild(this._buildFooter(party, capabilities, manager));
    }

    _buildSummary(party, capabilities) {
        const summary = document.createElement('section');
        summary.className = 'party-window__summary';

        const icon = document.createElement('div');
        icon.className = `party-window__summary-icon${party ? ' is-active' : ''}`;
        icon.textContent = party ? '◈' : '◇';
        icon.setAttribute?.('aria-hidden', 'true');

        const copy = document.createElement('div');
        copy.className = 'party-window__summary-copy';
        const eyebrow = document.createElement('div');
        eyebrow.className = 'party-window__eyebrow';
        eyebrow.textContent = party ? 'Active party' : 'Party';
        const title = document.createElement('div');
        title.className = 'party-window__summary-title';
        const count = party?.members?.length || 0;
        title.textContent = party
            ? `${count} ${count === 1 ? 'member' : 'members'}`
            : 'Your group, in one place';
        const detail = document.createElement('div');
        detail.className = 'party-window__summary-detail';
        detail.textContent = party
            ? (capabilities.isLeader
                ? 'You are the party leader'
                : `Led by ${this._memberName(party, party.leader)}`)
            : 'Create a party or respond to an invitation below.';
        copy.append(eyebrow, title, detail);

        const state = document.createElement('span');
        state.className = `party-window__state${party ? ' is-online' : ''}`;
        state.textContent = party ? 'Connected' : 'Not joined';

        summary.append(icon, copy, state);
        return summary;
    }

    _buildInviteInbox(invites, activeParty) {
        const section = document.createElement('section');
        section.className = 'party-window__section party-window__inbox';

        const heading = this._sectionHeading(
            'Invitations',
            `${invites.length} ${invites.length === 1 ? 'waiting' : 'waiting'}`
        );
        section.appendChild(heading);

        const list = document.createElement('div');
        list.className = 'party-window__invite-list';
        const anyJoining = invites.some((invite) => invite.accepting === true);
        for (const invite of invites) {
            const card = document.createElement('article');
            card.className = 'party-window__invite';

            const copy = document.createElement('div');
            copy.className = 'party-window__invite-copy';
            const name = document.createElement('div');
            name.className = 'party-window__invite-name';
            name.textContent = invite.from?.name || 'Party invitation';
            const detail = document.createElement('div');
            detail.className = 'party-window__invite-detail';
            const memberCount = Number(invite.memberCount) || 0;
            detail.textContent = memberCount
                ? `Invited you to a party with ${memberCount} ${memberCount === 1 ? 'member' : 'members'}`
                : 'Invited you to join a party';
            copy.append(name, detail);

            const actions = document.createElement('div');
            actions.className = 'party-window__invite-actions';
            const partyConflict = !!activeParty;
            const joining = invite.accepting === true;
            const anotherJoinPending = anyJoining && !joining;
            const retry = !joining && !!invite.acceptError;
            const acceptLabel = joining ? 'Joining…' : (retry ? 'Retry' : 'Accept');
            const acceptTitle = joining
                ? 'Waiting for the party leader to confirm your membership'
                : partyConflict
                    ? (activeParty.id === invite.partyId
                        ? 'You already belong to this party'
                        : 'Leave your current party before accepting this invitation')
                    : anotherJoinPending
                        ? 'Wait for the current party join to finish or cancel it first'
                    : retry
                        ? `Retry joining ${invite.from?.name || 'this party'}`
                        : `Join ${invite.from?.name || 'this party'}`;
            actions.append(
                this._button(acceptLabel, () => this._acceptInvite(invite), {
                    variant: 'primary',
                    disabled: partyConflict || joining || anotherJoinPending,
                    title: acceptTitle
                }),
                this._button('Decline', () => this._declineInvite(invite), {
                    title: joining
                        ? 'Cancel this join request and decline the invitation'
                        : `Decline ${invite.from?.name || 'this'} invitation`
                })
            );
            card.append(copy, actions);
            list.appendChild(card);
        }
        section.appendChild(list);
        return section;
    }

    _buildControls(party, capabilities) {
        const section = document.createElement('section');
        section.className = 'party-window__section';
        section.appendChild(this._sectionHeading('Party controls', 'Shared with every member'));

        const grid = document.createElement('div');
        grid.className = 'party-window__controls';
        const cannotControl = !capabilities.canControl;
        grid.append(
            this._toggleButton({
                label: 'Follow leader',
                description: party.controls?.followLeader
                    ? 'Party follows the leader between spaces'
                    : 'Party stays in its current spaces',
                pressed: party.controls?.followLeader === true,
                disabled: cannotControl,
                title: cannotControl
                    ? 'Only a party controller can change follow behavior'
                    : 'Toggle whether members follow the leader between spaces',
                onClick: () => this._setControl(
                    'follow',
                    party.controls?.followLeader !== true
                )
            }),
            this._toggleButton({
                label: 'Group mute',
                description: party.controls?.groupMute
                    ? 'Party microphones are muted'
                    : 'Party microphones use individual settings',
                pressed: party.controls?.groupMute === true,
                disabled: cannotControl,
                title: cannotControl
                    ? 'Only a party controller can change group mute'
                    : 'Mute or restore microphones for the party',
                onClick: () => this._setControl(
                    'mute',
                    party.controls?.groupMute !== true
                )
            })
        );
        section.appendChild(grid);
        return section;
    }

    _toggleButton({ label, description, pressed, disabled, title, onClick }) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `party-window__toggle${pressed ? ' is-on' : ''}`;
        button.disabled = !!disabled;
        button.title = title;
        button.setAttribute?.('aria-label', title);
        button.setAttribute?.('aria-pressed', String(!!pressed));
        button.onclick = onClick;

        const copy = document.createElement('span');
        copy.className = 'party-window__toggle-copy';
        const name = document.createElement('span');
        name.className = 'party-window__toggle-name';
        name.textContent = label;
        const detail = document.createElement('span');
        detail.className = 'party-window__toggle-detail';
        detail.textContent = description;
        copy.append(name, detail);

        const switchEl = document.createElement('span');
        switchEl.className = 'party-window__switch';
        switchEl.setAttribute?.('aria-hidden', 'true');
        const knob = document.createElement('span');
        knob.className = 'party-window__switch-knob';
        switchEl.appendChild(knob);
        button.append(copy, switchEl);
        return button;
    }

    _buildRoster(party, previousScroll) {
        const section = document.createElement('section');
        section.className = 'party-window__section party-window__roster';
        section.appendChild(this._sectionHeading('Members', 'Live party activity'));

        const list = document.createElement('div');
        list.className = 'party-window__members';
        const currentKey = this.users?.api?.getCurrentUser?.()?.publicKey;
        for (const member of party.members || []) {
            list.appendChild(this._buildMember(member, currentKey));
        }
        if (previousScroll) list.scrollTop = previousScroll;
        section.appendChild(list);
        return section;
    }

    _buildMember(member, currentKey) {
        const row = document.createElement('article');
        this._renderMember(row, member, currentKey);
        return row;
    }

    _renderMember(row, member, currentKey) {
        row.innerHTML = '';
        row.className = `party-window__member${member.online === false ? ' is-offline' : ''}`;
        row.dataset.publicKey = member.publicKey || '';

        const avatar = document.createElement('div');
        avatar.className = 'party-window__avatar';
        avatar.textContent = this._initials(member.name);
        avatar.setAttribute?.('aria-hidden', 'true');

        const copy = document.createElement('div');
        copy.className = 'party-window__member-copy';
        const nameRow = document.createElement('div');
        nameRow.className = 'party-window__member-name-row';
        const name = document.createElement('span');
        name.className = 'party-window__member-name';
        name.textContent = member.name || member.publicKey?.slice(0, 8) || 'Member';
        nameRow.appendChild(name);
        if (member.publicKey === currentKey) nameRow.appendChild(this._badge('You'));
        if (member.role === 'leader') nameRow.appendChild(this._badge('Leader', 'leader'));

        const detail = document.createElement('div');
        detail.className = 'party-window__member-detail';
        const dot = document.createElement('span');
        dot.className = `party-window__presence-dot${
            member.online === false ? ' is-offline' : ''
        }`;
        const status = document.createElement('span');
        status.textContent = member.online === false
            ? 'Offline'
            : this._activityLabel(member.activity) || member.status || 'Online';
        detail.append(dot, status);
        copy.append(nameRow, detail);

        const activity = document.createElement('div');
        activity.className = 'party-window__activity';
        for (const [active, label] of [
            [member.activity?.speaking, 'Speaking'],
            [member.activity?.typing, 'Typing'],
            [member.activity?.streaming, 'Streaming']
        ]) {
            if (active) activity.appendChild(this._badge(label, 'activity'));
        }
        const meter = document.createElement('span');
        meter.className = 'party-window__level';
        const level = Math.max(0, Math.min(1, Number(member.activity?.audioLevel) || 0));
        meter.style.setProperty?.('--party-audio-level', String(level));
        meter.title = `Voice level ${Math.round(level * 100)}%`;
        meter.setAttribute?.('aria-label', meter.title);
        activity.appendChild(meter);

        row.append(avatar, copy, activity);
        return row;
    }

    _buildOutgoing(invites) {
        const section = document.createElement('section');
        section.className = 'party-window__outgoing';
        const label = document.createElement('span');
        label.className = 'party-window__outgoing-label';
        label.textContent = 'Invited';
        section.appendChild(label);
        for (const invite of invites) {
            section.appendChild(this._badge(invite.target?.name || 'Party member'));
        }
        return section;
    }

    _buildEmptyState(inviteCount) {
        const empty = document.createElement('section');
        empty.className = 'party-window__empty';
        const icon = document.createElement('div');
        icon.className = 'party-window__empty-icon';
        setGridIcon(icon, 'sparkles', { size: 28 });
        const title = document.createElement('div');
        title.className = 'party-window__empty-title';
        title.textContent = inviteCount ? 'Choose an invitation above' : 'Start a party';
        const detail = document.createElement('p');
        detail.className = 'party-window__empty-detail';
        detail.textContent = inviteCount
            ? 'Accept to join that group, or create your own after declining it.'
            : 'Keep a group together, see who is active, and coordinate voice and travel.';
        empty.append(icon, title, detail);
        return empty;
    }

    _buildFooter(party, capabilities, manager) {
        const footer = document.createElement('footer');
        footer.className = 'party-window__footer';
        if (!party) {
            footer.appendChild(this._button('Create party', () => this._createParty(manager), {
                variant: 'primary',
                title: 'Create a new party with you as leader'
            }));
            return footer;
        }

        footer.append(
            this._button('Invite', (event) => this._showInviteMenu(event?.currentTarget), {
                variant: 'primary',
                disabled: !capabilities.canInvite,
                title: capabilities.canInvite
                    ? 'Invite a connected friend or nearby peer'
                    : 'Only permitted party members can send invitations'
            }),
            this._button(
                capabilities.isLeader ? 'Dissolve party' : 'Leave party',
                () => this._leaveParty(capabilities),
                {
                    variant: 'danger',
                    title: capabilities.isLeader
                        ? 'Leave and end this party for everyone'
                        : 'Leave this party'
                }
            )
        );
        return footer;
    }

    _sectionHeading(titleText, detailText) {
        const heading = document.createElement('div');
        heading.className = 'party-window__section-heading';
        const title = document.createElement('h2');
        title.className = 'party-window__section-title';
        title.textContent = titleText;
        const detail = document.createElement('span');
        detail.className = 'party-window__section-detail';
        detail.textContent = detailText;
        heading.append(title, detail);
        return heading;
    }

    _badge(label, tone = '') {
        const badge = document.createElement('span');
        badge.className = `party-window__badge${tone ? ` is-${tone}` : ''}`;
        badge.textContent = label;
        return badge;
    }

    _button(label, handler, {
        variant = '',
        disabled = false,
        title = label
    } = {}) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `party-window__button${variant ? ` is-${variant}` : ''}`;
        button.textContent = label;
        button.disabled = !!disabled;
        button.title = title;
        button.setAttribute?.('aria-label', title);
        button.onclick = handler;
        return button;
    }

    async _createParty(manager = this.party) {
        const created = manager?.createParty?.();
        if (created) {
            this._notify('Party created', 2000);
        } else {
            this._notify('A profile identity is required to create a party', 3000);
        }
        this._renderAll();
    }

    async _acceptInvite(invite) {
        const accepted = await this.party?.acceptInvite?.(invite.token);
        if (accepted) this._notify(`Joined ${invite.from?.name || 'the party'}`, 2200);
        this._renderAll();
    }

    async _declineInvite(invite) {
        const declined = await this.party?.declineInvite?.(invite.token);
        if (declined) this._notify('Party invitation declined', 1800);
        this._renderAll();
    }

    async _leaveParty(capabilities) {
        const partyId = this.party?.getParty?.()?.id;
        const prompt = capabilities.isLeader
            ? 'Leave and dissolve this party for every member?'
            : 'Leave this party?';
        if (!await this._confirm(prompt, capabilities.isLeader ? 'Dissolve party' : 'Leave party')) return;
        if (this.party?.getParty?.()?.id !== partyId ||
            this.party?.getCapabilities?.().isLeader !== capabilities.isLeader) {
            this._notify('The party changed. Review the action again.', 3000);
            return;
        }
        if (this.party?.leaveParty?.('left')) {
            this._notify(capabilities.isLeader ? 'Party dissolved' : 'You left the party', 2200);
        }
        this._renderAll();
    }

    _setControl(control, enabled) {
        const changed = control === 'follow'
            ? this.party?.setFollowLeader?.(enabled)
            : this.party?.setGroupMute?.(enabled);
        if (!changed) this._notify('You cannot change that party control', 2200);
        this._renderAll();
    }

    _showInviteMenu(anchor) {
        const targets = this.party?.getInviteTargets?.() || [];
        if (!targets.length) {
            this._notify('No connected people are available to invite', 2500);
            return;
        }

        const items = targets.map((target) => ({
            label: target.name,
            icon: target.isFriend ? 'grid:users' : 'grid:profile',
            action: () => { void this._inviteTarget(target); }
        }));
        const rect = anchor?.getBoundingClientRect?.() || { left: 100, top: 100, height: 0 };
        this.uiApi?.showContextMenu?.(
            rect.left,
            rect.top + rect.height + 4,
            items,
            { source: 'party', partyId: this.party?.getParty?.()?.id }
        );
    }

    async _inviteTarget(target) {
        const sent = await this.party?.inviteUser?.(target.publicKey);
        if (sent) this._notify(`Invited ${target.name}`, 2200);
        this._renderAll();
    }

    _memberName(party, publicKey) {
        return party?.members?.find((member) => member.publicKey === publicKey)?.name
            || publicKey?.slice(0, 8)
            || 'party leader';
    }

    _activityLabel(activity = {}) {
        if (activity.speaking) return 'Speaking';
        if (activity.streaming) return 'Streaming';
        if (activity.typing) return 'Typing';
        return '';
    }

    _initials(name) {
        const words = String(name || '?').trim().split(/\s+/).filter(Boolean);
        return words.slice(0, 2).map((word) => word[0]?.toUpperCase()).join('') || '?';
    }

    _notify(text, duration) {
        this.uiApi?.showNotification?.(text, duration);
    }

    async _confirm(message, confirmLabel = 'Leave party') {
        const signal = this._confirmationLifetime.signal;
        const confirmed = await this.grid.modules.get('core.ui')?.api?.confirm?.({
            title: `${confirmLabel}?`, message, signal, confirmLabel
        });
        return confirmed === true && !signal.aborted;
    }

    _injectStyles() {
        if (document.getElementById('party-window-styles')) return;
        const style = document.createElement('style');
        style.id = 'party-window-styles';
        style.textContent = `
            .grid-window-body:has(> .party-window__root) {
                overflow: hidden !important;
            }

            .party-window__root {
                --party-accent: #8b7cff;
                --party-accent-bright: #b8afff;
                --party-positive: #5ee6a8;
                --party-danger: #ff7185;
                container-type: inline-size;
                display: flex;
                flex-direction: column;
                height: 100%;
                min-height: 0;
                overflow: hidden;
                color: #eef0ff;
                background:
                    radial-gradient(circle at 15% -15%, rgba(108, 92, 231, 0.20), transparent 38%),
                    linear-gradient(180deg, rgba(24, 24, 39, 0.98), rgba(16, 16, 27, 0.98));
            }

            .party-window__summary {
                display: grid;
                grid-template-columns: auto minmax(0, 1fr) auto;
                align-items: center;
                gap: 11px;
                flex: 0 0 auto;
                padding: 15px 16px 13px;
                border-bottom: 1px solid rgba(255,255,255,0.075);
            }

            .party-window__summary-icon {
                display: grid;
                place-items: center;
                width: 38px;
                height: 38px;
                border: 1px solid rgba(255,255,255,0.10);
                border-radius: 12px;
                color: rgba(255,255,255,0.54);
                background: rgba(255,255,255,0.045);
                font-size: 20px;
            }

            .party-window__summary-icon.is-active {
                color: var(--party-accent-bright);
                border-color: rgba(139,124,255,0.34);
                background: rgba(139,124,255,0.14);
                box-shadow: inset 0 0 20px rgba(139,124,255,0.08);
            }

            .party-window__summary-copy { min-width: 0; }
            .party-window__eyebrow {
                color: rgba(223,225,245,0.48);
                font-size: 9px;
                font-weight: 750;
                letter-spacing: 0.12em;
                text-transform: uppercase;
            }
            .party-window__summary-title {
                margin-top: 2px;
                overflow: hidden;
                color: #fff;
                font-size: 15px;
                font-weight: 720;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .party-window__summary-detail {
                margin-top: 2px;
                overflow: hidden;
                color: rgba(225,227,246,0.58);
                font-size: 10px;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .party-window__state {
                padding: 4px 7px;
                border: 1px solid rgba(255,255,255,0.10);
                border-radius: 999px;
                color: rgba(225,227,246,0.54);
                background: rgba(255,255,255,0.035);
                font-size: 9px;
                font-weight: 700;
                letter-spacing: 0.04em;
                white-space: nowrap;
            }
            .party-window__state.is-online {
                color: #93f3c5;
                border-color: rgba(94,230,168,0.28);
                background: rgba(94,230,168,0.095);
            }

            .party-window__body {
                display: flex;
                flex: 1 1 auto;
                flex-direction: column;
                gap: 10px;
                min-height: 0;
                overflow-x: hidden;
                overflow-y: auto;
                overscroll-behavior: contain;
                padding: 12px 14px;
            }

            .party-window__section {
                flex: 0 0 auto;
                min-width: 0;
            }
            .party-window__section-heading {
                display: flex;
                align-items: baseline;
                justify-content: space-between;
                gap: 10px;
                margin-bottom: 7px;
            }
            .party-window__section-title {
                margin: 0;
                color: rgba(247,248,255,0.88);
                font-size: 10px;
                font-weight: 750;
                letter-spacing: 0.08em;
                text-transform: uppercase;
            }
            .party-window__section-detail {
                overflow: hidden;
                color: rgba(222,224,243,0.38);
                font-size: 9px;
                text-overflow: ellipsis;
                white-space: nowrap;
            }

            .party-window__inbox {
                max-height: 148px;
            }
            .party-window__invite-list {
                display: flex;
                flex-direction: column;
                gap: 6px;
                max-height: 118px;
                overflow: auto;
                padding-right: 2px;
            }
            .party-window__invite {
                display: grid;
                grid-template-columns: minmax(0, 1fr) auto;
                align-items: center;
                gap: 8px;
                padding: 9px 10px;
                border: 1px solid rgba(139,124,255,0.24);
                border-radius: 10px;
                background: rgba(139,124,255,0.085);
            }
            .party-window__invite-copy { min-width: 0; }
            .party-window__invite-name {
                overflow: hidden;
                color: #fff;
                font-size: 11px;
                font-weight: 680;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .party-window__invite-detail {
                margin-top: 2px;
                color: rgba(229,230,247,0.52);
                font-size: 9px;
            }
            .party-window__invite-actions {
                display: flex;
                gap: 5px;
            }

            .party-window__controls {
                display: grid;
                grid-template-columns: repeat(2, minmax(0, 1fr));
                gap: 7px;
            }
            .party-window__toggle {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 7px;
                min-width: 0;
                padding: 9px 10px;
                border: 1px solid rgba(255,255,255,0.075);
                border-radius: 10px;
                color: inherit;
                text-align: left;
                background: rgba(255,255,255,0.032);
                cursor: pointer;
                transition: border-color 120ms ease, background 120ms ease;
            }
            .party-window__toggle:hover:not(:disabled) {
                border-color: rgba(139,124,255,0.32);
                background: rgba(139,124,255,0.075);
            }
            .party-window__toggle:focus-visible,
            .party-window__button:focus-visible {
                outline: 2px solid rgba(184,175,255,0.82);
                outline-offset: 2px;
            }
            .party-window__toggle:disabled,
            .party-window__button:disabled {
                cursor: not-allowed;
                opacity: 0.42;
            }
            .party-window__toggle-copy {
                display: flex;
                min-width: 0;
                flex-direction: column;
                gap: 2px;
            }
            .party-window__toggle-name {
                color: rgba(250,250,255,0.90);
                font-size: 10px;
                font-weight: 670;
            }
            .party-window__toggle-detail {
                overflow: hidden;
                color: rgba(224,226,244,0.42);
                font-size: 8px;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .party-window__switch {
                position: relative;
                width: 26px;
                height: 15px;
                flex: 0 0 auto;
                border-radius: 999px;
                background: rgba(255,255,255,0.12);
                transition: background 120ms ease;
            }
            .party-window__switch-knob {
                position: absolute;
                top: 2px;
                left: 2px;
                width: 11px;
                height: 11px;
                border-radius: 50%;
                background: rgba(255,255,255,0.68);
                transition: transform 120ms ease, background 120ms ease;
            }
            .party-window__toggle.is-on .party-window__switch {
                background: rgba(139,124,255,0.72);
            }
            .party-window__toggle.is-on .party-window__switch-knob {
                background: #fff;
                transform: translateX(11px);
            }

            .party-window__roster {
                display: flex;
                flex: 1 1 auto;
                flex-direction: column;
                min-height: 84px;
                overflow: hidden;
            }
            .party-window__members {
                display: flex;
                flex: 1 1 auto;
                flex-direction: column;
                gap: 6px;
                min-height: 0;
                overflow-y: auto;
                padding-right: 2px;
            }
            .party-window__member {
                display: grid;
                grid-template-columns: auto minmax(0, 1fr) auto;
                align-items: center;
                gap: 9px;
                flex: 0 0 auto;
                padding: 9px 10px;
                border: 1px solid rgba(255,255,255,0.065);
                border-radius: 11px;
                background: rgba(255,255,255,0.028);
            }
            .party-window__member.is-offline { opacity: 0.55; }
            .party-window__avatar {
                display: grid;
                place-items: center;
                width: 30px;
                height: 30px;
                border: 1px solid rgba(139,124,255,0.26);
                border-radius: 10px;
                color: #cbc5ff;
                background: rgba(139,124,255,0.10);
                font-size: 9px;
                font-weight: 760;
                letter-spacing: 0.02em;
            }
            .party-window__member-copy { min-width: 0; }
            .party-window__member-name-row {
                display: flex;
                align-items: center;
                gap: 5px;
                min-width: 0;
            }
            .party-window__member-name {
                overflow: hidden;
                color: rgba(252,252,255,0.94);
                font-size: 11px;
                font-weight: 680;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .party-window__member-detail {
                display: flex;
                align-items: center;
                gap: 5px;
                margin-top: 3px;
                color: rgba(222,224,243,0.48);
                font-size: 9px;
            }
            .party-window__presence-dot {
                width: 5px;
                height: 5px;
                border-radius: 50%;
                background: var(--party-positive);
                box-shadow: 0 0 6px rgba(94,230,168,0.56);
            }
            .party-window__presence-dot.is-offline {
                background: rgba(222,224,243,0.34);
                box-shadow: none;
            }
            .party-window__activity {
                display: flex;
                align-items: center;
                justify-content: flex-end;
                gap: 5px;
                min-width: 52px;
            }
            .party-window__badge {
                display: inline-flex;
                max-width: 110px;
                overflow: hidden;
                padding: 2px 5px;
                border: 1px solid rgba(255,255,255,0.08);
                border-radius: 999px;
                color: rgba(225,227,244,0.50);
                background: rgba(255,255,255,0.035);
                font-size: 8px;
                line-height: 1.2;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .party-window__badge.is-leader {
                color: #d0caff;
                border-color: rgba(139,124,255,0.25);
                background: rgba(139,124,255,0.09);
            }
            .party-window__badge.is-activity {
                color: #8ef0c1;
                border-color: rgba(94,230,168,0.22);
                background: rgba(94,230,168,0.075);
            }
            .party-window__level {
                position: relative;
                width: 30px;
                height: 3px;
                overflow: hidden;
                border-radius: 999px;
                background: rgba(255,255,255,0.08);
            }
            .party-window__level::after {
                position: absolute;
                inset: 0 auto 0 0;
                width: calc(var(--party-audio-level, 0) * 100%);
                border-radius: inherit;
                background: linear-gradient(90deg, #5ee6a8, #8b7cff);
                content: '';
                transition: width 100ms linear;
            }

            .party-window__outgoing {
                display: flex;
                align-items: center;
                gap: 5px;
                flex: 0 0 auto;
                min-height: 18px;
                overflow-x: auto;
            }
            .party-window__outgoing-label {
                color: rgba(223,225,244,0.38);
                font-size: 8px;
                font-weight: 720;
                letter-spacing: 0.07em;
                text-transform: uppercase;
            }

            .party-window__empty {
                display: flex;
                flex: 1 1 auto;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                min-height: 140px;
                padding: 18px;
                text-align: center;
            }
            .party-window__empty-icon {
                display: grid;
                place-items: center;
                width: 48px;
                height: 48px;
                margin-bottom: 10px;
                border: 1px solid rgba(139,124,255,0.24);
                border-radius: 16px;
                color: var(--party-accent-bright);
                background: rgba(139,124,255,0.085);
                font-size: 19px;
            }
            .party-window__empty-title {
                color: #fff;
                font-size: 14px;
                font-weight: 720;
            }
            .party-window__empty-detail {
                max-width: 280px;
                margin: 5px 0 13px;
                color: rgba(224,226,245,0.50);
                font-size: 10px;
                line-height: 1.45;
            }

            .party-window__footer {
                display: grid;
                grid-template-columns: repeat(2, minmax(0, 1fr));
                gap: 7px;
                flex: 0 0 auto;
                padding: 10px 14px 12px;
                border-top: 1px solid rgba(255,255,255,0.075);
                background: rgba(12,12,21,0.48);
                backdrop-filter: blur(10px);
            }
            .party-window__footer > :only-child { grid-column: 1 / -1; }
            .party-window__button {
                min-width: 0;
                min-height: 30px;
                padding: 7px 10px;
                border: 1px solid rgba(255,255,255,0.095);
                border-radius: 8px;
                color: rgba(245,246,255,0.84);
                background: rgba(255,255,255,0.045);
                font: inherit;
                font-size: 10px;
                font-weight: 680;
                cursor: pointer;
                transition: border-color 120ms ease, background 120ms ease, transform 80ms ease;
            }
            .party-window__button:hover:not(:disabled) {
                border-color: rgba(139,124,255,0.36);
                background: rgba(139,124,255,0.10);
            }
            .party-window__button:active:not(:disabled) { transform: translateY(1px); }
            .party-window__button.is-primary {
                color: #fff;
                border-color: rgba(139,124,255,0.52);
                background: linear-gradient(180deg, rgba(139,124,255,0.56), rgba(105,91,217,0.48));
                box-shadow: inset 0 1px rgba(255,255,255,0.10);
            }
            .party-window__button.is-primary:hover:not(:disabled) {
                border-color: rgba(184,175,255,0.72);
                background: linear-gradient(180deg, rgba(151,138,255,0.68), rgba(112,98,226,0.56));
            }
            .party-window__button.is-danger {
                color: #ff9cab;
                border-color: rgba(255,113,133,0.20);
                background: rgba(255,113,133,0.055);
            }
            .party-window__button.is-danger:hover:not(:disabled) {
                border-color: rgba(255,113,133,0.38);
                background: rgba(255,113,133,0.12);
            }

            @container (max-width: 350px) {
                .party-window__summary {
                    grid-template-columns: auto minmax(0, 1fr);
                    padding-inline: 12px;
                }
                .party-window__state { display: none; }
                .party-window__body { padding-inline: 10px; }
                .party-window__controls { grid-template-columns: 1fr; }
                .party-window__invite {
                    grid-template-columns: 1fr;
                }
                .party-window__invite-actions {
                    display: grid;
                    grid-template-columns: repeat(2, minmax(0, 1fr));
                }
                .party-window__member {
                    grid-template-columns: auto minmax(0, 1fr);
                }
                .party-window__activity {
                    grid-column: 2;
                    justify-content: flex-start;
                }
                .party-window__footer {
                    grid-template-columns: 1fr;
                    padding-inline: 10px;
                }
                .party-window__footer > :only-child { grid-column: auto; }
            }
        `;
        document.head.appendChild(style);
    }
}
