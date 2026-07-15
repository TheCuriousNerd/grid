export function createInteractionComponentDefinition() {
    return {
        type: 'interaction',
        version: 1,
        displayName: 'Interaction Settings',
        description: 'Optional shared settings for object interactions and behavior event handling.',
        category: 'Interaction',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: {
            prompt: 'Interact'
        },
        propertySchema: {
            prompt: {
                type: 'string',
                label: 'Interaction label',
                placeholder: 'Turn radio on/off',
                description: 'Text shown when someone can interact with this object.'
            }
        }
    };
}
