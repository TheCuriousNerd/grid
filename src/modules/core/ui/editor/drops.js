// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const INVENTORY = 'application/x-grid-inventory';
const LOCAL = 'application/x-grid-local-file';
const OBJECTS = 'application/x-grid-object-hierarchy';

function accepts(transfer) {
    return [INVENTORY, LOCAL, OBJECTS, 'Files'].some(type => transfer?.types?.includes(type));
}

// Read the entire transfer before yielding. Chromium protects the drag store
// once the event returns, including the second file of a multi-file drop.
export function droppedFiles(transfer, isFile) {
    const read = type => JSON.parse(transfer.getData(type));
    if (transfer.types.includes(INVENTORY)) {
        return read(INVENTORY).records.filter(r => r?.cid && Array.isArray(r.path)).map(record => ({ record }));
    }
    if (transfer.types.includes(LOCAL)) {
        const data = read(LOCAL);
        return (data.files?.length ? data.files : [data.file])
            .filter(file => file?.hash && file.name).map(localFile => ({ localFile }));
    }
    if (transfer.types.includes(OBJECTS)) {
        return read(OBJECTS).filter(isFile).map(entityId => ({ entityId }));
    }
    const items = Array.from(transfer.items || []).filter(item => item.kind === 'file');
    // Folders open as workspaces. The handle has to be asked for before the
    // drop event ends, even though it answers later.
    const folders = items.filter(item => item.webkitGetAsEntry?.()?.isDirectory && item.getAsFileSystemHandle)
        .map(item => ({ folder: item.getAsFileSystemHandle() }));
    const files = items.length
        ? items.filter(item => !item.webkitGetAsEntry?.()?.isDirectory).map(item => item.getAsFile())
        : Array.from(transfer.files || []);
    return [...folders, ...files.filter(Boolean).map(file => ({ file }))];
}

export function bindEditorDrops(win, root, frame, signal, isFile, openFiles, showError) {
    const target = win.el;
    target.dataset.gridEntityDrop = 'core:file';
    target.addEventListener('grid:entity-drop', event => {
        const { entityIds, sourceEntityIdByDraggedId, preserveEntities, respondWith } = event.detail;
        const files = entityIds.filter(isFile).map(id => ({
            entityId: sourceEntityIdByDraggedId?.get(id) ?? id
        }));
        if (!files.length) return;
        event.preventDefault();
        // Preserve the whole selection, including any non-file companions.
        preserveEntities(entityIds);
        win.activate();
        respondWith(openFiles(files));
    }, { signal });

    const clear = () => root.classList.remove('ge-dropping');
    function hover(event) {
        if (!accepts(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'copy';
        target.ownerDocument.getElementById('file-drop-zone')?.classList.remove('visible');
        root.classList.add('ge-dropping');
    }
    function drop(event) {
        clear();
        if (!accepts(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
        target.ownerDocument.getElementById('file-drop-zone')?.classList.remove('visible');
        try {
            const files = droppedFiles(event.dataTransfer, isFile);
            if (!files.length) throw new Error();
            win.activate();
            void openFiles(files);
        } catch {
            showError(new Error('Drop files to open them in tabs. This browser cannot open dropped folders.'));
        }
    }
    // The Monaco document has a separate event path. Capture there before
    // Monaco can insert a path or the browser can navigate to the dropped file.
    const options = { capture: true, signal };
    for (const surface of [target, frame.contentDocument]) {
        surface.addEventListener('dragenter', hover, options);
        surface.addEventListener('dragover', hover, options);
        surface.addEventListener('drop', drop, options);
        surface.addEventListener('dragleave', event => {
            if (!surface.contains(event.relatedTarget)) clear();
        }, options);
    }
    target.ownerDocument.addEventListener('dragend', clear, options);
}
