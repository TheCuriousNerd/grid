// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { validateComponentActions } from './TriggerComponent.js';

function finite(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function traceFrom(source) {
    if (Array.isArray(source?._componentActionTrace)) return source._componentActionTrace;
    if (Array.isArray(source?.event?._componentActionTrace)) return source.event._componentActionTrace;
    return [];
}

export class TimerSequenceComponentRuntime {
    constructor(context) {
        this.context = context;
        this.destroyed = false;
        this.running = false;
        this.timer = null;
        this.runCount = 0;
        this.sequenceGeneration = 0;
        this.fireQueue = [];
        this.fireDraining = false;
        this.fireTask = null;
        this.fireControllers = new Set();
    }

    start() {
        const component = this.context.getComponent();
        if (component.properties.autostart) return this.startTimer();
        this._setStatus('Stopped');
        return true;
    }

    _setStatus(label) {
        this.context.setStatus('ready', `${label} · ${this.runCount} run${this.runCount === 1 ? '' : 's'}`);
    }

    _clearTimer() {
        if (this.timer !== null) clearTimeout(this.timer);
        this.timer = null;
    }

    _schedule(seconds) {
        this._clearTimer();
        if (!this.running || this.destroyed) return;
        const delay = Math.max(0, finite(seconds, 0)) * 1000;
        this.timer = setTimeout(() => {
            this.timer = null;
            void this._tick();
        }, delay);
    }

    startTimer() {
        if (this.destroyed || this.running) return false;
        this.running = true;
        const properties = this.context.getComponent().properties || {};
        this._schedule(properties.delay);
        this._setStatus('Running');
        return true;
    }

    stopTimer() {
        if (this.destroyed) return false;
        const changed = this.running || this.timer !== null || this.fireDraining || this.fireQueue.length > 0;
        this.sequenceGeneration++;
        this.running = false;
        this._clearTimer();
        for (const controller of this.fireControllers) controller.abort();
        this.fireControllers.clear();
        this._cancelQueuedFires();
        this._setStatus('Stopped');
        return changed;
    }

    resetTimer() {
        if (this.destroyed) return false;
        this.stopTimer();
        this.runCount = 0;
        return this.startTimer();
    }

    _cancelQueuedFires() {
        for (const entry of this.fireQueue.splice(0)) entry.resolve(false);
    }

    fire(_args = {}, source = null) {
        if (this.destroyed) return false;
        const generation = this.sequenceGeneration;
        let resolveEntry;
        let rejectEntry;
        const result = new Promise((resolve, reject) => {
            resolveEntry = resolve;
            rejectEntry = reject;
        });
        this.fireQueue.push({ generation, source, resolve: resolveEntry, reject: rejectEntry });
        this._drainFires();
        return result;
    }

    async _runFire(generation, source) {
        if (this.destroyed || generation !== this.sequenceGeneration) return false;
        const component = this.context.getComponent();
        const actions = component.properties.actions || [];
        const runIndex = this.runCount + 1;
        const trace = traceFrom(source);
        const controller = new AbortController();
        this.fireControllers.add(controller);
        try {
            for (const action of actions) {
                if (this.destroyed || generation !== this.sequenceGeneration) return false;
                await this.context.manager.executeTriggerAction(this.context.host, action, {
                    type: 'timer',
                    timerComponentId: component.id,
                    runIndex,
                    _componentActionTrace: trace,
                    _actionSignal: controller.signal
                });
            }
        } finally {
            this.fireControllers.delete(controller);
        }
        if (this.destroyed || generation !== this.sequenceGeneration) return false;
        this.runCount = runIndex;
        this.context.grid.modules.emit('component:timer-fired', {
            target: { ...this.context.target },
            componentId: component.id,
            runIndex
        });
        this._setStatus(this.running ? 'Running' : 'Stopped');
        return true;
    }

    _drainFires() {
        if (this.fireDraining || this.destroyed) return;
        this.fireDraining = true;
        const task = (async () => {
            while (!this.destroyed && this.fireQueue.length) {
                const entry = this.fireQueue.shift();
                if (entry.generation !== this.sequenceGeneration) {
                    entry.resolve(false);
                    continue;
                }
                try {
                    entry.resolve(await this._runFire(entry.generation, entry.source));
                } catch (error) {
                    entry.reject(error);
                }
            }
            if (this.destroyed) this._cancelQueuedFires();
        })();
        this.fireTask = task;
        void task.finally(() => {
            if (this.fireTask === task) this.fireTask = null;
            this.fireDraining = false;
            if (!this.destroyed && this.fireQueue.length) this._drainFires();
        });
    }

    async _tick() {
        if (!this.running || this.destroyed) return;
        const generation = this.sequenceGeneration;
        try {
            // A wall-clock boundary starts a new causal action chain. Retaining
            // the trace that started the Timer would incorrectly reject a
            // legitimate delayed return to that component as a synchronous
            // recursion cycle. Direct `fire` calls still retain their source.
            await this.fire({}, null);
        } catch (error) {
            if (!this.destroyed && generation === this.sequenceGeneration) {
                this.running = false;
                this.context.setStatus('error', error?.message || String(error));
            }
            return;
        }
        if (!this.running || this.destroyed || generation !== this.sequenceGeneration) return;
        const properties = this.context.getComponent().properties || {};
        const maxRuns = Math.max(0, Math.trunc(finite(properties.maxRuns, 0)));
        const canRepeat = properties.repeat === true && (maxRuns === 0 || this.runCount < maxRuns);
        if (!canRepeat) {
            this.running = false;
            this._setStatus('Finished');
            return;
        }
        this._schedule(Math.max(0.01, finite(properties.interval, 1)));
    }

    update(nextComponent) {
        const restart = this.running || nextComponent.properties.autostart === true;
        this.stopTimer();
        this.runCount = 0;
        if (restart) this.startTimer();
        else this._setStatus('Stopped');
    }

    destroy() {
        this.destroyed = true;
        this.sequenceGeneration++;
        this.running = false;
        this._clearTimer();
        for (const controller of this.fireControllers) controller.abort();
        this.fireControllers.clear();
        this._cancelQueuedFires();
    }
}

function validateTimerSequence(component) {
    return validateComponentActions(component.properties?.actions || []);
}

export function createTimerSequenceComponentDefinition() {
    const action = (displayName, method) => ({
        displayName,
        execute(runtime, args, _context, source) {
            return runtime[method](args, source);
        }
    });
    return {
        type: 'timer-sequence',
        version: 1,
        displayName: 'Timer / Sequence',
        description: 'Runs actions after a delay, once or repeatedly.',
        keywords: ['delay', 'wait', 'repeat', 'every'],
        category: 'Logic',
        targets: ['object', 'space'],
        runtimeScope: 'background',
        allowMultiple: true,
        defaultProperties: {
            delay: 1,
            repeat: false,
            interval: 1,
            maxRuns: 0,
            autostart: false,
            actions: []
        },
        propertySchema: {
            delay: {
                type: 'number', label: 'Initial delay (seconds)', min: 0, max: 86400, step: 0.05
            },
            repeat: { type: 'boolean', label: 'Repeat' },
            interval: {
                type: 'number', label: 'Repeat interval (seconds)', min: 0.01, max: 86400, step: 0.05,
                visibleWhen: { property: 'repeat', equals: true }
            },
            maxRuns: {
                type: 'integer', label: 'Maximum runs', min: 0, max: 100000,
                description: '0 repeats until stopped.',
                visibleWhen: { property: 'repeat', equals: true }
            },
            autostart: { type: 'boolean', label: 'Start automatically' },
            actions: { type: 'actions', label: 'Ordered actions' }
        },
        actions: {
            start: action('Start timer', 'startTimer'),
            stop: action('Stop timer', 'stopTimer'),
            reset: action('Reset and start timer', 'resetTimer'),
            fire: action('Fire sequence now', 'fire')
        },
        validate: validateTimerSequence,
        createRuntime: (context) => new TimerSequenceComponentRuntime(context)
    };
}
