// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const CONFIRM_SINGLE_OBJECT_DELETE_SETTING = 'confirmSingleObjectDelete';
export const CONFIRM_GROUP_OBJECT_DELETE_SETTING = 'confirmGroupObjectDelete';

export const DEFAULT_CONFIRM_SINGLE_OBJECT_DELETE = false;
export const DEFAULT_CONFIRM_GROUP_OBJECT_DELETE = true;

export function shouldConfirmObjectDelete(settings, count) {
    if (count > 1) {
        return Object.prototype.hasOwnProperty.call(
            settings || {},
            CONFIRM_GROUP_OBJECT_DELETE_SETTING
        )
            ? settings[CONFIRM_GROUP_OBJECT_DELETE_SETTING] === true
            : DEFAULT_CONFIRM_GROUP_OBJECT_DELETE;
    }

    return Object.prototype.hasOwnProperty.call(
        settings || {},
        CONFIRM_SINGLE_OBJECT_DELETE_SETTING
    )
        ? settings[CONFIRM_SINGLE_OBJECT_DELETE_SETTING] === true
        : DEFAULT_CONFIRM_SINGLE_OBJECT_DELETE;
}
