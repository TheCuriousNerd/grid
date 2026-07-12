import { SpaceManager } from './SpaceManager.js';
import { HomeSpace } from './default/home.js';
import { VoidSpace } from './default/void.js';
import { PlazaSpace } from './default/plaza.js';
import { PartyManager } from './PartyManager.js';

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.spaces loading...');

        this.manager = new SpaceManager(grid);

        // Register default spaces
        this.manager.register('home', HomeSpace);
        this.manager.register('void', VoidSpace);
        this.manager.register('plaza', PlazaSpace);

        // Hot reload: adopt the live layer/context/plaza state instead of
        // re-reading the persisted snapshot (the world stays as-is).
        await this.manager.init(ctx?.previousState?.spaceState);

        this.party = new PartyManager(grid);
        await this.party.init(ctx?.previousState?.partyState);

        // Bind API
        this.api.load = this.api.load.bind(this);
        this.api.register = this.api.register.bind(this);
        this.api.getSpaces = this.api.getSpaces.bind(this);
        this.api.getLayers = this.api.getLayers.bind(this);
        this.api.listLayers = this.api.listLayers.bind(this);
        this.api.getActiveLayer = this.api.getActiveLayer.bind(this);
        this.api.getActiveEntityIds = this.api.getActiveEntityIds.bind(this);
        this.api.switchLayer = this.api.switchLayer.bind(this);
        this.api.unloadLayer = this.api.unloadLayer.bind(this);
        this.api.createLayer = this.api.createLayer.bind(this);
        this.api.renameLayer = this.api.renameLayer.bind(this);
        this.api.deleteLayer = this.api.deleteLayer.bind(this);
        this.api.getLayerInfo = this.api.getLayerInfo.bind(this);
        this.api.listWorldSaves = this.api.listWorldSaves.bind(this);
        this.api.createWorldSave = this.api.createWorldSave.bind(this);
        this.api.deleteWorldSave = this.api.deleteWorldSave.bind(this);
        this.api.canRestoreWorldSave = this.api.canRestoreWorldSave.bind(this);
        this.api.restoreWorldSave = this.api.restoreWorldSave.bind(this);
        this.api.enterUserLayer = this.api.enterUserLayer.bind(this);
        this.api.kickVisitor = this.api.kickVisitor.bind(this);
        this.api.returnToPlaza = this.api.returnToPlaza.bind(this);
        this.api.getContext = this.api.getContext.bind(this);
        this.api.commitEntityTransform = this.api.commitEntityTransform.bind(this);
        this.api.getStartupPreference = this.api.getStartupPreference.bind(this);
        this.api.setStartupPreference = this.api.setStartupPreference.bind(this);
        this.api.getParty = this.api.getParty.bind(this);
        this.api.createParty = this.api.createParty.bind(this);
        this.api.leaveParty = this.api.leaveParty.bind(this);
        this.api.inviteUser = this.api.inviteUser.bind(this);
        this.api.acceptInvite = this.api.acceptInvite.bind(this);
        this.api.declineInvite = this.api.declineInvite.bind(this);
        this.api.createInviteLink = this.api.createInviteLink.bind(this);
        this.api.setFollowLeader = this.api.setFollowLeader.bind(this);
        this.api.setGroupMute = this.api.setGroupMute.bind(this);
        this.api.addWaypoint = this.api.addWaypoint.bind(this);
        this.api.getInviteTargets = this.api.getInviteTargets.bind(this);
    },

    async onUnload(grid, { reloading } = {}) {
        await this.manager?.quiesce?.();

        // Capture before destroy(): FriendsManager-style cleanup clears
        // nothing here, but destroy flushes pending persists and unhooks
        // the network listeners.
        const state = reloading && this.manager
            ? {
                spaceState: this.manager.captureState(),
                partyState: this.party?.captureState() ?? null,
            }
            : null;

        this.party?.destroy?.();
        this.manager?.destroy?.();
        this.party = null;
        this.manager = null;
        if (state) return state;
    },

    api: {
        async load(id, layer = 0) {
            return await this.manager.load(id, layer);
        },

        register(id, definition) {
            this.manager.register(id, definition);
        },

        getSpaces() {
            return Array.from(this.manager.spaces.keys());
        },

        getLayers() {
            return new Map(this.manager.layers);
        },

        // All personal layers (loaded or not) as [{ id, name, owner, spaceId, loaded, active }]
        listLayers() {
            return this.manager.listLayers();
        },

        getActiveLayer() {
            return this.manager.activeLayer;
        },

        // Snapshot of the persistent entities that belong to the layer the
        // user is currently viewing. UI consumers use a copy so they cannot
        // mutate SpaceManager's tracking registry accidentally.
        getActiveEntityIds() {
            return this.manager.getActiveEntityIds();
        },

        async switchLayer(layerId) {
            return await this.manager.switchLayer(layerId);
        },

        // User-facing "clear layer": unloads AND drops the persisted snapshot.
        unloadLayer(layerId) {
            return this.manager.unloadLayer(layerId, { clearPersisted: true });
        },

        async createLayer(options = {}) {
            return await this.manager.createLayer(options);
        },

        renameLayer(layerId, name) {
            return this.manager.renameLayer(layerId, name);
        },

        async deleteLayer(layerId) {
            return await this.manager.deleteLayer(layerId);
        },

        getLayerInfo(layerId) {
            return this.manager.getLayerInfo(layerId);
        },

        // Explicit named snapshots shown in Space Map > Saves.
        listWorldSaves() {
            return this.manager.listWorldSaves();
        },

        async createWorldSave(name) {
            return await this.manager.createWorldSave(name);
        },

        async deleteWorldSave(saveId) {
            return await this.manager.deleteWorldSave(saveId);
        },

        canRestoreWorldSave() {
            return this.manager.canRestoreWorldSave();
        },

        async restoreWorldSave(saveId) {
            return await this.manager.restoreWorldSave(saveId);
        },

        // Enter another user's layer
        async enterUserLayer(publicKey, layerId = 0) {
            return await this.manager.enterUserLayer(publicKey, layerId);
        },

        // Eject a visitor from one of our layers (no permission change)
        kickVisitor(publicKey, layerId = 0) {
            return this.manager.kickVisitor(publicKey, layerId);
        },

        // Return to the public Plaza
        async returnToPlaza() {
            return await this.manager.returnToPlaza();
        },

        // Get current context (plaza, personal, or visiting)
        getContext() {
            return this.manager.getContext();
        },

        // Persist + sync an entity transform changed locally (move tool)
        commitEntityTransform(entityId) {
            this.manager.commitEntityTransform(entityId);
        },

        // Get startup preference (plaza or layer0)
        async getStartupPreference() {
            const storage = this.grid.modules.get('core.storage');
            if (!storage?.api?.getUserSettings) return 'layer0';

            const settings = await storage.api.getUserSettings();
            return settings.startupLocation || 'layer0';
        },

        // Set startup preference
        async setStartupPreference(preference) {
            const storage = this.grid.modules.get('core.storage');
            if (!storage?.api?.setUserSetting) return false;

            await storage.api.setUserSetting('startupLocation', preference);
            return true;
        },

        // Party API
        getParty() {
            return this.party.getParty();
        },

        createParty(options = {}) {
            return this.party.createParty(options);
        },

        leaveParty(reason = 'left') {
            return this.party.leaveParty(reason);
        },

        inviteUser(publicKey) {
            return this.party.inviteUser(publicKey);
        },

        acceptInvite(token) {
            return this.party.acceptInvite(token);
        },

        declineInvite(token, reason) {
            return this.party.declineInvite(token, reason);
        },

        createInviteLink() {
            return this.party.createInviteLink();
        },

        setFollowLeader(enabled) {
            return this.party.setFollowLeader(enabled);
        },

        setGroupMute(enabled) {
            return this.party.setGroupMute(enabled);
        },

        addWaypoint(label, position) {
            return this.party.addWaypoint(label, position);
        },

        getInviteTargets() {
            return this.party.getInviteTargets();
        }
    }
};
