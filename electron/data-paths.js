import path from 'path';

export const STABLE_USER_DATA_DIRECTORY = 'grid';

export function resolveGridUserDataPath({
    appDataPath,
    projectRoot,
    devLocalData = false
}) {
    if (devLocalData) return projectRoot;
    return path.join(appDataPath, STABLE_USER_DATA_DIRECTORY);
}
