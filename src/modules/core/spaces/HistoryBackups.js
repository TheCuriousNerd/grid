import { isHistoryHash } from './LayerHistory.js';

/**
 * Which attached files earlier Git backups held.
 *
 * A version's Git id covers the files stored with it. A file that was missing
 * for one backup and is here for the next would give the same version another id,
 * and every version after it, so the new backup could not continue the old one.
 * What was decided for a version is therefore kept, and decided again only for
 * versions no backup has held yet.
 *
 *   { format, version, assets: { <file hash>: {
 *       kept:    [history id]   its versions hold the file
 *       noted:   [history id]   they hold a note in its place, `size` in it
 *       missing: [version]      it and everything before it hold nothing
 *   } } }
 *
 * In a document of its own, because the index is rewritten with every version.
 * No field here is called `hash`: cleanup would take that for a file to keep.
 */
const BACKUPS_FORMAT = 'grid-history-backups';
const BACKUPS_VERSION = 1;

const strings = (value) => (Array.isArray(value) ? value : []).filter((entry) => typeof entry === 'string');

function readEntry(value) {
    return {
        kept: new Set(strings(value?.kept)),
        noted: new Set(strings(value?.noted)),
        missing: new Set(strings(value?.missing).filter(isHistoryHash)),
        size: Number.isSafeInteger(value?.size) ? value.size : 0
    };
}

/** What one backup did with each file, version by version, parents first. */
export class BackupLog {
    constructor() {
        this.versions = new Set();
        this.assets = new Map();
    }

    add(version, commit, asset, state, { size = 0, lost = false } = {}) {
        this.versions.add(version);
        if (!this.assets.has(asset)) {
            this.assets.set(asset, {
                keptIn: new Set(), kept: new Set(), noted: new Set(), missing: new Map(), lost: new Set(), size: 0
            });
        }
        const entry = this.assets.get(asset);
        const history = String(commit.history);
        if (lost) entry.lost.add(history);
        if (state === 'kept') {
            entry.keptIn.add(version);
            entry.kept.add(history);
        } else if (state === 'noted') {
            entry.noted.add(history);
            entry.size = size;
        } else {
            // Only the newest is needed; it stands for everything before it.
            for (const parent of commit.parents || []) entry.missing.delete(parent);
            entry.missing.set(version, history);
        }
    }
}

export class HistoryBackups {
    constructor(stored, readCommit) {
        if (stored && (stored.format !== BACKUPS_FORMAT || stored.version !== BACKUPS_VERSION)) {
            throw new Error('Earlier backups were made by a newer version of Grid. Update Grid to continue them');
        }
        this.readCommit = readCommit;
        this.assets = new Map(Object.entries(stored?.assets || {})
            .filter(([asset]) => isHistoryHash(asset))
            .map(([asset, value]) => [asset, readEntry(value)]));
        this._ancestors = new Map();
    }

    // A version and everything before it, as far as this computer has it.
    async _line(tip) {
        if (!this._ancestors.has(tip)) {
            const seen = new Set();
            const pending = [tip];
            while (pending.length) {
                const version = pending.pop();
                if (seen.has(version)) continue;
                seen.add(version);
                pending.push(...(await this.readCommit(version))?.parents || []);
            }
            this._ancestors.set(tip, seen);
        }
        return this._ancestors.get(tip);
    }

    /** `{ state, size }`, or null when no backup has decided it yet. */
    async decided(version, commit, asset) {
        const entry = this.assets.get(asset);
        if (!entry) return null;
        for (const tip of entry.missing) {
            if ((await this._line(tip)).has(version)) return { state: 'missing' };
        }
        const history = String(commit.history);
        if (entry.kept.has(history)) return { state: 'kept' };
        return entry.noted.has(history) ? { state: 'noted', size: entry.size } : null;
    }

    /**
     * Take in what a saved or an opened backup held. A saved one is what the
     * next has to continue, so it wins. An opened one only fills in what is not
     * known here, or shows that a file was not missing after all.
     */
    async merge(log, { opened = false } = {}) {
        for (const [asset, change] of log.assets) {
            const entry = this.assets.get(asset) || readEntry(null);
            this.assets.set(asset, entry);
            for (const history of change.lost) entry.kept.delete(history);
            for (const tip of [...entry.missing]) {
                const line = change.keptIn.size ? await this._line(tip) : null;
                if ((!opened && log.versions.has(tip))
                    || (line && [...change.keptIn].some((version) => line.has(version)))) {
                    entry.missing.delete(tip);
                }
            }
            for (const [version, history] of change.missing) {
                if (!opened || !entry.kept.has(history)) entry.missing.add(version);
            }
            for (const history of change.kept) entry.kept.add(history);
            for (const history of change.noted) entry.noted.add(history);
            entry.size ||= change.size;
        }
    }

    document() {
        return {
            format: BACKUPS_FORMAT,
            version: BACKUPS_VERSION,
            assets: Object.fromEntries([...this.assets].map(([asset, { kept, noted, missing, size }]) => [asset, {
                ...(kept.size ? { kept: [...kept] } : {}),
                ...(noted.size ? { noted: [...noted], size } : {}),
                ...(missing.size ? { missing: [...missing] } : {})
            }]))
        };
    }
}
