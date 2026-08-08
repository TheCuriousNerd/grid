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
'''

p.write_text(s)
