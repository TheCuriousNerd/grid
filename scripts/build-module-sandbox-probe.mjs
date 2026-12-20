// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { build } from 'vite';
await build({configFile:false,publicDir:false,build:{outDir:'output/playwright/sandbox-probe',emptyOutDir:true,rollupOptions:{input:'test/fixtures/module-sandbox/index.html'}}});
