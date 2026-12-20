// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Electron 43 / Chromium 150 uses ScreenCaptureKit before CoreAudio Tap is
// available. Keep availability and startup selection on the same version policy.
export function desktopAudioBackend(platform = process.platform, systemVersion = '') {
    if (platform === 'win32') return 'wasapi';
    if (platform === 'linux') return 'pulseaudio';
    if (platform !== 'darwin' || typeof systemVersion !== 'string'
        || !/^\d+(?:\.\d+)*$/.test(systemVersion)) return null;
    const [major, minor = 0] = systemVersion.split('.').map(Number);
    if (major < 13) return null;
    return major > 14 || (major === 14 && minor >= 2)
        ? 'coreaudio-tap'
        : 'screencapturekit';
}

export function supportsDesktopAudio(platform = process.platform, systemVersion = '') {
    return desktopAudioBackend(platform, systemVersion) !== null;
}

export function configureDesktopAudio(app, platform = process.platform,
    systemVersion = process.getSystemVersion?.() || '') {
    const backend = desktopAudioBackend(platform, systemVersion);
    let switchName;
    let feature;
    if (backend === 'pulseaudio') {
        switchName = 'enable-features';
        feature = 'PulseaudioLoopbackForScreenShare';
    } else if (backend === 'screencapturekit') {
        // Select the native older-Mac backend before Chromium starts. The old
        // MacLoopbackAudioForScreenShare flag is absent from Chromium 150;
        // disabling CoreAudio Tap chooses the supported ScreenCaptureKit path.
        switchName = 'disable-features';
        feature = 'MacCatapLoopbackAudioForScreenShare';
    } else {
        return;
    }
    // Preserve existing feature settings, including unrelated caller overrides.
    // Backend configuration grants no capture permission by itself.
    const features = new Set((app.commandLine.getSwitchValue(switchName) || '')
        .split(',').filter(Boolean));
    features.add(feature);
    app.commandLine.appendSwitch(switchName, [...features].join(','));
}
