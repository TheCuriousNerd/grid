/**
 * Grid AI Dev sandbox starter.
 * Ask Codex to replace this starter with the module you want.
 */
export const manifest = {
    id: 'ext.ai-dev-workspace',
    name: 'AI Dev Workspace Module',
    version: '0.1.0',
    description: 'Starter code for the sandboxed AI Dev workspace.'
};

export default {
    onLoad(grid, ctx) {
        this.grid = grid;
        this.ctx = ctx;
        console.log('AI Dev workspace module loaded');
    },

    onUnload() {
        this.grid = null;
        this.ctx = null;
    }
};
