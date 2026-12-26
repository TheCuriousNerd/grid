// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { setGridIcon } from '../ui/icons/GridIcon.js';

// How a list is sorted and shown is set now and then, not while working, so
// the Inventory tabs keep it behind one button and give search the room.
export function makeListMenuButton(grid, getItems) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ginv-btn ginv-list-menu';
    setGridIcon(button, 'more', { size: 17 });
    button.title = 'Sort and view options';
    button.setAttribute('aria-label', 'Sort and view options');
    button.setAttribute('aria-haspopup', 'menu');
    button.addEventListener('click', () => {
        const rect = button.getBoundingClientRect();
        grid.modules.get('core.ui')?.api?.showContextMenu?.(
            rect.left, rect.bottom + 4, getItems());
    });
    return button;
}

// An unticked row still reserves the tick's width, so labels line up.
const tick = (on) => on ? 'grid:check' : '\u00a0';

export function listViewMenuItems({ sorts, sortBy, descending, view, setSort, setDescending, setView }) {
    const choice = (label, checked, action) => ({
        label, checked, role: 'menuitemradio', icon: tick(checked), action
    });
    return [
        { header: 'Sort by' },
        ...sorts.map(([value, label]) =>
            choice(label, sortBy === value, () => setSort(value))),
        {
            label: 'Reverse order',
            checked: descending,
            role: 'menuitemcheckbox',
            icon: tick(descending),
            action: () => setDescending(!descending)
        },
        { separator: true },
        { header: 'View' },
        choice('Grid', view === 'grid', () => setView('grid')),
        choice('List', view !== 'grid', () => setView('list'))
    ];
}
