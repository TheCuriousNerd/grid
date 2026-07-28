from pathlib import Path


def replace(path, old, new, count=1):
    file = Path(path)
    content = file.read_text(encoding='utf-8')
    found = content.count(old)
    if found != count:
        raise RuntimeError(f'{path}: expected {count} occurrence(s), found {found}: {old!r}')
    file.write_text(content.replace(old, new, count), encoding='utf-8')


replace(
    'AGENTS.md',
    '''  menu's "Clear browsing data…" is the user-facing way out of the kept
  session: a window-authorized IPC (`grid:browser-clear-data`) empties both
  panel jars and reloads every live non-shared guest in every window, behind
  an in-chrome confirmation menu. Preserve:
  the panel jars, the pop-out's, and shared-browser partitions stay unified in
  no direction; a browsed guest presents ONE coherent Chrome identity —''',
    '''  menu's "Clear browsing data…" is the user-facing way out of the kept
  session: a window-authorized IPC (`grid:browser-clear-data`) empties the
  active profile's persistent jar and current incognito epoch, then reloads
  only that profile's live non-shared guests, behind an in-chrome confirmation
  menu. Preserve: panel, pop-out, and shared-browser partitions remain isolated
  from one another; a browsed guest presents ONE coherent Chrome identity —'''
)
replace(
    'AGENTS.md',
    '''  `Emulation.setUserAgentOverride`, because `session.setUserAgent` changes the
  string alone and leaves the metadata reporting Chromium with no
  `Google Chrome` brand, which no real Chrome does.''',
    '''  `Emulation.setUserAgentOverride`, because `session.setUserAgent` changes the
  string alone and leaves the metadata reporting Chromium with no
  `Google Chrome` brand, which no real Chrome does. A panel webview mounts on
  `about:blank`; main waits for this override before its first real navigation.'''
)
replace(
    'electron/browser-panels.js',
    '''    // "Clear browsing data…": empty both panel jars — the shared signed-in
    // one and the incognito one — then reload every live panel guest so no
    // page keeps rendering a session that no longer exists. Window-authorized
    // rather than surface-authorized on purpose: the jars are shared by every
    // panel in every window, so no single surface owns the operation. Shared
    // browsers are untouched; each has its own temporary partition with its
    // own lifecycle.''',
    '''    // "Clear browsing data…": empty the active profile's persistent panel
    // jar and current incognito epoch, then reload that profile's live panel
    // guests so no page keeps rendering a session that no longer exists.
    // Window-authorized rather than surface-authorized on purpose: each jar is
    // shared by that profile's panels across windows, so no one surface owns
    // the operation. Other profiles and shared browsers are untouched.'''
)
replace(
    'electron/browser-windows.js',
    '''// session partition, so browsed pages never share cookies, storage, or any
// bridge surface with the Grid renderer.''',
    '''// profile-scoped session partition, so browsed pages never share cookies,
// storage, or any bridge surface with the Grid renderer or another profile.'''
)
replace(
    'src/modules/core/browser/index.js',
    '''                browsing session, so signing in to a site in one tab signs every
                panel in. Background tabs keep running but stop drawing.''',
    '''                browsing session, so signing in to a site in one tab signs every
                panel in the current Grid profile in. Other profiles use separate
                browser storage. Background tabs keep running but stop drawing.'''
)
replace(
    'src/modules/core/browser/index.js',
    '''                and placements — sign in to Google once and YouTube, Gmail and the
                rest are signed in everywhere in Grid. Use an incognito tab for
                anything you want forgotten, and sign out on the site itself to
                end a kept session. Sign-in state lives in the desktop app on this
                machine; it is never placed in the world, saved into a space,
                shared live, or sent to a peer.''',
    '''                and placements — sign in to Google once and YouTube, Gmail and the
                rest are signed in throughout the current Grid profile. Other
                profiles use separate browser storage. Use an incognito tab for
                anything you want forgotten, and sign out on the site itself to
                end a kept session. Sign-in state is scoped to this profile on this
                machine; it is never placed in the world, saved into a space,
                shared live, or sent to a peer.'''
)
replace(
    'src/modules/core/browser/index.js',
    '''                back out: after a confirmation it signs every panel out of every
                site and empties the saved cookies, caches and site data —
                incognito tabs included — then reloads the open pages.''',
    '''                back out: after a confirmation it signs this profile's panels out
                of every site and empties their saved cookies, caches and site data —
                incognito tabs included — then reloads the open pages.'''
)

print('PR #239 documentation finalized')
