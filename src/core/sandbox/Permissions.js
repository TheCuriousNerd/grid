// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Grants are profile-local host records, never module-owned storage. Exact source
// identity prevents a URL update or permission expansion from inheriting consent.
export const SANDBOX_PERMISSIONS = Object.freeze([
    'ui.text', 'ui.controls', 'ui.widgets', 'storage', 'network',
    'world.read', 'world.edit', 'files.read', 'media.playback'
]);
export const SANDBOX_PERMISSION_LABELS = Object.freeze({
    'ui.text': 'Host-rendered text panels',
    'ui.controls': 'Host-rendered forms and controls',
    'ui.widgets': 'Host-rendered widgets and actions',
    storage: 'Module-scoped profile storage',
    network: 'HTTPS requests to the listed destinations',
    'world.read': 'Read bounded active-world summaries',
    'world.edit': 'Edit permitted objects in the active world',
    'files.read': 'Read a user-selected Grid text file',
    'media.playback': 'Control a selected Grid audio or video entity'
});
const KEY = 'moduleSandboxGrants:v1';

function grantStore(storage) {
    const value = storage?.get?.(KEY, {});
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function validPermissionList(value) {
    return Array.isArray(value) && value.length <= SANDBOX_PERMISSIONS.length &&
        new Set(value).size === value.length &&
        value.every(permission => SANDBOX_PERMISSIONS.includes(permission));
}

function checkedGrant(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record) ||
        typeof record.key !== 'string' || !record.key || record.key.length > 4096 ||
        !validPermissionList(record.permissions) ||
        !Array.isArray(record.networkOrigins) ||
        record.networkOrigins.some(origin => typeof origin !== 'string')) return null;

    // Grants saved by the original all-or-nothing implementation keep their
    // exact-source approval. Their first selective edit writes an explicit list.
    const grantedPermissions = Object.hasOwn(record, 'grantedPermissions')
        ? record.grantedPermissions : record.permissions;
    if (!validPermissionList(grantedPermissions) ||
        grantedPermissions.some(permission => !record.permissions.includes(permission))) return null;
    return {
        key: record.key,
        permissions: [...record.permissions],
        grantedPermissions: [...grantedPermissions],
        networkOrigins: [...record.networkOrigins],
        revision: typeof record.revision === 'string' && record.revision.length <= 128 && record.revision
            ? record.revision : `legacy:${record.key}`
    };
}

export async function sandboxGrantKey(code, manifest) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
    return JSON.stringify([
        Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join(''),
        [...manifest.permissions].sort(), manifest.networkOrigins || []
    ]);
}

export function readSandboxGrant(manager, id) {
    const all = grantStore(manager.get('core.storage')?.api);
    return Object.hasOwn(all, id) ? checkedGrant(all[id]) : null;
}

function saveGrant(manager, id, record) {
    const storage = manager.get('core.storage')?.api;
    if (!storage?.set) throw new Error('Sandbox permission storage unavailable');
    const all = { ...grantStore(storage), [id]: record };
    if (storage.set(KEY, all) === false) throw new Error('Could not persist sandbox permission grant');
}

export function revokeSandboxGrant(manager, id) {
    const storage = manager.get('core.storage')?.api;
    if (!storage?.set) throw new Error('Sandbox permission storage unavailable');
    const all = { ...grantStore(storage) };
    delete all[id];
    if (storage.set(KEY, all) === false) throw new Error('Could not revoke sandbox permission record');
    manager.get(id)?.stop?.();
    manager.emit('module:sandbox-permissions', { id, granted: false });
}

export function setSandboxPermissions(manager, id, grantedPermissions, {
    expectedKey, expectedRevision
} = {}) {
    const current = readSandboxGrant(manager, id);
    if (!current) throw new Error('No saved sandbox grant; reload to review access');
    if ((expectedKey !== undefined && current.key !== expectedKey) ||
        (expectedRevision !== undefined && current.revision !== expectedRevision)) {
        throw new Error('Sandbox grant changed; reopen permissions');
    }
    if (!validPermissionList(grantedPermissions) ||
        grantedPermissions.some(permission => !current.permissions.includes(permission))) {
        throw new Error('Invalid sandbox permission selection');
    }
    const selected = current.permissions.filter(permission => grantedPermissions.includes(permission));
    if (selected.length === current.grantedPermissions.length &&
        selected.every((permission, index) => current.grantedPermissions[index] === permission)) return current;
    const next = { ...current, grantedPermissions: selected, revision: crypto.randomUUID() };
    saveGrant(manager, id, next);
    // Save first; if persistence fails, the running runtime keeps its prior
    // authority. After a successful change, stop it before observers refresh.
    manager.get(id)?.stop?.('Sandbox permissions changed');
    manager.emit('module:sandbox-permissions', { id, granted: true, permissions: selected });
    return next;
}

export function setSandboxPermission(manager, id, permission, allowed, options = {}) {
    const current = readSandboxGrant(manager, id);
    if (!current || !current.permissions.includes(permission) || typeof allowed !== 'boolean') {
        throw new Error('Invalid sandbox permission selection');
    }
    const selected = new Set(current.grantedPermissions);
    if (allowed) selected.add(permission);
    else selected.delete(permission);
    return setSandboxPermissions(manager, id, [...selected], options);
}

export async function authorizeSandbox({ manager, ctx, code, manifest, isCurrent }) {
    // Retain compatibility with the original text-only slice. No new authority
    // is inferred from an empty or text-only declaration.
    if (manifest.permissions.every(permission => permission === 'ui.text')) {
        return { key: null, permissions: [...manifest.permissions] };
    }
    const key = await sandboxGrantKey(code, manifest);
    if (!isCurrent()) throw new Error('Sandbox generation revoked');
    const current = readSandboxGrant(manager, manifest.id);
    if (current?.key === key) {
        return { key, revision: current.revision, permissions: [...current.grantedPermissions] };
    }
    const ui = manager.get('core.ui')?.api;
    const storageAtReview = manager.get('core.storage')?.api;
    if (!ui?.confirm) throw new Error('Sandbox permission confirmation unavailable');
    // A changed source cannot silently revive an individually denied scope.
    // New scopes also begin unchecked. The user must explicitly select them.
    const previouslySelected = current ? new Set(current.grantedPermissions) : null;
    const choices = manifest.permissions.map(permission => ({
        id: permission,
        label: `${permission} — ${SANDBOX_PERMISSION_LABELS[permission] || permission}`,
        checked: previouslySelected ? previouslySelected.has(permission) : true
    }));
    const origins = manifest.networkOrigins?.length
        ? `\nHTTPS destinations (if network is selected):\n${manifest.networkOrigins.join('\n')}` : '';
    const combination = manifest.permissions.includes('files.read') &&
        manifest.permissions.includes('network')
        ? '\nA module allowed both files.read and network can send selected file text to an approved HTTPS destination.' : '';
    const selected = await ui.confirm({
        title: `Sandbox permissions: ${manifest.id}`,
        message: `Select the exact permissions to allow for this module source.${origins}${combination}\n\nWorld edits affect your authored space. You can change these choices in Cyberdeck. The module will stop when a saved choice changes.`,
        choices,
        confirmLabel: 'Allow selected', cancelLabel: 'Cancel', signal: ctx.signal
    });
    if (!Array.isArray(selected) || !isCurrent() || manager.get('core.ui')?.api !== ui ||
        manager.get('core.storage')?.api !== storageAtReview) {
        throw new Error('Sandbox permissions denied or generation changed');
    }
    const latest = readSandboxGrant(manager, manifest.id);
    if (latest?.key !== current?.key || latest?.revision !== current?.revision) {
        throw new Error('Sandbox grant changed during review');
    }
    if (!validPermissionList(selected) ||
        selected.some(permission => !manifest.permissions.includes(permission))) {
        throw new Error('Invalid sandbox permission selection');
    }
    const grantedPermissions = manifest.permissions.filter(permission => selected.includes(permission));
    const record = {
        key, permissions: [...manifest.permissions], grantedPermissions,
        networkOrigins: [...(manifest.networkOrigins || [])], revision: crypto.randomUUID()
    };
    saveGrant(manager, manifest.id, record);
    manager.emit('module:sandbox-permissions', { id: manifest.id, granted: true, permissions: grantedPermissions });
    return { key, revision: record.revision, permissions: grantedPermissions };
}
