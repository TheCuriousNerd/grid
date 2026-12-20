// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const TARGET_PICKER_STYLES = `
    .ce-target-picker { display:flex;flex-direction:column;gap:4px;min-width:0; }
    .ce-target-picker-row { display:flex;gap:4px;min-width:0; }
    .ce-target-picker .ce-input, .ce-target-picker .ce-btn { box-sizing:border-box;border:1px solid rgba(255,255,255,.16);border-radius:5px;background:rgba(15,23,42,.7);color:#e2e8f0;padding:6px 8px;font:inherit;font-size:11px; }
    .ce-target-picker .ce-input:focus { outline:2px solid rgba(129,140,248,.5); }
    .ce-target-picker :disabled { opacity:.5;cursor:not-allowed; }
    .ce-target-picker-row .ce-input { flex:1;min-width:0;width:0; }
    .ce-target-picker-toggle { flex:0 0 28px;cursor:pointer; }
    .ce-target-picker-options { display:flex;flex-direction:column;max-height:180px;overflow:auto;border:1px solid rgba(129,140,248,.45);border-radius:6px;background:#111827;padding:3px; }
    .ce-target-picker-options[hidden] { display:none; }
    .ce-target-picker-option { padding:7px 8px;cursor:pointer;overflow-wrap:anywhere;color:#cbd5e1;font-size:11px;border-radius:3px; }
    .ce-target-picker-option:hover, .ce-target-picker-option[aria-selected="true"] { background:#373b70;color:#fff; }
    .ce-target-picker-empty { padding:8px;color:#94a3b8;font-size:11px; }
`;

let nextPickerId = 0;

/**
 * Search labels while committing stable IDs only after an explicit choice.
 * allowCustom can be a predicate for IDs whose eligibility depends on live records.
 */
export function buildTargetPicker({
    value = '', options, onChange, label, placeholder = 'Search by name or paste an ID…',
    disabled = false, allowCustom = false, customLabel = 'Use ID'
}) {
    const root = document.createElement('span');
    root.className = 'ce-target-picker';
    const row = document.createElement('span');
    row.className = 'ce-target-picker-row';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'ce-input';
    input.placeholder = placeholder;
    input.disabled = disabled;
    input.autocomplete = 'off';
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-label', label);
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-haspopup', 'listbox');
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'ce-btn ce-target-picker-toggle';
    toggle.textContent = '▾';
    toggle.disabled = disabled;
    toggle.setAttribute('aria-label', `Browse ${label.toLowerCase()}`);
    const list = document.createElement('span');
    list.className = 'ce-target-picker-options';
    list.id = `ce-target-picker-${++nextPickerId}`;
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', label);
    input.setAttribute('aria-controls', list.id);
    toggle.setAttribute('aria-controls', list.id);
    row.append(input, toggle);
    root.append(row, list);

    let selected = String(value || '');
    let opened = false;
    let matches = [];
    let active = -1;
    const entries = () => {
        const available = typeof options === 'function' ? options() : options;
        return selected && !available.some((entry) => entry.value === selected)
            ? [...available, { value: selected, label: `${selected} (missing)` }]
            : available;
    };
    const selectedLabel = () => entries().find((entry) => entry.value === selected)?.label
        || (selected ? `${selected} (missing)` : '');
    const editable = () => !input.disabled && !disabled;
    const canUseCustom = (next) => typeof allowCustom === 'function' ? allowCustom(next) : allowCustom;
    const restore = () => {
        input.value = selectedLabel();
        input.title = entries().find((entry) => entry.value === selected)?.title ?? selected;
    };
    const close = () => {
        opened = false;
        list.hidden = true;
        input.setAttribute('aria-expanded', 'false');
        input.setAttribute('aria-activedescendant', '');
        toggle.setAttribute('aria-expanded', 'false');
        restore();
    };
    const choose = (entry) => {
        if (!editable() || !entry) return;
        if (entry.custom && !canUseCustom(entry.value)) { close(); return; }
        const changed = selected !== entry.value;
        selected = entry.value;
        close();
        if (changed) onChange(selected);
    };
    const highlight = () => {
        [...list.children].forEach((child, index) => {
            child.setAttribute('aria-selected', String(index === active));
        });
        const option = list.children[active];
        input.setAttribute('aria-activedescendant', option?.id || '');
        option?.scrollIntoView?.({ block: 'nearest' });
    };
    const render = (query = '') => {
        const needle = query.trim().toLocaleLowerCase();
        const available = entries();
        matches = available.filter((entry) =>
            `${entry.label} ${entry.value}`.toLocaleLowerCase().includes(needle));
        if (query.trim() && canUseCustom(query.trim()) && !available.some((entry) => entry.value === query.trim())) {
            matches.push({ value: query.trim(), label: `${customLabel}: ${query.trim()}`, custom: true });
        }
        list.replaceChildren();
        active = -1;
        for (const [index, entry] of matches.entries()) {
            const option = document.createElement('span');
            option.id = `${list.id}-${index}`;
            option.className = 'ce-target-picker-option';
            option.setAttribute('role', 'option');
            option.textContent = entry.label;
            option.title = entry.title ?? entry.value;
            option.addEventListener('mousedown', (event) => event.preventDefault());
            option.addEventListener('click', () => choose(entry));
            list.appendChild(option);
        }
        if (!matches.length) {
            const empty = document.createElement('span');
            empty.className = 'ce-target-picker-empty';
            empty.textContent = 'No matching targets';
            list.appendChild(empty);
        }
        highlight();
    };
    const open = (query = '') => {
        if (!editable()) return;
        opened = true;
        list.hidden = false;
        input.setAttribute('aria-expanded', 'true');
        toggle.setAttribute('aria-expanded', 'true');
        render(query);
    };
    input.addEventListener('focus', () => {
        open();
        input.select?.();
    });
    input.addEventListener('click', () => { if (!opened) open(); });
    input.addEventListener('input', () => open(input.value));
    input.addEventListener('keydown', (event) => {
        event.stopPropagation();
        if (!editable()) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            close();
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (!opened) open();
            if (!matches.length) return;
            active = active < 0 ? (event.key === 'ArrowDown' ? 0 : matches.length - 1)
                : (active + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
            highlight();
        } else if (event.key === 'Enter' && opened) {
            event.preventDefault();
            choose(matches[active] || matches.find((entry) => !entry.custom && entry.value === input.value.trim())
                || (matches.filter((entry) => !entry.custom).length === 1
                    ? matches.find((entry) => !entry.custom) : null));
        } else if (event.key === 'Tab') close();
    });
    toggle.addEventListener('mousedown', (event) => event.preventDefault());
    toggle.addEventListener('click', () => {
        if (!editable()) return;
        if (opened) close();
        else {
            input.focus?.();
            open();
            input.select?.();
        }
    });
    root.addEventListener('focusout', (event) => {
        if (!root.contains?.(event.relatedTarget)) close();
    });
    close();
    return {
        root, input,
        get value() { return selected; },
        setValue(next) { selected = String(next || ''); close(); }
    };
}
