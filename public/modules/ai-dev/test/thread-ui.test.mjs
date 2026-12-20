// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { marked } from 'marked';
import aiDev, { conversationExport, scrollConversationTabs } from '../index.js';

test('conversation tabs scroll with vertical wheels, horizontal trackpads, and line/page deltas', () => {
    const strip = { scrollLeft: 0, scrollWidth: 1200, clientWidth: 400 };
    const wheel = (deltaX, deltaY, deltaMode = 0, ctrlKey = false) => {
        let prevented = false;
        scrollConversationTabs(strip, { deltaX, deltaY, deltaMode, ctrlKey,
            preventDefault() { prevented = true; }, stopPropagation() {} });
        return prevented;
    };
    assert.equal(wheel(0, 120), true);
    assert.equal(strip.scrollLeft, 120);
    wheel(80, 2);
    assert.equal(strip.scrollLeft, 200);
    wheel(0, -3, 1);
    assert.equal(strip.scrollLeft, 152);
    wheel(0, 1, 2);
    assert.equal(strip.scrollLeft, 552);
    assert.equal(wheel(0, 100, 0, true), false);
    assert.equal(strip.scrollLeft, 552);
    wheel(0, 1000);
    assert.equal(strip.scrollLeft, 800);
    assert.equal(wheel(0, 1), false);
    strip.scrollWidth = strip.clientWidth;
    strip.scrollLeft = 0;
    assert.equal(wheel(0, 120), false);
});

function harness() {
    const requests = [];
    const instance = Object.assign({}, aiDev, {
        threads: new Map([['a', { threadId: 'a' }], ['b', { threadId: 'b' }]]),
        currentThreadId: 'a', events: new Map([['b', [{ kind: 'user-message', text: 'Make a\nblue cube' }]]]),
        chatHistories: new Map(), views: new Set(),
        _confirmAction: async () => true, _request: async (...args) => requests.push(args),
        _syncThreadBusy() {}, _renderAll() {}, _notify(message) { throw new Error(message); }
    });
    return { instance, requests };
}

test('deleting a background tab keeps the selected conversation and removes only its own history', async () => {
    const { instance, requests } = harness();
    instance.chatHistories.set('a', {});
    instance.chatHistories.set('b', {});
    await instance._closeCurrentThread('b');
    assert.deepEqual(requests, [['thread/close', { threadId: 'b' }]]);
    assert.equal(instance.currentThreadId, 'a');
    assert.equal(instance.threads.has('a'), true);
    assert.equal(instance.events.has('b'), false);
    assert.equal(instance.chatHistories.has('b'), false);
    assert.equal(instance.chatHistories.has('a'), true);
});

test('deleting the selected tab chooses a remaining thread then returns to an empty conversation', async () => {
    const { instance } = harness();
    await instance._closeCurrentThread('a');
    assert.equal(instance.currentThreadId, 'b');
    await instance._closeCurrentThread('b');
    assert.equal(instance.currentThreadId, null);
});

test('cancelled deletion and a thread starting while confirmation is open do not send a delete request', async () => {
    const { instance, requests } = harness();
    instance._confirmAction = async () => false;
    await instance._closeCurrentThread('b');
    instance._confirmAction = async () => { instance.threads.get('b').activeTurnId = 'turn'; return true; };
    await instance._closeCurrentThread('b');
    assert.deepEqual(requests, []);
    assert.equal(instance.threads.size, 2);
});

test('conversation titles use bounded plain first-message text with an empty-thread fallback', () => {
    const { instance } = harness();
    assert.equal(instance._threadTitle('a', 3), 'Thread 3');
    instance.events.clear();
    assert.equal(instance._threadTitle('b'), 'Thread 2');
    instance.events.set('b', [{ kind: 'user-message', text: 'Make a\nblue cube' }]);
    assert.equal(instance._threadTitle('b'), 'Make a blue cube');
    instance.events.set('b', [{ kind: 'user-message', text: 'x'.repeat(500) }]);
    assert.equal(instance._threadTitle('b').length, 80);
});

test('conversation exports include all retained messages, final streamed text, attachments and activity', () => {
    const events = Array.from({ length: 120 }, (_, i) => ({ kind: 'user-message', text: `Message ${i}` }));
    events.push(
        { kind: 'user-message', text: 'See attached', attachments: [{ name: 'cube.js', size: 42, attachmentId: 'private-id' }] },
        { kind: 'assistant-delta', itemId: 'reply', delta: 'Partial' },
        { kind: 'item-completed', item: { type: 'agentMessage', id: 'reply', text: 'Final **answer**' } },
        { kind: 'command-output', itemId: 'command', delta: 'Output with ``` fences' },
        { kind: 'turn-completed', status: 'failed', error: 'Example failure' }
    );
    const input = { threadId: 'b', title: '../../Cube: test?', assistantName: 'Aster', events,
        historyTruncated: true, inProgress: true };
    const md = conversationExport(input);
    assert.equal(md.name, '-..-Cube- test-.md');
    assert.match(md.text, /Message 0/);
    assert.match(md.text, /Message 119/);
    assert.match(md.text, /## Aster\n\n```text\nFinal \*\*answer\*\*/);
    assert.doesNotMatch(md.text, /Partial/);
    assert.match(md.text, /Attachments: cube.js/);
    assert.match(md.text, /````text\nOutput with ``` fences\n````/);
    assert.match(md.text, /Example failure/);
    assert.match(md.text, /retained conversation/);
    assert.match(md.text, /response was in progress/);
    const json = conversationExport(input, 'json');
    const data = JSON.parse(json.text);
    assert.equal(data.threadId, 'b');
    assert.equal(data.historyTruncated, true);
    assert.equal(data.transcript.filter(item => item.role === 'assistant').length, 1);
    assert.doesNotMatch(json.text, /private-id|"event"|"kind"/);
    assert.equal(conversationExport({ title: '...' }).name, 'conversation.md');
    assert.match(conversationExport({}).text, /No messages yet/);
});

test('background conversation menu exports its own tab and expires after reload, close or deletion', () => {
    const { instance } = harness();
    let menu;
    instance.grid = { modules: { get: () => ({ api: { showContextMenu(x, y, items) { menu = { x, y, items }; } } }) } };
    instance.ctx = { signal: new AbortController().signal };
    const exports = [];
    instance._exportConversation = (...args) => exports.push(args);
    const view = {};
    assert.equal(instance._showThreadMenu(view, 'b', 30, 40), true);
    assert.deepEqual([menu.x, menu.y], [30, 40]);
    for (const item of menu.items.filter(item => item.action)) item.action();
    assert.deepEqual(exports, [['b', 'markdown', true], ['b', 'markdown', false], ['b', 'json', false]]);
    assert.equal(instance.currentThreadId, 'a');
    const action = menu.items[1].action;
    instance.ctx = {};
    action();
    instance._showThreadMenu(view, 'b', 0, 0);
    view.disposed = true;
    menu.items[1].action();
    view.disposed = false;
    instance.threads.delete('b');
    menu.items[1].action();
    assert.equal(exports.length, 3);
    assert.equal(instance._showThreadMenu(view, '', 0, 0), false);
    instance._showThreadMenu(view, 'a', 0, 0);
    assert.equal(menu.items[1].disabled, true, 'history not received yet');
});

test('Markdown exports preserve speaker and activity boundaries around arbitrary message bodies', () => {
    for (const text of ['```javascript\nunfinished code', '~~~html\nunfinished code',
        '<script>\nnever closed', '<div>\nnever closed', '<!-- never closed',
        '````\n```\n~~~\n</script>']) {
        const exported = conversationExport({ title: 'Conversation', events: [
            { kind: 'user-message', text, attachments: [{ name: '<script>', size: 1 }] },
            { kind: 'assistant-delta', itemId: 'answer', delta: 'Following answer' },
            { kind: 'command-output', itemId: 'command', delta: 'Activity output' }
        ] });
        const tokens = marked.lexer(exported.text);
        assert.deepEqual(tokens.filter(token => token.type === 'heading').map(token => token.text),
            ['Conversation', 'You', 'AI Dev', 'Activity', 'Command output'], text);
        assert.equal(tokens.some(token => token.type === 'html'), false, text);
        assert.ok(tokens.some(token => token.type === 'code' && token.text === text), text);
        assert.ok(tokens.some(token => token.type === 'code' && token.text === 'Following answer'));
    }
});

test('an empty server snapshot enables restored conversation exports', async () => {
    const { instance } = harness();
    instance._renderAll = () => {};
    let items;
    instance.grid = { modules: { get: () => ({ api: { showContextMenu(x, y, value) { items = value; } } }) } };
    instance._showThreadMenu({}, 'a', 0, 0);
    assert.equal(items[1].disabled, true);
    await instance._onSocketMessage(JSON.stringify({ type: 'thread/snapshot',
        payload: { threadId: 'a', events: [], historyTruncated: false } }));
    instance._showThreadMenu({}, 'a', 0, 0);
    assert.equal(items[1].disabled, false);
    assert.match(conversationExport({ events: instance.events.get('a') }).text, /No messages yet/);
});
