// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Paths matching what was typed, best first. Letters have to appear in order
 * but not side by side, so "edwin" finds "EditorWindow.js".
 */
export function rankFiles(paths, query) {
    const wanted = query.trim().toLowerCase().replaceAll('\\', '/');
    if (!wanted) return paths;
    const scored = [];
    for (const path of paths) {
        const lower = path.toLowerCase();
        const name = lower.slice(lower.lastIndexOf('/') + 1);
        let score;
        if (name === wanted) score = 0;
        else if (name.startsWith(wanted)) score = 1;
        else if (name.includes(wanted)) score = 2;
        else if (lower.includes(wanted)) score = 3;
        else if (inOrder(name, wanted)) score = 4;
        else if (inOrder(lower, wanted)) score = 5;
        else continue;
        scored.push([score, path]);
    }
    return scored.sort((a, b) => a[0] - b[0] || a[1].length - b[1].length || a[1].localeCompare(b[1]))
        .map(([, path]) => path);
}

function inOrder(text, wanted) {
    let at = 0;
    for (const letter of wanted) {
        at = text.indexOf(letter, at) + 1;
        if (!at) return false;
    }
    return true;
}
