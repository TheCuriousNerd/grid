// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    NETWORK_DIAGNOSTICS_STYLES,
    NetworkDiagnosticsWindow,
    buildDiagnosticsReport, redactedDiagnostics,
    formatTimeAgo
} from './NetworkDiagnosticsWindow.js';
import {
    formatFingerprint,
    formatOwnerKey,
    looksPrivateLiteral,
    parsePairingInvite
} from '../network/PublicServerTrust.js';

/**
 * NetworkPanel - all DOM/UI for the network module: the network window
 * (N key), the connection status widget, and the diagnostics window.
 *
 * Both windows go through the shared WindowManager (kinds 'network' and
 * 'network-diagnostics'), so they get the standard chrome, can be placed
 * into 3D space, and are rebuilt after reload. Live data (status, peers,
 * metrics) is re-rendered into every open copy — desktop and
 * placed-in-world — via document-wide class queries, mirroring ObjectsMenu.
 *
 * The diagnostics window's own six-pane rendering lives in
 * ui/NetworkDiagnosticsWindow.js; this class owns its registration, its
 * shared stylesheet, and the export/report actions it shares with the
 * status widget.
 *
 * Pure presentation: state and logic live in NetworkManager (`this.net`),
 * which calls back into this class via thin delegation stubs.
 */
const NETWORK_STATUS_WIDGET_KIND = 'core.network:status';
const NETWORK_STATUS_WIDGET_ID = 'core.network:status';

export class NetworkPanel {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get ui() { return this.grid.modules.get('core.ui'); }
    get windowManager() { return this.ui?.windowManager; }
    get widgetManager() { return this.ui?.widgetManager; }
    get statusWidget() { return this.widgetManager?.get(NETWORK_STATUS_WIDGET_ID); }

    constructor(networkManager) {
        this.net = networkManager;
        this.grid = networkManager.grid;
        this.diagnostics = new NetworkDiagnosticsWindow(this);
        this._tabInstance = 0;
    }

    init() {

        this.injectStyles();
        this.createStatusWidget();
        this._applyWidgetSetting();

        this._disposeNetworkKind = this.windowManager?.registerKind?.(
            'network',
            () => this._buildNetworkOptions()
        );
        this._disposeDiagnosticsKind = this.windowManager?.registerKind?.(
            'network-diagnostics',
            (params) => this._buildDiagnosticsOptions(params)
        );

        const input = this.grid.modules.get('core.input');
        if (input?.api) {
            input.api.bind('KeyN', 'toggleNetworkPanel');
            this._toggleHandler = () => this.toggle();
            input.api.on('toggleNetworkPanel', this._toggleHandler);
        }
    }

    destroy() {
        const input = this.grid.modules.get('core.input');
        if (input?.api && this._toggleHandler) {
            input.api.off('toggleNetworkPanel', this._toggleHandler);
            this._toggleHandler = null;
        }
        this.diagnostics.destroy();
        this.widgetManager?.unregisterKind(NETWORK_STATUS_WIDGET_KIND);
        document.getElementById('grid-network-styles')?.remove();
        // The kind disposers discard desktop copies and detach placed copies
        // without retracting their persisted core:window anchors. Calling
        // win.close() here would delete an owned placed window during a
        // routine core.network reload.
        this._disposeDiagnosticsKind?.();
        this._disposeDiagnosticsKind = null;
        this._disposeNetworkKind?.();
        this._disposeNetworkKind = null;
    }

    // --- Network window (N key) ---

    toggle() {
        if (!this.windowManager) return;

        // N toggles the desktop copy only; copies placed into 3D space
        // (entityId set) stay parked in the world.
        const desktopWin = [...this.windowManager.windows].find(
            (w) => w.kind === 'network' && !w.entityId
        );
        if (desktopWin) {
            if (desktopWin.minimized) desktopWin.activate();
            else desktopWin.close();
            return;
        }

        this.windowManager.create({
            ...this._buildNetworkOptions(),
            x: 24,
            y: 24,
            kind: 'network',
            params: {}
        });
    }

    // Window-kind builder: returns create() options with live content.
    _buildNetworkOptions() {
        const content = document.createElement('div');
        content.className = 'gn-net-root';

        const instance = ++this._tabInstance;
        const tabs = document.createElement('div');
        tabs.className = 'gn-tabs';
        tabs.setAttribute('role', 'tablist');
        tabs.setAttribute('aria-label', 'Network views');

        const statusTab = document.createElement('button');
        statusTab.type = 'button';
        statusTab.className = 'gn-tab active';
        statusTab.textContent = 'Status';
        statusTab.id = `gn-status-tab-${instance}`;
        statusTab.setAttribute('role', 'tab');
        statusTab.setAttribute('aria-selected', 'true');
        statusTab.setAttribute('tabindex', '0');

        const connectionsTab = document.createElement('button');
        connectionsTab.type = 'button';
        connectionsTab.className = 'gn-tab';
        connectionsTab.textContent = 'Connections';
        connectionsTab.id = `gn-connections-tab-${instance}`;
        connectionsTab.setAttribute('role', 'tab');
        connectionsTab.setAttribute('aria-selected', 'false');
        connectionsTab.setAttribute('tabindex', '-1');

        const directoryTab = document.createElement('button');
        directoryTab.type = 'button';
        directoryTab.className = 'gn-tab';
        directoryTab.textContent = 'Directory';
        directoryTab.title = 'Directory is coming soon';
        directoryTab.disabled = true;
        directoryTab.setAttribute('role', 'tab');
        directoryTab.setAttribute('aria-selected', 'false');
        directoryTab.setAttribute('aria-disabled', 'true');
        directoryTab.setAttribute('tabindex', '-1');
        tabs.append(statusTab, connectionsTab, directoryTab);
        content.appendChild(tabs);

        const statusPanel = document.createElement('div');
        statusPanel.className = 'gn-tab-panel gn-status-panel';
        statusPanel.id = `gn-status-panel-${instance}`;
        statusPanel.setAttribute('role', 'tabpanel');
        statusPanel.setAttribute('aria-labelledby', statusTab.id);
        statusPanel.hidden = false;
        statusTab.setAttribute('aria-controls', statusPanel.id);

        // Keep connection state and discoverability visible while the peer
        // roster scrolls. This also gives a resized window one clear scroll
        // region instead of three competing nested ones.
        const overview = document.createElement('div');
        overview.className = 'gn-overview';

        // Connection status + metrics
        const status = document.createElement('div');
        status.className = 'gn-conn-status';
        overview.appendChild(status);
        this._renderStatusInto(status);

        // Discoverable toggle
        const toggleRow = document.createElement('div');
        toggleRow.className = 'gn-toggle-row';
        const toggleCopy = document.createElement('div');
        toggleCopy.className = 'gn-toggle-copy';
        const toggleTitle = document.createElement('span');
        toggleTitle.className = 'gn-toggle-title';
        toggleTitle.textContent = 'Discoverable';
        const toggleDescription = document.createElement('span');
        toggleDescription.className = 'gn-toggle-description';
        toggleDescription.textContent = 'Let local peers find you. Direct server links are separate.';
        toggleCopy.append(toggleTitle, toggleDescription);

        const toggleLabel = document.createElement('label');
        toggleLabel.className = 'gn-toggle';
        toggleLabel.title = 'Allow nearby peers to discover this device';
        const toggle = document.createElement('input');
        toggle.type = 'checkbox';
        toggle.className = 'gn-discoverable-input';
        toggle.checked = Boolean(this.net.discoverable);
        toggle.setAttribute('aria-label', 'Make this device discoverable to nearby peers');
        const toggleSlider = document.createElement('span');
        toggleSlider.className = 'gn-toggle-slider';
        toggleSlider.setAttribute('aria-hidden', 'true');
        toggleLabel.append(toggle, toggleSlider);
        toggleRow.append(toggleCopy, toggleLabel);

        toggle.onchange = async () => {
            await this.net.setDiscoverable(toggle.checked);
            // Keep every open copy's toggle in sync
            document.querySelectorAll('.gn-discoverable-input').forEach((el) => {
                el.checked = this.net.discoverable;
            });
            // The empty nearby-roster copy explains the current discoverability
            // state, so refresh every open window after the async change settles.
            this.renderPeerList();
        };
        overview.appendChild(toggleRow);
        statusPanel.appendChild(overview);

        const roster = document.createElement('div');
        roster.className = 'gn-roster-scroll';

        // Nearby peers
        const nearbySection = this._buildRosterSection(
            'gn-nearby-section',
            'Nearby peers',
            'Discoverable peers on your local network'
        );
        const peerList = document.createElement('div');
        peerList.className = 'gn-peer-list gn-nearby-list';
        peerList.setAttribute('role', 'list');
        nearbySection.appendChild(peerList);
        this._renderPeerListInto(peerList);
        roster.appendChild(nearbySection);

        // Recent connections stay framed even while empty so their relationship
        // to the nearby roster remains clear and the layout does not jump.
        const recentSection = document.createElement('div');
        recentSection.className = 'gn-roster-section gn-recent-section';
        roster.appendChild(recentSection);
        this._renderRecentInto(recentSection);
        statusPanel.appendChild(roster);

        // Footer actions
        const footer = document.createElement('div');
        footer.className = 'gn-footer-row';

        const action = (label, title, onClick, { primary = false } = {}) => {
            const el = document.createElement('button');
            el.type = 'button';
            el.className = `gn-action-button${primary ? ' primary' : ''}`;
            el.textContent = label;
            el.title = title;
            el.setAttribute('aria-label', title);
            el.onclick = onClick;
            footer.appendChild(el);
        };
        action('Retry', 'Retry the network connection', () => this.net.retryConnection(), {
            primary: true
        });
        action('Diagnostics', 'Open network diagnostics', () => this.toggleDiagnostics(true));
        action('Friends', 'Open the Friends window', () => this.toggleFriends());
        action('Party', 'Open the Party window', () => this.toggleParty());

        statusPanel.appendChild(footer);

        const connectionsPanel = this._buildConnectionsPanel(instance);
        connectionsPanel.id = `gn-connections-panel-${instance}`;
        connectionsPanel.setAttribute('role', 'tabpanel');
        connectionsPanel.setAttribute('aria-labelledby', connectionsTab.id);
        connectionsPanel.hidden = true;
        connectionsTab.setAttribute('aria-controls', connectionsPanel.id);
        content.append(statusPanel, connectionsPanel);

        const selectTab = (selected) => {
            const showStatus = selected === 'status';
            statusTab.className = `gn-tab${showStatus ? ' active' : ''}`;
            connectionsTab.className = `gn-tab${showStatus ? '' : ' active'}`;
            statusTab.setAttribute('aria-selected', String(showStatus));
            connectionsTab.setAttribute('aria-selected', String(!showStatus));
            statusTab.setAttribute('tabindex', showStatus ? '0' : '-1');
            connectionsTab.setAttribute('tabindex', showStatus ? '-1' : '0');
            statusPanel.hidden = !showStatus;
            connectionsPanel.hidden = showStatus;
        };
        statusTab.onclick = () => selectTab('status');
        connectionsTab.onclick = () => {
            selectTab('connections');
            void this.net.refreshServerConnections?.();
            connectionsPanel.querySelector('.gn-direct-address')?.focus?.();
        };
        const tabButtons = [statusTab, connectionsTab];
        for (const tab of tabButtons) {
            tab.onkeydown = (event) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                const index = tabButtons.indexOf(tab);
                const next = event.key === 'Home' ? 0
                    : event.key === 'End' ? tabButtons.length - 1
                    : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabButtons.length)
                        % tabButtons.length;
                tabButtons[next]?.click();
                tabButtons[next]?.focus();
            };
        }

        return {
            title: 'Network',
            content,
            width: 400,
            height: 520,
            minWidth: 300,
            minHeight: 360,
            resizable: true
        };
    }

    _buildConnectionsPanel(instance) {
        const panel = document.createElement('div');
        panel.className = 'gn-tab-panel gn-connections-panel';

        const card = document.createElement('section');
        card.className = 'gn-direct-card';

        const heading = document.createElement('div');
        heading.className = 'gn-direct-heading';
        heading.textContent = 'Direct connection';
        const description = document.createElement('p');
        description.className = 'gn-direct-description';
        description.textContent = 'Connect this Grid directly to a peer that local discovery cannot see.';

        const form = document.createElement('form');
        form.className = 'gn-direct-form';
        const label = document.createElement('label');
        label.className = 'gn-direct-label';
        label.textContent = 'IP address or hostname';

        const controls = document.createElement('div');
        controls.className = 'gn-direct-controls';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'gn-direct-address';
        input.id = `gn-direct-address-${instance}`;
        input.placeholder = 'grid.example.com:4312';
        input.autocomplete = 'off';
        input.spellcheck = false;
        input.setAttribute('inputmode', 'url');
        input.setAttribute('aria-describedby', `gn-direct-help-${instance}`);
        label.setAttribute('for', input.id);

        const connect = document.createElement('button');
        connect.type = 'submit';
        connect.className = 'gn-action-button primary gn-direct-connect';
        connect.textContent = 'Connect';
        controls.append(input, connect);

        const help = document.createElement('div');
        help.id = `gn-direct-help-${instance}`;
        help.className = 'gn-direct-help';
        help.textContent = 'A LAN or Tailscale IP connects locally. A hostname or public IP connects over '
            + 'TLS and must prove who owns that server. Add :port if needed; for IPv6, use [address]:port.';
        const result = document.createElement('div');
        result.className = 'gn-direct-result';
        result.setAttribute('role', 'status');
        result.setAttribute('aria-live', 'polite');
        // Where a verified-but-unrecognized server's identity and the
        // Connect/Cancel choice appear. Empty (and hidden) until a handshake
        // actually produces something to confirm.
        const confirmation = document.createElement('div');
        confirmation.className = 'gn-server-confirm';
        confirmation.hidden = true;

        form.append(label, controls, help, result, confirmation);
        form.onsubmit = async (event) => {
            event?.preventDefault?.();
            const raw = String(input.value || '').trim();
            if (!raw) {
                this._setDirectConnectionResult(result, 'Enter a peer IP address or hostname.', 'error');
                input.focus?.();
                return;
            }

            this._clearServerConfirmation(confirmation);
            const invite = parsePairingInvite(raw);
            const address = invite ? invite.address : raw;
            const busy = (on) => {
                connect.disabled = on;
                input.disabled = on;
                connect.textContent = on ? 'Connecting…' : 'Connect';
            };

            busy(true);
            this._setDirectConnectionResult(result, `Connecting to ${address}…`, 'pending');
            try {
                // A private literal keeps the existing plaintext LAN/Tailscale
                // path; anything else is an Internet endpoint and must go
                // through the authenticated TLS handshake.
                if (!invite && looksPrivateLiteral(address) && this.net.connectDirectPeer) {
                    const connected = await this.net.connectDirectPeer(address);
                    this._setDirectConnectionResult(
                        result, `Connected to ${connected?.target || address}.`, 'success');
                    return;
                }
                if (!this.net.connectPublicPeer) {
                    throw new Error('This Grid cannot connect to public servers.');
                }
                const attempt = await this.net.connectPublicPeer(address, {
                    inviteToken: invite?.token || null,
                    fingerprint: invite?.fingerprint || null
                });
                this._presentPublicConnection(attempt, { result, confirmation, address, input });
            } catch (error) {
                this._setDirectConnectionResult(
                    result,
                    error?.message || 'Could not connect to that peer.',
                    'error'
                );
            } finally {
                busy(false);
            }
        };

        card.append(heading, description, form);
        panel.appendChild(card);

        const links = this._connectionSection('Server connections',
            'Links shared by profiles on this machine. Disconnect pauses a link until you connect again or restart Grid.', 'gn-server-links');
        const refresh = document.createElement('button');
        refresh.type = 'button';
        refresh.className = 'gn-ping-btn gn-connections-refresh';
        refresh.textContent = 'Refresh';
        refresh.onclick = async () => {
            refresh.disabled = true;
            try { await this.net.refreshServerConnections?.(); }
            finally { refresh.disabled = false; }
        };
        links.querySelector('.gn-section-heading').appendChild(refresh);
        panel.appendChild(links);
        this._renderServerConnectionsInto(links.querySelector('.gn-peer-list'));

        const saved = this._connectionSection('Saved servers',
            'Save addresses for this profile. Public servers still need identity verification when you connect.', 'gn-saved-servers');
        const saveForm = document.createElement('form');
        saveForm.className = 'gn-saved-form';
        const savedAddress = document.createElement('input');
        savedAddress.className = 'gn-direct-address gn-saved-address';
        savedAddress.placeholder = 'IP address or hostname:port';
        savedAddress.setAttribute('aria-label', 'Server address to save');
        savedAddress.autocomplete = 'off';
        savedAddress.spellcheck = false;
        const savedName = document.createElement('input');
        savedName.className = 'gn-direct-address gn-saved-name';
        savedName.placeholder = 'Name (optional)';
        savedName.setAttribute('aria-label', 'Saved server name');
        savedName.maxLength = 80;
        const add = document.createElement('button');
        add.type = 'submit';
        add.className = 'gn-action-button gn-saved-add';
        add.textContent = 'Add saved server';
        const saveResult = document.createElement('div');
        saveResult.className = 'gn-direct-result';
        saveResult.setAttribute('role', 'status');
        saveForm.append(savedAddress, savedName, add, saveResult);
        saveForm.onsubmit = event => {
            event?.preventDefault?.();
            try {
                const server = this.net.saveServer(savedAddress.value, savedName.value);
                this._setDirectConnectionResult(saveResult, `Saved ${server.name || server.address}.`, 'success');
                savedAddress.value = ''; savedName.value = '';
            } catch (error) { this._setDirectConnectionResult(saveResult, error.message, 'error'); }
        };
        saved.appendChild(saveForm);
        panel.appendChild(saved);
        this._renderSavedServersInto(saved.querySelector('.gn-peer-list'));

        const trusted = document.createElement('section');
        trusted.className = 'gn-roster-section gn-trusted-section';
        const trustedHeading = document.createElement('div');
        trustedHeading.className = 'gn-section-heading';
        const trustedCopy = document.createElement('div');
        trustedCopy.className = 'gn-section-copy';
        const trustedLabel = document.createElement('div');
        trustedLabel.className = 'gn-section-label';
        trustedLabel.textContent = 'Trusted public servers';
        const trustedDescription = document.createElement('div');
        trustedDescription.className = 'gn-section-description';
        trustedDescription.textContent = 'Servers trusted by this Grid installation, shared by every local profile and remembered by identity.';
        trustedCopy.append(trustedLabel, trustedDescription);
        const trustedCount = document.createElement('span');
        trustedCount.className = 'gn-section-count';
        trustedHeading.append(trustedCopy, trustedCount);
        const trustedList = document.createElement('div');
        trustedList.className = 'gn-peer-list gn-trusted-list';
        trustedList.setAttribute('role', 'list');
        trusted.append(trustedHeading, trustedList);
        panel.appendChild(trusted);
        this._renderTrustedServersInto(trustedList, trustedCount);

        return panel;
    }

    _connectionSection(title, description, className) {
        const section = document.createElement('section');
        section.className = `gn-roster-section ${className}`;
        const heading = document.createElement('div');
        heading.className = 'gn-section-heading';
        const copy = document.createElement('div');
        copy.className = 'gn-section-copy';
        const label = document.createElement('div');
        label.className = 'gn-section-label'; label.textContent = title;
        const detail = document.createElement('div');
        detail.className = 'gn-section-description'; detail.textContent = description;
        copy.append(label, detail); heading.appendChild(copy);
        const list = document.createElement('div');
        list.className = 'gn-peer-list'; list.setAttribute('role', 'list');
        section.append(heading, list);
        return section;
    }

    hasConnectionPanels() {
        return [...document.querySelectorAll('.gn-connections-panel')].some(panel => !panel.hidden);
    }

    renderServerConnections() {
        for (const list of document.querySelectorAll('.gn-server-links .gn-peer-list')) this._renderServerConnectionsInto(list);
    }

    _serverRow(list, title, subtitle) {
        const row = document.createElement('div');
        row.className = 'gn-peer-item'; row.setAttribute('role', 'listitem');
        const info = document.createElement('div'); info.className = 'gn-peer-info';
        const name = document.createElement('div'); name.className = 'gn-peer-name'; name.textContent = title; name.title = title;
        const meta = document.createElement('div'); meta.className = 'gn-peer-machine'; meta.textContent = subtitle;
        info.append(name, meta); row.appendChild(info); list.appendChild(row);
        return row;
    }

    _connectionButton(row, label, className, action) {
        const button = document.createElement('button');
        button.type = 'button'; button.className = `gn-ping-btn ${className}`; button.textContent = label;
        button.onclick = async () => {
            button.disabled = true;
            try { await action(); }
            catch (error) {
                const result = row.closest('.gn-net-root')?.querySelector('.gn-direct-result');
                if (result) this._setDirectConnectionResult(result, error.message, 'error');
                this.ui?.api?.showNotification?.(error.message, 3000);
            } finally { button.disabled = false; }
        };
        row.appendChild(button);
    }

    _connectSavedAddress(list, address) {
        const root = list.closest('.gn-net-root');
        const input = root?.querySelector('.gn-direct-address');
        const form = root?.querySelector('.gn-direct-form');
        if (!input || !form || input.disabled) return;
        input.value = address;
        return form.onsubmit({ preventDefault() {} });
    }

    _renderServerConnectionsInto(list) {
        const connections = this.net.serverConnections || [];
        const error = this.net.serverConnectionsError;
        const signature = JSON.stringify([connections, error, this.net.discoverable, [...(this.net.joinedLinks || [])]]);
        if (list._connectionsSignature === signature) return; // Preserve focus on unchanged polls.
        list._connectionsSignature = signature;
        list.textContent = '';
        if (error || !connections.length) {
            const empty = document.createElement('div'); empty.className = 'gn-empty-state gn-empty-state-compact';
            empty.textContent = error || 'No server connections. Connect to an address above.';
            list.appendChild(empty);
        }
        for (const link of connections) {
            const status = { connected: 'Connected', connecting: 'Connecting', reconnecting: 'Reconnecting', disconnected: 'Disconnected (paused)' }[link.status] || 'Unknown';
            const transport = { direct: 'Direct', lan: 'LAN', public: 'Public TLS' }[link.transport] || 'Server';
            const row = this._serverRow(list, link.target, `${transport} · ${status}`);
            if (link.status === 'connected' && this.net.joinedLinks &&
                (link.transport === 'public' || !this.net.discoverable || this.net.joinedLinks.has(link.peerId))) {
                const joined = this.net.joinedLinks.has(link.peerId);
                this._connectionButton(row, joined ? 'Leave' : 'Join', 'gn-join', async () => {
                    if (!joined && !await this.ui?.api?.confirm?.({
                        title: 'Join this server link?',
                        message: 'Share your visible profile and collaboration traffic with users on ' + link.target
                            + ' for this session, even with local discovery off.',
                        confirmLabel: 'Join'
                    })) return;
                    this.net.joinLink(link.peerId, !joined);
                    this._renderServerConnectionsInto(list);
                });
            }
            if (link.status !== 'disconnected') {
                this._connectionButton(row, 'Disconnect', 'gn-server-disconnect', () => this.net.disconnectServer(link.peerId));
            } else if (link.address) {
                this._connectionButton(row, 'Connect', 'gn-server-connect', () => this._connectSavedAddress(list, link.address));
            }
            if (link.address) this._connectionButton(row, 'Save', 'gn-server-save', () => {
                this.net.saveServer(link.address, link.machineId);
            });
        }
    }

    renderSavedServers() {
        for (const list of document.querySelectorAll('.gn-saved-servers .gn-peer-list')) this._renderSavedServersInto(list);
    }

    _renderSavedServersInto(list) {
        const servers = this.net.getSavedServers?.() || [];
        list.textContent = '';
        if (!servers.length) {
            const empty = document.createElement('div'); empty.className = 'gn-empty-state gn-empty-state-compact';
            empty.textContent = 'No saved servers yet.'; list.appendChild(empty);
        }
        for (const server of servers) {
            const row = this._serverRow(list, server.name || server.address, server.name ? server.address : 'Saved address');
            this._connectionButton(row, 'Connect', 'gn-saved-connect', () => this._connectSavedAddress(list, server.address));
            this._connectionButton(row, 'Remove', 'gn-saved-remove', () => this.net.removeSavedServer(server.address));
        }
    }

    _setDirectConnectionResult(element, message, tone) {
        element.textContent = message;
        element.className = `gn-direct-result ${tone}`;
    }

    _clearServerConfirmation(container) {
        if (!container) return;
        container.innerHTML = '';
        container.hidden = true;
    }

    // Render what the handshake proved, and — when the profile has never
    // trusted this server — the explicit choice that turns it into a
    // connection. A hard stop renders the same identity block with no
    // Connect button at all, because no amount of confirming should be able
    // to reach a blocked owner or a server that changed hands.
    _presentPublicConnection(attempt, { result, confirmation, address, input }) {
        const decision = attempt?.decision;
        if (!decision) {
            this._setDirectConnectionResult(result, 'That server did not identify itself.', 'error');
            return;
        }
        const target = attempt.target || address;

        if (attempt.connected) {
            this._setDirectConnectionResult(
                result, `${decision.title} — connected to ${target}.`, 'success');
            if (input) input.value = '';
            this.renderTrustedServers();
            return;
        }

        this._setDirectConnectionResult(result, `${decision.title} — ${target}`,
            decision.canConnect ? 'pending' : 'error');
        this._clearServerConfirmation(confirmation);
        confirmation.hidden = false;

        const detail = document.createElement('p');
        detail.className = 'gn-server-confirm-detail';
        detail.textContent = decision.detail;
        confirmation.appendChild(detail);

        const facts = document.createElement('dl');
        facts.className = 'gn-server-facts';
        const addFact = (term, value) => {
            if (!value) return;
            const dt = document.createElement('dt');
            dt.textContent = term;
            const dd = document.createElement('dd');
            dd.textContent = value;
            facts.append(dt, dd);
        };
        addFact('Server', formatFingerprint(decision.fingerprint));
        addFact('Privacy (self-reported)', attempt.summary?.privacy || 'No privacy information provided');
        addFact('Owner', decision.owner ? formatOwnerKey(decision.owner) : 'Unclaimed');
        addFact('Transport', this._describeTransport(attempt.transport));
        confirmation.appendChild(facts);

        if (!decision.canConnect) return;

        const actions = document.createElement('div');
        actions.className = 'gn-server-confirm-actions';
        const accept = document.createElement('button');
        accept.type = 'button';
        accept.className = 'gn-action-button primary gn-server-accept';
        accept.textContent = 'Connect and trust on this Grid';
        const decline = document.createElement('button');
        decline.type = 'button';
        decline.className = 'gn-action-button gn-server-decline';
        decline.textContent = 'Cancel';

        accept.onclick = async () => {
            accept.disabled = true;
            decline.disabled = true;
            try {
                const completed = await this.net.completePublicConnection(attempt.pending, true);
                if (completed?.connected) {
                    this._setDirectConnectionResult(result, `Connected to ${target}.`, 'success');
                    if (input) input.value = '';
                    this.renderTrustedServers();
                } else {
                    this._setDirectConnectionResult(result, 'That connection was not completed.', 'error');
                }
            } catch (error) {
                this._setDirectConnectionResult(
                    result, error?.message || 'Could not complete the connection.', 'error');
            } finally {
                this._clearServerConfirmation(confirmation);
            }
        };
        decline.onclick = async () => {
            accept.disabled = true;
            decline.disabled = true;
            try {
                await this.net.completePublicConnection(attempt.pending, false);
            } catch { /* the socket closes on its own timeout either way */ }
            this._setDirectConnectionResult(result, 'Connection cancelled.', 'error');
            this._clearServerConfirmation(confirmation);
        };

        actions.append(accept, decline);
        confirmation.appendChild(actions);
        accept.focus?.();
    }

    _describeTransport(transport) {
        if (!transport) return '';
        const tls = {
            webpki: 'TLS verified against a public certificate authority',
            'grid-bound': 'TLS bound to this server\'s Grid identity',
            proxy: 'TLS terminated by a reverse proxy'
        }[transport.tls] || 'TLS';
        return transport.pinnedAddress ? `${tls} · ${transport.pinnedAddress}` : tls;
    }

    // Re-render saved servers across every open copy of the panel, the same
    // way renderPeerList() does for the roster.
    renderTrustedServers() {
        for (const root of document.querySelectorAll('.gn-net-root')) {
            const list = root.querySelector('.gn-trusted-list');
            const count = root.querySelector('.gn-trusted-section .gn-section-count');
            if (list) this._renderTrustedServersInto(list, count);
        }
    }

    // Friend display names for owner keys, so a saved server reads as
    // "owned by Ada" rather than a hex prefix nobody recognises.
    _friendNamesByKey() {
        const names = Object.create(null);
        const friends = this.grid?.modules?.get?.('core.users')?.api?.getFriends?.() || [];
        for (const friend of friends) {
            if (friend?.publicKey && friend?.name) names[friend.publicKey] = friend.name;
        }
        return names;
    }

    _renderTrustedServersInto(list, countElement) {
        const servers = this.net.getTrustedServers?.() || [];
        const friendNames = this._friendNamesByKey();
        list.innerHTML = '';
        if (countElement) countElement.textContent = servers.length ? String(servers.length) : '';

        if (!servers.length) {
            const empty = document.createElement('div');
            empty.className = 'gn-empty-state gn-empty-state-compact';
            empty.textContent = 'No trusted public servers yet.';
            list.appendChild(empty);
            return;
        }

        for (const server of servers) {
            const row = document.createElement('div');
            row.className = 'gn-peer-item';
            row.setAttribute('role', 'listitem');

            const info = document.createElement('div');
            info.className = 'gn-peer-info';
            const name = document.createElement('div');
            name.className = 'gn-peer-name';
            name.textContent = server.label || server.addresses?.[0] || formatFingerprint(server.fingerprint);
            // The fingerprint identifies the server and is what a user would
            // compare, so it leads. Owner and fingerprint together overflow
            // this row and the ellipsis lands mid-fingerprint, which is worse
            // than useless — so the owner is a friend's NAME when we know one,
            // and the full detail goes in the tooltip either way.
            const owner = server.ownerPublicKey
                ? (friendNames[server.ownerPublicKey] || null)
                : null;
            const meta = document.createElement('div');
            meta.className = 'gn-peer-machine';
            meta.textContent = owner
                ? `${formatFingerprint(server.fingerprint)} · ${owner}`
                : (server.ownerPublicKey
                    ? formatFingerprint(server.fingerprint)
                    : `${formatFingerprint(server.fingerprint)} · unclaimed`);
            meta.title = [
                `Server ${formatFingerprint(server.fingerprint)}`,
                server.ownerPublicKey
                    ? `Owner ${owner ? `${owner} (${formatOwnerKey(server.ownerPublicKey)})` : formatOwnerKey(server.ownerPublicKey)}`
                    : 'Unclaimed',
                server.addresses?.length ? `Seen at ${server.addresses.join(', ')}` : null,
                server.authorizedByName
                    ? `Trusted by ${server.authorizedByName}`
                    : (server.authorizedByPublicKey
                        ? `Trusted by ${formatOwnerKey(server.authorizedByPublicKey)}`
                        : null)
            ].filter(Boolean).join('\n');
            info.append(name, meta);

            const reconnect = document.createElement('button');
            reconnect.type = 'button';
            reconnect.className = 'gn-ping-btn gn-trusted-connect';
            reconnect.textContent = 'Connect';
            reconnect.title = 'Connect to this saved server again';
            reconnect.onclick = async () => {
                const address = server.addresses?.[0];
                // A pin remembers identity, not necessarily a reachable
                // address — say so rather than doing nothing on click.
                const root = list.closest?.('.gn-net-root') || null;
                const result = root?.querySelector?.('.gn-direct-result') || null;
                const confirmation = root?.querySelector?.('.gn-server-confirm') || null;
                if (!address) {
                    if (result) {
                        this._setDirectConnectionResult(
                            result,
                            'No address is saved for that server; enter one above.',
                            'error'
                        );
                    }
                    return;
                }
                reconnect.disabled = true;
                if (result) {
                    this._setDirectConnectionResult(result, `Connecting to ${address}…`, 'pending');
                }
                try {
                    // Pin the saved identity: if that address now answers as a
                    // different server, the backend rejects it outright rather
                    // than parking an authenticated socket waiting for a
                    // confirmation this click path did not ask for.
                    const attempt = await this.net.connectPublicPeer?.(address, {
                        fingerprint: server.fingerprint || null
                    });
                    // Reuse the same presentation as the address form: a
                    // reconnect can still need confirmation, or hit an
                    // ownership-change hard stop, and both were invisible
                    // when this only logged to the console.
                    if (attempt && result && confirmation) {
                        this._presentPublicConnection(attempt, { result, confirmation, address });
                    }
                } catch (error) {
                    if (result) {
                        this._setDirectConnectionResult(
                            result,
                            error?.message || 'Could not connect to that server.',
                            'error'
                        );
                    }
                } finally {
                    reconnect.disabled = false;
                }
            };

            const forget = document.createElement('button');
            forget.type = 'button';
            forget.className = 'gn-ping-btn gn-trusted-forget';
            forget.textContent = 'Revoke trust';
            forget.title = 'Remove this server\'s machine-wide trust and callback permission';
            forget.onclick = async () => {
                forget.disabled = true;
                await this.net.forgetTrustedServer?.(server.serverPublicKey);
                this.renderTrustedServers();
            };

            row.append(info, reconnect, forget);
            list.appendChild(row);
        }
    }

    _buildRosterSection(className, title, description) {
        const section = document.createElement('section');
        section.className = `gn-roster-section ${className}`;

        const heading = document.createElement('div');
        heading.className = 'gn-section-heading';
        const copy = document.createElement('div');
        copy.className = 'gn-section-copy';
        const label = document.createElement('div');
        label.className = 'gn-section-label';
        label.textContent = title;
        const detail = document.createElement('div');
        detail.className = 'gn-section-description';
        detail.textContent = description;
        copy.append(label, detail);

        const count = document.createElement('span');
        count.className = 'gn-section-count';
        count.textContent = '0';
        count.setAttribute('aria-label', `${title}: 0`);
        heading.append(copy, count);
        section.appendChild(heading);
        return section;
    }

    _renderStatusInto(el) {
        const status = this.net.connectionStatus;
        const health = this.net.connectionHealth;
        const metrics = this.net.metrics;

        // Standalone is a deliberate solo deployment, not a degraded link, so
        // it renders before the health heuristics can call it "good".
        if (status === 'standalone') {
            el.innerHTML = `
                <div class="gn-status-row">
                    <div class="gn-status-dot" style="background:#8ab4ff;box-shadow:0 0 8px #8ab4ff;"></div>
                    <span class="gn-status-label">Standalone</span>
                </div>
                <div class="gn-standalone-note">
                    This Grid runs entirely in your browser. Multiplayer, chat,
                    and voice need the Grid app or a Grid server.
                </div>
            `;
            return;
        }

        const color = health === 'good' ? '#00e676' :
            health === 'unstable' ? '#ffb300' :
            (status === 'connecting' || status === 'reconnecting') ? '#ffb300' : '#ff5252';
        const label = health === 'good' ? 'Good' :
            health === 'unstable' ? 'Unstable' :
            status ? status.charAt(0).toUpperCase() + status.slice(1) : 'Unknown';
        const latencyText = metrics.latencyMs !== null ? `${metrics.latencyMs} ms` : '--';

        el.innerHTML = `
            <div class="gn-status-row">
                <div class="gn-status-dot" style="background:${color};box-shadow:0 0 8px ${color};"></div>
                <span class="gn-status-label">${label}</span>
            </div>
            <div class="gn-metrics-row">
                <div class="gn-metric"><span>Latency</span><strong>${latencyText}</strong></div>
                <div class="gn-metric"><span>Jitter</span><strong>${metrics.jitterMs ?? 0} ms</strong></div>
                <div class="gn-metric"><span>Packet loss</span><strong>${metrics.packetLoss ?? 0}%</strong></div>
            </div>
        `;
    }

    _renderPeerListInto(listEl) {
        listEl.replaceChildren();
        const count = this.net.peers.length;
        this._updateSectionCount(listEl.closest?.('.gn-roster-section'), count, 'Nearby peers');

        if (!count) {
            const empty = document.createElement('div');
            empty.className = 'gn-empty-state';
            empty.setAttribute('role', 'status');
            const discovery = this.net.lanDiscovery;
            const mac = discovery?.platform === 'darwin'
                || /Mac/.test(globalThis.navigator?.platform || '');
            const state = discovery?.state || (this.net.connectedAt
                && Date.now() - this.net.connectedAt >= 15000 ? 'no-peers' : 'searching');
            empty.textContent = !this.net.discoverable
                ? 'Turn on Discoverable to appear to nearby peers.'
                : state === 'disabled' ? 'LAN discovery is disabled on this Grid server.'
                    : state === 'access-failed' ? 'Grid could not access the local network.'
                        : state === 'error' ? 'LAN discovery encountered a network error.'
                            : ['no-peers', 'connected'].includes(state) ? 'No discoverable peers found. Make sure the other Grid client is open, unlocked, and Discoverable.'
                                : 'Scanning for nearby peers…';
            if (this.net.discoverable && mac && ['access-failed', 'error', 'no-peers'].includes(state)) {
                const message = document.createElement('div');
                message.textContent = empty.textContent;
                empty.textContent = '';
                empty.appendChild(message);
                const help = document.createElement('div');
                help.textContent = 'If another Grid client is running on your LAN, open System Settings → Privacy & Security → Local Network. Switch Grid Zero off and back on, even if access already shows enabled. Reopen Grid if macOS asks you to.';
                empty.appendChild(help);
                const permissions = globalThis.window?.gridDesktop?.systemPermissions;
                if (permissions?.open) {
                    const open = document.createElement('button');
                    open.type = 'button';
                    open.className = 'gn-action-button';
                    open.textContent = 'Open Local Network Settings';
                    open.onclick = async () => {
                        try { await globalThis.window?.gridDesktop?.systemPermissions?.open('local-network'); }
                        catch { help.textContent = 'Open System Settings → Privacy & Security → Local Network, then switch Grid Zero off and back on.'; }
                    };
                    empty.appendChild(open);
                }
            }
            listEl.appendChild(empty);
            return;
        }

        for (const peer of this.net.peers) {
            const row = document.createElement('div');
            row.className = 'gn-peer-item';
            row.setAttribute('role', 'listitem');
            row.title = 'Right-click for more peer actions';

            const info = document.createElement('div');
            info.className = 'gn-peer-info';

            const name = document.createElement('div');
            name.textContent = peer.name || 'Unknown User';
            name.className = 'gn-peer-name';
            info.appendChild(name);

            if (peer.machineId) {
                const location = document.createElement('div');
                location.className = 'gn-peer-machine';
                location.textContent = `ID: ${peer.machineId.substr(0, 6)}`;
                info.appendChild(location);
            }

            const actions = document.createElement('div');
            actions.className = 'gn-peer-actions';

            const pingBtn = document.createElement('button');
            pingBtn.type = 'button';
            pingBtn.textContent = 'Ping';
            pingBtn.className = 'gn-ping-btn';
            pingBtn.title = `Ping ${peer.name || 'this peer'}`;
            pingBtn.onclick = (e) => {
                e.stopPropagation();
                this.net._pingPeer(peer);
            };
            actions.appendChild(pingBtn);
            actions.appendChild(this._buildPeerMoreButton(peer));

            const quality = this.net.peerQuality.get(peer.id);
            if (quality) {
                actions.appendChild(this.renderQualityBadge(quality.quality));
            }

            row.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.showPeerContextMenu(e.clientX, e.clientY, peer);
            });

            row.appendChild(info);
            row.appendChild(actions);
            listEl.appendChild(row);
        }
    }

    _renderRecentInto(sectionEl) {
        sectionEl.replaceChildren();
        const recent = this.net.getRecentConnections?.() || [];
        const frame = this._buildRosterSection(
            'gn-recent-frame',
            'Recent connections',
            'Peers you connected with recently'
        );
        this._updateSectionCount(frame, recent.length, 'Recent connections');
        while (frame.firstChild) sectionEl.appendChild(frame.firstChild);

        const list = document.createElement('div');
        list.className = 'gn-peer-list gn-recent-list';
        list.setAttribute('role', 'list');

        if (!recent.length) {
            const empty = document.createElement('div');
            empty.className = 'gn-empty-state gn-empty-state-compact';
            empty.textContent = 'No recent connections yet.';
            list.appendChild(empty);
            sectionEl.appendChild(list);
            return;
        }

        recent.forEach((entry) => {
            const row = document.createElement('div');
            row.className = 'gn-peer-item';
            row.setAttribute('role', 'listitem');
            row.title = 'Right-click for more peer actions';

            const info = document.createElement('div');
            info.className = 'gn-peer-info';

            const name = document.createElement('div');
            name.textContent = entry.name || 'Unknown';
            name.className = 'gn-peer-name';
            info.appendChild(name);

            const seen = document.createElement('div');
            seen.className = 'gn-peer-machine';
            seen.textContent = this.net.disconnectedPeers?.has(entry.publicKey)
                ? 'Disconnected locally · messages still enabled'
                : `last seen ${this._formatTimeAgo(entry.lastSeen)}`;
            info.appendChild(seen);

            const enterBtn = document.createElement('button');
            enterBtn.type = 'button';
            enterBtn.textContent = 'Enter Layer';
            enterBtn.className = 'gn-ping-btn';
            enterBtn.title = `Enter ${entry.name || 'this peer'}'s layer`;
            enterBtn.onclick = async (e) => {
                e.stopPropagation();
                const spaces = this.grid.modules.get('core.spaces');
                if (spaces?.api?.enterUserLayer) {
                    await spaces.api.enterUserLayer(entry.publicKey, 0);
                }
            };

            row.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.showPeerContextMenu(e.clientX, e.clientY, entry);
            });

            const actions = document.createElement('div');
            actions.className = 'gn-peer-actions';
            if (!this.net.peers.some(peer => peer.publicKey === entry.publicKey) && !this.net.blockedPeers?.has(entry.publicKey)) {
                this._connectionButton(actions, 'Reconnect', 'gn-peer-reconnect', async () => {
                    const connected = await this.net.reconnectPeer(entry.publicKey);
                    this.ui?.api?.showNotification?.(connected ? `Reconnected to ${entry.name || 'peer'}`
                        : 'This peer is not currently discoverable on your connected servers.', 3000);
                });
            }
            actions.append(enterBtn, this._buildPeerMoreButton(entry));

            row.appendChild(info);
            row.appendChild(actions);
            list.appendChild(row);
        });

        sectionEl.appendChild(list);
    }

    _buildPeerMoreButton(peer) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'gn-ping-btn gn-more-btn';
        button.textContent = 'More';
        button.title = `More actions for ${peer?.name || 'this peer'}`;
        button.setAttribute('aria-label', button.title);
        button.setAttribute('aria-haspopup', 'menu');
        button.onclick = (event) => {
            event?.stopPropagation?.();
            const rect = event?.currentTarget?.getBoundingClientRect?.()
                || { left: 0, bottom: 0 };
            this.showPeerContextMenu(rect.left, rect.bottom + 4, peer);
        };
        return button;
    }

    _updateSectionCount(section, count, label) {
        const badge = section?.querySelector?.('.gn-section-count');
        if (!badge) return;
        badge.textContent = String(count);
        badge.setAttribute('aria-label', `${label}: ${count}`);
    }

    _formatTimeAgo(date) {
        return formatTimeAgo(date);
    }

    // --- Live refresh (called by NetworkManager delegation stubs) ---

    renderPeerList() {
        document.querySelectorAll('.gn-net-root').forEach((root) => {
            const peerList = root.querySelector('.gn-nearby-list');
            if (peerList) this._renderPeerListInto(peerList);
            const recentSection = root.querySelector('.gn-recent-section');
            if (recentSection) this._renderRecentInto(recentSection);
        });
    }

    updateStatusWidget() {
        let tone = 'success';
        let text = 'Good connection';

        if (this.net.connectionStatus === 'standalone') {
            text = 'Standalone';
        } else if (this.net.connectionStatus === 'reconnecting' || this.net.connectionStatus === 'connecting') {
            tone = 'warning';
            if (this.net.nextReconnectAt) {
                const seconds = Math.max(0, Math.round((this.net.nextReconnectAt - Date.now()) / 1000));
                text = `Retrying in ${seconds}s`;
            } else {
                text = 'Reconnecting...';
            }
        } else if (this.net.connectionStatus === 'unstable' || this.net.connectionHealth === 'unstable') {
            tone = 'warning';
            text = 'Unstable link';
        } else if (this.net.connectionStatus === 'disconnected') {
            tone = 'danger';
            text = 'Disconnected';
        } else if (this.net.metrics.latencyMs !== null) {
            text = `${this.net.metrics.latencyMs} ms, ${this.net.metrics.packetLoss}% loss`;
        }

        // Resolve the handle live: core.ui may have hot-reloaded and rebuilt
        // the widget while core.network stayed loaded.
        this.statusWidget?.setStatus(text, tone);

        // Mirror status into every open network window.
        document.querySelectorAll('.gn-conn-status').forEach((el) => this._renderStatusInto(el));
    }

    renderDiagnostics() {
        this.diagnostics.scheduleRender();
    }

    // --- Status widget (top of screen) ---

    createStatusWidget() {
        if (!this.ui?.api || !this.widgetManager) return;

        this._hadStatusWidgetLayout = this.widgetManager.hasSavedState(NETWORK_STATUS_WIDGET_ID);

        this.widgetManager.registerKind(
            NETWORK_STATUS_WIDGET_KIND,
            () => ({
                title: 'Network',
                status: { text: 'Connecting...', tone: 'warning' },
                width: 420,
                collapsible: false,
                dismissible: true,
                onCreate: () => this.updateStatusWidget(),
                actions: [
                    {
                        id: 'retry',
                        label: 'Retry',
                        variant: 'primary',
                        onClick: () => this.net.retryConnection()
                    },
                    {
                        id: 'details',
                        label: 'Details',
                        onClick: () => this.toggleDiagnostics(true)
                    }
                ]
            }),
            {
                owner: this.grid.moduleId || 'core.network',
                replace: true,
                label: 'Network status',
                description: 'Connection health, latency, retry, and diagnostics.',
                defaultPlacement: 'top-center',
                defaultVisible: false
            }
        );

        this.widgetManager.create({
            id: NETWORK_STATUS_WIDGET_ID,
            kind: NETWORK_STATUS_WIDGET_KIND,
            params: {}
        });
        this.updateStatusWidget();
    }

    // Profiles without shared widget layout default hidden unless the legacy
    // 'showNetworkWidget' setting explicitly opted in. Once migrated, the
    // shared widget layout owns future choices.
    _applyWidgetSetting() {
        const storage = this.grid.modules.get('core.storage');
        storage?.api?.readUserSettings?.().then(({ settings, failed }) => {
            // Do not persist a fallback default over a legacy preference when
            // the settings file was temporarily unavailable.
            if (failed) return;
            // One-time compatibility for installs that predate WidgetManager.
            // Once a layout entry exists, the manager's per-profile state wins.
            if (!this._hadStatusWidgetLayout) {
                this.setWidgetVisible(settings?.showNetworkWidget === true);
            }
        }).catch(() => {});

        this.grid.modules.on('settings:changed', ({ key, value }) => {
            if (key === 'showNetworkWidget') this.setWidgetVisible(value);
        });
    }

    setWidgetVisible(visible) {
        this.widgetManager?.setVisible(NETWORK_STATUS_WIDGET_ID, visible);
    }

    // --- Diagnostics window ---

    toggleDiagnostics(show, tab = null) {
        if (!this.windowManager) return;

        const existing = [...this.windowManager.windows].find(
            (w) => w.kind === 'network-diagnostics' && !w.entityId
        );
        const shouldShow = show ?? (!existing || existing.minimized);

        if (!shouldShow) {
            existing?.close();
            return;
        }

        if (existing) {
            // A regular toggle restores a minimized window; an explicitly
            // requested show also activates an existing visible copy.
            existing.activate();
            if (tab) this.diagnostics.selectTab(existing.el, tab);
            else this.renderDiagnostics();
            return;
        }

        // The selected pane rides in params, so a copy placed into the world
        // or restored after a reload comes back on the same tab.
        const params = { tab: tab || 'overview', group: 'all' };
        this.windowManager.create({
            ...this._buildDiagnosticsOptions(params),
            x: Math.max(24, Math.round(window.innerWidth / 2 - 280)),
            y: 80,
            kind: 'network-diagnostics',
            params
        });
    }

    _buildDiagnosticsOptions(params = {}) {
        return this.diagnostics.build(params && typeof params === 'object' ? params : {});
    }

    // Everything the diagnostics window shows, plus the raw sample arrays the
    // panes summarize — this is what someone attaches to a bug report.
    async exportDiagnostics(full = false) {
        if (full && !await this.ui?.api?.confirm?.({
            title: 'Export private network details?',
            message: 'Includes names, keys, addresses, block list, recent connections and event logs. Keep this file private.',
            confirmLabel: 'Export full JSON'
        })) return;
        const snapshot = this.diagnostics.snapshot();
        const payload = !full ? redactedDiagnostics(snapshot) : {
            exportedAt: new Date().toISOString(),
            summary: buildDiagnosticsReport(snapshot),
            connection: snapshot.connection,
            metrics: snapshot.metrics,
            latency: snapshot.latency,
            traffic: snapshot.traffic,
            clock: {
                ...snapshot.clock,
                samples: [...(this.net.clockSamples || [])]
            },
            peers: this.net.peers.map((peer) => ({
                id: peer.id,
                name: peer.name,
                publicKey: peer.publicKey,
                verified: peer.publicKey ? this.net.isPeerVerified(peer.publicKey) : false,
                quality: this.net.peerQuality.get(peer.id) || null
            })),
            blockedPeers: this.net.getBlockedPeers(),
            recentConnections: this.net.getRecentConnections?.() || [],
            events: snapshot.log
        };

        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'network-diagnostics.json';
        a.click();
        URL.revokeObjectURL(url);
        this.ui?.api?.showNotification?.('Diagnostics exported', 2000);
    }

    // --- Shared helpers ---

    toggleFriends() {
        this.grid.modules.get('core.ui')?.friendsWindow?.toggle();
    }

    toggleParty() {
        const ui = this.grid.modules.get('core.ui');
        if (!ui?.api?.toggleWidget?.('core.ui:party')) ui?.partyHUD?.toggle();
    }

    renderQualityBadge(level) {
        const container = document.createElement('div');
        container.className = 'gn-quality-bars';
        const colors = {
            good: '#22c55e',
            warning: '#f59e0b',
            poor: '#ef4444'
        };
        const activeColor = colors[level] || colors.good;

        const heights = level === 'good' ? [6, 10, 14] : level === 'warning' ? [6, 10, 10] : [6, 6, 6];
        heights.forEach(h => {
            const bar = document.createElement('div');
            bar.className = 'gn-quality-bar';
            bar.style.height = `${h}px`;
            bar.style.background = activeColor;
            container.appendChild(bar);
        });
        container.title = `Quality: ${level}`;
        return container;
    }

    // Show context menu for a peer
    showPeerContextMenu(x, y, peer) {
        if (!this.ui?.api?.showContextMenu) return;

        const { menuItems, publicKey } = this.net.buildPeerContextMenu(peer);
        this.ui.api.showContextMenu(x, y, menuItems, { peer, publicKey });
    }

    injectStyles() {
        if (document.getElementById('grid-network-styles')) return;

        const style = document.createElement('style');
        style.id = 'grid-network-styles';
        style.textContent = `
            .gn-net-root {
                display: flex;
                flex-direction: column;
                gap: 10px;
                height: 100%;
                min-height: 0;
                overflow: hidden;
                container-type: inline-size;
                font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
                color: #f4f4f5;
            }

            .gn-tabs {
                display: grid;
                grid-template-columns: repeat(3, minmax(0, 1fr));
                flex: 0 0 auto;
                gap: 4px;
                padding: 3px;
                border: 1px solid rgba(255, 255, 255, 0.08);
                border-radius: 9px;
                background: rgba(255, 255, 255, 0.025);
            }

            .gn-tab {
                min-width: 0;
                min-height: 30px;
                padding: 6px 10px;
                border: 1px solid transparent;
                border-radius: 6px;
                background: transparent;
                color: rgba(255, 255, 255, 0.5);
                font: 600 11px/1.2 system-ui, sans-serif;
                cursor: pointer;
                transition: background 0.16s ease, border-color 0.16s ease, color 0.16s ease;
            }

            .gn-tab:hover:enabled {
                color: rgba(255, 255, 255, 0.8);
                background: rgba(255, 255, 255, 0.04);
            }

            .gn-tab:disabled {
                color: rgba(255, 255, 255, 0.38);
                cursor: default;
            }

            .gn-tab.active {
                border-color: rgba(129, 140, 248, 0.3);
                background: rgba(99, 102, 241, 0.18);
                color: #eef2ff;
            }

            .gn-tab:focus-visible {
                outline: 2px solid rgba(129, 140, 248, 0.9);
                outline-offset: 1px;
            }

            .gn-tab-panel[hidden] {
                display: none;
            }

            .gn-status-panel {
                display: flex;
                flex: 1 1 auto;
                flex-direction: column;
                gap: 10px;
                min-height: 0;
                overflow: hidden;
            }

            .gn-connections-panel {
                flex: 1 1 auto;
                min-height: 0;
                overflow-y: auto;
            }

            .gn-direct-card {
                padding: 14px;
                border: 1px solid rgba(255, 255, 255, 0.09);
                border-radius: 10px;
                background: rgba(255, 255, 255, 0.025);
            }

            .gn-direct-heading {
                color: #fff;
                font-size: 14px;
                font-weight: 650;
            }

            .gn-direct-description {
                margin: 5px 0 14px;
                color: rgba(255, 255, 255, 0.5);
                font-size: 11px;
                line-height: 1.45;
            }

            .gn-direct-form {
                display: flex;
                flex-direction: column;
                gap: 7px;
            }

            .gn-direct-label {
                color: rgba(255, 255, 255, 0.78);
                font-size: 11px;
                font-weight: 600;
            }

            .gn-direct-controls {
                display: grid;
                grid-template-columns: minmax(0, 1fr) auto;
                gap: 7px;
            }

            .gn-saved-form {
                display: grid;
                grid-template-columns: minmax(0, 1fr);
                gap: 7px;
                margin-top: 10px;
            }

            .gn-saved-form .gn-action-button { justify-self: start; }
            .gn-server-links, .gn-saved-servers, .gn-trusted-section { margin-top: 16px; }

            .gn-direct-address {
                min-width: 0;
                height: 34px;
                box-sizing: border-box;
                padding: 7px 9px;
                border: 1px solid rgba(255, 255, 255, 0.12);
                border-radius: 8px;
                outline: none;
                background: rgba(0, 0, 0, 0.18);
                color: #fff;
                font: 12px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace;
            }

            .gn-direct-address::placeholder {
                color: rgba(255, 255, 255, 0.28);
            }

            .gn-direct-address:focus {
                border-color: rgba(129, 140, 248, 0.72);
                box-shadow: 0 0 0 2px rgba(99, 102, 241, 0.18);
            }

            .gn-direct-address:disabled,
            .gn-direct-connect:disabled {
                cursor: wait;
                opacity: 0.65;
            }

            .gn-direct-help,
            .gn-direct-result {
                color: rgba(255, 255, 255, 0.42);
                font-size: 10px;
                line-height: 1.4;
            }

            .gn-direct-result {
                min-height: 14px;
            }

            .gn-direct-result.pending {
                color: #fcd34d;
            }

            .gn-direct-result.success {
                color: #86efac;
            }

            .gn-direct-result.error {
                color: #fca5a5;
            }

            .gn-server-confirm {
                margin-top: 10px;
                padding: 10px;
                border: 1px solid rgba(255, 255, 255, 0.12);
                border-radius: 8px;
                background: rgba(255, 255, 255, 0.03);
                display: flex;
                flex-direction: column;
                gap: 8px;
            }

            .gn-server-confirm-detail {
                margin: 0;
                font-size: 12px;
                line-height: 1.5;
                color: #cbd5e1;
            }

            .gn-server-facts {
                display: grid;
                grid-template-columns: max-content 1fr;
                gap: 3px 10px;
                margin: 0;
                font-size: 11px;
            }

            .gn-server-facts dt {
                color: #94a3b8;
            }

            .gn-server-facts dd {
                margin: 0;
                color: #e2e8f0;
                /* Fingerprints and addresses must never widen the window. */
                overflow-wrap: anywhere;
            }

            .gn-server-confirm-actions {
                display: flex;
                gap: 8px;
            }

            .gn-trusted-list .gn-peer-item {
                align-items: center;
            }

            .gn-overview {
                flex: 0 0 auto;
                overflow: hidden;
                border: 1px solid rgba(255, 255, 255, 0.09);
                border-radius: 10px;
                background: rgba(255, 255, 255, 0.025);
            }

            .gn-conn-status {
                padding: 12px;
            }

            .gn-status-row {
                display: flex;
                align-items: center;
                gap: 8px;
            }

            .gn-status-dot {
                width: 9px;
                height: 9px;
                flex: 0 0 auto;
                border-radius: 999px;
            }

            .gn-status-label {
                font-weight: 600;
                font-size: 14px;
            }

            .gn-metrics-row {
                display: grid;
                grid-template-columns: repeat(3, minmax(0, 1fr));
                gap: 6px;
                margin-top: 10px;
            }

            .gn-standalone-note {
                margin-top: 8px;
                font-size: 11px;
                line-height: 1.45;
                color: rgba(255, 255, 255, 0.6);
            }

            .gn-metric {
                background: rgba(255, 255, 255, 0.04);
                border: 1px solid rgba(255, 255, 255, 0.07);
                border-radius: 8px;
                padding: 7px 8px;
                min-width: 0;
            }

            .gn-metric span {
                display: block;
                font-size: 10px;
                line-height: 1.25;
                color: rgba(255, 255, 255, 0.55);
                margin-bottom: 3px;
            }

            .gn-metric strong {
                display: block;
                overflow: hidden;
                font-size: 12px;
                line-height: 1.25;
                color: #fff;
                text-overflow: ellipsis;
                white-space: nowrap;
            }

            .gn-toggle-row {
                display: flex;
                justify-content: space-between;
                align-items: center;
                gap: 12px;
                min-width: 0;
                padding: 10px 12px;
                border-top: 1px solid rgba(255, 255, 255, 0.08);
                background: rgba(255, 255, 255, 0.015);
            }

            .gn-toggle-copy {
                display: flex;
                flex: 1 1 auto;
                flex-direction: column;
                min-width: 0;
                gap: 2px;
            }

            .gn-toggle-title {
                color: rgba(255, 255, 255, 0.9);
                font-size: 12px;
                font-weight: 600;
            }

            .gn-toggle-description {
                overflow: hidden;
                color: rgba(255, 255, 255, 0.48);
                font-size: 10px;
                line-height: 1.3;
                text-overflow: ellipsis;
                white-space: nowrap;
            }

            .gn-toggle {
                position: relative;
                display: inline-block;
                width: 40px;
                height: 22px;
                flex: 0 0 auto;
            }

            .gn-toggle input {
                position: absolute;
                width: 1px;
                height: 1px;
                opacity: 0;
            }

            .gn-toggle-slider {
                position: absolute;
                inset: 0;
                cursor: pointer;
                border: 1px solid rgba(255, 255, 255, 0.14);
                border-radius: 999px;
                background: rgba(255, 255, 255, 0.09);
                transition: background 0.16s ease, border-color 0.16s ease;
            }

            .gn-toggle-slider::before {
                position: absolute;
                content: "";
                width: 16px;
                height: 16px;
                left: 2px;
                top: 2px;
                border-radius: 50%;
                background: #e4e4e7;
                box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
                transition: transform 0.16s ease, background 0.16s ease;
            }

            .gn-toggle input:checked + .gn-toggle-slider {
                border-color: rgba(129, 140, 248, 0.72);
                background: rgba(99, 102, 241, 0.85);
            }

            .gn-toggle input:checked + .gn-toggle-slider::before {
                transform: translateX(18px);
                background: #fff;
            }

            .gn-toggle input:focus-visible + .gn-toggle-slider {
                outline: 2px solid rgba(129, 140, 248, 0.9);
                outline-offset: 2px;
            }

            .gn-roster-scroll {
                flex: 1 1 auto;
                min-height: 0;
                overflow-y: auto;
                overscroll-behavior: contain;
                padding-right: 3px;
            }

            .gn-roster-section {
                padding: 10px;
                border: 1px solid rgba(255, 255, 255, 0.08);
                border-radius: 10px;
                background: rgba(255, 255, 255, 0.02);
            }

            .gn-roster-section + .gn-roster-section {
                margin-top: 8px;
            }

            .gn-section-heading {
                display: flex;
                align-items: flex-start;
                justify-content: space-between;
                gap: 10px;
                margin-bottom: 8px;
            }

            .gn-section-copy {
                min-width: 0;
            }

            .gn-section-label {
                color: rgba(255, 255, 255, 0.82);
                font-size: 11px;
                font-weight: 650;
                letter-spacing: 0.035em;
                line-height: 1.25;
                text-transform: uppercase;
            }

            .gn-section-description {
                margin-top: 2px;
                color: rgba(255, 255, 255, 0.42);
                font-size: 10px;
                line-height: 1.35;
            }

            .gn-section-count {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                min-width: 22px;
                height: 20px;
                padding: 0 6px;
                box-sizing: border-box;
                border: 1px solid rgba(255, 255, 255, 0.08);
                border-radius: 999px;
                background: rgba(255, 255, 255, 0.05);
                color: rgba(255, 255, 255, 0.62);
                font-size: 10px;
                font-variant-numeric: tabular-nums;
            }

            .gn-peer-list {
                display: flex;
                flex-direction: column;
                gap: 6px;
                min-width: 0;
            }

            .gn-peer-item {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
                min-width: 0;
                padding: 8px 9px;
                background: rgba(255, 255, 255, 0.03);
                border: 1px solid rgba(255, 255, 255, 0.06);
                border-radius: 8px;
                cursor: context-menu;
                transition: background 0.16s ease, border-color 0.16s ease;
            }

            .gn-peer-item:hover {
                background: rgba(255, 255, 255, 0.065);
                border-color: rgba(255, 255, 255, 0.12);
            }

            .gn-peer-info {
                display: flex;
                flex: 1 1 auto;
                flex-direction: column;
                min-width: 0;
                gap: 2px;
            }

            .gn-peer-name {
                overflow: hidden;
                font-weight: 500;
                font-size: 13px;
                color: #fff;
                text-overflow: ellipsis;
                white-space: nowrap;
            }

            .gn-peer-machine {
                overflow: hidden;
                font-size: 10px;
                color: rgba(255, 255, 255, 0.42);
                font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
                text-overflow: ellipsis;
                white-space: nowrap;
            }

            .gn-peer-actions {
                display: flex;
                align-items: center;
                flex: 0 0 auto;
                gap: 7px;
            }

            .gn-ping-btn {
                flex: 0 0 auto;
                min-height: 28px;
                padding: 5px 9px;
                border: 1px solid rgba(129, 140, 248, 0.28);
                border-radius: 7px;
                background: rgba(99, 102, 241, 0.12);
                color: #c7d2fe;
                font-size: 11px;
                font-weight: 600;
                cursor: pointer;
                transition: background 0.16s ease, border-color 0.16s ease;
            }

            .gn-ping-btn:hover {
                border-color: rgba(129, 140, 248, 0.55);
                background: rgba(99, 102, 241, 0.24);
                color: #eef2ff;
            }

            .gn-ping-btn:focus-visible,
            .gn-action-button:focus-visible,
            .gn-widget-btn:focus-visible {
                outline: 2px solid rgba(129, 140, 248, 0.9);
                outline-offset: 2px;
            }

            .gn-empty-state {
                text-align: center;
                padding: 14px 10px;
                border: 1px dashed rgba(255, 255, 255, 0.09);
                border-radius: 8px;
                background: rgba(255, 255, 255, 0.012);
                color: rgba(255, 255, 255, 0.38);
                font-size: 11px;
                line-height: 1.4;
            }

            .gn-empty-state-compact {
                padding: 10px;
            }

            .gn-footer-row {
                display: grid;
                grid-template-columns: repeat(2, minmax(0, 1fr));
                flex: 0 0 auto;
                gap: 6px;
                padding-top: 10px;
                border-top: 1px solid rgba(255, 255, 255, 0.08);
            }

            @container (min-width: 540px) {
                .gn-footer-row {
                    grid-template-columns: repeat(4, minmax(0, 1fr));
                }
            }

            .gn-action-button {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                min-width: 0;
                min-height: 32px;
                padding: 7px 10px;
                border: 1px solid rgba(255, 255, 255, 0.11);
                border-radius: 8px;
                background: rgba(255, 255, 255, 0.05);
                color: rgba(255, 255, 255, 0.82);
                font: 600 11px/1.2 system-ui, sans-serif;
                cursor: pointer;
                transition: background 0.16s ease, border-color 0.16s ease, color 0.16s ease;
            }

            .gn-action-button:hover {
                border-color: rgba(255, 255, 255, 0.2);
                background: rgba(255, 255, 255, 0.09);
                color: #fff;
            }

            .gn-action-button.primary {
                border-color: rgba(129, 140, 248, 0.42);
                background: rgba(99, 102, 241, 0.2);
                color: #e0e7ff;
            }

            .gn-action-button.primary:hover {
                border-color: rgba(129, 140, 248, 0.68);
                background: rgba(99, 102, 241, 0.34);
            }

            .gn-widget-btn {
                border: 1px solid rgba(255, 255, 255, 0.15);
                background: rgba(255, 255, 255, 0.04);
                color: #fff;
                font-size: 11px;
                padding: 6px 10px;
                border-radius: 8px;
                cursor: pointer;
                transition: background 0.16s ease, border-color 0.16s ease;
            }

            .gn-widget-btn.primary {
                border-color: rgba(129, 140, 248, 0.42);
                background: rgba(99, 102, 241, 0.28);
            }

            .gn-widget-btn:hover {
                border-color: rgba(129, 140, 248, 0.5);
                background: rgba(99, 102, 241, 0.22);
            }

            .gn-quality-bars {
                display: flex;
                flex: 0 0 auto;
                gap: 3px;
                align-items: flex-end;
            }

            .gn-quality-bar {
                width: 6px;
                border-radius: 2px;
                background: rgba(255, 255, 255, 0.2);
                transition: height 0.2s ease, background 0.2s ease;
            }
        ` + NETWORK_DIAGNOSTICS_STYLES;
        document.head.appendChild(style);
    }
}
