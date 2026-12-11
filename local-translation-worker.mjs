import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// A short paragraph and a full page with glossary retries have different CPU costs.
export function localTranslationTimeoutMs(blocks, withTerms = false) {
  const chars = blocks.reduce((total, block) => total + block.text.length, 0);
  const estimate = 12000 + chars * (withTerms ? 14 : 8) + blocks.length * (withTerms ? 450 : 250);
  return Math.min(180000, Math.max(30000, estimate));
}

// Each request is one page. Keep the model in one worker and serialize access
// instead of letting multiple page requests start competing inference processes.
function validTranslation(result) {
  return [result.translations, result.partial, result.skipped].every(Array.isArray);
}

export function createLocalTranslationWorker(python, script, validate = validTranslation) {
  let worker = null;
  let active = null;
  const queue = [];
  process.once('exit', () => worker?.child.kill());

  function finish(job, error, result) {
    job.signal.removeEventListener('abort', job.abort);
    if (error) job.reject(error);
    else job.resolve(result);
  }

  function retire(instance, error) {
    if (worker !== instance) return;
    worker = null;
    instance.lines.close();
    instance.child.stdin.destroy();
    instance.child.kill();
    const job = active;
    active = null;
    if (job) finish(job, error);
    pump();
  }

  function start(edition) {
    const child = spawn(python, [script, '--stream'], {
      env: { ...process.env, PAPERDECK_WORKER_EDITION: edition },
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const instance = { child, lines, edition, error: '' };
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      instance.error = (instance.error + chunk).slice(-1000);
    });
    child.once('error', (error) => retire(instance, error));
    child.stdin.on('error', (error) => retire(instance, error));
    child.once('close', (code) => retire(instance, new Error(instance.error.trim() || `Translation worker exited (${code})`)));
    lines.on('line', (line) => {
      if (worker !== instance || !active) return;
      let result;
      try {
        result = JSON.parse(line);
        if (!validate(result)) {
          throw new Error('Invalid local worker response');
        }
      } catch (error) {
        retire(instance, error);
        return;
      }
      const job = active;
      active = null;
      finish(job, null, result);
      pump();
    });
    return instance;
  }

  function pump() {
    if (active || !queue.length) return;
    // Retire only an idle process. This also clears model-dependent glossary caches.
    if (worker && worker.edition !== queue[0].edition) {
      const old = worker;
      worker = null;
      old.lines.close();
      old.child.stdin.destroy();
      old.child.kill();
    }
    active = queue.shift();
    try {
      worker ||= start(active.edition);
      worker.child.stdin.write(JSON.stringify(active.blocks) + '\n');
    } catch (error) {
      if (worker) {
        retire(worker, error);
      } else {
        const job = active;
        active = null;
        finish(job, error);
        pump();
      }
    }
  }

  return function translate(blocks, signal, edition = 'base') {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const job = { blocks, resolve, reject, signal, edition };
      job.abort = () => {
        if (active === job) {
          // The model call is synchronous in Python. Stop it when a page is
          // abandoned so the next visible page can start promptly.
          retire(worker, signal.reason);
          return;
        }
        const index = queue.indexOf(job);
        if (index !== -1) {
          queue.splice(index, 1);
          finish(job, signal.reason);
        }
      };
      signal.addEventListener('abort', job.abort, { once: true });
      queue.push(job);
      pump();
    });
  };
}
