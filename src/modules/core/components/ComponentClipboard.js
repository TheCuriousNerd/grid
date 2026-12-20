// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { cloneJSON } from './ComponentRegistry.js';

export const COMPONENT_CLIPBOARD_KIND = 'grid/component';
export const COMPONENT_CLIPBOARD_VERSION = 1;

let inAppClipboard = null;

function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Wrap one component in a versioned envelope so plain system-clipboard JSON
 * cannot be mistaken for arbitrary component configuration.
 */
export function createComponentClipboardPayload(component) {
    if (!isRecord(component)) throw new Error('Only a component record can be copied.');
    const copied = cloneJSON(component, null);
    if (!isRecord(copied)) throw new Error('The component could not be serialized.');
    return {
        kind: COMPONENT_CLIPBOARD_KIND,
        version: COMPONENT_CLIPBOARD_VERSION,
        component: copied
    };
}

export function parseComponentClipboardPayload(value) {
    let payload = value;
    if (typeof payload === 'string') {
        try {
            payload = JSON.parse(payload);
        } catch {
            throw new Error('The clipboard does not contain valid Grid component JSON.');
        }
    }
    if (!isRecord(payload)
        || payload.kind !== COMPONENT_CLIPBOARD_KIND
        || payload.version !== COMPONENT_CLIPBOARD_VERSION
        || !isRecord(payload.component)) {
        throw new Error('The clipboard does not contain a supported Grid component.');
    }
    return createComponentClipboardPayload(payload.component);
}

/**
 * The in-app copy is authoritative. System clipboard access is optional and
 * permission-gated, so editors must still be able to paste when it is denied.
 */
export function storeComponentClipboard(component) {
    inAppClipboard = createComponentClipboardPayload(component);
    return parseComponentClipboardPayload(inAppClipboard);
}

export function readComponentClipboard() {
    return inAppClipboard ? parseComponentClipboardPayload(inAppClipboard) : null;
}

export function clearComponentClipboard() {
    inAppClipboard = null;
}
