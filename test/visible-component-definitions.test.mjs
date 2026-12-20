// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { createEmptyHelperComponentDefinition } from '../src/modules/core/components/builtins/EmptyHelperComponent.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createAudioMixerComponentDefinition,
    createAudioZoneComponentDefinition
} from '../src/modules/core/components/builtins/AudioEnvironmentComponent.js';
import { createAudioSourceComponentDefinition } from '../src/modules/core/components/builtins/AudioSourceComponent.js';
import { createBehaviorComponentDefinition } from '../src/modules/core/components/builtins/BehaviorComponent.js';
import { createBillboardComponentDefinition } from '../src/modules/core/components/builtins/BillboardComponent.js';
import { createCameraComponentDefinition } from '../src/modules/core/components/builtins/CameraComponent.js';
import { createColliderWalkableComponentDefinition } from '../src/modules/core/components/builtins/ColliderWalkableComponent.js';
import { createInteractionComponentDefinition } from '../src/modules/core/components/builtins/InteractionComponent.js';
import { createLightComponentDefinition } from '../src/modules/core/components/builtins/LightComponent.js';
import { createMaterialSurfaceComponentDefinition } from '../src/modules/core/components/builtins/MaterialSurfaceComponent.js';
import { createMediaScreenComponentDefinition } from '../src/modules/core/components/builtins/MediaScreenComponent.js';
import { createModelAnimationComponentDefinition } from '../src/modules/core/components/builtins/ModelAnimationComponent.js';
import { createModelComponentDefinition } from '../src/modules/core/components/builtins/ModelComponent.js';
import { createModelNodeComponentDefinition } from '../src/modules/core/components/builtins/ModelNodeComponent.js';
import { createParentAttachmentComponentDefinition } from '../src/modules/core/components/builtins/ParentAttachmentComponent.js';
import { createParticleEffectsComponentDefinition } from '../src/modules/core/components/builtins/ParticleEffectsComponent.js';
import { createPortalSpawnComponentDefinition } from '../src/modules/core/components/builtins/PortalSpawnComponent.js';
import { createRenderLightComponentDefinition } from '../src/modules/core/components/builtins/RenderLightComponent.js';
import {
    createDecalComponentDefinition,
    createLODGroupComponentDefinition,
    createMeshRendererComponentDefinition,
    createPostProcessStackComponentDefinition,
    createReflectionProbeComponentDefinition,
    createRenderVisibilityComponentDefinition,
    createVFXGraphComponentDefinition
} from '../src/modules/core/components/builtins/RenderingFamilyComponents.js';
import { createResizableComponentDefinition } from '../src/modules/core/components/builtins/ResizableComponent.js';
import { createShaderAssetComponentDefinition } from '../src/modules/core/components/builtins/ShaderAssetComponent.js';
import { createSpaceCameraEffectsComponentDefinition } from '../src/modules/core/components/builtins/SpaceCameraEffectsComponent.js';
import { createSpaceGridComponentDefinition } from '../src/modules/core/components/builtins/SpaceGridComponent.js';
import { createSpaceLightingComponentDefinition } from '../src/modules/core/components/builtins/SpaceLightingComponent.js';
import { createSpaceSkyboxComponentDefinition } from '../src/modules/core/components/builtins/SpaceSkyboxComponent.js';
import { createSpaceSpawnPointComponentDefinition } from '../src/modules/core/components/builtins/SpaceSpawnPointComponent.js';
import { createSpaceUsersComponentDefinition } from '../src/modules/core/components/builtins/SpaceUsersComponent.js';
import { createStateMachineComponentDefinition } from '../src/modules/core/components/builtins/StateMachineComponent.js';
import { createTextSignComponentDefinition } from '../src/modules/core/components/builtins/TextSignComponent.js';
import { createTimelineComponentDefinition } from '../src/modules/core/components/builtins/TimelineComponent.js';
import { createTimerSequenceComponentDefinition } from '../src/modules/core/components/builtins/TimerSequenceComponent.js';
import { createTransformAnimatorComponentDefinition } from '../src/modules/core/components/builtins/TransformAnimatorComponent.js';
import { createTriggerComponentDefinition } from '../src/modules/core/components/builtins/TriggerComponent.js';
import { createTriggerVolumeComponentDefinition } from '../src/modules/core/components/builtins/TriggerVolumeComponent.js';
import { createWorldUIComponentDefinition } from '../src/modules/core/components/builtins/WorldUIComponent.js';

const DEFINITION_FACTORIES = [
    createEmptyHelperComponentDefinition,
    createAudioMixerComponentDefinition,
    createAudioZoneComponentDefinition,
    createAudioSourceComponentDefinition,
    createBehaviorComponentDefinition,
    createBillboardComponentDefinition,
    createCameraComponentDefinition,
    createColliderWalkableComponentDefinition,
    createInteractionComponentDefinition,
    createLightComponentDefinition,
    createMaterialSurfaceComponentDefinition,
    createMediaScreenComponentDefinition,
    createModelAnimationComponentDefinition,
    createModelComponentDefinition,
    createModelNodeComponentDefinition,
    createParentAttachmentComponentDefinition,
    createParticleEffectsComponentDefinition,
    createPortalSpawnComponentDefinition,
    createRenderLightComponentDefinition,
    createMeshRendererComponentDefinition,
    createLODGroupComponentDefinition,
    createDecalComponentDefinition,
    createReflectionProbeComponentDefinition,
    createRenderVisibilityComponentDefinition,
    createPostProcessStackComponentDefinition,
    createVFXGraphComponentDefinition,
    createResizableComponentDefinition,
    createShaderAssetComponentDefinition,
    createSpaceCameraEffectsComponentDefinition,
    createSpaceGridComponentDefinition,
    createSpaceLightingComponentDefinition,
    createSpaceSkyboxComponentDefinition,
    createSpaceSpawnPointComponentDefinition,
    createSpaceUsersComponentDefinition,
    createStateMachineComponentDefinition,
    createTextSignComponentDefinition,
    createTimelineComponentDefinition,
    createTimerSequenceComponentDefinition,
    createTransformAnimatorComponentDefinition,
    createTriggerComponentDefinition,
    createTriggerVolumeComponentDefinition,
    createWorldUIComponentDefinition
];

const VISIBLE_COMPONENT_TYPES = [
    'billboard',
    'decal',
    'empty-helper',
    'light',
    'lod-group',
    'material-surface',
    'media-screen',
    'mesh-renderer',
    'model',
    'model-animation',
    'model-node',
    'parent-attachment',
    'particle-effects',
    'reflection-probe',
    'render-light',
    'render-visibility',
    'shader-material',
    'text-sign',
    'transform-animator',
    'vfx-graph',
    'world-ui'
];

test('only overlay-safe built-in presentation runtimes opt into visible scope', () => {
    const definitions = DEFINITION_FACTORIES.map((createDefinition) => createDefinition());
    const visible = definitions
        .filter((definition) => definition.runtimeScope === 'visible')
        .map((definition) => definition.type)
        .sort();
    assert.deepEqual(visible, VISIBLE_COMPONENT_TYPES);

    const background = definitions
        .filter((definition) => definition.runtimeScope === 'background')
        .map((definition) => definition.type)
        .sort();
    assert.deepEqual(background, ['behavior', 'state-machine', 'timer-sequence']);

    const timeline = definitions.find((definition) => definition.type === 'timeline');
    const postProcessing = definitions.find((definition) =>
        definition.type === 'post-process-stack');
    assert.equal(timeline.runtimeScope, undefined);
    assert.equal(postProcessing.runtimeScope, undefined);
});
