const EVENT_HOOKS = {
    create: 'onCreate',
    start: 'onStart',
    interact: 'onInteract',
    enter: 'onEnter',
    exit: 'onExit',
    message: 'onMessage',
    destroy: 'onDestroy'
};

export class BehaviorComponentRuntime {
    constructor(context) {
        this.context = context;
        this.behavior = null;
        this.api = context.createBehaviorAPI();
        this.needsUpdate = false;
        this.destroyed = false;
    }

    async start() {
        const component = this.context.getComponent();
        if (component.properties.scriptAsset) {
            this.context.setStatus(
                'unsupported',
                'Script assets are preserved but cannot run until GRID has a capability sandbox.'
            );
            return;
        }

        const behaviorType = String(component.properties.behaviorType || '').trim();
        if (!behaviorType) {
            this.context.setStatus('ready', 'Choose a registered built-in behavior');
            return;
        }
        const definition = this.context.behaviorRegistry.get(behaviorType);
        if (!definition) {
            this.context.setStatus('unknown', `Behavior '${behaviorType}' is not installed`);
            return;
        }
        if (Array.isArray(definition.targets) && !definition.targets.includes(this.context.target.kind)) {
            this.context.setStatus(
                'unsupported',
                `${definition.displayName || behaviorType} cannot run on this target`
            );
            return;
        }

        this.behavior = definition;
        this.needsUpdate = definition.needsUpdate === true;
        await definition.onCreate?.(this.api);
        await definition.onStart?.(this.api);
    }

    async handleEvent(eventName, event) {
        if (!this.behavior || this.destroyed) return false;
        const hook = EVENT_HOOKS[eventName];
        if (!hook || typeof this.behavior[hook] !== 'function') return false;
        await this.behavior[hook](this.api, event);
        return true;
    }

    updateFrame(deltaTime) {
        if (this.behavior?.needsUpdate === true && typeof this.behavior.onUpdate === 'function') {
            this.behavior.onUpdate(this.api, deltaTime);
        }
    }

    async update() {
        const previous = this.behavior;
        this.behavior = null;
        this.needsUpdate = false;
        await previous?.onDestroy?.(this.api);
        this.api.releaseObjectTransform?.();
        if (!this.destroyed) await this.start();
    }

    async destroy() {
        this.destroyed = true;
        const behavior = this.behavior;
        this.behavior = null;
        this.needsUpdate = false;
        await behavior?.onDestroy?.(this.api);
        this.api.releaseObjectTransform?.();
    }
}

export function createBehaviorComponentDefinition() {
    return {
        type: 'behavior',
        version: 1,
        displayName: 'Behavior',
        description: 'Runs an installed, capability-limited behavior. Arbitrary script assets remain disabled.',
        category: 'Behavior',
        targets: ['object', 'space'],
        allowMultiple: true,
        defaultProperties: {
            behaviorType: '',
            scriptAsset: null,
            properties: {},
            persistentState: {}
        },
        propertySchema: {
            behaviorType: {
                type: 'behavior',
                label: 'Built-in behavior',
                description: 'Only trusted behavior types registered by installed modules can run.'
            },
            scriptAsset: {
                type: 'asset',
                assetKind: 'script',
                label: 'Script asset',
                description: 'Preserved for future sandbox support; not executed in this release.'
            },
            properties: {
                type: 'object',
                label: 'Behavior settings',
                editor: 'behavior-properties'
            },
            persistentState: { type: 'object', label: 'Persistent state', editor: 'hidden' }
        },
        createRuntime: (context) => new BehaviorComponentRuntime(context)
    };
}
