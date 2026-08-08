import { WebSocketServer } from 'ws';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';

// Grid Code IDE server add-on.
//
// Hosts code-server as a private, loopback-only IDE for paired Grid profiles.
// The renderer talks to this host over the add-on WebSocket; code-server
// itself listens on a private unix socket with auth disabled and is reachable
// only through this add-on's token-path reverse proxy on 127.0.0.1 — the
// embedding iframe needs no login and no cookies.
//
// Setup is automatic: when no code-server binary is found (GRID_CODE_SERVER_BIN,
// a managed install, PATH, or Homebrew prefixes), the host downloads the
// pinned release below, verifies its SHA-256 and size, and installs it under
// the Grid data directory. Nothing is executed before the pin verifies.
//
// Security model (mirrors ext.ai-dev):
// - The add-on host only accepts loopback upgrades from trusted Grid renderer
//   origins; this file re-checks both before attaching a socket.
// - A profile must prove its P-256 identity against a fresh challenge and be
//   explicitly authorized once (in-window confirmation or a configured
//   pairing code) before it can install, start, or reach the IDE runtime.
// - Authorizing a profile is granting host access: code-server ships an
//   integrated terminal that runs as the Grid server's OS user.
// - The IDE endpoint is a per-start 192-bit capability token in the URL path;
//   the unix socket behind it lives in a 0700 directory, so neither other
//   machines nor other local users can reach the unauthenticated backend.

const IDE_PATH = '/api/addons/code-ide';
export const BOOTSTRAP_PURPOSE = 'grid-code-ide-bootstrap-v1';
const BOOTSTRAP_TTL_MS = 30_000;
const PAIRING_TTL_MS = 10 * 60 * 1000;
const MAX_BOOTSTRAP_ATTEMPTS = 4;
const MAX_SESSIONS = 8;
const SESSION_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const RUNTIME_IDLE_STOP_MS = 10 * 60 * 1000;
const RUNTIME_START_TIMEOUT_MS = 30_000;
// serve-web's first start downloads the matching VS Code server component
// from Microsoft before it begins serving; allow it far longer than a warm
// start needs.
const SERVE_WEB_START_TIMEOUT_MS = 10 * 60 * 1000;
const RUNTIME_STOP_GRACE_MS = 3_000;
const PROVISION_TIMEOUT_MS = 15 * 60 * 1000;

export const MAX_TRANSFER_BYTES = 25 * 1024 * 1024;
const MAX_DEFAULT_MESSAGE_BYTES = 256 * 1024;
const MAX_TRANSFER_MESSAGE_BYTES = Math.ceil(MAX_TRANSFER_BYTES * 4 / 3) + (64 * 1024);
const MAX_WORKSPACE_FILES = 1_000;
const MAX_WORKSPACE_ENTRIES = 8_000;
const MAX_WORKSPACE_DEPTH = 16;
// Dropped inventory folders may recreate their shape under `inventory/`, but
// only this far down; the renderer applies the same bound before sending.
const MAX_IMPORT_DIRECTORY_DEPTH = 8;

// Managed IDE backends. Two flavors:
// - 'code-server' (Coder's fork; macOS/Linux — it publishes no Windows build)
// - 'serve-web' (Microsoft's VS Code CLI running `code serve-web`; the only
//   first-party VS Code web server with Windows builds; its CLI downloads the
//   matching VS Code server component from Microsoft on first start)
// Versions, per-platform asset names, byte sizes, and SHA-256 digests are
// pinned at authoring time; the installer refuses anything that does not
// match bit-for-bit. Update each flavor's fields together.
export const MANAGED_RUNTIMES = Object.freeze({
    'code-server': Object.freeze({
        flavor: 'code-server',
        product: 'code-server',
        version: '4.117.0',
        baseUrl: 'https://github.com/coder/code-server/releases/download/v4.117.0/',
        archiveLayout: 'dir',
        binaryPath: Object.freeze(['bin', 'code-server']),
        assets: Object.freeze({
            'darwin-arm64': Object.freeze({
                file: 'code-server-4.117.0-macos-arm64.tar.gz',
                size: 117517998,
                sha256: '40d2a4a2e057c195dc84773891a49fec291f6cc400b0d54efaaac341a0219429'
            }),
            'darwin-x64': Object.freeze({
                file: 'code-server-4.117.0-macos-amd64.tar.gz',
                size: 119115098,
                sha256: '4739f333988badcbccea905088a1890d514922e643d19494ad3081d5d5a026ca'
            }),
            'linux-x64': Object.freeze({
                file: 'code-server-4.117.0-linux-amd64.tar.gz',
                size: 125810993,
                sha256: '5616650cc65a82046eb7ab24b794da6632a3292d07df06908800d75544962391'
            }),
            'linux-arm64': Object.freeze({
                file: 'code-server-4.117.0-linux-arm64.tar.gz',
                size: 125079995,
                sha256: '70d376cd554403f45311de207f828f58ddd91f23df73afaf0eaa7e50987936a6'
            })
        })
    }),
    'serve-web': Object.freeze({
        flavor: 'serve-web',
        product: 'VS Code',
        version: '1.130.0',
        baseUrl: 'https://update.code.visualstudio.com/commit:1b6a188127eeaf9194f945eb6eb89a657e93c54c/',
        archiveLayout: 'flat',
        assets: Object.freeze({
            'win32-x64': Object.freeze({
                file: 'cli-win32-x64/stable',
                binary: 'code.exe',
                size: 9545002,
                sha256: 'c814d25d1c3ba106266c2048f57c5107e9a0c05b69535efd9085e6420cb1ed8e'
            }),
            'win32-arm64': Object.freeze({
                file: 'cli-win32-arm64/stable',
                binary: 'code.exe',
                size: 8571425,
                sha256: 'a0e779096c7f7488b982af8919fee854c186553d47edac20a3c3430a8526c97b'
            }),
            'darwin-arm64': Object.freeze({
                file: 'cli-darwin-arm64/stable',
                binary: 'code',
                size: 8318822,
                sha256: '6a3dda80a310db0e449d37dcbb67922dc43095e97b5b2df4603bfea67b2cc054'
            }),
            'darwin-x64': Object.freeze({
                file: 'cli-darwin-x64/stable',
                binary: 'code',
                size: 9097223,
                sha256: '46ca80712f04810beaa20e9f518795c6460c37d6edd1a53f13ae9f3618856ee7'
            }),
            'linux-x64': Object.freeze({
                file: 'cli-linux-x64/stable',
                binary: 'code',
                size: 12033806,
                sha256: 'e673d01efc0fd6280013812f9404b7b1e270cbce6810f092cfabbdc3f8c7f549'
            }),
            'linux-arm64': Object.freeze({
                file: 'cli-linux-arm64/stable',
                binary: 'code',
                size: 11241025,
                sha256: 'ac553e7917f7e1a4a8b368d6f7710273b9eef9ddcfdb0a8276b13c2092c38a69'
            })
        })
    })
});
export const MANAGED_CODE_SERVER = MANAGED_RUNTIMES['code-server'];

export function defaultIdeFlavor(platform = process.platform, env = process.env) {
    const configured = env.GRID_CODE_IDE_BACKEND;
    if (configured && MANAGED_RUNTIMES[configured]) return configured;
    return platform === 'win32' ? 'serve-web' : 'code-server';
}

const WORKSPACE_MIME_TYPES = new Map([
    ['.js', 'text/javascript'],
    ['.mjs', 'text/javascript'],
    ['.cjs', 'text/javascript'],
    ['.ts', 'text/plain'],
    ['.json', 'application/json'],
    ['.md', 'text/markdown'],
    ['.css', 'text/css'],
    ['.txt', 'text/plain'],
    ['.html', 'text/html'],
    ['.htm', 'text/html'],
    ['.xml', 'application/xml'],
    ['.csv', 'text/csv'],
    ['.yaml', 'application/yaml'],
    ['.yml', 'application/yaml'],
    ['.svg', 'image/svg+xml'],
    ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'],
    ['.jpeg', 'image/jpeg'],
    ['.gif', 'image/gif'],
    ['.webp', 'image/webp'],
    ['.pdf', 'application/pdf'],
    ['.zip', 'application/zip'],
    ['.glb', 'model/gltf-binary'],
    ['.gltf', 'model/gltf+json'],
    ['.vrm', 'model/gltf-binary'],
    ['.mp3', 'audio/mpeg'],
    ['.wav', 'audio/wav'],
    ['.mp4', 'video/mp4'],
    ['.webm', 'video/webm']
]);

const WORKSPACE_README = `# Grid IDE workspace

This directory is the private per-profile workspace for Grid's Code IDE
module. code-server opens here by default.

- Files moved between Grid's inventory and this workspace are explicit
  copies made through the IDE window; nothing syncs on its own.
- The \`inventory/\` folder receives files imported from your Grid inventory.
- The integrated terminal runs as your OS user on this machine. Treat the
  IDE window with the same care as a local terminal.
`;

export function boundedText(value, limit = 4_000) {
    if (typeof value !== 'string') return '';
    return value.length > limit ? `${value.slice(0, limit)}\n… output truncated by Grid …` : value;
}

export function minimalChildEnvironment(source = process.env) {
    // code-server needs HOME (state), PATH, SHELL/USER (integrated terminal),
    // and locale/temp basics. Everything else stays out of the child.
    const allowed = [
        'HOME', 'PATH', 'SHELL', 'USER', 'LANG', 'LC_ALL', 'LC_CTYPE',
        'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'WINDIR', 'USERPROFILE',
        'APPDATA', 'LOCALAPPDATA', 'ComSpec'
    ];
    const env = {};
    for (const key of allowed) {
        if (typeof source[key] === 'string' && source[key]) env[key] = source[key];
    }
    env.NO_COLOR = '1';
    return env;
}

function writeHttpRejection(socket, status, message) {
    if (!socket?.writable) return;
    const body = `${message}\n`;
    socket.write(
        `HTTP/1.1 ${status} ${status === 404 ? 'Not Found' : 'Forbidden'}\r\n` +
        'Connection: close\r\n' +
        'Content-Type: text/plain; charset=utf-8\r\n' +
        `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
    );
    socket.destroy();
}

function isExpectedRendererOrigin(request, isTrustedBrowserOrigin) {
    const origin = request?.headers?.origin || '';
    if (!isTrustedBrowserOrigin(origin)) return false;
    try {
        const originUrl = new URL(origin);
        const requestHost = new URL(`http://${request.headers.host || 'localhost'}`);
        const explicit = String(process.env.GRID_CODE_IDE_ORIGINS || '')
            .split(',').map((value) => value.trim()).filter(Boolean);
        const allowed = new Set([
            'http://localhost:5173', 'http://127.0.0.1:5173',
            'http://localhost:4173', 'http://127.0.0.1:4173',
            `${originUrl.protocol}//localhost:${requestHost.port}`,
            `${originUrl.protocol}//127.0.0.1:${requestHost.port}`,
            ...explicit
        ]);
        return allowed.has(originUrl.origin);
    } catch {
        return false;
    }
}

function equalSecret(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const aa = Buffer.from(a);
    const bb = Buffer.from(b);
    return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function normalizedPublicKey(value) {
    const key = typeof value === 'string' ? value.toLowerCase() : '';
    return /^04[a-f0-9]{128}$/.test(key) ? key : null;
}

async function verifyBootstrapSignature(proof, expectedData) {
    const signer = normalizedPublicKey(proof?.signer);
    const signature = typeof proof?.signature === 'string' && /^[a-f0-9]{128}$/i.test(proof.signature)
        ? proof.signature.toLowerCase()
        : null;
    if (!signer || !signature || !proof?.data ||
        JSON.stringify(proof.data) !== JSON.stringify(expectedData)) {
        return null;
    }
    try {
        const publicKey = await crypto.webcrypto.subtle.importKey(
            'raw',
            Buffer.from(signer, 'hex'),
            { name: 'ECDSA', namedCurve: 'P-256' },
            false,
            ['verify']
        );
        const valid = await crypto.webcrypto.subtle.verify(
            { name: 'ECDSA', hash: 'SHA-256' },
            publicKey,
            Buffer.from(signature, 'hex'),
            new TextEncoder().encode(JSON.stringify(expectedData))
        );
        return valid ? signer : null;
    } catch {
        return null;
    }
}

export function safeImportFileName(value) {
    const basename = path.basename(String(value || 'file'))
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .replace(/[^a-zA-Z0-9._() -]/g, '_')
        .trim()
        .slice(0, 140);
    if (!basename || basename === '.' || basename === '..' || basename.startsWith('.')) {
        return 'file';
    }
    return basename;
}

// A dropped inventory folder keeps its shape under `inventory/`. Segments are
// sanitized like file names, except that a segment that does not survive
// sanitization is dropped instead of becoming a placeholder folder.
export function safeImportDirectory(value, { maxDepth = MAX_IMPORT_DIRECTORY_DEPTH } = {}) {
    const raw = Array.isArray(value) ? value : String(value ?? '').split(/[/\\]/);
    const segments = [];
    for (const entry of raw) {
        if (segments.length >= maxDepth) break;
        const cleaned = String(entry ?? '')
            .replace(/[\u0000-\u001f\u007f]/g, '')
            .replace(/[^a-zA-Z0-9._() -]/g, '_')
            .trim()
            .slice(0, 80);
        if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.startsWith('.')) continue;
        segments.push(cleaned);
    }
    return segments;
}

function workspaceMimeType(filename) {
    return WORKSPACE_MIME_TYPES.get(path.extname(filename).toLowerCase()) ||
        'application/octet-stream';
}

function spawnAndCollect(command, args, { env, timeoutMs = 6_000 } = {}) {
    return new Promise((resolve) => {
        let settled = false;
        let stdout = '';
        let stderr = '';
        let child;
        let timer;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };
        try {
            child = spawn(command, args, {
                shell: false,
                stdio: ['ignore', 'pipe', 'pipe'],
                env: env || minimalChildEnvironment()
            });
        } catch (error) {
            resolve({ ok: false, error });
            return;
        }
        timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* already exited */ }
            finish({ ok: false, error: new Error(`${path.basename(command)} check timed out`) });
        }, timeoutMs);
        timer.unref?.();
        child.stdout.on('data', (chunk) => {
            if (stdout.length < 32_768) stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk) => {
            if (stderr.length < 32_768) stderr += chunk.toString('utf8');
        });
        child.once('error', (error) => finish({ ok: false, error }));
        child.once('exit', (code, signal) => finish({
            ok: code === 0,
            code,
            signal,
            stdout: boundedText(stdout, 32_768),
            stderr: boundedText(stderr, 32_768)
        }));
    });
}

async function verifyBinary(candidate) {
    const result = await spawnAndCollect(candidate, ['--version']);
    if (!result.ok) {
        return {
            ok: false,
            failure: `${candidate}: ${result.error?.message || result.stderr || `exit ${result.code}`}`
        };
    }
    return {
        ok: true,
        version: (result.stdout || result.stderr || '').split('\n')[0].trim() || 'unknown'
    };
}

export async function resolveIdeBinary({
    flavor = 'code-server',
    configured = null,
    managedPath = null
} = {}) {
    const candidates = [];
    if (configured) candidates.push(configured);
    if (managedPath) candidates.push(managedPath);
    if (flavor === 'code-server') {
        // Validate PATH lookups by running --version instead of trusting
        // their existence; a Finder-launched packaged app has a minimal PATH,
        // so probe the common Homebrew prefixes explicitly as well.
        candidates.push('code-server');
        if (process.platform !== 'win32') {
            candidates.push('/opt/homebrew/bin/code-server', '/usr/local/bin/code-server');
        }
    }
    // serve-web deliberately probes only explicit and managed binaries: a
    // PATH `code` is usually the desktop VS Code shim, whose version drifts
    // from the pinned CLI this add-on expects.

    const seen = new Set();
    const failures = [];
    for (const candidate of candidates) {
        if (!candidate || seen.has(candidate)) continue;
        seen.add(candidate);
        if ((candidate.includes('/') || candidate.includes('\\')) && !fs.existsSync(candidate)) {
            failures.push(`${candidate}: not found`);
            continue;
        }
        const checked = await verifyBinary(candidate);
        if (checked.ok) return { binary: candidate, version: checked.version };
        failures.push(checked.failure);
    }
    const error = new Error(
        `No working ${flavor === 'serve-web' ? 'VS Code CLI' : 'code-server'} was found. ` +
        failures.join('; ')
    );
    error.code = 'IDE_BINARY_MISSING';
    throw error;
}

export async function resolveCodeServerBinary(
    configuredBin = process.env.GRID_CODE_SERVER_BIN,
    { managedPath = null } = {}
) {
    return await resolveIdeBinary({
        flavor: 'code-server',
        configured: configuredBin || null,
        managedPath
    });
}

export function isWindowsPipePath(value) {
    return typeof value === 'string' && /^\\\\[.?]\\pipe\\/.test(value);
}

// --- Managed provisioning --------------------------------------------------

async function downloadToFileWithHash(url, destination, { expectedSize, signal, onProgress }) {
    const response = await fetch(url, { redirect: 'follow', signal });
    if (!response.ok || !response.body) {
        throw new Error(`The code-server download failed (HTTP ${response.status})`);
    }
    const hash = crypto.createHash('sha256');
    let received = 0;
    const out = fs.createWriteStream(destination, { mode: 0o600, flags: 'wx' });
    const reader = response.body.getReader();
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            hash.update(value);
            received += value.length;
            if (expectedSize && received > expectedSize) {
                throw new Error('The code-server download exceeded its pinned size');
            }
            if (!out.write(value)) {
                await new Promise((resolve, reject) => {
                    out.once('drain', resolve);
                    out.once('error', reject);
                });
            }
            onProgress?.(received);
        }
        await new Promise((resolve, reject) => {
            out.once('error', reject);
            out.end(resolve);
        });
    } catch (error) {
        out.destroy();
        try { await reader.cancel(); } catch { /* stream already dead */ }
        throw error;
    }
    return { sha256: hash.digest('hex'), size: received };
}

function extractArchive(archivePath, destinationDir) {
    // bsdtar (macOS, Windows 10+) auto-detects gzip tarballs and zip files
    // with -xf; GNU tar auto-detects compression, and only ever sees the
    // Linux .tar.gz assets.
    return new Promise((resolve, reject) => {
        fs.mkdirSync(destinationDir, { recursive: true, mode: 0o700 });
        const child = spawn('tar', ['-xf', archivePath, '-C', destinationDir], {
            shell: false,
            stdio: ['ignore', 'ignore', 'pipe'],
            env: minimalChildEnvironment()
        });
        let stderr = '';
        child.stderr.on('data', (chunk) => {
            if (stderr.length < 8_192) stderr += chunk.toString('utf8');
        });
        child.once('error', reject);
        child.once('exit', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`Extracting the IDE archive failed: ${stderr.trim() || `tar exited ${code}`}`));
        });
    });
}

// --- Runtime: unix-socket code-server behind a token-path proxy ------------

function socketHttpRequest(socketPath, options) {
    return http.request({ socketPath, ...options });
}

function pollSocketReady(socketPath, deadline, isDead) {
    return new Promise((resolve, reject) => {
        const attempt = () => {
            const dead = isDead();
            if (dead) {
                reject(dead);
                return;
            }
            if (Date.now() > deadline) {
                reject(new Error('code-server did not become ready in time'));
                return;
            }
            const request = socketHttpRequest(socketPath, { path: '/healthz', timeout: 2_000 });
            request.once('response', (response) => {
                response.resume();
                resolve();
            });
            request.once('timeout', () => request.destroy(new Error('health probe timed out')));
            request.once('error', () => setTimeout(attempt, 250));
            request.end();
        };
        attempt();
    });
}

// Loopback HTTP server that forwards /t/<token>/… to a unix socket. The token
// is the only credential: requests without it are rejected before any bytes
// reach code-server, and responses carry no-referrer so the token cannot leak
// through Referer headers from embedded content.
export class TokenProxy {
    constructor({ socketPath, token, forwardPrefix = false, logger = console }) {
        this.socketPath = socketPath;
        this.token = token;
        this.prefix = `/t/${token}`;
        // serve-web is spawned with --server-base-path equal to the token
        // prefix so its absolute asset URLs stay tokenized; in that mode the
        // proxy validates the prefix but forwards the URL unchanged.
        this.forwardPrefix = forwardPrefix;
        this.logger = logger;
        this.server = null;
        this.port = null;
        this.connections = new Set();
    }

    _stripPrefix(url) {
        if (typeof url !== 'string' || url.length > 16_384) return null;
        if (!url.startsWith('/t/')) return null;
        const supplied = url.slice(0, this.prefix.length);
        const expected = Buffer.from(this.prefix);
        const candidate = Buffer.from(supplied);
        if (candidate.length !== expected.length ||
            !crypto.timingSafeEqual(candidate, expected)) {
            return null;
        }
        const rest = url.slice(this.prefix.length);
        if (rest === '') return { redirect: `${this.prefix}/` };
        if (!rest.startsWith('/') && !rest.startsWith('?')) return null;
        return { path: rest.startsWith('?') ? `/${rest}` : rest };
    }

    _forwardHeaders(headers, { upgrade = false } = {}) {
        const forwarded = { ...headers };
        delete forwarded.referer;
        if (this.forwardPrefix) {
            // serve-web sees the browser's own self-consistent Host/Origin
            // pair (both localhost:<proxy port>); rewriting them breaks its
            // remote-tunnel validation mid-stream.
            return forwarded;
        }
        // code-server validates Host/Origin agreement on websockets to block
        // cross-site socket hijacking; behind the trusted local proxy we pin
        // both to the same value.
        forwarded.host = 'localhost';
        if (upgrade) forwarded.origin = 'http://localhost';
        else delete forwarded.origin;
        return forwarded;
    }

    start() {
        return new Promise((resolve, reject) => {
            const server = http.createServer((req, res) => {
                const target = this._stripPrefix(req.url || '');
                if (target?.redirect) {
                    res.writeHead(302, { location: target.redirect, 'referrer-policy': 'no-referrer' });
                    res.end();
                    return;
                }
                if (!target) {
                    res.writeHead(403, { 'content-type': 'text/plain', 'referrer-policy': 'no-referrer' });
                    res.end('Forbidden\n');
                    return;
                }
                const proxied = socketHttpRequest(this.socketPath, {
                    path: this.forwardPrefix ? req.url : target.path,
                    method: req.method,
                    headers: this._forwardHeaders(req.headers)
                });
                proxied.once('response', (upstream) => {
                    const headers = { ...upstream.headers, 'referrer-policy': 'no-referrer' };
                    res.writeHead(upstream.statusCode || 502, headers);
                    upstream.pipe(res);
                });
                proxied.once('error', () => {
                    if (!res.headersSent) {
                        res.writeHead(502, { 'content-type': 'text/plain' });
                    }
                    res.end('The IDE backend is unavailable\n');
                });
                req.pipe(proxied);
                req.once('error', () => proxied.destroy());
            });

            server.on('upgrade', (req, socket, head) => {
                const target = this._stripPrefix(req.url || '');
                if (!target?.path) {
                    writeHttpRejection(socket, 403, 'Forbidden');
                    return;
                }
                const proxied = socketHttpRequest(this.socketPath, {
                    path: this.forwardPrefix ? req.url : target.path,
                    method: req.method,
                    headers: this._forwardHeaders(req.headers, { upgrade: true })
                });
                proxied.once('upgrade', (upstream, upstreamSocket, upstreamHead) => {
                    const lines = [
                        `HTTP/1.1 101 ${upstream.statusMessage || 'Switching Protocols'}`
                    ];
                    for (const [name, value] of Object.entries(upstream.headers)) {
                        for (const item of Array.isArray(value) ? value : [value]) {
                            lines.push(`${name}: ${item}`);
                        }
                    }
                    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
                    if (upstreamHead?.length) socket.write(upstreamHead);
                    if (head?.length) upstreamSocket.write(head);
                    upstreamSocket.pipe(socket);
                    socket.pipe(upstreamSocket);
                    const drop = () => {
                        upstreamSocket.destroy();
                        socket.destroy();
                    };
                    upstreamSocket.once('error', drop);
                    socket.once('error', drop);
                    upstreamSocket.once('close', drop);
                    socket.once('close', drop);
                });
                proxied.once('response', () => socket.destroy());
                proxied.once('error', () => socket.destroy());
                proxied.end();
            });

            server.on('connection', (connection) => {
                this.connections.add(connection);
                connection.once('close', () => this.connections.delete(connection));
            });
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => {
                this.server = server;
                this.port = server.address()?.port || null;
                resolve(this.port);
            });
        });
    }

    async stop() {
        const server = this.server;
        this.server = null;
        this.port = null;
        if (!server) return;
        for (const connection of this.connections) {
            try { connection.destroy(); } catch { /* already gone */ }
        }
        this.connections.clear();
        await new Promise((resolve) => server.close(() => resolve()));
    }
}

// Owns one spawned IDE backend process bound to one workspace directory,
// listening on a private unix socket (or Windows named pipe) behind a
// TokenProxy. Flavors: 'code-server' spawns Coder's code-server; 'serve-web'
// spawns Microsoft's VS Code CLI as `code serve-web`.
export class CodeServerRuntime {
    constructor({ binary, version, workspace, runtimeStateRoot, socketPath, flavor = 'code-server', logger = console }) {
        this.flavor = flavor === 'serve-web' ? 'serve-web' : 'code-server';
        this.binary = binary;
        this.version = version;
        this.workspace = workspace;
        this.runtimeStateRoot = runtimeStateRoot;
        this.socketPath = socketPath;
        this.logger = logger;
        this.child = null;
        this.proxy = null;
        this.port = null;
        this.url = null;
        this.startPromise = null;
        this.stopping = false;
        this.stderrTail = '';
        this.exitError = null;
    }

    get running() {
        return !!this.child && this.child.exitCode === null && !this.stopping && !!this.url;
    }

    async start() {
        if (this.startPromise) return await this.startPromise;
        if (this.running) return { port: this.port, url: this.url };
        this.startPromise = this._start().finally(() => { this.startPromise = null; });
        return await this.startPromise;
    }

    async _start() {
        const pipe = isWindowsPipePath(this.socketPath);
        if (!pipe) {
            const socketDir = path.dirname(this.socketPath);
            fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
            try { fs.chmodSync(socketDir, 0o700); } catch { /* non-POSIX filesystem */ }
            try { fs.unlinkSync(this.socketPath); } catch { /* no stale socket */ }
        }
        this.stopping = false;
        this.stderrTail = '';
        this.exitError = null;

        // Keep the backend's own settings, extensions, and logs inside Grid's
        // data directory instead of the user's global profile.
        const env = minimalChildEnvironment();
        const token = crypto.randomBytes(24).toString('base64url');
        let args;
        if (this.flavor === 'serve-web') {
            const serverData = path.join(this.runtimeStateRoot, 'server-data');
            const cliData = path.join(this.runtimeStateRoot, 'cli-data');
            fs.mkdirSync(serverData, { recursive: true, mode: 0o700 });
            fs.mkdirSync(cliData, { recursive: true, mode: 0o700 });
            args = [
                'serve-web',
                '--socket-path', this.socketPath,
                // The socket/pipe sits in a private location and the token
                // proxy is the only network entry, mirroring code-server's
                // `--auth none` posture.
                '--without-connection-token',
                // The workbench emits absolute asset URLs; anchoring its base
                // path at the token prefix keeps every request tokenized.
                '--server-base-path', `/t/${token}`,
                '--accept-server-license-terms',
                '--disable-telemetry',
                '--server-data-dir', serverData,
                '--cli-data-dir', cliData,
                '--default-folder', this.workspace
            ];
        } else {
            env.XDG_DATA_HOME = path.join(this.runtimeStateRoot, 'data');
            env.XDG_CONFIG_HOME = path.join(this.runtimeStateRoot, 'config');
            fs.mkdirSync(env.XDG_DATA_HOME, { recursive: true, mode: 0o700 });
            fs.mkdirSync(env.XDG_CONFIG_HOME, { recursive: true, mode: 0o700 });
            args = [
                '--auth', 'none',
                '--socket', this.socketPath,
                '--disable-telemetry',
                '--disable-update-check',
                '--disable-workspace-trust',
                this.workspace
            ];
        }

        const child = spawn(this.binary, args, {
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
            env
        });
        this.child = child;
        child.stdout.on('data', () => { /* readiness is probed over the socket */ });
        child.stderr.on('data', (chunk) => {
            this.stderrTail = boundedText(`${this.stderrTail}${chunk.toString('utf8')}`, 4_096);
        });
        child.once('error', (error) => {
            this.exitError = error;
            this._clear(child);
        });
        child.once('exit', (code, signal) => {
            this.exitError = this.exitError || new Error(
                this.stopping
                    ? 'The IDE backend stopped'
                    : `The IDE backend exited (${signal || code})` +
                        (this.stderrTail ? `: ${this.stderrTail.split('\n').slice(-3).join(' ')}` : '')
            );
            this._clear(child);
        });

        try {
            await pollSocketReady(
                this.socketPath,
                Date.now() + (this.flavor === 'serve-web'
                    ? SERVE_WEB_START_TIMEOUT_MS
                    : RUNTIME_START_TIMEOUT_MS),
                () => this.exitError
            );
            if (!pipe) {
                try { fs.chmodSync(this.socketPath, 0o600); } catch { /* dir mode already gates */ }
            }
            this.proxy = new TokenProxy({
                socketPath: this.socketPath,
                token,
                forwardPrefix: this.flavor === 'serve-web',
                logger: this.logger
            });
            const port = await this.proxy.start();
            if (this.child !== child) throw this.exitError || new Error('The IDE backend stopped during startup');
            this.port = port;
            // localhost (not 127.0.0.1) keeps the embed same-site with the
            // Grid renderer, so serve-web's SameSite=Strict secret cookies
            // work inside the iframe.
            this.url = `http://localhost:${port}${this.proxy.prefix}`;
        } catch (error) {
            await this.stop();
            throw error;
        }
        this.logger.log?.(
            `[Code IDE] code-server ${this.version} ready behind 127.0.0.1:${this.port}`
        );
        return { port: this.port, url: this.url };
    }

    _clear(child) {
        if (this.child !== child) return;
        this.child = null;
        this.port = null;
        this.url = null;
    }

    async stop() {
        const proxy = this.proxy;
        this.proxy = null;
        if (proxy) await proxy.stop();
        const child = this.child;
        if (!child || child.exitCode !== null) {
            this._clear(child);
            this._removeSocketFile();
            return;
        }
        this.stopping = true;
        await new Promise((resolve) => {
            const killTimer = setTimeout(() => {
                try { child.kill('SIGKILL'); } catch { /* already exited */ }
            }, RUNTIME_STOP_GRACE_MS);
            killTimer.unref?.();
            child.once('exit', () => {
                clearTimeout(killTimer);
                resolve();
            });
            try {
                child.kill('SIGTERM');
            } catch {
                clearTimeout(killTimer);
                resolve();
            }
        });
        this._clear(child);
        this.stopping = false;
        this._removeSocketFile();
    }

    _removeSocketFile() {
        if (isWindowsPipePath(this.socketPath)) return;
        try { fs.unlinkSync(this.socketPath); } catch { /* already gone */ }
    }
}

export class IdeHost {
    constructor({
        dataDir,
        enabled = true,
        authorizedProfiles = null,
        pairingCode = process.env.GRID_CODE_IDE_PAIRING_CODE || null,
        flavor = defaultIdeFlavor(),
        binary = null,
        runtimeFactory = null,
        managedRuntime = null,
        logger = console
    }) {
        this.enabled = enabled === true;
        this.dataDir = dataDir;
        this.logger = logger;
        this.stateRoot = path.join(dataDir, '.addons', 'code-ide');
        this.workspaceRoot = path.join(this.stateRoot, 'workspaces');
        this.runtimeStateRoot = path.join(this.stateRoot, 'code-server');
        this.managedRoot = path.join(this.stateRoot, 'runtime');
        this.authorizedProfilesFile = path.join(this.stateRoot, 'authorized-profiles.json');
        this.flavor = MANAGED_RUNTIMES[flavor] ? flavor : 'code-server';
        this.configuredBinary = binary || (this.flavor === 'serve-web'
            ? process.env.GRID_VSCODE_CLI_BIN || null
            : process.env.GRID_CODE_SERVER_BIN || null);
        this.runtimeFactory = runtimeFactory;
        this.managedRuntime = managedRuntime || MANAGED_RUNTIMES[this.flavor];
        this.binaryInfo = null;
        this.provisionPromise = null;
        this.provisionAbort = null;
        this.provisionState = null;
        this.authorizedProfiles = new Set();
        const configuredProfiles = authorizedProfiles ||
            String(process.env.GRID_CODE_IDE_PROFILE || '')
                .split(',').map((value) => value.trim()).filter(Boolean);
        for (const value of configuredProfiles) {
            const key = normalizedPublicKey(value);
            if (key) this.authorizedProfiles.add(key);
        }
        this.staticPairingCode = typeof pairingCode === 'string' && pairingCode.length >= 8
            ? pairingCode
            : null;
        this.sessions = new Map();
        this.runtimes = new Map();
        this.closed = false;
        this.sweepTimer = setInterval(() => this._sweepSessions(), 60_000);
        this.sweepTimer.unref?.();
        if (this.enabled) {
            fs.mkdirSync(this.workspaceRoot, { recursive: true, mode: 0o700 });
            this._loadAuthorizedProfiles();
        }
    }

    _loadAuthorizedProfiles() {
        try {
            const parsed = JSON.parse(fs.readFileSync(this.authorizedProfilesFile, 'utf8'));
            for (const value of parsed?.publicKeys || []) {
                const key = normalizedPublicKey(value);
                if (key) this.authorizedProfiles.add(key);
            }
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                this.logger.warn?.(`[Code IDE] Could not read paired-profile state: ${error.message}`);
            }
        }
    }

    _persistAuthorizedProfiles() {
        fs.mkdirSync(this.stateRoot, { recursive: true, mode: 0o700 });
        const temp = `${this.authorizedProfilesFile}.${crypto.randomUUID()}.tmp`;
        fs.writeFileSync(temp, JSON.stringify({
            version: 1,
            publicKeys: [...this.authorizedProfiles].sort()
        }, null, 2), { mode: 0o600 });
        fs.renameSync(temp, this.authorizedProfilesFile);
        try { fs.chmodSync(this.authorizedProfilesFile, 0o600); } catch { /* non-POSIX filesystem */ }
    }

    _createPairingConfirmation(ws, signer, profileId) {
        const confirmation = {
            token: crypto.randomBytes(24).toString('base64url'),
            signer,
            profileId,
            expiresAt: Date.now() + PAIRING_TTL_MS
        };
        // Scoped to one socket, one signed identity, and one profile id; only
        // useful together with a fresh signed bootstrap challenge.
        ws.idePairingConfirmation = confirmation;
        return confirmation;
    }

    attachSocket(ws) {
        if (!this.enabled || this.closed) {
            ws.close(1013, 'The Code IDE add-on is unavailable');
            return;
        }
        ws.ideSession = null;
        ws.ideBootstrapAttempts = 0;
        ws.idePairingConfirmation = null;
        ws.ideConnecting = false;
        const connectTimer = setTimeout(() => {
            if (!ws.ideSession) ws.close(1008, 'Connect a Code IDE session first');
        }, 30_000);
        connectTimer.unref?.();
        this._issueBootstrapChallenge(ws);

        ws.on('error', () => { /* close handler owns cleanup */ });
        ws.on('message', (raw) => {
            let message;
            try { message = JSON.parse(raw.toString('utf8')); } catch {
                ws.close(1008, 'Malformed Code IDE message');
                return;
            }
            const maxMessageBytes = message?.type === 'workspace/import'
                ? MAX_TRANSFER_MESSAGE_BYTES
                : MAX_DEFAULT_MESSAGE_BYTES;
            if (raw.length > maxMessageBytes) {
                ws.close(1009, 'Message is too large');
                return;
            }
            if (!ws.ideSession) {
                if (message?.type !== 'session/connect') {
                    ws.close(1008, 'Connect a Code IDE session first');
                    return;
                }
                if (ws.ideConnecting) {
                    ws.close(1008, 'A Code IDE session connection is already in progress');
                    return;
                }
                ws.ideConnecting = true;
                void this._connectSession(ws, message.payload || {}).then(() => {
                    if (ws.ideSession) clearTimeout(connectTimer);
                }).catch(() => {
                    ws.close(1008, 'The Code IDE profile proof was rejected');
                }).finally(() => {
                    ws.ideConnecting = false;
                });
                return;
            }
            void this._handleMessage(ws, message).catch((error) => {
                this._result(ws, message?.requestId, false, null, error);
            });
        });
        ws.once('close', () => {
            clearTimeout(connectTimer);
            ws.ideChallenge = null;
            ws.idePairingConfirmation = null;
            const session = ws.ideSession;
            if (!session) return;
            session.sockets.delete(ws);
            session.lastSeenAt = Date.now();
            if (session.sockets.size === 0) this._scheduleRuntimeIdleStop(session.workspaceKey);
        });
    }

    _issueBootstrapChallenge(ws) {
        const challenge = {
            purpose: BOOTSTRAP_PURPOSE,
            challengeId: crypto.randomUUID(),
            nonce: crypto.randomBytes(32).toString('base64url'),
            expiresAt: Date.now() + BOOTSTRAP_TTL_MS
        };
        ws.ideChallenge = challenge;
        this._send(ws, { type: 'session/challenge', payload: challenge });
        return challenge;
    }

    async _connectSession(ws, payload) {
        let session = null;
        let issuedSecret = null;
        if (payload.sessionId || payload.sessionSecret) {
            const candidate = this.sessions.get(payload.sessionId);
            if (!candidate || !equalSecret(candidate.secret, payload.sessionSecret)) {
                ws.close(1008, 'The Code IDE session is no longer valid');
                return;
            }
            session = candidate;
        } else {
            const challenge = ws.ideChallenge;
            // Consume before async verification so one proof cannot race
            // itself on the same socket.
            ws.ideChallenge = null;
            if (!challenge || challenge.expiresAt < Date.now()) {
                throw new Error('The Code IDE bootstrap challenge expired');
            }
            const profileId = typeof payload.profileId === 'string' &&
                /^[a-zA-Z0-9-]{8,64}$/.test(payload.profileId)
                ? payload.profileId
                : null;
            const expectedData = { ...challenge, profileId };
            const signer = await verifyBootstrapSignature(payload.proof, expectedData);
            if (!signer) throw new Error('The Code IDE profile signature is invalid');

            if (!this.authorizedProfiles.has(signer)) {
                let paired = false;
                if (this.staticPairingCode) {
                    const suppliedPairingCode = typeof payload.pairingCode === 'string'
                        ? payload.pairingCode
                        : '';
                    paired = equalSecret(suppliedPairingCode, this.staticPairingCode);
                    if (!paired) {
                        if (suppliedPairingCode) ws.ideBootstrapAttempts += 1;
                        if (ws.ideBootstrapAttempts >= MAX_BOOTSTRAP_ATTEMPTS) {
                            throw new Error('Code IDE pairing failed too many times');
                        }
                        this._send(ws, {
                            type: 'session/pairing-required',
                            payload: {
                                mode: 'code',
                                message: 'Enter the Code IDE pairing code configured for this Grid server.',
                                attemptsRemaining: MAX_BOOTSTRAP_ATTEMPTS - ws.ideBootstrapAttempts
                            }
                        });
                        this._issueBootstrapChallenge(ws);
                        return;
                    }
                } else {
                    const suppliedToken = typeof payload.confirmationToken === 'string'
                        ? payload.confirmationToken
                        : '';
                    const confirmation = ws.idePairingConfirmation;
                    paired = !!confirmation &&
                        confirmation.expiresAt >= Date.now() &&
                        confirmation.signer === signer &&
                        confirmation.profileId === profileId &&
                        equalSecret(suppliedToken, confirmation.token);
                    if (!paired) {
                        if (suppliedToken) ws.ideBootstrapAttempts += 1;
                        ws.idePairingConfirmation = null;
                        if (ws.ideBootstrapAttempts >= MAX_BOOTSTRAP_ATTEMPTS) {
                            throw new Error('Code IDE pairing failed too many times');
                        }
                        const nextConfirmation = this._createPairingConfirmation(ws, signer, profileId);
                        this._send(ws, {
                            type: 'session/pairing-required',
                            payload: {
                                mode: 'confirm',
                                confirmationToken: nextConfirmation.token,
                                expiresAt: nextConfirmation.expiresAt,
                                message: 'Authorize the Code IDE for this unlocked Grid profile. ' +
                                    'This grants the IDE window (including its terminal) access to this computer.',
                                attemptsRemaining: MAX_BOOTSTRAP_ATTEMPTS - ws.ideBootstrapAttempts
                            }
                        });
                        this._issueBootstrapChallenge(ws);
                        return;
                    }
                }
                ws.idePairingConfirmation = null;
                ws.ideBootstrapAttempts = 0;
                this.authorizedProfiles.add(signer);
                this._persistAuthorizedProfiles();
            }
            ws.idePairingConfirmation = null;

            this._sweepSessions();
            if (this.sessions.size >= MAX_SESSIONS) {
                ws.close(1013, 'Too many Code IDE sessions');
                return;
            }
            const sessionId = crypto.randomUUID();
            issuedSecret = crypto.randomBytes(32).toString('base64url');
            session = {
                id: sessionId,
                secret: issuedSecret,
                ownerPublicKey: signer,
                profileId,
                workspaceKey: crypto.createHash('sha256').update(signer).digest('hex').slice(0, 40),
                sockets: new Set(),
                createdAt: Date.now(),
                lastSeenAt: Date.now(),
                workspace: null
            };
            this.sessions.set(sessionId, session);
        }

        session.sockets.add(ws);
        session.lastSeenAt = Date.now();
        ws.ideSession = session;
        this._cancelRuntimeIdleStop(session.workspaceKey);
        this._send(ws, {
            type: 'session/ready',
            payload: {
                sessionId: session.id,
                ...(issuedSecret ? { sessionSecret: issuedSecret } : {}),
                ownerPublicKey: session.ownerPublicKey,
                profileId: session.profileId,
                workspaceKey: session.workspaceKey
            }
        });
    }

    async _handleMessage(ws, message) {
        const session = ws.ideSession;
        session.lastSeenAt = Date.now();
        const payload = message?.payload && typeof message.payload === 'object'
            ? message.payload
            : {};
        switch (message?.type) {
            case 'status/read':
                this._result(ws, message.requestId, true, await this._status(session));
                break;
            case 'runtime/install':
                this._result(ws, message.requestId, true, await this._installManagedRuntime(session));
                break;
            case 'runtime/cancel':
                this.provisionAbort?.abort();
                this._result(ws, message.requestId, true, { cancelled: true });
                break;
            case 'ide/start':
                this._result(ws, message.requestId, true, await this._startIde(session));
                break;
            case 'ide/stop':
                this._result(ws, message.requestId, true, await this._stopIde(session));
                break;
            case 'workspace/list':
                this._result(ws, message.requestId, true, this._listWorkspace(session));
                break;
            case 'workspace/read':
                this._result(ws, message.requestId, true, this._readWorkspaceFile(session, payload.path));
                break;
            case 'workspace/import':
                this._result(ws, message.requestId, true, this._importWorkspaceFile(session, payload));
                break;
            default:
                throw new Error('Unsupported Code IDE request');
        }
    }

    // --- Managed runtime ---------------------------------------------------

    _managedAsset() {
        const key = `${process.platform}-${process.arch}`;
        const asset = this.managedRuntime?.assets?.[key] || null;
        return asset ? { key, ...asset } : null;
    }

    _managedDir() {
        const spec = this.managedRuntime || {};
        return path.join(
            this.managedRoot,
            `${spec.flavor || 'code-server'}-${spec.version || 'unknown'}`
        );
    }

    _managedBinaryPath() {
        const spec = this.managedRuntime || {};
        if ((spec.archiveLayout || 'dir') === 'flat') {
            const asset = this._managedAsset();
            return path.join(this._managedDir(), asset?.binary || 'code');
        }
        return path.join(this._managedDir(), ...(spec.binaryPath || ['bin', 'code-server']));
    }

    _managedSummary() {
        const asset = this._managedAsset();
        const spec = this.managedRuntime || {};
        return {
            supported: !!asset,
            flavor: spec.flavor || this.flavor,
            product: spec.product || 'code-server',
            version: spec.version || null,
            sizeMb: asset ? Math.max(1, Math.round(asset.size / (1024 * 1024))) : null,
            host: asset ? new URL(spec.baseUrl).host : null,
            installed: fs.existsSync(this._managedBinaryPath())
        };
    }

    _pushProvisionProgress(phase, extra = {}) {
        this.provisionState = { phase, at: Date.now(), ...extra };
        const message = {
            type: 'runtime/progress',
            payload: {
                phase,
                version: this.managedRuntime?.version || null,
                ...extra
            }
        };
        for (const session of this.sessions.values()) {
            for (const ws of session.sockets) this._send(ws, message);
        }
    }

    async _installManagedRuntime() {
        if (this.provisionPromise) return await this.provisionPromise;
        const asset = this._managedAsset();
        const product = this.managedRuntime?.product || 'code-server';
        if (!asset) {
            throw new Error(
                `${product} has no build for this platform`
            );
        }
        if (!/^[a-f0-9]{64}$/.test(asset.sha256 || '')) {
            throw new Error(`The managed ${product} release has no valid pinned digest`);
        }
        this.provisionAbort = new AbortController();
        const abortTimer = setTimeout(() => this.provisionAbort?.abort(), PROVISION_TIMEOUT_MS);
        abortTimer.unref?.();
        this.provisionPromise = (async () => {
            const finalBinary = this._managedBinaryPath();
            const existing = fs.existsSync(finalBinary) ? await verifyBinary(finalBinary) : { ok: false };
            if (existing.ok) {
                this.binaryInfo = null;
                return { installed: true, binary: finalBinary, version: existing.version };
            }
            fs.mkdirSync(this.managedRoot, { recursive: true, mode: 0o700 });
            const url = `${this.managedRuntime.baseUrl}${asset.file}`;
            const archive = path.join(this.managedRoot, `.download-${crypto.randomUUID()}.archive`);
            const extractDir = path.join(this.managedRoot, `.extract-${crypto.randomUUID()}`);
            try {
                this._pushProvisionProgress('download', { receivedBytes: 0, totalBytes: asset.size });
                let lastPushed = 0;
                const downloaded = await downloadToFileWithHash(url, archive, {
                    expectedSize: asset.size,
                    signal: this.provisionAbort.signal,
                    onProgress: (receivedBytes) => {
                        if (receivedBytes - lastPushed < 2 * 1024 * 1024) return;
                        lastPushed = receivedBytes;
                        this._pushProvisionProgress('download', {
                            receivedBytes,
                            totalBytes: asset.size
                        });
                    }
                });
                this._pushProvisionProgress('verify', { totalBytes: asset.size });
                if (downloaded.size !== asset.size || downloaded.sha256 !== asset.sha256) {
                    throw new Error(
                        `The downloaded ${product} release did not match its pinned digest; refusing to install it`
                    );
                }
                this._pushProvisionProgress('extract', {});
                await extractArchive(archive, extractDir);
                const finalDir = this._managedDir();
                if ((this.managedRuntime?.archiveLayout || 'dir') === 'flat') {
                    // The archive holds a single flat binary (the VS Code CLI).
                    const binaryName = asset.binary || 'code';
                    const extracted = path.join(extractDir, binaryName);
                    const extractedStat = fs.existsSync(extracted) ? fs.lstatSync(extracted) : null;
                    if (!extractedStat?.isFile()) {
                        throw new Error(`The ${product} archive did not contain the expected binary`);
                    }
                    fs.rmSync(finalDir, { recursive: true, force: true });
                    fs.mkdirSync(finalDir, { recursive: true, mode: 0o700 });
                    fs.renameSync(extracted, path.join(finalDir, binaryName));
                    if (process.platform !== 'win32') {
                        fs.chmodSync(path.join(finalDir, binaryName), 0o755);
                    }
                } else {
                    const entries = fs.readdirSync(extractDir, { withFileTypes: true })
                        .filter((entry) => entry.isDirectory());
                    const inner = entries.length === 1
                        ? path.join(extractDir, entries[0].name)
                        : null;
                    const binaryPath = this.managedRuntime?.binaryPath || ['bin', 'code-server'];
                    if (!inner || !fs.existsSync(path.join(inner, ...binaryPath))) {
                        throw new Error(`The ${product} archive did not contain the expected layout`);
                    }
                    fs.rmSync(finalDir, { recursive: true, force: true });
                    fs.renameSync(inner, finalDir);
                }
                const checked = await verifyBinary(finalBinary);
                if (!checked.ok) {
                    fs.rmSync(finalDir, { recursive: true, force: true });
                    throw new Error(`The installed ${product} failed its version check: ${checked.failure}`);
                }
                this.binaryInfo = null;
                this._pushProvisionProgress('done', { version: checked.version });
                this.logger.log?.(`[Code IDE] Installed managed ${product} ${checked.version}`);
                return { installed: true, binary: finalBinary, version: checked.version };
            } catch (error) {
                const reason = this.provisionAbort?.signal?.aborted
                    ? `The ${product} download was cancelled`
                    : boundedText(error?.message || `Installing ${product} failed`, 2_000);
                this._pushProvisionProgress('error', { message: reason });
                throw new Error(reason);
            } finally {
                clearTimeout(abortTimer);
                fs.rmSync(archive, { force: true });
                fs.rmSync(extractDir, { recursive: true, force: true });
            }
        })();
        try {
            return await this.provisionPromise;
        } finally {
            this.provisionPromise = null;
            this.provisionAbort = null;
        }
    }

    async _binaryStatus() {
        if (this.binaryInfo) return { available: true, ...this.binaryInfo };
        try {
            this.binaryInfo = await resolveIdeBinary({
                flavor: this.flavor,
                configured: this.configuredBinary,
                managedPath: this._managedBinaryPath()
            });
            return { available: true, ...this.binaryInfo };
        } catch (error) {
            return { available: false, error: boundedText(error.message, 2_000) };
        }
    }

    async _status(session) {
        const workspace = this._ensureWorkspace(session);
        const record = this.runtimes.get(session.workspaceKey);
        const running = !!record?.runtime?.running;
        const binary = await this._binaryStatus();
        return {
            flavor: this.flavor,
            binary: binary.available
                ? { available: true, version: binary.version }
                : { available: false, error: binary.error },
            managed: this._managedSummary(),
            provisioning: this.provisionPromise
                ? { active: true, ...this.provisionState }
                : null,
            running,
            port: running ? record.runtime.port : null,
            url: running ? record.runtime.url : null,
            workspaceFolder: workspace
        };
    }

    _socketPathFor(workspaceKey, platform = process.platform) {
        // sun_path is ~104 bytes on macOS, so sockets cannot live under the
        // (long) Grid data directory; use a private 0700 directory in tmp,
        // keyed by data dir + profile so parallel Grid servers never collide.
        // Windows uses a named pipe, which the OS scopes per session.
        const digest = crypto.createHash('sha256')
            .update(`${this.stateRoot}:${workspaceKey}`)
            .digest('hex')
            .slice(0, 16);
        if (platform === 'win32') return `\\\\.\\pipe\\grid-ide-${digest}`;
        return path.join(os.tmpdir(), `grid-ide-${digest}`, 'ide.sock');
    }

    async _startIde(session) {
        if (this.closed) throw new Error('Grid is shutting down');
        const workspace = this._ensureWorkspace(session);
        let record = this.runtimes.get(session.workspaceKey);
        if (!record) {
            record = { runtime: null, stopTimer: null };
            this.runtimes.set(session.workspaceKey, record);
        }
        this._cancelRuntimeIdleStop(session.workspaceKey);
        if (!record.runtime || !record.runtime.running) {
            const socketPath = this._socketPathFor(session.workspaceKey);
            if (this.runtimeFactory) {
                record.runtime = await this.runtimeFactory({ session, workspace, socketPath });
            } else {
                const binary = await this._binaryStatus();
                if (!binary.available) {
                    const managed = this._managedSummary();
                    throw new Error(managed.supported
                        ? `${managed.product} is not installed yet; run the automatic install first`
                        : binary.error);
                }
                record.runtime = new CodeServerRuntime({
                    binary: binary.binary,
                    version: binary.version,
                    workspace,
                    runtimeStateRoot: path.join(this.runtimeStateRoot, session.workspaceKey),
                    socketPath,
                    flavor: this.flavor,
                    logger: this.logger
                });
            }
            await record.runtime.start();
        }
        return await this._status(session);
    }

    async _stopIde(session) {
        const record = this.runtimes.get(session.workspaceKey);
        this._cancelRuntimeIdleStop(session.workspaceKey);
        if (record?.runtime) await record.runtime.stop();
        this.runtimes.delete(session.workspaceKey);
        return await this._status(session);
    }

    _scheduleRuntimeIdleStop(workspaceKey) {
        for (const session of this.sessions.values()) {
            if (session.workspaceKey === workspaceKey && session.sockets.size > 0) return;
        }
        const record = this.runtimes.get(workspaceKey);
        if (!record?.runtime) return;
        clearTimeout(record.stopTimer);
        record.stopTimer = setTimeout(() => {
            void record.runtime?.stop().then(() => {
                if (this.runtimes.get(workspaceKey) === record) this.runtimes.delete(workspaceKey);
            });
        }, RUNTIME_IDLE_STOP_MS);
        record.stopTimer.unref?.();
    }

    _cancelRuntimeIdleStop(workspaceKey) {
        const record = this.runtimes.get(workspaceKey);
        if (record?.stopTimer) {
            clearTimeout(record.stopTimer);
            record.stopTimer = null;
        }
    }

    _sweepSessions() {
        const now = Date.now();
        for (const [id, session] of this.sessions) {
            if (session.sockets.size === 0 && now - session.lastSeenAt > SESSION_IDLE_TTL_MS) {
                this.sessions.delete(id);
                this._scheduleRuntimeIdleStop(session.workspaceKey);
            }
        }
    }

    _ensureWorkspace(session) {
        if (session.workspace) {
            try {
                const root = fs.realpathSync(this.workspaceRoot);
                const cached = fs.realpathSync(session.workspace);
                if (cached.startsWith(`${root}${path.sep}`) &&
                    fs.lstatSync(session.workspace).isDirectory() &&
                    !fs.lstatSync(session.workspace).isSymbolicLink()) {
                    session.workspace = cached;
                    return cached;
                }
            } catch { /* recreate a removed or invalid cached workspace below */ }
            session.workspace = null;
        }
        const workspaceName = String(session.workspaceKey || '');
        if (!/^[a-zA-Z0-9_-]{1,160}$/.test(workspaceName)) {
            throw new Error('The Code IDE workspace identity is invalid');
        }
        fs.mkdirSync(this.workspaceRoot, { recursive: true, mode: 0o700 });
        const root = fs.realpathSync(this.workspaceRoot);
        const workspaceCandidate = path.join(root, workspaceName);
        fs.mkdirSync(workspaceCandidate, { recursive: true, mode: 0o700 });
        const workspaceStat = fs.lstatSync(workspaceCandidate);
        const workspace = fs.realpathSync(workspaceCandidate);
        if (workspaceStat.isSymbolicLink() || !workspaceStat.isDirectory() ||
            !workspace.startsWith(`${root}${path.sep}`)) {
            throw new Error('The Code IDE workspace must be a regular private directory');
        }
        const inventoryDir = path.join(workspace, 'inventory');
        fs.mkdirSync(inventoryDir, { recursive: true, mode: 0o700 });
        const inventoryStat = fs.lstatSync(inventoryDir);
        if (inventoryStat.isSymbolicLink() || !inventoryStat.isDirectory() ||
            !fs.realpathSync(inventoryDir).startsWith(`${workspace}${path.sep}`)) {
            throw new Error('The Code IDE inventory folder must be a regular workspace directory');
        }
        const readmePath = path.join(workspace, 'README.md');
        try {
            const stat = fs.lstatSync(readmePath);
            if (stat.isSymbolicLink() || !stat.isFile()) {
                throw new Error('Code IDE workspace entries must be regular files');
            }
        } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
            fs.writeFileSync(readmePath, WORKSPACE_README, { flag: 'wx', mode: 0o600 });
        }
        session.workspace = fs.realpathSync(workspace);
        return session.workspace;
    }

    _resolveWorkspacePath(session, relativePath, { mustExist = true } = {}) {
        const workspace = this._ensureWorkspace(session);
        if (typeof relativePath !== 'string' || !relativePath ||
            relativePath.length > 1_024 || relativePath.includes('\0') ||
            path.isAbsolute(relativePath) || /^[a-zA-Z]:[\\/]/.test(relativePath)) {
            throw new Error('Choose a workspace file');
        }
        const segments = relativePath.replace(/\\/g, '/').split('/');
        if (segments.some((segment) =>
            !segment || segment === '.' || segment === '..' ||
            segment.startsWith('.') || segment === 'node_modules')) {
            throw new Error('The workspace path is outside the IDE workspace');
        }
        const lexical = path.resolve(workspace, ...segments);
        if (lexical === workspace || !lexical.startsWith(`${workspace}${path.sep}`)) {
            throw new Error('The workspace path is outside the IDE workspace');
        }
        if (!mustExist) return { workspace, resolved: lexical, segments };

        let current = workspace;
        for (const segment of segments) {
            current = path.join(current, segment);
            let stat;
            try {
                stat = fs.lstatSync(current);
            } catch (error) {
                if (error?.code === 'ENOENT') throw new Error('The workspace file does not exist');
                throw error;
            }
            if (stat.isSymbolicLink()) {
                throw new Error('Workspace symbolic links cannot be transferred');
            }
        }
        const canonical = fs.realpathSync(current);
        if (!canonical.startsWith(`${workspace}${path.sep}`)) {
            throw new Error('The workspace path resolves outside the IDE workspace');
        }
        const stat = fs.lstatSync(canonical);
        if (!stat.isFile()) throw new Error('The workspace item is not a regular file');
        return {
            workspace,
            resolved: canonical,
            relative: path.relative(workspace, canonical).split(path.sep).join('/'),
            stat
        };
    }

    _listWorkspace(session) {
        const workspace = this._ensureWorkspace(session);
        const files = [];
        const queue = [{ directory: workspace, depth: 0 }];
        let visitedEntries = 0;
        let truncated = false;
        while (queue.length) {
            const { directory, depth } = queue.shift();
            let entries;
            try {
                entries = fs.readdirSync(directory, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const entry of entries) {
                if (visitedEntries >= MAX_WORKSPACE_ENTRIES) {
                    truncated = true;
                    break;
                }
                visitedEntries += 1;
                if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
                const absolute = path.join(directory, entry.name);
                try {
                    const lstat = fs.lstatSync(absolute);
                    if (lstat.isSymbolicLink()) continue;
                    if (lstat.isDirectory()) {
                        if (depth < MAX_WORKSPACE_DEPTH) {
                            queue.push({ directory: absolute, depth: depth + 1 });
                        } else {
                            truncated = true;
                        }
                        continue;
                    }
                    if (!lstat.isFile()) continue;
                    const canonical = fs.realpathSync(absolute);
                    if (!canonical.startsWith(`${workspace}${path.sep}`)) continue;
                    const relative = path.relative(workspace, canonical).split(path.sep).join('/');
                    if (!relative || relative.length > 1_024) {
                        truncated = true;
                        continue;
                    }
                    const stat = fs.statSync(canonical);
                    files.push({
                        path: relative,
                        name: path.posix.basename(relative),
                        size: stat.size,
                        mimeType: workspaceMimeType(relative),
                        modifiedAt: stat.mtimeMs,
                        exportable: stat.size <= MAX_TRANSFER_BYTES
                    });
                } catch { /* the file changed during the bounded scan */ }
            }
            if (truncated && visitedEntries >= MAX_WORKSPACE_ENTRIES) break;
        }
        if (queue.length) truncated = true;
        files.sort((a, b) => a.path.localeCompare(b.path));
        if (files.length > MAX_WORKSPACE_FILES) truncated = true;
        return { files: files.slice(0, MAX_WORKSPACE_FILES), truncated };
    }

    _readWorkspaceFile(session, relativePath) {
        const { resolved, relative, stat } = this._resolveWorkspacePath(session, relativePath);
        if (stat.size > MAX_TRANSFER_BYTES) {
            throw new Error(
                `Files over ${Math.floor(MAX_TRANSFER_BYTES / (1024 * 1024))} MB cannot be sent to the inventory`
            );
        }
        const noFollow = process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW || 0);
        const descriptor = fs.openSync(resolved, fs.constants.O_RDONLY | noFollow);
        try {
            const open = fs.fstatSync(descriptor);
            if (!open.isFile() || open.size > MAX_TRANSFER_BYTES) {
                throw new Error('The workspace file changed while it was being read');
            }
            const bytes = Buffer.allocUnsafe(open.size);
            let offset = 0;
            while (offset < bytes.length) {
                const read = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset);
                if (read === 0) break;
                offset += read;
            }
            return {
                path: relative,
                name: path.posix.basename(relative),
                size: offset,
                mimeType: workspaceMimeType(relative),
                modifiedAt: open.mtimeMs,
                data: bytes.subarray(0, offset).toString('base64')
            };
        } finally {
            fs.closeSync(descriptor);
        }
    }

    // Walk `inventory/` and each dropped folder segment one level at a time,
    // creating what is missing. A recursive mkdir would resolve the components
    // that already exist, so a symlink planted anywhere along the path — the
    // IDE's own terminal can create one — would have it build, and then write
    // into, a directory outside the sandbox before any realpath check could
    // refuse the import. A missing level is created with a non-recursive
    // mkdir, which fails outright if the name has meanwhile appeared as a
    // symlink, and every level that already exists must be a real directory.
    _openImportDirectory(workspace, segments) {
        let current = workspace;
        for (const segment of ['inventory', ...segments]) {
            current = path.join(current, segment);
            try {
                fs.mkdirSync(current, { mode: 0o700 });
            } catch (error) {
                if (error?.code !== 'EEXIST') throw error;
            }
            const stat = fs.lstatSync(current);
            if (stat.isSymbolicLink() || !stat.isDirectory()) {
                throw new Error('The import folder resolves outside the workspace');
            }
        }
        // Confirms the whole walk in one step, including a workspace root that
        // is itself reached through a link.
        const resolvedRoot = fs.realpathSync(path.join(workspace, 'inventory'));
        const resolvedTarget = fs.realpathSync(current);
        if (resolvedTarget !== resolvedRoot &&
            !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
            throw new Error('The import folder resolves outside the workspace');
        }
        return current;
    }

    _importWorkspaceFile(session, payload) {
        const workspace = this._ensureWorkspace(session);
        const encoded = typeof payload.data === 'string' ? payload.data : null;
        if (encoded == null || !/^[a-zA-Z0-9+/]*={0,2}$/.test(encoded)) {
            throw new Error('The imported file payload is invalid');
        }
        if (encoded.length > Math.ceil(MAX_TRANSFER_BYTES * 4 / 3) + 4) {
            throw new Error(
                `Files over ${Math.floor(MAX_TRANSFER_BYTES / (1024 * 1024))} MB cannot be imported`
            );
        }
        const bytes = Buffer.from(encoded, 'base64');
        if (bytes.length > MAX_TRANSFER_BYTES) {
            throw new Error(
                `Files over ${Math.floor(MAX_TRANSFER_BYTES / (1024 * 1024))} MB cannot be imported`
            );
        }
        const segments = safeImportDirectory(payload.directory);
        const targetDir = this._openImportDirectory(workspace, segments);
        const relativeDir = segments.length ? `${segments.join('/')}/` : '';
        const safeName = safeImportFileName(payload.name);
        const extension = path.extname(safeName);
        const stem = safeName.slice(0, safeName.length - extension.length) || 'file';
        const noFollow = process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW || 0);
        for (let attempt = 0; attempt < 200; attempt++) {
            const candidateName = attempt === 0 ? safeName : `${stem} (${attempt + 1})${extension}`;
            const target = path.join(targetDir, candidateName);
            let descriptor;
            try {
                descriptor = fs.openSync(
                    target,
                    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
                    0o600
                );
            } catch (error) {
                if (error?.code === 'EEXIST') continue;
                throw error;
            }
            try {
                // The directory walk validated every level, but nothing pins
                // them between that walk and this open. Confirm the file that
                // was actually created is inside the workspace before any bytes
                // reach it, and take it back out if it is not.
                const written = fs.realpathSync(target);
                if (!written.startsWith(fs.realpathSync(workspace) + path.sep)) {
                    fs.unlinkSync(target);
                    throw new Error('The import folder resolves outside the workspace');
                }
                let offset = 0;
                while (offset < bytes.length) {
                    offset += fs.writeSync(descriptor, bytes, offset, bytes.length - offset, offset);
                }
            } finally {
                fs.closeSync(descriptor);
            }
            return {
                path: `inventory/${relativeDir}${candidateName}`,
                name: candidateName,
                size: bytes.length
            };
        }
        throw new Error('Too many imported files share this name');
    }

    _send(ws, message) {
        if (ws.readyState !== 1) return;
        try {
            ws.send(JSON.stringify(message));
        } catch { /* the peer went away mid-send */ }
    }

    _result(ws, requestId, ok, value = null, error = null) {
        if (!requestId) return;
        this._send(ws, {
            type: 'request/result',
            requestId,
            ok,
            ...(ok ? { value } : {
                error: { message: boundedText(error?.message || 'The Code IDE request failed', 4_000) }
            })
        });
    }

    async close() {
        if (this.closed) return;
        this.closed = true;
        clearInterval(this.sweepTimer);
        this.provisionAbort?.abort();
        for (const session of this.sessions.values()) {
            for (const ws of session.sockets) {
                try { ws.close(1001, 'Grid is shutting down'); } catch { /* already closed */ }
            }
        }
        this.sessions.clear();
        const stops = [];
        for (const record of this.runtimes.values()) {
            clearTimeout(record.stopTimer);
            if (record.runtime) stops.push(record.runtime.stop());
        }
        this.runtimes.clear();
        await Promise.allSettled(stops);
    }
}

export function createIdeHost(options) {
    const host = new IdeHost(options);
    // Base64 expands the largest allowed 25 MB transfer to about 34 MB. The
    // host validates the decoded size again before writing any bytes.
    const wss = new WebSocketServer({ noServer: true, maxPayload: 36 * 1024 * 1024 });
    wss.on('connection', (ws) => host.attachSocket(ws));
    host.wss = wss;

    host.handleUpgrade = (request, socket, head, { isLoopbackAddress, isTrustedBrowserOrigin }) => {
        if (!host.enabled) {
            writeHttpRejection(socket, 404, 'The Code IDE add-on is disabled');
            return;
        }
        if (!isLoopbackAddress(request.socket.remoteAddress) ||
            !isTrustedBrowserOrigin(request.headers.origin || '')) {
            writeHttpRejection(socket, 403, 'The Code IDE is available only to this local Grid renderer');
            return;
        }
        wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request));
    };

    const closeHost = host.close.bind(host);
    let wssClosed = false;
    host.close = async () => {
        await closeHost();
        if (wssClosed) return;
        wssClosed = true;
        for (const client of wss.clients) {
            try { client.terminate(); } catch { /* already closed */ }
        }
        await new Promise((resolve) => {
            if (wss.clients.size === 0) wss.close(() => resolve());
            else {
                wss.close(() => resolve());
                setTimeout(resolve, 1_000).unref?.();
            }
        });
    };
    return host;
}

// Generic Grid server add-ons export this factory. Grid core only discovers
// the manifest, validates the namespaced route, and delegates upgrades and
// lifecycle here.
export async function createServerAddon({
    dataDir,
    isLoopbackAddress,
    isTrustedBrowserOrigin
}) {
    const host = createIdeHost({ dataDir, enabled: true });
    return {
        host,
        handleUpgrade(request, socket, head) {
            if (!isExpectedRendererOrigin(request, isTrustedBrowserOrigin)) {
                writeHttpRejection(socket, 403, 'The Code IDE accepts only the configured local Grid renderer');
                return;
            }
            host.handleUpgrade(request, socket, head, {
                isLoopbackAddress,
                isTrustedBrowserOrigin
            });
        },
        async close() {
            await host.close();
        }
    };
}

export { IDE_PATH };
