// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import CoreScene from '../modules/core/scene/index.js';
import CoreInput from '../modules/core/input/index.js';
import CoreEntities from '../modules/core/entities/index.js';
import CoreUI from '../modules/core/ui/index.js';
import CoreSpaces from '../modules/core/spaces/index.js';
import CoreStorage from '../modules/core/storage/index.js';
import CoreCrypto from '../modules/core/crypto/index.js';
import CoreUsers from '../modules/core/users/index.js';
import CoreNetwork from '../modules/core/network/index.js';
import CorePermissions from '../modules/core/permissions/index.js';
import CorePresence from '../modules/core/presence/index.js';
import CoreWebXR from '../modules/core/webxr/index.js';
import CoreFiles from '../modules/core/files/index.js';
import CoreComponents from '../modules/core/components/index.js';
import CorePhysics from '../modules/core/physics/index.js';
import CoreNavigation from '../modules/core/navigation/index.js';
import CoreInventory from '../modules/core/inventory/index.js';
import CoreBrowser from '../modules/core/browser/index.js';
import CoreDesktops from '../modules/core/desktops/index.js';
import CoreVoice from '../modules/core/voice/index.js';
import CoreChat from '../modules/core/chat/index.js';
import CoreAudio from '../modules/core/audio/index.js';
import CoreAssets from '../modules/core/assets/index.js';
import CoreConsole from '../modules/core/console/index.js';
import CoreLegacy from '../modules/core/legacy/index.js';
import CoreUpdate from '../modules/core/update/index.js';
import CoreFeedback from '../modules/core/feedback/index.js';
import {
    CORE_IMAGE_API_VERSION,
    CORE_IMAGE_MODULE_IDS
} from '../../shared/core-image-contract.js';

export const BUNDLED_CORE_MODULES = Object.freeze({
    'core.storage': CoreStorage,
    'core.crypto': CoreCrypto,
    'core.console': CoreConsole,
    'core.users': CoreUsers,
    'core.input': CoreInput,
    'core.scene': CoreScene,
    'core.audio': CoreAudio,
    'core.assets': CoreAssets,
    'core.ui': CoreUI,
    'core.network': CoreNetwork,
    'core.chat': CoreChat,
    'core.permissions': CorePermissions,
    'core.entities': CoreEntities,
    'core.spaces': CoreSpaces,
    'core.presence': CorePresence,
    'core.webxr': CoreWebXR,
    'core.files': CoreFiles,
    'core.components': CoreComponents,
    'core.physics': CorePhysics,
    'core.navigation': CoreNavigation,
    'core.inventory': CoreInventory,
    'core.browser': CoreBrowser,
    'core.desktops': CoreDesktops,
    'core.voice': CoreVoice,
    'core.legacy': CoreLegacy,
    'core.update': CoreUpdate,
    'core.feedback': CoreFeedback
});

// The build:core-image entry. Vite emits this whole module graph as one
// coherent ESM image; the signed runtime imports that graph before Engine
// initializes any core module.
export const coreImage = Object.freeze({
    coreApi: CORE_IMAGE_API_VERSION,
    modules: BUNDLED_CORE_MODULES
});

export default coreImage;

// Dev-only HMR remains attached to the module that directly imports every
// core definition. Production core-image builds strip this block.
if (import.meta.hot) {
    const HOT_DEPS = [
        ['core.storage', '../modules/core/storage/index.js'],
        ['core.crypto', '../modules/core/crypto/index.js'],
        ['core.console', '../modules/core/console/index.js'],
        ['core.users', '../modules/core/users/index.js'],
        ['core.input', '../modules/core/input/index.js'],
        ['core.scene', '../modules/core/scene/index.js'],
        ['core.audio', '../modules/core/audio/index.js'],
        ['core.assets', '../modules/core/assets/index.js'],
        ['core.ui', '../modules/core/ui/index.js'],
        ['core.network', '../modules/core/network/index.js'],
        ['core.chat', '../modules/core/chat/index.js'],
        ['core.permissions', '../modules/core/permissions/index.js'],
        ['core.entities', '../modules/core/entities/index.js'],
        ['core.spaces', '../modules/core/spaces/index.js'],
        ['core.presence', '../modules/core/presence/index.js'],
        ['core.webxr', '../modules/core/webxr/index.js'],
        ['core.files', '../modules/core/files/index.js'],
        ['core.components', '../modules/core/components/index.js'],
        ['core.physics', '../modules/core/physics/index.js'],
        ['core.navigation', '../modules/core/navigation/index.js'],
        ['core.inventory', '../modules/core/inventory/index.js'],
        ['core.browser', '../modules/core/browser/index.js'],
        ['core.desktops', '../modules/core/desktops/index.js'],
        ['core.voice', '../modules/core/voice/index.js'],
        ['core.legacy', '../modules/core/legacy/index.js'],
        ['core.update', '../modules/core/update/index.js'],
        ['core.feedback', '../modules/core/feedback/index.js']
    ];

    let hmrQueue = Promise.resolve();
    import.meta.hot.accept(HOT_DEPS.map(([, modulePath]) => modulePath), (namespaces) => {
        hmrQueue = hmrQueue.then(async () => {
            const manager = window.grid?.modules;
            if (!manager) return;
            for (let index = 0; index < namespaces.length; index++) {
                const namespace = namespaces[index];
                if (!namespace?.default) continue;
                const [id] = HOT_DEPS[index];
                if (!manager.has(id)) continue;
                try {
                    await manager.reloadModule(id, namespace.default);
                    console.log(`[HMR] Hot-reloaded ${id}`);
                    manager.get('core.ui')?.api?.showNotification?.(`Hot-reloaded ${id}`, 2500);
                } catch (error) {
                    console.error(`[HMR] Hot reload of ${id} failed:`, error);
                }
            }
        });
    });
}

// Fail loudly during development if this map drifts from the runtime contract.
if (Object.keys(BUNDLED_CORE_MODULES).some((id, index) => id !== CORE_IMAGE_MODULE_IDS[index]) ||
    Object.keys(BUNDLED_CORE_MODULES).length !== CORE_IMAGE_MODULE_IDS.length) {
    throw new Error('Bundled core definitions do not match the core-image contract');
}
