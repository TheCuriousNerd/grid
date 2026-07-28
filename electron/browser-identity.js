// What a browsed page learns about the browser it is running in.
//
// The problem this solves, measured rather than assumed. Electron's default
// identity is self-contradictory to anything that looks past the UA string:
//
//   * the UA string carries `Electron/43.2.0` and the app name, which sign-in
//     flows refuse outright as an embedded browser;
//   * `navigator.userAgentData.brands` says `Chromium` with no `Google Chrome`
//     brand, which no real Chrome ever reports;
//   * the UA string carries the FULL Chromium build (`150.0.7871.129`) where
//     real Chrome has sent a reduced `150.0.0.0` since UA reduction, keeping
//     the true build only in the client-hint metadata.
//
// An earlier attempt answered this by presenting Firefox to Google's sign-in
// hosts. That failed, and the measurement says why it could never hold: the
// runtime is still Chromium, and `navigator.userAgentData` (Chromium-only),
// `navigator.vendor === 'Google Inc.'` and `window.chrome` all contradict a
// Firefox UA string in one line of JavaScript each. Imitating a different
// ENGINE is not winnable; V8 stack formats, WebGL strings and a hundred other
// details are not shimmable. What IS coherent is the truth with its rough
// edges filed off: this IS Chromium, so it presents as Chrome, consistently,
// in the UA string and in the client-hint metadata that accompanies it.
//
// CDP's `Emulation.setUserAgentOverride` is what makes that consistency
// possible: it sets `navigator.userAgent`, `navigator.userAgentData` and the
// `Sec-CH-UA*` request headers from one description, so they cannot disagree.
// `session.setUserAgent` alone changes only the string and leaves the metadata
// saying Chromium — which is the contradiction above.
//
// This is best effort by design. Google does not support embedded browsers for
// sign-in and is free to refuse one it identifies by any other means; nothing
// here defeats a determined fingerprinter, and it is not meant to. It removes
// the trivially-checkable inconsistencies, and the panel degrades to whatever
// the site decides.

// Chrome's own greased brand list shape. The greased entry is deliberately
// odd-looking — that is Chromium's own convention for keeping parsers honest —
// and the two real entries must agree with the UA string's major version.
export function chromeUserAgentMetadata({
    majorVersion,
    fullVersion,
    platform = process.platform,
    architecture = process.arch,
    // Windows sets this only for a 32-bit process running under 64-bit
    // Windows, which is the sole way to tell WOW64 from a natively 32-bit
    // host — `process.arch` reports `ia32` for both.
    wow64Marker = process.env.PROCESSOR_ARCHITEW6432 || ''
} = {}) {
    if (!majorVersion) return null;
    const brands = [
        { brand: 'Not;A=Brand', version: '99' },
        { brand: 'Google Chrome', version: majorVersion },
        { brand: 'Chromium', version: majorVersion }
    ];
    const full = fullVersion || `${majorVersion}.0.0.0`;
    const platformName = platform === 'darwin'
        ? 'macOS'
        : platform === 'win32'
            ? 'Windows'
            : 'Linux';
    return {
        brands,
        // Real Chrome reduces the UA string but keeps the true build here.
        fullVersionList: brands.map((brand) => ({
            brand: brand.brand,
            version: brand.brand === 'Not;A=Brand' ? '99.0.0.0' : full
        })),
        uaFullVersion: full,
        platform: platformName,
        // Only sent when a site asks for the high-entropy hint, and a coarse
        // value is what a privacy-preserving browser reports anyway.
        platformVersion: platform === 'darwin' ? '15.0.0' : platform === 'win32' ? '15.0.0' : '',
        architecture: architecture === 'arm64' || architecture === 'arm' ? 'arm' : 'x86',
        // Derived, not assumed: `build:win` still publishes a 32-bit target
        // (Electron 43 is the last major that does), and a 32-bit runtime
        // claiming 64 would recreate exactly the kind of self-contradiction
        // this whole module exists to remove.
        bitness: architecture === 'ia32' || architecture === 'arm' ? '32' : '64',
        model: '',
        mobile: false,
        // True only for a 32-bit process on 64-bit Windows.
        wow64: platform === 'win32' && architecture === 'ia32' && wow64Marker !== ''
    };
}

// Pull the version out of the UA string this session already advertises, so
// the metadata cannot drift from it.
export function chromeVersionsFromUserAgent(userAgent, fullChromeVersion = '') {
    const match = /\bChrome\/(\d+)(?:\.[\d.]+)?/.exec(String(userAgent || ''));
    if (!match) return null;
    const majorVersion = match[1];
    const full = /^\d+\.\d+\.\d+\.\d+$/.test(fullChromeVersion)
        ? fullChromeVersion
        : `${majorVersion}.0.0.0`;
    return { majorVersion, fullVersion: full };
}

/**
 * Give a browsed guest one coherent Chrome identity. Best effort: a guest
 * whose debugger cannot be attached (a devtools client already holds it) keeps
 * the session-level UA string, which is still Electron-free — it only loses
 * the matching metadata.
 */
export async function applyBrowsedIdentity(guest, {
    userAgent,
    fullChromeVersion = process.versions?.chrome || '',
    platform = process.platform,
    architecture = process.arch,
    wow64Marker = process.env.PROCESSOR_ARCHITEW6432 || ''
} = {}) {
    if (!guest || guest.isDestroyed?.()) return { applied: false, reason: 'no guest' };
    const versions = chromeVersionsFromUserAgent(userAgent, fullChromeVersion);
    if (!versions) return { applied: false, reason: 'no Chrome version in the user agent' };
    const debug = guest.debugger;
    if (!debug) return { applied: false, reason: 'no debugger on this webContents' };
    try {
        if (!debug.isAttached?.()) debug.attach('1.3');
    } catch (error) {
        if (!debug.isAttached?.()) {
            return { applied: false, reason: error?.message || 'attach failed' };
        }
    }
    try {
        await debug.sendCommand('Emulation.setUserAgentOverride', {
            userAgent,
            userAgentMetadata: chromeUserAgentMetadata({
                ...versions,
                platform,
                architecture,
                wow64Marker
            })
        });
        return { applied: true };
    } catch (error) {
        return { applied: false, reason: error?.message || 'override failed' };
    }
}
