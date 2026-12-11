import { parentPort, workerData } from 'node:worker_threads';
import { readSheet } from 'read-excel-file/node';

try {
  parentPort.postMessage({ rows: await readSheet(Buffer.from(workerData)) });
} catch {
  parentPort.postMessage({ failed: true });
}
