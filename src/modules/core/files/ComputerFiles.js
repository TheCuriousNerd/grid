// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.

// Files coming from the user's computer: reading an OS drop, recognising the
// windows that want one for themselves, and the system file picker.

export const GRID_INTERNAL_DRAG_TYPES = Object.freeze([
    'application/x-grid-inventory',
    'application/x-grid-local-file',
    'application/x-grid-world-save',
    'application/x-grid-module',
    'application/x-grid-ai-dev-workspace-file',
    'application/x-grid-component',
    'application/x-grid-component-template',
    'application/x-grid-object-hierarchy',
    'application/x-grid-layer-order',
    'application/x-grid-chat-tab'
]);

export function isGridInternalDrag(event) {
    return GRID_INTERNAL_DRAG_TYPES.some((type) =>
        event?.dataTransfer?.types?.includes?.(type));
}

export function isComputerFileDrag(event) {
    return event?.dataTransfer?.types?.includes?.('Files') === true
        && !isGridInternalDrag(event);
}

// A panel whose own fields or lists take computer files marks itself with
// data-grid-file-drop. The value "window" claims the whole window around it,
// title bar included, for windows where a near miss must not publish the file
// into the world behind them.
export function findFileDropTarget(element) {
    return element?.closest?.('[data-grid-file-drop]')
        || element?.closest?.('.grid-window')
            ?.querySelector?.('[data-grid-file-drop="window"]')
        || null;
}

// Chromium protects the drag data store as soon as event dispatch returns.
// Call this synchronously from the drop handler, before the first await, or a
// genuine OS drop turns into null handles and strands its short-lived Electron
// path grant.
export function snapshotDroppedFiles(event) {
    const files = [];
    const directories = [];
    const items = Array.from(event?.dataTransfer?.items || []);
    for (const [itemIndex, item] of items.entries()) {
        if (item.kind !== 'file') continue;
        const entry = item.webkitGetAsEntry?.();
        if (entry?.isDirectory) {
            directories.push({ entry, itemIndex });
            continue;
        }
        const file = item.getAsFile();
        if (!file) continue;
        files.push({
            file,
            itemIndex,
            referencePath: entry?.fullPath || null,
            referenceCaptureKey: `${String(event.timeStamp)}:${itemIndex}`
        });
    }
    return { files, directories };
}

// Open the system picker. Must be called directly from a click or tap: browsers
// refuse to open it otherwise. Resolves to [] when the user cancels.
export function pickComputerFiles({ documentRef = globalThis.document } = {}) {
    return new Promise((resolve) => {
        const input = documentRef.createElement('input');
        input.type = 'file';
        input.multiple = true;
        // iOS only reports a selection for an input that is in the document.
        input.style.cssText = 'position:fixed;left:-9999px;opacity:0;';
        const finish = (files) => {
            input.remove();
            resolve(files);
        };
        input.addEventListener('change', () => finish(Array.from(input.files || [])));
        input.addEventListener('cancel', () => finish([]));
        documentRef.body.appendChild(input);
        input.click();
    });
}

// Whether a picked or pasted File may be referenced in place by the desktop
// app rather than copied.
export function canReferenceComputerFile(file) {
    try {
        return globalThis.window?.gridDesktop?.canReferenceFile?.(file) === true;
    } catch {
        return false;
    }
}
