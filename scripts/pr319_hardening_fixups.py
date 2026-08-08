from pathlib import Path
import re

p = Path('scripts/pr319_hardening.py')
s = p.read_text()

helper_old = '''def replace_once(path, old, new):
    text = read(path)
    count = text.count(old)
    if count != 1:
        raise RuntimeError(f"{path}: expected one exact match, found {count}: {old[:120]!r}")
    write(path, text.replace(old, new, 1))
'''
helper_new = '''def replace_once(path, old, new):
    text = read(path)
    count = text.count(old)
    if count == 0:
        # Python consumes \\' in triple-double-quoted patch strings, while
        # JavaScript retains the backslash needed inside single-quoted text.
        # Retry only apostrophes inside words, never the string delimiters.
        escaped_old = re.sub(r"(?<=[A-Za-z])'(?=[A-Za-z])", r"\\\\'", old)
        escaped_count = text.count(escaped_old)
        if escaped_count == 1:
            old = escaped_old
            count = 1
    if count != 1:
        raise RuntimeError(f"{path}: expected one exact match, found {count}: {old[:120]!r}")
    write(path, text.replace(old, new, 1))
'''
if helper_old not in s:
    raise SystemExit('hardening helper target not found')
s = s.replace(helper_old, helper_new, 1)

# Split a replacement whose source form is difficult to preserve through
# Python's triple-quoted string escaping. Do this before general normalization.
old = r'''replace_once(path,
"""            const result = await this._runDialHandshake(ws, {
                endpoint,
                observedTlsFingerprint,
                webpki,
                inviteToken
            });

            if (expectedFingerprint && result.summary.fingerprint !== expectedFingerprint) {
                const error = new PublicMeshError(
                    'The server\'s identity does not match the invite fingerprint', 409);
                closeWith(ws, CLOSE_AUTH_FAILED, error.message);
                throw error;
            }
""",
"""            const result = await this._runDialHandshake(ws, {
                endpoint,
                observedTlsFingerprint,
                webpki,
                inviteToken,
                expectedFingerprint
            });

""")'''
new = r'''replace_once(path,
"""            const result = await this._runDialHandshake(ws, {
                endpoint,
                observedTlsFingerprint,
                webpki,
                inviteToken
            });
""",
"""            const result = await this._runDialHandshake(ws, {
                endpoint,
                observedTlsFingerprint,
                webpki,
                inviteToken,
                expectedFingerprint
            });
""")
replace_once(path,
"""            if (expectedFingerprint && result.summary.fingerprint !== expectedFingerprint) {
                const error = new PublicMeshError(
                    'The server\\'s identity does not match the invite fingerprint', 409);
                closeWith(ws, CLOSE_AUTH_FAILED, error.message);
                throw error;
            }
""",
"""""")'''
if old not in s:
    raise SystemExit('hardening fixup target 1 not found')
s = s.replace(old, new, 1)

# Preserve JavaScript escapes that Python would otherwise consume inside the
# generated triple-quoted patch strings. This applies to both match and
# replacement text; fixing only the matcher can emit invalid JavaScript.
s = re.sub(r"(?<!\\)\\'(?!\\)", r"\\\\'", s)
s = s.replace("join('\\n');", "join('\\\\n');")

# Keep existing route tests aligned with the hardened reset UX and ensure a
# failing renderer test cannot hang teardown while wss.close waits on clients.
s += r'''

replace_once("test/public-mesh-routes.test.mjs",
"""async function closeServer(instance) {
    if (!instance?.server) return;
    await new Promise((resolve) => instance.wss.close(resolve));
    await new Promise((resolve) => instance.server.close(resolve));
}
""",
"""async function closeServer(instance) {
    if (!instance?.server) return;
    for (const socket of instance.wss.clients) {
        try { socket.terminate(); } catch { /* already closed */ }
    }
    await new Promise((resolve) => instance.wss.close(resolve));
    await new Promise((resolve) => instance.server.close(resolve));
}
""")

replace_once("test/public-mesh-routes.test.mjs",
"""    const reset = await post(serverA.port, '/api/server-identity/reset', {
        confirm: 'reset-server-identity'
    });
""",
"""    const shortFingerprint = before.fingerprint.slice(0, 20)
        .toUpperCase().match(/.{4}/g).join('-');
    const reset = await post(serverA.port, '/api/server-identity/reset', {
        confirm: `RESET ${shortFingerprint}`
    });
""")

replace_once("test/public-mesh-routes.test.mjs",
"""    const proofData = {
        type: 'identify',
        challenge: challengeFrame.payload.challenge,
        at: Date.now(),
        payload
    };
""",
"""    const proofData = {
        type: 'identify',
        challenge: challengeFrame.payload.challenge,
        at: Date.now(),
        serverPublicKey: challengeFrame.payload.serverPublicKey,
        payload
    };
""")
'''

p.write_text(s)
