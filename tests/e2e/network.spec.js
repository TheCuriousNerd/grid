import { test, expect } from '@playwright/test';

async function waitForGrid(page) {
  await page.goto('/');
  await page.waitForFunction(() => Boolean(window.__grid));
  await page.waitForFunction(() => {
    const network = window.__grid?.modules?.get?.('core.network');
    return network?.api?.getConnectionStatus?.() === 'connected';
  });
}

test('two isolated browser clients discover each other on the same machine', async ({ browser }) => {
  const alice = await browser.newContext();
  const bob = await browser.newContext();

  const alicePage = await alice.newPage();
  const bobPage = await bob.newPage();

  await waitForGrid(alicePage);
  await waitForGrid(bobPage);

  await expect.poll(async () => {
    return alicePage.evaluate(() => window.__grid.modules.get('core.network').api.getPeers().length);
  }).toBe(1);

  await expect.poll(async () => {
    return bobPage.evaluate(() => window.__grid.modules.get('core.network').api.getPeers().length);
  }).toBe(1);

  await alice.close();
  await bob.close();
});

test('query params can point a client at an explicit network endpoint', async ({ page }) => {
  await page.goto('/?serverHost=localhost&serverPort=312&serverProtocol=ws');
  await page.waitForFunction(() => Boolean(window.__grid));

  await expect.poll(async () => {
    return page.evaluate(() => {
      const network = window.__grid.modules.get('core.network');
      return network.manager.connectionEndpoint;
    });
  }).toEqual({
    host: 'localhost',
    port: 312,
    protocol: 'ws',
    url: 'ws://localhost:312',
  });

  await expect.poll(async () => {
    return page.evaluate(() => window.__grid.modules.get('core.network').api.getConnectionStatus());
  }).toBe('connected');
});
