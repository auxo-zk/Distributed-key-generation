import { setBackend } from 'o1js';
import { CombinationProgram, runCombinationJob } from '../index.js';

/**
 * Process started by CombinationPool, which proves one job at a time
 */
setBackend('native');
let compiled = CombinationProgram.compile();

process.on('message', async (job: string) => {
    try {
        await compiled;
        process.send!({ result: await runCombinationJob(job) });
    } catch (error) {
        process.send!({ error: String(error) });
    }
});
