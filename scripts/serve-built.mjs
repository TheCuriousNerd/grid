// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

import { startServer } from '../server/server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function configuredPort(value = process.env.GRID_PORT) {
    if (value === undefined || value === '') return 312;
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('GRID_PORT must be an integer from 1 to 65535');
    }
    return port;
}

function configuredHttpsPort(httpPort, value = process.env.GRID_HTTPS_PORT) {
    if (value === undefined || value === '') {
        if (httpPort === 0) return 0;
        return httpPort >= 65535 ? httpPort - 1 : httpPort + 1;
    }
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('GRID_HTTPS_PORT must be an integer from 1 to 65535');
    }
    if (port === httpPort) {
        throw new Error('GRID_HTTPS_PORT must differ from GRID_PORT');
    }
    return port;
}

async function closeStarted(started) {
    for (const socket of started?.wss?.clients || []) {
        try { socket.terminate(); } catch { /* already closed */ }
    }
    await new Promise((resolve, reject) => {
        started.wss.close((error) => error ? reject(error) : resolve());
    });
    await new Promise((resolve, reject) => {
        started.server.close((error) => error ? reject(error) : resolve());
    });
}

const shutdowns = new WeakMap();

// The HTTP server owns the data-directory lock and any activated server add-on
// children. WebSocket upgrades outlive that listener, so close them first and
// then await server.close(), whose Grid wrapper resolves only after add-ons,
// P2P, checkpoint flushing, and lock release have completed.
export function stopBuiltServer(started) {
    if (!started) return Promise.resolve();
    const existing = shutdowns.get(started);
    if (existing) return existing;
    const shutdown = closeStarted(started);
    shutdowns.set(started, shutdown);
    return shutdown;
}

// A deliberate static launch path for remote/browser clients. The ordinary
// `npm run server` stays backend-only so `dev:full` continues to use Vite and
// source add-ons rather than a possibly stale dist/modules tree.
export async function startBuiltServer({
    port = configuredPort(),
    httpsPort = configuredHttpsPort(port),
    dataDir = process.env.GRID_DATA_DIR
        ? path.resolve(process.env.GRID_DATA_DIR)
        : null,
    staticDir = path.resolve(__dirname, '../dist')
} = {}) {
    const indexPath = path.join(staticDir, 'index.html');
    try {
        const stat = await fs.stat(indexPath);
        if (!stat.isFile()) throw new Error('not a file');
    } catch {
        throw new Error(
            `Built renderer not found at ${indexPath}. Run "npm run build" first.`
        );
    }

    const started = await startServer(port, dataDir, staticDir, {
        localHttps: {
            port: httpsPort,
            hosts: process.env.GRID_HTTPS_HOSTS || ''
        }
    });
    if (port !== 0 && started.port !== port) {
        await stopBuiltServer(started);
        throw new Error(
            `Port ${port} is already in use; Grid selected ${started.port}, ` +
            'so the reverse proxy would target the wrong process. Stop the ' +
            'conflict or set GRID_PORT and point the proxy at that same port.'
        );
    }
    if (httpsPort !== 0 && started.httpsPort !== httpsPort) {
        await stopBuiltServer(started);
        throw new Error(
            `HTTPS port ${httpsPort} is already in use; Grid selected ` +
            `${started.httpsPort}, so the phone URL would be ambiguous. Stop ` +
            'the conflict or set GRID_HTTPS_PORT to a free port.'
        );
    }
    return started;
}

// Install signal handling only for this standalone launch path. Embedders and
// tests keep explicit lifecycle control through startBuiltServer/stopBuiltServer.
export async function runBuiltServer({
    processRef = process,
    logger = console,
    ...startOptions
} = {}) {
    const started = await startBuiltServer(startOptions);
    let shutdownPromise = null;

    const removeSignalHandlers = () => {
        processRef.removeListener?.('SIGINT', onSignal);
        processRef.removeListener?.('SIGTERM', onSignal);
    };
    const shutdown = () => {
        if (!shutdownPromise) {
            removeSignalHandlers();
            shutdownPromise = stopBuiltServer(started).catch((error) => {
                logger.error?.(`Failed to stop built Grid: ${error.message}`);
                processRef.exitCode = 1;
                throw error;
            });
        }
        return shutdownPromise;
    };
    const onSignal = () => {
        void shutdown().catch(() => {
            // shutdown() already reported the failure and set a nonzero code.
        });
    };

    processRef.once?.('SIGINT', onSignal);
    processRef.once?.('SIGTERM', onSignal);
    return { started, shutdown };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    runBuiltServer().catch((error) => {
        console.error(`Failed to serve built Grid: ${error.message}`);
        process.exitCode = 1;
    });
}
