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

test('esc main menu includes a profile tab that can update the local display name', async ({ page }) => {
  await waitForGrid(page, { instanceId: 'main-menu-profile', profileId: 'menu-profile-user' });

  const initialProfile = await page.evaluate(() => {
    return window.__grid.modules.get('core.users').api.getCurrentUser();
  });

  await page.keyboard.press('Escape');
  await expect(page.locator('#main-menu')).toHaveClass(/visible/);

  await expect(page.getByRole('button', { name: 'Profile' })).toBeVisible();
  await page.getByRole('button', { name: 'Profile' }).click();

  await expect(page.locator('.mm-section-title')).toHaveText('Profile');
  await expect(page.locator('#profile-name-input')).toHaveValue(initialProfile.name);
  await expect(page.locator('#profile-id-value')).toContainText(initialProfile.id.slice(0, 12));
  await expect(page.locator('#profile-public-key-value')).toContainText(initialProfile.publicKey.slice(0, 12));

  const updatedName = `Pilot ${initialProfile.id.slice(0, 6)}`;
  await page.locator('#profile-name-input').fill(updatedName);
  await page.locator('#profile-save-btn').click();

  await expect.poll(async () => {
    return page.evaluate(() => {
      return window.__grid.modules.get('core.users').api.getCurrentUser().name;
    });
  }).toBe(updatedName);

  const storedProfile = await page.evaluate(() => {
    return window.__grid.modules.get('core.storage').api.get('userProfile');
  });

  expect(storedProfile.name).toBe(updatedName);
});

test('profile updates propagate to connected peers and remote profiles can be viewed', async ({ browser }) => {
  const aliceContext = await browser.newContext();
  const bobContext = await browser.newContext();
  const alicePage = await aliceContext.newPage();
  const bobPage = await bobContext.newPage();

  try {
    await waitForGrid(alicePage, { instanceId: 'main-menu-remote-profile', profileId: 'alice-profile' });
    await waitForGrid(bobPage, { instanceId: 'main-menu-remote-profile', profileId: 'bob-profile' });

    await expect.poll(async () => {
      return alicePage.evaluate(() => window.__grid.modules.get('core.network').api.getPeers().length);
    }).toBe(1);

    await expect.poll(async () => {
      return bobPage.evaluate(() => window.__grid.modules.get('core.network').api.getPeers().length);
    }).toBe(1);

    const aliceProfile = await alicePage.evaluate(() => {
      return window.__grid.modules.get('core.users').api.getCurrentUser();
    });

    const updatedName = `Aurora ${aliceProfile.id.slice(0, 4)}`;
    const updatedColor = '#ff4fd8';

    await alicePage.keyboard.press('Escape');
    await alicePage.getByRole('button', { name: 'Profile' }).click();
    await alicePage.locator('#profile-name-input').fill(updatedName);
    await alicePage.locator('#profile-color-input').fill(updatedColor);
    await alicePage.locator('#profile-save-btn').click();

    await expect.poll(async () => {
      return bobPage.evaluate((publicKey) => {
        const presence = window.__grid.modules.get('core.presence').api.getPresence(publicKey);
        return presence ? { name: presence.name, color: presence.color } : null;
      }, aliceProfile.publicKey);
    }).toEqual({ name: updatedName, color: updatedColor });

    await expect.poll(async () => {
      return bobPage.evaluate((publicKey) => {
        const remoteUsers = window.__grid.modules.get('core.users').api.getRemoteUsers();
        const remoteUser = remoteUsers.find(user => user.publicKey === publicKey);
        return remoteUser ? { name: remoteUser.name, color: remoteUser.color } : null;
      }, aliceProfile.publicKey);
    }).toEqual({ name: updatedName, color: updatedColor });

    await bobPage.keyboard.press('Escape');
    await bobPage.getByRole('button', { name: 'Profile' }).click();

    await expect(bobPage.locator('#remote-profile-list')).toContainText(updatedName);
    await bobPage.getByRole('button', { name: `View ${updatedName}` }).click();

    await expect(bobPage.locator('#remote-profile-name')).toHaveText(updatedName);
    await expect(bobPage.locator('#remote-profile-public-key')).toContainText(aliceProfile.publicKey.slice(0, 12));
    await expect(bobPage.locator('#remote-profile-color')).toHaveText(updatedColor);
  } finally {
    await aliceContext.close();
    await bobContext.close();
  }
});
