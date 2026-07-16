export class SpaceUsersComponentRuntime {
    constructor(context) {
        this.context = context;
        this.ownerToken = Symbol('space-users-runtime');
        this.destroyed = false;
    }

    _apply() {
        if (this.destroyed) return false;
        const scene = this.context.grid.modules.get('core.scene');
        if (!scene?.api?.applyUserMovementPolicy) {
            throw new Error('User movement controls are unavailable');
        }
        const applied = scene.api.applyUserMovementPolicy(
            this.ownerToken,
            this.context.getComponent()?.properties || {}
        );
        if (!applied) throw new Error('User movement controls could not be applied');
        return true;
    }

    start() {
        if (this.context.target?.kind !== 'space') {
            throw new Error('Users requires a space host');
        }
        this._apply();
    }

    update() {
        this._apply();
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.context.grid.modules.get('core.scene')?.api
            ?.resetUserMovementPolicy?.(this.ownerToken);
    }
}

export function createSpaceUsersComponentDefinition() {
    return {
        type: 'space-users',
        version: 1,
        displayName: 'Users',
        description: 'Controls how users may move while they are in this space.',
        category: 'Space',
        targets: ['space'],
        allowMultiple: false,
        defaultProperties: {
            blockFlying: false,
            forceWalking: false
        },
        propertySchema: {
            blockFlying: {
                type: 'boolean',
                label: 'Block flying',
                description: 'Disables vertical movement in Fly Mode. Walk Mode jumping still works.'
            },
            forceWalking: {
                type: 'boolean',
                label: 'Force Walk Mode',
                description: 'Turns on gravity and jumping and prevents users from switching to Fly Mode.'
            }
        },
        createRuntime: (context) => new SpaceUsersComponentRuntime(context)
    };
}
