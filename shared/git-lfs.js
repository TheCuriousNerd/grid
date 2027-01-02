// Only object contents are portable. Never interpret commands, transfer URLs
// or local paths from attributes, .lfsconfig or an imported pointer.
const version = 'version https://git-lfs.github.com/spec/v1';
export const lfsPath = (oid) => `lfs/objects/${oid.slice(0, 2)}/${oid.slice(2, 4)}/${oid}`;

export function lfsPointer(bytes) {
    if (!bytes || bytes.length > 1024) return null;
    const lines = new TextDecoder().decode(bytes).replace(/\r\n/g, '\n').trimEnd().split('\n');
    if (lines[0] !== version) return null;
    const oid = lines.at(-2)?.match(/^oid sha256:([a-f0-9]{64})$/)?.[1];
    const size = Number(lines.at(-1)?.match(/^size (\d+)$/)?.[1]);
    if (!oid || !Number.isSafeInteger(size) || !lines.slice(1, -2).every(line => /^ext-\d+-\S+ .+/.test(line))) {
        throw new Error('Malformed Git LFS pointer');
    }
    return { oid, size, extended: lines.length > 3 };
}

export function pointerBytes(oid, size) {
    return new TextEncoder().encode(`${version}\noid sha256:${oid}\nsize ${size}\n`);
}
