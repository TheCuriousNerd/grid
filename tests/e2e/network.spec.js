import { test, expect } from '@playwright/test';

async function waitForGrid(page, params = {}) {
  const query = new URLSearchParams(params).toString();
  await page.goto('/' + (query ? '?' + query : ''));
  await page.waitForFunction(() => Boolean(window.__grid));
  await page.waitForFunction(() => Boolean(window.__grid?.modules?.get?.('core.network')));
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

  await waitForGrid(alicePage, { instanceId: 'network-two', profileId: 'alice' });
  await waitForGrid(bobPage, { instanceId: 'network-two', profileId: 'bob' });

  await expect.poll(async () => {
    return alicePage.evaluate(() => window.__grid.modules.get('core.network').api.getPeers().length);
  }).toBe(1);

  await expect.poll(async () => {
    return bobPage.evaluate(() => window.__grid.modules.get('core.network').api.getPeers().length);
  }).toBe(1);

  await alice.close();
  await bob.close();
});

test('three isolated browser clients form a consistent peer list', async ({ browser }) => {
  const contexts = await Promise.all([
    browser.newContext(),
    browser.newContext(),
    browser.newContext()
  ]);
  const pages = await Promise.all(contexts.map(ctx => ctx.newPage()));

  const identities = [
    { instanceId: 'network-three', profileId: 'alpha' },
    { instanceId: 'network-three', profileId: 'beta' },
    { instanceId: 'network-three', profileId: 'gamma' }
  ];

  for (let i = 0; i < pages.length; i++) {
    await waitForGrid(pages[i], identities[i]);
  }

  // Each client should see 2 peers
  for (const page of pages) {
    await expect.poll(async () => {
      return page.evaluate(() => window.__grid.modules.get('core.network').api.getPeers().length);
    }).toBe(2);
  }

  // Cleanup
  await Promise.all(contexts.map(ctx => ctx.close()));
});

test('network menu and diagnostics show richer peer details', async ({ browser }) => {
  const alice = await browser.newContext();
  const bob = await browser.newContext();

  const alicePage = await alice.newPage();
  const bobPage = await bob.newPage();

  await waitForGrid(alicePage, { instanceId: 'network-peer-details', profileId: 'alice-details' });
  await waitForGrid(bobPage, { instanceId: 'network-peer-details', profileId: 'bob-details' });

  await expect.poll(async () => {
    return alicePage.evaluate(() => window.__grid.modules.get('core.network').api.getPeers().length);
  }).toBe(1);

  await alicePage.evaluate(() => {
    const network = window.__grid.modules.get('core.network');
    network.api.toggle();
    network.api.openDiagnostics();
  });

  await expect.poll(async () => {
    return alicePage.locator('.gn-peer-item').count();
  }).toBe(1);

  await expect(alicePage.locator('.gn-peer-item')).toContainText('bob-details');
  await expect(alicePage.locator('.gn-peer-item')).toContainText('network-peer-details');
  await expect(alicePage.locator('#gn-peer-details')).toContainText('bob-details');
  await expect(alicePage.locator('#gn-peer-details')).toContainText('network-peer-details');

  await alice.close();
  await bob.close();
});

test('query params can point a client at an explicit network endpoint', async ({ page }) => {
  await page.goto('/?serverHost=localhost&serverPort=312&serverProtocol=ws&instanceId=network-endpoint&profileId=endpoint-client');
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
