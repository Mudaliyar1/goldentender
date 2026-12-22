import { setTimeout as sleep } from 'node:timers/promises';
import { findAlertMatches, processMail, queueSubscriberDigests } from './mail.js';

export function runMailWorker(config, signal) {
  async function run(task, interval) {
    while (!signal.aborted) {
      try {
        if (await task()) continue;
        await sleep(interval, undefined, { signal });
      } catch (error) {
        if (signal.aborted) return;
        console.error('Mail worker iteration failed', error.name, error.code || '');
        await sleep(5000, undefined, { signal }).catch(() => {});
      }
    }
  }
  return Promise.all([
    run(() => processMail(config), 2000),
    run(() => findAlertMatches(config), 5 * 60_000),
    run(async () => { await queueSubscriberDigests(config); return false; }, 30 * 60_000),
  ]);
}
