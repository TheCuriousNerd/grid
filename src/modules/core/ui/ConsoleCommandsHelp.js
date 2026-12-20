// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Resolve the console live: command owners and the console itself can reload.
export function buildConsoleCommandsPage(grid) {
    const content = document.createElement('div');
    const intro = document.createElement('p');
    intro.textContent = 'All currently registered commands, including installed modules. Open the Console with `, type a command, and press Enter. Use help <command> for details. [Brackets] mark optional arguments; <angle brackets> mark values you supply. Browsing this page does not run commands.';
    const search = document.createElement('input');
    search.type = 'search'; search.placeholder = 'Filter commands, aliases, or usage…';
    search.setAttribute('aria-label', 'Filter console commands');
    search.style.cssText = 'box-sizing:border-box;width:100%;padding:8px;color:inherit;background:transparent;border:1px solid #555568;border-radius:6px';
    const status = document.createElement('p'); status.setAttribute('role', 'status');
    const results = document.createElement('div');
    content.append(intro, search, status, results);
    let disposed = false;
    const render = () => {
        if (disposed) return;
        const api = grid.modules.get('core.console')?.api;
        const commands = api?.listCommands?.() || [];
        const query = search.value.trim().toLowerCase();
        const matches = commands.filter(command =>
            [command.name, command.help, command.usage, command.category, command.owner,
                ...command.aliases, ...command.examples].join(' ').toLowerCase().includes(query));
        results.replaceChildren();
        status.textContent = !api?.listCommands ? 'The console command list is unavailable.'
            : `${matches.length} of ${commands.length} commands`;
        if (!matches.length) {
            const empty = document.createElement('p');
            empty.textContent = query ? 'No commands match this filter.' : 'No commands are registered.';
            results.append(empty);
        }
        let category = null;
        for (const command of matches) {
            if (command.category !== category) {
                category = command.category;
                const heading = document.createElement('h3'); heading.textContent = category;
                results.append(heading);
            }
            const entry = document.createElement('section');
            const title = document.createElement('h4');
            const name = document.createElement('code'); name.textContent = command.name;
            title.append(name);
            const description = document.createElement('p'); description.textContent = command.help;
            const usage = document.createElement('pre'); usage.textContent = command.usage;
            usage.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere';
            entry.append(title, description, usage);
            if (command.aliases.length) {
                const aliases = document.createElement('p');
                aliases.textContent = `Aliases: ${command.aliases.join(', ')}`; entry.append(aliases);
            }
            if (command.examples.length) {
                const label = document.createElement('p'); label.textContent = 'Examples';
                const examples = document.createElement('pre'); examples.textContent = command.examples.join('\n');
                examples.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere';
                entry.append(label, examples);
            }
            results.append(entry);
        }
    };
    search.addEventListener('input', render);
    const events = ['console:commands-changed', 'module:loaded', 'module:unloaded'];
    for (const event of events) grid.modules.on?.(event, render);
    render();
    return { content, dispose() {
        disposed = true;
        search.removeEventListener('input', render);
        for (const event of events) grid.modules.off?.(event, render);
    } };
}
