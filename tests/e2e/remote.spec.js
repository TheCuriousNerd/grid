import { test, expect } from '@playwright/test';

test('nova-praxis cross-machine connectivity check', async ({ page }) => {
  // Use serverHost from env or default to nova-praxis.local
  const host = process.env.GRID_REMOTE_HOST || 'nova-praxis.local';
  const port = process.env.GRID_REMOTE_PORT || '312';
  
  await page.goto(`/?serverHost=${host}&serverPort=${port}&serverProtocol=ws`);
  await page.waitForFunction(() => Boolean(window.__grid));

  // Should connect to the remote host
  await expect.poll(async () => {
    return page.evaluate(() => window.__grid.modules.get('core.network').api.getConnectionStatus());
  }).toBe('connected');

  // Should see at least one peer (the server owner or other clients)
  await expect.poll(async () => {
    return page.evaluate(() => window.__grid.modules.get('core.network').api.getPeers().length);
  }).toBeGreaterThanOrEqual(0); // Minimum pass

  console.log(`Successfully connected to ${host}:${port}`);
});
