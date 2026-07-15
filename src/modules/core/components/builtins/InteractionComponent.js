export function createInteractionComponentDefinition() {
    return {
        type: 'interaction',
        version: 1,
        displayName: 'Interaction',
        description: 'Makes this object respond to GRID interaction events.',
        category: 'Interaction',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: {
            prompt: 'Interact'
        },
        propertySchema: {
            prompt: {
                type: 'string',
                label: 'Prompt',
                description: 'Shown in the object menu; double-click also performs this interaction.'
            }
        }
    };
}
