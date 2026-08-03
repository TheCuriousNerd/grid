export function electronBuilderMacOutputDirectory(arch) {
    return arch === 'x64' ? 'mac' : `mac-${arch}`;
}
