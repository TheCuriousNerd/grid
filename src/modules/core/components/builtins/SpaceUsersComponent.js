export class SpaceUsersComponentRuntime {
    constructor(context) {
        this.context = context;
        this.destroyed = false;
        this.needsUpdate = false;
        this.displacedWalkMode = null;
        this.activeEnforcedMode = null;
    }

    _getEnforcedMode() {
        const mode = this.context.getComponent()?.properties?.enforceMode;
        return mode === 'fly' || mode === 'walk' ? mode : 'none';
    }

    _applyMode(mode, { enforced = false } = {}) {
        if (this.destroyed) return false;
        const scene = this.context.grid.modules.get('core.scene');
        if (!scene?.api?.setWalkMode) {
            throw new Error('User movement controls are unavailable');
        }
        const walk = mode === 'walk';
        if (scene.api.getWalkMode?.() === walk) return true;
        scene.api.setWalkMode(walk, enforced
            ? { persist: false, updatePreference: false }
            : { persist: false });
        return true;
    }

    _applyEntryMode() {
        const properties = this.context.getComponent()?.properties || {};
        const enforcedMode = this._getEnforcedMode();
        return this._applyMode(
            enforcedMode === 'none' ? properties.startingMode : enforcedMode,
            { enforced: enforcedMode !== 'none' }
        );
    }

    _restoreDisplacedMode() {
        if (typeof this.displacedWalkMode !== 'boolean') return false;
        const restoreWalkMode = this.displacedWalkMode;
        this.displacedWalkMode = null;
        this.activeEnforcedMode = null;
        return this._applyMode(restoreWalkMode ? 'walk' : 'fly', { enforced: true });
    }

    _syncEnforcement() {
        const enforcedMode = this._getEnforcedMode();
        this.needsUpdate = enforcedMode !== 'none';
        if (!this.needsUpdate) return this._restoreDisplacedMode();

        const scene = this.context.grid.modules.get('core.scene');
        if (!scene?.api?.getWalkMode) {
            throw new Error('User movement controls are unavailable');
        }
        const currentWalkMode = scene.api.getWalkMode() === true;
        const desiredWalkMode = enforcedMode === 'walk';
        if (typeof this.displacedWalkMode !== 'boolean') {
            this.displacedWalkMode = currentWalkMode;
        } else if (this.activeEnforcedMode === enforcedMode
            && currentWalkMode !== desiredWalkMode) {
            // A user may choose a new personal mode while this component is
            // forcing the runtime back. Restore that latest choice when the
            // enforcement ends instead of the value from initial entry.
            this.displacedWalkMode = currentWalkMode;
        }
        this.activeEnforcedMode = enforcedMode;
        return this._applyMode(enforcedMode, { enforced: true });
    }

    start() {
        if (this.context.target?.kind !== 'space') {
            throw new Error('Users requires a space host');
        }
        this._syncEnforcement();
    }

    update() {
        // Starting mode changes wait for the next entry. Enforce mode changes
        // take effect immediately and opt this runtime into per-frame checks.
        this._syncEnforcement();
    }

    updateFrame() {
        if (!this.needsUpdate || this.destroyed) return;
        this._syncEnforcement();
    }

    handleEvent(eventName) {
        if (eventName !== 'space-enter' || this.destroyed) return false;
        return this._applyEntryMode();
    }

    destroy() {
        if (this.destroyed) return;
        this.needsUpdate = false;
        this._restoreDisplacedMode();
        this.destroyed = true;
    }
}

export function createSpaceUsersComponentDefinition() {
    return {
        type: 'space-users',
        version: 7,
        displayName: 'Users',
        description: 'Sets movement modes, teleport permissions, and identity disc requirements in this space.',
        category: 'Space',
        targets: ['space'],
        allowMultiple: false,
        defaultProperties: {
            startingMode: 'fly',
            enforceMode: 'none',
            disableTeleportToSpawn: false,
            disableTeleportation: false,
            forceIdentityDiscs: false,
            exemptIdentityDiscAdmins: false,
            exemptIdentityDiscEditors: false,
            identityDiscExemptUsers: []
        },
        propertySchema: {
            disableTeleportToSpawn: {
                type: 'boolean', label: 'Disable teleport to spawn',
                description: 'Block return-to-spawn actions, including the map’s world-origin fallback, for everyone except admins and the owner. Entry spawn placement still works.'
            },
            disableTeleportation: {
                type: 'boolean', label: 'Disable teleportation',
                description: 'Block Go To, console teleports, portals, and return-to-spawn actions for everyone except admins and the owner. Entry spawn placement still works.'
            },
            forceIdentityDiscs: {
                type: 'boolean',
                label: 'Force identity discs',
                description: 'Show everyone as their identity disc while this space is active. VRM avatars resume when leaving or disabling this setting; saved avatar choices are preserved.'
            },
            exemptIdentityDiscAdmins: {
                type: 'boolean', label: 'Exempt admins',
                description: 'Allow space admins and the owner to use their selected avatars when identity discs are forced.'
            },
            exemptIdentityDiscEditors: {
                type: 'boolean', label: 'Exempt editors',
                description: 'Allow space editors to use their selected avatars when identity discs are forced. Does not exempt admins.'
            },
            identityDiscExemptUsers: {
                type: 'array', editor: 'user-list', label: 'Exempt specific users',
                description: 'These users may use their selected avatars when identity discs are forced, regardless of their role. Stored by public key.'
            },
            startingMode: {
                type: 'enum',
                label: 'Starting mode',
                description: 'Sets the movement mode on entry. Users can switch modes afterward.',
                options: [
                    { value: 'fly', label: 'Fly Mode' },
                    { value: 'walk', label: 'Walk Mode' }
                ]
            },
            enforceMode: {
                type: 'enum',
                label: 'Enforce mode',
                description: 'Forces every user to remain in the selected movement mode while in this space.',
                options: [
                    { value: 'none', label: 'None' },
                    { value: 'fly', label: 'Fly Mode' },
                    { value: 'walk', label: 'Walk Mode' }
                ]
            }
        },
        migrations: {
            6(component) {
                return { ...component, version: 7,
                    properties: { ...(component.properties || {}),
                        disableTeleportToSpawn: false, disableTeleportation: false } };
            },
            5(component) {
                return { ...component, version: 6,
                    properties: { ...(component.properties || {}), identityDiscExemptUsers: [] } };
            },
            4(component) {
                return {
                    ...component, version: 5,
                    properties: { ...(component.properties || {}),
                        exemptIdentityDiscAdmins: false, exemptIdentityDiscEditors: false }
                };
            },
            3(component) {
                return {
                    ...component, version: 4,
                    properties: { ...(component.properties || {}), forceIdentityDiscs: false }
                };
            },
            1(component) {
                const properties = { ...(component.properties || {}) };
                properties.startingMode = properties.forceWalking === true ? 'walk' : 'fly';
                delete properties.blockFlying;
                delete properties.forceWalking;
                return {
                    ...component,
                    version: 2,
                    enabled: component.enabled !== false,
                    properties
                };
            },
            2(component) {
                return {
                    ...component,
                    version: 3,
                    enabled: component.enabled !== false,
                    properties: {
                        ...(component.properties || {}),
                        enforceMode: 'none'
                    }
                };
            }
        },
        createRuntime: (context) => new SpaceUsersComponentRuntime(context)
    };
}
