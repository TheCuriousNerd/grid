// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { GRID_PRODUCT_NAME } from '../../../core/appInfo.js';

const TOUR_KIND = 'welcome-tour';

export const TOUR_SLIDES = Object.freeze([
    Object.freeze({
        id: 'welcome',
        eyebrow: `WELCOME TO ${GRID_PRODUCT_NAME.toUpperCase()}`,
        title: 'A desktop you can walk through',
        body: 'Grid turns windows, files, and creative tools into a space you can arrange around yourself. Everything in this tour is local to your profile unless you choose to share it.',
        bullets: [
            'Open familiar tools as 2D windows',
            'Place useful windows and content into the world',
            'Build personal layers for work, play, and collaboration'
        ],
        tip: 'You can close this tour at any time. Reopen it from the Tour button in Help.',
        visual: 'welcome'
    }),
    Object.freeze({
        id: 'movement',
        eyebrow: 'MOVE & INTERACT',
        title: 'Explore the space naturally',
        body: 'Use familiar game controls to travel, then point at anything you want to work with. Grid keeps navigation and object interaction separate so windows stay easy to use.',
        bullets: [
            'W A S D moves · right-drag looks around',
            'Space flies up or jumps · Z flies down · Shift sprints',
            'Drag moves an object · right-click opens its actions',
            'Drag across empty space to select several objects'
        ],
        tip: 'Double-click empty space for free-look. Press Esc to release the pointer.',
        visual: 'movement',
        touch: Object.freeze({
            body: 'Move with one thumb and look with the other. Switch to INTERACT when you want to work with the things around you.',
            bullets: [
                'Slide on the left half to move · on the right half to look',
                'Slide up or down at either screen edge to change height',
                'Tap MOVE at the bottom to switch to INTERACT, then drag objects',
                'Touch and hold an object to open its actions'
            ],
            tip: 'Double-tap empty space to switch between MOVE and INTERACT.',
            visual: 'movement-touch'
        })
    }),
    Object.freeze({
        id: 'windows',
        eyebrow: 'YOUR TOOLKIT',
        title: 'The important windows are one key away',
        body: 'Grid’s core tools use the same movable, resizable window frame. Open only what you need, minimize it for later, or close it without changing the world.',
        bullets: [
            'Cyberdeck manages your profile, avatar, settings, and modules',
            'Space Map changes layers; Objects finds everything around you',
            'Inventory holds files and Prefabs; Help explains the deeper tools'
        ],
        tip: 'Every shortcut can be rebound in Cyberdeck → Settings → Keybinds.',
        visual: 'windows',
        touch: Object.freeze({
            title: 'The important windows are one tap away',
            tip: 'Tap a round button at the edge of the screen to open its window.',
            visual: 'windows-touch'
        }),
        action: 'help',
        actionLabel: 'Open Help'
    }),
    Object.freeze({
        id: 'window-movement',
        eyebrow: 'WINDOWS IN SPACE',
        title: 'Keep a tool on screen—or place it nearby',
        body: 'Drag a title bar to move a 2D window and use its corner to resize. The cube control places supported windows into the 3D world so a dashboard, browser, or reference can become part of the room.',
        bullets: [
            'Use − to minimize and × to close',
            'Choose public or private before placing a window',
            'Move a placed window by its title bar or four-arrow grip'
        ],
        tip: 'A private placed window keeps its contents visible only to you.',
        visual: 'window-movement',
        action: 'space-map',
        actionLabel: 'Try Space Map'
    }),
    Object.freeze({
        id: 'files',
        eyebrow: 'FILES & TRANSFER',
        title: 'Bring files into the space',
        body: 'Drop files or folders from your computer into Grid to make spatial file objects. Keep personal material in Inventory, then drag out what you want to use in the active space.',
        bullets: [
            'Arrange images, media, PDFs, models, and folders around a project',
            'Inventory is your profile-local stash between spaces',
            'Shared content transfers to peers according to their download policy'
        ],
        tip: 'Grid keeps original bytes local-first and shows transfer/storage controls in the Cyberdeck.',
        visual: 'files',
        action: 'inventory',
        actionLabel: 'Open Inventory'
    }),
    Object.freeze({
        id: 'create',
        eyebrow: 'MAKE A SPACE YOURS',
        title: 'Build places for ideas, not rows of apps',
        body: 'Use objects, files, windows, components, and reusable Prefabs together. A layer can become a mood board, studio, control room, gallery, game, or shared project space.',
        bullets: [
            'Right-click empty ground to create or paste content',
            'Use Objects to inspect, rename, transform, and organize the world',
            'Save useful object groups as Prefabs and reuse them elsewhere'
        ],
        tip: 'Press H whenever you want the full manual—or its Tour button to see this again.',
        visual: 'create',
        touch: Object.freeze({
            bullets: [
                'Touch and hold empty ground to create or paste content',
                'Use Objects to inspect, rename, transform, and organize the world',
                'Save useful object groups as Prefabs and reuse them elsewhere'
            ],
            tip: 'Tap the ? button whenever you want the full manual—or its Tour button to see this again.'
        }),
        action: 'objects',
        actionLabel: 'Open Objects'
    })
]);

/** The slide as this device should read it. */
export function resolveTourSlide(slide, touch = false) {
    return touch && slide.touch ? { ...slide, ...slide.touch } : slide;
}

const TOUR_WINDOW_STACK = `
        <div class="tour-window-stack">
            <div class="tour-mini-window tour-mini-window-back">
                <span class="tour-mini-title">SPACE MAP</span>
                <div class="tour-mini-map"><b></b><b></b><b></b></div>
            </div>
            <div class="tour-mini-window tour-mini-window-front">
                <span class="tour-mini-title">CYBERDECK</span>
                <div class="tour-mini-tabs"><b></b><b></b><b></b><b></b></div>
                <div class="tour-mini-lines"><i></i><i></i><i></i></div>
            </div>
        </div>
`;

const TOUR_VISUALS = Object.freeze({
    welcome: `
        <div class="tour-orbit tour-orbit-a"></div>
        <div class="tour-orbit tour-orbit-b"></div>
        <div class="tour-grid-mark" aria-hidden="true"></div>
        <div class="tour-logo-mark" aria-hidden="true"><span>G</span></div>
        <div class="tour-float-card tour-float-card-a"><span>SPACE MAP</span><b>Explore</b></div>
        <div class="tour-float-card tour-float-card-b"><span>INVENTORY</span><b>Create</b></div>
    `,
    movement: `
        <div class="tour-path" aria-hidden="true">
            <i></i><i></i><i></i><i></i><i></i>
        </div>
        <div class="tour-avatar-mark" aria-hidden="true"><span></span></div>
        <div class="tour-key-cluster" aria-label="Movement keys">
            <kbd>W</kbd>
            <kbd>A</kbd><kbd>S</kbd><kbd>D</kbd>
        </div>
        <div class="tour-mouse-card"><span>RIGHT + DRAG</span><b>LOOK</b></div>
        <div class="tour-interact-card"><span>RIGHT CLICK</span><b>ACTIONS</b></div>
    `,
    'movement-touch': `
        <div class="tour-path" aria-hidden="true">
            <i></i><i></i><i></i><i></i><i></i>
        </div>
        <div class="tour-avatar-mark" aria-hidden="true"><span></span></div>
        <div class="tour-mouse-card tour-touch-move"><span>LEFT THUMB</span><b>MOVE</b></div>
        <div class="tour-mouse-card"><span>RIGHT THUMB</span><b>LOOK</b></div>
        <div class="tour-interact-card"><span>TOUCH + HOLD</span><b>ACTIONS</b></div>
    `,
    'windows-touch': TOUR_WINDOW_STACK,
    windows: `
        <div class="tour-window-stack">
            <div class="tour-mini-window tour-mini-window-back">
                <span class="tour-mini-title">SPACE MAP <i>M</i></span>
                <div class="tour-mini-map"><b></b><b></b><b></b></div>
            </div>
            <div class="tour-mini-window tour-mini-window-front">
                <span class="tour-mini-title">CYBERDECK <i>C</i></span>
                <div class="tour-mini-tabs"><b></b><b></b><b></b><b></b></div>
                <div class="tour-mini-lines"><i></i><i></i><i></i></div>
            </div>
        </div>
        <div class="tour-window-keys">
            <span><kbd>O</kbd> Objects</span><span><kbd>I</kbd> Inventory</span>
            <span><kbd>H</kbd> Help</span><span><kbd>F</kbd> Friends</span>
        </div>
    `,
    'window-movement': `
        <div class="tour-place-window">
            <div class="tour-place-title"><span>PROJECT BOARD</span><b>◇</b><b>−</b><b>×</b></div>
            <div class="tour-place-body">
                <i></i><i></i><i></i>
                <span>DRAG TITLE BAR</span>
            </div>
        </div>
        <div class="tour-world-shadow" aria-hidden="true"></div>
        <div class="tour-cube-control" aria-label="Place window in world">◇</div>
        <div class="tour-motion-arrow" aria-hidden="true">↗</div>
        <div class="tour-private-chip">▣ PRIVATE</div>
    `,
    files: `
        <div class="tour-file-source">
            <div class="tour-file-card tour-file-pdf"><b>PDF</b><span>brief.pdf</span></div>
            <div class="tour-file-card tour-file-image"><b>IMG</b><span>moodboard.png</span></div>
            <div class="tour-file-card tour-file-model"><b>3D</b><span>scene.glb</span></div>
        </div>
        <div class="tour-transfer-line" aria-hidden="true"><i></i><span>DROP</span></div>
        <div class="tour-inventory-viz">
            <span class="tour-mini-title">INVENTORY <i>I</i></span>
            <div><b>PROJECTS</b><i></i><i></i><i></i></div>
        </div>
    `,
    create: `
        <div class="tour-creative-floor" aria-hidden="true"></div>
        <div class="tour-creative-object tour-object-cube"><span></span></div>
        <div class="tour-creative-object tour-object-sphere"><span></span></div>
        <div class="tour-creative-object tour-object-frame"><span>IDEA</span></div>
        <div class="tour-creative-window">
            <span>STUDIO</span><i></i><i></i>
        </div>
        <div class="tour-prefab-chip">PREFAB</div>
    `
});

export function normalizeTourIndex(index) {
    const parsed = Number(index);
    if (!Number.isFinite(parsed)) return 0;
    return Math.min(TOUR_SLIDES.length - 1, Math.max(0, Math.trunc(parsed)));
}

export class WelcomeTour {
    constructor(grid, windowManager) {
        this.grid = grid;
        this.windowManager = windowManager;
        this.roots = new Set();
    }

    init() {
        this._injectStyles();
        this._disposeKind = this.windowManager?.registerKind?.(
            TOUR_KIND,
            (params) => this._buildOptions(params)
        );
        this._onTouchControlsChanged = () => {
            for (const root of this.roots) this._render(root);
        };
        this.grid?.modules?.on?.('touch-controls:changed', this._onTouchControlsChanged);
    }

    destroy() {
        this.grid?.modules?.off?.('touch-controls:changed', this._onTouchControlsChanged);
        this._onTouchControlsChanged = null;
        this._disposeKind?.();
        this._disposeKind = null;
        this.roots.clear();
        document.getElementById('welcome-tour-styles')?.remove();
    }

    captureState() {
        const win = [...(this.windowManager?.windows || [])].find(
            (candidate) => candidate.kind === TOUR_KIND && !candidate.entityId
        );
        if (!win) return null;
        const root = win.body?.querySelector?.('.welcome-tour');
        return {
            open: true,
            slide: normalizeTourIndex(root?._tour?.index ?? win.params?.slide),
            minimized: win.minimized === true
        };
    }

    restore(state) {
        if (state?.open !== true) return null;
        const win = this.open({ slide: state.slide });
        if (state.minimized === true && win && !win.minimized) win.minimize?.();
        return win;
    }

    open({ slide = 0 } = {}) {
        const index = normalizeTourIndex(slide);
        const existing = [...(this.windowManager?.windows || [])].find(
            (win) => win.kind === TOUR_KIND && !win.entityId
        );
        if (existing) {
            if (existing.minimized) existing.activate();
            else existing.activate?.();
            const root = existing.body?.querySelector?.('.welcome-tour');
            if (root) this._setSlide(root, index);
            return existing;
        }

        const params = { slide: index };
        return this.windowManager?.create?.({
            ...this._buildOptions(params),
            x: Math.max(16, Math.round(window.innerWidth / 2 - 390)),
            y: Math.max(16, Math.round(window.innerHeight / 2 - 305)),
            kind: TOUR_KIND,
            params,
            placeable: false
        }) || null;
    }

    _buildOptions(params = {}) {
        const root = document.createElement('div');
        root.className = 'welcome-tour';
        root.tabIndex = -1;
        root.setAttribute('aria-label', 'Grid welcome tour');
        root._tour = {
            index: normalizeTourIndex(params?.slide),
            params: params && typeof params === 'object' ? params : {}
        };
        this.roots.add(root);
        this._buildFrame(root);
        this._render(root);

        return {
            title: `Welcome to ${GRID_PRODUCT_NAME}`,
            content: root,
            width: 780,
            height: 610,
            minWidth: 300,
            minHeight: 460,
            resizable: true,
            placeable: false,
            onDispose: () => this.roots.delete(root)
        };
    }

    _buildFrame(root) {
        const progress = document.createElement('div');
        progress.className = 'tour-progress';
        progress.setAttribute('aria-hidden', 'true');
        const progressFill = document.createElement('span');
        progress.appendChild(progressFill);

        const stage = document.createElement('div');
        stage.className = 'tour-stage';

        const visual = document.createElement('div');
        visual.className = 'tour-visual';
        visual.setAttribute('aria-hidden', 'true');

        const copy = document.createElement('section');
        copy.className = 'tour-copy';
        copy.setAttribute('aria-live', 'polite');
        const count = document.createElement('div');
        count.className = 'tour-count';
        const eyebrow = document.createElement('div');
        eyebrow.className = 'tour-eyebrow';
        const title = document.createElement('h2');
        const body = document.createElement('p');
        body.className = 'tour-body';
        const bullets = document.createElement('ul');
        bullets.className = 'tour-bullets';
        const tip = document.createElement('div');
        tip.className = 'tour-tip';
        copy.append(count, eyebrow, title, body, bullets, tip);
        stage.append(visual, copy);

        const footer = document.createElement('div');
        footer.className = 'tour-footer';
        const skip = document.createElement('button');
        skip.type = 'button';
        skip.className = 'tour-skip';
        skip.textContent = 'Skip tour';
        skip.onclick = () => this._closeRoot(root);

        const dots = document.createElement('div');
        dots.className = 'tour-dots';
        dots.setAttribute('role', 'tablist');
        dots.setAttribute('aria-label', 'Tour slides');
        TOUR_SLIDES.forEach((slide, index) => {
            const dot = document.createElement('button');
            dot.type = 'button';
            dot.setAttribute('role', 'tab');
            dot.setAttribute('aria-label', `${index + 1}: ${slide.title}`);
            dot.onclick = () => this._setSlide(root, index);
            dots.appendChild(dot);
        });

        const controls = document.createElement('div');
        controls.className = 'tour-controls';
        const action = document.createElement('button');
        action.type = 'button';
        action.className = 'tour-action';
        action.onclick = () => {
            const slide = TOUR_SLIDES[root._tour.index];
            if (slide?.action) this._openAction(slide.action);
        };
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'tour-back';
        back.textContent = 'Back';
        back.onclick = () => this._setSlide(root, root._tour.index - 1);
        const next = document.createElement('button');
        next.type = 'button';
        next.className = 'tour-next';
        next.onclick = () => {
            if (root._tour.index >= TOUR_SLIDES.length - 1) {
                this._closeRoot(root);
            } else {
                this._setSlide(root, root._tour.index + 1);
            }
        };
        controls.append(action, back, next);
        footer.append(skip, dots, controls);

        root.append(progress, stage, footer);
        root._els = {
            progressFill, visual, count, eyebrow, title, body, bullets, tip,
            dots: [...dots.children], action, back, next
        };
        root.addEventListener('keydown', (event) => {
            if (event.key === 'ArrowLeft') {
                event.preventDefault();
                this._setSlide(root, root._tour.index - 1);
            } else if (event.key === 'ArrowRight') {
                event.preventDefault();
                this._setSlide(root, root._tour.index + 1);
            } else if (event.key === 'Home') {
                event.preventDefault();
                this._setSlide(root, 0);
            } else if (event.key === 'End') {
                event.preventDefault();
                this._setSlide(root, TOUR_SLIDES.length - 1);
            }
        });
    }

    _usesTouch() {
        return this.grid?.modules?.get?.('core.input')?.api?.getTouchControls?.()?.active === true;
    }

    _setSlide(root, index) {
        if (!root?._tour) return false;
        root._tour.index = normalizeTourIndex(index);
        root._tour.params.slide = root._tour.index;
        this._render(root);
        return true;
    }

    _render(root) {
        const slide = resolveTourSlide(TOUR_SLIDES[root._tour.index], this._usesTouch());
        const { index } = root._tour;
        const els = root._els;
        root.dataset.slide = slide.id;
        els.progressFill.style.width = `${((index + 1) / TOUR_SLIDES.length) * 100}%`;
        els.visual.innerHTML = TOUR_VISUALS[slide.visual] || '';
        els.count.textContent = `${String(index + 1).padStart(2, '0')} / ${String(TOUR_SLIDES.length).padStart(2, '0')}`;
        els.eyebrow.textContent = slide.eyebrow;
        els.title.textContent = slide.title;
        els.body.textContent = slide.body;
        els.bullets.replaceChildren(...slide.bullets.map((text) => {
            const item = document.createElement('li');
            item.textContent = text;
            return item;
        }));
        els.tip.textContent = slide.tip;
        els.back.disabled = index === 0;
        els.next.textContent = index === TOUR_SLIDES.length - 1 ? 'Start exploring' : 'Next';
        els.action.hidden = !slide.action;
        els.action.textContent = slide.actionLabel || 'Open';
        els.dots.forEach((dot, dotIndex) => {
            const active = dotIndex === index;
            dot.classList.toggle('active', active);
            dot.setAttribute('aria-selected', String(active));
            dot.tabIndex = active ? 0 : -1;
        });
    }

    _closeRoot(root) {
        const win = [...(this.windowManager?.windows || [])].find(
            (candidate) => candidate.body?.contains?.(root)
        );
        win?.close?.();
    }

    _focusOrOpen(kind, open) {
        const existing = [...(this.windowManager?.windows || [])].find(
            (win) => win.kind === kind && !win.entityId
        );
        if (existing) {
            existing.activate?.();
            return true;
        }
        return open?.() !== false;
    }

    _openAction(action) {
        const ui = this.grid.modules.get('core.ui');
        if (action === 'help') {
            return this._focusOrOpen('help', () => ui?.helpMenu?.openPage?.('getting-started'));
        }
        if (action === 'space-map') {
            return this._focusOrOpen('space-map', () => ui?.spaceMap?.toggle?.());
        }
        if (action === 'inventory') {
            return this._focusOrOpen(
                'inventory',
                () => this.grid.modules.get('core.inventory')?.api?.open?.()
            );
        }
        if (action === 'objects') {
            return this._focusOrOpen('objects-menu', () => ui?.objectsMenu?.toggle?.());
        }
        return false;
    }

    _injectStyles() {
        if (document.getElementById('welcome-tour-styles')) return;
        const style = document.createElement('style');
        style.id = 'welcome-tour-styles';
        style.textContent = `
            .welcome-tour {
                --tour-accent: #7c83ff;
                --tour-cyan: #56d7ef;
                container-type: inline-size;
                display: flex;
                flex-direction: column;
                gap: 0;
                height: 100%;
                min-height: 0;
                overflow: hidden;
                border: 1px solid rgba(124,131,255,.22);
                border-radius: 10px;
                background:
                    radial-gradient(circle at 8% 10%, rgba(86,215,239,.08), transparent 30%),
                    linear-gradient(145deg, rgba(31,32,51,.98), rgba(15,16,27,.98));
                color: #f5f7ff;
                font-family: Inter, ui-sans-serif, system-ui, sans-serif;
            }
            .tour-progress { height: 3px; flex: 0 0 auto; background: rgba(255,255,255,.06); }
            .tour-progress span {
                display: block; height: 100%; border-radius: 0 3px 3px 0;
                background: linear-gradient(90deg, var(--tour-cyan), var(--tour-accent));
                box-shadow: 0 0 16px rgba(86,215,239,.4);
                transition: width .28s ease;
            }
            .tour-stage {
                display: grid; grid-template-columns: minmax(260px, .92fr) minmax(320px, 1.08fr);
                gap: 30px; flex: 1 1 auto; min-height: 0; overflow: auto;
                overscroll-behavior: contain; padding: 30px 32px 22px;
            }
            .tour-visual {
                position: relative; min-height: 330px; overflow: hidden; align-self: stretch;
                border: 1px solid rgba(255,255,255,.1); border-radius: 18px;
                background:
                    linear-gradient(rgba(255,255,255,.025) 1px, transparent 1px),
                    linear-gradient(90deg, rgba(255,255,255,.025) 1px, transparent 1px),
                    radial-gradient(circle at 50% 38%, rgba(124,131,255,.22), transparent 54%),
                    #111321;
                background-size: 24px 24px, 24px 24px, auto, auto;
                box-shadow: inset 0 0 50px rgba(0,0,0,.25);
            }
            .tour-copy { min-width: 0; align-self: center; }
            .tour-count {
                margin-bottom: 20px; color: rgba(255,255,255,.38); font: 700 11px/1 ui-monospace, monospace;
                letter-spacing: .16em;
            }
            .tour-eyebrow {
                color: var(--tour-cyan); font-size: 11px; font-weight: 800; letter-spacing: .18em;
                margin-bottom: 10px;
            }
            .tour-copy h2 {
                margin: 0 0 14px; color: #fff; font-size: clamp(24px, 3.1vw, 34px);
                line-height: 1.08; letter-spacing: -.035em;
            }
            .tour-body { color: #b8bdd2; font-size: 14px; line-height: 1.65; margin: 0 0 18px; }
            .tour-bullets {
                display: grid; gap: 10px; padding: 0; margin: 0 0 20px; list-style: none;
                color: #e6e8f4; font-size: 13px; line-height: 1.45;
            }
            .tour-bullets li { position: relative; padding-left: 20px; }
            .tour-bullets li::before {
                content: ''; position: absolute; left: 1px; top: .5em; width: 7px; height: 7px;
                border: 1px solid var(--tour-cyan); transform: rotate(45deg);
                box-shadow: 0 0 8px rgba(86,215,239,.35);
            }
            .tour-tip {
                padding: 11px 13px; border: 1px solid rgba(124,131,255,.2); border-radius: 8px;
                background: rgba(124,131,255,.07); color: #aeb3ce; font-size: 11px; line-height: 1.45;
            }
            .tour-tip::before { content: 'TIP  '; color: #aab0ff; font-weight: 800; letter-spacing: .12em; }
            .tour-footer {
                display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 16px;
                position: relative; z-index: 1; flex: 0 0 auto; padding: 14px 20px;
                border-top: 1px solid rgba(255,255,255,.08);
                background: rgba(7,8,15,.44);
            }
            .tour-footer button {
                border-radius: 7px; font: 700 12px/1 Inter, system-ui, sans-serif; cursor: pointer;
            }
            .tour-skip {
                justify-self: start; border: 0; background: transparent; color: #7d8296; padding: 8px;
            }
            .tour-skip:hover { color: #fff; }
            .tour-dots { display: flex; gap: 8px; align-items: center; }
            .tour-dots button {
                width: 7px; height: 7px; padding: 0; border: 0; border-radius: 50%;
                background: #4b4e60; transition: width .2s ease, background .2s ease;
            }
            .tour-dots button:hover { background: #8d92aa; }
            .tour-dots button.active {
                width: 24px; border-radius: 5px;
                background: linear-gradient(90deg, var(--tour-cyan), var(--tour-accent));
            }
            .tour-controls { display: flex; justify-content: flex-end; gap: 8px; }
            .tour-back, .tour-action, .tour-next { padding: 9px 14px; }
            .tour-back {
                border: 1px solid rgba(255,255,255,.13); background: rgba(255,255,255,.045); color: #c4c7d6;
            }
            .tour-back:disabled { opacity: .28; cursor: default; }
            .tour-action {
                border: 1px solid rgba(86,215,239,.3); background: rgba(86,215,239,.08); color: #9aebfa;
            }
            .tour-next {
                border: 1px solid rgba(124,131,255,.55);
                background: linear-gradient(135deg, #686fe7, #8187ff); color: white;
                box-shadow: 0 5px 18px rgba(79,86,214,.22);
            }
            .tour-action:hover { background: rgba(86,215,239,.16); }
            .tour-next:hover { filter: brightness(1.1); }

            /* Shared illustration pieces */
            .tour-mini-title {
                display: flex; align-items: center; justify-content: space-between; padding: 8px 10px;
                color: #dfe2f4; font: 750 9px/1 ui-monospace, monospace; letter-spacing: .08em;
                border-bottom: 1px solid rgba(255,255,255,.1);
            }
            .tour-mini-title i {
                padding: 3px 5px; border: 1px solid rgba(255,255,255,.18); border-radius: 3px;
                color: #9da3bd; font-style: normal;
            }
            .tour-orbit {
                position: absolute; left: 50%; top: 43%; border: 1px solid rgba(86,215,239,.2);
                border-radius: 50%; transform: translate(-50%,-50%) rotate(-18deg);
            }
            .tour-orbit-a { width: 230px; height: 100px; }
            .tour-orbit-b { width: 160px; height: 230px; transform: translate(-50%,-50%) rotate(38deg); }
            .tour-grid-mark {
                position: absolute; inset: auto 8% 7%; height: 38%; transform: perspective(180px) rotateX(58deg);
                transform-origin: bottom; background:
                    linear-gradient(rgba(86,215,239,.12) 1px, transparent 1px),
                    linear-gradient(90deg, rgba(86,215,239,.12) 1px, transparent 1px);
                background-size: 18px 18px; mask-image: linear-gradient(to top, #000, transparent);
            }
            .tour-logo-mark {
                position: absolute; left: 50%; top: 43%; width: 94px; height: 94px;
                transform: translate(-50%,-50%) rotate(45deg); border: 1px solid rgba(140,146,255,.68);
                border-radius: 20px; background: linear-gradient(145deg, #5960d7, #252a64);
                box-shadow: 0 0 45px rgba(90,98,232,.4);
            }
            .tour-logo-mark span {
                display: grid; place-items: center; width: 100%; height: 100%; transform: rotate(-45deg);
                font: 850 40px/1 ui-monospace, monospace;
            }
            .tour-float-card {
                position: absolute; padding: 10px 12px; border: 1px solid rgba(255,255,255,.13);
                border-radius: 8px; background: rgba(18,20,35,.88); box-shadow: 0 8px 20px rgba(0,0,0,.3);
            }
            .tour-float-card span, .tour-mouse-card span, .tour-interact-card span {
                display: block; color: #787e99; font: 700 7px/1.2 ui-monospace, monospace; letter-spacing: .12em;
            }
            .tour-float-card b, .tour-mouse-card b, .tour-interact-card b { font-size: 11px; color: #e8eaff; }
            .tour-float-card-a { left: 7%; top: 16%; transform: rotate(-4deg); }
            .tour-float-card-b { right: 5%; bottom: 15%; transform: rotate(4deg); }

            /* Movement */
            .tour-path {
                position: absolute; left: 50%; top: 8%; width: 140px; height: 270px;
                transform: translateX(-50%) perspective(220px) rotateX(57deg);
                border-left: 1px dashed rgba(86,215,239,.35); border-right: 1px dashed rgba(86,215,239,.35);
            }
            .tour-path i { position: absolute; left: 50%; width: 5px; height: 5px; border-radius: 50%; background: #56d7ef; }
            .tour-path i:nth-child(1) { top: 8%; }.tour-path i:nth-child(2) { top: 29%; }
            .tour-path i:nth-child(3) { top: 50%; }.tour-path i:nth-child(4) { top: 71%; }
            .tour-path i:nth-child(5) { top: 92%; }
            .tour-avatar-mark {
                position: absolute; left: 50%; top: 39%; width: 64px; height: 64px; transform: translate(-50%,-50%);
                border: 2px solid #8990ff; border-radius: 50%; box-shadow: 0 0 24px rgba(124,131,255,.45);
            }
            .tour-avatar-mark span { position: absolute; left: 50%; top: -9px; border: 7px solid transparent; border-bottom-color: #8990ff; transform: translateX(-50%); }
            .tour-key-cluster {
                position: absolute; left: 7%; bottom: 9%; display: grid; grid-template-columns: repeat(3, 31px);
                gap: 4px; text-align: center;
            }
            .tour-key-cluster kbd {
                display: grid; place-items: center; height: 27px; border: 1px solid #555b78; border-bottom-width: 3px;
                border-radius: 5px; background: #24273a; color: #e9ebfa; font: 700 10px ui-monospace, monospace;
            }
            .tour-key-cluster kbd:nth-child(1) { grid-column: 2; grid-row: 1; }
            .tour-key-cluster kbd:nth-child(2) { grid-column: 1; grid-row: 2; }
            .tour-key-cluster kbd:nth-child(3) { grid-column: 2; grid-row: 2; }
            .tour-key-cluster kbd:nth-child(4) { grid-column: 3; grid-row: 2; }
            .tour-mouse-card, .tour-interact-card {
                position: absolute; right: 5%; width: 92px; padding: 9px 10px; border: 1px solid rgba(255,255,255,.11);
                border-radius: 7px; background: rgba(20,22,38,.9);
            }
            .tour-mouse-card { top: 13%; }.tour-interact-card { bottom: 12%; }
            .tour-mouse-card.tour-touch-move { right: auto; left: 5%; }

            /* Window gallery */
            .tour-window-stack { position: absolute; inset: 30px 23px 80px; }
            .tour-mini-window {
                position: absolute; overflow: hidden; border: 1px solid #515675; border-radius: 8px;
                background: rgba(24,26,43,.96); box-shadow: 0 15px 30px rgba(0,0,0,.32);
            }
            .tour-mini-window-back { width: 70%; height: 64%; right: 0; top: 0; transform: rotate(3deg); opacity: .76; }
            .tour-mini-window-front { width: 76%; height: 70%; left: 0; bottom: 0; transform: rotate(-2deg); }
            .tour-mini-tabs { display: flex; gap: 5px; padding: 12px 10px 7px; }
            .tour-mini-tabs b { width: 26px; height: 5px; border-radius: 5px; background: #555b75; }
            .tour-mini-tabs b:first-child { width: 40px; background: #737af0; }
            .tour-mini-lines { display: grid; gap: 8px; padding: 5px 12px; }
            .tour-mini-lines i { height: 6px; border-radius: 4px; background: rgba(255,255,255,.09); }
            .tour-mini-lines i:nth-child(2) { width: 72%; }.tour-mini-lines i:nth-child(3) { width: 86%; }
            .tour-mini-map { position: relative; height: 80%; background: radial-gradient(circle, rgba(86,215,239,.13), transparent 55%); }
            .tour-mini-map b { position: absolute; width: 6px; height: 6px; border-radius: 50%; background: #56d7ef; }
            .tour-mini-map b:nth-child(1) { left: 30%; top: 36%; }.tour-mini-map b:nth-child(2) { right: 24%; top: 55%; }.tour-mini-map b:nth-child(3) { left: 53%; bottom: 18%; }
            .tour-window-keys {
                position: absolute; inset: auto 18px 18px; display: grid; grid-template-columns: 1fr 1fr; gap: 5px 10px;
                color: #969bb3; font-size: 9px;
            }
            .tour-window-keys kbd { color: #fff; font-family: ui-monospace, monospace; }

            /* Placing a window */
            .tour-place-window {
                position: absolute; left: 10%; right: 18%; top: 16%; bottom: 25%; overflow: hidden;
                border: 1px solid #5a607d; border-radius: 8px; background: rgba(24,26,43,.96);
                transform: perspective(500px) rotateY(-8deg) rotateX(2deg);
                box-shadow: 20px 25px 35px rgba(0,0,0,.32);
            }
            .tour-place-title { display: flex; gap: 8px; padding: 9px; border-bottom: 1px solid #464a61; color: #8d92aa; font-size: 10px; }
            .tour-place-title span { flex: 1; color: #dfe2f4; font: 700 9px ui-monospace, monospace; }
            .tour-place-title b { font-weight: 500; }
            .tour-place-body { display: grid; gap: 10px; padding: 20px; }
            .tour-place-body i { height: 7px; border-radius: 4px; background: rgba(255,255,255,.09); }
            .tour-place-body i:nth-child(2) { width: 74%; }.tour-place-body i:nth-child(3) { width: 87%; }
            .tour-place-body span { margin-top: 5px; color: #727890; font: 700 8px ui-monospace, monospace; letter-spacing: .1em; }
            .tour-world-shadow { position: absolute; left: 14%; right: 16%; bottom: 10%; height: 30px; border-radius: 50%; background: rgba(0,0,0,.45); filter: blur(10px); }
            .tour-cube-control {
                position: absolute; right: 8%; top: 12%; display: grid; place-items: center; width: 40px; height: 40px;
                border: 1px solid rgba(86,215,239,.45); border-radius: 9px; background: #1b3140; color: #73e4f8; font-size: 23px;
                box-shadow: 0 0 24px rgba(86,215,239,.2);
            }
            .tour-motion-arrow { position: absolute; right: 18%; bottom: 23%; color: #8a91ff; font-size: 38px; transform: rotate(-10deg); }
            .tour-private-chip, .tour-prefab-chip {
                position: absolute; padding: 6px 9px; border: 1px solid rgba(174,124,255,.35); border-radius: 5px;
                background: rgba(108,62,155,.24); color: #d7b7ff; font: 700 8px ui-monospace, monospace; letter-spacing: .1em;
            }
            .tour-private-chip { right: 6%; bottom: 8%; }

            /* Files */
            .tour-file-source { position: absolute; left: 6%; top: 13%; display: grid; gap: 11px; width: 116px; }
            .tour-file-card {
                display: grid; grid-template-columns: 30px 1fr; align-items: center; gap: 8px; padding: 8px;
                border: 1px solid rgba(255,255,255,.12); border-radius: 7px; background: rgba(27,29,47,.92);
                box-shadow: 0 8px 16px rgba(0,0,0,.18);
            }
            .tour-file-card b { display: grid; place-items: center; height: 28px; border-radius: 5px; font: 800 8px ui-monospace, monospace; }
            .tour-file-card span { overflow: hidden; color: #cbd0e3; font-size: 8px; text-overflow: ellipsis; }
            .tour-file-pdf b { background: #5d2b3d; color: #ff9bb7; }.tour-file-image b { background: #244b4a; color: #79e2ce; }.tour-file-model b { background: #30336a; color: #aeb2ff; }
            .tour-transfer-line {
                position: absolute; left: 43%; top: 24%; bottom: 24%; width: 1px;
                border-left: 1px dashed rgba(86,215,239,.45);
            }
            .tour-transfer-line i { position: absolute; left: -4px; top: 48%; width: 7px; height: 7px; border-right: 2px solid #56d7ef; border-bottom: 2px solid #56d7ef; transform: rotate(-45deg); }
            .tour-transfer-line span { position: absolute; left: -17px; top: 36%; color: #56d7ef; font: 700 7px ui-monospace, monospace; letter-spacing: .1em; }
            .tour-inventory-viz {
                position: absolute; right: 5%; top: 15%; bottom: 15%; width: 46%; overflow: hidden;
                border: 1px solid #515675; border-radius: 8px; background: rgba(24,26,43,.96);
                box-shadow: 0 15px 30px rgba(0,0,0,.3);
            }
            .tour-inventory-viz > div { display: grid; gap: 12px; padding: 18px 13px; }
            .tour-inventory-viz > div b { color: #858aa3; font: 700 8px ui-monospace, monospace; }
            .tour-inventory-viz > div i { height: 28px; border: 1px solid rgba(255,255,255,.08); border-radius: 5px; background: rgba(255,255,255,.035); }

            /* Creativity */
            .tour-creative-floor {
                position: absolute; left: 5%; right: 5%; bottom: 4%; height: 52%; transform: perspective(240px) rotateX(57deg);
                transform-origin: bottom; background:
                    linear-gradient(rgba(124,131,255,.12) 1px, transparent 1px),
                    linear-gradient(90deg, rgba(124,131,255,.12) 1px, transparent 1px);
                background-size: 24px 24px; mask-image: linear-gradient(to top, #000, transparent);
            }
            .tour-creative-object { position: absolute; filter: drop-shadow(0 14px 10px rgba(0,0,0,.32)); }
            .tour-object-cube { left: 13%; bottom: 23%; width: 56px; height: 56px; background: linear-gradient(135deg, #6b72e4, #323766); transform: rotate(10deg) skewY(-5deg); }
            .tour-object-sphere { right: 12%; bottom: 20%; width: 60px; height: 60px; border-radius: 50%; background: radial-gradient(circle at 32% 28%, #78e3ee, #245160 52%, #101b27 75%); }
            .tour-object-frame {
                left: 41%; top: 12%; width: 84px; height: 112px; display: grid; place-items: center;
                border: 7px solid #353958; background: linear-gradient(145deg, #704a7e, #242b55); color: #f5d5ff;
                font: 800 10px ui-monospace, monospace; transform: rotate(-3deg);
            }
            .tour-creative-window {
                position: absolute; left: 8%; top: 12%; width: 94px; height: 55px; padding: 7px;
                border: 1px solid #505671; border-radius: 5px; background: rgba(25,27,44,.94);
                color: #9ea4bd; font: 700 7px ui-monospace, monospace;
            }
            .tour-creative-window i { display: block; height: 4px; margin-top: 7px; border-radius: 3px; background: rgba(255,255,255,.1); }
            .tour-prefab-chip { right: 8%; top: 14%; }

            @container (max-width: 700px) {
                .tour-stage {
                    display: block; overflow: auto; padding: 18px;
                }
                .tour-visual { min-height: 215px; margin-bottom: 22px; }
                .tour-copy h2 { font-size: 26px; }
                .tour-footer { grid-template-columns: auto 1fr; padding: 10px 12px; }
                .tour-dots { justify-self: end; }
                .tour-controls { grid-column: 1 / -1; }
                .tour-controls button { flex: 1; }
            }
        `;
        document.head.appendChild(style);
    }
}
