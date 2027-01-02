// Portable, untrusted attribution. Never use these IDs as a local ref, proof of
// ownership, or permission to read objects from the profile.
export const SVN_MAX_VERSIONS = 2048;
export const SVN_MAX_FILE_ENTRIES = 150000;
export const SVN_MANIFEST = '.grid-svn.json';

export function readSvnManifest(bytes) {
    if (bytes?.length <= 65536) {
        const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        if (record?.format === 'grid-svn' && record.version === 1 && Object.keys(record).length === 4
            && Number.isSafeInteger(record.base) && record.base > 0
            && Array.isArray(record.commits) && record.commits.length && record.commits.length <= 512
            && record.commits.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id))
            && new Set(record.commits).size === record.commits.length) return record;
    }
    throw new Error('Unsupported .grid-svn.json. Review the project in SVN first.');
}

// Check prefixes as well as leaves, including on case-sensitive hosts.
export function svnPathIndex() {
    const names = new Map();
    return name => {
        let prefix = '';
        for (const part of name.split('/')) {
            if (!part || /[. ]$|[\x00-\x1f<>:"\\|?*]/.test(part)
                || /^(?:\.svn|\.git|_svn|(?:aux|con|prn|nul|com\d|lpt\d)(?:\..*)?)$/i.test(part)) {
                throw new Error('Unsafe or nonportable SVN path.');
            }
            prefix += '/' + part;
            const key = prefix.normalize('NFC').toUpperCase();
            if (names.has(key) && names.get(key) !== prefix) throw new Error('SVN path case or Unicode collision.');
            names.set(key, prefix);
        }
    };
}
