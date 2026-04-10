import { test, expect } from '@playwright/test';

async function waitForGrid(page, params = {}) {
    const query = new URLSearchParams(params).toString();
    await page.goto('/' + (query ? '?' + query : ''));
    await page.waitForFunction(() => Boolean(window.__grid));
    await page.waitForFunction(() => {
        const network = window.__grid?.modules?.get?.('core.network');
        return network?.api?.getConnectionStatus?.() === 'connected';
    });
}

test('two profiles on the same server have isolated storage', async ({ browser }) => {
    // Both Alice and Bob connect to the same default server but have different profiles
    const aliceContext = await browser.newContext();
    const bobContext = await browser.newContext();

    const alicePage = await aliceContext.newPage();
    const bobPage = await bobContext.newPage();

    // Use explicit profileIds
    await waitForGrid(alicePage, { instanceId: 'isolation', profileId: 'alice' });
    await waitForGrid(bobPage, { instanceId: 'isolation', profileId: 'bob' });

    // Set a value in Alice's storage
    await alicePage.evaluate(() => {
        const storage = window.__grid.modules.get('core.storage');
        storage.api.set('secret', 'alice-only');
    });

    // Verify Bob doesn't see it (localStorage isolation via namespace)
    const bobValue = await bobPage.evaluate(() => {
        const storage = window.__grid.modules.get('core.storage');
        return storage.api.get('secret');
    });

    expect(bobValue).toBeNull();

    // Verify file isolation (they should hit different directory roots on the same server)
    await alicePage.evaluate(async () => {
        const storage = window.__grid.modules.get('core.storage');
        await storage.api.saveFile('profile_check.json', { owner: 'alice' });
    });

    const bobFile = await bobPage.evaluate(async () => {
        const storage = window.__grid.modules.get('core.storage');
        return await storage.api.readFile('profile_check.json');
    });

    expect(bobFile).toBeNull();

    await aliceContext.close();
    await bobContext.close();
});

test('storage identity exposes instance and profile ids', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();

    await waitForGrid(page, { instanceId: 'primary', profileId: 'tester' });

    const identity = await page.evaluate(() => {
        return window.__grid.modules.get('core.storage').api.getIdentity();
    });

    expect(identity).toEqual({
        instanceId: 'primary',
        profileId: 'tester',
        namespace: 'grid:primary:tester'
    });

    await context.close();
});
