const SUPPORTED_ACTIONS = new Set([
    'play-audio',
    'pause-audio',
    'stop-audio',
    'toggle-audio',
    'enable-component',
    'disable-component',
    'set-property',
    'emit-message'
]);

export class TriggerComponentRuntime {
    constructor(context) {
        this.context = context;
    }

    async handleEvent(eventName, event) {
        const component = this.context.getComponent();
        if ((component.properties.event || 'interact') !== eventName) return false;
        for (const action of component.properties.actions || []) {
            // Preserve authored order. An asynchronous play or property action
            // completes before the next operation observes its result.
            await this.context.manager.executeTriggerAction(
                this.context.host,
                action,
                { ...event, componentId: component.id }
            );
        }
        return true;
    }
}

function validateTrigger(component) {
    const errors = [];
    for (const [index, action] of (component.properties?.actions || []).entries()) {
        const path = `properties.actions.${index}`;
        if (!action || typeof action !== 'object' || Array.isArray(action)) {
            errors.push({ path, message: `Action ${index + 1} must be an object` });
            continue;
        }
        if (!SUPPORTED_ACTIONS.has(action.type)) {
            errors.push({ path: `${path}.type`, message: `Action ${index + 1} has an unsupported operation` });
        }
        if (!action.target || typeof action.target !== 'object' || Array.isArray(action.target)) {
            errors.push({ path: `${path}.target`, message: `Action ${index + 1} requires a target` });
            continue;
        }
        if (!['component', 'object'].includes(action.target.kind)) {
            errors.push({ path: `${path}.target.kind`, message: `Action ${index + 1} has an unsupported target kind` });
        }
        if (action.type !== 'emit-message' && !action.target.componentId) {
            errors.push({ path: `${path}.target.componentId`, message: `Action ${index + 1} must target a component ID` });
        }
        if (action.type === 'set-property' &&
            (typeof action.property !== 'string' || !action.property.trim())) {
            errors.push({ path: `${path}.property`, message: `Action ${index + 1} requires a property name` });
        }
        if (action.type === 'emit-message' &&
            (typeof action.message !== 'string' || !action.message.trim())) {
            errors.push({ path: `${path}.message`, message: `Action ${index + 1} requires a message name` });
        }
    }
    return errors;
}

export function createTriggerComponentDefinition() {
    return {
        type: 'trigger',
        version: 1,
        displayName: 'Trigger / Actions',
        description: 'Connects an event to one or more no-code component operations.',
        category: 'Interaction',
        targets: ['object'],
        allowMultiple: true,
        defaultProperties: {
            event: 'interact',
            actions: []
        },
        propertySchema: {
            event: {
                type: 'enum',
                label: 'When',
                options: [
                    { value: 'interact', label: 'Object is interacted with' },
                    { value: 'message', label: 'Message received' }
                ]
            },
            prompt: {
                type: 'string',
                label: 'Interaction label',
                placeholder: 'Turn radio on/off',
                description: 'Text shown to people who can interact with this object. Blank uses “Interact”.',
                visibleWhen: { property: 'event', equals: 'interact' }
            },
            actions: {
                type: 'actions',
                label: 'Actions',
                supportedActions: [...SUPPORTED_ACTIONS]
            }
        },
        validate: validateTrigger,
        createRuntime: (context) => new TriggerComponentRuntime(context)
    };
}
