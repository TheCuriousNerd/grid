// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Minimal semver range matching for Grid manifests — exact versions, ^, ~,
// comparators, inclusive hyphen ranges, wildcards, AND clauses, and || groups.
// No prerelease/build handling.

function parse(version) {
    const match = /^(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?$/.exec(
        String(version).trim().replace(/^v/, '')
    );
    if (!match) return null;
    const part = (value) => (
        value === undefined || value === 'x' || value === '*' ? null : Number(value)
    );
    return { major: Number(match[1]), minor: part(match[2]), patch: part(match[3]) };
}

function compare(left, right) {
    for (const key of ['major', 'minor', 'patch']) {
        const a = left[key] ?? 0;
        const b = right[key] ?? 0;
        if (a !== b) return a < b ? -1 : 1;
    }
    return 0;
}

function matchClause(version, clause) {
    clause = clause.trim();
    if (!clause || clause === '*' || clause === 'x') return true;

    const operation = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(clause);
    const operator = operation[1] || '';
    const target = parse(operation[2]);
    if (!target) return false;

    switch (operator) {
        case '>': return compare(version, target) > 0;
        case '>=': return compare(version, target) >= 0;
        case '<': return compare(version, target) < 0;
        case '<=': return compare(version, target) <= 0;
        case '^': {
            if (compare(version, target) < 0) return false;
            if (target.major > 0) return version.major === target.major;
            if ((target.minor ?? 0) > 0) {
                return version.major === 0 && version.minor === target.minor;
            }
            return version.major === 0 && version.minor === 0 &&
                version.patch === (target.patch ?? 0);
        }
        case '~': {
            if (compare(version, target) < 0) return false;
            if (target.minor === null) return version.major === target.major;
            return version.major === target.major && version.minor === target.minor;
        }
        default:
            if (version.major !== target.major) return false;
            if (target.minor !== null && version.minor !== target.minor) return false;
            if (target.patch !== null && version.patch !== target.patch) return false;
            return true;
    }
}

export function satisfies(version, range) {
    if (!range || String(range).trim() === '' || String(range).trim() === '*') return true;
    const parsedVersion = parse(version);
    if (!parsedVersion) return false;

    return String(range).split('||').some((group) => {
        group = group.trim();
        if (!group) return false;

        const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(group);
        if (hyphen) {
            const low = parse(hyphen[1]);
            const high = parse(hyphen[2]);
            return !!low && !!high &&
                compare(parsedVersion, low) >= 0 && compare(parsedVersion, high) <= 0;
        }
        return group.split(/\s+/).every((clause) => matchClause(parsedVersion, clause));
    });
}
