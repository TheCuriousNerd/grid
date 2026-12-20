// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import syncFs from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { startServer } from '../server/server.js';

// Chunked downloads periodically flush the partial file so a transfer can
// resume after a crash. That flush used to open the file read-only, which
// POSIX allows and Windows does not: FlushFileBuffers wants write access, so
// every download on Windows died with "EPERM: operation not permitted,
// fdatasync" while the same code worked everywhere else.

process.env.GRID_DISABLE_P2P = 'true';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const SESSION = '11111111-1111-4111-8111-111111111111';

function putChunk(port, hash, seq, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const request = http.request({
            host: '127.0.0.1',
            port,
            method: 'PUT',
            path: `/api/storage/partial/${hash}/${seq}`
                + `?total=1&size=${body.length}&chunkSize=${4 * 1024 * 1024}`,
            headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Length': body.length,
                'X-Grid-Partial-Session': SESSION,
                ...headers
            }
        }, (response) => {
            const parts = [];
            response.on('data', (chunk) => parts.push(chunk));
            response.on('end', () => resolve({
                status: response.statusCode,
                body: Buffer.concat(parts).toString()
            }));
        });
        request.on('error', reject);
        request.end(body);
    });
}

async function withServer(t, fn) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-partial-sync-'));
    const started = await startServer(21_000 + (process.pid % 9_000), dataDir);
    t.after(async () => {
        await new Promise((resolve) => started.wss.close(resolve));
        await new Promise((resolve) => started.server.close(resolve));
        await fs.rm(dataDir, { recursive: true, force: true });
    });
    return await fn(started, dataDir);
}

test('the durability checkpoint opens the partial file for writing', async (t) => {
    // Windows rejects a flush on a handle with no write access, so the mode
    // this uses is the whole bug.
    await withServer(t, async (started) => {
        const payload = Buffer.from('a chunk of a file being downloaded');
        const hash = sha256(payload);

        const opened = [];
        const realOpenSync = syncFs.openSync;
        syncFs.openSync = (target, flags, ...rest) => {
            if (typeof target === 'string' && target.includes('.part')) {
                opened.push({ target, flags });
            }
            return realOpenSync(target, flags, ...rest);
        };
        t.after(() => { syncFs.openSync = realOpenSync; });

        const response = await putChunk(started.port, hash, 0, payload);

        assert.equal(response.status, 200, response.body);
        const flushOpens = opened.filter(({ flags }) => flags === 'r' || flags === 'r+');
        assert.ok(flushOpens.length > 0, 'the checkpoint ran');
        assert.ok(
            flushOpens.every(({ flags }) => flags === 'r+'),
            `the partial must be opened for writing to be flushable on Windows, saw ${
                JSON.stringify(flushOpens.map((entry) => entry.flags))}`
        );
    });
});

test('a filesystem that refuses to flush does not fail the download', async (t) => {
    await withServer(t, async (started) => {
        const payload = Buffer.from('another chunk that must still land');
        const hash = sha256(payload);

        // Exactly what Windows raised before the open mode was fixed, and what
        // any filesystem refusing an on-demand flush would still raise.
        const realFdatasync = syncFs.fdatasyncSync;
        syncFs.fdatasyncSync = () => {
            const error = new Error('EPERM: operation not permitted, fdatasync');
            error.code = 'EPERM';
            throw error;
        };
        t.after(() => { syncFs.fdatasyncSync = realFdatasync; });

        const response = await putChunk(started.port, hash, 0, payload);

        // Losing the checkpoint costs resumability after a crash, never the
        // bytes themselves — so it must not surface as a failed transfer.
        assert.equal(response.status, 200,
            `an unflushable checkpoint must not fail the chunk: ${response.body}`);
        assert.ok(!/EPERM/.test(response.body), response.body);
    });
});
