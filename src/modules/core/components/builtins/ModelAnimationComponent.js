import * as THREE from 'three';
import { SUPPORTED_TRIGGER_ACTIONS, validateComponentActions } from './TriggerComponent.js';

const LOOP_MODES = {
    repeat: THREE.LoopRepeat,
    once: THREE.LoopOnce,
    'ping-pong': THREE.LoopPingPong
};

const MAX_PLAYBACK_SPEED = 8;

function finiteNumber(value, fallback, min = -Infinity, max = Infinity) {
    const numeric = value === null || (typeof value === 'string' && value.trim() === '')
        ? NaN
        : Number(value);
    return Number.isFinite(numeric) ? THREE.MathUtils.clamp(numeric, min, max) : fallback;
}

function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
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
        // A `play {clip, speed}` action can override the authored properties
        // for the current playback without persisting anything; editing the
        // matching property clears its override.
        this.transientClip = null;
        this.transientSpeed = null;
        this._searchElapsed = 0;
        // Bumped on every config change so an in-flight onFinished action
        // sequence cancels instead of executing a stale action list — the
        // same mid-sequence cancellation contract Trigger/Timer/StateMachine
        // follow.
        this._finishedGeneration = 0;
        this._onMixerFinished = (event) => {
            if (this.destroyed || event?.action !== this.action) return;
            this.playbackState = 'finished';
            this._setStatus();
            void this._handleFinished(event).catch((error) => {
                if (!this.destroyed) {
                    this.context.setStatus('error', error?.message || String(error));
                }
            });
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
        this._finishedGeneration += 1;
        // Editing a property supersedes the matching transient play override.
        if (before.clip !== properties.clip) this.transientClip = null;
        if (before.speed !== properties.speed) this.transientSpeed = null;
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
            this.mixer.timeScale = this._speedFor();
            this.mixer.update(finiteNumber(deltaTime, 0, 0, 0.25));
        }
    }

    _speedFor(properties = this.context.getComponent()?.properties || {}) {
        return finiteNumber(
            this.transientSpeed ?? properties.speed,
            1,
            -MAX_PLAYBACK_SPEED,
            MAX_PLAYBACK_SPEED
        );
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
        const requested = String(this.transientClip ?? properties.clip ?? '').trim();
        if (!requested) return this.clips[0] || null;
        return this.clips.find((clip) => clip.name === requested)
            || this.clips.find((clip) => clip.name.toLocaleLowerCase() === requested.toLocaleLowerCase())
            || this.clips[0]
            || null;
    }

    _selectClip(properties, crossFade, fadeSeconds = null) {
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
            this._alignReversedOnce(next, properties);
            const duration = finiteNumber(fadeSeconds ?? properties.crossFade, 0.2, 0, 10);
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
        if (this.mixer) this.mixer.timeScale = this._speedFor(properties);
    }

    // A reversed one-shot must start from the clip's end: three clamps a
    // LoopOnce action sitting at time 0 to zero progress when timeScale is
    // negative and dispatches 'finished' on the first mixer update, so
    // nothing would ever play.
    _alignReversedOnce(action, properties = this.context.getComponent()?.properties || {}) {
        if (!action) return;
        const loopName = LOOP_MODES[properties.loop] ? properties.loop : 'repeat';
        if (loopName !== 'once' || this._speedFor(properties) >= 0) return;
        if (action.time === 0) action.time = action.getClip?.()?.duration || 0;
    }

    play(args = {}) {
        if (this.destroyed) return false;
        const request = isRecord(args) ? args : {};
        const requestedClip = typeof request.clip === 'string' ? request.clip.trim() : '';
        const requestedSpeed = finiteNumber(
            request.speed, null, -MAX_PLAYBACK_SPEED, MAX_PLAYBACK_SPEED);
        if (requestedSpeed !== null) this.transientSpeed = requestedSpeed;
        if (requestedClip) this.transientClip = requestedClip;
        // Treat controls as desired playback state even while an asynchronous
        // Model component is still loading. The next source discovery then
        // honors the user's most recent action instead of reverting to autoplay.
        const restartFromEnd = this.playbackState === 'finished';
        this.playbackState = 'playing';
        if (!this.source && !this._refreshSource(false)) {
            this._setStatus();
            return true;
        }
        const properties = this.context.getComponent()?.properties || {};
        const fadeSeconds = finiteNumber(request.fadeSeconds, null, 0, 10);
        if (requestedClip) {
            if (!this._selectClip(properties, true, fadeSeconds)) return false;
        } else if (!this.action && !this._selectClip(properties, false)) {
            return false;
        }
        if (restartFromEnd) this.action.reset();
        this._alignReversedOnce(this.action, properties);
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

    restart(args = {}) {
        if (this.destroyed) return false;
        const request = isRecord(args) ? args : {};
        const requestedClip = typeof request.clip === 'string' ? request.clip.trim() : '';
        if (requestedClip) {
            this.transientClip = requestedClip;
            if (this.mixer) {
                // A restart is a hard cut, so switch clips without a fade.
                this.playbackState = 'playing';
                this._selectClip(this.context.getComponent()?.properties || {}, false);
            }
        }
        if (!this.action) {
            this.play();
            if (!this.action) return true;
        }
        this.action.reset();
        this._alignReversedOnce(this.action);
        this.action.paused = false;
        this.action.enabled = true;
        this.action.play();
        this.playbackState = 'playing';
        this._setStatus();
        return true;
    }

    async _handleFinished(event) {
        const component = this.context.getComponent();
        const clip = event?.action?.getClip?.()?.name || '';
        const generation = this._finishedGeneration;
        for (const action of component?.properties?.onFinished || []) {
            if (this.destroyed || generation !== this._finishedGeneration) return;
            await this.context.manager?.executeTriggerAction?.(this.context.host, action, {
                type: 'animation-finished',
                animationComponentId: component.id,
                clip
            });
        }
        if (this.destroyed || generation !== this._finishedGeneration) return;
        // Message triggers on this object can chain from the completion too.
        this.context.manager?.emitMessage?.(this.context.target, 'animation-finished', {
            clip,
            componentId: component?.id || null
        }, {
            objectId: this.context.target?.id || null,
            componentId: component?.id || null
        });
    }

    getEditorState() {
        return {
            clips: this.clips
                .map((clip) => String(clip?.name ?? ''))
                .filter((name) => name),
            activeClip: this.action?.getClip?.()?.name || null,
            playing: this.playbackState === 'playing'
        };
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
        execute(runtime, args) {
            return runtime[method](args);
        }
    };
}

function validateModelAnimation(component) {
    return validateComponentActions(
        component.properties?.onFinished || [],
        'properties.onFinished'
    );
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
            crossFade: 0.2,
            onFinished: []
        },
        propertySchema: {
            clip: {
                type: 'string',
                editor: 'runtime-enum',
                runtimeOptions: 'clips',
                label: 'Clip name',
                placeholder: 'Blank uses the first clip',
                description: 'Available clip names appear after the model loads; a typed name is kept even when it is not in the list.'
            },
            speed: {
                type: 'number', label: 'Playback speed', min: -8, max: 8, step: 0.05,
                description: 'Negative speeds play the clip in reverse.'
            },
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
            crossFade: { type: 'number', label: 'Cross-fade seconds', min: 0, max: 10, step: 0.05 },
            onFinished: {
                type: 'actions',
                label: 'On finished',
                description: 'Runs when a non-looping clip reaches its end.',
                supportedActions: [...SUPPORTED_TRIGGER_ACTIONS]
            }
        },
        actions: {
            // Play accepts optional transient `{ clip, fadeSeconds, speed }`
            // arguments and restart accepts `{ clip }`; neither mutates the
            // authored component properties.
            play: animationAction('Play animation', 'play'),
            pause: animationAction('Pause animation', 'pause'),
            stop: animationAction('Stop animation', 'stop'),
            toggle: animationAction('Toggle animation', 'toggle'),
            restart: animationAction('Restart animation', 'restart')
        },
        validate: validateModelAnimation,
        createRuntime: (context) => new ModelAnimationComponentRuntime(context)
    };
}
