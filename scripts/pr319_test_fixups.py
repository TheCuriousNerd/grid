from pathlib import Path

p = Path('scripts/pr319_hardening.py')
s = p.read_text()

s += r'''

replace_once("test/public-mesh.test.mjs",
"""        /does not match the invite fingerprint/
""",
"""        /does not match the invite or saved fingerprint/
""")

replace_once("test/public-mesh-routes.test.mjs",
"""    await waitFor(() => received.some((frame) => frame.type === 'welcome'), 'no welcome');
    const before = received.length;

    // Inject from the far server, straight onto the mesh socket.
    const p2pB = serverB.getP2P();
    for (const type of ['identify-challenge', 'welcome', 'invented-type', 'latency-pong']) {
        p2pB.broadcastToMesh({ type, payload: { challenge: 'a'.repeat(64) } });
    }
    // And one legitimate frame, so the test cannot pass by the link being dead.
    p2pB.broadcastToMesh({ type: 'broadcast', from: 'fan-b', data: { hello: true } });
""",
"""    await waitFor(() => received.some((frame) => frame.type === 'welcome'), 'no welcome');

    // A legitimate broadcast is authored by a renderer, not by the remote
    // server's machine id. Announce one proven remote renderer first so the
    // provenance guard has a real route to validate.
    const p2pB = serverB.getP2P();
    const remoteProfile = await createProfile();
    const remotePayload = {
        name: 'Remote Fan',
        publicKey: remoteProfile.publicKey,
        discoverable: true
    };
    const remoteProofData = {
        type: 'identify',
        challenge: 'b'.repeat(64),
        at: Date.now(),
        payload: remotePayload
    };
    p2pB.broadcastToMesh({
        type: 'peer-joined',
        payload: {
            ...remotePayload,
            id: 'fan-b-user',
            proof: {
                data: remoteProofData,
                signature: await remoteProfile.sign(remoteProofData),
                signer: remoteProfile.publicKey
            }
        }
    });
    await waitFor(
        () => received.some((frame) => frame.type === 'peer-joined'
            && frame.payload?.id === 'fan-b-user'),
        'the proven remote renderer never joined'
    );
    const before = received.length;

    // Inject from the far server, straight onto the mesh socket.
    for (const type of ['identify-challenge', 'welcome', 'invented-type', 'latency-pong']) {
        p2pB.broadcastToMesh({ type, payload: { challenge: 'a'.repeat(64) } });
    }
    // And one legitimate frame from the announced renderer, so the test cannot
    // pass merely because every frame was dropped.
    p2pB.broadcastToMesh({ type: 'broadcast', from: 'fan-b-user', data: { hello: true } });
""")

replace_once("test/space-network-console.test.mjs",
"""test('server identify challenges bind the advertised profile to a signed nonce', async () => {
    const challenge = 'ab'.repeat(32);
""",
"""test('server identify challenges bind the advertised profile to a signed nonce and server route', async () => {
    const challenge = 'ab'.repeat(32);
    const serverPublicKey = `04${'c'.repeat(128)}`;
""")

replace_once("test/space-network-console.test.mjs",
"""        payload: { challenge }
""",
"""        payload: { challenge, serverPublicKey }
""")

replace_once("test/space-network-console.test.mjs",
"""        challenge,
        at: undefined,
        payload: {
""",
"""        challenge,
        at: undefined,
        serverPublicKey,
        payload: {
""")

replace_once("scripts/smoke-test.mjs",
"""const ASSERT_TIMEOUT_MS = 8000;
""",
"""const ASSERT_TIMEOUT_MS = 8000;
const SMOKE_PUBLIC_KEY_A = `04${'a'.repeat(128)}`;
const SMOKE_PUBLIC_KEY_B = `04${'b'.repeat(128)}`;
""")

replace_once("scripts/smoke-test.mjs",
"""        alice = new TestClient('Smoke Alice', 'smoke-public-key-a', url);
        bob = new TestClient('Smoke Bob', 'smoke-public-key-b', url);
""",
"""        alice = new TestClient('Smoke Alice', SMOKE_PUBLIC_KEY_A, url);
        bob = new TestClient('Smoke Bob', SMOKE_PUBLIC_KEY_B, url);
""")

replace_once("scripts/smoke-test.mjs",
"""            msg.payload?.publicKey === 'smoke-public-key-b'
""",
"""            msg.payload?.publicKey === SMOKE_PUBLIC_KEY_B
""")

replace_once("scripts/smoke-test.mjs",
"""        const bobSawAlice = bobWelcome.payload.peers.some((peer) => peer.publicKey === 'smoke-public-key-a');
""",
"""        const bobSawAlice = bobWelcome.payload.peers.some((peer) => peer.publicKey === SMOKE_PUBLIC_KEY_A);
""")

replace_once("scripts/smoke-test.mjs",
"""                ownerPublicKey: 'smoke-public-key-a',
""",
"""                ownerPublicKey: SMOKE_PUBLIC_KEY_A,
""")
'''

p.write_text(s)
