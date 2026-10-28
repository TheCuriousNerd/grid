import { spawnPointDestination } from './SpaceSpawnPointComponent.js';
import { teleportSceneCamera } from './PortalSpawnComponent.js';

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
        this.needsUpdate = enforcedMode !== 'none'
            || this.context.getComponent()?.properties?.fallResetEnabled === true;
        if (enforcedMode === 'none') return this._restoreDisplacedMode();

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

    _recoverFromFall() {
        if (this.destroyed) return false;
        const properties = this.context.getComponent()?.properties || {};
        if (properties.fallResetEnabled !== true) return false;
        const grid = this.context.grid;
        const spaces = grid.modules.get('core.spaces')?.api;
        const layer = spaces?.getActiveLayer?.();
        // An overlay's Users component must never relocate the active player.
        if (layer == null || String(layer) !== String(this.context.target.id)) return false;
        const scene = grid.modules.get('core.scene');
        if (scene?.api?.getWalkMode?.() !== true
            || scene.api.getViewMode?.() === 'flatland'
            || scene.walkGrounded === true || !(scene.walkVerticalVelocity < 0)) return false;
        const depth = Number.isFinite(properties.fallResetDistance)
            ? Math.max(1, Math.min(1000000, properties.fallResetDistance)) : 100;
        const y = scene.api.getPlayerPose?.()?.position?.y;
        if (!Number.isFinite(y) || y >= -depth) return false;
        const spawn = (spaces.getSpaceComponents?.(layer) || []).find((component) =>
            component.type === 'space-spawn-point' && component.enabled !== false);
        // Like entry placement, automatic fall recovery is a space rule rather
        // than a voluntary teleport, so teleport restrictions do not strand users.
        return teleportSceneCamera(scene, spawnPointDestination(spawn?.properties));
    }

    start() {
        if (this.context.target?.kind !== 'space') {
            throw new Error('Users requires a space host');
        }
        this._syncEnforcement();
    }

    update() {
        // Starting mode changes wait for the next entry. Enforce mode changes
        // and fall recovery changes take effect immediately.
        this._syncEnforcement();
    }

    updateFrame() {
        if (!this.needsUpdate || this.destroyed) return;
        this._syncEnforcement();
        this._recoverFromFall();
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
        version: 8,
        displayName: 'Users',
        description: 'Sets movement, placement, selection, emote, teleport, and identity disc rules in this space.',
        category: 'Space',
        targets: ['space'],
        allowMultiple: false,
        defaultProperties: {
            startingMode: 'fly',
            enforceMode: 'none',
            fallResetEnabled: false,
            fallResetDistance: 100,
            disableTeleportToSpawn: false,
            disableTeleportation: false,
            blockFilePlacement: false,
            blockObjectSpawning: false,
            blockObjectSelection: false,
            exemptInteractionAdmins: true,
            blockCustomAnimations: false,
            blockBuiltinEmotes: false,
            forceIdentityDiscs: false,
            exemptIdentityDiscAdmins: false,
            exemptIdentityDiscEditors: false,
            identityDiscExemptUsers: []
        },
        propertySchema: {
            blockFilePlacement: {
                type: 'boolean', label: 'Block placing files',
                description: 'Prevent users from placing files and folders in the world, including file drops, Inventory, and copies. Stored files and existing world content are preserved.'
            },
            blockObjectSpawning: {
                type: 'boolean', label: 'Block spawning objects',
                description: 'Prevent users from creating world objects, including files, drawings, Prefabs, and duplicates. Existing objects and component-driven spawning still work.'
            },
            blockObjectSelection: {
                type: 'boolean', label: 'Block selecting objects',
                description: 'Prevent object selection and grabbing through clicks, box selection, and the Objects list. Normal interactions such as buttons and media playback still work.'
            },
            exemptInteractionAdmins: {
                type: 'boolean', label: 'Exempt owner and admins from editing blocks',
                description: 'Allow the space owner and admins to place, spawn, and select despite these blocks. Turn off to apply the blocks to everyone; space settings remain editable.'
            },
            blockCustomAnimations: {
                type: 'boolean', label: 'Block custom animations',
                description: 'Prevent everyone from playing imported animations on their own avatar in this space, including local previews. Saved animations and world-model playback are preserved.'
            },
            blockBuiltinEmotes: {
                type: 'boolean', label: 'Block built-in emotes',
                description: 'Prevent everyone from playing built-in avatar gestures in this space, including local previews. Locomotion, tracking, and text-only chat actions still work.'
            },
            fallResetEnabled: {
                type: 'boolean', label: 'Reset after falling',
                description: 'Return falling Walk Mode users to the space spawn below the fall reset distance, even when voluntary teleportation is disabled.'
            },
            fallResetDistance: {
                type: 'number', label: 'Fall reset distance', min: 1, max: 1000000, step: 1,
                description: 'Distance below world ground (Y=0), in world units, before a falling user returns to spawn. Used only when Reset after falling is enabled.'
            },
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
            7(component) {
                return { ...component, version: 8,
                    properties: { ...(component.properties || {}),
                        fallResetEnabled: false, fallResetDistance: 100 } };
            },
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
