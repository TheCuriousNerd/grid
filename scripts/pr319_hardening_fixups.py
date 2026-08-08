from pathlib import Path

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
p.write_text(s)
