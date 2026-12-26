// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/** The name something comes back from Trash under when its own is taken. */
export function restoredName(name, taken = () => false, { keepExtension = false } = {}) {
    const dot = keepExtension ? name.lastIndexOf('.') : -1;
    const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    for (let count = 1; ; count++) {
        const next = `${stem} (restored${count > 1 ? ` ${count}` : ''})${extension}`;
        if (!taken(next)) return next;
    }
}
