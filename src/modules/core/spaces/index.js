// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { SpaceManager } from './SpaceManager.js';
import { HomeSpace } from './default/home.js';
import { VoidSpace } from './default/void.js';
import { PlazaSpace } from './default/plaza.js';
import { PartyManager } from './PartyManager.js';
import { collectUserRecords, resolveUserTarget } from '../console/CommandUtils.js';
import { describeConflict } from './LayerHistoryMerge.js';

// One usage string: the default-case error and the registered help must not
// drift apart as subcommands are added.
const LAYER_COMMAND_USAGE = 'layer list | switch <id> | create [name] | rename <id> <name> | history [id] | commit [id] [message] | diff [id] <commit> [base|--live] | branch [id] [name] [from|--delete] | checkout <id> <branch|commit> [--force] | fork [id] [commit] [--name <name>] | package [id] [base] | incoming | merge <id> <commit> [--ours|--theirs] [--unrelated] | clear <id> --yes | delete <id> --yes | apply <id> <commit> <objectId...> --yes | revert <id> <commit> --yes [--force]';

const CONSOLE_COLORS = {
    info: '#67d8ef',
    success: '#5ee6a8',
    muted: '#b9c2cc',
    error: '#ff7272'
};

function parseLayerId(value, { required = true } = {}) {
    if ((value === undefined || value === '') && !required) return 0;
    if (value === undefined || value === '') {
        throw new Error('A layer ID is required.');
    }

    const raw = String(value).trim();
    if (!/^\d+$/.test(raw)) {
        throw new Error(`Invalid layer ID '${raw}'. Layer IDs are non-negative integers.`);
    }

    const layerId = Number(raw);
    if (!Number.isSafeInteger(layerId)) {
        throw new Error(`Invalid layer ID '${raw}'.`);
    }
    return layerId;
}

function shortKey(value) {
    const text = String(value || '');
    return text.length > 12 ? `${text.slice(0, 8)}...` : text;
}

function formatCommitTime(value) {
    return Number.isFinite(value) ? new Date(value).toLocaleString() : 'unknown time';
}

// Commits are addressed by hash prefix on the console, the way the history
// listing prints them. An ambiguous prefix is an error rather than a guess.
async function resolveCommit(api, layerId, value) {
    const prefix = String(value || '').trim().toLowerCase();
    if (!/^[0-9a-f]{4,64}$/.test(prefix)) {
        throw new Error(`'${value}' is not a commit hash.`);
    }
    const commits = await api.listLayerCommits?.(layerId, { limit: 200 }) || [];
    const matches = commits.filter((entry) => entry.hash.startsWith(prefix));
    if (matches.length === 0) {
        throw new Error(`No commit starting with '${prefix}' in layer ${layerId}.`);
    }
    if (matches.length > 1) {
        throw new Error(`'${prefix}' matches ${matches.length} commits; use more characters.`);
    }
    return matches[0];
}

function describeChange(change) {
    if (change.kind === 'transform') return change.label;
    if (change.kind === 'component-changed') {
        const properties = (change.properties || [])
            .map((entry) => entry.path)
            .slice(0, 3)
            .join(', ');
        return properties ? `${change.label} (${properties})` : change.label;
    }
    if (change.kind === 'property') return `${change.key} changed`;
    return change.label || change.kind;
}

function userLabel(grid, publicKey) {
    const record = collectUserRecords(grid)
        .find((candidate) => candidate.publicKey === publicKey);
    return record?.name || shortKey(publicKey) || 'Unknown user';
}

function requireLayer(api, layerId) {
    const layer = (api.listLayers?.() || []).find((candidate) => candidate.id === layerId);
    if (!layer) throw new Error(`Layer ${layerId} does not exist.`);
    return layer;
}

function registerOwnedCommand(consoleApi, ctx, name, callback, help, options) {
    const unregister = consoleApi.registerCommand(name, callback, help, options);
    ctx?.use?.(unregister);
}

export function registerSpaceConsoleCommands(module, ctx = null) {
    const grid = module.grid;
    const consoleApi = grid.modules.get('core.console')?.api;
    if (!consoleApi?.registerCommand) return false;

    const owner = grid.moduleId || 'core.spaces';
    const getConsole = () => grid.modules.get('core.console')?.api;
    const getSpaces = () => grid.modules.get('core.spaces')?.api || module.api;
    const log = (message, kind = 'info') => {
        getConsole()?.log?.(
            message,
            CONSOLE_COLORS[kind] || CONSOLE_COLORS.info,
            kind === 'error' ? 'error' : 'info'
        );
    };

    registerOwnedCommand(consoleApi, ctx, 'space', async (args) => {
        const api = getSpaces();
        if (!api) {
            log('space: Spaces are unavailable.', 'error');
            return;
        }

        const subcommand = String(args[0] || 'status').toLowerCase();
        try {
            switch (subcommand) {
                case 'status': {
                    const context = api.getContext?.() || { type: 'personal' };
                    const activeLayer = api.getActiveLayer?.();
                    if (context.type === 'plaza') {
                        log('Space: Plaza (public)');
                    } else if (context.type === 'visiting') {
                        const ownerName = userLabel(grid, context.owner);
                        log(`Space: visiting ${ownerName} · layer ${context.targetLayer ?? 0}`);
                    } else {
                        const layerId = context.targetLayer ?? activeLayer ?? 0;
                        const info = api.getLayerInfo?.(layerId);
                        log(`Space: personal · layer ${layerId} (${info?.name || `Layer ${layerId}`})`);
                    }
                    break;
                }
                case 'list': {
                    const spaces = api.getSpaces?.() || [];
                    log(`Available spaces (${spaces.length}): ${spaces.join(', ') || 'none'}`);
                    break;
                }
                case 'plaza': {
                    const changed = await api.returnToPlaza?.();
                    if (changed !== true) throw new Error('Could not enter the Plaza.');
                    log('Entered the Plaza.', 'success');
                    break;
                }
                case 'home': {
                    const layerId = parseLayerId(args[1], { required: false });
                    const layer = requireLayer(api, layerId);
                    const changed = await api.returnHome?.(layerId);
                    if (changed !== true) throw new Error(`Could not enter layer ${layerId}.`);
                    log(`Returned home to ${layer.name || `Layer ${layerId}`} (${layerId}).`, 'success');
                    break;
                }
                case 'visit': {
                    if (!args[1]) throw new Error('Usage: space visit <user> [layer]');
                    const target = resolveUserTarget(grid, args[1]);
                    if (!target.publicKey) {
                        throw new Error(`${target.name || args[1]} does not have a public identity key.`);
                    }
                    const currentKey = grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
                    if (currentKey && target.publicKey === currentKey) {
                        throw new Error('Use space home [layer] to enter one of your own layers.');
                    }
                    const layerId = parseLayerId(args[2], { required: false });
                    const entered = await api.enterUserLayer?.(target.publicKey, layerId);
                    if (entered !== true) {
                        throw new Error(`Could not enter ${target.name || shortKey(target.publicKey)}'s layer ${layerId}.`);
                    }
                    log(`Visiting ${target.name || shortKey(target.publicKey)} · layer ${layerId}.`, 'success');
                    break;
                }
                default:
                    throw new Error('Usage: space status | list | plaza | home [layer] | visit <user> [layer]');
            }
        } catch (error) {
            log(`space: ${error.message}`, 'error');
        }
    }, 'Inspect spaces and travel between the Plaza, home, and user layers.', {
        owner,
        usage: 'space status | list | plaza | home [layer] | visit <user> [layer]',
        examples: ['space status', 'space home 2', 'space visit "Alex" 0'],
        category: 'Spaces',
        aliases: ['spaces']
    });

    registerOwnedCommand(consoleApi, ctx, 'layer', async (args) => {
        const api = getSpaces();
        if (!api) {
            log('layer: Spaces are unavailable.', 'error');
            return;
        }

        const subcommand = String(args[0] || 'list').toLowerCase();
        try {
            switch (subcommand) {
                case 'list': {
                    const context = api.getContext?.() || { type: 'personal' };
                    const activeLayer = api.getActiveLayer?.();
                    const layers = api.listLayers?.() || [];
                    log(`Personal layers (${layers.length}):`);
                    for (const layer of layers) {
                        const active = context.type === 'personal' && layer.id === activeLayer;
                        const details = [
                            layer.loaded ? 'loaded' : 'unloaded',
                            layer.spaceId || 'empty'
                        ].join(', ');
                        log(`  ${active ? '*' : ' '} ${layer.id}: ${layer.name || `Layer ${layer.id}`} (${details})`, active ? 'success' : 'muted');
                    }
                    break;
                }
                case 'switch': {
                    const layerId = parseLayerId(args[1]);
                    const layer = requireLayer(api, layerId);
                    const context = api.getContext?.() || { type: 'personal' };
                    const changed = context.type === 'personal'
                        ? await api.switchLayer?.(layerId)
                        : await api.returnHome?.(layerId);
                    if (changed !== true) throw new Error(`Could not switch to layer ${layerId}.`);
                    log(`Switched to ${layer.name || `Layer ${layerId}`} (${layerId}).`, 'success');
                    break;
                }
                case 'create': {
                    const name = args.slice(1).join(' ').trim();
                    const layerId = await api.createLayer?.(name ? { name } : {});
                    if (!Number.isSafeInteger(layerId) || layerId < 0) {
                        throw new Error('Layer creation failed.');
                    }
                    const layer = api.getLayerInfo?.(layerId);
                    log(`Created ${layer?.name || name || `Layer ${layerId}`} (${layerId}).`, 'success');
                    break;
                }
                case 'rename': {
                    const layerId = parseLayerId(args[1]);
                    requireLayer(api, layerId);
                    const name = args.slice(2).join(' ').trim();
                    if (!name) throw new Error('Usage: layer rename <id> <name>');
                    const renamed = await api.renameLayer?.(layerId, name);
                    if (renamed !== true) throw new Error(`Could not rename layer ${layerId}.`);
                    log(`Renamed layer ${layerId} to ${name.slice(0, 40)}.`, 'success');
                    break;
                }
                case 'clear': {
                    const layerId = parseLayerId(args[1]);
                    const layer = requireLayer(api, layerId);
                    if (args.length === 2) {
                        throw new Error(`Clearing '${layer.name}' removes its saved objects. Re-run: layer clear ${layerId} --yes`);
                    }
                    if (args.length !== 3 || args[2] !== '--yes') {
                        throw new Error('Usage: layer clear <id> --yes');
                    }
                    const cleared = await api.unloadLayer?.(layerId);
                    if (cleared !== true) throw new Error(`Could not clear layer ${layerId}.`);
                    log(`Cleared ${layer.name || `Layer ${layerId}`} (${layerId}).`, 'success');
                    break;
                }
                case 'delete': {
                    const layerId = parseLayerId(args[1]);
                    const layer = requireLayer(api, layerId);
                    if (args.length === 2) {
                        throw new Error(`This moves '${layer.name}' to Trash. Re-run: layer delete ${layerId} --yes`);
                    }
                    if (args.length !== 3 || args[2] !== '--yes') {
                        throw new Error('Usage: layer delete <id> --yes');
                    }
                    const deleted = await api.deleteLayer?.(layerId);
                    if (deleted !== true) throw new Error(`Could not delete layer ${layerId}. It may be active or protected.`);
                    log(`Moved ${layer.name || `Layer ${layerId}`} (${layerId}) to Trash.`, 'success');
                    break;
                }
                case 'history': {
                    const layerId = parseLayerId(args[1], { required: false });
                    requireLayer(api, layerId);
                    const commits = await api.listLayerCommits?.(layerId, { limit: 20 }) || [];
                    if (!commits.length) {
                        log(`Layer ${layerId} has no recorded history yet.`, 'muted');
                        break;
                    }
                    const refs = api.getLayerHistory?.(layerId) || {};
                    log(`History for layer ${layerId} (${refs.detached ? 'detached head' : refs.branch || 'main'}):`);
                    for (const commit of commits) {
                        const head = commit.hash === refs.head ? '*' : ' ';
                        const mark = commit.checkpoint ? ' [checkpoint]' : '';
                        log(
                            `  ${head} ${commit.hash.slice(0, 8)}  ${formatCommitTime(commit.committedAt)}  `
                            + `${userLabel(grid, commit.authorPublicKey)}${mark}  ${commit.message || '(no message)'}`,
                            commit.hash === refs.head ? 'success' : 'muted'
                        );
                    }
                    break;
                }
                case 'commit': {
                    const layerId = parseLayerId(args[1], { required: false });
                    requireLayer(api, layerId);
                    const message = args.slice(2).join(' ').trim();
                    const result = await api.commitLayer?.(layerId, { message });
                    if (!result) throw new Error(`Could not record history for layer ${layerId}.`);
                    if (!result.committed) {
                        log(`Layer ${layerId} has no changes since ${result.head?.slice(0, 8) || 'its last commit'}.`, 'muted');
                        break;
                    }
                    const changes = result.changes || {};
                    const counts = [
                        `${changes.added?.length || 0} added`,
                        `${changes.removed?.length || 0} removed`,
                        `${changes.changed?.length || 0} changed`
                    ].join(', ');
                    log(`Committed ${result.hash.slice(0, 8)} to layer ${layerId} (${counts}).`, 'success');
                    break;
                }
                case 'diff': {
                    const layerId = parseLayerId(args[1], { required: false });
                    requireLayer(api, layerId);
                    if (!args[2]) throw new Error('Usage: layer diff [id] <commit> [base|--live]');
                    const commit = await resolveCommit(api, layerId, args[2]);
                    const live = args[3] === '--live';
                    const base = live || !args[3]
                        ? undefined
                        : (await resolveCommit(api, layerId, args[3])).hash;
                    const diff = live
                        ? await api.diffLayerAgainstCommit?.(layerId, commit.hash)
                        : await api.diffLayerCommit?.(commit.hash, base);
                    if (!diff) throw new Error(`Could not read commit ${commit.hash.slice(0, 8)}.`);

                    log(live
                        ? `Applying ${commit.hash.slice(0, 8)} to layer ${layerId} would:`
                        : `Changes in ${commit.hash.slice(0, 8)} (${commit.message || 'no message'}):`);
                    if (!diff.objects.length && !diff.spaceComponents.length && !diff.layerInfo.length) {
                        log('  no changes', 'muted');
                    }
                    for (const object of diff.objects) {
                        const marker = { added: '+', removed: '-', changed: '~' }[object.status] || '~';
                        log(`  ${marker} ${object.name} (${object.type})`,
                            object.status === 'removed' ? 'error' : 'success');
                        for (const change of object.changes) {
                            log(`      ${describeChange(change)}`, 'muted');
                        }
                    }
                    for (const change of diff.spaceComponents) {
                        log(`  ~ space: ${describeChange(change)}`, 'muted');
                    }
                    for (const change of diff.layerInfo) {
                        log(`  ~ layer ${change.key}: ${change.before} -> ${change.after}`, 'muted');
                    }
                    break;
                }
                case 'apply': {
                    const layerId = parseLayerId(args[1]);
                    requireLayer(api, layerId);
                    const commit = await resolveCommit(api, layerId, args[2]);
                    const ids = args.slice(3).filter((value) => value !== '--yes');
                    if (!ids.length) {
                        throw new Error('Usage: layer apply <id> <commit> <objectId...> --yes');
                    }
                    if (args.at(-1) !== '--yes') {
                        throw new Error(
                            `Applying ${commit.hash.slice(0, 8)} changes ${ids.length} object(s). `
                            + `Re-run with --yes`
                        );
                    }
                    const result = await api.applyLayerCommitObjects?.(layerId, commit.hash, ids);
                    if (!result) {
                        throw new Error(`Could not apply to layer ${layerId}. Only its owner, standing in it, may.`);
                    }
                    log(
                        `Applied ${result.applied.length}, removed ${result.removed.length}, `
                        + `failed ${result.failed.length}.`,
                        result.failed.length ? 'error' : 'success'
                    );
                    break;
                }
                case 'branch': {
                    const layerId = parseLayerId(args[1], { required: false });
                    requireLayer(api, layerId);
                    const name = String(args[2] || '').trim();
                    if (!name) {
                        const branches = api.listLayerBranches?.(layerId) || [];
                        if (!branches.length) {
                            log(`Layer ${layerId} has no branches yet.`, 'muted');
                            break;
                        }
                        log(`Branches in layer ${layerId}:`);
                        for (const branch of branches) {
                            log(`  ${branch.current ? '*' : ' '} ${branch.name}  ${branch.commit.slice(0, 8)}`,
                                branch.current ? 'success' : 'muted');
                        }
                        break;
                    }
                    if (args[3] === '--delete') {
                        const deleted = await api.deleteLayerBranch?.(layerId, name);
                        if (!deleted) throw new Error(`Branch '${name}' does not exist.`);
                        log(`Deleted branch '${name}'.`, 'success');
                        break;
                    }
                    const from = args[3] ? (await resolveCommit(api, layerId, args[3])).hash : null;
                    await api.createLayerBranch?.(layerId, name, from);
                    log(`Created branch '${name}' in layer ${layerId}.`, 'success');
                    break;
                }
                case 'checkout': {
                    const layerId = parseLayerId(args[1]);
                    requireLayer(api, layerId);
                    const target = String(args[2] || '').trim();
                    if (!target) throw new Error('Usage: layer checkout <id> <branch|commit> [--force]');
                    const branches = api.listLayerBranches?.(layerId) || [];
                    const resolved = branches.some((branch) => branch.name === target)
                        ? target
                        : (await resolveCommit(api, layerId, target)).hash;
                    const force = args.includes('--force');
                    const result = await api.checkoutLayerHistory?.(layerId, resolved, { force });
                    if (!result?.ok) {
                        if (result?.reason === 'uncommitted-changes') {
                            throw new Error(
                                'This layer has changes that are not committed. '
                                + 'Commit them first, or re-run with --force to discard them.'
                            );
                        }
                        throw new Error(`Could not check out '${target}' (${result?.reason || 'failed'}).`);
                    }
                    log(result.branch
                        ? `Checked out branch '${result.branch}' (${result.commit.slice(0, 8)}).`
                        : `Checked out ${result.commit.slice(0, 8)} — detached head.`, 'success');
                    break;
                }
                case 'fork': {
                    const layerId = parseLayerId(args[1], { required: false });
                    const commit = args[2] && args[2] !== '--name'
                        ? (await resolveCommit(api, layerId, args[2])).hash
                        : null;
                    const nameIndex = args.indexOf('--name');
                    const name = nameIndex >= 0 ? args.slice(nameIndex + 1).join(' ').trim() : '';
                    const forkId = await api.forkLayer?.(layerId, { commit, name });
                    if (!Number.isSafeInteger(forkId) || forkId < 0) {
                        throw new Error(`Could not fork layer ${layerId}.`);
                    }
                    const info = api.getLayerInfo?.(forkId);
                    log(`Forked into ${info?.name || `Layer ${forkId}`} (${forkId}).`, 'success');
                    break;
                }
                case 'package': {
                    const layerId = parseLayerId(args[1], { required: false });
                    requireLayer(api, layerId);
                    const base = args[2] ? (await resolveCommit(api, layerId, args[2])).hash : null;
                    const envelope = await api.exportLayerHistoryPackage?.(layerId, {
                        baseCommit: base
                    });
                    const embedded = envelope.assets.filter((asset) => asset.bytes).length;
                    log(
                        `Packaged ${envelope.manifest.commits.length} commit(s), `
                        + `${Object.keys(envelope.objects).length} object(s), `
                        + `${embedded}/${envelope.assets.length} asset(s) embedded.`,
                        'success'
                    );
                    log(`Head ${envelope.manifest.head.slice(0, 8)}. `
                        + 'Use the History window to save it to a file.', 'muted');
                    break;
                }
                case 'incoming': {
                    const incoming = api.listIncomingHistory?.() || [];
                    if (!incoming.length) {
                        log('No imported history is waiting for review.', 'muted');
                        break;
                    }
                    log(`Imported history (${incoming.length}):`);
                    for (const entry of incoming) {
                        log(`  ${entry.head.slice(0, 8)}  ${entry.label || '(no label)'}  `
                            + `from ${userLabel(grid, entry.sourceOwnerPublicKey)}`, 'muted');
                    }
                    break;
                }
                case 'merge': {
                    const layerId = parseLayerId(args[1]);
                    requireLayer(api, layerId);
                    const target = String(args[2] || '').trim().toLowerCase();
                    if (!/^[0-9a-f]{4,64}$/.test(target)) {
                        throw new Error('Usage: layer merge <id> <commit> [--ours|--theirs] [--unrelated]');
                    }
                    // The interesting merge sources are imported proposals and
                    // other branches, so both are searched, not just this
                    // layer's own first-parent chain.
                    const candidates = [
                        ...(api.listIncomingHistory?.() || []).map((entry) => entry.head),
                        ...Object.values(api.getLayerHistory?.(layerId)?.branches || {}),
                        ...((await api.listLayerCommits?.(layerId, { limit: 200 })) || [])
                            .map((entry) => entry.hash)
                    ];
                    const matches = [...new Set(candidates)]
                        .filter((hash) => hash.startsWith(target));
                    if (matches.length === 0) throw new Error(`No commit starting with '${target}'.`);
                    if (matches.length > 1) {
                        throw new Error(`'${target}' matches ${matches.length} commits.`);
                    }

                    const strategy = args.includes('--theirs')
                        ? 'theirs'
                        : args.includes('--ours') ? 'ours' : null;
                    const preview = await api.prepareLayerMerge?.(layerId, matches[0]);
                    if (!preview?.ok) {
                        throw new Error(`Cannot merge: ${preview?.reason || 'unknown reason'}.`);
                    }
                    if (preview.unrelated && !args.includes('--unrelated')) {
                        throw new Error('That history has nothing in common with this layer, so merging adds its '
                            + `${preview.unrelated} object(s) beside yours. Add --unrelated to do that.`);
                    }
                    const resolutions = {};
                    if (strategy) {
                        for (const conflict of preview.conflicts) resolutions[conflict.id] = strategy;
                    }

                    const result = await api.mergeLayerCommit?.(layerId, matches[0], {
                        resolutions, allowUnrelated: true
                    });
                    if (!result?.ok) {
                        if (result?.reason === 'conflicts') {
                            log(`Merge stopped on ${result.conflicts.length} conflict(s):`, 'error');
                            for (const conflict of result.conflicts) {
                                log(`  ${describeConflict(conflict, result.names)}`, 'muted');
                            }
                            log('Re-run with --ours or --theirs, or resolve them in the '
                                + 'History window.', 'muted');
                            break;
                        }
                        throw new Error(`Could not merge: ${result?.reason || 'failed'}.`);
                    }
                    log(`Merged ${matches[0].slice(0, 8)} as ${result.commit.slice(0, 8)}`
                        + `${result.base ? ` (base ${result.base.slice(0, 8)})` : ''}.`, 'success');
                    break;
                }
                case 'revert': {
                    const layerId = parseLayerId(args[1]);
                    const layer = requireLayer(api, layerId);
                    const commit = await resolveCommit(api, layerId, args[2]);
                    if (args[3] !== '--yes') {
                        throw new Error(
                            `Reverting '${layer.name}' replaces its objects with ${commit.hash.slice(0, 8)}. `
                            + `Re-run: layer revert ${layerId} ${args[2]} --yes`
                        );
                    }
                    const force = args.includes('--force');
                    if (!force && await api.hasUncommittedLayerChanges?.(layerId)) {
                        throw new Error(
                            'This layer has changes that are not committed. Commit them first, '
                            + 'or re-run with --force to discard them.'
                        );
                    }
                    const reverted = await api.revertLayerToCommit?.(layerId, commit.hash, { force });
                    if (reverted !== true) {
                        throw new Error(`Could not revert layer ${layerId}. Only its owner, standing in it, may.`);
                    }
                    log(`Reverted layer ${layerId} to ${commit.hash.slice(0, 8)}; history moved forward.`, 'success');
                    break;
                }
                default:
                    throw new Error(`Usage: ${LAYER_COMMAND_USAGE}`);
            }
        } catch (error) {
            log(`layer: ${error.message}`, 'error');
        }
    }, 'List and manage your personal layers, including their commit history.', {
        owner,
        usage: LAYER_COMMAND_USAGE,
        examples: [
            'layer list',
            'layer create "Workshop"',
            'layer commit 2 "Lit the entrance"',
            'layer history 2',
            'layer revert 2 9f3c1a20 --yes'
        ],
        category: 'Spaces',
        aliases: ['layers']
    });

    return true;
}

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.spaces loading...');

        this.manager = new SpaceManager(grid);

        // Register default spaces
        this.manager.register('home', HomeSpace, {
            owner: 'core.spaces', builtIn: true, notify: false
        });
        this.manager.register('void', VoidSpace, {
            owner: 'core.spaces', builtIn: true, notify: false
        });
        this.manager.register('plaza', PlazaSpace, {
            owner: 'core.spaces', builtIn: true, notify: false
        });

        // Hot reload: adopt the live layer/context/plaza state instead of
        // re-reading the persisted snapshot (the world stays as-is).
        await this.manager.init(ctx?.previousState?.spaceState);

        this.party = new PartyManager(grid);
        await this.party.init(ctx?.previousState?.partyState);

        // Blob GC protection for layer history. The index segments carry the
        // full reachable closure (commits, trees, entity blobs, and the assets
        // those entities reference), so this contributes the same set from
        // live state — which also covers the window between a commit's blob
        // writes and its ref write. A refs read that failed vetoes the run:
        // treating unread history as absent would delete it, and so would
        // guessing at an index written by a newer build.
        grid.hooks?.register?.('files:gc-keep', (keep) => {
            const history = this.manager?.layerHistory;
            if (!history || !history.loaded || history.unreadable || history.newerFormat.length) {
                return null;
            }
            for (const hash of history.retainedHashes()) keep.add(hash);
        });

        // Bind API
        this.api.load = this.api.load.bind(this);
        this.api.register = this.api.register.bind(this);
        this.api.getSpaces = this.api.getSpaces.bind(this);
        this.api.getLayers = this.api.getLayers.bind(this);
        this.api.listLayers = this.api.listLayers.bind(this);
        this.api.listNetworkLayers = this.api.listNetworkLayers.bind(this);
        this.api.listLayerComposition = this.api.listLayerComposition.bind(this);
        this.api.refreshNetworkLayers = this.api.refreshNetworkLayers.bind(this);
        this.api.getActiveLayer = this.api.getActiveLayer.bind(this);
        this.api.getActiveEntityIds = this.api.getActiveEntityIds.bind(this);
        this.api.getVisibleEntityIds = this.api.getVisibleEntityIds.bind(this);
        this.api.getVisibleLayerIds = this.api.getVisibleLayerIds.bind(this);
        this.api.getLoadedEntityIds = this.api.getLoadedEntityIds.bind(this);
        this.api.getLoadedLayerIds = this.api.getLoadedLayerIds.bind(this);
        this.api.getEntityLayerId = this.api.getEntityLayerId.bind(this);
        this.api.moveEntitiesToLayer = this.api.moveEntitiesToLayer.bind(this);
        this.api.moveEntityToLayer = this.api.moveEntityToLayer.bind(this);
        this.api.removeOwnedEntitiesByTag = this.api.removeOwnedEntitiesByTag.bind(this);
        this.api.getLayerContext = this.api.getLayerContext.bind(this);
        this.api.getRemoteWireEntityId = this.api.getRemoteWireEntityId.bind(this);
        this.api.getAvatarPermissionLevel = this.api.getAvatarPermissionLevel.bind(this);
        this.api.getSpaceComponents = this.api.getSpaceComponents.bind(this);
        this.api.commitSpaceComponents = this.api.commitSpaceComponents.bind(this);
        this.api.refreshEntityVisibility = this.api.refreshEntityVisibility.bind(this);
        this.api.registerPendingEntity = this.api.registerPendingEntity.bind(this);
        this.api.commitPendingEntity = this.api.commitPendingEntity.bind(this);
        this.api.discardPendingEntity = this.api.discardPendingEntity.bind(this);
        this.api.switchLayer = this.api.switchLayer.bind(this);
        this.api.setLayerRuntimeLoaded = this.api.setLayerRuntimeLoaded.bind(this);
        this.api.setLayerOverlay = this.api.setLayerOverlay.bind(this);
        this.api.setNetworkLayerOverlay = this.api.setNetworkLayerOverlay.bind(this);
        this.api.activateLayerComposition = this.api.activateLayerComposition.bind(this);
        this.api.reorderLayers = this.api.reorderLayers.bind(this);
        this.api.reorderLayerComposition = this.api.reorderLayerComposition.bind(this);
        this.api.restoreBackgroundLayers = this.api.restoreBackgroundLayers.bind(this);
        this.api.unloadLayer = this.api.unloadLayer.bind(this);
        this.api.createLayer = this.api.createLayer.bind(this);
        this.api.renameLayer = this.api.renameLayer.bind(this);
        this.api.deleteLayer = this.api.deleteLayer.bind(this);
        this.api.getLayerInfo = this.api.getLayerInfo.bind(this);
        this.api.listWorldSaves = this.api.listWorldSaves.bind(this);
        this.api.listWorldEntries = this.api.listWorldEntries.bind(this);
        this.api.createWorldSave = this.api.createWorldSave.bind(this);
        this.api.exportWorldSave = this.api.exportWorldSave.bind(this);
        this.api.importWorldSaveFile = this.api.importWorldSaveFile.bind(this);
        this.api.overwriteWorldSave = this.api.overwriteWorldSave.bind(this);
        this.api.setWorldSavePreview = this.api.setWorldSavePreview.bind(this);
        this.api.clearWorldSavePreview = this.api.clearWorldSavePreview.bind(this);
        this.api.deleteWorldSave = this.api.deleteWorldSave.bind(this);
        this.api.restoreTrashItem = this.api.restoreTrashItem.bind(this);
        this.api.canRestoreWorldSave = this.api.canRestoreWorldSave.bind(this);
        this.api.restoreWorldSave = this.api.restoreWorldSave.bind(this);
        this.api.getLayerHistory = this.api.getLayerHistory.bind(this);
        this.api.canCommitLayerHistory = this.api.canCommitLayerHistory.bind(this);
        this.api.canRevertLayerToCommit = this.api.canRevertLayerToCommit.bind(this);
        this.api.commitLayer = this.api.commitLayer.bind(this);
        this.api.listLayerCommits = this.api.listLayerCommits.bind(this);
        this.api.readLayerCommit = this.api.readLayerCommit.bind(this);
        this.api.inspectLayerCommitAccess = this.api.inspectLayerCommitAccess.bind(this);
        this.api.listLayerCheckpoints = this.api.listLayerCheckpoints.bind(this);
        this.api.keepLayerCheckpoint = this.api.keepLayerCheckpoint.bind(this);
        this.api.deleteLayerCheckpoint = this.api.deleteLayerCheckpoint.bind(this);
        this.api.exportLayerHistoryRepository =
            this.api.exportLayerHistoryRepository.bind(this);
        this.api.summarizeLayerCommit = this.api.summarizeLayerCommit.bind(this);
        this.api.revertLayerToCommit = this.api.revertLayerToCommit.bind(this);
        this.api.diffLayerCommit = this.api.diffLayerCommit.bind(this);
        this.api.diffLayerAgainstCommit = this.api.diffLayerAgainstCommit.bind(this);
        this.api.applyLayerCommitObjects = this.api.applyLayerCommitObjects.bind(this);
        this.api.restoreLayerObjectComponent = this.api.restoreLayerObjectComponent.bind(this);
        this.api.listLayerBranches = this.api.listLayerBranches.bind(this);
        this.api.createLayerBranch = this.api.createLayerBranch.bind(this);
        this.api.deleteLayerBranch = this.api.deleteLayerBranch.bind(this);
        this.api.checkoutLayerHistory = this.api.checkoutLayerHistory.bind(this);
        this.api.hasUncommittedLayerChanges = this.api.hasUncommittedLayerChanges.bind(this);
        this.api.forkLayer = this.api.forkLayer.bind(this);
        this.api.exportLayerHistoryPackage = this.api.exportLayerHistoryPackage.bind(this);
        this.api.importLayerHistoryPackage = this.api.importLayerHistoryPackage.bind(this);
        this.api.importLayerHistoryPackageFile =
            this.api.importLayerHistoryPackageFile.bind(this);
        this.api.prepareLayerMerge = this.api.prepareLayerMerge.bind(this);
        this.api.mergeLayerCommit = this.api.mergeLayerCommit.bind(this);
        this.api.listIncomingHistory = this.api.listIncomingHistory.bind(this);
        this.api.discardIncomingHistory = this.api.discardIncomingHistory.bind(this);
        this.api.enterUserLayer = this.api.enterUserLayer.bind(this);
        this.api.kickVisitor = this.api.kickVisitor.bind(this);
        this.api.revalidateVisitors = this.api.revalidateVisitors.bind(this);
        this.api.returnToPlaza = this.api.returnToPlaza.bind(this);
        this.api.returnHome = this.api.returnHome.bind(this);
        this.api.getContext = this.api.getContext.bind(this);
        this.api.beginTransformPreview = this.api.beginTransformPreview.bind(this);
        this.api.updateTransformPreview = this.api.updateTransformPreview.bind(this);
        this.api.endTransformPreview = this.api.endTransformPreview.bind(this);
        this.api.commitEntityTransform = this.api.commitEntityTransform.bind(this);
        this.api.getStartupPreference = this.api.getStartupPreference.bind(this);
        this.api.setStartupPreference = this.api.setStartupPreference.bind(this);
        this.api.getParty = this.api.getParty.bind(this);
        this.api.getPartyCapabilities = this.api.getPartyCapabilities.bind(this);
        this.api.getPendingPartyInvites = this.api.getPendingPartyInvites.bind(this);
        this.api.createParty = this.api.createParty.bind(this);
        this.api.leaveParty = this.api.leaveParty.bind(this);
        this.api.inviteUser = this.api.inviteUser.bind(this);
        this.api.acceptInvite = this.api.acceptInvite.bind(this);
        this.api.declineInvite = this.api.declineInvite.bind(this);
        this.api.createInviteLink = this.api.createInviteLink.bind(this);
        this.api.setFollowLeader = this.api.setFollowLeader.bind(this);
        this.api.setGroupMute = this.api.setGroupMute.bind(this);
        this.api.addWaypoint = this.api.addWaypoint.bind(this);
        this.api.getInviteTargets = this.api.getInviteTargets.bind(this);
        this.api.sendPartyMessage = this.api.sendPartyMessage.bind(this);
        this.api.getPartyMessages = this.api.getPartyMessages.bind(this);
        this.api.clearPartyMessages = this.api.clearPartyMessages.bind(this);

        registerSpaceConsoleCommands(this, ctx);
    },

    async onUnload(grid, { reloading } = {}) {
        await this.manager?.quiesce?.();

        // Capture before destroy(): FriendsManager-style cleanup clears
        // nothing here, but destroy flushes pending persists and unhooks
        // the network listeners.
        const state = reloading && this.manager
            ? {
                spaceState: this.manager.captureState(),
                partyState: this.party?.captureState() ?? null,
            }
            : null;

        this.party?.destroy?.({ preserveState: reloading === true });
        this.manager?.destroy?.();
        this.party = null;
        this.manager = null;
        if (state) return state;
    },

    onUpdate() {
        this.manager?.transformPreview.updateOutgoing();
    },

    api: {
        getAvatarPermissionLevel(publicKey, layerId) {
            return this.manager.getAvatarPermissionLevel(publicKey, layerId);
        },
        async load(id, layer = 0) {
            return await this.manager.load(id, layer);
        },

        register(id, definition, { owner = null } = {}) {
            if (typeof owner !== 'string' || !owner || owner === 'core.spaces') {
                throw new TypeError(
                    "External space registrations require their exact owner module id; 'core.spaces' is reserved"
                );
            }
            return this.manager.register(id, definition, { owner, builtIn: false });
        },

        getSpaces() {
            return Array.from(this.manager.spaces.keys());
        },

        getLayers() {
            return new Map(this.manager.layers);
        },

        // All personal layers (loaded or not) as [{ id, name, owner, spaceId, loaded, active }]
        listLayers() {
            return this.manager.listLayers();
        },

        // Accessible personal layers advertised by currently connected owners.
        listNetworkLayers() {
            return this.manager.listNetworkLayers();
        },

        listLayerComposition() {
            return this.manager.listLayerComposition();
        },

        refreshNetworkLayers(options = {}) {
            return this.manager.refreshNetworkLayers(options);
        },

        getActiveLayer() {
            return this.manager.activeLayer;
        },

        // Snapshot of the persistent entities that belong to the layer the
        // user is currently viewing. UI consumers use a copy so they cannot
        // mutate SpaceManager's tracking registry accidentally.
        getActiveEntityIds() {
            return this.manager.getActiveEntityIds();
        },

        getVisibleEntityIds() {
            return this.manager.getVisibleEntityIds();
        },

        getVisibleLayerIds() {
            return this.manager.getVisibleLayerIds();
        },

        getLoadedEntityIds() {
            return this.manager.getLoadedEntityIds();
        },

        getLoadedLayerIds() {
            return this.manager.getLoadedLayerIds();
        },

        getEntityLayerId(entityId) {
            return this.manager.getEntityLayerId(entityId);
        },

        moveEntitiesToLayer(entityIds, targetLayerId) {
            return this.manager.moveEntitiesToLayer(entityIds, targetLayerId);
        },

        moveEntityToLayer(entityId, targetLayerId) {
            return this.manager.moveEntityToLayer(entityId, targetLayerId);
        },

        // Lifecycle cleanup across loaded worlds and unloaded personal layers.
        // Requires an exact boolean data tag and the current profile's key.
        removeOwnedEntitiesByTag(tag, ownerPublicKey) {
            return this.manager.removeOwnedEntitiesByTag(tag, ownerPublicKey);
        },

        getLayerContext(layerId) {
            return this.manager.getLayerContext(layerId);
        },

        getRemoteWireEntityId(layerId, localEntityId) {
            return this.manager.getRemoteWireEntityId(layerId, localEntityId);
        },

        getSpaceComponents(layerId, options = {}) {
            return this.manager.getSpaceComponents(layerId, options);
        },

        commitSpaceComponents(layerId) {
            return this.manager.commitSpaceComponents(layerId);
        },

        registerPendingEntity(entityId) {
            return this.manager.registerPendingEntity(entityId);
        },

        commitPendingEntity(entityId) {
            return this.manager.commitPendingEntity(entityId);
        },

        discardPendingEntity(entityId) {
            return this.manager.discardPendingEntity(entityId);
        },

        async switchLayer(layerId) {
            await this.manager.switchLayer(layerId);
            return this.manager.activeLayer === layerId;
        },

        async setLayerRuntimeLoaded(layerId, loaded) {
            return await this.manager.setLayerRuntimeLoaded(layerId, loaded);
        },

        async setLayerOverlay(layerId, enabled) {
            return await this.manager.setLayerOverlay(layerId, enabled);
        },

        async setNetworkLayerOverlay(ownerPublicKey, layerId, enabled) {
            return await this.manager.setNetworkLayerOverlay(
                ownerPublicKey,
                layerId,
                enabled
            );
        },

        async activateLayerComposition(runtimeLayerId) {
            return await this.manager.activateLayerComposition(runtimeLayerId);
        },

        reorderLayers(orderedLayerIds) {
            return this.manager.reorderLayers(orderedLayerIds);
        },

        reorderLayerComposition(orderedRuntimeLayerIds) {
            return this.manager.reorderLayerComposition(orderedRuntimeLayerIds);
        },

        async restoreBackgroundLayers(options = {}) {
            return await this.manager.restoreBackgroundLayers(options);
        },

        // User-facing "clear layer": unloads AND drops the persisted snapshot.
        async unloadLayer(layerId) {
            await this.manager.unloadLayer(layerId, { clearPersisted: true });
            return true;
        },

        async createLayer(options = {}) {
            return await this.manager.createLayer(options);
        },

        renameLayer(layerId, name) {
            return this.manager.renameLayer(layerId, name);
        },

        async deleteLayer(layerId) {
            return await this.manager.deleteLayer(layerId);
        },

        getLayerInfo(layerId) {
            return this.manager.getLayerInfo(layerId);
        },

        // Explicit named snapshots shown in Space Map > Saves.
        listWorldSaves() {
            return this.manager.listWorldSaves();
        },

        listWorldEntries() {
            return this.manager.listWorldEntries();
        },

        async createWorldSave(name, preview = null, options = {}) {
            return await this.manager.createWorldSave(name, preview, options);
        },

        exportWorldSave(saveId) {
            return this.manager.exportWorldSave(saveId);
        },

        async importWorldSaveFile(file, meta = {}) {
            return await this.manager.importWorldSaveFile(file, meta);
        },

        async overwriteWorldSave(saveId, preview = undefined) {
            return await this.manager.overwriteWorldSave(saveId, preview);
        },

        async setWorldSavePreview(saveId, preview) {
            return await this.manager.setWorldSavePreview(saveId, preview);
        },

        async clearWorldSavePreview(saveId) {
            return await this.manager.clearWorldSavePreview(saveId);
        },

        async restoreTrashItem(item, payload) {
            return await this.manager.restoreTrashItem(item, payload);
        },

        async deleteWorldSave(saveId) {
            return await this.manager.deleteWorldSave(saveId);
        },

        canRestoreWorldSave() {
            return this.manager.canRestoreWorldSave();
        },

        async restoreWorldSave(saveId) {
            return await this.manager.restoreWorldSave(saveId);
        },

        // Durable layer history: a content-addressed commit DAG in the blob
        // store. Owner-authoritative and identity scoped; visited and network
        // layers are read-only sources rather than history targets.
        getLayerHistory(layerId) {
            return this.manager.getLayerHistory(layerId);
        },

        canCommitLayerHistory(layerId) {
            return this.manager.canCommitLayerHistory(layerId);
        },

        canRevertLayerToCommit(layerId) {
            return this.manager.canRevertLayerToCommit(layerId);
        },

        async commitLayer(layerId, options = {}) {
            return await this.manager.commitLayer(layerId, options);
        },

        async listLayerCommits(layerId, options = {}) {
            return await this.manager.listLayerCommits(layerId, options);
        },

        async readLayerCommit(commitHash) {
            return await this.manager.readLayerCommit(commitHash);
        },

        // How much of a version this build can use: { level, missing, objects },
        // where level is full, view, timeline, or missing.
        async inspectLayerCommitAccess(commitHash) {
            return await this.manager.inspectLayerCommitAccess(commitHash);
        },

        // States recorded automatically, beside the versions rather than among
        // them. Old ones are thinned out unless kept.
        async listLayerCheckpoints(layerId) {
            return await this.manager.listLayerCheckpoints(layerId);
        },

        async keepLayerCheckpoint(layerId, commitHash, keep = true) {
            return await this.manager.keepLayerCheckpoint(layerId, commitHash, keep);
        },

        async deleteLayerCheckpoint(layerId, commitHash) {
            return await this.manager.deleteLayerCheckpoint(layerId, commitHash);
        },

        async summarizeLayerCommit(commitHash) {
            return await this.manager.summarizeLayerCommit(commitHash);
        },

        async revertLayerToCommit(layerId, commitHash, options = {}) {
            return await this.manager.revertLayerToCommit(layerId, commitHash, options);
        },

        // Semantic per-object/per-component changes, for review rather than
        // for replay. Pass a base to compare two arbitrary commits.
        async diffLayerCommit(commitHash, baseHash) {
            return await this.manager.diffLayerCommit(commitHash, baseHash);
        },

        async diffLayerAgainstCommit(layerId, commitHash) {
            return await this.manager.diffLayerAgainstCommit(layerId, commitHash);
        },

        async applyLayerCommitObjects(layerId, commitHash, entityIds) {
            return await this.manager.applyLayerCommitObjects(layerId, commitHash, entityIds);
        },

        async restoreLayerObjectComponent(layerId, commitHash, entityId, componentId) {
            return await this.manager.restoreLayerObjectComponent(
                layerId, commitHash, entityId, componentId
            );
        },

        // Branches are named refs on the same DAG; checkout moves head rather
        // than recording a commit, so committing after it extends the branch.
        listLayerBranches(layerId) {
            return this.manager.listLayerBranches(layerId);
        },

        async createLayerBranch(layerId, name, fromCommit) {
            return await this.manager.createLayerBranch(layerId, name, fromCommit);
        },

        async deleteLayerBranch(layerId, name) {
            return await this.manager.deleteLayerBranch(layerId, name);
        },

        async checkoutLayerHistory(layerId, target, options = {}) {
            return await this.manager.checkoutLayerHistory(layerId, target, options);
        },

        async hasUncommittedLayerChanges(layerId) {
            return await this.manager.hasUncommittedLayerChanges(layerId);
        },

        // Copy a layer, a commit of one, or a layer being visited into a new
        // personal layer, keeping entity IDs wherever they do not collide.
        async forkLayer(sourceLayerId, options = {}) {
            return await this.manager.forkLayer(sourceLayerId, options);
        },

        async exportLayerHistoryPackage(layerId, options = {}) {
            return await this.manager.exportLayerHistoryPackage(layerId, options);
        },

        // The layer's history as a zipped Git repository, plus a summary of
        // what is in it to show before it is saved anywhere. `currentOnly`
        // leaves out everything but the latest recorded version.
        async exportLayerHistoryRepository(layerId, options = {}) {
            return await this.manager.exportLayerHistoryRepository(layerId, options);
        },

        async importLayerHistoryPackage(rawPackage) {
            return await this.manager.importLayerHistoryPackage(rawPackage);
        },

        async importLayerHistoryPackageFile(file) {
            return await this.manager.importLayerHistoryPackageFile(file);
        },

        // Three-way merge against the commit both sides descend from. Preview
        // first: a conflicted merge is reported, never silently resolved.
        async prepareLayerMerge(layerId, commitHash) {
            return await this.manager.prepareLayerMerge(layerId, commitHash);
        },

        async mergeLayerCommit(layerId, commitHash, options = {}) {
            return await this.manager.mergeLayerCommit(layerId, commitHash, options);
        },

        // Imported packages awaiting review.
        listIncomingHistory() {
            return this.manager.listIncomingHistory();
        },

        async discardIncomingHistory(head) {
            return await this.manager.discardIncomingHistory(head);
        },

        // Enter another user's layer
        async enterUserLayer(publicKey, layerId = 0) {
            return await this.manager.enterUserLayer(publicKey, layerId);
        },

        // Eject a visitor from one of our layers (no permission change)
        kickVisitor(publicKey, layerId = 0) {
            return this.manager.kickVisitor(publicKey, layerId);
        },

        revalidateVisitors(layerId = 0, publicKey = null) {
            return this.manager.revalidateVisitors(layerId, publicKey);
        },

        // Return to the public Plaza
        async returnToPlaza() {
            return await this.manager.returnToPlaza();
        },

        // Return from the Plaza or a visit to one of our personal layers.
        async returnHome(layerId = 0) {
            return await this.manager.loadPersonalLayer(layerId);
        },

        // Get current context (plaza, personal, or visiting)
        getContext() {
            return this.manager.getContext();
        },

        beginTransformPreview(entityIds) {
            return this.manager.transformPreview.begin(entityIds);
        },

        updateTransformPreview(token) {
            this.manager.transformPreview.send(token);
        },

        endTransformPreview(token) {
            this.manager.transformPreview.send(token,true);
        },

        // Persist + sync an entity transform changed locally (move tool)
        commitEntityTransform(entityId, options = {}) {
            return this.manager.commitEntityTransform(entityId, options);
        },

        // Reconcile authored object visibility with current layer/context visibility.
        refreshEntityVisibility(entityId) {
            return this.manager.refreshEntityVisibility(entityId);
        },

        // Get startup preference (plaza or layer0)
        async getStartupPreference() {
            const storage = this.grid.modules.get('core.storage');
            if (!storage?.api?.getUserSettings) return 'layer0';

            const settings = await storage.api.getUserSettings();
            return settings.startupLocation || 'layer0';
        },

        // Set startup preference
        async setStartupPreference(preference) {
            const storage = this.grid.modules.get('core.storage');
            if (!storage?.api?.setUserSetting) return false;

            await storage.api.setUserSetting('startupLocation', preference);
            return true;
        },

        // Party API
        getParty() {
            return this.party.getParty();
        },

        getPartyCapabilities() {
            return this.party.getCapabilities();
        },

        getPendingPartyInvites() {
            return this.party.getPendingInvites();
        },

        createParty(options = {}) {
            return this.party.createParty(options);
        },

        leaveParty(reason = 'left') {
            return this.party.leaveParty(reason);
        },

        inviteUser(publicKey) {
            return this.party.inviteUser(publicKey);
        },

        acceptInvite(token) {
            return this.party.acceptInvite(token);
        },

        declineInvite(token, reason) {
            return this.party.declineInvite(token, reason);
        },

        createInviteLink() {
            return this.party.createInviteLink();
        },

        setFollowLeader(enabled) {
            return this.party.setFollowLeader(enabled);
        },

        setGroupMute(enabled) {
            return this.party.setGroupMute(enabled);
        },

        addWaypoint(label, position) {
            return this.party.addWaypoint(label, position);
        },

        getInviteTargets() {
            return this.party.getInviteTargets();
        },

        async sendPartyMessage(text) {
            return await this.party.sendPartyMessage(text);
        },

        getPartyMessages(partyId) {
            return this.party.getPartyMessages(partyId);
        },

        clearPartyMessages(partyId) {
            return this.party.clearPartyMessages(partyId);
        }
    }
};
