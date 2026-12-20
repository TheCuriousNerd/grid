// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { clipboardAdvertisesFiles, snapshotClipboardData } from '../files/ClipboardIngest.js';

let pasteWindowSequence = 0;

// A user-driven paste event remains available when a browser cannot grant a
// programmatic clipboard read. Keep this authority local to one visible text
// control; ordinary editor/browser paste events still belong to their fields.
export function createClipboardPasteWindow({ windowManager, onPaste, onCancel, onClose } = {}) {
    if (!windowManager?.create || typeof onPaste !== 'function') return null;
    const documentRef = globalThis.document;
    if (!documentRef?.createElement) return null;
    const lifetime = new AbortController();
    const listeners = [];
    let win = null;
    let closed = false;
    let busy = false;
    const id = `grid-clipboard-paste-${++pasteWindowSequence}`;
    const content = documentRef.createElement('div');
    content.className = 'grid-clipboard-paste-content';
    content.style.cssText = 'display:flex;flex-direction:column;gap:12px;min-width:0;color:#e2e8f0;font:14px/1.5 system-ui;';
    const instructions = documentRef.createElement('p');
    instructions.id = `${id}-instructions`;
    instructions.textContent = 'Tap and hold in the box, then choose Paste. Text and files use the system paste menu.';
    instructions.style.cssText = 'margin:0;user-select:none;-webkit-user-select:none;';
    const label = documentRef.createElement('label');
    label.htmlFor = id;
    label.textContent = 'Paste text or files here';
    const target = documentRef.createElement('textarea');
    target.id = id;
    target.className = 'grid-clipboard-paste-target';
    target.rows = 5;
    target.placeholder = 'Paste here, or enter text';
    target.spellcheck = false;
    target.setAttribute('aria-label', 'Paste text or files here');
    target.setAttribute('aria-describedby', instructions.id);
    target.setAttribute('autocapitalize', 'none');
    target.setAttribute('autocorrect', 'off');
    target.style.cssText = 'box-sizing:border-box;width:100%;min-height:120px;margin:0;padding:12px;border:1px solid #64748b;border-radius:8px;background:#111827;color:#f1f5f9;font:16px/1.5 system-ui;resize:vertical;user-select:text;-webkit-user-select:text;-webkit-touch-callout:default;touch-action:auto;';
    const status = documentRef.createElement('p');
    status.className = 'grid-clipboard-paste-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('aria-atomic', 'true');
    status.style.cssText = 'margin:0;min-height:1.5em;overflow-wrap:anywhere;';
    const actions = documentRef.createElement('div');
    actions.style.cssText = 'display:flex;justify-content:flex-end;flex-wrap:wrap;gap:10px;';
    const cancel = documentRef.createElement('button');
    cancel.className = 'grid-clipboard-paste-cancel';
    cancel.textContent = 'Cancel';
    const addText = documentRef.createElement('button');
    addText.className = 'grid-clipboard-paste-add-text';
    addText.textContent = 'Add text';
    for (const button of [cancel, addText]) {
        button.type = 'button';
        button.style.cssText = 'min-height:44px;padding:8px 16px;border:1px solid #64748b;border-radius:7px;background:#253247;color:#f1f5f9;font:inherit;cursor:pointer;';
    }
    actions.append(cancel, addText);
    content.append(instructions, label, target, status, actions);

    const listen = (node, type, listener) => {
        node.addEventListener(type, listener);
        listeners.push(() => node.removeEventListener(type, listener));
    };
    const notify = (callback) => { try { callback?.(win); } catch {} };
    const finish = (cancelled, { closeWindow = true } = {}) => {
        if (closed) return;
        closed = true;
        lifetime.abort();
        for (const dispose of listeners.splice(0)) dispose();
        target.value = '';
        target.blur?.();
        if (closeWindow) win?.close?.();
        if (cancelled) notify(onCancel);
        notify(onClose);
    };
    const submit = async (payload) => {
        if (closed || busy) return false;
        if (!payload.files.length && !payload.text.trim()) {
            status.textContent = 'Paste text or files into the box, or enter text before choosing Add text.';
            return false;
        }
        busy = true;
        target.disabled = true;
        addText.disabled = true;
        content.setAttribute('aria-busy', 'true');
        status.textContent = 'Adding clipboard content…';
        try {
            const count = await onPaste(payload, { signal: lifetime.signal });
            if (closed || lifetime.signal.aborted) return false;
            if (Number(count) > 0) {
                finish(false);
                return true;
            }
            status.textContent = 'Nothing was added. Check that you can add files to this space, then try again.';
            return false;
        } catch {
            if (!closed) status.textContent = 'Clipboard content could not be added. Try Paste again, or enter text and choose Add text.';
            return false;
        } finally {
            if (!closed) {
                busy = false;
                target.disabled = false;
                addText.disabled = false;
                content.setAttribute('aria-busy', 'false');
            }
        }
    };
    listen(target, 'paste', (event) => {
        if (closed) return false;
        // Snapshot before the dispatch returns: DataTransfer can become
        // protected immediately afterward, even though ingest is asynchronous.
        const payload = snapshotClipboardData(event.clipboardData);
        const advertisedFile = clipboardAdvertisesFiles(event.clipboardData);
        if (busy || (!payload.files.length && advertisedFile)) {
            event.preventDefault();
            event.stopPropagation();
            if (!busy) {
                target.value = '';
                status.textContent = 'The system did not provide readable file data. Import or drag the original file into Grid instead.';
            }
            return false;
        }
        if (!payload.files.length && !payload.text.trim()) {
            status.textContent = 'The system did not provide text or files. Copy content, then choose Paste again.';
            // Leave native editable insertion available. Some browsers deliver
            // text through input instead; Add text remains an explicit action.
            return false;
        }
        event.preventDefault();
        event.stopPropagation();
        target.value = payload.files.length ? '' : payload.text;
        return submit(payload);
    });
    listen(target, 'input', () => {
        if (!closed && !busy) status.textContent = target.value.trim()
            ? 'Text is ready. Choose Add text to place it in your space.' : '';
    });
    listen(addText, 'click', () => submit({ files: [], text: String(target.value || '') }));
    listen(cancel, 'click', () => finish(true));

    try {
        const width = Math.min(480, Math.max(180, (globalThis.window?.innerWidth || 800) - 32));
        win = windowManager.create({
            title: 'Paste into Grid', content, width,
            x: Math.max(16, ((globalThis.window?.innerWidth || 800) - width) / 2),
            y: 48, resizable: true, placeable: false, kind: null,
            onDispose: () => finish(true, { closeWindow: false }),
            onVisibilityChange: (visible) => { if (!visible) finish(true); }
        });
        if (!win) { finish(true, { closeWindow: false }); return null; }
        win.el?.setAttribute('role', 'dialog');
        win.el?.setAttribute('aria-label', 'Paste into Grid');
        if (win.el) {
            listen(win.el, 'keydown', (event) => {
                if (event.key === 'Escape') { event.preventDefault(); finish(true); }
                event.stopPropagation();
            });
            listen(win.el, 'keyup', (event) => event.stopPropagation());
        }
        win.focusPasteTarget = () => {
            if (closed || busy) return false;
            win.activate?.();
            try { target.focus({ preventScroll: true }); } catch { target.focus?.(); }
            return documentRef.activeElement === target;
        };
        win.activate?.();
        return win;
    } catch {
        finish(true);
        return null;
    }
}
