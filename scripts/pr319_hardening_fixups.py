from pathlib import Path

p = Path('scripts/pr319_hardening.py')
s = p.read_text()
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
