// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const scopeKey = (space) => JSON.stringify([space?.owner || null, Number(space?.layerId)]);

/** Temporary space activation, separate from the profile's personal enable choice. */
export class SpaceModuleUsage {
    constructor(manager) {
        this.manager = manager;
        this.claims = new Map();
        this.records = new Map();
        this.manualOff = new Set();
        this.queue = Promise.resolve();
    }

    run(task) {
        const result = this.queue.then(task, task);
        this.queue = result.catch(() => {});
        return result;
    }

    currentSpace() {
        const context = this.manager.get('core.spaces')?.api?.getContext?.();
        return context ? { owner: context.owner, layerId: context.targetLayer } : null;
    }

    installed(id) { return this.manager.getInstalled().find((entry) => entry.id === id); }

    requires(moduleId, dependencyId, seen = new Set()) {
        if (moduleId === dependencyId) return true;
        if (seen.has(moduleId)) return false;
        seen.add(moduleId);
        return this.manager._requiredDeps(this.manager.manifests.get(moduleId)).some((dependency) =>
            this.requires(dependency, dependencyId, seen));
    }

    usage(id) {
        const space = this.currentSpace();
        if (!space) return null;
        const current = scopeKey(space);
        const claims = [...this.claims.values()].filter((claim) => this.requires(claim.id, id)
            && !claim.pending && scopeKey(claim.space) === current);
        return claims.length ? { id, count: claims.length, keepEnabled: this.records.get(id)?.keepEnabled === true } : null;
    }

    noteChoice(id, enabled) {
        const record = this.records.get(id);
        if (record) record.keepEnabled = enabled;
        if (enabled) this.manualOff.delete(id);
        else if (record) this.manualOff.add(id);
    }

    async confirmDisable(id) {
        if (!this.usage(id)) return true;
        const snapshot = () => JSON.stringify([scopeKey(this.currentSpace()),
            [...this.claims.entries()].filter(([, claim]) => this.requires(claim.id, id))]);
        const signature = snapshot();
        const accepted = await this.manager.get('core.ui')?.api?.confirm?.({
            title: 'Disable a space module?', confirmLabel: 'Disable module',
            message: `${id} is required by the current space. Disabling it may break its game mode, objects, or other features. It will stay off until you enable it or join the space again.`
        });
        return accepted === true && signature === snapshot();
    }

    acquire({ id, space, componentId, forceEnable = true, pending = false, code, integrity, artifact, isCurrent = () => true }) {
        return this.run(async () => {
            const manager = this.manager;
            const epoch = manager._safeModeEpoch;
            const current = () => epoch === manager._safeModeEpoch && isCurrent();
            if (!current()) return false;
            const token = JSON.stringify([scopeKey(space), componentId, id]);
            const previous = this.claims.get(token);
            let record = this.records.get(id);
            const entry = this.installed(id);
            if (!record) {
                // Stop now, a session pause, or a failed load does not change an
                // installed module's saved personal enabled preference. Newly
                // received source still starts disabled outside the space.
                record = { keepEnabled: !manager.getDisabledIds().includes(id)
                    && (!!entry || manager.getState(id) === 'active') };
                this.records.set(id, record);
            }
            if (!manager.has(id) && !entry) {
                if (typeof code !== 'string') throw new Error(`No reviewed source is available for ${id}`);
                const previousDisabled = manager.getDisabledIds();
                try {
                    manager._persistDisabled(id, true);
                    const loaded = forceEnable
                        ? await manager.installFromCode(code, { id, externalOnly: true, integrity, artifact, keepDisabled: true })
                        : await manager._retainSpaceModuleSource(code, { id, integrity, artifact, isCurrent: current });
                    if (!loaded) throw new Error(`Loading ${id} was blocked`);
                } catch (error) {
                    if (epoch === manager._safeModeEpoch) {
                        manager.get('core.storage')?.api?.set?.('disabledModules', previousDisabled);
                    }
                    if (![...this.claims.values()].some((claim) => claim.id === id)) this.records.delete(id);
                    throw error;
                }
            }
            if (!current()) {
                if (epoch === manager._safeModeEpoch && manager.getState(id) === 'active' && !record.keepEnabled) {
                    await manager.setEnabled(id, false, { persist: true, spaceAutomatic: true });
                    if (this.installed(id)) await manager.unloadModule(id, { spaceAutomatic: true });
                }
                if (![...this.claims.values()].some((claim) => claim.id === id)) this.records.delete(id);
                return false;
            }
            if (!forceEnable) {
                await this.releaseToken(token);
                // Another card (or module dependency) may still own activation.
                await this.cleanupOrphans();
                return true;
            }
            if (!record.keepEnabled && this.installed(id)) manager._persistDisabled(id, true);
            this.claims.set(token, { id, space, componentId, pending: previous?.pending === false ? false : pending });
            if (!this.manualOff.has(id) || !previous) {
                this.manualOff.delete(id);
                if (!manager.has(id)) {
                    const loaded = await manager._loadInstalledEntry(this.installed(id), 'space');
                    if (!loaded) throw new Error(`Loading ${id} was blocked`);
                } else if (manager.getState(id) === 'disabled') {
                    await manager.setEnabled(id, true, { spaceAutomatic: true });
                }
            }
            if (!current()) {
                if (epoch !== manager._safeModeEpoch && manager.has(id)) {
                    await manager.unloadModule(id, { force: true }).catch(() => {});
                    manager._persistDisabled(id, true);
                }
                await this.releaseToken(token);
                return false;
            }
            manager.emit('module:space-usage-changed', { id });
            return true;
        });
    }

    async releaseToken(token) {
        const claim = this.claims.get(token);
        if (!claim) return;
        this.claims.delete(token);
        await this.cleanupOrphans();
        this.manager.emit('module:space-usage-changed', { id: claim.id });
    }

    async cleanupOrphans() {
        // Dependencies must outlive their consumers, including several modules
        // prepared before a later requirement cancels a join.
        const ids = [...this.records.keys()].sort((a, b) =>
            this.manager.loadOrder.indexOf(b) - this.manager.loadOrder.indexOf(a));
        for (const id of ids) {
            if ([...this.claims.values()].some((claim) => claim.id === id)) continue;
            const record = this.records.get(id);
            const personallyEnabled = record?.keepEnabled
                || (this.installed(id) && !this.manager.getDisabledIds().includes(id));
            if (!personallyEnabled && this.manager.has(id) && this.manager.getDependents(id).length) continue;
            if (!personallyEnabled && this.manager.has(id)) {
                await this.manager.setEnabled(id, false, {
                    persist: !!this.installed(id), spaceAutomatic: true
                });
                if (this.installed(id)) await this.manager.unloadModule(id, { spaceAutomatic: true });
            }
            this.records.delete(id);
            this.manualOff.delete(id);
        }
    }

    finalize(space, success) {
        return this.run(async () => {
            success = success && scopeKey(this.currentSpace()) === scopeKey(space)
                && this.manager.getState('core.components') !== 'disabled';
            for (const [token, claim] of this.claims) {
                if (!claim.pending || scopeKey(claim.space) !== scopeKey(space)) continue;
                if (success) {
                    claim.pending = false;
                    this.manager.emit('module:space-usage-changed', { id: claim.id });
                }
                else await this.releaseToken(token);
            }
        });
    }

    sync() {
        return this.run(async () => {
            const spaces = this.manager.get('core.spaces')?.api;
            if (!spaces?.getContext) return; // dependency is between reload generations
            const current = scopeKey(this.currentSpace());
            const components = spaces.getSpaceComponents?.(spaces.getActiveLayer?.()) || [];
            const enabled = this.manager.getState('core.components') !== 'disabled';
            for (const [token, claim] of this.claims) {
                if (claim.pending) continue;
                const configured = enabled && scopeKey(claim.space) === current && components.some((component) =>
                    component.id === claim.componentId && component.type === 'space-required-module'
                    && component.enabled !== false
                    && (component.properties?.moduleId?.trim() === claim.id
                        || component.properties?.modules?.some((entry) => entry?.moduleId?.trim() === claim.id))
                    && component.properties?.forceEnable !== false);
                if (!configured) await this.releaseToken(token);
            }
            await this.cleanupOrphans();
        });
    }

    clear() {
        this.claims.clear();
        this.records.clear();
        this.manualOff.clear();
    }
}
