export const SUPPORTED_TRIGGER_ACTIONS = new Set([
    'wait',
    'play-audio',
    'pause-audio',
    'stop-audio',
    'toggle-audio',
    'enable-component',
    'disable-component',
    'toggle-component',
    'set-property',
    'invoke-component-action',
    'emit-message'
]);

function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validate one of the serializable action lists shared by Trigger, Timer /
 * Sequence, and State Machine. Keeping the operation contract in one place
 * prevents a newly added no-code source from accepting actions that the
 * runtime will later reject.
 */
export function validateComponentActions(actions, pathPrefix = 'properties.actions') {
    const errors = [];
    if (!Array.isArray(actions)) {
        return [{ path: pathPrefix, message: 'Actions must be a list' }];
    }
    for (const [index, action] of actions.entries()) {
        const path = `${pathPrefix}.${index}`;
        if (!isRecord(action)) {
            errors.push({ path, message: `Action ${index + 1} must be an object` });
            continue;
        }
        if (!SUPPORTED_TRIGGER_ACTIONS.has(action.type)) {
            errors.push({ path: `${path}.type`, message: `Action ${index + 1} has an unsupported operation` });
        }
        if (action.type === 'wait') {
            const seconds = Number(action.seconds);
            if (!Number.isFinite(seconds) || seconds < 0 || seconds > 86400) {
                errors.push({
                    path: `${path}.seconds`,
                    message: `Action ${index + 1} wait must be between 0 and 86400 seconds`
                });
            }
            continue;
        }
        if (!isRecord(action.target)) {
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
        if (action.type === 'invoke-component-action') {
            if (typeof action.actionName !== 'string' || !action.actionName.trim()) {
                errors.push({
                    path: `${path}.actionName`,
                    message: `Action ${index + 1} requires a component action name`
                });
            }
            if (action.args !== undefined && !isRecord(action.args)) {
                errors.push({
                    path: `${path}.args`,
                    message: `Action ${index + 1} arguments must be a JSON object`
                });
            }
        }
        if (action.type === 'emit-message' &&
            (typeof action.message !== 'string' || !action.message.trim())) {
            errors.push({ path: `${path}.message`, message: `Action ${index + 1} requires a message name` });
        }
    }
    return errors;
}

export class TriggerComponentRuntime {
    constructor(context) {
        this.context = context;
        this.destroyed = false;
        this.sequenceGeneration = 0;
        this.sequenceControllers = new Set();
    }

    async handleEvent(eventName, event) {
        if (this.destroyed) return false;
        const component = this.context.getComponent();
        if ((component.properties.event || 'interact') !== eventName) return false;
        const message = component.properties.message;
        if (eventName === 'message' && typeof message === 'string'
            && message.trim() && event?.name !== message.trim()) return false;
        const generation = this.sequenceGeneration;
        const controller = new AbortController();
        this.sequenceControllers.add(controller);
        try {
            for (const action of component.properties.actions || []) {
                if (this.destroyed || generation !== this.sequenceGeneration) return false;
                // Preserve authored order. An asynchronous play, wait, or
                // property action completes before the next operation observes
                // its result.
                await this.context.manager.executeTriggerAction(
                    this.context.host,
                    action,
                    { ...event, componentId: component.id, _actionSignal: controller.signal }
                );
                if (this.destroyed || generation !== this.sequenceGeneration) return false;
            }
            return true;
        } finally {
            this.sequenceControllers.delete(controller);
        }
    }

    _cancelSequences() {
        for (const controller of this.sequenceControllers) controller.abort();
        this.sequenceControllers.clear();
    }

    update() {
        // A configuration edit supersedes every in-flight sequence. The action
        // already being awaited may finish, but no stale authored action runs
        // against the replacement configuration afterward.
        this.sequenceGeneration++;
        this._cancelSequences();
    }

    destroy() {
        this.destroyed = true;
        this.sequenceGeneration++;
        this._cancelSequences();
    }
}

function validateTrigger(component) {
    return validateComponentActions(component.properties?.actions || []);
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
            message: '',
            audience: 'everyone',
            activation: 'double-click',
            actions: []
        },
        propertySchema: {
            event: {
                type: 'enum',
                label: 'When',
                options: [
                    { value: 'interact', label: 'Object is interacted with' },
                    { value: 'message', label: 'Message received' },
                    { value: 'enter', label: 'Local player enters a Trigger Volume' },
                    { value: 'stay', label: 'Local player stays in a Trigger Volume' },
                    { value: 'exit', label: 'Local player exits a Trigger Volume' }
                ]
            },
            message: {
                type: 'string', label: 'Message name',
                description: 'Only run for this message. Blank accepts every message.',
                visibleWhen: { property: 'event', equals: 'message' }
            },
            activation: {
                type: 'enum', label: 'Activate with',
                options: [{ value: 'double-click', label: 'Double-click' }, { value: 'single-click', label: 'Single-click' }],
                description: 'Click gesture for this object. Interaction Settings takes precedence when present; all Interact actions share the gesture.',
                visibleWhen: { property: 'event', equals: 'interact' }
            },
            prompt: {
                type: 'string',
                label: 'Interaction label',
                placeholder: 'Turn radio on/off',
                description: 'Text shown to people who can interact with this object. Blank uses “Interact”.',
                visibleWhen: { property: 'event', equals: 'interact' }
            },
            audience: {
                type: 'enum',
                label: 'Available to',
                description: 'Choose whether everyone or only the object owner can use this interaction.',
                options: [
                    { value: 'everyone', label: 'Everyone' },
                    { value: 'owner', label: 'Object owner only' }
                ],
                visibleWhen: { property: 'event', equals: 'interact' }
            },
            actions: {
                type: 'actions',
                label: 'Actions',
                supportedActions: [...SUPPORTED_TRIGGER_ACTIONS]
            }
        },
        validate: validateTrigger,
        createRuntime: (context) => new TriggerComponentRuntime(context)
    };
}
