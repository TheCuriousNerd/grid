import { _electron as electron } from '@playwright/test';
import { test, expect } from '@playwright/test';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mainJs = path.join(__dirname, '../../electron/main.js');

async function launchElectron({
  attachOnly = false,
  instanceId = 'default',
  profileId = 'default',
} = {}) {
  return electron.launch({
    args: [mainJs],
    env: {
      ...process.env,
      DEV_LOCAL_DATA: 'true',
      GRID_DISABLE_P2P: 'true',
      GRID_ATTACH_ONLY: attachOnly ? 'true' : 'false',
      GRID_SERVER_HOST: 'localhost',
      GRID_SERVER_PORT: '312',
      GRID_INSTANCE_ID: instanceId,
      GRID_PROFILE_ID: profileId,
      npm_lifecycle_event: 'electron',
    }
  });
}

async function waitForNetwork(window) {
  await window.waitForFunction(() => Boolean(window.__grid));
  await window.waitForFunction(() => Boolean(window.__grid?.modules?.get?.('core.network')));
  await window.waitForFunction(() => {
    const network = window.__grid?.modules?.get?.('core.network');
    return network?.api?.getConnectionStatus?.() === 'connected';
  });
}

test('electron app launches and connects to its internal grid server', async () => {
  const electronApp = await launchElectron({
    attachOnly: false,
    instanceId: `electron-internal-${Date.now()}`,
    profileId: 'electron-internal-user'
  });

  try {
    const window = await electronApp.firstWindow();
    await waitForNetwork(window);

    await expect.poll(async () => {
      return window.evaluate(() => window.__grid.modules.get('core.network').api.getConnectionStatus());
    }).toBe('connected');

    const endpoint = await window.evaluate(() => window.__grid.modules.get('core.network').manager.connectionEndpoint);
    expect(endpoint.host).toBe('localhost');
    expect(endpoint.protocol).toBe('ws');
    expect(endpoint.port).toBeGreaterThanOrEqual(312);
  } finally {
    await electronApp.close();
  }
});

test('two attach-only electron clients can ping each other through the shared server', async () => {
  const instanceId = `electron-ping-${Date.now()}`;
  const aliceApp = await launchElectron({
    attachOnly: true,
    instanceId,
    profileId: 'electron-alice'
  });
  const bobApp = await launchElectron({
    attachOnly: true,
    instanceId,
    profileId: 'electron-bob'
  });

  try {
    const alice = await aliceApp.firstWindow();
    const bob = await bobApp.firstWindow();

    await waitForNetwork(alice);
    await waitForNetwork(bob);

    for (const page of [alice, bob]) {
      await page.evaluate(async () => {
        const network = window.__grid.modules.get('core.network');
        await network.api.setDiscoverable(true);
        await network.api.setAllowIncomingConnections(true);
      });
    }

    await expect.poll(async () => {
      return alice.evaluate(() => window.__grid.modules.get('core.network').api.getPeers().length);
    }).toBe(1);

    await expect.poll(async () => {
      return bob.evaluate(() => window.__grid.modules.get('core.network').api.getPeers().length);
    }).toBe(1);

    await bob.evaluate(() => {
      window.__pingEvents = [];
      const network = window.__grid.modules.get('core.network');
      window.__pingHandler = (payload) => {
        window.__pingEvents.push(payload);
      };
      network.api.on('ping', window.__pingHandler);
    });

    const aliceClient = await alice.evaluate(() => ({
      clientId: window.__grid.modules.get('core.network').api.getClientId()
    }));

    const bobPeerViewOfAlice = await bob.evaluate(() => {
      return window.__grid.modules.get('core.network').api.getPeers()[0];
    });

    await alice.evaluate(() => {
      const network = window.__grid.modules.get('core.network');
      const peer = network.api.getPeers()[0];
      network.api.pingPeer(peer.id);
    });

    await expect.poll(async () => {
      return bob.evaluate(() => window.__pingEvents.length);
    }).toBe(1);

    const pingEvents = await bob.evaluate(() => window.__pingEvents);
    expect(pingEvents[0].from).toBe(aliceClient.clientId);
    expect(pingEvents[0].name).toBe(bobPeerViewOfAlice.name);
  } finally {
    await aliceApp.close();
    await bobApp.close();
  }
});
