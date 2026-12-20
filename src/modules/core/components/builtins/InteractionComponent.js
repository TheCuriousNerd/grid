// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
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
            prompt: 'Interact',
            activation: 'double-click'
        },
        propertySchema: {
            activation: {
                type: 'enum', label: 'Activate with',
                options: [{ value: 'double-click', label: 'Double-click' }, { value: 'single-click', label: 'Single-click' }],
                description: 'Sets the click gesture for this object’s interactions. Context-menu, API and XR activation still work.'
            },
            prompt: {
                type: 'string',
                label: 'Interaction label',
                placeholder: 'Turn radio on/off',
                description: 'Text shown when someone can interact with this object.'
            }
        }
    };
}
