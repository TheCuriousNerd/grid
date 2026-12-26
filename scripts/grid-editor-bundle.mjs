// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Monaco owns its styles, workers and keyboard handlers inside a disposable
// same-origin frame. Pack the assets as data for file:// and signed core images.
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const reviewed = JSON.parse(readFileSync(new URL('../third-party/inventory.json', import.meta.url)));
const base = './node_modules/monaco-editor/esm/vs/';
const languages = ['javascript', 'typescript', 'html', 'css', 'markdown', 'python', 'yaml', 'shell', 'rust', 'cpp', 'go', 'sql'];
const features = ['bracketMatching/browser/bracketMatching', 'clipboard/browser/clipboard',
    'comment/browser/comment', 'find/browser/findController', 'folding/browser/folding',
    'hover/browser/hoverContribution', 'multicursor/browser/multicursor',
    'suggest/browser/suggestController', 'snippet/browser/snippetController2',
    'gotoError/browser/markerSelectionStatus', 'tokenization/browser/tokenization',
    'wordOperations/browser/wordOperations'];
const id = 'virtual:grid-editor-runtime';

async function bundle(source) {
    const result = await build({
        stdin: { contents: source, resolveDir: root },
        outdir: 'editor', bundle: true, write: false, minify: true, target: 'es2022',
        metafile: true, format: 'iife', loader: { '.ttf': 'dataurl', '.svg': 'dataurl' },
        legalComments: 'inline'
    });
    for (const input of Object.keys(result.metafile.inputs)) {
        const key = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)/)?.[1];
        if (key && !reviewed[key]) throw new Error('Unreviewed Monaco dependency ' + key);
    }
    return Object.fromEntries(result.outputFiles.map(f => [f.path.split('.').pop(), f.text]));
}

async function compile() {
    const imports = [
        'editor/browser/coreCommands', 'editor/browser/widget/codeEditor/codeEditorWidget',
        ...features.map(f => 'editor/contrib/' + f),
        ...languages.map(lang => 'languages/definitions/' + lang + '/register'),
        'languages/features/typescript/register', 'languages/features/json/register'
    ].map(f => "import '" + base + f + ".js';").join('\n');
    const [main, editor, ts, json] = await Promise.all([
        bundle(imports + "\nimport '" + base + "base/browser/ui/codicons/codicon/codicon.css';\n" +
            "import * as api from '" + base + "editor/editor.api.js'; globalThis.gridMonaco = api;\n" +
            "import * as typescript from '" + base + "languages/features/typescript/register.js'; globalThis.gridMonacoTypeScript = typescript;"),
        bundle("import '" + base + "editor/editor.worker.js';"),
        bundle("import '" + base + "languages/features/typescript/ts.worker.js';"),
        bundle("import '" + base + "languages/features/json/json.worker.js';")
    ]);
    return 'export default ' + JSON.stringify({ ...main, workers: { editor: editor.js, ts: ts.js, json: json.js } });
}

export function gridEditorPlugin() {
    let compiled;
    return {
        name: 'grid-editor',
        resolveId(name) { if (name === id) return '\0' + id; },
        load(name) {
            if (name === '\0' + id) return compiled ??= compile();
        }
    };
}
