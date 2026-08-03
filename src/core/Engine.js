import { ModuleManager, isSafeBoot } from './ModuleManager.js';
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
import { GRID_PRODUCT_NAME } from './appInfo.js';

// Dev-only hot module replacement: editing a core module (or anything it
// imports) hot-swaps it in the running world via reloadModule instead of
// Vite falling back to a full page reload. This block is stripped from
// production builds (import.meta.hot is undefined there).
//
// Engine.js must be the accept boundary because Vite only lets a module
// accept updates for its own imports.
//
// Every core module tears down (or carries over) its registrations, so
// editing any of them hot-swaps it in the running world. Order matters
// when one HMR event invalidates several modules (shared imports):
// registry owners reload before their registrants.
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
        ['core.feedback', '../modules/core/feedback/index.js'],
    ];

    // Serialize reloads: a shared file (e.g. Entity.js) can invalidate
    // several modules in one HMR event, and registry owners must reload
    // before their registrants.
    let hmrQueue = Promise.resolve();

    import.meta.hot.accept(HOT_DEPS.map(([, path]) => path), (namespaces) => {
        hmrQueue = hmrQueue.then(async () => {
            const manager = window.grid?.modules;
            if (!manager) return;
            for (let i = 0; i < namespaces.length; i++) {
                const ns = namespaces[i];
                if (!ns?.default) continue;
                const [id] = HOT_DEPS[i];
                if (!manager.has(id)) continue;
                try {
                    await manager.reloadModule(id, ns.default);
                    console.log(`[HMR] Hot-reloaded ${id}`);
                    manager.get('core.ui')?.api?.showNotification?.(`Hot-reloaded ${id}`, 2500);
                } catch (e) {
                    console.error(`[HMR] Hot reload of ${id} failed:`, e);
                }
            }
        });
    });
}

export class Engine {
    constructor(profileManager = null) {
        this.profileManager = profileManager;
        this.modules = new ModuleManager(this);
        this._shuttingDown = false;
        this._frameDriver = null;
        this._tick = null;
        this._applyLoopMode = null;
        this.ready = this.init();
    }

    async init() {
        console.log('Initializing Grid Engine...');

        // Phase 1: Foundation - Storage and Crypto (required for identity)
        await this.modules.loadModule('core.storage', CoreStorage);
        await this.modules.loadModule('core.crypto', CoreCrypto);
        await this.modules.loadModule('core.console', CoreConsole); // Load early to capture logs
        await this.modules.loadModule('core.users', CoreUsers); // Depends on crypto for identity
        await this.modules.loadModule('core.input', CoreInput);

        // Setup Console Input (now that input is loaded)
        const consoleModule = this.modules.get('core.console');
        if (consoleModule && consoleModule.api.setupInput) {
            consoleModule.api.setupInput();
        }

        // Phase 2: Scene and UI
        await this.modules.loadModule('core.scene', CoreScene);
        await this.modules.loadModule('core.audio', CoreAudio);
        await this.modules.loadModule('core.assets', CoreAssets);
        await this.modules.loadModule('core.ui', CoreUI);

        // Phase 3: Network and Collaboration
        await this.modules.loadModule('core.network', CoreNetwork);
        await this.modules.loadModule('core.chat', CoreChat);
        await this.modules.loadModule('core.permissions', CorePermissions);
        await this.modules.loadModule('core.entities', CoreEntities);
        const spacesModule = await this.modules.loadModule('core.spaces', CoreSpaces);
        await this.modules.loadModule('core.presence', CorePresence);
        // WebXR consumes the live scene, UI world-action boundary, permissions,
        // entities, and active-space state. It remains a local presentation and
        // input module; persistent transforms still commit through core.ui.
        await this.modules.loadModule('core.webxr', CoreWebXR);

        // Phase 4: Files
        await this.modules.loadModule('core.files', CoreFiles);
        await this.modules.loadModule('core.components', CoreComponents);
        await this.modules.loadModule('core.physics', CorePhysics);
        await this.modules.loadModule('core.navigation', CoreNavigation);
        await this.modules.loadModule('core.inventory', CoreInventory);
        // After core.ui and core.console (it registers a window kind and the
        // `browse` command) and after core.users, whose identity the placed-panel
        // owner gate depends on.
        await this.modules.loadModule('core.browser', CoreBrowser);
        // Screen sharing reuses the hardened shared-surface transport while
        // keeping OS source selection and RustDesk launch authority in Electron.
        await this.modules.loadModule('core.desktops', CoreDesktops);

        // Phase 5: Voice
        await this.modules.loadModule('core.voice', CoreVoice);

        // Maintenance leaf modules, last: core.legacy registers the migration
        // catalog (other modules' registrations survive its reloads),
        // core.update talks to the backend's loopback-guarded update routes,
        // and the temporary alpha core.feedback surface stays isolated behind
        // its managed widget while handing the hosted form to core.browser.
        await this.modules.loadModule('core.legacy', CoreLegacy);
        await this.modules.loadModule('core.update', CoreUpdate);
        await this.modules.loadModule('core.feedback', CoreFeedback);

        // Phase 6: User-installed external modules (persisted via
        // `mod install <url>`). Loaded after core so they can depend on
        // any core module; a broken one is skipped, never breaking boot.
        // Entity types are registered by their owning modules during
        // onLoad, so everything is available before the space loads.
        //
        // `?safeMode=1` skips them for this session only (and ignores
        // persisted disables below) — the escape hatch for when a broken
        // module or saved state makes the normal UI unreachable. It
        // mutates nothing; the Cyberdeck/console safe-mode action is the
        // persistent form.
        const safeBoot = typeof location !== 'undefined' && isSafeBoot(location.search);
        if (safeBoot) {
            console.warn('[Engine] Safe boot: skipping installed modules and persisted disables');
        } else {
            await this.modules.loadInstalled();
        }
        await this.modules.ready();
        // After ready() so a persistently disabled module goes through the
        // same lifecycle as a runtime disable (load, ready, pause).
        if (!safeBoot) {
            await this.modules.applyPersistedDisabled();
        }

        // Load startup space based on preference
        if (spacesModule && spacesModule.api) {
            const startupPref = await spacesModule.api.getStartupPreference();
            console.log(`Startup preference: ${startupPref}`);
            if (startupPref === 'plaza') {
                console.log('Loading Plaza...');
                await spacesModule.manager.loadPlaza();
            } else {
                const savedLayer = spacesModule.manager.getSavedActiveLayer?.() ?? 0;
                console.log(`Loading Personal Layer ${savedLayer}...`);
                await spacesModule.manager.loadPersonalLayer(savedLayer);
            }
            // Restore user-selected background runtimes only after the active
            // world is stable. Safe boot deliberately keeps the recovery
            // surface minimal and ignores these session runtimes.
            await spacesModule.api.restoreBackgroundLayers?.({ enabled: !safeBoot });
        }

        // Initialize UI
        const ui = this.modules.get('core.ui');
        const storage = this.modules.get('core.storage');
        const users = this.modules.get('core.users');

        if (ui) {
            let welcomeMsg = `Welcome to ${GRID_PRODUCT_NAME}`;
            if (users) {
                const profile = users.api.getCurrentUser();
                if (profile && profile.name) {
                    welcomeMsg = `Welcome, ${profile.name}`;
                }
            }
            ui.api.showNotification(welcomeMsg);

            if (storage) {
                const lastRun = storage.api.get('lastRun');
                if (lastRun) {
                    ui.api.showNotification(`Last login: ${new Date(lastRun).toLocaleTimeString()}`, 5000);
                } else {
                    // A profile sees the visual tour once. Help keeps the
                    // explicit way back in after this first-login launch.
                    ui.api.openTutorial?.();
                }
                storage.api.set('lastRun', Date.now());
            }

            ui.api.showNotification('System Initialized', 3000);

            if (safeBoot) {
                ui.api.showNotification(
                    'Safe boot: installed modules and saved disables were skipped this session', 8000);
            }
        }

        // Start Loop
        this.animate();
    }

    animate() {
        this._lastTick = performance.now();
        this._rafId = null;
        this._hiddenInterval = null;

        this._tick = (timestamp = performance.now()) => {
            if (this._shuttingDown) return;
            const supplied = Number(timestamp);
            const now = Number.isFinite(supplied) ? supplied : performance.now();
            // Real frame time, clamped so long stalls (throttled background
            // tabs) don't teleport interpolated things when we wake up.
            const deltaTime = Math.min(Math.max(0, (now - this._lastTick) / 1000), 0.1);
            this._lastTick = now;
            this.modules.update(deltaTime);
            // Rendering is an explicit post-update seam. core.components runs
            // simulation at its load-order slot, then core.scene completes
            // pre-render/render-adjacent/event work against final entity state.
            this.modules.postUpdate('core.scene', deltaTime);
        };

        const rafLoop = (timestamp) => {
            this._rafId = null;
            if (this._shuttingDown || this._frameDriver
                || document.visibilityState === 'hidden') return;
            this._tick(timestamp);
            // A module can acquire an external frame driver during this tick.
            // Do not leave one ordinary rAF queued behind the compositor-owned
            // loop; releaseFrameDriver will restart the correct visible mode.
            if (!this._shuttingDown && !this._frameDriver
                && document.visibilityState !== 'hidden') {
                this._rafId = requestAnimationFrame(rafLoop);
            }
        };

        // rAF freezes entirely in hidden tabs/windows, which would stop
        // presence broadcasts and sync. Page timers are also intensively
        // throttled after ~5 min hidden, so use a Web Worker as the hidden-
        // mode ticker: worker timers keep firing, and its messages drive
        // the loop at ~10Hz. (The Electron window additionally disables
        // background throttling, so it runs at full rate.)
        let workerOk = false;
        try {
            const workerSrc = `
                let id = null;
                onmessage = (e) => {
                    if (e.data === 'start' && !id) {
                        id = setInterval(() => postMessage('tick'), 100);
                    } else if (e.data === 'stop' && id) {
                        clearInterval(id);
                        id = null;
                    }
                };
            `;
            this._tickWorker = new Worker(URL.createObjectURL(new Blob([workerSrc], { type: 'text/javascript' })));
            this._tickWorker.onmessage = () => {
                // rAF owns the loop while visible; the worker only fills in
                // when rendering frames stop. An external driver (WebXR) owns
                // both simulation and rendering until it releases its lease.
                if (!this._frameDriver && document.visibilityState === 'hidden') {
                    this._tick();
                }
            };
            this._tickWorker.postMessage('start');
            workerOk = true;
        } catch (e) {
            console.warn('[Engine] Tick worker unavailable, falling back to page timer while hidden:', e);
        }

        const applyLoopMode = () => {
            if (this._shuttingDown || this._frameDriver) {
                if (this._rafId !== null) {
                    cancelAnimationFrame(this._rafId);
                    this._rafId = null;
                }
                if (this._hiddenInterval) {
                    clearInterval(this._hiddenInterval);
                    this._hiddenInterval = null;
                }
                return;
            }

            const hidden = document.visibilityState === 'hidden';
            if (hidden) {
                if (this._rafId !== null) {
                    cancelAnimationFrame(this._rafId);
                    this._rafId = null;
                }
                if (!workerOk && !this._hiddenInterval) {
                    this._hiddenInterval = setInterval(() => this._tick(), 100);
                }
            } else {
                if (this._hiddenInterval) {
                    clearInterval(this._hiddenInterval);
                    this._hiddenInterval = null;
                }
                if (this._rafId === null) {
                    this._lastTick = performance.now();
                    this._rafId = requestAnimationFrame(rafLoop);
                }
            }
        };

        this._applyLoopMode = applyLoopMode;
        this._visibilityHandler = applyLoopMode;
        document.addEventListener('visibilitychange', this._visibilityHandler);
        applyLoopMode();
    }

    /**
     * Temporarily hand Grid's complete update/render cadence to a compositor-
     * owned frame source such as WebXR. The installer is synchronous and receives
     * a step(timestamp, frame) callback. Its returned cleanup runs on release.
     */
    acquireFrameDriver(ownerToken, install) {
        if (this._shuttingDown || !ownerToken || typeof install !== 'function'
            || typeof this._tick !== 'function') return null;
        if (this._frameDriver) {
            return this._frameDriver.ownerToken === ownerToken
                ? this._frameDriver.release
                : null;
        }

        const record = {
            ownerToken,
            cleanup: null,
            release: null
        };
        record.release = () => this.releaseFrameDriver(ownerToken);
        this._frameDriver = record;
        this._applyLoopMode?.();

        try {
            const cleanup = install((timestamp, frame = null) => {
                if (this._frameDriver !== record || this._shuttingDown) return false;
                this._tick(timestamp, frame);
                return true;
            });
            if (cleanup && typeof cleanup.then === 'function') {
                throw new TypeError('Frame-driver installers must return cleanup synchronously');
            }
            record.cleanup = typeof cleanup === 'function'
                ? cleanup
                : typeof cleanup?.dispose === 'function'
                    ? () => cleanup.dispose()
                    : null;
            return record.release;
        } catch (error) {
            this._frameDriver = null;
            this._lastTick = performance.now();
            this._applyLoopMode?.();
            throw error;
        }
    }

    releaseFrameDriver(ownerToken) {
        const record = this._frameDriver;
        if (!record || record.ownerToken !== ownerToken) return false;
        this._frameDriver = null;
        try {
            record.cleanup?.();
        } catch (error) {
            console.warn('[Engine] External frame-driver cleanup failed:', error);
        } finally {
            this._lastTick = performance.now();
            if (!this._shuttingDown) this._applyLoopMode?.();
        }
        return true;
    }

    async shutdown() {
        if (this._shuttingDown) return;
        this._shuttingDown = true;

        if (this._frameDriver) {
            this.releaseFrameDriver(this._frameDriver.ownerToken);
        }
        if (this._rafId !== null) cancelAnimationFrame(this._rafId);
        if (this._hiddenInterval !== null) clearInterval(this._hiddenInterval);
        if (this._tickWorker) {
            this._tickWorker.postMessage('stop');
            this._tickWorker.terminate();
            this._tickWorker = null;
        }
        if (this._visibilityHandler) {
            document.removeEventListener('visibilitychange', this._visibilityHandler);
            this._visibilityHandler = null;
        }
        this._tick = null;
        this._applyLoopMode = null;

        // Reverse load order preserves dependency teardown and gives spaces and
        // networking a chance to quiesce before the unlocked identity is dropped.
        for (const id of [...this.modules.loadOrder].reverse()) {
            if (!this.modules.has(id)) continue;
            await this.modules.unloadModule(id, { force: true });
        }
    }
}
