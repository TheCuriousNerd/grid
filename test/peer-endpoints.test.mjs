// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    PUBLIC_MESH_DEFAULT_PORT,
    PeerEndpointError,
    classifyPeerAddress,
    formatPinnedHost,
    parsePeerEndpoint,
    resolvePeerEndpoint
} from '../server/peer-endpoints.js';

function reject(input, code, options) {
    assert.throws(
        () => parsePeerEndpoint(input, options),
        (error) => {
            assert.ok(error instanceof PeerEndpointError, `${input} should raise PeerEndpointError`);
            if (code) assert.equal(error.code, code, `${input} → ${error.code}, expected ${code}`);
            return true;
        }
    );
}

test('parses raw public IPv4 with and without a port', () => {
    const bare = parsePeerEndpoint('8.8.8.8');
    assert.equal(bare.kind, 'ipv4');
    assert.equal(bare.hostname, '8.8.8.8');
    assert.equal(bare.port, PUBLIC_MESH_DEFAULT_PORT);
    assert.equal(bare.explicitPort, false);
    assert.equal(bare.display, '8.8.8.8');

    const withPort = parsePeerEndpoint('8.8.8.8:4400');
    assert.equal(withPort.port, 4400);
    assert.equal(withPort.explicitPort, true);
    assert.equal(withPort.display, '8.8.8.8:4400');
});

test('parses bracketed IPv6 with and without a port', () => {
    const withPort = parsePeerEndpoint('[2606:4700::1111]:4312');
    assert.equal(withPort.kind, 'ipv6');
    assert.equal(withPort.hostname, '2606:4700::1111');
    assert.equal(withPort.port, 4312);
    assert.equal(withPort.display, '[2606:4700::1111]:4312');

    const bare = parsePeerEndpoint('[2606:4700::1111]');
    assert.equal(bare.port, PUBLIC_MESH_DEFAULT_PORT);
    assert.equal(bare.display, '[2606:4700::1111]');
});

test('accepts a bare unbracketed IPv6 literal but not one with a port', () => {
    const bare = parsePeerEndpoint('2606:4700::1111');
    assert.equal(bare.kind, 'ipv6');
    assert.equal(bare.hostname, '2606:4700::1111');
    assert.equal(bare.explicitPort, false);

    // 2606:4700::1111:4312 is itself a valid IPv6 address, so a trailing
    // port on an unbracketed literal is ambiguous and must be refused
    // rather than guessed.
    reject('2606:4700::1111:notaport', 'ambiguous-ipv6');
});

test('parses DNS hostnames with IDNA normalization', () => {
    const plain = parsePeerEndpoint('Grid.Example.COM');
    assert.equal(plain.kind, 'dns');
    assert.equal(plain.hostname, 'grid.example.com');
    assert.equal(plain.port, PUBLIC_MESH_DEFAULT_PORT);

    const withPort = parsePeerEndpoint('grid.example.com:4312');
    assert.equal(withPort.port, 4312);
    assert.equal(withPort.display, 'grid.example.com:4312');

    const unicode = parsePeerEndpoint('grüße.example');
    assert.equal(unicode.kind, 'dns');
    assert.equal(unicode.hostname, 'xn--gre-6ka8l.example');
});

test('rejects schemes, userinfo, paths, queries, fragments, and whitespace', () => {
    reject('ws://grid.example.com', 'has-scheme');
    reject('https://grid.example.com:4312', 'has-scheme');
    reject('user@grid.example.com', 'has-userinfo');
    reject('grid.example.com/path', 'has-extra');
    reject('grid.example.com?x=1', 'has-extra');
    reject('grid.example.com#frag', 'has-extra');
    reject('grid example.com', 'whitespace');
});

test('trims surrounding whitespace instead of rejecting it', () => {
    const parsed = parsePeerEndpoint('  grid.example.com  ');
    assert.equal(parsed.hostname, 'grid.example.com');
});

test('rejects empty, oversized, and malformed inputs', () => {
    reject('', 'empty');
    reject('   ', 'empty');
    reject(`${'a'.repeat(64)}.example.com`, 'bad-host'); // 64-char label
    reject(`${'a.'.repeat(140)}com`, 'too-long');
    reject('203.0.113', 'bad-host');
    reject('203.0.113.999', 'bad-host');
    reject('0x7f.1', 'bad-host');
    reject('1.2.3.4.5', 'bad-host');
    reject('grid.example.com:0', 'bad-port');
    reject('grid.example.com:70000', 'bad-port');
    reject('grid.example.com:04x', 'bad-port');
    reject('[fe80::1%eth0]:4312', 'has-zone');
    reject('[not-an-ip]:4312', 'bad-host');
    reject('grid.example.com]', 'bad-host');
    reject('-grid.example.com', 'bad-host');
    reject('grid.example.com:', 'bad-port');
    reject('grid.example.123', 'bad-host'); // numeric TLD is an IP typo
});

test('classifies IPv4 ranges', () => {
    assert.equal(classifyPeerAddress('127.0.0.1'), 'loopback');
    assert.equal(classifyPeerAddress('127.8.8.8'), 'loopback');
    assert.equal(classifyPeerAddress('10.1.2.3'), 'private');
    assert.equal(classifyPeerAddress('172.16.0.1'), 'private');
    assert.equal(classifyPeerAddress('172.32.0.1'), 'public');
    assert.equal(classifyPeerAddress('192.168.1.1'), 'private');
    assert.equal(classifyPeerAddress('100.64.0.9'), 'private');   // CGNAT / Tailscale
    assert.equal(classifyPeerAddress('100.128.0.9'), 'public');
    assert.equal(classifyPeerAddress('169.254.169.254'), 'private'); // metadata stays undialable publicly
    assert.equal(classifyPeerAddress('0.0.0.0'), 'special');
    assert.equal(classifyPeerAddress('255.255.255.255'), 'special');
    assert.equal(classifyPeerAddress('224.0.0.1'), 'special');
    assert.equal(classifyPeerAddress('240.0.0.1'), 'special');
    assert.equal(classifyPeerAddress('192.0.2.1'), 'special');    // TEST-NET-1
    assert.equal(classifyPeerAddress('198.51.100.7'), 'special'); // TEST-NET-2
    assert.equal(classifyPeerAddress('203.0.113.20'), 'special'); // TEST-NET-3
    assert.equal(classifyPeerAddress('198.18.0.1'), 'special');   // benchmarking
    assert.equal(classifyPeerAddress('192.0.0.5'), 'special');
    assert.equal(classifyPeerAddress('8.8.8.8'), 'public');
});

test('classifies IPv6 ranges', () => {
    assert.equal(classifyPeerAddress('::1'), 'loopback');
    assert.equal(classifyPeerAddress('::'), 'special');
    assert.equal(classifyPeerAddress('fe80::1'), 'private');
    assert.equal(classifyPeerAddress('fd7a:115c:a1e0::1'), 'private'); // Tailscale ULA
    assert.equal(classifyPeerAddress('fc00::1'), 'private');
    assert.equal(classifyPeerAddress('ff02::1'), 'special');
    assert.equal(classifyPeerAddress('2001:db8::20'), 'special');
    assert.equal(classifyPeerAddress('2002:0808:0808::1'), 'special'); // 6to4
    assert.equal(classifyPeerAddress('64:ff9b::808:808'), 'special');  // NAT64
    assert.equal(classifyPeerAddress('2606:4700::1111'), 'public');
    assert.equal(classifyPeerAddress('::ffff:192.168.1.4'), 'private'); // v4-mapped
    assert.equal(classifyPeerAddress('::ffff:8.8.8.8'), 'public');
});

// Classifying IPv6 by string prefix is what let `[0:0:0:0:0:ffff:127.0.0.1]`
// through as a public address: it is loopback, but it does not START with
// `::ffff:`. Every spelling of the same address must classify identically,
// so these cases are grouped by the address they actually denote.
test('every spelling of an IPv4-mapped IPv6 address classifies as its IPv4 address', () => {
    for (const loopback of [
        '::ffff:127.0.0.1',
        '0:0:0:0:0:ffff:127.0.0.1',
        '0000:0000:0000:0000:0000:ffff:127.0.0.1',
        '::ffff:7f00:1',
        '0:0:0:0:0:ffff:7f00:1',
        '::FFFF:127.0.0.1'
    ]) {
        assert.equal(classifyPeerAddress(loopback), 'loopback', `${loopback} is loopback`);
    }
    for (const priv of [
        '::ffff:10.0.0.1',
        '0:0:0:0:0:ffff:10.0.0.1',
        '::ffff:0a00:1',
        '::ffff:192.168.1.1',
        '::ffff:169.254.169.254'
    ]) {
        assert.equal(classifyPeerAddress(priv), 'private', `${priv} is private`);
    }
    for (const pub of ['::ffff:8.8.8.8', '0:0:0:0:0:ffff:8.8.8.8', '::ffff:0808:808']) {
        assert.equal(classifyPeerAddress(pub), 'public', `${pub} is public`);
    }
    assert.equal(classifyPeerAddress('::ffff:203.0.113.20'), 'special');
});

test('IPv6 special ranges classify regardless of zero compression or padding', () => {
    const cases = [
        ['::1', 'loopback'], ['0:0:0:0:0:0:0:1', 'loopback'], ['0000:0000:0000:0000:0000:0000:0000:0001', 'loopback'],
        ['::', 'special'], ['0:0:0:0:0:0:0:0', 'special'],
        ['::127.0.0.1', 'special'], ['::8.8.8.8', 'special'],
        ['2001:db8::1', 'special'], ['2001:0db8::1', 'special'], ['2001:0db8:0000::1', 'special'],
        ['2002::1', 'special'], ['2002:0808:0808::1', 'special'],
        ['64:ff9b::808:808', 'special'], ['0064:ff9b::1', 'special'],
        ['2001::1', 'special'], ['2001:0000:4136:e378::1', 'special'],
        ['2001:20::1', 'special'], ['2001:2f::1', 'special'],
        ['fe80::1', 'private'], ['fe80:0:0:0:0:0:0:1', 'private'], ['feb0::1', 'private'],
        ['fec0::1', 'private'], ['feff::1', 'private'],
        ['fc00::1', 'private'], ['fd7a:115c:a1e0::1', 'private'], ['fdff::1', 'private'],
        ['ff02::1', 'special'], ['ff00::1', 'special'],
        ['2606:4700::1111', 'public'], ['2001:4860:4860::8888', 'public'],
        ['2001:db9::1', 'public']
    ];
    for (const [address, expected] of cases) {
        assert.equal(classifyPeerAddress(address), expected, `${address} should be ${expected}`);
    }
});

test('a mapped-loopback literal is refused end to end, not merely classified', async () => {
    for (const input of [
        '[0:0:0:0:0:ffff:127.0.0.1]:4312',
        '[::ffff:127.0.0.1]:4312',
        '[0:0:0:0:0:ffff:7f00:1]:4312'
    ]) {
        const resolved = await resolvePeerEndpoint(parsePeerEndpoint(input), {
            lookup: async () => { throw new Error('must not resolve'); }
        });
        assert.equal(resolved.mode, 'private',
            `${input} must not be dialable as a public endpoint`);
    }
});

test('resolvePeerEndpoint routes IP literals without DNS', async () => {
    const priv = await resolvePeerEndpoint(parsePeerEndpoint('192.168.1.20:312'), {
        lookup: async () => { throw new Error('must not resolve'); }
    });
    assert.equal(priv.mode, 'private');
    assert.equal(priv.pinnedAddress, '192.168.1.20');

    const pub = await resolvePeerEndpoint(parsePeerEndpoint('8.8.8.8'), {
        lookup: async () => { throw new Error('must not resolve'); }
    });
    assert.equal(pub.mode, 'public');
    assert.equal(pub.pinnedAddress, '8.8.8.8');

    await assert.rejects(
        resolvePeerEndpoint(parsePeerEndpoint('203.0.113.20'), {
            lookup: async () => { throw new Error('must not resolve'); }
        }),
        (error) => error.code === 'unroutable'
    );
});

test('resolvePeerEndpoint accepts an all-public answer set and pins IPv4 first', async () => {
    const resolved = await resolvePeerEndpoint(parsePeerEndpoint('grid.example.com:4312'), {
        lookup: async (name, options) => {
            assert.equal(name, 'grid.example.com');
            assert.equal(options.all, true);
            return [
                { address: '2606:4700::1111', family: 6 },
                { address: '8.8.4.4', family: 4 }
            ];
        }
    });
    assert.equal(resolved.mode, 'public');
    assert.deepEqual(resolved.addresses, ['2606:4700::1111', '8.8.4.4']);
    assert.equal(resolved.pinnedAddress, '8.8.4.4');
    assert.equal(resolved.hostname, 'grid.example.com');
});

test('resolvePeerEndpoint rejects private, mixed, reserved, and empty answers', async () => {
    await assert.rejects(
        resolvePeerEndpoint(parsePeerEndpoint('nas.local.example'), {
            lookup: async () => [{ address: '192.168.1.5', family: 4 }]
        }),
        (error) => error.code === 'dns-private'
    );

    // Mixed public/private is the rebinding shape and is refused outright.
    await assert.rejects(
        resolvePeerEndpoint(parsePeerEndpoint('evil.example.com'), {
            lookup: async () => [
                { address: '8.8.8.8', family: 4 },
                { address: '127.0.0.1', family: 4 }
            ]
        }),
        (error) => error.code === 'dns-mixed'
    );

    await assert.rejects(
        resolvePeerEndpoint(parsePeerEndpoint('meta.example.com'), {
            lookup: async () => [{ address: '169.254.169.254', family: 4 }]
        }),
        (error) => error.code === 'dns-private'
    );

    await assert.rejects(
        resolvePeerEndpoint(parsePeerEndpoint('multi.example.com'), {
            lookup: async () => [{ address: '224.0.0.1', family: 4 }]
        }),
        (error) => error.code === 'dns-mixed'
    );

    await assert.rejects(
        resolvePeerEndpoint(parsePeerEndpoint('empty.example.com'), {
            lookup: async () => []
        }),
        (error) => error.code === 'dns-failed'
    );

    await assert.rejects(
        resolvePeerEndpoint(parsePeerEndpoint('broken.example.com'), {
            lookup: async () => { throw new Error('SERVFAIL'); }
        }),
        (error) => error.code === 'dns-failed'
    );
});

test('formatPinnedHost brackets IPv6 only', () => {
    assert.equal(formatPinnedHost('8.8.8.8'), '8.8.8.8');
    assert.equal(formatPinnedHost('2606:4700::1111'), '[2606:4700::1111]');
});
