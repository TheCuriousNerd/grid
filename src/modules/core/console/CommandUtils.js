// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const DEFAULT_ID_FIELDS = ['id', 'publicKey', 'peerId', 'userId'];

function clean(value) {
    return typeof value === 'string' ? value.trim() : String(value ?? '').trim();
}

function uniqueItems(items) {
    return [...new Set(items.filter(Boolean))];
}

function itemIds(item, getIds) {
    const raw = getIds
        ? getIds(item)
        : DEFAULT_ID_FIELDS.map((field) => item?.[field]);
    return uniqueItems((Array.isArray(raw) ? raw : [raw]).map(clean).filter(Boolean));
}

export class CommandTargetError extends Error {
    constructor(message, { code = 'target-error', query = '', matches = [] } = {}) {
        super(message);
        this.name = 'CommandTargetError';
        this.code = code;
        this.query = query;
        this.matches = matches;
    }
}

/**
 * Resolve a human-entered target consistently across console commands.
 *
 * Precedence is deliberate: a complete case-sensitive identity wins over a
 * display name, an exact case-insensitive display name wins over prefixes,
 * and a prefix is accepted only when it identifies one record.
 */
export function resolveCommandTarget(items, query, {
    getIds = null,
    getName = (item) => item?.name,
    formatTarget = (item) => clean(getName(item)) || itemIds(item, getIds)[0] || 'unknown',
    targetName = 'target',
    missingMessage = null,
    notFoundMessage = null
} = {}) {
    const text = clean(query);
    const source = uniqueItems(Array.isArray(items) ? items : []);
    if (!text) {
        throw new CommandTargetError(
            missingMessage || `A ${targetName} name or ID is required.`,
            { code: 'missing-target', query: text }
        );
    }

    const describeAmbiguity = (matches) => {
        const descriptions = matches.map(formatTarget).join(', ');
        throw new CommandTargetError(
            `Ambiguous ${targetName} '${text}'. Matches: ${descriptions}`,
            { code: 'ambiguous-target', query: text, matches }
        );
    };

    const exactIds = source.filter((item) => itemIds(item, getIds).includes(text));
    if (exactIds.length === 1) return exactIds[0];
    if (exactIds.length > 1) describeAmbiguity(exactIds);

    const folded = text.toLocaleLowerCase();
    const exactNames = source.filter((item) => clean(getName(item)).toLocaleLowerCase() === folded);
    if (exactNames.length === 1) return exactNames[0];
    if (exactNames.length > 1) describeAmbiguity(exactNames);

    const prefixMatches = source.filter((item) => {
        const name = clean(getName(item)).toLocaleLowerCase();
        if (name.startsWith(folded)) return true;
        return itemIds(item, getIds).some((id) => id.startsWith(text));
    });
    if (prefixMatches.length === 1) return prefixMatches[0];
    if (prefixMatches.length > 1) describeAmbiguity(prefixMatches);

    throw new CommandTargetError(
        notFoundMessage || `No ${targetName} matches '${text}'.`,
        { code: 'target-not-found', query: text }
    );
}

export function getEntityDisplayName(entity) {
    const typeName = clean(entity?.type || 'entity').split(':').pop() || 'entity';
    const displayLabel = typeof entity?.data?.displayLabel === 'string'
        ? clean(entity.data.displayLabel).slice(0, 128)
        : '';
    return displayLabel
        || clean(entity?.data?.name)
        || clean(entity?.data?.title)
        || typeName.charAt(0).toUpperCase() + typeName.slice(1);
}

export function formatEntityTarget(entity) {
    return `${getEntityDisplayName(entity)} [${entity?.type || 'unknown'}] (${entity?.id || 'no-id'})`;
}

export function isEntityNavigable(grid, entity) {
    if (!entity?.id) return false;

    // Presence avatars and expanded-directory children are transient. They
    // are navigable only while their owner has made them visible here.
    if (entity.type === 'core:avatar' || entity.data?.transient) {
        return !!entity.mesh && entity.mesh.visible !== false;
    }

    const activeIds = grid?.modules?.get?.('core.spaces')?.api?.getActiveEntityIds?.();
    if (activeIds instanceof Set) {
        return activeIds.has(entity.id) && entity.mesh?.visible !== false;
    }

    // During early boot or in extension-only harnesses, visibility is the
    // only reliable indication that the entity belongs to the current view.
    return entity.mesh?.visible !== false;
}

export function collectNavigableEntities(grid) {
    const entities = grid?.modules?.get?.('core.entities')?.api?.getAll?.() || [];
    return entities.filter((entity) => isEntityNavigable(grid, entity));
}

export function resolveEntityTarget(grid, query, { navigableOnly = false } = {}) {
    const entities = navigableOnly
        ? collectNavigableEntities(grid)
        : (grid?.modules?.get?.('core.entities')?.api?.getAll?.() || []);
    return resolveCommandTarget(entities, query, {
        getIds: (entity) => [entity?.id],
        getName: getEntityDisplayName,
        formatTarget: formatEntityTarget,
        targetName: 'entity',
        missingMessage: 'An entity name or ID is required.',
        notFoundMessage: navigableOnly
            ? `No active, visible entity matches '${clean(query)}'. Run 'entity list' to inspect entities.`
            : `No entity matches '${clean(query)}'. Run 'entity list' to inspect entities.`
    });
}

function recordIdentityValues(record) {
    return uniqueItems(DEFAULT_ID_FIELDS.map((field) => clean(record?.[field])).filter(Boolean));
}

/** Merge the local profile, live presence, peer roster, and remote profiles. */
export function collectUserRecords(grid) {
    const modules = grid?.modules;
    const users = modules?.get?.('core.users')?.api;
    const presence = modules?.get?.('core.presence')?.api;
    const network = modules?.get?.('core.network')?.api;
    const records = [];

    const upsert = (partial) => {
        const identities = recordIdentityValues(partial);
        let record = records.find((candidate) => {
            const candidateIds = recordIdentityValues(candidate);
            return identities.some((identity) => candidateIds.includes(identity));
        });
        if (!record) {
            record = {};
            records.push(record);
        }
        for (const [key, value] of Object.entries(partial)) {
            if (value !== undefined && value !== null && value !== '') record[key] = value;
        }
        return record;
    };

    const currentUser = users?.getCurrentUser?.() || null;
    const localPresence = presence?.getLocalPresence?.() || null;
    if (currentUser || localPresence) {
        upsert({
            id: currentUser?.id || localPresence?.userId || localPresence?.publicKey,
            userId: currentUser?.id || localPresence?.userId,
            publicKey: currentUser?.publicKey || localPresence?.publicKey,
            name: currentUser?.name || localPresence?.name || 'You',
            user: currentUser,
            presence: localPresence,
            local: true
        });
    }

    for (const user of users?.getRemoteUsers?.() || []) {
        upsert({
            id: user?.id || user?.publicKey,
            userId: user?.userId || user?.id,
            publicKey: user?.publicKey,
            name: user?.name,
            user
        });
    }

    for (const peer of network?.getPeers?.() || []) {
        upsert({
            id: peer?.id || peer?.publicKey,
            peerId: peer?.id,
            publicKey: peer?.publicKey,
            name: peer?.name,
            peer
        });
    }

    for (const remotePresence of presence?.getRemotePresences?.() || []) {
        upsert({
            id: remotePresence?.userId || remotePresence?.publicKey,
            userId: remotePresence?.userId,
            publicKey: remotePresence?.publicKey,
            name: remotePresence?.name,
            presence: remotePresence
        });
    }

    for (const record of records) {
        if (record.publicKey) {
            record.avatar = presence?.getAvatarEntity?.(record.publicKey) || null;
            record.peer ||= network?.getPeerByPublicKey?.(record.publicKey) || null;
        }
        if (!record.peer && record.peerId) {
            record.peer = network?.getPeerById?.(record.peerId) || null;
        }
        if (!record.peerId && record.peer?.id) record.peerId = record.peer.id;
        record.id = record.id || record.publicKey || record.peerId || record.userId;
        record.name = record.name || record.presence?.name || record.peer?.name || 'Unknown user';
        record.colocated = record.local === true
            || (!!record.avatar?.mesh && record.avatar.mesh.visible !== false);
    }

    return records.sort((a, b) => {
        if (!!a.local !== !!b.local) return a.local ? -1 : 1;
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
    });
}

function shortIdentifier(value, length = 12) {
    const text = clean(value);
    if (!text || text.length <= length) return text;
    return `${text.slice(0, length)}…`;
}

export function formatUserRecord(record) {
    const labels = [];
    if (record?.local) labels.push('you');
    else labels.push(record?.colocated ? 'here' : 'elsewhere');
    if (record?.publicKey) labels.push(`key ${shortIdentifier(record.publicKey)}`);
    if (record?.peerId) labels.push(`peer ${shortIdentifier(record.peerId)}`);
    return `${record?.name || 'Unknown user'} (${labels.join(', ')})`;
}

export function resolveUserTarget(grid, query, options = {}) {
    const records = collectUserRecords(grid)
        .filter((record) => !options.colocatedOnly || record.colocated);
    return resolveCommandTarget(records, query, {
        getIds: (record) => [record.publicKey, record.peerId, record.userId, record.id],
        getName: (record) => record.name,
        formatTarget: formatUserRecord,
        targetName: 'user',
        missingMessage: 'A user name, public key, or peer ID is required.',
        notFoundMessage: `No user matches '${clean(query)}'. Run 'who' to list known users.`
    });
}
