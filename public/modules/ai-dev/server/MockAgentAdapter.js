// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { EventEmitter } from 'events';
import crypto from 'crypto';

export class MockAgentAdapter extends EventEmitter {
    constructor() {
        super();
        this.threads = new Map();
        this.requests = new Map();
        this.loggedIn = true;
        this.threadBindings = new Map();
        this.providerThreads = new Map();
    }

    async start() {
        return { binary: 'mock', version: 'mock-1' };
    }

    async getStatus() {
        return {
            authenticated: this.loggedIn,
            accountType: this.loggedIn ? 'chatgpt' : null,
            planType: this.loggedIn ? 'test' : null,
            requiresOpenaiAuth: !this.loggedIn,
            adapter: 'mock',
            version: 'mock-1'
        };
    }

    async startLogin() {
        this.loggedIn = true;
        queueMicrotask(() => this.emit('notification', {
            method: 'account/login/completed',
            params: { success: true }
        }));
        return {
            type: 'chatgpt',
            loginId: 'mock-login',
            authUrl: 'http://localhost/mock-login',
            verificationUrl: null,
            userCode: null
        };
    }

    async cancelLogin() {
        return { cancelled: true };
    }

    async logout() {
        this.loggedIn = false;
        return { loggedOut: true };
    }

    async listModels() {
        return [{
            id: 'mock-codex',
            displayName: 'Mock Codex',
            description: 'Deterministic Grid integration test model',
            isDefault: true,
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: ['low', 'medium', 'high']
        }];
    }

    bindThread(threadId, providerThreadId) {
        const state = this.providerThreads.get(providerThreadId) || this.threads.get(providerThreadId);
        if (state) { this.threads.delete(providerThreadId); this.threads.set(threadId, state); }
        this.threadBindings.set(threadId, providerThreadId);
    }

    async deleteReplacedThread(providerThreadId) {
        this.providerThreads.delete(providerThreadId);this.threads.delete(providerThreadId);
        for(const [logical,provider] of this.threadBindings)if(provider===providerThreadId){this.threads.delete(logical);this.threadBindings.delete(logical);}
        return {deleted:true};
    }

    async startThread({ model = 'mock-codex', mode = 'module' } = {}) {
        const threadId = `mock-thread-${crypto.randomUUID()}`;
        this.threads.set(threadId, { model, mode, activeTurn: null });
        this.providerThreads.set(threadId,this.threads.get(threadId));
        queueMicrotask(() => this.emit('notification', {
            method: 'thread/started',
            params: { thread: { id: threadId } }
        }));
        return { threadId, model, effort: 'medium', mode };
    }

    async resumeThread({
        threadId,
        providerThreadId = threadId,
        deferBinding = false,
        model = 'mock-codex',
        mode = 'module'
    } = {}) {
        if (!threadId) throw new Error('Mock thread id is required');
        if(!this.providerThreads.has(providerThreadId))this.providerThreads.set(providerThreadId,{model,mode,activeTurn:null});
        if(!deferBinding)this.bindThread(threadId,providerThreadId);
        return { threadId, model, effort: 'medium', mode };
    }

    async steerTurn({ threadId, expectedTurnId, prompt } = {}) {
        const thread = this.threads.get(threadId);
        if (!thread?.activeTurn || thread.activeTurn !== expectedTurnId) throw new Error('No matching active turn');
        this.emit('notification', { method: 'item/agentMessage/delta', params: { threadId,
            turnId: expectedTurnId, itemId: `mock-steer-${crypto.randomUUID()}`, delta: `Mock Codex steering: ${prompt}` } });
        return { turnId: expectedTurnId };
    }

    async startTurn({ threadId, prompt } = {}) {
        const thread = this.threads.get(threadId);
        if (!thread) throw new Error('Mock thread not found');
        const turnId = `mock-turn-${crypto.randomUUID()}`;
        thread.activeTurn = turnId;
        queueMicrotask(() => {
            this.emit('notification', {
                method: 'turn/started',
                params: { threadId, turn: { id: turnId, status: 'inProgress' } }
            });
            this.emit('notification', {
                method: 'item/agentMessage/delta',
                params: {
                    threadId,
                    turnId,
                    itemId: `mock-message-${turnId}`,
                    delta: `Mock Codex received: ${String(prompt).slice(0, 2_000)}`
                }
            });

            if (String(prompt).includes('[reasoning]')) this.emit('notification', {
                method:'item/reasoning/summaryTextDelta',params:{threadId,turnId,itemId:`mock-reasoning-${turnId}`,summaryIndex:0,
                    delta:'Mock reasoning summary: checking the saved context before choosing the next action.'}
            });

            if (String(prompt).includes('[chat-search]')) {
                const id=`mock-chat-${crypto.randomUUID()}`;
                this.requests.set(String(id),{kind:'conversation-tool',threadId,turnId});
                this.emit('server-request',{id,method:'item/tool/call',params:{threadId,turnId,tool:'grid_conversations',arguments:{action:'search',query:'amber'}}});
                return;
            }

            if (String(prompt).includes('[grid-observe]')) {
                const id = `mock-space-tool-${crypto.randomUUID()}`;
                this.requests.set(String(id), {
                    kind: 'space-tool',
                    threadId,
                    turnId
                });
                this.emit('server-request', {
                    id,
                    method: 'item/tool/call',
                    params: {
                        threadId,
                        turnId,
                        callId: `mock-call-${turnId}`,
                        tool: 'grid_observe_space',
                        arguments: {}
                    }
                });
                return;
            }

            if (String(prompt).includes('[approve-command]')) {
                const id = `mock-approval-${crypto.randomUUID()}`;
                this.requests.set(String(id), { kind: 'approval', threadId, turnId });
                this.emit('server-request', {
                    id,
                    method: 'item/commandExecution/requestApproval',
                    params: {
                        threadId,
                        turnId,
                        itemId: `mock-command-${turnId}`,
                        command: ['node', '--check', 'module.js'],
                        cwd: 'workspace',
                        reason: 'Run a deterministic syntax check'
                    }
                });
                return;
            }
            if (String(prompt).includes('[ask-user]')) {
                const id = `mock-question-${crypto.randomUUID()}`;
                this.requests.set(String(id), { kind: 'user-input', threadId, turnId });
                this.emit('server-request', {
                    id,
                    method: 'item/tool/requestUserInput',
                    params: {
                        threadId,
                        turnId,
                        itemId: `mock-question-item-${turnId}`,
                        questions: [{
                            id: 'direction',
                            header: 'Direction',
                            question: 'Which direction should the mock take?',
                            options: [
                                { label: 'Safe', description: 'Use the safe fixture path.' },
                                { label: 'Fast', description: 'Use the short fixture path.' }
                            ]
                        }]
                    }
                });
                return;
            }
            this._complete(threadId, turnId);
        });
        return { turnId, status: 'inProgress' };
    }

    respond(id, result = null) {
        const request = this.requests.get(String(id));
        if (!request) return false;
        this.requests.delete(String(id));
        if (request.kind === 'space-tool' || request.kind === 'conversation-tool') {
            this.emit('notification', {
                method: 'item/agentMessage/delta',
                params: {
                    threadId: request.threadId,
                    turnId: request.turnId,
                    itemId: `mock-space-result-${request.turnId}`,
                    delta: request.kind === 'conversation-tool' ? `Mock chat search: ${String(result?.contentItems?.[0]?.text || 'No result').slice(0,4000)}` : result?.success
                        ? 'I observed the active Grid space.'
                        : 'I could not observe the active Grid space.'
                }
            });
            this._complete(request.threadId, request.turnId);
            return true;
        }
        this.emit('notification', {
            method: 'item/commandExecution/outputDelta',
            params: {
                threadId: request.threadId,
                turnId: request.turnId,
                itemId: `mock-command-${request.turnId}`,
                delta: request.kind === 'user-input'
                    ? `Mock answer: ${result?.answers?.direction?.answers?.join(', ') || 'none'}\n`
                    : result?.decision === 'accept' || result?.decision === 'acceptForSession'
                        ? 'Mock command approved\n'
                        : 'Mock command declined\n'
            }
        });
        this._complete(request.threadId, request.turnId);
        return true;
    }

    _complete(threadId, turnId) {
        const thread = this.threads.get(threadId);
        if (thread?.activeTurn === turnId) thread.activeTurn = null;
        this.emit('notification', {
            method: 'turn/completed',
            params: { threadId, turn: { id: turnId, status: 'completed' } }
        });
    }

    async interruptTurn(threadId, turnId) {
        const thread = this.threads.get(threadId);
        if (thread?.activeTurn === turnId) thread.activeTurn = null;
        queueMicrotask(() => this.emit('notification', {
            method: 'turn/completed',
            params: { threadId, turn: { id: turnId, status: 'interrupted' } }
        }));
        return { interrupted: true };
    }

    async closeThread(threadId) {
        this.threads.delete(threadId);
        for (const [id, request] of this.requests) {
            if (request.threadId === threadId) this.requests.delete(id);
        }
        return { closed: true };
    }

    async releaseThread(threadId) {
        await this.closeThread(threadId);
        return { released: true };
    }

    async deleteThread(threadId) {
        const provider=this.threadBindings.get(threadId)||threadId;
        await this.closeThread(threadId);
        await this.deleteReplacedThread(provider);
        return { deleted: true };
    }

    async stop() {
        this.threads.clear();
        this.requests.clear();
    }
}
