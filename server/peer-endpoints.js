// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Parsing, normalization, and DNS resolution for user-entered peer endpoints.
//
// PR #296's direct connections accepted private IP literals only, so a bare
// `isIP()` check plus a private-range guard was the whole story. Public
// connections (issue #299) accept DNS hostnames and raw public IPv4/IPv6, so
// this module owns the stricter contract:
//
//   * one normalized endpoint representation for both the private and the
//     public path, so the caller — not string sniffing at each call site —
//     decides which transport a target is allowed to use;
//   * rejection of everything that is not a bare host with an optional port
//     (schemes, userinfo, paths, queries, fragments, whitespace, IPv6 zone
//     ids, unbracketed IPv6-with-port ambiguity);
//   * server-side resolution of every A/AAAA answer with public/private
//     classification, so a hostname cannot smuggle a connection to loopback,
//     a LAN neighbor, or a metadata service (DNS rebinding / SSRF);
//   * a pinned address for the actual dial while the hostname is preserved
//     for TLS SNI and certificate validation.
//
// Nothing here opens sockets; resolution takes an injectable `lookup` so
// tests never touch real DNS.

import { isIP } from 'net';
import dns from 'dns';

// Default public mesh port, matching the GRID_PUBLIC_P2P_PORT example config.
export const PUBLIC_MESH_DEFAULT_PORT = 4312;

const MAX_ENDPOINT_LENGTH = 260; // 253-char DNS name + brackets/port headroom
const MAX_DNS_NAME_LENGTH = 253;
const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export class PeerEndpointError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'PeerEndpointError';
        this.code = code;
    }
}

function fail(message, code) {
    throw new PeerEndpointError(message, code);
}

function parsePort(text, source) {
    // Digits only: "+80", "80 ", and hex forms must not survive Number().
    if (!/^\d{1,5}$/.test(text)) fail(`Enter a valid port in ${source}`, 'bad-port');
    const port = Number(text);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        fail('Ports must be between 1 and 65535', 'bad-port');
    }
    return port;
}

// IDNA/punycode conversion via WHATWG URL, constrained so URL's own leniency
// (percent decoding, IPv4 shorthand like `0x7f.1`, embedded credentials)
// cannot widen what we accept: the URL is built from an already-split bare
// host, and the result must round-trip as a plain DNS name.
function normalizeDnsName(host) {
    let hostname;
    try {
        ({ hostname } = new URL(`http://${host}/`));
    } catch {
        fail('Enter a valid IP address or hostname', 'bad-host');
    }
    // URL may reinterpret numeric-ish names as IPv4 (e.g. `0x7f.1` becomes
    // 127.0.0.1). A user typing an IP literal never reaches this function, so
    // any conversion here is obfuscation and is refused.
    if (isIP(hostname) !== 0) {
        fail('Enter the IP address in its plain dotted or bracketed form', 'bad-host');
    }
    const name = hostname.replace(/\.$/, '');
    if (!name || name.length > MAX_DNS_NAME_LENGTH) {
        fail('Enter a valid hostname', 'bad-host');
    }
    const labels = name.split('.');
    for (const label of labels) {
        if (!DNS_LABEL.test(label)) fail('Enter a valid hostname', 'bad-host');
    }
    // An all-numeric final label is an IPv4 typo, not a resolvable TLD.
    if (/^\d+$/.test(labels[labels.length - 1])) {
        fail('Enter a complete IP address or a hostname', 'bad-host');
    }
    return name;
}

// Parse a user-entered endpoint into { kind, hostname, port, display }.
//
//   kind      'ipv4' | 'ipv6' | 'dns'
//   hostname  normalized connect target (lowercased, punycoded for DNS,
//             unbracketed for IPv6)
//   port      explicit port, or `defaultPort`
//   display   canonical user-facing form, brackets restored for IPv6
export function parsePeerEndpoint(input, { defaultPort = PUBLIC_MESH_DEFAULT_PORT } = {}) {
    const raw = typeof input === 'string' ? input.trim() : '';
    if (!raw) fail('Enter an IP address or hostname', 'empty');
    if (raw.length > MAX_ENDPOINT_LENGTH) fail('That address is too long', 'too-long');
    if (/\s/.test(raw)) fail('Addresses cannot contain spaces', 'whitespace');
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
        fail('Enter just the host, without a URL scheme', 'has-scheme');
    }
    if (raw.includes('@')) fail('Addresses cannot contain user info', 'has-userinfo');
    for (const [ch, what] of [['/', 'a path'], ['?', 'a query'], ['#', 'a fragment']]) {
        if (raw.includes(ch)) fail(`Enter just the host, without ${what}`, 'has-extra');
    }

    let host = raw;
    let port = null;

    const bracketed = raw.match(/^\[([^\]]*)](?::(.*))?$/);
    if (bracketed) {
        host = bracketed[1];
        if (bracketed[2] !== undefined) port = parsePort(bracketed[2], 'the address');
        if (host.includes('%')) {
            fail('IPv6 zone identifiers are not supported here', 'has-zone');
        }
        if (isIP(host) !== 6) fail('Enter a valid IPv6 address in brackets', 'bad-host');
        const hostname = host.toLowerCase();
        return {
            input: raw,
            kind: 'ipv6',
            hostname,
            port: port ?? defaultPort,
            explicitPort: port !== null,
            display: port !== null ? `[${hostname}]:${port}` : `[${hostname}]`
        };
    }

    if (raw.includes('[') || raw.includes(']')) fail('Enter a valid IPv6 address in brackets', 'bad-host');

    const colons = raw.split(':').length - 1;
    if (colons > 1) {
        // Either a bare IPv6 literal or garbage. A bare literal is accepted,
        // but a literal plus port must be bracketed — `2001:db8::20:4312` is
        // itself a valid address, so guessing would silently connect to the
        // wrong machine.
        if (isIP(raw) === 6) {
            if (raw.includes('%')) fail('IPv6 zone identifiers are not supported here', 'has-zone');
            const hostname = raw.toLowerCase();
            return {
                input: raw,
                kind: 'ipv6',
                hostname,
                port: defaultPort,
                explicitPort: false,
                display: `[${hostname}]`
            };
        }
        fail('Wrap IPv6 addresses in brackets, like [2001:db8::20]:4312', 'ambiguous-ipv6');
    }
    if (colons === 1) {
        const [head, tail] = raw.split(':');
        if (!head) fail('Enter a valid IP address or hostname', 'bad-host');
        host = head;
        port = parsePort(tail, 'the address');
    }

    if (host.includes('%')) fail('Addresses cannot contain percent signs', 'bad-host');

    if (isIP(host) === 4) {
        return {
            input: raw,
            kind: 'ipv4',
            hostname: host,
            port: port ?? defaultPort,
            explicitPort: port !== null,
            display: port !== null ? `${host}:${port}` : host
        };
    }

    // A dotted all-numeric host that is not a valid IPv4 literal is a typo,
    // not a hostname ("203.0.113" or "203.0.113.999").
    if (/^[\d.]+$/.test(host)) fail('Enter a complete IP address', 'bad-host');

    const hostname = normalizeDnsName(host);
    return {
        input: raw,
        kind: 'dns',
        hostname,
        port: port ?? defaultPort,
        explicitPort: port !== null,
        display: port !== null ? `${hostname}:${port}` : hostname
    };
}

// Expand an IPv6 literal to its eight 16-bit groups, resolving `::`
// compression and any embedded dotted-quad tail.
//
// Classifying IPv6 by string prefix does not work, and the failure is a
// security one rather than cosmetic: `::ffff:127.0.0.1` and
// `0:0:0:0:0:ffff:127.0.0.1` are the same loopback address, and
// `2001:db8::1` and `2001:0db8::1` are the same documentation address, but
// only one spelling of each starts with the prefix a string check looks for.
// Working from the expanded groups makes every spelling classify alike.
function expandIpv6(value) {
    if (isIP(value) !== 6) return null;
    let text = value;
    const groups = [];

    // A trailing dotted quad (::ffff:127.0.0.1) becomes two groups.
    const dotted = text.lastIndexOf(':');
    const tail = text.slice(dotted + 1);
    if (tail.includes('.')) {
        if (isIP(tail) !== 4) return null;
        const octets = tail.split('.').map(Number);
        text = `${text.slice(0, dotted + 1)}${((octets[0] << 8) | octets[1]).toString(16)}:`
            + `${((octets[2] << 8) | octets[3]).toString(16)}`;
    }

    const halves = text.split('::');
    if (halves.length > 2) return null;
    const head = halves[0] ? halves[0].split(':') : [];
    const rest = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : null;
    if (rest === null) {
        if (head.length !== 8) return null;
        groups.push(...head.map((part) => parseInt(part, 16)));
    } else {
        const fill = 8 - head.length - rest.length;
        if (fill < 0) return null;
        groups.push(...head.map((part) => parseInt(part, 16)));
        for (let i = 0; i < fill; i += 1) groups.push(0);
        groups.push(...rest.map((part) => parseInt(part, 16)));
    }
    if (groups.length !== 8 || groups.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff)) {
        return null;
    }
    return groups;
}

// Classify one IP literal. 'public' is the only class the public mesh may
// dial; 'loopback' | 'private' route to the existing LAN/Tailscale path;
// 'special' (unspecified, multicast, broadcast, documentation, benchmarking,
// reserved, v4-embedding transition schemes) is never dialable.
export function classifyPeerAddress(address) {
    if (typeof address !== 'string' || !address) return 'special';
    let value = address.trim().toLowerCase();
    const zone = value.indexOf('%');
    if (zone !== -1) value = value.slice(0, zone);

    // Any IPv4-mapped form, however it is spelled, is classified as the IPv4
    // address it carries — never as an unrelated IPv6 address.
    const groups = expandIpv6(value);
    if (groups && groups[0] === 0 && groups[1] === 0 && groups[2] === 0
        && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
        value = [
            groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff
        ].join('.');
    }

    if (isIP(value) === 4) {
        const octets = value.split('.').map(Number);
        const [a, b, c] = octets;
        if (a === 127) return 'loopback';
        if (a === 0) return 'special';                      // 0.0.0.0/8 unspecified
        if (a === 10) return 'private';
        if (a === 172 && b >= 16 && b <= 31) return 'private';
        if (a === 192 && b === 168) return 'private';
        if (a === 100 && b >= 64 && b <= 127) return 'private';   // CGNAT / Tailscale
        if (a === 169 && b === 254) return 'private';       // link-local incl. metadata
        if (a === 192 && b === 0 && c === 0) return 'special';    // 192.0.0.0/24 IETF
        if (a === 192 && b === 0 && c === 2) return 'special';    // TEST-NET-1
        if (a === 198 && b === 51 && c === 100) return 'special'; // TEST-NET-2
        if (a === 203 && b === 0 && c === 113) return 'special';  // TEST-NET-3
        if (a === 198 && (b === 18 || b === 19)) return 'special'; // benchmarking
        if (a >= 224) return 'special';                     // multicast + reserved + broadcast
        return 'public';
    }

    if (groups) {
        const [a, b] = groups;
        const allZeroExcept = (last) => groups.slice(0, 7).every((group) => group === 0)
            && groups[7] === last;
        if (allZeroExcept(1)) return 'loopback';            // ::1
        if (groups.every((group) => group === 0)) return 'special'; // ::
        // ::x.y.z.w and every other address inside ::/96 — deprecated
        // v4-compatible forms that carry an embedded IPv4 destination.
        if (groups.slice(0, 6).every((group) => group === 0)) return 'special';
        if ((a & 0xff00) === 0xff00) return 'special';      // ff00::/8 multicast
        if ((a & 0xffc0) === 0xfe80) return 'private';      // fe80::/10 link-local
        if ((a & 0xffc0) === 0xfec0) return 'private';      // fec0::/10 deprecated site-local
        if ((a & 0xfe00) === 0xfc00) return 'private';      // fc00::/7 ULA (incl. Tailscale)
        if (a === 0x2002) return 'special';                 // 6to4 embeds IPv4
        if (a === 0x0064 && b === 0xff9b) return 'special'; // NAT64 embeds IPv4
        if (a === 0x2001 && b === 0x0db8) return 'special'; // documentation
        if (a === 0x2001 && b === 0x0000) return 'special'; // Teredo embeds IPv4
        if (a === 0x2001 && b >= 0x0020 && b <= 0x002f) return 'special'; // ORCHIDv2
        return 'public';
    }

    return 'special';
}

function describeClass(kind) {
    switch (kind) {
        case 'loopback': return 'a loopback address';
        case 'private': return 'a private network address';
        case 'special': return 'a reserved address';
        default: return 'an address';
    }
}

// Resolve and validate a parsed endpoint for dialing.
//
// IP literals classify directly. DNS names resolve every A/AAAA answer
// server-side; for the public mesh every answer must be public, so a name
// whose answer set mixes in (or later rebinds to) a private or reserved
// address never produces a dialable result. The dial then uses the returned
// `pinnedAddress` — never a second resolution — while `hostname` is kept for
// TLS SNI/verification, and retries must call this again rather than reuse a
// stale pin.
//
// Returns { ...endpoint, mode: 'private' | 'public', addresses, pinnedAddress }.
export async function resolvePeerEndpoint(endpoint, { lookup = dns.promises.lookup } = {}) {
    if (!endpoint || typeof endpoint !== 'object' || !endpoint.kind) {
        fail('Enter an IP address or hostname', 'empty');
    }

    if (endpoint.kind === 'ipv4' || endpoint.kind === 'ipv6') {
        const kind = classifyPeerAddress(endpoint.hostname);
        if (kind === 'special') {
            fail(`${endpoint.display} is ${describeClass(kind)} and cannot be a Grid peer`, 'unroutable');
        }
        return {
            ...endpoint,
            mode: kind === 'public' ? 'public' : 'private',
            addresses: [endpoint.hostname],
            pinnedAddress: endpoint.hostname
        };
    }

    let answers;
    try {
        answers = await lookup(endpoint.hostname, { all: true, verbatim: true });
    } catch {
        fail(`Could not resolve ${endpoint.hostname}`, 'dns-failed');
    }
    const addresses = (Array.isArray(answers) ? answers : [])
        .map((entry) => (typeof entry === 'string' ? entry : entry?.address))
        .filter((address) => typeof address === 'string' && isIP(address) !== 0);
    if (addresses.length === 0) {
        fail(`Could not resolve ${endpoint.hostname}`, 'dns-failed');
    }

    const classes = addresses.map((address) => classifyPeerAddress(address));
    const nonPublic = classes.findIndex((kind) => kind !== 'public');
    if (nonPublic !== -1) {
        // All-private answers get a pointed hint (Tailscale MagicDNS names
        // land here); anything mixed is treated as hostile (rebinding).
        const allPrivate = classes.every((kind) => kind === 'private' || kind === 'loopback');
        if (allPrivate) {
            fail(`${endpoint.hostname} resolves to ${describeClass(classes[nonPublic])}; ` +
                'connect to private and Tailscale peers by their IP address instead', 'dns-private');
        }
        fail(`${endpoint.hostname} does not resolve to a public address`, 'dns-mixed');
    }

    // Prefer IPv4 for the pin: public IPv6 answers are commonly published for
    // machines whose inbound v6 is still firewalled, while a public A record
    // is usually deliberate. The full answer set is returned for diagnostics.
    const pinnedAddress = addresses.find((address) => isIP(address) === 4) ?? addresses[0];
    return {
        ...endpoint,
        mode: 'public',
        addresses,
        pinnedAddress
    };
}

export function formatPinnedHost(address) {
    return isIP(address) === 6 ? `[${address}]` : address;
}
