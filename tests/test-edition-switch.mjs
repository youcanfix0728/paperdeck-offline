import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLocalTranslationWorker } from '../local-translation-worker.mjs';

test('serial worker reuses a matching edition, isolates a switch and recovers after cancellation', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pd-worker-'));
  const file = path.join(dir, 'echo.mjs');
  try {
    await writeFile(file, `import { createInterface } from 'node:readline';
      createInterface({input:process.stdin}).on('line', line => {
        const { wait } = JSON.parse(line);
        if (!wait) console.log(JSON.stringify({pid:process.pid, edition:process.env.PAPERDECK_WORKER_EDITION}));
      });`);
    const run = createLocalTranslationWorker(process.execPath, file, row => !!row.pid);
    const controller = new AbortController();
    const call = edition => run({}, controller.signal, edition);
    const results = await Promise.all(['medical','medical','base','medical'].map(call));
    assert.deepEqual(results.map(x => x.edition), ['medical','medical','base','medical']);
    assert.equal(results[0].pid, results[1].pid);
    const pending = run({wait:true},controller.signal,'medical');
    const next = new AbortController();
    const back = run({},next.signal,'base');
    controller.abort();
    await assert.rejects(pending, {name:'AbortError'});
    assert.equal((await back).edition,'base');
    const last = run({wait:true},next.signal,'base');
    next.abort();
    await assert.rejects(last, {name:'AbortError'});
  } finally {
    await rm(file,{force:true});
    await rm(dir,{recursive:true,force:true});
  }
});
