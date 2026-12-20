// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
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
        this.busy = false;
        this.mutating = false;
    }

    push(entry) {
        this.undoStack.push(entry);
        if (this.undoStack.length > LIMIT) this.undoStack.shift();
        this.redoStack.length = 0; // a new edit invalidates the redo branch
    }

    async runMutation(work) {
        if (this.busy || this.mutating) throw new Error('A world edit or history operation is already in progress; retry after it finishes');
        this.mutating = true;
        try { return await work(); }
        finally { this.mutating = false; }
    }

    async undo() {
        if (this.busy || this.mutating) return false;
        const entry = this.undoStack.pop();
        if (!entry) {
            this._notify('Nothing to undo');
            return false;
        }
        this.busy = true;
        try {
            await entry.undo();
        } catch (error) {
            // A revision-aware command may reject because another edit landed
            // after it was recorded. Put the command back exactly where it was
            // so a failed asynchronous undo never silently destroys history.
            this.undoStack.push(entry);
            this._notify(`Could not undo ${entry.label}: ${error?.message || error}`);
            console.warn(`[UndoHistory] Could not undo ${entry.label}:`, error);
            return false;
        } finally { this.busy = false; }
        this.redoStack.push(entry);
        this._notify(`Undid ${entry.label}`);
        return true;
    }

    async redo() {
        if (this.busy || this.mutating) return false;
        const entry = this.redoStack.pop();
        if (!entry) {
            this._notify('Nothing to redo');
            return false;
        }
        this.busy = true;
        try {
            await entry.redo();
        } catch (error) {
            this.redoStack.push(entry);
            this._notify(`Could not redo ${entry.label}: ${error?.message || error}`);
            console.warn(`[UndoHistory] Could not redo ${entry.label}:`, error);
            return false;
        } finally { this.busy = false; }
        this.undoStack.push(entry);
        this._notify(`Redid ${entry.label}`);
        return true;
    }

    clear() {
        this.undoStack.length = 0;
        this.redoStack.length = 0;
    }

    _notify(text) {
        this.grid.modules.get('core.ui')?.api?.showNotification?.(text, 1800);
    }
}
