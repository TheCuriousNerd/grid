// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import packageInfo from '../../package.json' with { type: 'json' };

export const GRID_PRODUCT_NAME = 'Grid Zero';
export const GRID_VERSION = packageInfo.version;
// Display only. Update and compatibility decisions use the package version.
export const GRID_DISPLAY_VERSION = GRID_VERSION +
    (typeof __GRID_DEV_SUFFIX__ === 'string' ? __GRID_DEV_SUFFIX__ : '');
// The public byline is separate from the package's legal author record.
export const GRID_AUTHOR = 'The Curious Nerd';
