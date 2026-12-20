// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Keep Monaco's global listeners, services, CSS and keyboard shortcuts inside
// the editor frame. Only bundled code goes into script elements. Documents
// are passed to text models, never evaluated or inserted into markup.
export async function mountMonaco(frame, signal, onEdit, onMove, save) {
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
    signal.addEventListener('abort', () => {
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
    editor.addCommand(api.KeyMod.CtrlCmd | api.KeyCode.KeyS, save);
    editor.onDidChangeModelContent(() => onEdit(editor.getValue()));
    editor.onDidChangeCursorPosition(({ position }) => onMove(position));
    return {
        select(file, language) {
            if (current && models.has(current)) views.set(current, editor.saveViewState());
            current = file;
            if (!models.has(file)) {
                models.set(file, api.editor.createModel(file.text, language, api.Uri.file('/' + file.name)));
            }
            editor.setModel(models.get(file));
            if (views.has(file)) editor.restoreViewState(views.get(file));
            onMove(editor.getPosition());
        },
        remove(file) {
            if (current === file) editor.setModel(null);
            models.get(file)?.dispose();
            models.delete(file);
            views.delete(file);
        },
        focus() { editor.focus(); }
    };
}
