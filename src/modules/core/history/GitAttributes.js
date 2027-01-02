import { bytesText } from './GitFormat.js';

// Only evaluate filter assignments for paths Grid itself generates. No Git
// filters are executed. Unsupported rules must never silently inline a file.
function matches(pattern, path) {
    if (pattern.startsWith('/')) pattern = pattern.slice(1);
    else if (!pattern.includes('/')) path = path.split('/').at(-1);
    // Dynamic programming keeps adversarial sequences of '*' bounded.
    let row = new Uint8Array(path.length + 1);
    row[0] = 1;
    for (let i = 0; i < pattern.length; i++) {
        const token = pattern[i];
        const next = new Uint8Array(row.length);
        const globstar = pattern.startsWith('**', i) && (i === 0 || pattern[i - 1] === '/')
            && (i + 2 === pattern.length || pattern[i + 2] === '/');
        let character;
        if (token === '[') {
            const end = pattern.indexOf(']', i + 1);
            const range = pattern.slice(i + 1, end);
            if (end < 0 || !/^!?[\w.-]+$/.test(range)) throw new Error('Unsupported Git attribute pattern');
            character = new RegExp('^[' + range.replace(/^!/, '^') + ']$');
            i = end;
        }
        if (globstar && pattern[i + 2] === '/') {
            let reachable = false;
            for (let j = 0; j < row.length; j++) {
                reachable ||= !!row[j];
                next[j] = row[j] || (reachable && path[j - 1] === '/');
            }
            i += 2;
        } else if (token === '*') {
            if (globstar) i++;
            next[0] = row[0];
            for (let j = 1; j < row.length; j++) next[j] = row[j] || ((globstar || path[j - 1] !== '/') && next[j - 1]);
        } else {
            for (let j = 1; j < row.length; j++) {
                const c = path[j - 1];
                next[j] = row[j - 1] && (character ? c !== '/' && character.test(c) : token === '?' ? c !== '/' : c === token);
            }
        }
        row = next;
    }
    return !!row[path.length];
}

export function assetFilter(files) {
    const rules = [];
    for (const prefix of ['', 'assets/']) {
        const file = files.get(prefix + '.gitattributes');
        if (!file) continue;
        if (file.bytes.length > 65536) throw new Error('Git attributes are too large to safely evaluate');
        for (const line of bytesText(file.bytes).split(/\r?\n/)) {
            if (!line.trim() || line.trimStart().startsWith('#')) continue;
            const [pattern, ...attributes] = line.trim().split(/\s+/);
            const filter = attributes.reverse().find(value => /^(?:[-!]?filter|filter=.*)$/.test(value));
            if (!filter) continue;
            if (/^\[attr\]|[\\"]/.test(pattern) || pattern.length > 512 || rules.length >= 256) {
                throw new Error('Unsupported Git filter rules. Simplify .gitattributes in Git before backing up');
            }
            rules.push({ prefix, pattern, filter });
        }
    }
    return path => {
        let selected = null;
        for (const { prefix, pattern, filter } of rules) {
            if (path.startsWith(prefix) && matches(pattern, path.slice(prefix.length))) selected = filter;
        }
        if (selected && !['filter=lfs', '-filter', '!filter'].includes(selected)) {
            throw new Error('Grid cannot run custom Git filters');
        }
        return selected === 'filter=lfs';
    };
}
