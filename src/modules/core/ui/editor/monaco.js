// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const plain = (text) => text.replaceAll('\r\n', '\n');

// Keep Monaco's global listeners, services, CSS and keyboard shortcuts inside
// the editor frame. Only bundled code goes into script elements. Documents
// are passed to text models, never evaluated or inserted into markup.
// `on` holds edit(text, file), move(position), save(), saveAll(), find() and reopen().
export async function mountMonaco(frame, signal, on) {
    const { default: runtime } = await import('virtual:grid-editor-runtime');
    if (signal.aborted || !frame.isConnected) return;
    const host = frame.contentWindow;
    const doc = frame.contentDocument;
    const workers = new Set();
    const models = new Map();
    const views = new Map();
    const urls = new Map();
    let current;
    let editor;
    let comparison;
    signal.addEventListener('abort', () => {
        endCompare();
        editor?.dispose();
        for (const model of models.values()) model.dispose();
        for (const worker of workers) worker.terminate();
        for (const url of urls.values()) URL.revokeObjectURL(url);
    }, { once: true });
    host.MonacoEnvironment = {
        getWorker(_id, label) {
            const kind = ['javascript', 'typescript'].includes(label) ? 'ts' : label === 'json' ? 'json' : 'editor';
            if (!urls.has(kind)) urls.set(kind, URL.createObjectURL(
                new Blob([runtime.workers[kind]], { type: 'text/javascript' })
            ));
            const worker = new host.Worker(urls.get(kind), { name: 'grid-editor-' + kind });
            workers.add(worker);
            return worker;
        }
    };
    const style = doc.createElement('style');
    style.textContent = runtime.css + '\nhtml,body{height:100%;margin:0;overflow:hidden;background:#151722}';
    doc.head.appendChild(style);
    const script = doc.createElement('script');
    script.textContent = runtime.js;
    doc.body.appendChild(script);
    const api = host.gridMonaco;
    api.editor.defineTheme('grid-night', {
        base: 'vs-dark', inherit: true, rules: [],
        colors: { 'editor.background': '#151722', 'editorLineNumber.foreground': '#777e9a',
            'editor.lineHighlightBackground': '#1d2030', 'editorCursor.foreground': '#b9beff' }
    });
    const surface = doc.createElement('div');
    surface.style.height = '100%';
    doc.body.appendChild(surface);
    editor = api.editor.create(surface, {
        model: null, theme: 'grid-night', automaticLayout: true, fontSize: 14,
        lineHeight: 22, tabSize: 4, padding: { top: 14, bottom: 14 }, links: false,
        minimap: { enabled: false }, scrollBeyondLastLine: false, fixedOverflowWidgets: true
    });
    const { CtrlCmd, Shift, Alt } = api.KeyMod;
    editor.addCommand(CtrlCmd | api.KeyCode.KeyS, () => on.save());
    editor.addCommand(CtrlCmd | Alt | api.KeyCode.KeyS, () => on.saveAll());
    editor.addCommand(CtrlCmd | api.KeyCode.KeyP, () => on.find());
    editor.addCommand(CtrlCmd | Shift | api.KeyCode.KeyT, () => on.reopen());
    // Always name the file the text belongs to, so text can never be credited
    // to whichever file the window has moved on to.
    editor.onDidChangeModelContent(() => { if (current) on.edit(editor.getValue(), current); });
    editor.onDidChangeCursorPosition(({ position }) => on.move(position));
    function endCompare() {
        if (!comparison) return;
        const { diff, models: pair, host: pane } = comparison;
        comparison = null;
        diff.dispose();
        for (const model of pair) model.dispose();
        pane.remove();
        surface.hidden = false;
    }
    return {
        // `path` separates files of the same name in different workspaces.
        // `project` is a real folder: most of what its files import is not
        // open here, so only their syntax is checked.
        select(file, language, { path, project }) {
            endCompare();
            for (const defaults of [host.gridMonacoTypeScript.typescriptDefaults, host.gridMonacoTypeScript.javascriptDefaults]) {
                if (defaults.getDiagnosticsOptions().noSemanticValidation !== project) {
                    defaults.setDiagnosticsOptions({ ...defaults.getDiagnosticsOptions(), noSemanticValidation: project });
                }
            }
            if (current && models.has(current)) views.set(current, editor.saveViewState());
            current = null;
            const known = models.get(file);
            if (!known) {
                // A reopened workspace has new file objects at the same paths.
                const uri = api.Uri.file('/' + path);
                for (const [old, model] of models) if (String(model.uri) === String(uri)) this.remove(old);
                models.set(file, api.editor.createModel(file.text, language, uri));
            } else if (plain(known.getValue()) !== plain(file.text)) {
                // Edited in another window since it was last shown here.
                known.setValue(file.text);
            }
            editor.setModel(models.get(file));
            current = file;
            if (views.has(file)) editor.restoreViewState(views.get(file));
            on.move(editor.getPosition());
        },
        remove(file) {
            if (current === file) {
                current = null;
                editor.setModel(null);
            }
            models.get(file)?.dispose();
            models.delete(file);
            views.delete(file);
        },
        // Show text that arrived from disk, keeping the place in the file.
        update(file) {
            const model = models.get(file);
            if (!model || model.getValue() === file.text) return;
            const view = current === file ? editor.saveViewState() : null;
            model.setValue(file.text);
            if (view) editor.restoreViewState(view);
        },
        compare(disk, mine, language) {
            endCompare();
            const pane = doc.createElement('div');
            pane.style.height = '100%';
            surface.hidden = true;
            doc.body.appendChild(pane);
            const pair = [disk, mine].map((text) => api.editor.createModel(text, language));
            const diff = api.editor.createDiffEditor(pane, {
                theme: 'grid-night', automaticLayout: true, readOnly: true, fontSize: 14, lineHeight: 22,
                minimap: { enabled: false }, scrollBeyondLastLine: false, links: false, fixedOverflowWidgets: true
            });
            diff.setModel({ original: pair[0], modified: pair[1] });
            comparison = { diff, models: pair, host: pane };
        },
        endCompare,
        focus() { editor.focus(); }
    };
}
