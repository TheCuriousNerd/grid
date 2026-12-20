// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Plaza Space - Public meeting area
 * 
 * A shared lobby where all connected users appear together.
 * Contains a central platform and ambient environment.
 */
export const PlazaSpace = {
    name: "Plaza",
    description: "Public meeting space",
    isPublic: true,
    entities: [
        // Central platform - a large circular disc
        {
            type: "core:cube",
            data: {
                id: "plaza-platform",
                position: { x: 0, y: -0.1, z: 0 },
                scale: { x: 20, y: 0.2, z: 20 },
                color: 0x1a1a2e
            }
        },
        // Center beacon - glowing pillar
        {
            type: "core:cube",
            data: {
                id: "plaza-beacon",
                position: { x: 0, y: 2, z: 0 },
                scale: { x: 0.5, y: 4, z: 0.5 },
                color: 0x6366f1
            }
        },
        // Corner markers
        {
            type: "core:cube",
            data: {
                id: "plaza-marker-1",
                position: { x: 8, y: 0.5, z: 8 },
                scale: { x: 0.3, y: 1, z: 0.3 },
                color: 0x22c55e
            }
        },
        {
            type: "core:cube",
            data: {
                id: "plaza-marker-2",
                position: { x: -8, y: 0.5, z: 8 },
                scale: { x: 0.3, y: 1, z: 0.3 },
                color: 0xeab308
            }
        },
        {
            type: "core:cube",
            data: {
                id: "plaza-marker-3",
                position: { x: 8, y: 0.5, z: -8 },
                scale: { x: 0.3, y: 1, z: 0.3 },
                color: 0xef4444
            }
        },
        {
            type: "core:cube",
            data: {
                id: "plaza-marker-4",
                position: { x: -8, y: 0.5, z: -8 },
                scale: { x: 0.3, y: 1, z: 0.3 },
                color: 0x3b82f6
            }
        }
    ]
};
