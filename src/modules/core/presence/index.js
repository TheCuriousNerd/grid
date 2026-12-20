// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { AVATAR_LIMITS_SETTING } from '../../../../shared/avatar-limits.js';
import { ACTIVE_AVATAR } from './AvatarEditing.js';
import { PresenceManager } from './PresenceManager.js';
import { AvatarEntity } from './entities/AvatarEntity.js';
import { collectUserRecords, formatUserRecord } from '../console/CommandUtils.js';
import { normalizeAvatarTracking } from '../../../../shared/avatar-tracking.js';
import { normalizeAvatarPhysics } from '../../../../shared/avatar-emotes.js';
import { AvatarEmotes } from './AvatarEmotes.js';
import { AvatarTrackingStream } from './AvatarTrackingStream.js';

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        this.trackingSettings = normalizeAvatarTracking(grid.storage?.get?.('vmcTracking'));
        this.physicsSettings = Object.fromEntries(Object.entries(grid.storage?.get?.('avatarPhysics') || {})
            .filter(([hash]) => /^[a-f0-9]{64}$/.test(hash)).slice(-128).map(([hash, value]) => [hash, normalizeAvatarPhysics(value)]));
        this.api.setTrackingFrame = this.api.setTrackingFrame.bind(this);
        this.api.setXRTrackingTargets = this.api.setXRTrackingTargets.bind(this);
        console.log('core.presence loading...');

        // This module owns the avatar entity type; registering it here
        // (not in the Engine) means a hot reload refreshes the class.
        const entities = grid.modules.get('core.entities');
        entities?.api?.registerType?.('core:avatar', AvatarEntity, {
            owner: grid.moduleId,
            replace: true,
            flatlandPresentation: 'ground'
        });

        grid.hooks?.register?.('files:gc-keep', keep => {
            const model = grid.modules.get('core.users')?.api?.getCurrentUser?.()?.avatarModel;
            for (const hash of [model?.hash, model?.fallback?.hash]) {
                if (/^[a-f0-9]{64}$/.test(hash || '')) keep.add(hash);
            }
            return keep;
        });
        const bridge = globalThis.window?.gridDesktop?.vmc;
        ctx?.use?.(bridge?.onFrame?.(frame => {
            this.api.setTrackingFrame(frame, { source: 'vmc' });
        }) || (() => {}));
        ctx?.use?.(() => { bridge?.stop?.().catch(() => {}); });
        this.manager = new PresenceManager(grid);
        await this.manager.init();
        this.emotes = new AvatarEmotes(grid, ctx);
        this.trackingStream = new AvatarTrackingStream(grid, ctx);
        grid.modules.on('settings:changed', ({ key } = {}) => {
            if (key !== AVATAR_LIMITS_SETTING) return;
            const manager = grid.modules.get('core.presence')?.manager;
            for (const entity of [manager?.selfAvatar, ...(manager?.avatarEntities?.values?.() || [])]) {
                entity?.setAvatarModel?.(entity.data.avatarModel, { retry: true });
            }
        });

        // Bind API methods
        this.api.getLocalPresence = this.api.getLocalPresence.bind(this);
        this.api.getTrackingSettings = this.api.getTrackingSettings.bind(this);
        this.api.setTrackingSettings = this.api.setTrackingSettings.bind(this);
        this.api.getRemoteTrackingFrame = this.api.getRemoteTrackingFrame.bind(this);
        this.api.setStatus = this.api.setStatus.bind(this);
        this.api.setAvailability = this.api.setAvailability.bind(this);
        this.api.setSpeaking = this.api.setSpeaking.bind(this);
        this.api.setGazeTarget = this.api.setGazeTarget.bind(this);
        this.api.setActivity = this.api.setActivity.bind(this);
        this.api.getRemotePresences = this.api.getRemotePresences.bind(this);
        this.api.getPresence = this.api.getPresence.bind(this);
        this.api.getAvatarEntity = this.api.getAvatarEntity.bind(this);
        this.api.setAvatarBoneDisplay = this.api.setAvatarBoneDisplay.bind(this);
        this.api.isColocated = this.api.isColocated.bind(this);
        this.api.getColocatedPublicKeys = this.api.getColocatedPublicKeys.bind(this);
        this.api.setBroadcastRate = this.api.setBroadcastRate.bind(this);
        this.api.on = this.api.on.bind(this);
        this.api.off = this.api.off.bind(this);
        for (const name of ['listEmotes', 'getEmoteAsset', 'getEmoteStatus', 'setEmoteOptions', 'getEmoteParameters', 'setEmoteParameters', 'resetEmoteParameters', 'resolveEmoteCommand', 'setEmoteCommand', 'resetEmoteCommand', 'resetEmoteCommands', 'importEmote', 'renameEmote', 'removeEmote',
            'playEmote', 'stopEmote', 'getEmoteFrame', 'inspectEmoteImport', 'importEmoteLibrary', 'importEmoteFiles', 'getAvatarPhysicsSettings', 'setAvatarPhysicsSettings', 'getAvatarPhysicsStatus', 'resetAvatarPhysics']) {
            this.api[name] = this.api[name].bind(this);
        }

        this._registerConsoleCommands(grid, ctx);
    },

    _registerConsoleCommands(grid, ctx) {
        const consoleApi = grid.modules.get('core.console')?.api;
        if (!consoleApi?.registerCommand) return;

        const register = (name, callback, help, metadata) => {
            const dispose = consoleApi.registerCommand(name, callback, help, {
                owner: grid.moduleId,
                ...metadata
            });
            if (dispose) ctx?.use?.(dispose);
        };
        const say = (message, color = '#cbd5e1', level = 'log') =>
            grid.modules.get('core.console')?.api?.log?.(message, color, level);

        register('vmc', async args => {
            const bridge = globalThis.window?.gridDesktop?.vmc;
            if (!bridge) { say('VMC receiving requires the Grid desktop app with OSC support.'); return; }
            const action = args[0] || 'status';
            if (!['start', 'stop', 'status'].includes(action) || args.length > (action === 'start' ? 2 : 1)) {
                say('Usage: vmc start [1024–65535] | stop | status'); return;
            }
            try {
                const status = await (action === 'start' ? bridge.start(args[1] === undefined ? 39539 : Number(args[1])) : bridge[action]());
                if (action === 'stop') { this.manager?.selfAvatar?._avatarLease?.setTrackingFrame?.({ bones: [], expressions: [] }); }
                const counts = Number.isSafeInteger(status.framesDelivered)
                    ? ` · ${status.boneCount || 0} bones · ${status.expressionCount || 0} facial channels · ${status.framesDelivered} validated frames`
                    : '';
                say(status.running ? `VMC receiving on 127.0.0.1:${status.port || 'active port'}${counts}` : 'VMC receiver stopped.');
            } catch (error) { say(`VMC: ${error.message}`, '#ff7272', 'error'); }
        }, 'Receive local OSC/VMC bone rotations and facial expressions (desktop only)', {
            usage: 'vmc start [port] | stop | status', category: 'Users'
        });

        register('who', (args) => {
            const query = args.join(' ').trim();
            const records = collectUserRecords(grid)
                .filter((record) => matchesUserSearch(record, query));
            say(`${records.length}${query ? ` matching '${query}'` : ''} known users`, '#67d8ef', 'info');
            for (const record of records) {
                const availability = record.presence?.availability
                    || record.presence?.status
                    || record.peer?.status
                    || 'unknown';
                const activity = record.presence?.activity?.label;
                say(`  ${formatUserRecord(record)} | ${availability}${activity ? ` | ${activity}` : ''}`);
            }
        }, 'List local and known remote users, including whether they are in this space', {
            usage: 'who [query]',
            examples: ['who', 'who alex'],
            category: 'Users'
        });

        register('me', () => {
            const record = collectUserRecords(grid).find((candidate) => candidate.local);
            if (!record) {
                say('Your local user profile is unavailable.', '#ff7272', 'error');
                return;
            }
            say(record.name, '#67d8ef', 'info');
            if (record.userId || record.id) say(`  User ID: ${record.userId || record.id}`);
            if (record.publicKey) say(`  Public key: ${record.publicKey}`);
            const availability = record.presence?.availability || record.presence?.status;
            if (availability) say(`  Availability: ${availability}`);
            if (record.presence?.activity?.label) say(`  Activity: ${record.presence.activity.label}`);
        }, 'Show your local user identity and presence status', {
            usage: 'me',
            examples: ['me'],
            category: 'Users'
        });
    },

    // Broadcasting rides the engine loop (worker-backed while hidden)
    // instead of its own timer, which browsers throttle in background tabs.
    onUpdate(deltaTime) {
        this.manager?.update?.(deltaTime);
        this.emotes?.update();
        this.manager?.selfAvatar?._avatarLease?.applyRagdollFrame?.(this.emotes?.getFrame(), deltaTime);
        this.trackingStream?.update();
        const settings = this.api.getAvatarPhysicsSettings();
        if (this.manager?.localPresence && JSON.stringify(this.manager.localPresence.avatarPhysics) !== JSON.stringify(settings)) {
            this.manager.localPresence.avatarPhysics = settings;
            this.manager._markAppearanceChanged();
        }
    },

    onDisable() {
        this.emotes?.stop(); this.emotes?.remote.clear();
        globalThis.window?.gridDesktop?.vmc?.stop?.().catch(() => {});
        this.manager?.selfAvatar?._avatarLease?.setXRTrackingTargets?.(null);
        this.manager?.selfAvatar?._avatarLease?.setTrackingFrame?.({ bones: [], expressions: [] });
        this.manager._paused = true;
        this.trackingStream?.clear(); this.trackingStream?.update();
        for (const entity of [this.manager.selfAvatar, ...this.manager.avatarEntities.values()]) {
            if (entity) entity[ACTIVE_AVATAR] = false;
            entity?.pauseAvatarModel?.(true);
            if (entity?.mesh) entity.mesh.visible = false;
        }
    },

    onEnable() {
        this.manager._paused = false;
        for (const entity of [this.manager.selfAvatar, ...this.manager.avatarEntities.values()]) {
            if (entity) entity[ACTIVE_AVATAR] = true;
            entity?.pauseAvatarModel?.(false);
            if (entity?.mesh) entity.mesh.visible = true;
        }
        if (this.manager._shouldShowSelfAvatar()) this.manager._ensureSelfAvatar();
        for (const presence of this.manager.remotePresences.values()) {
            if (!this.manager.avatarEntities.has(presence.publicKey)) this.manager._spawnAvatar(presence);
        }
        this.manager._refreshAvatarVisibility();
        this.manager._syncSelfAvatarVisibility();
    },

    onUnload(grid) {
        this.emotes?.destroy(); this.emotes = null;
        this.trackingStream?.destroy(); this.trackingStream = null;
        if (this.manager) {
            this.manager.destroy();
        }
    },

    api: {
        listEmotes() { return this.emotes?.list() || []; },
        getEmoteAsset(id) { return this.emotes?.getAsset(id); },
        getEmoteStatus() { return this.emotes?.status() || { playing: null }; },
        setEmoteOptions(value) { return this.emotes?.setOptions(value); },
        getEmoteParameters(id) { return this.emotes?.getParameters(id); },
        setEmoteParameters(id, patch) { return this.emotes?.setParameters(id, patch); },
        resetEmoteParameters(id) { return this.emotes?.resetParameters(id); },
        resolveEmoteCommand(text) { return this.emotes?.resolveCommand(text) || null; },
        setEmoteCommand(id, value) { return this.emotes?.setCommand(id, value); },
        resetEmoteCommand(id) { return this.emotes?.resetCommand(id); },
        resetEmoteCommands() { return this.emotes?.resetCommands(); },
        inspectEmoteImport(file) { return this.emotes?.inspectImport(file); },
        importEmote(file, options) { return this.emotes?.importFile(file, options); },
        importEmoteFiles(files, options) { return this.emotes?.importFiles(files, options); },
        importEmoteLibrary(file, options) { return this.emotes?.importLibrary(file, options); },
        renameEmote(id, label) { return this.emotes?.rename(id, label); },
        removeEmote(id) { return this.emotes?.remove(id); },
        playEmote(id, options) { return this.emotes?.play(id, options); },
        stopEmote() { this.emotes?.stop(); },
        getEmoteFrame(publicKey) { return this.emotes?.getFrame(publicKey) || null; },
        getAvatarPhysicsSettings() {
            const hash = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.avatarModel?.hash;
            return normalizeAvatarPhysics(this.physicsSettings?.[hash]);
        },
        setAvatarPhysicsSettings(patch) {
            const hash = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.avatarModel?.hash;
            if (!/^[a-f0-9]{64}$/.test(hash || '')) throw new Error('Select a VRM avatar first.');
            const next = normalizeAvatarPhysics({ ...this.api.getAvatarPhysicsSettings(), ...patch });
            const settings = { ...this.physicsSettings, [hash]: next };
            const bounded = Object.fromEntries(Object.entries(settings).slice(-128));
            if (!this.grid.storage?.set || this.grid.storage.set('avatarPhysics', bounded) === false) throw new Error('Could not save avatar physics.');
            this.physicsSettings = bounded;
            this.grid.modules.emit?.('avatar:physics-changed', next);
            return next;
        },
        getAvatarPhysicsStatus() { return this.manager?.selfAvatar?._avatarLease?.getPhysicsStatus?.() || null; },
        resetAvatarPhysics() { this.manager?.selfAvatar?._avatarLease?.resetPhysics?.(); },
        // Local validated input seam shared by OSC and future tracking modules.
        setTrackingFrame(frame, { source = 'model' } = {}) {
            if (this.manager?._paused) return false;
            return this.manager?.selfAvatar?._avatarLease?.setTrackingFrame?.(frame, this.trackingSettings, source) ?? false;
        },
        setXRTrackingTargets(targets) {
            if (this.manager?._paused) return false;
            return this.manager?.selfAvatar?._avatarLease?.setXRTrackingTargets?.(targets) ?? false;
        },
        getTrackingSettings() { return normalizeAvatarTracking(this.trackingSettings); },
        getRemoteTrackingFrame(publicKey) { return this.trackingStream?.getFrame(publicKey) || null; },
        setTrackingSettings(patch) {
            const next = normalizeAvatarTracking({ ...this.trackingSettings, ...patch });
            if (!this.grid.storage?.set || this.grid.storage.set('vmcTracking', next) === false) throw new Error('Could not save tracking settings.');
            this.trackingSettings = next;
            this.manager?.selfAvatar?._avatarLease?.setTrackingOptions?.(next);
            this.trackingStream?.invalidateLocal();
            return normalizeAvatarTracking(next);
        },
        // Get current user's presence data
        getLocalPresence() {
            return this.manager.getLocalPresence();
        },

        // Set status: 'active', 'idle', 'away'
        setStatus(status) {
            this.manager.setStatus(status);
        },

        setAvailability(status) {
            this.manager.setAvailability(status);
        },

        // Set speaking state for voice activity
        setSpeaking(speaking, audioLevel = 0) {
            this.manager.setSpeaking(speaking, audioLevel);
        },

        // Set gaze target (world position or entity)
        setGazeTarget(target, entityId = null) {
            this.manager.setGazeTarget(target, entityId);
        },

        setActivity(activity) {
            this.manager.setActivity(activity);
        },

        // Get all remote user presences
        getRemotePresences() {
            return this.manager.getRemotePresences();
        },

        // Get specific user's presence by public key
        getPresence(publicKey) {
            return this.manager.getPresence(publicKey);
        },

        // Get avatar entity for a user
        getAvatarEntity(publicKey) {
            return this.manager.getAvatarEntity(publicKey);
        },

        setAvatarBoneDisplay(entityId, value) {
            return this.manager.setAvatarBoneDisplay(entityId, value);
        },

        // Whether a remote user reports being in the space we are in. Pass
        // { requireActivity: true } when an unplaceable peer must count as
        // "not here" rather than "probably here".
        isColocated(publicKey, options = {}) {
            return this.manager.isColocated(publicKey, options);
        },

        getColocatedPublicKeys(options = {}) {
            return this.manager.getColocatedPublicKeys(options);
        },

        // Set broadcast rate in Hz
        setBroadcastRate(hz) {
            this.manager.setBroadcastRate(hz);
        },

        // Event listeners
        on(event, callback) {
            this.manager.on(event, callback);
        },

        off(event, callback) {
            this.manager.off(event, callback);
        }
    }
};

function matchesUserSearch(record, query) {
    const folded = String(query || '').trim().toLocaleLowerCase();
    if (!folded) return true;
    return [
        record?.name,
        record?.publicKey,
        record?.peerId,
        record?.userId,
        record?.id,
        record?.presence?.availability,
        record?.presence?.status,
        record?.presence?.activity?.label
    ].some((value) => String(value || '').toLocaleLowerCase().includes(folded));
}
