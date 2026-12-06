import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { attachOfflineTranslation } from '../zotero/export-addon/export.sys.mjs';

globalThis.IOUtils = {
  stat, read: readFile, write: writeFile,
  createUniqueDirectory: (parent, prefix) => mkdtemp(path.join(parent, prefix)),
  remove: (file, options) => rm(file, { recursive: options.recursive, force: options.ignoreAbsent }),
};
globalThis.PathUtils = { tempDir: tmpdir(), join: path.join };
globalThis.Components = {
  interfaces: { nsICryptoHash: {} },
  classes: { '@mozilla.org/security/hash;1': {
    createInstance() {
      const hash = createHash('sha256');
      return { SHA256: 'sha256', init() {}, update: data => hash.update(data), finish: () => hash.digest('latin1') };
    },
  } },
};

test('upload the selected PDF, attach under its parent, reuse it, and leave the original intact', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'paperdeck-zotero-test-'));
  try {
    const port = Number(process.env.PAPERDECK_TEST_EXPORT_PORT || 4173);
    const live = Boolean(process.env.PAPERDECK_TEST_EXPORT_PDF);
    const sourcePath = path.join(folder, 'original.pdf');
    const fixture = live ? await readFile(process.env.PAPERDECK_TEST_EXPORT_PDF) : Buffer.from('%PDF-1.7\nTest fixture');
    await writeFile(sourcePath, fixture);
    const original = {
      id: 2, key: 'ORIGINAL', parentID: 1, isAttachment: () => true,
      attachmentContentType: 'application/pdf', ...notes(), getFilePathAsync: async () => sourcePath,
    };
    const children = [original];
    const parentData = new Set();
    const parent = {
      id: 1, libraryID: 5, async loadDataType(type) { parentData.add(type); },
      getField() { assert(parentData.has('itemData')); return 'Fixture: PDF'; },
      getAttachments() { assert(parentData.has('childItems')); return children.map(item => item.id); },
    };
    let postCount = 0;
    const Zotero = {
      Prefs: { get: () => undefined },
      Items: { get: id => id === 1 ? parent : children.find(item => item.id === id),
        getAsync: async ids => children.filter(item => ids.includes(item.id)) },
      Libraries: { get: () => ({ editable: true, filesEditable: true }) },
      HTTP: { async request(method, url, opts) {
        assert.equal(new URL(url).origin, `http://127.0.0.1:${port}`);
        assert.equal(opts.followRedirects, false);
        if (live) {
          if (method === 'POST') {
            postCount++;
            assert.deepEqual(Buffer.from(opts.body), fixture);
          }
          const reply = await fetch(url, { method, headers: opts.headers, body: opts.body, redirect: 'manual' });
          return { status: reply.status,
            response: method === 'GET' ? await reply.json() : await reply.arrayBuffer(),
            getResponseHeader: name => reply.headers.get(name) };
        }
        if (method === 'GET') return { response: { localTranslation: true, version: '1.0.0-rc.6',
          translationPair: { target: 'ko', revision: 'c0ffee0facadeabc' } } };
        postCount++;
        assert.deepEqual(Buffer.from(opts.body), fixture);
        return { status: 200, response: Uint8Array.from(fixture).buffer,
          getResponseHeader: name => name === 'X-Paperdeck-Target' ? 'ko' : '{"translated":1}' };
      } },
      Attachments: { async importFromFile({ file, contentType, title, parentItemID }) {
        assert.equal(contentType, 'application/pdf');
        assert.equal(parentItemID, 1);
        assert.equal(title, '[KO] Fixture PDF.pdf');
        const stored = path.join(folder, title);
        await writeFile(stored, await readFile(file));
        const item = { id: 3, parentID: parentItemID, isAttachment: () => true, attachmentContentType: contentType,
          ...notes(), async saveTx() {}, getFilePathAsync: async () => stored };
        children.push(item);
        return item;
      } },
    };
    const first = await attachOfflineTranslation(Zotero, original, { port });
    assert.equal(first.reused, false);
    assert(first.metrics.translated >= 1);
    const repeated = await attachOfflineTranslation(Zotero, original, { port });
    assert.equal(repeated.reused, true);
    assert.equal(repeated.item.id, first.item.id);
    assert.equal(postCount, 1);
    assert.deepEqual(await readFile(sourcePath), fixture);
    await assert.rejects(attachOfflineTranslation(Zotero, first.item, { port }), /Choose the original PDF/);
    await assert.rejects(attachOfflineTranslation(Zotero, original, { port: 65536 }), /Choose one/);
  } finally {
    await rm(path.join(folder, '[KO] Fixture PDF.pdf'), { force: true });
    await rm(path.join(folder, 'original.pdf'), { force: true });
    const { rmdir } = await import('node:fs/promises');
    await rmdir(folder);
  }
});

function notes() {
  let loaded = false;
  let note = '';
  return {
    async loadDataType(type) { assert.equal(type, 'note'); loaded = true; },
    getNote() { assert(loaded); return note; },
    setNote(value) { assert(loaded); note = value; },
  };
}
