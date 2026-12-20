// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export function electronBuilderMacOutputDirectory(arch) {
    return arch === 'x64' ? 'mac' : `mac-${arch}`;
}

export function verifyUniversalArchitectures(output, binary) {
    const architectures = new Set(output.trim().split(/\s+/));
    for (const arch of ['arm64', 'x86_64']) {
        if (!architectures.has(arch)) throw new Error(`Missing ${arch} in ${binary}`);
    }
}
