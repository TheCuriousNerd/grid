import { cloneJSON } from '../ComponentRegistry.js';
import { validateComponentActions } from './TriggerComponent.js';

const CONDITION_OPERATORS = new Set([
    'equals', 'not-equals', 'greater-than', 'greater-or-equal',
    'less-than', 'less-or-equal', 'truthy', 'falsy'
]);

function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function traceFrom(source) {
    if (Array.isArray(source?._componentActionTrace)) return source._componentActionTrace;
    if (Array.isArray(source?.event?._componentActionTrace)) return source.event._componentActionTrace;
    return [];
}

function normalizeName(value) {
    return typeof value === 'string' ? value.trim() : '';
}

export class StateMachineComponentRuntime {
    constructor(context) {
        this.context = context;
        this.destroyed = false;
        this.states = new Map();
        this.stateOrder = [];
        this.transitions = [];
        this.initialState = '';
        this.currentState = '';
        this.initialVariables = {};
        this.variables = {};
        this.transitionQueue = [];
        this.transitionDraining = false;
        this.transitionTask = null;
        this.activeTransitionToken = null;
        this.activeTransitionController = null;
        this.transitionTokenSequence = 0;
    }

    async start() {
        this._configure(this.context.getComponent());
        if (this.context.getComponent().properties.runInitialActions) {
            const controller = new AbortController();
            this.activeTransitionController = controller;
            try {
                await this._runActions(this.states.get(this.currentState)?.onEnter, {
                    type: 'state-initialized'
                }, null, controller.signal);
            } finally {
                if (this.activeTransitionController === controller) {
                    this.activeTransitionController = null;
                }
            }
        }
        this._setStatus();
    }

    _configure(component) {
        const properties = component?.properties || {};
        this.states = new Map();
        this.stateOrder = [];
        for (const state of properties.states || []) {
            const name = normalizeName(state?.name);
            if (!name) continue;
            this.states.set(name, state);
            this.stateOrder.push(name);
        }
        this.transitions = properties.transitions || [];
        const preferred = normalizeName(properties.initialState);
        this.initialState = this.states.has(preferred) ? preferred : this.stateOrder[0] || '';
        this.currentState = this.initialState;
        this.initialVariables = cloneJSON(properties.variables, {});
        this.variables = cloneJSON(this.initialVariables, {});
    }

    _setStatus() {
        this.context.setStatus('ready', this.currentState
            ? `Current state: ${this.currentState}`
            : 'No states configured');
    }

    async _runActions(actions, source = null, transitionToken = null, actionSignal = null) {
        const inheritedTrace = traceFrom(source);
        const trace = transitionToken && !inheritedTrace.includes(transitionToken)
            ? [...inheritedTrace, transitionToken]
            : inheritedTrace;
        for (const action of actions || []) {
            if (this.destroyed || actionSignal?.aborted) return false;
            await this.context.manager.executeTriggerAction(this.context.host, action, {
                type: 'state-machine',
                stateMachineComponentId: this.context.getComponent().id,
                state: this.currentState,
                _componentActionTrace: trace,
                _actionSignal: actionSignal
            });
            if (actionSignal?.aborted) return false;
        }
        return !this.destroyed && !actionSignal?.aborted;
    }

    _conditionPasses(condition) {
        const value = this.variables[normalizeName(condition.variable)];
        switch (condition.operator || 'equals') {
            case 'not-equals': return value !== condition.value;
            case 'greater-than': return Number(value) > Number(condition.value);
            case 'greater-or-equal': return Number(value) >= Number(condition.value);
            case 'less-than': return Number(value) < Number(condition.value);
            case 'less-or-equal': return Number(value) <= Number(condition.value);
            case 'truthy': return !!value;
            case 'falsy': return !value;
            case 'equals':
            default: return value === condition.value;
        }
    }

    _enqueueTransition(operation, source = null) {
        if (this.destroyed) return false;
        const reentrant = !!this.activeTransitionToken
            && traceFrom(source).includes(this.activeTransitionToken);
        let resolveEntry;
        let rejectEntry;
        const result = new Promise((resolve, reject) => {
            resolveEntry = resolve;
            rejectEntry = reject;
        });
        this.transitionQueue.push({ operation, resolve: resolveEntry, reject: rejectEntry });
        this._drainTransitions();
        if (reentrant) {
            // The current transition is awaiting the authored action that
            // requested this follow-up transition. Let that action complete
            // now; the queued transition runs immediately after the current
            // one instead of deadlocking the action chain.
            void result.catch((error) => {
                if (!this.destroyed) {
                    this.context.setStatus('error', error?.message || String(error));
                }
            });
            return true;
        }
        return result;
    }

    _drainTransitions() {
        if (this.transitionDraining || this.destroyed) return;
        this.transitionDraining = true;
        const task = (async () => {
            while (!this.destroyed && this.transitionQueue.length) {
                const entry = this.transitionQueue.shift();
                const token = `@state-transition\n${this.context.getComponent().id}\n${++this.transitionTokenSequence}`;
                const controller = new AbortController();
                this.activeTransitionToken = token;
                this.activeTransitionController = controller;
                try {
                    entry.resolve(await entry.operation(token, controller.signal));
                } catch (error) {
                    entry.reject(error);
                } finally {
                    if (this.activeTransitionToken === token) this.activeTransitionToken = null;
                    if (this.activeTransitionController === controller) {
                        this.activeTransitionController = null;
                    }
                }
            }
            if (this.destroyed) {
                for (const entry of this.transitionQueue.splice(0)) entry.resolve(false);
            }
        })();
        this.transitionTask = task;
        void task.finally(() => {
            if (this.transitionTask === task) this.transitionTask = null;
            this.transitionDraining = false;
            if (!this.destroyed && this.transitionQueue.length) this._drainTransitions();
        });
    }

    async _applyState(args = {}, source = null, {
        force = false,
        transitionActions = [],
        transitionToken = null,
        actionSignal = null
    } = {}) {
        const nextName = normalizeName(typeof args === 'string' ? args : args.state);
        if (this.destroyed || !this.states.has(nextName)) return false;
        if (!force && nextName === this.currentState) return false;
        const previousName = this.currentState;
        const previous = this.states.get(previousName);
        if (!await this._runActions(previous?.onExit, source, transitionToken, actionSignal)) return false;
        this.currentState = nextName;
        if (!await this._runActions(transitionActions, source, transitionToken, actionSignal)) return false;
        if (!await this._runActions(
            this.states.get(nextName)?.onEnter, source, transitionToken, actionSignal)) return false;
        this._setStatus();
        this.context.grid.modules.emit('component:state-changed', {
            target: { ...this.context.target },
            componentId: this.context.getComponent().id,
            previousState: previousName,
            state: nextName,
            variables: cloneJSON(this.variables, {})
        });
        return true;
    }

    setState(args = {}, source = null, options = {}) {
        return this._enqueueTransition((transitionToken, actionSignal) => this._applyState(args, source, {
            ...options,
            transitionToken,
            actionSignal
        }), source);
    }

    toggle(args = {}, source = null) {
        return this._enqueueTransition((transitionToken, actionSignal) => {
            const first = normalizeName(args.first) || this.stateOrder[0];
            const second = normalizeName(args.second) || this.stateOrder[1];
            if (!first || !second || !this.states.has(first) || !this.states.has(second)) return false;
            return this._applyState({
                state: this.currentState === first ? second : first
            }, source, { transitionToken, actionSignal });
        }, source);
    }

    reset(_args = {}, source = null) {
        return this._enqueueTransition((transitionToken, actionSignal) => {
            this.variables = cloneJSON(this.initialVariables, {});
            return this._applyState({ state: this.initialState }, source, {
                force: true,
                transitionToken,
                actionSignal
            });
        }, source);
    }

    setVariable(args = {}) {
        const name = normalizeName(args.name);
        if (this.destroyed || !name) return false;
        this.variables[name] = cloneJSON(args.value, args.value);
        this.context.grid.modules.emit('component:state-variable-changed', {
            target: { ...this.context.target },
            componentId: this.context.getComponent().id,
            name,
            value: cloneJSON(this.variables[name], null)
        });
        return true;
    }

    trigger(args = {}, source = null) {
        const eventName = normalizeName(typeof args === 'string' ? args : args.event || args.name);
        if (this.destroyed || !eventName) return false;
        return this._enqueueTransition((transitionToken, actionSignal) => {
            const transition = this.transitions.find((candidate) => {
                if (normalizeName(candidate.event) !== eventName) return false;
                const authoredFrom = candidate.from ?? '*';
                const from = (Array.isArray(authoredFrom) ? authoredFrom : [authoredFrom])
                    .map((name) => normalizeName(name));
                const matchesFrom = from.includes('*') || from.includes(this.currentState);
                return matchesFrom && (candidate.conditions || []).every((condition) =>
                    this._conditionPasses(condition));
            });
            if (!transition) return false;
            return this._applyState({ state: transition.to }, source, {
                transitionActions: transition.actions || [],
                transitionToken,
                actionSignal
            });
        }, source);
    }

    handleEvent(eventName, event) {
        const transitionEvent = eventName === 'message' && normalizeName(event?.name)
            ? event.name
            : eventName;
        return this.trigger({ event: transitionEvent }, event);
    }

    update(nextComponent) {
        // Configuration is authoritative over an in-flight authored sequence.
        // In particular, release lifecycle-owned waits before queueing the
        // replacement configuration behind the current transition.
        this.activeTransitionController?.abort();
        return this._enqueueTransition(async (transitionToken, actionSignal) => {
            this._configure(nextComponent);
            if (nextComponent.properties.runInitialActions) {
                await this._runActions(this.states.get(this.currentState)?.onEnter, {
                    type: 'state-initialized'
                }, transitionToken, actionSignal);
            }
            this._setStatus();
            return true;
        });
    }

    destroy() {
        this.destroyed = true;
        this.states.clear();
        this.transitions = [];
        this.variables = {};
        this.activeTransitionToken = null;
        this.activeTransitionController?.abort();
        this.activeTransitionController = null;
        for (const entry of this.transitionQueue.splice(0)) entry.resolve(false);
    }
}

function validateStateMachine(component) {
    const properties = component.properties || {};
    const errors = [];
    if (!Array.isArray(properties.states) || properties.states.length === 0) {
        errors.push({ path: 'properties.states', message: 'Add at least one named state' });
        return errors;
    }
    const names = new Set();
    for (const [index, state] of properties.states.entries()) {
        const path = `properties.states.${index}`;
        const name = normalizeName(state?.name);
        if (!isRecord(state) || !name) {
            errors.push({ path, message: `State ${index + 1} requires a name` });
            continue;
        }
        if (names.has(name)) errors.push({ path: `${path}.name`, message: `State '${name}' is duplicated` });
        names.add(name);
        errors.push(...validateComponentActions(state.onEnter || [], `${path}.onEnter`));
        errors.push(...validateComponentActions(state.onExit || [], `${path}.onExit`));
    }
    const initial = normalizeName(properties.initialState);
    if (initial && !names.has(initial)) {
        errors.push({ path: 'properties.initialState', message: `Initial state '${initial}' does not exist` });
    }
    if (!isRecord(properties.variables)) {
        errors.push({ path: 'properties.variables', message: 'Variables must be a JSON object' });
    }
    if (!Array.isArray(properties.transitions)) {
        errors.push({ path: 'properties.transitions', message: 'Transitions must be a list' });
        return errors;
    }
    for (const [index, transition] of properties.transitions.entries()) {
        const path = `properties.transitions.${index}`;
        if (!isRecord(transition)) {
            errors.push({ path, message: `Transition ${index + 1} must be an object` });
            continue;
        }
        if (!normalizeName(transition.event)) {
            errors.push({ path: `${path}.event`, message: `Transition ${index + 1} requires an event` });
        }
        if (!names.has(normalizeName(transition.to))) {
            errors.push({ path: `${path}.to`, message: `Transition ${index + 1} targets an unknown state` });
        }
        const from = transition.from ?? '*';
        const fromValues = Array.isArray(from) ? from : [from];
        if (fromValues.some((name) => name !== '*' && !names.has(normalizeName(name)))) {
            errors.push({ path: `${path}.from`, message: `Transition ${index + 1} starts from an unknown state` });
        }
        if (!Array.isArray(transition.conditions || [])) {
            errors.push({ path: `${path}.conditions`, message: 'Transition conditions must be a list' });
        } else {
            for (const [conditionIndex, condition] of (transition.conditions || []).entries()) {
                if (!isRecord(condition) || !normalizeName(condition.variable)
                    || !CONDITION_OPERATORS.has(condition.operator || 'equals')) {
                    errors.push({
                        path: `${path}.conditions.${conditionIndex}`,
                        message: 'Condition requires a variable and supported operator'
                    });
                }
            }
        }
        errors.push(...validateComponentActions(transition.actions || [], `${path}.actions`));
    }
    return errors;
}

export function createStateMachineComponentDefinition() {
    const action = (displayName, method) => ({
        displayName,
        execute(runtime, args, _context, source) {
            return runtime[method](args, source);
        }
    });
    return {
        type: 'state-machine',
        version: 1,
        displayName: 'State Machine',
        description: 'Keeps local named state and variables, then runs conditional authored transitions.',
        category: 'Logic',
        targets: ['object', 'space'],
        allowMultiple: true,
        defaultProperties: {
            initialState: 'off',
            runInitialActions: false,
            states: [
                { name: 'off', onEnter: [], onExit: [] },
                { name: 'on', onEnter: [], onExit: [] }
            ],
            variables: {},
            transitions: []
        },
        propertySchema: {
            initialState: {
                type: 'string', label: 'Initial state', editor: 'hidden'
            },
            runInitialActions: {
                type: 'boolean', label: 'Run initial state actions',
                description: 'Runs the initial state onEnter actions when the component starts or reloads.'
            },
            states: {
                type: 'array', editor: 'state-machine', label: 'State machine',
                description: 'Create states, variables, transitions, conditions, and ordered actions.'
            },
            variables: {
                type: 'object', editor: 'hidden', label: 'Initial variables'
            },
            transitions: {
                type: 'array', editor: 'hidden', label: 'Transitions'
            }
        },
        actions: {
            'set-state': action('Set state', 'setState'),
            toggle: action('Toggle between two states', 'toggle'),
            reset: action('Reset state and variables', 'reset'),
            'set-variable': action('Set variable', 'setVariable'),
            trigger: action('Run a named transition', 'trigger')
        },
        // State transitions can execute arbitrary authored action chains. Keep
        // them local until commands have a durable layer-authority handoff and
        // permission proof instead of inferring trust from peer connectivity.
        replication: {
            runtime: 'local-only',
            fields: { '*': 'authored-configuration' },
            commands: {
                'set-state': 'local-only',
                toggle: 'local-only',
                reset: 'local-only',
                'set-variable': 'local-only',
                trigger: 'local-only'
            }
        },
        validate: validateStateMachine,
        createRuntime: (context) => new StateMachineComponentRuntime(context)
    };
}
