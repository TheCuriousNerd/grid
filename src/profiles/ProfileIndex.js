// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Apply only the edits made since this window read the index. An unchanged
// descriptor must not overwrite another window's edits or resurrect a deletion.
export function mergeProfileIndex(baseline, proposed, latest) {
    const before = new Map(baseline.profiles.map(profile => [profile.id, profile]));
    const after = new Map(proposed.profiles.map(profile => [profile.id, profile]));
    const merged = new Map(latest.profiles.map(profile => [profile.id, structuredClone(profile)]));
    for (const id of before.keys()) {
        if (!after.has(id)) merged.delete(id);
    }
    for (const [id, profile] of after) {
        const old = before.get(id);
        if (!old) {
            if (!merged.has(id)) merged.set(id, structuredClone(profile));
        } else if (merged.has(id)) {
            const target = merged.get(id);
            for (const key of new Set([...Object.keys(old), ...Object.keys(profile)])) {
                if (JSON.stringify(old[key]) === JSON.stringify(profile[key])) continue;
                if (Object.hasOwn(profile, key)) target[key] = structuredClone(profile[key]);
                else delete target[key];
            }
        }
    }
    const preferred = proposed.lastUsedId !== baseline.lastUsedId
        ? proposed.lastUsedId : latest.lastUsedId;
    return {
        version: proposed.version,
        lastUsedId: merged.has(preferred) ? preferred : null,
        profiles: [...merged.values()]
    };
}
