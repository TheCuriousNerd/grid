// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import path from 'path';

export const STABLE_USER_DATA_DIRECTORY = 'grid';

export function resolveGridUserDataPath({
    appDataPath,
    projectRoot,
    devLocalData = false,
    userDataOverride = ''
}) {
    // Local build/QA launchers can use a separate profile and scene store.
    // Require an absolute path so launching from a different cwd is harmless.
    if (userDataOverride) {
        if (!path.isAbsolute(userDataOverride)) throw new Error('GRID_USER_DATA_DIR must be an absolute path');
        return path.normalize(userDataOverride);
    }
    if (devLocalData) return projectRoot;
    return path.join(appDataPath, STABLE_USER_DATA_DIRECTORY);
}
