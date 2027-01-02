import { runArchiveTask } from './GitBundle.js';

self.onmessage = async ({ data }) => {
    try {
        const result = await runArchiveTask(data);
        const buffers = new Set();
        if (result.buffer) buffers.add(result.buffer);
        for (const bytes of result.archive?.values() || []) buffers.add(bytes.buffer);
        for (const { body } of result.objects?.values() || []) buffers.add(body.buffer);
        self.postMessage({ result }, [...buffers]);
    } catch (error) {
        self.postMessage({ error: error.message || 'Git archive processing failed' });
    }
};
