// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Install Player Stats first, then this separate dependent external module.
export const manifest = {
    id: 'ext.stat-training', name: 'Stat Training', version: '0.1.0',
    dependencies: ['ext.player-stats', 'core.console', 'core.users']
};
export default {
    onLoad(grid, ctx) {
        // Resolve the dependency each time: it may have been hot reloaded.
        ctx.use(grid.modules.get('core.console').api.registerCommand('train', async () => {
            const stats = grid.modules.get('ext.player-stats')?.api;
            const player = grid.modules.get('core.users')?.api?.getCurrentUser()?.publicKey;
            try {
                await stats.adjust(player, 'health', -10);
                grid.modules.get('core.console')?.api?.log('Training cost: 10 health');
            } catch (error) {
                grid.modules.get('core.console')?.api?.log(`Training refused: ${error.message}`);
            }
        }, 'Owner/admin training demonstration: subtract 10 health from yourself', { owner: manifest.id }));
        grid.modules.on('ext.player-stats:changed', ({ snapshot }) => {
            // Read-only consumers may inspect health without mutation authority.
            this.health = snapshot.players[playerKey(grid)]?.values.health;
        });
    }
};
function playerKey(grid) { return grid.modules.get('core.users')?.api?.getCurrentUser()?.publicKey; }
