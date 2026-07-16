import * as THREE from 'three';

const LOOP_MODES = {
    repeat: THREE.LoopRepeat,
    once: THREE.LoopOnce,
    'ping-pong': THREE.LoopPingPong
};

function finiteNumber(value, fallback, min = -Infinity, max = Infinity) {
    const numeric = value === null || (typeof value === 'string' && value.trim() === '')
        ? NaN
        : Number(value);
    return Number.isFinite(numeric) ? THREE.MathUtils.clamp(numeric, min, max) : fallback;
}

function isDescendantOf(object, root) {
    let current = object;
    while (current) {
        if (current === root) return true;
        current = current.parent;
    }
    return false;
}

function clipsOn(root) {
    return Array.isArray(root?.animations)
        ? root.animations.filter((clip) => clip instanceof THREE.AnimationClip
            || (clip && Array.isArray(clip.tracks) && Number.isFinite(clip.duration)))
        : [];
}

export class ModelAnimationComponentRuntime {
    constructor(context) {
        this.context = context;
        this.object = context.object;
        this.source = null;
        this.clips = [];
        this.mixer = null;
        this.action = null;
        this.playbackState = 'stopped';
        this.destroyed = false;
        this.needsUpdate = true;
        this._searchElapsed = 0;
        this._onMixerFinished = (event) => {
            if (this.destroyed || event?.action !== this.action) return;
            this.playbackState = 'finished';
            this._setStatus();
        };
    }

    start() {
        if (!this.object?.mesh) throw new Error('This object has no visual root for model animation');
        this.playbackState = this.context.getComponent()?.properties?.autoplay === true
            ? 'playing'
            : 'stopped';
        this._refreshSource(true);
    }

    update(component, previousSnapshot) {
        let previous = null;
        try { previous = JSON.parse(previousSnapshot || 'null'); } catch { /* current source is still valid */ }
        const before = previous?.properties || {};
        const properties = component?.properties || {};
        this._refreshSource(false);
        if (this.source && before.clip !== properties.clip) {
            this._selectClip(properties, true);
        } else if (this.action) {
            this._configureAction(this.action, properties);
        }
        if (before.autoplay !== properties.autoplay) {
            if (properties.autoplay === true) this.play();
            else this.stop();
        }
        this._setStatus();
    }

    updateFrame(deltaTime) {
        if (this.destroyed) return;
        this._searchElapsed += finiteNumber(deltaTime, 0, 0, 0.25);
        const detached = this.source && !isDescendantOf(this.source, this.object?.mesh);
        if (detached || !this.source || this._searchElapsed >= 0.25) {
            this._searchElapsed = 0;
            this._refreshSource(detached);
        }
        if (this.mixer && this.playbackState === 'playing') {
            const speed = finiteNumber(this.context.getComponent()?.properties?.speed, 1, 0, 8);
            this.mixer.timeScale = speed;
            this.mixer.update(finiteNumber(deltaTime, 0, 0, 0.25));
        }
    }

    _findSource() {
        // Prefer the leased model owned by an attached Model component. Its
        // runtime gives us the correct animation root even when other child
        // visuals also carry clips.
        for (const record of this.context.host?.records?.values?.() || []) {
            if (record?.component?.type !== 'model' || record.component.enabled === false) continue;
            const candidate = record.runtime?.lease?.model || null;
            if (candidate && clipsOn(candidate).length && isDescendantOf(candidate, this.object?.mesh)) {
                return candidate;
            }
        }

        let source = null;
        this.object?.mesh?.traverse?.((candidate) => {
            if (!source && clipsOn(candidate).length) source = candidate;
        });
        return source;
    }

    _refreshSource(force) {
        const source = this._findSource();
        if (!source) {
            if (force || this.source) this._disposeMixer();
            this.context.setStatus('ready', 'Waiting for a model with animation clips');
            return false;
        }
        const clips = clipsOn(source);
        const changed = source !== this.source
            || clips.length !== this.clips.length
            || clips.some((clip, index) => clip !== this.clips[index]);
        if (!changed && !force) return true;

        const desiredState = this.playbackState;
        this._disposeMixer();
        this.source = source;
        this.clips = clips;
        this.mixer = new THREE.AnimationMixer(source);
        this.mixer.addEventListener('finished', this._onMixerFinished);
        this.playbackState = desiredState === 'finished' ? 'stopped' : desiredState;
        this._selectClip(this.context.getComponent()?.properties || {}, false);
        if (desiredState === 'playing') this.play();
        else if (desiredState === 'paused') this.pause();
        this._setStatus();
        return true;
    }

    _clipFor(properties) {
        const requested = String(properties.clip || '').trim();
        if (!requested) return this.clips[0] || null;
        return this.clips.find((clip) => clip.name === requested)
            || this.clips.find((clip) => clip.name.toLocaleLowerCase() === requested.toLocaleLowerCase())
            || this.clips[0]
            || null;
    }

    _selectClip(properties, crossFade) {
        if (!this.mixer) return false;
        const clip = this._clipFor(properties);
        if (!clip) {
            this.action = null;
            return false;
        }
        const next = this.mixer.clipAction(clip, this.source);
        this._configureAction(next, properties);
        if (next === this.action) return true;

        const previous = this.action;
        this.action = next;
        if (this.playbackState === 'finished') this.playbackState = 'stopped';
        if (this.playbackState === 'playing') {
            next.reset().play();
            const duration = finiteNumber(properties.crossFade, 0.2, 0, 10);
            if (crossFade && previous && duration > 0) {
                previous.crossFadeTo(next, duration, true);
            } else {
                previous?.stop?.();
            }
        } else {
            previous?.stop?.();
        }
        return true;
    }

    _configureAction(action, properties) {
        const loopName = LOOP_MODES[properties.loop] ? properties.loop : 'repeat';
        action.setLoop(LOOP_MODES[loopName], loopName === 'once' ? 1 : Infinity);
        action.clampWhenFinished = loopName === 'once';
        if (this.mixer) this.mixer.timeScale = finiteNumber(properties.speed, 1, 0, 8);
    }

    play() {
        if (this.destroyed) return false;
        // Treat controls as desired playback state even while an asynchronous
        // Model component is still loading. The next source discovery then
        // honors the user's most recent action instead of reverting to autoplay.
        const restartFromEnd = this.playbackState === 'finished';
        this.playbackState = 'playing';
        if (!this.source && !this._refreshSource(false)) {
            this._setStatus();
            return true;
        }
        if (!this.action && !this._selectClip(this.context.getComponent()?.properties || {}, false)) {
            return false;
        }
        if (restartFromEnd) this.action.reset();
        this.action.enabled = true;
        this.action.paused = false;
        this.action.play();
        this.playbackState = 'playing';
        this._setStatus();
        return true;
    }

    pause() {
        if (this.destroyed) return false;
        this.playbackState = 'paused';
        if (this.action) this.action.paused = true;
        this._setStatus();
        return true;
    }

    stop() {
        if (this.destroyed) return false;
        this.action?.stop?.();
        this.playbackState = 'stopped';
        this._setStatus();
        return true;
    }

    toggle() {
        return this.playbackState === 'playing' ? this.pause() : this.play();
    }

    restart() {
        if (this.destroyed) return false;
        if (!this.action) {
            this.play();
            if (!this.action) return true;
        }
        this.action.reset();
        this.action.paused = false;
        this.action.enabled = true;
        this.action.play();
        this.playbackState = 'playing';
        this._setStatus();
        return true;
    }

    _setStatus() {
        if (!this.clips.length) {
            this.context.setStatus('ready', 'Waiting for a model with animation clips');
            return;
        }
        const active = this.action?.getClip?.()?.name || this.clips[0]?.name || 'Unnamed';
        const names = this.clips.slice(0, 6).map((clip) => clip.name || 'Unnamed').join(', ');
        const more = this.clips.length > 6 ? ` +${this.clips.length - 6} more` : '';
        this.context.setStatus('ready', `${active} · ${this.playbackState} · clips: ${names}${more}`);
    }

    _disposeMixer() {
        if (this.mixer) {
            this.mixer.removeEventListener('finished', this._onMixerFinished);
            this.mixer.stopAllAction();
            if (this.source) this.mixer.uncacheRoot(this.source);
        }
        this.mixer = null;
        this.action = null;
        this.source = null;
        this.clips = [];
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.needsUpdate = false;
        this._disposeMixer();
    }
}

function animationAction(displayName, method) {
    return {
        displayName,
        execute(runtime) {
            return runtime[method]();
        }
    };
}

export function createModelAnimationComponentDefinition() {
    return {
        type: 'model-animation',
        version: 1,
        displayName: 'Model Animation',
        description: 'Plays animation clips from an attached Model component or model file object.',
        category: 'Animation',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: {
            clip: '',
            speed: 1,
            loop: 'repeat',
            autoplay: true,
            crossFade: 0.2
        },
        propertySchema: {
            clip: {
                type: 'string',
                label: 'Clip name',
                placeholder: 'Blank uses the first clip',
                description: 'Available clip names appear in the component status after the model loads.'
            },
            speed: { type: 'number', label: 'Playback speed', min: 0, max: 8, step: 0.05 },
            loop: {
                type: 'enum',
                label: 'Loop mode',
                options: [
                    { value: 'repeat', label: 'Repeat' },
                    { value: 'once', label: 'Once' },
                    { value: 'ping-pong', label: 'Ping-pong' }
                ]
            },
            autoplay: { type: 'boolean', label: 'Autoplay' },
            crossFade: { type: 'number', label: 'Cross-fade seconds', min: 0, max: 10, step: 0.05 }
        },
        actions: {
            play: animationAction('Play animation', 'play'),
            pause: animationAction('Pause animation', 'pause'),
            stop: animationAction('Stop animation', 'stop'),
            toggle: animationAction('Toggle animation', 'toggle'),
            restart: animationAction('Restart animation', 'restart')
        },
        createRuntime: (context) => new ModelAnimationComponentRuntime(context)
    };
}
