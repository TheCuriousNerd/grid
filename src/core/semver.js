// Minimal semver range matching for module manifests — the subset the
// module spec documents: exact versions, ^, ~, comparators (>= > <= <),
// hyphen ranges ("1.0.0 - 2.0.0"), wildcards (*, 1.x, 1.2.x), and
// space-separated AND clauses. No prerelease/build handling.

function parse(version) {
    const m = /^(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?$/.exec(String(version).trim().replace(/^v/, ''));
    if (!m) return null;
    const part = (p) => (p === undefined || p === 'x' || p === '*' ? null : Number(p));
    return { major: Number(m[1]), minor: part(m[2]), patch: part(m[3]) };
}

function compare(a, b) {
    for (const key of ['major', 'minor', 'patch']) {
        const av = a[key] ?? 0;
        const bv = b[key] ?? 0;
        if (av !== bv) return av < bv ? -1 : 1;
    }
    return 0;
}

function matchClause(version, clause) {
    clause = clause.trim();
    if (!clause || clause === '*' || clause === 'x') return true;

    const op = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(clause);
    const operator = op[1] || '';
    const target = parse(op[2]);
    if (!target) return false; // unparseable range clause: fail closed

    switch (operator) {
        case '>': return compare(version, target) > 0;
        case '>=': return compare(version, target) >= 0;
        case '<': return compare(version, target) < 0;
        case '<=': return compare(version, target) <= 0;
        case '^': {
            // Same major (or same minor when major is 0), and >= target.
            if (compare(version, target) < 0) return false;
            if (target.major > 0) return version.major === target.major;
            if ((target.minor ?? 0) > 0) return version.major === 0 && version.minor === target.minor;
            return version.major === 0 && version.minor === 0 && version.patch === (target.patch ?? 0);
        }
        case '~': {
            // Same major.minor (same major when no minor), and >= target.
            if (compare(version, target) < 0) return false;
            if (target.minor === null) return version.major === target.major;
            return version.major === target.major && version.minor === target.minor;
        }
        default: {
            // Exact / x-range: unspecified parts match anything.
            if (version.major !== target.major) return false;
            if (target.minor !== null && version.minor !== target.minor) return false;
            if (target.patch !== null && version.patch !== target.patch) return false;
            return true;
        }
    }
}

// True when `version` satisfies `range`. An empty/missing range always
// matches; an unparseable version never does.
export function satisfies(version, range) {
    if (!range || String(range).trim() === '' || String(range).trim() === '*') return true;
    const v = parse(version);
    if (!v) return false;

    // OR groups split on ||, each group is space-separated AND clauses.
    return String(range).split('||').some((group) => {
        group = group.trim();
        if (!group) return false;

        // Hyphen range: inclusive on both ends.
        const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(group);
        if (hyphen) {
            const lo = parse(hyphen[1]);
            const hi = parse(hyphen[2]);
            if (!lo || !hi) return false;
            return compare(v, lo) >= 0 && compare(v, hi) <= 0;
        }

        return group.split(/\s+/).every((clause) => matchClause(v, clause));
    });
}
