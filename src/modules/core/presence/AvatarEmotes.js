// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { privacy } from '../users/Privacy.js';
import { BUILTIN_EMOTES, EMOTE_FRAME_TTL, EMOTE_LIBRARY_LIMIT, EMOTE_IMPORT_BATCH_LIMIT, EMOTE_FORMATS, emoteFileFormat, normalizeEmoteFrame, normalizeEmoteOptions, normalizeEmoteParameters, patchEmoteParameters, maskEmotePose } from '../../../../shared/avatar-emotes.js';
import { playerAvatarMotion } from '../../../../shared/avatar-model.js';
import { RESERVED_EMOTE_COMMANDS, normalizeEmoteCommandName, parseEmoteCommand } from '../../../../shared/avatar-emotes.js';
import { builtinEmoteClip, loadEmoteClip } from './AvatarEmoteClip.js';
import { getSpaceEmoteRestrictions } from '../spaces/SpaceUserPolicy.js';

function readLibrary(value) {
    return Array.isArray(value) ? value.slice(0, EMOTE_LIBRARY_LIMIT).filter(item => item
        && /^[a-f0-9]{64}$/.test(item.hash) && item.id === `custom-${item.hash.slice(0, 16)}`
        && typeof item.label === 'string' && item.label.length > 0 && item.label.length <= 64
        && Number.isFinite(item.duration) && item.duration > 0 && item.duration <= 60
        && (item.format === undefined || EMOTE_FORMATS.includes(item.format)))
        .map(({ id, hash, label, duration, format = 'vrma' }) => ({ id, hash, label, duration, format })) : [];
}

export class AvatarEmotes {
    constructor(grid, ctx, now = () => performance.now()) {
        this.grid = grid; this.now = now; this.token = 0; this.remote = new Map();
        this.library = readLibrary(grid.storage?.get?.('emoteLibrary'));
        const saved = grid.storage?.get?.('emotePreferences');
        const legacy = saved?.version === 1 ? null : grid.storage?.get?.('emoteOptions');
        this.options = normalizeEmoteOptions(saved?.version === 1 ? saved.global : legacy);
        this.parameters = new Map([...BUILTIN_EMOTES, ...this.library].map(({ id }) => [id,
            normalizeEmoteParameters(id, saved?.version === 1 && Object.hasOwn(saved.parameters || {}, id) ? saved.parameters[id]
                : ['sit', 'ragdoll'].includes(id) ? undefined : legacy)]));
        this.commands = new Map();
        for (const { id } of [...BUILTIN_EMOTES, ...this.library]) {
            if (saved?.version !== 1 || !Object.hasOwn(saved.commands || {}, id)) continue;
            const name = normalizeEmoteCommandName(saved.commands[id]);
            if (name !== null && !RESERVED_EMOTE_COMMANDS.includes(name)) this.commands.set(id, name);
        }
        // Invalid stored duplicates cannot make one shortcut launch two emotes.
        const claimed = new Map(this.getCommand('think') === 'think' ? [['thinking', 'think']] : []);
        for (const { id } of [...BUILTIN_EMOTES, ...this.library]) {
            const name = this.getCommand(id);
            if (name && claimed.has(name) && claimed.get(name) !== id) this.commands.set(id, '');
            else if (name) claimed.set(name, id);
        }
        this.clipCache = new Map(); this.lastSent = -Infinity;
        this.handler = event => this.receive(event);
        this.bindNetwork();
        grid.modules.on('module:before-unload', ({ id }) => {
            if (id === 'core.network') { this.unbindNetwork(); this.remote.clear(); }
            if (['core.users', 'core.assets', 'core.entities', 'core.scene', 'core.spaces', 'core.physics'].includes(id)) { this.stop(); this.remote.clear(); }
        });
        grid.modules.on('module:loaded', ({ id }) => { if (id === 'core.network') this.bindNetwork(); });
        for (const event of ['context:changed', 'layer:changed']) grid.modules.on(event, () => { this.stop(); this.remote.clear(); });
        grid.modules.on('space:components-changed', () => { this.enforcePolicy(); this.changed(); });
        for (const event of ['module:loaded', 'module:unloaded', 'module:enabled', 'module:disabled']) {
            grid.modules.on(event, ({ id }) => {
                if (id === 'core.physics' && event === 'module:disabled') { this.stop(); this.remote.clear(); }
                if (id === 'core.components' || id === 'core.spaces') { this.enforcePolicy(); this.changed(); }
            });
        }
        grid.hooks?.register?.('files:gc-keep', keep => { for (const item of this.library) keep.add(item.hash); return keep; });
        ctx?.use?.(() => this.destroy());
    }
    get presence() { return this.grid.modules.get('core.presence'); }
    get network() { return this.grid.modules.get('core.network'); }
    get roomId() { return this.network?.api?.chat?.getActiveRoomId?.() || null; }
    get restrictions() { return getSpaceEmoteRestrictions(this.grid); }
    bindNetwork() { this.network?.api?.on?.('avatar-emote', this.handler); }
    unbindNetwork() { this.network?.api?.off?.('avatar-emote', this.handler); }
    changed() { this.grid.modules.emit?.('avatar:emotes-changed', this.status()); }
    list() { return [...BUILTIN_EMOTES.map(item => ({ ...item, builtin: true })), ...this.library.map(item => ({ ...item }))]
        .map(item => ({ ...item, command: this.getCommand(item.id), defaultCommand: this.defaultCommand(item.id) })); }
    defaultCommand(id) { return BUILTIN_EMOTES.some(entry => entry.id === id) ? id : ''; }
    getCommand(id) { return this.commands.get(id) ?? this.defaultCommand(id); }
    commandBindings() {
        const bindings = new Map();
        for (const { id } of [...BUILTIN_EMOTES, ...this.library]) {
            const command = this.getCommand(id);
            if (command) bindings.set(command, id);
        }
        if (this.getCommand('think') === 'think') bindings.set('thinking', 'think');
        return bindings;
    }
    resolveCommand(text) { return parseEmoteCommand(text, this.commandBindings()); }
    setCommand(id, value) {
        if (!this.list().some(entry => entry.id === id)) throw new Error('Unknown emote.');
        const command = normalizeEmoteCommandName(value);
        if (command === null) throw new Error('Use 1–32 letters, numbers, hyphens or underscores, starting with a letter. Leave blank to remove the shortcut.');
        if (RESERVED_EMOTE_COMMANDS.includes(command)) throw new Error(`/${command} is reserved for chat controls.`);
        const bindings = this.commandBindings();
        const conflict = (id === 'think' && command === 'think' ? ['think', 'thinking'] : [command])
            .find(name => name && bindings.has(name) && bindings.get(name) !== id);
        if (conflict) {
            const owner = bindings.get(conflict);
            const label = this.list().find(entry => entry.id === owner)?.label;
            throw new Error(`/${conflict} is already assigned to ${label}. Change that emote’s command first, or reset all slash commands.`);
        }
        const commands = new Map(this.commands);
        if (command === this.defaultCommand(id)) commands.delete(id); else commands.set(id, command);
        this.savePreferences(this.options, this.parameters, commands); this.commands = commands;
        this.changed(); return command;
    }
    resetCommand(id) { return this.setCommand(id, this.defaultCommand(id)); }
    resetCommands() {
        const commands = new Map();
        this.savePreferences(this.options, this.parameters, commands); this.commands = commands;
        this.changed();
    }
    async getAsset(id) {
        const entry = this.library.find(item => item.id === id);
        if (!entry) throw new Error('Choose an imported animation from your emote library.');
        const blob = await this.grid.modules.get('core.storage')?.api?.loadBlob?.(entry.hash);
        if (this.destroyed || !this.library.some(item => item.id === id)) return null;
        if (!blob) throw new Error('Animation bytes are missing. Import the animation file again.');
        return { hash: entry.hash, name: `${entry.label}.${entry.format}`, size: blob.size,
            mimeType: 'application/octet-stream' };
    }
    status() { return { playing: this.active?.label || null, id: this.active?.id || null, loading: !!this.loading,
        holding: !!this.active && !this.active.options.loop && this.active.options.holdLastFrame
            && (this.now() - this.active.started) / 1000 * this.active.options.speed >= this.active.clip.duration,
        options: { ...this.options }, playbackOptions: this.active ? { ...this.active.options } : null,
        restrictions: this.restrictions }; }
    savePreferences(options, parameters = this.parameters, commands = this.commands) {
        const record = { version: 1, global: options, parameters: Object.fromEntries(parameters), commands: Object.fromEntries(commands) };
        if (!this.grid.storage?.set || this.grid.storage.set('emotePreferences', record) === false) throw new Error('Could not save emote preferences.');
    }
    getParameters(id) {
        if (!this.list().some(entry => entry.id === id)) throw new Error('Unknown emote.');
        return normalizeEmoteParameters(id, this.parameters.get(id));
    }
    setParameters(id, patch) {
        patch = patch && typeof patch === 'object' ? patch : {};
        const next = patchEmoteParameters(id, this.getParameters(id), patch);
        const parameters = new Map(this.parameters).set(id, next);
        this.savePreferences(this.options, parameters); this.parameters = parameters;
        if (this.active?.id === id) {
            const updates = Object.fromEntries(Object.keys(next).filter(key => Object.hasOwn(patch || {}, key)).map(key => [key, next[key]]));
            if (Object.hasOwn(patch, 'parts') || Object.hasOwn(patch, 'body')) {
                const live = patchEmoteParameters(id, this.active.options, patch);
                updates.parts = live.parts; updates.body = live.body;
            }
            this.updateActiveOptions(updates);
        }
        this.changed(); return { ...next };
    }
    resetParameters(id) { return this.setParameters(id, normalizeEmoteParameters(id)); }
    updateActiveOptions(value) {
        if (!this.active) return;
        const active = this.active, elapsed = (this.now() - active.started) / 1000 * active.options.speed;
        const playback = { ...active.options, ...value };
        if (!active.options.preview && playback.preview) this.sendFrame(null, active.roomId);
        active.started = this.now() - (active.options.loop ? elapsed % active.clip.duration : Math.min(elapsed, active.clip.duration)) / playback.speed * 1000;
        active.options = playback;
    }
    setOptions(value) {
        const next = normalizeEmoteOptions({ ...this.options, ...value });
        this.savePreferences(next);
        if (Object.hasOwn(value || {}, 'preview')) this.updateActiveOptions({ preview: next.preview });
        this.options = next; this.changed(); return next;
    }
    saveLibrary(next) {
        if (!this.grid.storage?.set || this.grid.storage.set('emoteLibrary', next) === false) throw new Error('Could not save the emote library.');
        this.library = next; this.changed();
    }
    async readImportLibrary(file) {
        if (/\.glb$/i.test(file?.name || '')) {
            const { readGLBAnimationLibrary } = await import('./AvatarGLBAnimation.js');
            return readGLBAnimationLibrary(file);
        }
        if (/\.fbx$/i.test(file?.name || '')) {
            const { readFBXAnimationLibrary } = await import('./AvatarFBXAnimation.js');
            return readFBXAnimationLibrary(file);
        }
        return null;
    }
    async inspectImport(file) {
        const library = await this.readImportLibrary(file);
        return this.destroyed ? null : library?.choices || null;
    }
    async importFile(file, { clipIndex } = {}) {
        let source = null;
        const library = await this.readImportLibrary(file);
        if (this.destroyed) return null;
        if (library) {
            const { exportMotionVRMA } = await import('./AvatarAnimationExport.js');
            const index = clipIndex ?? (library.choices.length === 1 ? 0 : null);
            const motion = await library.load(index);
            source = file; file = exportMotionVRMA(motion, library.choices[index].label);
        }
        const result = await this.saveImportedClip(file, { saveSource: source ? () => this.saveImportSource(source) : null });
        return result?.entry || null;
    }
    async saveImportSource(file) {
        const meta = await this.grid.modules.get('core.inventory')?.api?.addFile?.(file);
        if (!/^[a-f0-9]{64}$/.test(meta?.hash || '')) throw new Error('Could not save the animation library in Inventory.');
    }
    async importLibrary(file, options = {}) {
        if (!/\.(glb|fbx)$/i.test(file?.name || '')) throw new Error('Choose an FBX or GLB animation library to import all clips.');
        return this.importFiles([file], options);
    }
    async importFiles(files, { signal, onProgress } = {}) {
        files = Array.from(files || []);
        if (!files.length || files.length > EMOTE_IMPORT_BATCH_LIMIT) throw new Error(`Select between 1 and ${EMOTE_IMPORT_BATCH_LIMIT} animation files at once.`);
        const current = () => !this.destroyed && !signal?.aborted;
        const result = { imported: [], skipped: [], errors: [], cancelled: false };
        const { exportMotionVRMA } = await import('./AvatarAnimationExport.js');
        for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
            if (!current()) break;
            const file = files[fileIndex], location = { file: file?.name || 'Animation', fileIndex, fileTotal: files.length };
            try {
                onProgress?.({ ...location, stage: 'reading', completed: 0, total: null, label: location.file });
                await new Promise(resolve => setTimeout(resolve, 0));
                if (!current()) break;
                const library = await this.readImportLibrary(file);
                const choices = library?.choices || [{ index: 0, label: location.file }];
                let sourceSaved = false;
                const saveSource = library ? async () => {
                    if (sourceSaved) return;
                    await this.saveImportSource(file); sourceSaved = true;
                } : null;
                for (let completed = 0; completed < choices.length; completed++) {
                    if (!current()) break;
                    const choice = choices[completed];
                    onProgress?.({ ...location, stage: 'importing', completed, total: choices.length, label: choice.label });
                    // Let progress paint and cancellation run between clip conversions.
                    await new Promise(resolve => setTimeout(resolve, 0));
                    if (!current()) break;
                    try {
                        const clip = library ? exportMotionVRMA(await library.load(choice.index), choice.label) : file;
                        const saved = await this.saveImportedClip(clip, { current, saveSource });
                        if (!saved) break;
                        result[saved.duplicate ? 'skipped' : 'imported'].push(saved.entry);
                    } catch (error) {
                        if (!current()) break;
                        result.errors.push({ file: location.file, index: choice.index, label: choice.label, message: error?.message || 'Could not import this clip.' });
                    }
                }
            } catch (error) {
                if (!current()) break;
                result.errors.push({ file: location.file, index: null, label: location.file, message: error?.message || 'Could not read this animation file.' });
            }
        }
        result.cancelled = !current();
        return result;
    }
    async saveImportedClip(file, { current = () => !this.destroyed, saveSource } = {}) {
        if (!current()) return null;
        const format = emoteFileFormat(file?.name);
        if (!format) throw new Error('Choose a .vrma, .fbx or .bvh animation.');
        const clip = await loadEmoteClip(file, { format }); clip.sample(0, 'full');
        if (!current()) return null;
        const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))]
            .map(n => n.toString(16).padStart(2, '0')).join('');
        if (!current()) return null;
        const duplicate = this.library.find(item => item.hash === hash);
        if (duplicate) return { entry: duplicate, duplicate: true };
        if (this.library.length >= EMOTE_LIBRARY_LIMIT) throw new Error(`The emote library is full (${EMOTE_LIBRARY_LIMIT.toLocaleString()} animations). Remove an emote before importing more.`);
        await saveSource?.();
        if (!current()) return null;
        const meta = await this.grid.modules.get('core.inventory')?.api?.addFile?.(file);
        if (!current()) return null;
        if (meta?.hash !== hash) throw new Error('Could not save the animation in Inventory.');
        const concurrent = this.library.find(item => item.hash === hash);
        if (concurrent) return { entry: concurrent, duplicate: true };
        if (this.library.length >= EMOTE_LIBRARY_LIMIT) throw new Error('The emote library is full. The file remains in Inventory.');
        const entry = { id: `custom-${meta.hash.slice(0, 16)}`, hash: meta.hash,
            label: file.name.replace(/\.[^.]+$/, '').trim().slice(0, 64) || 'Animation', duration: clip.duration, format };
        this.saveLibrary([...this.library, entry]); this.cacheClip(entry.hash, clip); return { entry, duplicate: false };
    }
    rename(id, label) {
        if (!this.library.some(entry => entry.id === id)) throw new Error('Only imported emotes can be renamed.');
        label = String(label).trim().slice(0, 64);
        if (!label) throw new Error('Give the emote a name.');
        this.saveLibrary(this.library.map(item => item.id === id ? { ...item, label } : item));
        if (this.active?.id === id) { this.active.label = label; this.changed(); }
    }
    remove(id) {
        if (!this.library.some(entry => entry.id === id)) throw new Error('Only imported emotes can be removed.');
        if (this.active?.id === id) this.stop();
        this.clipCache.delete(this.library.find(item => item.id === id)?.hash);
        this.saveLibrary(this.library.filter(item => item.id !== id));
        this.parameters.delete(id);
        this.commands.delete(id);
    }
    cacheClip(hash, clip) {
        this.clipCache.delete(hash); this.clipCache.set(hash, clip);
        while (this.clipCache.size > 4) this.clipCache.delete(this.clipCache.keys().next().value);
    }
    async play(id, options = {}) {
        const entry = this.list().find(item => item.id === id || item.label.toLowerCase() === String(id).toLowerCase());
        if (!entry) throw new Error('Unknown emote. Open /emotes to see the available animations.');
        const reason = this.restrictions[entry.builtin ? 'builtin' : 'custom'];
        if (reason) throw new Error(reason);
        const manager = this.presence?.manager;
        if (this.destroyed || manager?._paused || !manager?.selfAvatar?._avatarLease) throw new Error('Select a loaded VRM avatar to play an emote.');
        const token = ++this.token, roomId = this.roomId;
        const selection = manager.selfAvatar._avatarModelKey;
        this.loading = true; this.loadingEntry = entry; this.changed();
        try {
            let clip = entry.builtin ? manager.selfAvatar._avatarLease.getBuiltinEmoteClip?.(entry.id) || builtinEmoteClip(entry.id) : this.clipCache.get(entry.hash);
            if (entry.builtin && !clip) throw new Error('This avatar gesture is not ready yet.');
            if (!clip) {
                const blob = await this.grid.modules.get('core.storage')?.api?.loadBlob?.(entry.hash);
                if (!blob) throw new Error('Animation bytes are missing. Import the animation file again.');
                const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))]
                    .map(n => n.toString(16).padStart(2, '0')).join('');
                if (hash !== entry.hash) throw new Error('Animation integrity check failed.');
                clip = await loadEmoteClip(blob, { format: entry.format });
            }
            if (this.destroyed || token !== this.token || this.roomId !== roomId
                || this.presence?.manager?._paused || this.presence?.manager?.selfAvatar?._avatarModelKey !== selection) return null;
            const current = this.list().find(item => item.id === entry.id);
            if (!current) return null;
            const reason = this.restrictions[current.builtin ? 'builtin' : 'custom'];
            if (reason) throw new Error(reason);
            if (entry.hash) this.cacheClip(entry.hash, clip);
            this.active?.clip.dispose?.();
            clip.begin?.();
            this.active = { ...current, clip, started: this.now(), selection, roomId,
                options: { ...patchEmoteParameters(entry.id, this.getParameters(entry.id), options),
                    preview: typeof options.preview === 'boolean' ? options.preview : this.options.preview }, session: crypto.randomUUID(), sampledAt: this.now() };
            this.lastSent = -Infinity;
            this.changed(); return { ...current };
        } finally { if (token === this.token) { this.loading = false; this.loadingEntry = null; this.changed(); } }
    }
    stop() {
        ++this.token; this.loading = false; this.loadingEntry = null;
        this.clearPlayback();
        this.changed();
    }
    clearPlayback() {
        const active = this.active;
        this.active = null; this.frame = null;
        active?.clip.dispose?.();
        if (active && !active.options.preview) this.sendFrame(null, active.roomId);
    }
    getFrame(publicKey = null) {
        if (this.destroyed || this.presence?.manager?._paused) return null;
        const restrictions = this.restrictions;
        if (!publicKey) return this.active && restrictions[this.active.builtin ? 'builtin' : 'custom'] ? null : this.frame || null;
        const entry = this.remote.get(publicKey);
        if (!entry?.frame || this.now() - entry.received >= EMOTE_FRAME_TTL || !this.eligible(publicKey)
            || !this.frameAllowed(entry.frame, restrictions)) return null;
        if (!restrictions.custom) return entry.frame;
        // When custom motion is forbidden, a sender's builtin label is not
        // permission to supply arbitrary joint poses. Sample our own gesture.
        const { id, time, parameters, ragdoll } = entry.frame.emote;
        const avatar = this.presence?.manager?.avatarEntities?.get(publicKey);
        const clip = avatar?._avatarLease?.getBuiltinEmoteClip?.(id) || (entry.clip ||= builtinEmoteClip(id));
        if (!clip) return null;
        return { ...entry.frame, ...maskEmotePose(clip.sample(time, parameters.body, { ...parameters, ragdoll, session: entry.frame.id }), parameters.parts), body: parameters.body };
    }
    frameAllowed(frame, restrictions = this.restrictions) {
        if (!frame || (!restrictions.custom && !restrictions.builtin)) return true;
        return !!frame.emote && !restrictions[frame.emote.type];
    }
    enforcePolicy() {
        const restrictions = this.restrictions;
        let changed = false;
        if (this.active && restrictions[this.active.builtin ? 'builtin' : 'custom']) {
            this.clearPlayback(); changed = true;
        }
        if (this.loadingEntry && restrictions[this.loadingEntry.builtin ? 'builtin' : 'custom']) {
            ++this.token; this.loading = false; this.loadingEntry = null; changed = true;
        }
        for (const entry of this.remote.values()) if (!this.frameAllowed(entry.frame, restrictions)) entry.frame = null;
        if (changed) this.changed();
    }
    eligible(key, peerId = null) {
        const peer = this.network?.api?.getPeers?.().find(item => item.publicKey === key && (!peerId || item.id === peerId));
        if (!peer || this.network?.manager?.blockedPeers?.has(peer.id) || this.network?.manager?.blockedPeers?.has(key)) return false;
        if (!this.presence?.api?.isColocated?.(key, { requireActivity: true })) return false;
        const context = this.grid.modules.get('core.spaces')?.api?.getContext?.();
        return context?.type !== 'personal'
            || this.grid.modules.get('core.permissions')?.api?.canUserVisitLayer?.(key, context.targetLayer ?? 0) === true;
    }
    receive(event) {
        if (this.destroyed || this.presence?.manager?._paused || event?.verified !== true || !event.signature
            || !this.eligible(event.signer, event.fromPeerId) || event.payload?.roomId !== this.roomId) return false;
        const previous = this.remote.get(event.signer), now = this.now();
        const clock = event.clockId === event.receiverClockId ? event.receivedNetworkAt : Date.now();
        if (!Number.isFinite(event.timestamp) || !Number.isFinite(clock) || Math.abs(clock - event.timestamp) > 3000
            || event.timestamp <= (previous?.timestamp ?? -Infinity)
            || (event.payload.frame !== null && previous && now - previous.received < 50)) return false;
        const frame = event.payload.frame === null ? null : normalizeEmoteFrame(event.payload.frame);
        if (event.payload.frame !== null && !frame) return false;
        if (!this.frameAllowed(frame)) return false;
        if (!previous && this.remote.size >= 256) return false;
        const clip = previous?.frame?.emote?.id === frame?.emote?.id ? previous?.clip : null;
        if (!clip) previous?.clip?.dispose?.();
        this.remote.set(event.signer, { frame, clip, timestamp: event.timestamp, received: now }); return true;
    }
    sendFrame(frame, roomId = this.roomId) {
        // Never queue animation frames offline or let asynchronous signing
        // build an unbounded backlog. The next tick supplies the newest pose.
        if (privacy(this.grid)?.settings.pose === false || this.sending || this.network?.api?.getConnectionStatus?.() !== 'connected' || !roomId) return;
        const peers = (this.network.api.getPeers?.() || []).filter(peer => this.eligible(peer.publicKey, peer.id));
        this.sending = true;
        Promise.allSettled(peers.map(peer => this.network?.api?.sendSignedToPeer?.(peer.id, 'avatar-emote', { roomId, frame })))
            .finally(() => { this.sending = false; });
    }
    update() {
        if (!this.active && !this.loadingEntry && !this.remote.size) return;
        this.enforcePolicy();
        if (!this.active && !this.remote.size) return;
        const peers = new Set((this.network?.api?.getPeers?.() || []).map(peer => peer.publicKey));
        for (const key of this.remote.keys()) if (!peers.has(key)) this.remote.delete(key);
        const active = this.active;
        if (!active) return;
        const scene = this.grid.modules.get('core.scene'), motion = playerAvatarMotion(scene);
        const elapsed = (this.now() - active.started) / 1000 * active.options.speed;
        if (this.presence?.manager?._paused || active.roomId !== this.roomId
            || this.presence?.manager?.selfAvatar?._avatarModelKey !== active.selection
            || (!active.options.loop && !active.options.holdLastFrame && elapsed >= active.clip.duration)
            || (active.options.body === 'full' && !active.options.overrideLocomotion
                && ['walk', 'run', 'jump', 'crouch', 'crouchWalk'].includes(motion))) { this.stop(); return; }
        const time = active.options.loop ? elapsed % active.clip.duration : Math.min(elapsed, active.clip.duration);
        const fade = Math.min(1, active.id === 'ragdoll' ? 1 : elapsed / 0.2,
            active.options.loop || active.options.holdLastFrame ? 1 : (active.clip.duration - elapsed) / 0.2);
        const delta = Math.max(0, (this.now() - active.sampledAt) / 1000 * active.options.speed);
        active.sampledAt = this.now();
        const pose = active.clip.sample(time, active.options.body, { ...active.options, delta });
        const ragdoll = active.id === 'ragdoll' ? active.clip.getPhysicsStart?.() : null;
        this.frame = { ...maskEmotePose(pose, active.options.parts), id: active.session, label: active.label,
            weight: Math.max(0, fade), faceWeight: this.options.faceBlend, body: active.options.body,
            emote: active.builtin ? { type: 'builtin', id: active.id, time, parameters: normalizeEmoteParameters(active.id, active.options),
                ...(ragdoll ? { ragdoll } : {}) } : { type: 'custom' } };
        const holding = !active.options.loop && active.options.holdLastFrame && elapsed >= active.clip.duration;
        if (!!active.holding !== holding) { active.holding = holding; this.changed(); }
        if (!active.options.preview && this.now() - this.lastSent >= 100) {
            this.lastSent = this.now(); this.sendFrame(this.frame);
        }
    }
    destroy() {
        if (this.destroyed) return;
        this.stop(); this.destroyed = true; this.unbindNetwork(); this.remote.clear(); this.clipCache.clear();
    }
}
