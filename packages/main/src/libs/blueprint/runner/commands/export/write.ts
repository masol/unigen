import fsExtra from 'fs-extra';
import { writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { WriteJob, WriteResult } from './types.js';

export async function runJob(job: WriteJob): Promise<WriteResult> {
    await fsExtra.ensureDir(dirname(job.filePath));
    await writeFile(job.filePath, job.load(), 'utf8');

    const result: WriteResult = { filePath: job.filePath };

    if (job.codePath && job.loadCode) {
        const code = job.loadCode();
        if (code !== '') {
            await writeFile(job.codePath, code, 'utf8');
            result.codePath = job.codePath;
        }
    }

    return result;
}