// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    collectMemoryDiagnostics,
    collectPerformanceDiagnostics,
    collectRuntimeDiagnostics,
    ConsoleManager,
    formatBytes,
    formatDuration
} from '../src/modules/core/console/ConsoleManager.js';

const CONSOLE_LEVELS = ['log', 'info', 'debug', 'warn', 'error', 'command'];

function createGrid() {
    return {
        modules: {
            get() {
                return null;
            }
        }
    };
}

function createManager(previousState = null) {
    const manager = new ConsoleManager(createGrid());
    manager._restoreState(previousState);
    return manager;
}

test('diagnostic formatters keep uptime and byte counts compact', () => {
    assert.equal(formatDuration(0), '0s');
    assert.equal(formatDuration(90061_000), '1d 1h 1m 1s');
    assert.equal(formatDuration(-1000), '0s');
    assert.equal(formatDuration(Infinity), '0s');
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(1536), '1.50 KiB');
    assert.equal(formatBytes(5 * 1024 ** 3), '5.00 GiB');
    assert.equal(formatBytes(null), 'unavailable');
    assert.equal(formatBytes(undefined), 'unavailable');
});

test('runtime diagnostics summarize live module, space, entity, and network APIs', () => {
    const apis = {
        'core.spaces': {
            getContext: () => ({ type: 'personal' }),
            getActiveLayer: () => 2,
            getActiveEntityIds: () => new Set(['one', 'two'])
        },
        'core.entities': { getAll: () => [{ id: 'one' }, { id: 'two' }, { id: 'three' }] },
        'core.network': {
            getConnectionStatus: () => 'connected',
            getPeers: () => [{ id: 'peer' }],
            getMetrics: () => ({ health: 'good' })
        }
    };
    const grid = {
        modules: {
            list: () => [
                { id: 'core.console', state: 'active' },
                { id: 'core.network', state: 'active' },
                { id: 'ext.paused', state: 'disabled' }
            ],
            get: (id) => apis[id] ? { api: apis[id] } : null
        }
    };
    const diagnostics = collectRuntimeDiagnostics(grid, {
        performance: { now: () => 65000, timeOrigin: 1000 },
        gridDesktop: {},
        gridStandalone: true
    });

    assert.equal(diagnostics.runtime, 'Electron');
    assert.equal(diagnostics.mode, 'standalone');
    assert.equal(diagnostics.uptimeMs, 65000);
    assert.deepEqual([...diagnostics.moduleStates], [['active', 2], ['disabled', 1]]);
    assert.deepEqual(diagnostics.space, {
        type: 'personal', activeLayer: 2, activeEntities: 2, loadedEntities: 3
    });
    assert.deepEqual(diagnostics.network, {
        connection: 'connected', peers: 1, health: 'good'
    });
});

test('runtime diagnostics distinguish missing dependencies from healthy empty APIs', async () => {
    const missingGrid = { modules: { list: () => [], get: () => null } };
    const missing = collectRuntimeDiagnostics(
        missingGrid,
        { performance: { now: () => 0, timeOrigin: 0 } }
    );
    assert.equal(missing.space.loadedEntities, null);
    assert.equal(missing.network.peers, null);

    const manager = new ConsoleManager(missingGrid);
    manager._restoreState();
    manager._registerDefaultCommands();
    await manager.executeCommand('status');
    assert.ok(manager.entries.some((entry) => entry.message === '  space unavailable'));
    assert.ok(manager.entries.some(
        (entry) => entry.message === '  network unavailable · peers unavailable · health unknown'
    ));

    const emptyApis = {
        'core.entities': { getAll: () => [] },
        'core.network': { getPeers: () => [] }
    };
    const healthyEmpty = collectRuntimeDiagnostics({
        modules: {
            list: () => [],
            get: (id) => emptyApis[id] ? { api: emptyApis[id] } : null
        }
    }, { performance: { now: () => 0, timeOrigin: 0 } });
    assert.equal(healthyEmpty.space.loadedEntities, 0);
    assert.equal(healthyEmpty.network.peers, 0);
});

test('memory diagnostics report supported heap values and safe unavailable fallbacks', () => {
    assert.deepEqual(collectMemoryDiagnostics({
        performance: {
            memory: {
                usedJSHeapSize: 10,
                totalJSHeapSize: 20,
                jsHeapSizeLimit: 30
            }
        },
        navigator: { deviceMemory: 8 }
    }), {
        supported: true,
        used: 10,
        allocated: 20,
        limit: 30,
        deviceMemoryGiB: 8
    });
    assert.deepEqual(collectMemoryDiagnostics({}), {
        supported: false,
        used: null,
        allocated: null,
        limit: null,
        deviceMemoryGiB: null
    });
});

test('log records typed entries and evicts the oldest entries at the bound', () => {
    const manager = createManager();
    manager.maxLines = 4;

    for (const [index, level] of CONSOLE_LEVELS.entries()) {
        manager.log(index + 1, null, level);
    }
    const fallback = manager.log('fallback', '#123456', 'trace');

    assert.deepEqual(manager.entries.map((entry) => entry.id), [4, 5, 6, 7]);
    assert.deepEqual(
        manager.entries.map((entry) => entry.level),
        ['warn', 'error', 'command', 'log']
    );
    assert.deepEqual(
        manager.entries.map((entry) => entry.message),
        ['4', '5', '6', 'fallback']
    );
    assert.equal(fallback.color, '#123456');
    assert.equal(manager.nextEntryId, 8);
    assert.ok(manager.entries.every((entry) => Number.isFinite(entry.timestamp)));
});

test('filters and clear markers remain isolated between console tabs', () => {
    const manager = createManager();
    const firstTab = manager._activeTab();
    const oldInfo = manager.log('old info', null, 'info');
    const oldError = manager.log('old error', null, 'error');

    firstTab.filters = new Set(['error']);
    manager.clearActiveTab();
    assert.equal(firstTab.clearedThrough, oldError.id);

    manager._openTab();
    const secondTab = manager._activeTab();
    secondTab.filters.delete('info');

    assert.notEqual(secondTab.filters, firstTab.filters);
    assert.deepEqual([...firstTab.filters], ['error']);
    assert.equal(secondTab.filters.has('error'), true);
    assert.equal(secondTab.filters.has('info'), false);
    assert.equal(manager._entryVisible(oldInfo, secondTab), false);
    assert.equal(manager._entryVisible(oldError, firstTab), false);
    assert.equal(manager._entryVisible(oldError, secondTab), true);

    const freshError = manager.log('fresh error', null, 'error');
    assert.equal(manager._entryVisible(freshError, firstTab), true);
    assert.equal(manager._entryVisible(freshError, secondTab), true);

    manager.clearActiveTab();
    assert.equal(secondTab.clearedThrough, freshError.id);
    assert.equal(firstTab.clearedThrough, oldError.id);
    assert.equal(manager._entryVisible(freshError, firstTab), true);
    assert.equal(manager._entryVisible(freshError, secondTab), false);
});

test('tabs preserve independent command history and always leave one tab open', () => {
    const manager = createManager();
    const firstTab = manager._activeTab();
    firstTab.history = ['prior command'];
    firstTab.historyIndex = firstTab.history.length;
    firstTab.draft = 'kept draft';

    manager._openTab();
    const secondTab = manager._activeTab();
    assert.equal(secondTab.id, 'console-2');
    assert.deepEqual(secondTab.history, []);
    assert.equal(firstTab.draft, 'kept draft');

    let executed = null;
    manager.executeCommand = async (input) => {
        executed = input;
    };
    const input = { value: 'echo hello' };
    const root = { _els: { input } };

    manager._handleInput({ key: 'Enter' }, root);
    assert.equal(executed, 'echo hello');
    assert.deepEqual(secondTab.history, ['echo hello']);
    assert.equal(secondTab.historyIndex, 1);
    assert.equal(secondTab.draft, '');
    assert.equal(input.value, '');
    assert.deepEqual(
        { level: manager.entries.at(-1).level, message: manager.entries.at(-1).message },
        { level: 'command', message: '> echo hello' }
    );

    let prevented = 0;
    manager._handleInput({ key: 'ArrowUp', preventDefault: () => prevented++ }, root);
    assert.equal(input.value, 'echo hello');
    assert.equal(secondTab.historyIndex, 0);
    manager._handleInput({ key: 'ArrowDown', preventDefault: () => prevented++ }, root);
    assert.equal(input.value, '');
    assert.equal(secondTab.historyIndex, 1);
    assert.equal(prevented, 2);
    assert.deepEqual(firstTab.history, ['prior command']);

    manager._switchTab(firstTab.id);
    manager._closeTab(firstTab.id);
    assert.equal(manager.tabs.length, 1);
    assert.equal(manager.activeTabId, secondTab.id);

    manager._closeTab(secondTab.id);
    assert.equal(manager.tabs.length, 1);
    assert.equal(manager.activeTabId, 'console-3');
    assert.equal(manager._activeTab().title, 'Console 1');
    assert.deepEqual(manager._activeTab().history, []);
});

test('new tabs continue after the highest remaining default title without reusing internal ids', () => {
    const manager = createManager();
    manager._openTab();
    manager._openTab();

    assert.deepEqual(manager.tabs.map((tab) => tab.title), [
        'Console 1',
        'Console 2',
        'Console 3'
    ]);

    manager._closeTab('console-2');
    manager._openTab();

    assert.equal(manager._activeTab().id, 'console-4');
    assert.equal(manager._activeTab().title, 'Console 4');

    manager._closeTab('console-3');
    manager._closeTab('console-4');
    manager._openTab();

    assert.equal(manager._activeTab().id, 'console-5');
    assert.equal(manager._activeTab().title, 'Console 2');

    assert.equal(manager._renameTab('console-5', 'Network logs'), true);
    manager._openTab();
    assert.equal(manager._activeTab().id, 'console-6');
    assert.equal(manager._activeTab().title, 'Console 2');

    assert.equal(manager._renameTab('console-6', '   '), false);
    assert.equal(manager._activeTab().title, 'Console 2');
});

test('search is isolated per tab and combines with level filters', () => {
    const manager = createManager();
    const firstTab = manager._activeTab();
    const connected = manager.log('Network connected', null, 'info');
    const failed = manager.log('Request failed', null, 'error');

    firstTab.searchQuery = 'network';
    assert.equal(manager._entryVisible(connected, firstTab), true);
    assert.equal(manager._entryVisible(failed, firstTab), false);

    manager._openTab();
    const secondTab = manager._activeTab();
    assert.equal(secondTab.searchQuery, '');
    secondTab.searchQuery = 'errors';
    assert.equal(manager._entryVisible(connected, secondTab), false);
    assert.equal(manager._entryVisible(failed, secondTab), true);

    secondTab.filters.delete('error');
    assert.equal(manager._entryVisible(failed, secondTab), false);
    assert.equal(firstTab.searchQuery, 'network');
});

test('a tab can be cleared without changing or clearing the active tab', () => {
    const manager = createManager();
    const firstTab = manager._activeTab();
    const entry = manager.log('before clear');
    manager._openTab();
    const secondTab = manager._activeTab();

    assert.equal(manager._clearTab(firstTab.id), true);
    assert.equal(manager.activeTabId, secondTab.id);
    assert.equal(firstTab.clearedThrough, entry.id);
    assert.equal(secondTab.clearedThrough, 0);
    assert.equal(manager._clearTab('missing'), false);
});

test('captureState snapshots and restores entries, tabs, and id counters', () => {
    const manager = createManager();
    const firstTab = manager._activeTab();
    firstTab.filters = new Set(['error']);
    firstTab.history = ['first'];
    firstTab.historyIndex = 1;
    firstTab.draft = 'first draft';
    firstTab.searchQuery = 'saved';
    manager.log('saved error', '#ff0000', 'error');

    manager._openTab();
    const secondTab = manager._activeTab();
    secondTab.filters = new Set(['info', 'warn']);
    secondTab.history = ['second'];
    secondTab.historyIndex = 1;
    secondTab.draft = 'second draft';
    manager.log('saved info', null, 'info');

    const externalCommand = () => {};
    manager.registerCommand('external', externalCommand, 'External command', {
        owner: 'ext.example'
    });
    const state = manager.captureState();

    assert.equal(state.desktopOpen, false);
    assert.equal(state.commands.get('external').callback, externalCommand);
    assert.ok(Array.isArray(state.tabs[0].filters));
    assert.ok(Array.isArray(state.tabs[0].history));

    manager.entries[0].message = 'mutated after capture';
    firstTab.filters.add('warn');
    secondTab.history.push('mutated after capture');

    const restored = createManager(state);
    assert.deepEqual(
        restored.entries.map(({ id, level, message, color }) => ({ id, level, message, color })),
        [
            { id: 1, level: 'error', message: 'saved error', color: '#ff0000' },
            { id: 2, level: 'info', message: 'saved info', color: null }
        ]
    );
    assert.equal(restored.activeTabId, secondTab.id);
    assert.deepEqual([...restored.tabs[0].filters], ['error']);
    assert.deepEqual(restored.tabs[0].history, ['first']);
    assert.equal(restored.tabs[0].draft, 'first draft');
    assert.equal(restored.tabs[0].searchQuery, 'saved');
    assert.deepEqual([...restored.tabs[1].filters], ['info', 'warn']);
    assert.deepEqual(restored.tabs[1].history, ['second']);
    assert.equal(restored.tabs[1].draft, 'second draft');

    assert.equal(restored.log('next', null, 'info').id, 3);
    restored._openTab();
    assert.equal(restored.activeTabId, 'console-3');
});

test('executeCommand awaits callbacks and records asynchronous failures', async () => {
    const manager = createManager();
    let receivedArgs = null;
    manager.registerCommand('explode', async (args) => {
        receivedArgs = args;
        await Promise.resolve();
        throw new Error('kaboom');
    }, 'Fail asynchronously', { owner: 'ext.example' });

    await manager.executeCommand('explode alpha beta');
    assert.deepEqual(receivedArgs, ['alpha', 'beta']);
    assert.deepEqual(
        { level: manager.entries.at(-1).level, message: manager.entries.at(-1).message },
        { level: 'error', message: "Error executing 'explode': kaboom" }
    );

    await manager.executeCommand('missing');
    assert.deepEqual(
        { level: manager.entries.at(-1).level, message: manager.entries.at(-1).message },
        { level: 'error', message: "Unknown command: 'missing'" }
    );
});

test('command tokenizer supports quotes, empty arguments, and escapes with clear errors', async () => {
    const manager = createManager();
    let receivedArgs = null;
    manager.registerCommand('capture', (args) => {
        receivedArgs = args;
    }, 'Capture arguments');

    await manager.executeCommand(String.raw`CAPTURE "two words" 'single quoted' escaped\ value "" "quote \"inside\""`);
    assert.deepEqual(receivedArgs, [
        'two words',
        'single quoted',
        'escaped value',
        '',
        'quote "inside"'
    ]);

    await manager.executeCommand('capture "unfinished');
    assert.deepEqual(
        { level: manager.entries.at(-1).level, message: manager.entries.at(-1).message },
        { level: 'error', message: 'Command parse error: Unterminated double-quoted string.' }
    );

    await manager.executeCommand('capture trailing' + '\\');
    assert.deepEqual(
        { level: manager.entries.at(-1).level, message: manager.entries.at(-1).message },
        { level: 'error', message: 'Command parse error: Trailing escape character.' }
    );
});

test('command metadata, aliases, collisions, and unregister cleanup are owner-safe', async () => {
    const manager = createManager();
    const calls = [];
    const firstDispose = manager.registerCommand('Launch', (args) => calls.push(['first', args]), {
        description: 'Launch something',
        owner: 'ext.launcher',
        aliases: ['GO', 'run', 'go'],
        usage: 'launch <target>',
        examples: 'launch plaza',
        category: 'Travel'
    });

    assert.equal(typeof firstDispose, 'function');
    assert.deepEqual(manager.commands.get('launch'), {
        name: 'launch',
        callback: manager.commands.get('launch').callback,
        help: 'Launch something',
        owner: 'ext.launcher',
        aliases: ['go', 'run'],
        usage: 'launch <target>',
        examples: ['launch plaza'],
        category: 'Travel'
    });
    await manager.executeCommand('gO Home');
    assert.deepEqual(calls, [['first', ['Home']]]);

    const refused = manager.registerCommand('other', () => {}, 'Other command', {
        owner: 'ext.other',
        aliases: ['GO']
    });
    assert.equal(refused, null);
    assert.equal(manager._resolveCommand('go').name, 'launch');
    assert.match(manager.entries.at(-1).message, /alias 'go'.*ext\.launcher.*ext\.other.*refused/);

    const replacementDispose = manager.registerCommand('LAUNCH', (args) => calls.push(['second', args]),
        'Replacement', { owner: 'ext.launcher', aliases: ['start'] });
    assert.equal(typeof replacementDispose, 'function');
    assert.equal(firstDispose(), false);
    assert.equal(manager._resolveCommand('go'), null);
    await manager.executeCommand('START now');
    assert.deepEqual(calls.at(-1), ['second', ['now']]);

    assert.equal(manager.unregisterCommand('StArT'), true);
    assert.equal(manager.commands.has('launch'), false);
    assert.equal(manager.aliases.has('start'), false);
    assert.equal(replacementDispose(), false);
});

test('foreign command metadata and aliases survive console state carry-over', async () => {
    const manager = createManager();
    manager._registerDefaultCommands();
    let calls = 0;
    manager.registerCommand('external', () => calls++, 'External command', {
        owner: 'ext.example',
        aliases: ['ec'],
        usage: 'external',
        examples: ['ec'],
        category: 'Extensions'
    });
    const state = manager.captureState();

    const restored = createManager(state);
    restored._restoreForeignCommands(state.commands);
    restored._registerDefaultCommands();

    assert.equal(restored._resolveCommand('?').name, 'help');
    assert.equal(restored._resolveCommand('EC').name, 'external');
    assert.equal(restored.commands.get('external').category, 'Extensions');
    await restored.executeCommand('ec');
    assert.equal(calls, 1);

    restored.purgeCommandsByOwner('ext.example');
    assert.equal(restored._resolveCommand('external'), null);
    assert.equal(restored._resolveCommand('ec'), null);
    assert.equal(restored._resolveCommand('help').name, 'help');
});

test('new built-in aliases do not replace carried extension command names', async () => {
    const previous = createManager();
    let calls = 0;
    previous.registerCommand('cls', () => calls++, 'Extension clear command', {
        owner: 'ext.legacy'
    });
    const state = previous.captureState();

    const restored = createManager(state);
    restored._restoreForeignCommands(state.commands);
    restored._registerDefaultCommands();

    assert.equal(restored._resolveCommand('cls').command.owner, 'ext.legacy');
    assert.equal(restored._resolveCommand('clear').name, 'clear');
    assert.deepEqual(restored.commands.get('clear').aliases, []);
    await restored.executeCommand('cls');
    assert.equal(calls, 1);
});

test('help lists commands by category and resolves detailed alias help', async () => {
    const manager = createManager();
    manager._registerDefaultCommands();
    manager.registerCommand('travel', () => {}, 'Move to a destination', {
        owner: 'ext.travel',
        aliases: ['go'],
        usage: 'travel <destination>',
        examples: ['travel plaza'],
        category: 'World'
    });

    await manager.executeCommand('? MODULES');
    assert.deepEqual(manager.entries.map((entry) => entry.message), [
        'mod — Manage modules at runtime',
        '  Usage     mod list | install <url> | uninstall <id> | load <url> | unload <id> | reload <id> | enable <id> | disable <id> | scan <id> | order | sort | safemode',
        '  Category  Modules',
        '  Aliases   module, modules',
        '  Module    core.console',
        '  Examples  mod list (alias: mod ls)',
        '            mod remove ext.hello-grid',
        '            mod reload core.ui',
        '            module disable core.presence',
        '            mod scan ext.hello-grid (risk scan, runs no code)',
        '            mod order (load order + warnings)',
        '            mod sort (auto-sort load order)',
        '            mod safemode (core modules only)'
    ]);

    manager.entries = [];
    await manager.executeCommand('help');
    const listing = manager.entries.map((entry) => entry.message);
    assert.equal(
        listing[0],
        "12 commands in 4 categories · 'help <name>' for details · Tab completes names"
    );
    assert.ok(listing.indexOf('General') < listing.indexOf('Diagnostics'));
    assert.ok(listing.indexOf('Diagnostics') < listing.indexOf('Modules'));
    assert.ok(listing.indexOf('General') < listing.indexOf('Modules'));
    assert.ok(listing.indexOf('Modules') < listing.indexOf('World'));

    // Padded columns: every description starts at the same offset.
    const header = listing[1];
    assert.equal(header, '  command  aliases         description');
    const rows = listing.filter((line) => /^ {2}(clear|travel|mod) /.test(line));
    assert.deepEqual(rows, [
        '  clear    cls             Clear output in the active console tab',
        '  mod      module modules  Manage modules at runtime',
        '  travel   go              Move to a destination'
    ]);
    const descriptionColumn = header.indexOf('description');
    assert.equal(rows[0].indexOf('Clear output'), descriptionColumn);
    assert.equal(rows[1].indexOf('Manage modules'), descriptionColumn);
    assert.equal(rows[2].indexOf('Move to a destination'), descriptionColumn);
});

test('command output is tagged so it can be pinned while log types are hidden', async () => {
    const manager = createManager();
    manager._registerDefaultCommands();
    const tab = manager._activeTab();

    const ambient = manager.log('background chatter');
    const ambientError = manager.log('background failure', null, 'error');

    const input = { value: 'echo hello' };
    manager._handleInput({ key: 'Enter' }, { _els: { input } });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const echo = manager.entries.find((entry) => entry.message === '> echo hello');
    const output = manager.entries.find((entry) => entry.message === 'hello');
    assert.equal(echo.level, 'command');
    assert.equal(echo.source, 'command');
    assert.equal(output.level, 'log');
    assert.equal(output.source, 'command');
    assert.equal(ambient.source, null);

    // Everything visible by default.
    for (const entry of [ambient, ambientError, echo, output]) {
        assert.equal(manager._entryVisible(entry, tab), true);
    }

    // Hiding every log type leaves the command transcript behind.
    tab.filters = new Set(['command']);
    assert.equal(manager._entryVisible(ambient, tab), false);
    assert.equal(manager._entryVisible(ambientError, tab), false);
    assert.equal(manager._entryVisible(echo, tab), true);
    assert.equal(manager._entryVisible(output, tab), true);

    // With the command filter off, command output falls back to its log type.
    tab.filters = new Set(['log']);
    assert.equal(manager._entryVisible(echo, tab), false);
    assert.equal(manager._entryVisible(output, tab), true);
    assert.equal(manager._entryVisible(ambient, tab), true);
});

test('failures a command reports stay visible for an errors-only tab', async () => {
    const manager = createManager();
    const tab = manager._activeTab();
    manager.registerCommand('explode', () => {
        throw new Error('kaboom');
    }, 'Fail', { owner: 'ext.example' });

    await manager.executeCommand('explode');
    const failure = manager.entries.at(-1);
    assert.equal(failure.source, 'command');
    assert.equal(failure.level, 'error');

    tab.filters = new Set(['error']);
    assert.equal(manager._entryVisible(failure, tab), true);

    tab.filters = new Set(['command']);
    assert.equal(manager._entryVisible(failure, tab), true);

    tab.filters = new Set(['log', 'info']);
    assert.equal(manager._entryVisible(failure, tab), false);
});

test('nested commands and console interception keep their command attribution', async () => {
    const manager = createManager();
    manager.registerCommand('inner', () => {
        manager.log('inner output');
    }, 'Inner');
    manager.registerCommand('outer', async () => {
        console.log('intercepted while running');
        await manager.executeCommand('inner');
        manager.log('after inner');
    }, 'Outer');

    manager.interceptConsole();
    try {
        await manager.executeCommand('outer');
    } finally {
        manager.restoreConsole();
    }

    assert.equal(manager._commandDepth, 0);
    assert.deepEqual(
        manager.entries.map((entry) => [entry.message, entry.source]),
        [
            ['intercepted while running', 'command'],
            ['inner output', 'command'],
            ['after inner', 'command']
        ]
    );

    manager.log('after the command');
    assert.equal(manager.entries.at(-1).source, null);
});

test('a command that reloads the console hands its attribution to the replacement', async () => {
    let live = null;
    const grid = {
        modules: {
            get: (id) => (id === 'core.console' ? { manager: live } : null)
        }
    };
    const manager = new ConsoleManager(grid);
    manager._restoreState();
    live = manager;

    // Mirrors 'mod reload core.console': the command swaps the manager out
    // from under itself, then reports through whichever one is live.
    let replacement = null;
    manager.registerCommand('selfreload', async () => {
        await Promise.resolve();
        const state = manager.captureState();
        manager.dispose();
        replacement = new ConsoleManager(grid);
        replacement._restoreState(state);
        live = replacement;
        live.log('Reloaded core.console', null, 'log');
    }, 'Reload the console');

    // dispose() reaches for the injected stylesheet; this suite has no DOM.
    const previousDocument = globalThis.document;
    globalThis.document = { getElementById: () => null };
    try {
        await manager.executeCommand('selfreload');
    } finally {
        globalThis.document = previousDocument;
    }

    assert.equal(replacement.entries.at(-1).message, 'Reloaded core.console');
    assert.equal(replacement.entries.at(-1).source, 'command');

    // The disposed instance released the depth it handed over, so ambient
    // output logged after the command is not attributed to it.
    assert.equal(replacement._commandDepth, 0);
    replacement.log('ambient after reload');
    assert.equal(replacement.entries.at(-1).source, null);
});

test('a carried command depth is clamped against corrupted state', () => {
    assert.equal(createManager({ commandDepth: 999 })._commandDepth, 8);
    assert.equal(createManager({ commandDepth: -3 })._commandDepth, 0);
    assert.equal(createManager({ commandDepth: 'lots' })._commandDepth, 0);
    assert.equal(createManager()._commandDepth, 0);
});

test('command attribution survives a hot-reload state snapshot', () => {
    const manager = createManager();
    manager.log('> echo hi', null, 'command', 'command');
    manager.log('hi', null, 'log', 'command');
    manager.log('ambient');

    const restored = createManager(manager.captureState());
    assert.deepEqual(
        restored.entries.map((entry) => [entry.message, entry.source]),
        [['> echo hi', 'command'], ['hi', 'command'], ['ambient', null]]
    );
});

test('default aliases and mod subcommand aliases are case-insensitive and validate arguments', async () => {
    const calls = [];
    const modules = {
        get() {
            return null;
        },
        list() {
            calls.push(['list']);
            return [];
        },
        async uninstall(target) {
            calls.push(['uninstall', target]);
        },
        async reloadModule(target) {
            calls.push(['reload', target]);
        }
    };
    const manager = new ConsoleManager({ modules });
    manager._restoreState();
    manager._registerDefaultCommands();

    assert.equal(manager._resolveCommand('?').name, 'help');
    assert.equal(manager._resolveCommand('CLS').name, 'clear');
    assert.equal(manager._resolveCommand('refresh').name, 'reload');
    assert.equal(manager._resolveCommand('module').name, 'mod');
    assert.equal(manager._resolveCommand('MODULES').name, 'mod');

    await manager.executeCommand('MODULE LS');
    await manager.executeCommand('modules remove ext.example');
    assert.deepEqual(calls, [['list'], ['uninstall', 'ext.example']]);

    await manager.executeCommand('mod reload');
    assert.equal(manager.entries.at(-1).message, 'Usage: mod reload <id>');
    await manager.executeCommand('mod list extra');
    assert.equal(manager.entries.at(-1).message, 'Usage: mod list');
    await manager.executeCommand('mod reload one two');
    assert.equal(manager.entries.at(-1).message, 'Usage: mod reload <id>');
    await manager.executeCommand('mod unknown');
    assert.equal(manager.entries.at(-2).message, "Unknown mod subcommand: 'unknown'.");
    assert.deepEqual(calls, [['list'], ['uninstall', 'ext.example']]);
});

test('built-in diagnostic commands print useful summaries through live APIs', async () => {
    const apis = {
        'core.spaces': {
            getContext: () => ({ type: 'plaza' }),
            getActiveLayer: () => 0,
            getActiveEntityIds: () => new Set(['entity'])
        },
        'core.entities': { getAll: () => [{ id: 'entity' }] },
        'core.network': {
            getConnectionStatus: () => 'connected',
            getPeers: () => [],
            getMetrics: () => ({ health: 'good' })
        }
    };
    const grid = {
        modules: {
            list: () => [{ id: 'core.console', state: 'active' }],
            get: (id) => apis[id] ? { api: apis[id] } : null
        }
    };
    const manager = new ConsoleManager(grid);
    manager._restoreState();
    manager._registerDefaultCommands();

    await manager.executeCommand('sysinfo');
    assert.match(manager.entries[0].message, /^Grid Zero \S+ · (Browser|Electron) · (server-backed|standalone)$/);
    assert.equal(manager.entries[2].message, '  modules 1 active');
    assert.equal(manager.entries[3].message, '  space plaza · layer 0 · 1 active / 1 loaded entities');
    assert.equal(manager.entries[4].message, '  network connected · 0 peers · health good');
    assert.equal(
        manager.entries[5].message,
        '  details: net diagnostics · entity counts · space status · mod list'
    );

    manager.entries = [];
    await manager.executeCommand('uptime');
    assert.match(manager.entries[0].message, /^Session uptime: /);
    assert.match(manager.entries[1].message, /^  started /);

    manager.entries = [];
    await manager.executeCommand('mem');
    assert.match(manager.entries[0].message, /^(JavaScript heap:|JavaScript heap metrics are unavailable)/);
});

test('performance, error, and doctor commands use live read-only diagnostics', async () => {
    const apis = {
        'core.scene': {
            getPerformanceStatus: () => ({
                estimatedFps: 60,
                averageFrameMs: 16.67,
                renderQualityLabel: 'High',
                appliedPixelRatio: 2,
                pending: false,
                render: { calls: 8, triangles: 1200, geometries: 4, textures: 6 }
            })
        },
        'core.physics': {
            getStats: () => ({
                world: { bodyCount: 3, jointCount: 1, steps: 1 },
                queries: { proxyCount: 4 },
                controllers: { count: 1 }
            })
        },
        'core.components': {
            getComponentProfilerSnapshot: () => ({
                instances: [
                    { status: 'ready', sleeping: false },
                    { status: 'error', sleeping: true }
                ],
                eventQueues: { queued: 2 }
            })
        },
        'core.navigation': {
            getDiagnostics: () => ({
                navigation: { meshCount: 1, obstacleCount: 2 },
                agents: { agentCount: 3 },
                perception: { sensorCount: 4 },
                recent: []
            })
        },
        'core.audio': {
            getMixerDiagnostics: () => ({
                context: 'web-audio', voiceCount: 2, sources: [{}, {}], buses: [{}], steals: 0
            })
        },
        'core.storage': {
            getBlobStats: async () => ({
                count: 5, brokenReferenceCount: 0
            })
        },
        'core.network': {
            getConnectionStatus: () => 'connected',
            getPeers: () => [],
            getMetrics: () => ({ health: 'good' })
        }
    };
    const grid = {
        modules: {
            list: () => Object.keys(apis).map((id) => ({ id, state: 'active' })),
            get: (id) => apis[id] ? { api: apis[id] } : null
        }
    };
    const snapshot = collectPerformanceDiagnostics(grid);
    assert.equal(snapshot.render.estimatedFps, 60);
    assert.equal(snapshot.physics.world.bodyCount, 3);
    assert.equal(snapshot.components.instances.length, 2);

    const manager = new ConsoleManager(grid);
    manager._restoreState();
    manager._registerDefaultCommands();

    await manager.executeCommand('perf');
    assert.ok(manager.entries.some((entry) => entry.message.startsWith('Render: 60.0 fps')));
    assert.ok(manager.entries.some((entry) => entry.message.includes('Components: 2 instances')));

    manager.entries = [];
    manager.log('original failure', '#ff7272', 'error');
    await manager.executeCommand('errors 1');
    assert.ok(manager.entries.some((entry) => entry.message.endsWith('original failure')));
    assert.equal(manager.entries.filter((entry) => entry.level === 'error').length, 1);

    manager.entries = [];
    manager.log('> errors summary', null, 'command');
    await manager.executeCommand('errors summary');
    assert.equal(manager.entries[1].message, 'Retained console entries: 1');
    assert.equal(
        manager.entries[2].message,
        '  error 0 · warn 0 · info 0 · debug 0 · log 0 · command 1'
    );

    manager.entries = [];
    await manager.executeCommand('doctor --verbose');
    assert.equal(manager.entries[0].message, 'Doctor: 6 passed · 0 warnings · 0 failed');
    assert.ok(manager.entries.some((entry) => entry.message.includes('[PASS] Storage')));
    assert.ok(manager.entries.some((entry) => entry.message.includes('Run `perf render`')));
});

test('mod order prints the installed load order with violation warnings', async () => {
    const calls = [];
    const modules = {
        get() {
            return null;
        },
        getInstalled() {
            calls.push(['getInstalled']);
            return [{ id: 'ext.first' }, { id: 'ext.second' }];
        },
        checkInstalledOrder() {
            calls.push(['checkInstalledOrder']);
            return [{ id: 'ext.second', message: "ext.second must load after 'ext.missing'" }];
        },
        getDisabledIds() {
            calls.push(['getDisabledIds']);
            return [];
        }
    };
    const manager = new ConsoleManager({ modules });
    manager._restoreState();
    manager._registerDefaultCommands();

    await manager.executeCommand('mod order');
    assert.deepEqual(manager.entries.map((entry) => entry.message), [
        '  1. ext.first',
        '  2. ext.second',
        "     ⚠ ext.second must load after 'ext.missing'",
        'External load order applies at the next launch.'
    ]);
    assert.equal(manager.entries[2].level, 'warn');
    assert.deepEqual(calls, [['getInstalled'], ['checkInstalledOrder'], ['getDisabledIds']]);
});

test('mod sort reports the new load order and rejects extra arguments', async () => {
    const calls = [];
    const modules = {
        get() {
            return null;
        },
        autoSortInstalled() {
            calls.push(['autoSortInstalled']);
            return { order: ['ext.second', 'ext.first'], changed: true, warnings: [] };
        }
    };
    const manager = new ConsoleManager({ modules });
    manager._restoreState();
    manager._registerDefaultCommands();

    await manager.executeCommand('mod sort extra');
    assert.equal(manager.entries.at(-1).message, 'Usage: mod sort');
    assert.deepEqual(calls, []);

    await manager.executeCommand('mod sort');
    assert.equal(
        manager.entries.at(-1).message,
        'Load order updated (applies at the next launch): ext.second -> ext.first'
    );
    assert.deepEqual(calls, [['autoSortInstalled']]);
});

test('mod scan reports pinned-source findings without evaluating anything', async () => {
    const modules = {
        get() {
            return null;
        },
        manifests: new Map(),
        getInstalled() {
            return [{
                id: 'ext.risky',
                kind: 'code',
                code: "export default { onLoad() { eval('1 + 1'); } };"
            }];
        }
    };
    const manager = new ConsoleManager({ modules });
    manager._restoreState();
    manager._registerDefaultCommands();

    await manager.executeCommand('mod scan ext.risky');
    const messages = manager.entries.map((entry) => entry.message);
    assert.equal(messages[0], 'Scan of ext.risky (pinned source): 1 high-risk');
    assert.equal(manager.entries[0].level, 'warn');
    assert.match(messages[1], /^ {2}\[high\] .*eval.* \(line 1\)$/);
    assert.match(messages[2], /Advisory only — findings describe capabilities/);
    assert.equal(manager.entries[2].level, 'info');

    await manager.executeCommand('mod scan ext.unknown');
    assert.match(manager.entries.at(-1).message, /no scannable source/);
    assert.equal(manager.entries.at(-1).level, 'error');
});

test('mod safemode enters safe mode, summarizes the result, and rejects extra arguments', async () => {
    const calls = [];
    const modules = {
        get() {
            return null;
        },
        async enterSafeMode() {
            calls.push(['enterSafeMode']);
            return { disabledPersisted: ['ext.a'], unloaded: ['ext.a'], reenabled: [], failures: [] };
        }
    };
    const manager = new ConsoleManager({ modules });
    manager._restoreState();
    manager._registerDefaultCommands();

    await manager.executeCommand('mod safemode extra');
    assert.equal(manager.entries.at(-1).message, 'Usage: mod safemode');
    assert.deepEqual(calls, []);

    await manager.executeCommand('mod safemode');
    assert.deepEqual(manager.entries.slice(-2).map((entry) => entry.message), [
        'Safe mode: 1 installed module(s) disabled for the next launch',
        '  unloaded now: ext.a'
    ]);
    assert.deepEqual(calls, [['enterSafeMode']]);
});

test('mod enable and disable persist for external modules but never persist essential cores', async () => {
    const calls = [];
    const modules = {
        get() {
            return null;
        },
        async enableInstalled(...args) {
            calls.push(['enableInstalled', ...args]);
        },
        async setEnabled(...args) {
            calls.push(['setEnabled', ...args]);
        }
    };
    const manager = new ConsoleManager({ modules });
    manager._restoreState();
    manager._registerDefaultCommands();

    await manager.executeCommand('mod enable ext.x');
    assert.equal(manager.entries.at(-1).message, 'Enabled ext.x');

    await manager.executeCommand('mod disable ext.x');
    assert.equal(
        manager.entries.at(-1).message,
        'Disabled ext.x — it will be skipped at the next launch'
    );

    await manager.executeCommand('mod disable core.ui');
    assert.equal(
        manager.entries.at(-1).message,
        'Paused core.ui until restart (essential core module; not persisted)'
    );

    assert.deepEqual(calls, [
        ['enableInstalled', 'ext.x'],
        ['setEnabled', 'ext.x', false, { persist: true }],
        ['setEnabled', 'core.ui', false]
    ]);
});

test('Tab completes or suggests registered first-token command names and aliases', () => {
    const manager = createManager();
    manager._registerDefaultCommands();
    const input = {
        value: 'ec',
        selectionStart: 2,
        setSelectionRange(start) {
            this.selectionStart = start;
        }
    };
    const root = { _els: { input } };
    let prevented = 0;

    manager._handleInput({ key: 'Tab', preventDefault: () => prevented++ }, root);
    assert.equal(input.value, 'echo ');
    assert.equal(manager._activeTab().draft, 'echo ');

    input.value = 'mo';
    input.selectionStart = 2;
    manager._handleInput({ key: 'Tab', preventDefault: () => prevented++ }, root);
    assert.equal(input.value, 'mod');
    manager._handleInput({ key: 'Tab', preventDefault: () => prevented++ }, root);
    assert.equal(input.value, 'mod ');

    input.value = 'cl';
    input.selectionStart = 2;
    manager._handleInput({ key: 'Tab', preventDefault: () => prevented++ }, root);
    assert.equal(input.value, 'cl');
    assert.equal(manager.entries.at(-1).message, 'Command suggestions: clear, cls');
    assert.equal(prevented, 4);
});

test('placed console adoption trusts the anchor owner and rejects duplicate live views', () => {
    const owner = 'current-user-key';
    const manager = new ConsoleManager({
        modules: {
            get(id) {
                if (id === 'core.users') {
                    return { api: { getCurrentUser: () => ({ publicKey: owner }) } };
                }
                return null;
            }
        }
    });
    manager._restoreState();
    manager._buildContent = () => ({ built: true });
    manager._findWindow = () => null;

    const spoofed = manager._buildWindowOptions(
        { owner },
        { adopting: true, entity: { id: 'remote', data: { owner: 'someone-else' } } }
    );
    assert.equal(spoofed, null);

    const owned = manager._buildWindowOptions(
        { owner },
        { adopting: true, entity: { id: 'mine', data: { owner } } }
    );
    assert.equal(owned.title, 'Developer Console');
    assert.deepEqual(owned.content, { built: true });

    manager._findWindow = () => ({ entityId: 'existing-console' });
    const duplicate = manager._buildWindowOptions(
        { owner },
        { adopting: true, entity: { id: 'duplicate', data: { owner } } }
    );
    assert.equal(duplicate, null);
});

test('console interception forwards, formats, is idempotent, and restores originals', (t) => {
    const levels = ['log', 'info', 'debug', 'warn', 'error'];
    const actualConsole = new Map(levels.map((level) => [level, console[level]]));
    const calls = new Map(levels.map((level) => [level, []]));
    const standIns = new Map();

    for (const level of levels) {
        const standIn = (...args) => calls.get(level).push(args);
        standIns.set(level, standIn);
        console[level] = standIn;
    }

    const manager = createManager();
    t.after(() => {
        manager.restoreConsole();
        for (const [level, original] of actualConsole) console[level] = original;
    });

    manager.interceptConsole();
    const wrappers = new Map(levels.map((level) => [level, console[level]]));
    manager.interceptConsole();
    for (const level of levels) {
        assert.equal(console[level], wrappers.get(level));
        assert.notEqual(console[level], standIns.get(level));
    }

    const detail = { code: 7 };
    console.warn('captured', detail, 12n);
    assert.deepEqual(calls.get('warn'), [['captured', detail, 12n]]);
    assert.deepEqual(
        { level: manager.entries.at(-1).level, message: manager.entries.at(-1).message },
        { level: 'warn', message: 'captured {"code":7} 12n' }
    );

    manager.restoreConsole();
    for (const level of levels) assert.equal(console[level], standIns.get(level));
});


test('unchecked spam is dropped before formatting and cannot evict help', async () => {
    const manager = createManager();
    manager._activeTab().filters = new Set(['command']);
    manager._registerDefaultCommands();
    await manager.executeCommand('help');
    const transcript = [...manager.entries];
    assert.ok(transcript.length > 0);
    let formatted = 0;
    const message = { toString() { formatted++; return 'spam'; } };
    for (let i = 0; i < 1000; i++) {
        for (const level of CONSOLE_LEVELS.slice(0, -1)) {
            assert.equal(manager.log(message, null, level), null);
        }
    }
    assert.equal(formatted, 0);
    assert.deepEqual(manager.entries, transcript);
    manager._activeTab().filters.add('debug');
    assert.equal(manager.log('new debug', null, 'debug').message, 'new debug');
    assert.equal(manager.entries.length, transcript.length + 1);
});

test('a noisy second tab preserves the bounded command transcript across reload', async () => {
    const manager = createManager();
    manager._activeTab().filters = new Set(['command']);
    manager.log('help result', null, 'info', 'command');
    manager._openTab();
    manager._activeTab().filters = new Set(['debug']);
    manager._activeTab().searchQuery = 'not present';
    for (let i = 0; i < 1000; i++) manager.log(`debug ${i}`, null, 'debug');
    assert.equal(manager.entries.length, manager.maxLines + 1);
    assert.equal(manager.entries[0].message, 'help result');
    const restored = createManager(manager.captureState());
    assert.deepEqual(restored.entries, manager.entries);
    restored._closeTab(restored.tabs[1].id);
    assert.deepEqual(restored.entries.map((entry) => entry.message), ['help result']);
});

test('interception forwards unchecked messages without serializing them', (t) => {
    const original = console.debug;
    const forwarded = [];
    console.debug = (...args) => forwarded.push(args);
    const manager = createManager();
    manager._activeTab().filters = new Set(['command']);
    t.after(() => { manager.restoreConsole(); console.debug = original; });
    manager.interceptConsole();
    let formatted = 0;
    const value = { toJSON() { formatted++; return 'detail'; } };
    console.debug(value);
    assert.deepEqual(forwarded, [[value]]);
    assert.equal(formatted, 0);
    assert.equal(manager.entries.length, 0);
});


test('retention stops checking full or cleared tabs before scanning older history', () => {
    const manager = createManager();
    manager.maxLines = 2;
    manager._activeTab().filters = new Set(['log']);
    manager._openTab();
    manager._activeTab().filters = new Set(['error']);
    manager._activeTab().clearedThrough = 1001;
    manager._openTab();
    manager._activeTab().filters = new Set(['info']);
    manager._activeTab().clearedThrough = 1001;
    manager.entries = Array.from({ length: 1004 }, (_, index) => ({
        id: index + 1,
        level: index === 1001 ? 'info' : index >= 1002 ? 'log' : 'error',
        message: `entry ${index + 1}`
    }));
    const checks = new Map();
    const passesFilters = manager._entryPassesFilters.bind(manager);
    manager._entryPassesFilters = (entry, tab) => {
        checks.set(tab.id, (checks.get(tab.id) || 0) + 1);
        return passesFilters(entry, tab);
    };

    const removed = manager._trimEntries();
    assert.deepEqual(manager.entries.map((entry) => entry.id), [1002, 1003, 1004]);
    assert.equal(removed.length, 1001);
    assert.deepEqual(removed.map((entry) => entry.id),
        Array.from({ length: 1001 }, (_, index) => 1001 - index));
    assert.equal(checks.get(manager.tabs[0].id), 2, 'full tab stops after two matches');
    assert.equal(checks.get(manager.tabs[1].id), 3, 'cleared tab checks only newer entries');
    assert.equal(checks.get(manager.tabs[2].id), 3, 'partially full tab stops at clear boundary');
});

test('command reference metadata is detached and follows owner removal', () => {
    const manager = createManager();
    const events = [];
    manager.grid.modules.emit = event => events.push(event);
    const dispose = manager.registerCommand('sample', () => {}, 'Example command', {
        owner: 'ext.sample', category: 'Samples', aliases: ['sample-alias'], examples: ['sample one']
    });
    const reference = manager.listCommands().find(command => command.name === 'sample');
    assert.equal(reference.callback, undefined);
    reference.aliases.push('unregistered');
    reference.examples.length = 0;
    const fresh = manager.listCommands().find(command => command.name === 'sample');
    assert.deepEqual(fresh.aliases, ['sample-alias']);
    assert.deepEqual(fresh.examples, ['sample one']);
    manager.purgeCommandsByOwner('ext.sample');
    assert.equal(manager.listCommands().some(command => command.name === 'sample'), false);
    assert.equal(dispose(), false);
    assert.deepEqual(events, ['console:commands-changed', 'console:commands-changed']);
});

test('console module exposes command metadata through its public API', async t => {
    const { default: definition } = await import('../src/modules/core/console/index.js');
    t.mock.method(ConsoleManager.prototype, 'init', () => {});
    const instance = { ...definition, api: { ...definition.api } };
    const grid = { modules: { has: () => false, on() {}, get: () => null } };
    await instance.onLoad(grid, {});
    instance.manager.registerCommand('sample', () => {}, 'Sample');
    const api = instance.api;
    assert.equal(api.listCommands()[0].name, 'sample');
    assert.equal(api.listCommands()[0].callback, undefined);
});

test('same-owner replacement notifies once with final metadata and aliases', () => {
    const manager = createManager();
    const observed = [];
    manager.grid.modules.emit = event => {
        assert.equal(event, 'console:commands-changed');
        observed.push({
            commands: manager.listCommands(),
            oldAlias: manager._resolveCommand('old-alias')?.command.help,
            newAlias: manager._resolveCommand('new-alias')?.command.help
        });
    };
    const oldDispose = manager.registerCommand('sample', () => {}, 'Old help', {
        owner: 'ext.sample', aliases: ['old-alias']
    });
    assert.equal(observed.length, 1);
    observed.length = 0;
    const newDispose = manager.registerCommand('sample', () => {}, 'New help', {
        owner: 'ext.sample', aliases: ['new-alias']
    });
    assert.equal(observed.length, 1, 'replacement emits exactly once');
    assert.equal(observed[0].commands.length, 1, 'observers never see the command missing');
    assert.equal(observed[0].commands[0].help, 'New help');
    assert.equal(observed[0].oldAlias, undefined);
    assert.equal(observed[0].newAlias, 'New help');
    assert.equal(oldDispose(), false);
    assert.equal(observed.length, 1, 'stale disposer emits nothing');
    assert.equal(newDispose(), true);
    assert.equal(observed.length, 2, 'actual removal still emits once');
    assert.deepEqual(observed[1].commands, []);
    assert.equal(observed[1].newAlias, undefined);
});
