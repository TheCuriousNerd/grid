// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

import {
    GRID_ICON_GROUPS,
    GRID_ICON_NAMES,
    listGridIconGroups
} from '../src/modules/core/ui/icons/IconManifest.js';
import { GRID_ICON_NODES } from '../src/modules/core/ui/icons/icons.generated.js';
import {
    appendIconLabel,
    createGridIcon,
    gridIconName,
    hasGridIcon,
    iconToken,
    isGridIconToken,
    renderIconValue
} from '../src/modules/core/ui/icons/GridIcon.js';

class FakeElement {
    constructor(tagName, ownerDocument) {
        this.tagName = tagName.toUpperCase();
        this.ownerDocument = ownerDocument;
        this.attributes = new Map();
        this.children = [];
        this.dataset = {};
        this.style = {};
        this.className = '';
        this.classList = {
            add: (...names) => {
                const values = new Set(this.className.split(/\s+/).filter(Boolean));
                names.forEach((name) => values.add(name));
                this.className = [...values].join(' ');
            },
            toggle: (name, force) => {
                const values = new Set(this.className.split(/\s+/).filter(Boolean));
                const enabled = force === undefined ? !values.has(name) : !!force;
                if (enabled) values.add(name);
                else values.delete(name);
                this.className = [...values].join(' ');
                return enabled;
            },
            contains: (name) => this.className.split(/\s+/).includes(name)
        };
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    getAttribute(name) {
        return this.attributes.get(name) ?? null;
    }

    appendChild(child) {
        this.children.push(child);
        return child;
    }

    replaceChildren(...children) {
        this.children = [...children];
        this.textContent = '';
    }

    append(...children) {
        this.children.push(...children);
    }
}

function createFakeDocument() {
    const document = {
        head: null,
        createElement(tagName) {
            return new FakeElement(tagName, document);
        },
        createElementNS(_namespace, tagName) {
            return new FakeElement(tagName, document);
        },
        getElementById() {
            return null;
        }
    };
    document.head = document.createElement('head');
    return document;
}

test('the semantic catalog and generated icon data stay complete', async () => {
    assert.ok(GRID_ICON_NAMES.length >= 120, 'the core catalog remains broad enough for Grid UI');
    assert.deepEqual(Object.keys(GRID_ICON_NODES).sort(), [...GRID_ICON_NAMES].sort());

    const files = (await readdir(new URL('../public/icons/grid/', import.meta.url)))
        .filter((name) => name.endsWith('.svg'))
        .sort();
    assert.deepEqual(files, GRID_ICON_NAMES.map((name) => `${name}.svg`).sort());

    const sample = await readFile(new URL('../public/icons/grid/settings.svg', import.meta.url), 'utf8');
    assert.match(sample, /viewBox="0 0 24 24"/);
    assert.match(sample, /stroke="currentColor"/);
    assert.doesNotMatch(sample, /<script/i);

    const license = await readFile(new URL('../public/icons/grid/LICENSE.txt', import.meta.url), 'utf8');
    assert.match(license, /Copyright \(c\) 2020-2026 Paweł Kuna/);
    assert.match(license, /Permission is hereby granted, free of charge/);
    assert.match(license, /THE SOFTWARE IS PROVIDED "AS IS"/);
});

test('catalog groups list every icon exactly once, including unsorted new names', () => {
    const declared = GRID_ICON_GROUPS.flatMap((group) => group.names);
    assert.deepEqual(
        declared.filter((name) => !GRID_ICON_NAMES.includes(name)),
        [],
        'a group may not reference an icon the manifest does not define'
    );
    assert.deepEqual(
        declared.filter((name, index) => declared.indexOf(name) !== index),
        [],
        'an icon belongs to one group'
    );

    const groups = listGridIconGroups();
    assert.deepEqual(
        groups.flatMap((group) => group.names).sort(),
        [...GRID_ICON_NAMES].sort(),
        'the displayed catalog covers the whole manifest'
    );
    assert.deepEqual(groups.filter((group) => group.id === 'other'), []);
    for (const group of groups) {
        assert.ok(group.title, `group '${group.id}' needs a title`);
        assert.ok(group.description, `group '${group.id}' needs a description`);
    }

    // An icon nobody sorted into a section still reaches the reference, so a
    // new manifest entry can never quietly go missing from the catalog.
    const partial = listGridIconGroups([
        { id: 'sample', title: 'Sample', description: 'A partial section.', names: ['settings', 'nope'] }
    ]);
    assert.deepEqual(partial[0].names, ['settings']);
    assert.equal(partial[1].id, 'other');
    assert.deepEqual(
        [...partial[0].names, ...partial[1].names].sort(),
        [...GRID_ICON_NAMES].sort()
    );
});

test('icon-only rendering centers known icons and clears the marker for text fallbacks', () => {
    const document = createFakeDocument();
    const button = document.createElement('button');

    renderIconValue(button, 'grid:settings');
    assert.equal(button.classList.contains('has-grid-icon'), true);
    assert.equal(button.children[0].dataset.icon, 'settings');

    renderIconValue(button, 'grid:not-an-icon');
    assert.equal(button.classList.contains('has-grid-icon'), false);
    assert.equal(button.textContent, 'grid:not-an-icon');
});

test('icon layout helpers preserve the hidden state of controls and labels', () => {
    const document = createFakeDocument();
    const button = document.createElement('button');
    button.hidden = true;
    renderIconValue(button, 'grid:settings');

    const label = document.createElement('span');
    label.className = 'status-chip';
    label.hidden = true;
    appendIconLabel(label, 'lock', 'Private');

    assert.equal(button.classList.contains('has-grid-icon'), true);
    assert.equal(label.classList.contains('status-chip'), true);
    assert.equal(label.classList.contains('grid-icon-label'), true);
    assert.equal(label.style.display, undefined,
        'the helper must not override [hidden] with an inline display value');

    const styles = document.head.children[0].textContent;
    assert.match(styles, /\.grid-icon-label\[hidden\]/);
    assert.match(styles, /button\.has-grid-icon\[hidden\]/);
});

test('semantic tokens reject unknown names and round-trip known names', () => {
    for (const name of ['constructor', 'toString', 'hasOwnProperty']) {
        assert.equal(hasGridIcon(name), false);
        assert.equal(gridIconName(`grid:${name}`), null);
        assert.throws(() => iconToken(name), /Unknown Grid icon/);
    }
    assert.equal(hasGridIcon('settings'), true);
    assert.equal(iconToken('settings'), 'grid:settings');
    assert.equal(gridIconName('grid:settings'), 'settings');
    assert.equal(isGridIconToken('grid:settings'), true);
    assert.equal(isGridIconToken('settings'), false);
    assert.throws(() => iconToken('missingIcon'), /Unknown Grid icon/);
});

test('icons render consistent accessible rounded monoline SVG', () => {
    const document = createFakeDocument();
    const icon = createGridIcon('settings', {
        document,
        size: 18,
        strokeWidth: 2,
        tone: 'accent',
        label: 'Settings'
    });

    assert.equal(icon.tagName, 'SVG');
    assert.equal(icon.getAttribute('viewBox'), '0 0 24 24');
    assert.equal(icon.getAttribute('width'), '18');
    assert.equal(icon.getAttribute('height'), '18');
    assert.equal(icon.getAttribute('fill'), 'none');
    assert.equal(icon.getAttribute('stroke'), 'currentColor');
    assert.equal(icon.getAttribute('stroke-width'), '2');
    assert.equal(icon.getAttribute('stroke-linecap'), 'round');
    assert.equal(icon.getAttribute('stroke-linejoin'), 'round');
    assert.equal(icon.getAttribute('role'), 'img');
    assert.equal(icon.getAttribute('aria-label'), 'Settings');
    assert.equal(icon.dataset.icon, 'settings');
    assert.equal(icon.dataset.tone, 'accent');
    assert.ok(icon.children.length > 0);

    const decorative = createGridIcon('close', { document });
    assert.equal(decorative.getAttribute('aria-hidden'), 'true');
    assert.equal(decorative.getAttribute('role'), null);
});
