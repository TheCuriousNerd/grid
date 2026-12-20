// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { createHash } from 'node:crypto';

const PROFILE_ID = /^[a-zA-Z0-9-]{8,64}$/;
const PROFILE_SCOPE = /^[a-f0-9]{32}$/;
const PARTITION_TOKEN = /^[a-zA-Z0-9_-]{8,128}$/;

export function normalizeBrowserProfileScope(profileId) {
    if (typeof profileId !== 'string') return null;
    const value = profileId.trim();
    if (!PROFILE_ID.test(value) || value.replaceAll('-', '').length < 8) return null;
    return createHash('sha256')
        .update('grid-browser-profile-v1\0')
        .update(value)
        .digest('hex')
        .slice(0, 32);
}

function checkedScope(scope) {
    if (typeof scope !== 'string' || !PROFILE_SCOPE.test(scope)) {
        throw new TypeError('A valid browser profile scope is required');
    }
    return scope;
}

export function persistentPanelPartition(scope) {
    return `persist:grid-panel-browser-${checkedScope(scope)}`;
}

export function externalBrowserPartition(scope) {
    return `persist:grid-external-browser-${checkedScope(scope)}`;
}

export function incognitoPanelPartition(scope, token) {
    const checkedToken = typeof token === 'string' && PARTITION_TOKEN.test(token) ? token : null;
    if (!checkedToken) throw new TypeError('A valid incognito partition token is required');
    return `grid-panel-browser-incognito-${checkedScope(scope)}-${checkedToken}`;
}

export function incognitoExternalBrowserPartition(scope, token) {
    const checkedToken = typeof token === 'string' && PARTITION_TOKEN.test(token) ? token : null;
    if (!checkedToken) throw new TypeError('A valid incognito partition token is required');
    return `grid-external-browser-incognito-${checkedScope(scope)}-${checkedToken}`;
}
