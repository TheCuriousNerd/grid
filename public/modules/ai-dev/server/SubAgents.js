// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { createChatHistory } from '../index.js';
import { versionSummary } from './MessageVersions.js';

export const MAX_SUBAGENTS_PER_THREAD = 24;
export const MAX_TRACKED_THREADS = 6 * (1 + MAX_SUBAGENTS_PER_THREAD);
const text = (value, max = 160) => typeof value === 'string' ? value.slice(0, max) : null;
export const conversationFields = value => ({ title:typeof value.title === 'string' ? value.title.slice(0,120) : null, archived: value.archived === true,
    archivedAt: Number.isFinite(value.archivedAt) ? value.archivedAt : null,
    continuationOf: typeof value.continuationOf === 'string' ? value.continuationOf.slice(0,160) : null,
    continuedAs: typeof value.continuedAs === 'string' ? value.continuedAs.slice(0,160) : null,
    editedFrom: text(value.editedFrom), editedSequence: Number.isSafeInteger(value.editedSequence) ? value.editedSequence : null,
    editRequestId: text(value.editRequestId,80), editContextSequence: Number.isSafeInteger(value.editContextSequence) ? value.editContextSequence : null });

export function subagentFields(value) {
    return {
        parentThreadId: text(value.parentThreadId), rootThreadId: text(value.rootThreadId),
        agentName: text(value.agentName, 80), agentRole: text(value.agentRole, 80),
        agentTask: text(value.agentTask, 4000), agentStatus: text(value.agentStatus, 40)
    };
}
export function threadSummary(thread) {
    return {
        threadId: thread.id, delegated: thread.delegated === true, mode: thread.mode,
        model: thread.model, effort: thread.effort, serviceTier: thread.serviceTier || 'default',
        activeTurnId: thread.activeTurnId, messageVersions:versionSummary(thread), ...subagentFields(thread), ...conversationFields(thread),
        createdAt: thread.createdAt || null, title: typeof thread.title === 'string' ? thread.title.slice(0,120) : null,
        toolsetVersion: thread.toolsetVersion || 1
    };
}

// Only provider-reported children of already-owned threads enter this registry.
// No browser request can attach an arbitrary Codex thread to a Grid profile.
export const subagentHostMethods = {
    _rootThread(thread) { return this.threads.get(thread?.rootThreadId) || thread; },

    _publishSubagent(thread) {
        const session = this.sessions.get(thread.sessionId);
        if (session) this._broadcastSession(session, { type: 'subagent/updated', payload: threadSummary(thread) });
        this._scheduleThreadStatePersist();
    },

    _trackSubagent(parent, info) {
        const id = text(info.id);
        const root = this._rootThread(parent);
        const session = this.sessions.get(parent?.sessionId);
        if (session?.threads.size >= MAX_TRACKED_THREADS) return null;
        if (this.closed || !id || !session || !root || id === root.id || this.threads.get(parent.id) !== parent) return null;
        let child = this.threads.get(id);
        if (child) return child.sessionId === session.id && child.parentThreadId === parent.id ? child : null;
        if ([...session.threads].filter(key => this.threads.get(key)?.rootThreadId === root.id).length >= MAX_SUBAGENTS_PER_THREAD) return null;
        child = {
            id, sessionId: session.id, parentThreadId: parent.id, rootThreadId: root.id,
            toolsetVersion: root.toolsetVersion || 1,
            agentName: text(info.agentNickname || info.agentName, 80) || `Agent ${[...session.threads].filter(key => this.threads.get(key)?.rootThreadId === root.id).length + 1}`,
            agentRole: text(info.agentRole, 80), agentTask: text(info.prompt, 4000), agentStatus: 'pendingInit',
            mode: root.mode, cwd: root.cwd, runtimeWorkspaceRoots: root.runtimeWorkspaceRoots,
            model: info.model || parent.model, effort: parent.effort, serviceTier: parent.serviceTier,
            controllerSocket: root.controllerSocket, delegation: root.delegation,
            activeTurnId: null, turnStarting: false, completedTurnIds: new Set(),
            spaceToolCallsByTurn: new Map(), events: [], eventBytes: 0, chatHistory: createChatHistory(),
            turnTimeout: null, createdAt: Date.now()
        };
        this.threads.set(id, child);
        session.threads.add(id);
        this._publishSubagent(child);
        void this._watchSubagent(child);
        return child;
    },

    async _watchSubagent(child) {
        // Archived descendants are local history. Restore alone does not grant
        // provider access either: wait for the root's explicit-send recovery.
        const generation = this.adapterGeneration;
        const current = () => {
            const root = this._rootThread(child);
            return generation === this.adapterGeneration && this.threads.get(child.id) === child && !root?.archived && !root?.providerResumePending;
        };
        if (!current() || !this.adapter?.watchSubagent) return;
        if (child.watching) { child.refreshAfterWatch = true; return; }
        child.watching = true;
        try {
            const resumeOnly = !!child.recoverAfterExit;
            const { thread, turns } = await this.adapter.watchSubagent(child.id, { resumeOnly });
            if (!current()) return;
            delete child.recoverAfterExit;
            child.agentName = text(thread?.agentNickname, 80) || child.agentName;
            child.agentRole = text(thread?.agentRole, 80) || child.agentRole;
            child.model = text(thread?.model) || child.model;
            child.agentTask ||= text(thread?.preview, 4000);
            for (const turn of turns || []) {
                for (const item of turn.items || []) {
                    if (item.type === 'userMessage') {
                        const task = (item.content || []).filter(part => part.type === 'text').map(part => part.text).join('\n');
                        if (task) child.agentTask = text(task, 4000);
                        continue;
                    }
                    if (item.type === 'reasoning') continue;
                    if (child.events.some(event => event.kind === 'item-completed' && event.item?.id === item.id)) continue;
                    this._onAdapterNotification({ method: 'item/completed', params: { threadId: child.id, turnId: turn.id, item } });
                }
                if (turn.status === 'inProgress' && !child.completedTurnIds.has(turn.id) && !['completed', 'errored', 'interrupted', 'shutdown'].includes(child.agentStatus)) {
                    child.activeTurnId = turn.id;
                    child.agentStatus = 'running';
                }
            }
            if (!resumeOnly && thread?.status?.type === 'idle') { child.activeTurnId = null; child.agentStatus = 'completed'; }
            this._publishSubagent(child);
        } catch (error) {
            if (!current()) return;
            child.agentStatus = 'unavailable';
            this._appendEvent(child, { kind: 'turn-completed', status: 'failed', error: `Agent updates unavailable: ${error.message}` });
            this._publishSubagent(child);
        } finally {
            child.watching = false;
            if (child.refreshAfterWatch && this.threads.get(child.id) === child) {
                child.refreshAfterWatch = false;
                void this._watchSubagent(child);
            }
        }
    },

    _observeSubagents(method, params) {
        if (method === 'thread/started') {
            const info = params?.thread;
            const source = info?.source?.subAgent?.thread_spawn;
            const parent = this.threads.get(info?.parentThreadId || source?.parent_thread_id);
            if (parent) this._trackSubagent(parent, { ...info, agentNickname: info.agentNickname || source?.agent_nickname, agentRole: info.agentRole || source?.agent_role });
        }
        const parent = this.threads.get(params?.threadId);
        const item = params?.item;
        if (parent && item?.type === 'subAgentActivity') {
            const child = item.kind === 'started'
                ? this._trackSubagent(parent, { id: item.agentThreadId, agentName: item.agentPath?.split('/').filter(Boolean).at(-1) })
                : this.threads.get(item.agentThreadId);
            if (child?.parentThreadId && child.rootThreadId === this._rootThread(parent).id) {
                child.agentStatus = item.kind === 'completed' ? 'completed' : item.kind === 'interrupted' ? 'interrupted' : 'running';
                if (['completed', 'interrupted'].includes(item.kind)) {
                    child.activeTurnId = null;
                    if (method === 'item/completed') void this._watchSubagent(child);
                }
                this._publishSubagent(child);
            }
        }
        if (parent && item?.type === 'collabAgentToolCall') {
            for (const id of (item.receiverThreadIds || []).slice(0, MAX_SUBAGENTS_PER_THREAD)) {
                const child = item.tool === 'spawnAgent' ? this._trackSubagent(parent, { id, prompt: item.prompt, model: item.model }) : this.threads.get(id);
                if (!child?.parentThreadId || child.rootThreadId !== this._rootThread(parent).id) continue;
                if (item.prompt && ['spawnAgent', 'sendInput', 'followupTask'].includes(item.tool)) child.agentTask = text(item.prompt, 4000);
                const state = item.agentsStates?.[id];
                if (state?.status) child.agentStatus = text(state.status, 40);
                if (state?.message && state.message !== child.lastAgentMessage && !child.events.some(event => event.kind === 'assistant-delta' || event.item?.type === 'agentMessage')) {
                    child.lastAgentMessage = state.message;
                    this._appendEvent(child, { kind: 'item-completed', turnId: child.activeTurnId,
                        item: { id: `result-${item.id}`, type: 'agentMessage', text: text(state.message, 16000) } });
                }
                if (['completed', 'errored', 'shutdown', 'notFound', 'interrupted'].includes(child.agentStatus)) child.activeTurnId = null;
                this._publishSubagent(child);
            }
        }
        if (parent?.parentThreadId && method === 'thread/status/changed') {
            const status = params.status;
            parent.agentStatus = status?.type === 'active'
                ? (status.activeFlags?.includes('waitingOnApproval') ? 'waitingApproval' : 'running')
                : status?.type === 'systemError' ? 'errored' : parent.agentStatus;
            this._publishSubagent(parent);
        }
    }
};
