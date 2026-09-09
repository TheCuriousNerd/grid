// Electron 43 / Chromium 150: CoreAudio Tap (macOS 14.2+),
// ScreenCaptureKit (macOS 13–14.1), and PulseAudio loopback on Linux.
export function supportsDesktopAudio(platform = process.platform, systemVersion = '') {
    if (platform === 'win32' || platform === 'linux') return true;
    if (platform !== 'darwin' || typeof systemVersion !== 'string' || !/^\d+(?:\.\d+)*$/.test(systemVersion)) return false;
    return Number(systemVersion.split('.')[0]) >= 13;
}

export function configureDesktopAudio(app, platform = process.platform) {
    if (platform !== 'linux') return;
    // Preserve flags supplied by the caller. This enables a backend, not a
    // permission: every audio capture still needs a confirmed source grant.
    const features = new Set((app.commandLine.getSwitchValue('enable-features') || '')
        .split(',').filter(Boolean));
    features.add('PulseaudioLoopbackForScreenShare');
    app.commandLine.appendSwitch('enable-features', [...features].join(','));
}
