// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// ProfileTransport over the in-browser LocalGridStore, used when no Grid
// server is reachable (static host, saved single-file build). Matches
// HttpProfileTransport's contract: load() resolves null for a missing file,
// save/list/delete throw on failure so ProfileManager's error handling fires.
//
// loadAppSettings/saveAppSettings are deliberately absent: ProfileManager
// checks for them by type, and machine-wide settings (Mobile access, the
// self-update GitHub token, local HTTPS) are properties of a Node server this
// deployment does not have — omitting the methods hides those gate switches.
export class LocalProfileTransport {
    constructor(store) {
        this.store = store;
    }

    async load(filename) {
        const result = await this.store.readDocumentResult(filename);
        if (!result.ok) throw new Error('Profile storage is unavailable');
        return result.content;
    }

    async save(filename, content) {
        const result = await this.store.saveDocument(filename, content);
        if (result?.error) throw new Error(result.error);
        return result;
    }

    async listFiles() {
        const files = await this.store.listDocuments();
        if (!Array.isArray(files)) throw new Error('Profile storage returned an invalid file list');
        return files;
    }

    async deleteFile(filename) {
        const result = await this.store.deleteDocument(filename);
        if (result?.error) throw new Error(result.error);
        return result;
    }
}
