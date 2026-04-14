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

test('friends window starts hidden by default', async ({ page }) => {
  await waitForGrid(page, { instanceId: 'friends-default-hidden', profileId: 'friends-default-user' });

  const state = await page.evaluate(() => {
    const friends = window.__grid.modules.get('core.ui').friendsList;
    return {
      exists: Boolean(friends?.container),
      display: friends?.container?.style?.display || null,
    };
  });

  expect(state.exists).toBe(true);
  expect(state.display).toBe('none');
});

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
  await expect(alicePage.locator('.gn-peer-item')).toContainText('Latency');
  await expect(alicePage.locator('#gn-peer-details')).toContainText('bob-details');
  await expect(alicePage.locator('#gn-peer-details')).toContainText('network-peer-details');
  await expect(alicePage.locator('#gn-peer-details')).toContainText('Latency');

  await alice.close();
  await bob.close();
});

test('network panel and diagnostics become scrollable for large peer lists', async ({ browser }) => {
  const contexts = await Promise.all([
    browser.newContext(),
    browser.newContext(),
    browser.newContext(),
    browser.newContext(),
    browser.newContext(),
    browser.newContext(),
  ]);
  const pages = await Promise.all(contexts.map(ctx => ctx.newPage()));

  const identities = [
    'scroll-host',
    'scroll-a',
    'scroll-b',
    'scroll-c',
    'scroll-d',
    'scroll-e'
  ];

  for (let i = 0; i < pages.length; i++) {
    await waitForGrid(pages[i], { instanceId: 'network-scroll', profileId: identities[i] });
  }

  const hostPage = pages[0];
  await expect.poll(async () => {
    return hostPage.evaluate(() => window.__grid.modules.get('core.network').api.getPeers().length);
  }).toBe(5);

  await hostPage.evaluate(() => {
    const network = window.__grid.modules.get('core.network');
    network.api.toggle();
    network.api.openDiagnostics();
  });

  const styles = await hostPage.evaluate(() => {
    const panel = document.querySelector('#network-panel');
    const panelContent = document.querySelector('#network-panel .gn-content');
    const diagnostics = document.querySelector('.gn-d-panel');
    return {
      panelOverflowY: panelContent ? getComputedStyle(panelContent).overflowY : null,
      panelMaxHeight: panel ? getComputedStyle(panel).maxHeight : null,
      diagnosticsOverflowY: diagnostics ? getComputedStyle(diagnostics).overflowY : null,
      diagnosticsMaxHeight: diagnostics ? getComputedStyle(diagnostics).maxHeight : null,
    };
  });

  expect(styles.panelOverflowY).toBe('auto');
  expect(styles.diagnosticsOverflowY).toBe('auto');
  expect(styles.panelMaxHeight).not.toBe('none');
  expect(styles.diagnosticsMaxHeight).not.toBe('none');

  await Promise.all(contexts.map(ctx => ctx.close()));
});

test('diagnostics modal scrolls above the network page when opened from the main menu', async ({ browser }) => {
  const contexts = await Promise.all([
    browser.newContext(),
    browser.newContext(),
    browser.newContext(),
    browser.newContext(),
    browser.newContext(),
    browser.newContext(),
    browser.newContext(),
    browser.newContext(),
  ]);
  const pages = await Promise.all(contexts.map(ctx => ctx.newPage()));

  const identities = [
    'menu-scroll-host',
    'menu-scroll-a',
    'menu-scroll-b',
    'menu-scroll-c',
    'menu-scroll-d',
    'menu-scroll-e',
    'menu-scroll-f',
    'menu-scroll-g'
  ];

  for (let i = 0; i < pages.length; i++) {
    await waitForGrid(pages[i], { instanceId: 'network-menu-scroll', profileId: identities[i] });
  }

  const hostPage = pages[0];
  await expect.poll(async () => {
    return hostPage.evaluate(() => window.__grid.modules.get('core.network').api.getPeers().length);
  }).toBe(7);

  await hostPage.evaluate(() => {
    const ui = window.__grid.modules.get('core.ui');
    ui.mainMenu.activeTab = 'network';
    ui.mainMenu.toggle();
  });

  await hostPage.locator('#mm-network-diagnostics').click();

  const layers = await hostPage.evaluate(() => {
    const menu = document.querySelector('#main-menu');
    const modal = document.querySelector('.gn-diagnostics');
    return {
      menuZIndex: menu ? getComputedStyle(menu).zIndex : null,
      modalZIndex: modal ? getComputedStyle(modal).zIndex : null,
    };
  });

  expect(Number(layers.modalZIndex)).toBeGreaterThan(Number(layers.menuZIndex));

  await hostPage.evaluate(() => {
    const modal = document.querySelector('.gn-d-panel');
    const menu = document.querySelector('.mm-content');
    modal.scrollTop = 0;
    menu.scrollTop = 0;
  });

  await hostPage.locator('.gn-d-panel').hover();
  await hostPage.mouse.wheel(0, 1200);

  await expect.poll(async () => {
    return hostPage.evaluate(() => {
      const modal = document.querySelector('.gn-d-panel');
      return modal ? modal.scrollTop : -1;
    });
  }).toBeGreaterThan(0);

  const scrollState = await hostPage.evaluate(() => {
    const modalWrapper = document.querySelector('.gn-diagnostics');
    const modal = document.querySelector('.gn-d-panel');
    const menu = document.querySelector('.mm-content');
    return {
      wrapperOverflowY: modalWrapper ? getComputedStyle(modalWrapper).overflowY : null,
      wrapperScrollTop: modalWrapper?.scrollTop ?? null,
      modalScrollTop: modal?.scrollTop ?? null,
      menuScrollTop: menu?.scrollTop ?? null,
    };
  });

  expect(scrollState.wrapperOverflowY).toBe('hidden');
  expect(scrollState.wrapperScrollTop).toBe(0);
  expect(scrollState.menuScrollTop).toBe(0);
  expect(scrollState.modalScrollTop).toBeGreaterThan(0);

  await Promise.all(contexts.map(ctx => ctx.close()));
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
