// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { inputLimitMessage, MAX_PROMPT_CHARACTERS } from '../index.js';
// Pending input belongs to the exact window and session that submitted it.
// It is never replayed after a disconnect or host restart.
export class FollowupMessages {
    constructor(host) { this.host = host; }

    current(thread, entry) {
        const session = this.host.sessions.get(thread.sessionId);
        return !this.host.closed && this.host.threads.get(thread.id) === thread &&
            thread.followupGeneration === entry.generation &&
            session?.sockets.has(entry.socket) && entry.socket.readyState === 1 &&
            thread.controllerSocket === entry.socket;
    }

    status(thread, entry, delivery, reason = '') {
        entry.delivery = delivery;
        this.host._appendEvent(thread, { kind: 'message-delivery', messageId: entry.id, delivery,
            reason: String(reason).slice(0, 2000) });
    }

    async send(session, payload, socket) {
        const thread = this.host._ownedThread(session, payload.threadId);
        if (thread.archived || thread.maintenance) throw new Error('Restore the conversation or wait for its tool upgrade before sending');
        if (thread.parentThreadId) throw new Error('Send follow-ups to the main conversation');
        if (!session.sockets.has(socket) || socket.readyState !== 1) throw new Error('The Grid window disconnected');
        if (thread.controllerSocket && thread.controllerSocket !== socket) {
            throw new Error('Send messages from the Grid window controlling this conversation');
        }
        const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
        if (!prompt) throw new Error('Enter a message');
        if (prompt.length>MAX_PROMPT_CHARACTERS) throw new Error(inputLimitMessage(prompt.length,MAX_PROMPT_CHARACTERS));
        if (!['steer', 'queue'].includes(payload.delivery)) throw new Error('Choose Steer now or Queue next');
        if (typeof payload.messageId !== 'string' || !/^[\w-]{1,80}$/.test(payload.messageId)) throw new Error('Invalid message ID');
        const fingerprint = JSON.stringify([prompt, payload.delivery, payload.attachmentIds || []]);
        thread.followupReceipts ||= new Map();
        const previous = thread.followupReceipts.get(payload.messageId);
        if (previous) {
            if (previous.fingerprint !== fingerprint) throw new Error('Message ID already used for different input');
            return { messageId: previous.id, delivery: previous.delivery };
        }
        thread.followupQueue ||= [];
        if (thread.followupQueue.length + (thread.followupSending ? 1 : 0) >= 8) throw new Error('At most 8 follow-up messages can be pending');
        // Verify now without consuming; dequeue verifies again through the normal
        // attachment boundary. Reserved IDs cannot be reused by another message.
        if (payload.attachmentIds !== undefined && (!Array.isArray(payload.attachmentIds) ||
            payload.attachmentIds.some(id => typeof id !== 'string'))) throw new Error('Invalid attachment list');
        const reserved = new Set([...this.host.threads.values()].filter(t => t.sessionId === session.id)
            .flatMap(t => [...(t.followupQueue || []), ...(t.followupSending ? [t.followupSending] : [])])
            .flatMap(e => e.attachmentIds));
        if ((payload.attachmentIds || []).some(id => reserved.has(id))) throw new Error('An attachment is already queued');
        const attachments = this.host._takeTurnAttachments(session, payload, { consume: false });
        thread.controllerSocket = socket;
        thread.followupGeneration ||= 0;
        const entry = { id: payload.messageId, prompt, mode: payload.delivery,
            attachmentIds: attachments.map(a => a.id), socket,
            generation: thread.followupGeneration, fingerprint, delivery: 'queued' };
        thread.followupReceipts.set(entry.id, entry);
        while (thread.followupReceipts.size > 64) {
            const oldest = [...thread.followupReceipts].find(([, e]) => !['queued', 'sending'].includes(e.delivery));
            if (!oldest) break;
            thread.followupReceipts.delete(oldest[0]);
        }
        thread.followupQueue.push(entry);
        this.host._appendEvent(thread, { kind: 'user-message', text: prompt, messageId: entry.id,
            delivery: 'queued', attachments: attachments.map(a => ({ attachmentId: a.id, name: a.name, mimeType: a.mimeType, size: a.size })) });
        this.drain(thread);
        return { messageId: entry.id, delivery: entry.delivery };
    }

    cancel(thread, reason = 'Pending messages cancelled') {
        thread.followupGeneration = (thread.followupGeneration || 0) + 1;
        for (const entry of thread.followupQueue || []) this.status(thread, entry, 'cancelled', reason);
        thread.followupQueue = [];
        if (thread.followupSending && ['queued', 'sending'].includes(thread.followupSending.delivery)) {
            this.status(thread, thread.followupSending, 'cancelled', reason);
        }
    }

    remove(session, payload, socket) {
        const thread = this.host._ownedThread(session, payload.threadId);
        if (thread.controllerSocket !== socket) throw new Error('This window does not control the conversation');
        const index = (thread.followupQueue || []).findIndex(e => e.id === payload.messageId);
        if (index < 0) throw new Error('That message has already left the queue');
        const [entry] = thread.followupQueue.splice(index, 1);
        this.status(thread, entry, 'cancelled', 'Removed from queue');
        return { cancelled: true };
    }

    drain(thread) {
        if (thread.followupSending || thread.turnStarting || !thread.followupQueue?.length) return;
        // Steers go to the active turn immediately; queued follow-ups keep FIFO
        // order and begin only after successful completion of the current turn.
        const index = thread.activeTurnId ? thread.followupQueue.findIndex(e => e.mode === 'steer') : 0;
        if (index < 0) return;
        const [entry] = thread.followupQueue.splice(index, 1);
        thread.followupSending = entry;
        const run = async () => {
            try {
                if (!this.current(thread, entry)) throw new Error('The submitting window is no longer active');
                this.status(thread, entry, 'sending');
                const session = this.host.sessions.get(thread.sessionId);
                const adapter = await this.host._getAdapter();
                if (!this.current(thread, entry)) throw new Error('The submitting window is no longer active');
                const turnId = thread.activeTurnId;
                if (turnId && entry.mode === 'steer') {
                    if (typeof adapter.steerTurn !== 'function') throw new Error('This Codex version cannot steer; use Queue next');
                    const attachments = this.host._takeTurnAttachments(session, entry);
                    try {
                        await adapter.steerTurn({ threadId: thread.id, expectedTurnId: turnId, prompt: entry.prompt, attachments });
                    } catch (error) {
                        for (const a of attachments) session.attachments.set(a.id, a);
                        throw error; // Never retry an uncertain provider delivery as a new turn.
                    }
                } else {
                    await this.host._startTurn(session, { threadId: thread.id, prompt: entry.prompt, attachmentIds: entry.attachmentIds },
                        entry.socket, thread.delegation, { alreadyLogged: true, messageId: entry.id, isCurrent: () => this.current(thread, entry) });
                }
                if (this.current(thread, entry)) this.status(thread, entry, 'sent');
            } catch (error) {
                if (entry.delivery !== 'cancelled') this.status(thread, entry, 'failed', error.message);
                // A late rejection from a dead connection cannot cancel new input.
                if (entry.generation === thread.followupGeneration) {
                    this.cancel(thread, 'Earlier message failed; resend pending messages when ready');
                }
            } finally {
                thread.followupSending = null;
                this.drain(thread);
            }
        };
        void run();
    }
}
