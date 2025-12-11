export class UserManager {
    constructor(grid) {
        this.grid = grid;
        this.profile = null;
    }

    async init() {
        const storage = this.grid.modules.get('core.storage');
        if (storage) {
            this.profile = storage.api.get('userProfile');
        }

        if (!this.profile) {
            this.profile = this._createDefaultProfile();
            if (storage) {
                storage.api.set('userProfile', this.profile);
            }
        }
    }

    _createDefaultProfile() {
        const id = crypto.randomUUID();
        const num = Math.floor(Math.random() * 9000) + 1000;
        return {
            id: id,
            name: `User ${num}`,
            color: '#' + Math.floor(Math.random() * 16777215).toString(16),
            created: Date.now()
        };
    }

    get() {
        return this.profile;
    }

    update(data) {
        this.profile = { ...this.profile, ...data };
        const storage = this.grid.modules.get('core.storage');
        if (storage) {
            storage.api.set('userProfile', this.profile);
        }
        return this.profile;
    }
}
