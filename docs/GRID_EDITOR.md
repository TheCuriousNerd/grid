# Grid Editor and Trash

Current behavior. Sources: `src/modules/core/ui/editor/`,
`src/modules/core/storage/TrashManager.js`, `src/modules/core/ui/TrashWindow.js`
and `electron/folder-access.js`.

## Workspaces

A workspace is a tab at the top of an editor window. There are two kinds:

| | Kept in Grid | Folder |
| --- | --- | --- |
| Files | Profile storage | Real files on this computer |
| Saving | By itself | Only on Save or Save All |
| Limit | 1 MiB each, 2 MiB together (Drafts not counted) | 5 MB per text file |

`GridEditor` owns the list and the windows, `WorkspaceStore` what is stored,
`EditorSession` the open files and text, `EditorWindow` the DOM. A session has at
most one window. An extra window's workspaces return to the main one when it closes.

- Drafts is the first workspace and still uses the `grid-editor.v1` record, so an
  older Grid can read it.
- Folder handles and unsaved folder text live in the per-profile IndexedDB
  database named by `src/core/editorDatabase.js`. Deleting a profile deletes it.
- Closing a workspace, tab or window keeps unsaved text without asking.
- Workspaces are never shared, synchronized, or included in saves and backups.
- Opening a folder or file never runs it.

## Folders

`FolderFiles` uses the browser's File System Access API in both the desktop app
and Chrome or Edge. Other browsers keep Open Folder disabled.

- A save compares the file with the version that was opened. A file changed or
  deleted elsewhere is never overwritten without an answer.
- Byte order marks and line endings are kept. Mixed line endings are changed only
  after a choice. Text that is not UTF-8 opens read-only.
- `.git` is hidden. `node_modules` and similar folders are listed but not searched.
- Folders cannot be renamed, because browsers offer no single step for it.
- Browsers do not show symbolic links. They are left alone when a folder moves to Trash.
- Folder lists belong to an address. Grid on a port other than 312 has its own list.

### Permission in the desktop app

`registerFolderAccess` asks once per folder until Grid quits, with a native
dialog. It refuses a whole drive on Windows, the home folder as a whole, system
folders and Grid's own data. All other permissions are granted as they were without the handler.
**Cyberdeck → Settings → UI → General → Grid Editor** can stop the question. Turning it off
needs a second native confirmation, so code in the page cannot do it alone.
Chromium remembers a refusal until the page reloads.

Folder permission belongs to the page. An installed module can use a folder
handle that the page may already use. The native question limits which folders
that can be; it does not separate modules from each other.

## Trash

`core.storage.api.trash` keeps deleted Inventory items, prefabs, world saves,
layers, drafts, workspaces and folder files for 30 days. It is separate from the
computer's Trash.

- `discard(entry, remove)` stores and checks a full copy before calling `remove`.
  `remove` must throw or return `false` only if the original is still there, and
  may only succeed once its own save has. It must also compare the live item with
  the copy, because the item can change while it is copied.
- `restore(id)` calls `restoreTrashItem(item, payload)` on the owning module's
  API. A name in use gets “(restored)”. Another Grid window cannot restore the
  same item at the same time.
- File contents named by Trash count as used, so they are not cleaned up. If
  Trash cannot be read, cleanup stops.
- Trash shows the local deletion date and time. Use **Preview** on a Grid Editor draft to read its text without restoring it.
- Trash is local to the profile and is never offered to other people.
- Folders over 500 MB or 5,000 items are refused.
- Files put back into a folder get the computer's default permissions. A script
  may need to be made executable again.
- **Delete Local Copy…** and Empty Trash delete permanently.
