import { _electron as electron } from '@playwright/test';
import { test, expect } from '@playwright/test';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('electron app launches and connects to its internal grid server', async () => {
  const electronApp = await electron.launch({
    args: [path.join(__dirname, '../../electron/main.js')],
    env: { ...process.env, DEV_LOCAL_DATA: 'true' }
  });

  const window = await electronApp.firstWindow();
  
  // Wait for the engine to be available on global window
  await window.waitForFunction(() => Boolean(window.__grid));

  // Verify internal grid server connection
  await expect.poll(async () => {
    return window.evaluate(() => window.__grid.modules.get('core.network').api.getConnectionStatus());
  }).toBe('connected');

  await electronApp.close();
});
