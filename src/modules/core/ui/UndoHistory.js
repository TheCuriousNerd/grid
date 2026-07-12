/**
 * UndoHistory - command-pattern undo/redo stack for world edits.
 *
 * Entries are { label, undo(), redo() } closures pushed by the code that
 * performs the edit (WorldInteractions). Entries reference entities by id
 * and re-resolve them on apply, so undoing a delete and then undoing a
 * move of that same object still works after the respawn.
 */
const LIMIT = 100;

export class UndoHistory {
    constructor(grid) {
        this.grid = grid;
        this.undoStack = [];
        this.redoStack = [];
    }

    push(entry) {
        this.undoStack.push(entry);
        if (this.undoStack.length > LIMIT) this.undoStack.shift();
        this.redoStack.length = 0; // a new edit invalidates the redo branch
    }

    async undo() {
        const entry = this.undoStack.pop();
        if (!entry) {
            this._notify('Nothing to undo');
            return;
        }
        await entry.undo();
        this.redoStack.push(entry);
        this._notify(`Undid ${entry.label}`);
    }

    async redo() {
        const entry = this.redoStack.pop();
        if (!entry) {
            this._notify('Nothing to redo');
            return;
        }
        await entry.redo();
        this.undoStack.push(entry);
        this._notify(`Redid ${entry.label}`);
    }

    clear() {
        this.undoStack.length = 0;
        this.redoStack.length = 0;
    }

    _notify(text) {
        this.grid.modules.get('core.ui')?.api?.showNotification?.(text, 1800);
    }
}
