// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const HomeSpace = {
    name: "Home",
    entities: [
        {
            type: "core:cube",
            data: {
                name: 'Green cube',
                position: { x: 0, y: 0, z: 0 },
                rotation: { x: 0, y: 0, z: 0 },
                color: 0x00ff00,
                animate: true
            }
        },
        {
            type: "core:cube",
            data: {
                name: 'Red cube',
                position: { x: 3, y: 1, z: 0 },
                color: 0xff0000,
                animate: true
            }
        },
        {
            type: "core:cube",
            data: {
                name: 'Blue cube',
                position: { x: -3, y: 1, z: 0 },
                color: 0x0000ff,
                animate: true
            }
        }
    ]
};
