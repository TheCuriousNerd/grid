// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { checkRevision } from './RegistryTrust.js';

// One public snapshot per browser origin, shared across profiles and windows.
// Serialize the comparison and replacement so a slow refresh cannot roll back
// another window's newer revision. Never persist an unverified response.
export function registrySnapshot(next) {
    return new Promise((resolve, reject) => {
        if (!globalThis.indexedDB) throw new Error('Registry verification requires IndexedDB');
        const open = indexedDB.open('grid-official-registry', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('catalog');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction('catalog', next ? 'readwrite' : 'readonly');
            db.close();
            const store = tx.objectStore('catalog');
            const get = store.get('official');
            tx.oncomplete = () => resolve(next || get.result);
            tx.onabort = () => reject(tx.error || new Error('Registry cache unavailable'));
            get.onsuccess = () => {
                if (!next) return;
                try {
                    checkRevision(get.result, next);
                    store.put(next, 'official');
                } catch (error) {
                    reject(error);
                    tx.abort();
                }
            };
        };
    });
}
