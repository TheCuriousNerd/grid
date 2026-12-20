// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isIP } from 'node:net';

import forge from 'node-forge';

const TLS_DIRECTORY = '.grid-local-https';
const CA_KEY_FILE = 'ca-key.pem';
const CA_CERT_FILE = 'ca-cert.pem';
const SERVER_KEY_FILE = 'server-key.pem';
const SERVER_CERT_FILE = 'server-cert.pem';
const SERVER_NAMES_FILE = 'server-names.json';
const CERTIFICATE_FORMAT_VERSION = 2;
const DAY_MS = 24 * 60 * 60 * 1000;
const LEAF_RENEWAL_WINDOW_MS = 30 * DAY_MS;

function randomSerialNumber() {
    const bytes = crypto.randomBytes(16);
    // DER INTEGERs are signed. Keep the high bit clear and avoid zero so the
    // serial remains a positive, standards-compliant value.
    bytes[0] &= 0x7f;
    if (bytes.every((value) => value === 0)) bytes[bytes.length - 1] = 1;
    return bytes.toString('hex');
}

function atomicWrite(filename, content, mode) {
    const temporary = `${filename}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
        fs.writeFileSync(temporary, content, { mode });
        fs.renameSync(temporary, filename);
        fs.chmodSync(filename, mode);
    } finally {
        try { fs.unlinkSync(temporary); } catch { /* rename succeeded or write never started */ }
    }
}

function certificateDer(certificate) {
    const bytes = forge.asn1.toDer(
        forge.pki.certificateToAsn1(certificate)
    ).getBytes();
    return Buffer.from(bytes, 'binary');
}

function certificateFingerprint(der) {
    return crypto.createHash('sha256')
        .update(der)
        .digest('hex')
        .toUpperCase()
        .match(/.{2}/g)
        .join(':');
}

function matchingRsaKey(certificate, privateKey) {
    return certificate?.publicKey?.n?.compareTo?.(privateKey?.n) === 0
        && certificate?.publicKey?.e?.compareTo?.(privateKey?.e) === 0;
}

function readCertificatePair(keyPath, certificatePath) {
    const keyPem = fs.readFileSync(keyPath, 'utf8');
    const certPem = fs.readFileSync(certificatePath, 'utf8');
    const privateKey = forge.pki.privateKeyFromPem(keyPem);
    const certificate = forge.pki.certificateFromPem(certPem);
    if (!matchingRsaKey(certificate, privateKey)) {
        throw new Error(`Certificate and private key do not match: ${certificatePath}`);
    }
    return { keyPem, certPem, privateKey, certificate };
}

function createCa(tlsDir, now) {
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const certificate = forge.pki.createCertificate();
    certificate.publicKey = keys.publicKey;
    certificate.serialNumber = randomSerialNumber();
    certificate.validity.notBefore = new Date(now - DAY_MS);
    certificate.validity.notAfter = new Date(now + (10 * 365 * DAY_MS));
    const attributes = [
        { name: 'commonName', value: 'Grid Local HTTPS CA' },
        { name: 'organizationName', value: 'Grid Local' }
    ];
    certificate.setSubject(attributes);
    certificate.setIssuer(attributes);
    certificate.setExtensions([
        { name: 'basicConstraints', cA: true, critical: true },
        {
            name: 'keyUsage',
            keyCertSign: true,
            cRLSign: true,
            digitalSignature: true,
            critical: true
        },
        { name: 'subjectKeyIdentifier' }
    ]);
    certificate.sign(keys.privateKey, forge.md.sha256.create());

    const keyPem = forge.pki.privateKeyToPem(keys.privateKey);
    const certPem = forge.pki.certificateToPem(certificate);
    atomicWrite(path.join(tlsDir, CA_KEY_FILE), keyPem, 0o600);
    atomicWrite(path.join(tlsDir, CA_CERT_FILE), certPem, 0o644);
    return { keyPem, certPem, privateKey: keys.privateKey, certificate };
}

function loadOrCreateCa(tlsDir, now) {
    const keyPath = path.join(tlsDir, CA_KEY_FILE);
    const certPath = path.join(tlsDir, CA_CERT_FILE);
    const hasKey = fs.existsSync(keyPath);
    const hasCert = fs.existsSync(certPath);
    if (hasKey !== hasCert) {
        throw new Error(
            `Incomplete Grid local HTTPS identity in ${tlsDir}; restore or remove it on the host machine`
        );
    }
    if (!hasKey) return createCa(tlsDir, now);

    const pair = readCertificatePair(keyPath, certPath);
    if (pair.certificate.validity.notBefore.getTime() > now
        || pair.certificate.validity.notAfter.getTime() <= now + LEAF_RENEWAL_WINDOW_MS
        || !pair.certificate.verify(pair.certificate)) {
        throw new Error(
            `Grid local HTTPS CA in ${tlsDir} is invalid or expiring; replace it on the host machine`
        );
    }
    fs.chmodSync(keyPath, 0o600);
    return pair;
}

function loadOrCreateServerKey(tlsDir) {
    const keyPath = path.join(tlsDir, SERVER_KEY_FILE);
    if (fs.existsSync(keyPath)) {
        const keyPem = fs.readFileSync(keyPath, 'utf8');
        fs.chmodSync(keyPath, 0o600);
        return {
            keyPem,
            privateKey: forge.pki.privateKeyFromPem(keyPem)
        };
    }
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const keyPem = forge.pki.privateKeyToPem(keys.privateKey);
    atomicWrite(keyPath, keyPem, 0o600);
    return { keyPem, privateKey: keys.privateKey };
}

function normalizedNames(names = {}) {
    const dns = new Set(['localhost']);
    const ips = new Set(['127.0.0.1', '::1']);
    for (const value of names.dns || []) {
        const candidate = String(value || '').trim().toLowerCase().replace(/\.$/, '');
        if (!candidate || candidate.length > 253 || isIP(candidate) !== 0) continue;
        const valid = candidate.split('.').every((label) =>
            label.length > 0
            && label.length <= 63
            && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
        );
        if (!valid) continue;
        dns.add(candidate);
    }
    for (const value of names.ips || []) {
        const candidate = String(value || '').trim().split('%')[0];
        if (isIP(candidate) !== 0) ips.add(candidate);
    }
    return {
        dns: [...dns].sort(),
        ips: [...ips].sort()
    };
}

function createServerCertificate(tlsDir, ca, names, now) {
    const serverKey = loadOrCreateServerKey(tlsDir);
    const certificate = forge.pki.createCertificate();
    certificate.publicKey = forge.pki.rsa.setPublicKey(
        serverKey.privateKey.n,
        serverKey.privateKey.e
    );
    certificate.serialNumber = randomSerialNumber();
    certificate.validity.notBefore = new Date(now - DAY_MS);
    // 397 days stays within modern Apple/browser leaf-certificate limits.
    certificate.validity.notAfter = new Date(now + (397 * DAY_MS));
    certificate.setSubject([
        { name: 'commonName', value: names.dns[0] || names.ips[0] || 'Grid Local' },
        { name: 'organizationName', value: 'Grid Local' }
    ]);
    certificate.setIssuer(ca.certificate.subject.attributes);
    certificate.setExtensions([
        { name: 'basicConstraints', cA: false, critical: true },
        {
            name: 'keyUsage',
            digitalSignature: true,
            keyEncipherment: true,
            critical: true
        },
        { name: 'extKeyUsage', serverAuth: true },
        {
            name: 'subjectAltName',
            altNames: [
                ...names.dns.map((value) => ({ type: 2, value })),
                ...names.ips.map((ip) => ({ type: 7, ip }))
            ]
        },
        { name: 'subjectKeyIdentifier' }
    ]);
    certificate.sign(ca.privateKey, forge.md.sha256.create());

    const certPem = forge.pki.certificateToPem(certificate);
    atomicWrite(path.join(tlsDir, SERVER_CERT_FILE), certPem, 0o644);
    atomicWrite(path.join(tlsDir, SERVER_NAMES_FILE), JSON.stringify({
        version: CERTIFICATE_FORMAT_VERSION,
        ...names
    }, null, 2), 0o600);
    return {
        keyPem: serverKey.keyPem,
        certPem,
        privateKey: serverKey.privateKey,
        certificate
    };
}

function loadReusableServerCertificate(tlsDir, ca, names, now) {
    const keyPath = path.join(tlsDir, SERVER_KEY_FILE);
    const certPath = path.join(tlsDir, SERVER_CERT_FILE);
    const namesPath = path.join(tlsDir, SERVER_NAMES_FILE);
    if (!fs.existsSync(keyPath) || !fs.existsSync(certPath) || !fs.existsSync(namesPath)) {
        return null;
    }
    try {
        const savedNames = JSON.parse(fs.readFileSync(namesPath, 'utf8'));
        if (savedNames?.version !== CERTIFICATE_FORMAT_VERSION
            || JSON.stringify(savedNames.dns) !== JSON.stringify(names.dns)
            || JSON.stringify(savedNames.ips) !== JSON.stringify(names.ips)) {
            return null;
        }
        const pair = readCertificatePair(keyPath, certPath);
        if (pair.certificate.validity.notBefore.getTime() > now
            || pair.certificate.validity.notAfter.getTime() <= now + LEAF_RENEWAL_WINDOW_MS
            // node-forge defines parent.verify(child): this CA's public key
            // verifies the signature carried by the leaf certificate.
            || !ca.certificate.verify(pair.certificate)) {
            return null;
        }
        fs.chmodSync(keyPath, 0o600);
        return pair;
    } catch {
        return null;
    }
}

export function collectLocalHttpsNames({
    networkInterfaces = os.networkInterfaces(),
    hostname = os.hostname(),
    extraHosts = process.env.GRID_HTTPS_HOSTS || '',
    allowAddress = () => true
} = {}) {
    const dns = [];
    const ips = [];
    if (hostname) dns.push(hostname);
    for (const entries of Object.values(networkInterfaces || {})) {
        for (const entry of entries || []) {
            const address = String(entry?.address || '').split('%')[0];
            if (isIP(address) !== 0 && allowAddress(address)) ips.push(address);
        }
    }
    for (const raw of String(extraHosts || '').split(',')) {
        const candidate = raw.trim().replace(/^\[|\]$/g, '');
        if (!candidate) continue;
        if (isIP(candidate) !== 0) ips.push(candidate);
        else dns.push(candidate);
    }
    return normalizedNames({ dns, ips });
}

export function ensureLocalHttpsIdentity(dataDir, names, { now = Date.now() } = {}) {
    const tlsDir = path.join(dataDir, TLS_DIRECTORY);
    fs.mkdirSync(tlsDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(tlsDir, 0o700);

    const normalized = normalizedNames(names);
    const ca = loadOrCreateCa(tlsDir, now);
    const server = loadReusableServerCertificate(tlsDir, ca, normalized, now)
        || createServerCertificate(tlsDir, ca, normalized, now);
    const caDer = certificateDer(ca.certificate);
    return {
        key: server.keyPem,
        cert: server.certPem,
        ca: ca.certPem,
        caDer,
        caFingerprint: certificateFingerprint(caDer),
        names: normalized,
        directory: tlsDir
    };
}
