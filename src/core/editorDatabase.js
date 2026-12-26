// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Name of the browser database holding the Grid Editor's folders and unsaved
 * text for one profile. Shared so deleting a profile deletes it too.
 */
export const editorDatabaseName = (namespace) => `${namespace}:grid-editor`;
