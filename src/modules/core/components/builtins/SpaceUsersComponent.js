export class SpaceUsersComponentRuntime {
    constructor(context) {
        this.context = context;
        this.destroyed = false;
    }

    _applyStartingMode() {
        if (this.destroyed) return false;
        const scene = this.context.grid.modules.get('core.scene');
        if (!scene?.api?.setWalkMode) {
            throw new Error('User movement controls are unavailable');
        }
        const properties = this.context.getComponent()?.properties || {};
        scene.api.setWalkMode(properties.startingMode === 'walk', { persist: false });
        return true;
    }

    start() {
        if (this.context.target?.kind !== 'space') {
            throw new Error('Users requires a space host');
        }
    }

    update() {
        // Starting mode changes apply the next time a user enters the space.
    }

    handleEvent(eventName) {
        if (eventName !== 'space-enter' || this.destroyed) return false;
        return this._applyStartingMode();
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
    }
}

export function createSpaceUsersComponentDefinition() {
    return {
        type: 'space-users',
        version: 2,
        displayName: 'Users',
        description: 'Selects how users begin moving when they enter this space.',
        category: 'Space',
        targets: ['space'],
        allowMultiple: false,
        defaultProperties: {
            startingMode: 'fly'
        },
        propertySchema: {
            startingMode: {
                type: 'enum',
                label: 'Starting mode',
                description: 'Sets the movement mode on entry. Users can switch modes afterward.',
                options: [
                    { value: 'fly', label: 'Fly Mode' },
                    { value: 'walk', label: 'Walk Mode' }
                ]
            }
        },
        migrations: {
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
            }
        },
        createRuntime: (context) => new SpaceUsersComponentRuntime(context)
    };
}
