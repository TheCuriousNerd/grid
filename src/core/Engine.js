import { ModuleManager, isSafeBoot } from './ModuleManager.js';
import { BUNDLED_CORE_MODULES } from './coreImageDefinitions.js';
import { GRID_PRODUCT_NAME } from './appInfo.js';
import { backgroundTickInterval } from './backgroundCadence.js';

export class Engine {
    constructor(profileManager = null, { coreImage = null } = {}) {
        this.profileManager = profileManager;
        this.coreImage = coreImage || {
            source: 'bundled',
            image: null,
            modules: BUNDLED_CORE_MODULES
        };
        this.coreModules = this.coreImage.modules || BUNDLED_CORE_MODULES;
        this.modules = new ModuleManager(this);
        this._shuttingDown = false;
        this._frameDriver = null;
        this._tick = null;
        this._applyLoopMode = null;
        this.ready = this.init();
    }

    async init() {
        console.log('Initializing Grid Engine...');
        const core = (id) => {
            const definition = this.coreModules[id];
            if (!definition) throw new Error(`Core image is missing '${id}'`);
            return definition;
        };

        // Phase 1: Foundation - Storage and Crypto (required for identity)
        await this.modules.loadModule('core.storage', core('core.storage'));
        await this.modules.loadModule('core.crypto', core('core.crypto'));
        await this.modules.loadModule('core.console', core('core.console')); // Load early to capture logs
        await this.modules.loadModule('core.users', core('core.users')); // Depends on crypto for identity
        await this.modules.loadModule('core.input', core('core.input'));

        // Setup Console Input (now that input is loaded)
        const consoleModule = this.modules.get('core.console');
        if (consoleModule && consoleModule.api.setupInput) {
            consoleModule.api.setupInput();
        }

        // Phase 2: Scene and UI
        await this.modules.loadModule('core.scene', core('core.scene'));
        await this.modules.loadModule('core.audio', core('core.audio'));
        await this.modules.loadModule('core.assets', core('core.assets'));
        await this.modules.loadModule('core.ui', core('core.ui'), { dataLifecycle: true });

        // Phase 3: Network and Collaboration
        await this.modules.loadModule('core.network', core('core.network'));
        await this.modules.loadModule('core.chat', core('core.chat'));
        await this.modules.loadModule('core.permissions', core('core.permissions'));
        await this.modules.loadModule('core.entities', core('core.entities'));
        const spacesModule = await this.modules.loadModule('core.spaces', core('core.spaces'));
        await this.modules.loadModule('core.presence', core('core.presence'));
        // WebXR consumes the live scene, UI world-action boundary, permissions,
        // entities, and active-space state. It remains a local presentation and
        // input module; persistent transforms still commit through core.ui.
        await this.modules.loadModule('core.webxr', core('core.webxr'));

        // Phase 4: Files
        await this.modules.loadModule('core.files', core('core.files'));
        await this.modules.loadModule('core.components', core('core.components'));
        await this.modules.loadModule('core.physics', core('core.physics'));
        await this.modules.loadModule('core.navigation', core('core.navigation'));
        await this.modules.loadModule('core.inventory', core('core.inventory'));
        // After core.ui and core.console (it registers a window kind and the
        // `browse` command) and after core.users, whose identity the placed-panel
        // owner gate depends on.
        await this.modules.loadModule('core.browser', core('core.browser'));
        // Screen sharing reuses the hardened shared-surface transport while
        // keeping OS source selection and RustDesk launch authority in Electron.
        await this.modules.loadModule('core.desktops', core('core.desktops'));

        // Phase 5: Voice
        await this.modules.loadModule('core.voice', core('core.voice'));

        // Maintenance leaf modules, last: core.legacy registers the migration
        // catalog (other modules' registrations survive its reloads),
        // core.update talks to the backend's loopback-guarded update routes,
        // and the temporary alpha core.feedback surface stays isolated behind
        // its managed widget while handing the hosted form to core.browser.
        await this.modules.loadModule('core.legacy', core('core.legacy'));
        await this.modules.loadModule('core.update', core('core.update'));
        await this.modules.loadModule('core.feedback', core('core.feedback'));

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
                // Only a creation-time profile marker opts into the interactive
                // starter experience. A missing preference is not a new identity.
                const firstRunStarted = !safeBoot && await ui.api.startFirstRun?.();
                const lastRun = storage.api.get('lastRun');
                if (lastRun) {
                    ui.api.showNotification(`Last login: ${new Date(lastRun).toLocaleTimeString()}`, 5000);
                } else if (!firstRunStarted && this.profileManager?.session?.firstRunExperienceVersion !== 1) {
                    // A profile sees the visual tour once. Help keeps the
                    // explicit way back in after this first-login launch.
                    // Enrolled profiles use the interactive experience even
                    // when a new renderer origin has no lastRun preference.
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
        this._hiddenTickMs = 100;

        this._tick = (timestamp = performance.now()) => {
            if (this._shuttingDown) return;
            this._updateHiddenTickRate?.();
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
        // mode ticker. Ordinary background work runs at 10 Hz; an active
        // broadcast requests its cadence without starting a second engine loop.
        let workerOk = false;
        try {
            const workerSrc = `
                let id = null;
                let interval = 100;
                onmessage = (e) => {
                    if (e.data === 'start' && !id) {
                        id = setInterval(() => postMessage('tick'), interval);
                    } else if (e.data === 'stop' && id) {
                        clearInterval(id);
                        id = null;
                    } else if (e.data?.action === 'interval') {
                        interval = Math.min(100, Math.max(1000 / 60, Number(e.data.interval) || 100));
                        if (id) {
                            clearInterval(id);
                            id = setInterval(() => postMessage('tick'), interval);
                        }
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

        this._updateHiddenTickRate = () => {
            const hidden = document.visibilityState === 'hidden';
            const externalDriver = !!this._frameDriver;
            const next = backgroundTickInterval({
                hidden,
                externalDriver,
                broadcast: hidden && !externalDriver
                    ? this.modules.get('core.scene')?.api?.getBroadcastState?.()
                    : null
            });
            if (next === this._hiddenTickMs) return;
            this._hiddenTickMs = next;
            this._tickWorker?.postMessage({ action: 'interval', interval: next });
            if (this._hiddenInterval !== null) {
                clearInterval(this._hiddenInterval);
                this._hiddenInterval = setInterval(() => this._tick(), next);
            }
        };

        const applyLoopMode = () => {
            this._updateHiddenTickRate();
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
                    this._hiddenInterval = setInterval(() => this._tick(), this._hiddenTickMs);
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
