import { _electron as electron } from '@playwright/test';
import { test, expect } from '@playwright/test';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function launchElectron() {
    return await electron.launch({
        args: [path.join(__dirname, '../../electron/main.js')],
        env: { 
            ...process.env, 
            DEV_LOCAL_DATA: 'true',
            GRID_DISABLE_P2P: 'true' // Keep tests deterministic
        }
    });
}

test('electron app discoverable by a browser client on the same machine', async ({ page }) => {
  const electronApp = await launchElectron();
  const window = await electronApp.firstWindow();
  
  await window.waitForFunction(() => {
    return window.__grid?.modules?.get('core.network')?.api?.getConnectionStatus() === 'connected';
  });

  const electronPort = await window.evaluate(() => {
    return window.__grid.modules.get('core.network').manager.connectionEndpoint.port;
  });

  // Connect browser client to the Electron-hosted server
  await page.goto(`/?serverHost=localhost&serverPort=${electronPort}&serverProtocol=ws`);
  await page.waitForFunction(() => {
    return window.__grid?.modules?.get('core.network')?.api?.getConnectionStatus() === 'connected';
  });

  // Browser should see Electron
  await expect.poll(async () => {
    return page.evaluate(() => window.__grid.modules.get('core.network').api.getPeers().length);
  }).toBe(1);

  // Electron should see Browser
  await expect.poll(async () => {
    return window.evaluate(() => window.__grid.modules.get('core.network').api.getPeers().length);
  }).toBe(1);

  await electronApp.close();
});
