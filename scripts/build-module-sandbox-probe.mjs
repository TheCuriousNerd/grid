import { build } from 'vite';
await build({configFile:false,publicDir:false,build:{outDir:'output/playwright/sandbox-probe',emptyOutDir:true,rollupOptions:{input:'test/fixtures/module-sandbox/index.html'}}});
