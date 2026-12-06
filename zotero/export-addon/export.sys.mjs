/* global Components, IOUtils, PathUtils, TextDecoder */
const commandLabel = 'Translate Offline with Paperdeck';
const cancelLabel = 'Cancel Paperdeck translation';
const tag = 'Paperdeck export';
const jobs = new Map();

function attachmentFor(items) {
  const item = items?.length === 1 && items[0];
  return item?.isAttachment() && item.parentID && !item.deleted &&
    item.attachmentContentType === 'application/pdf' ? item : null;
}

function titleFor(title, target) {
  const clean = title.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 110);
  return `[${target.toUpperCase()}] ${clean || 'Paperdeck'}.pdf`;
}

function hashBytes(bytes) {
  const hash = Components.classes['@mozilla.org/security/hash;1'].createInstance(Components.interfaces.nsICryptoHash);
  hash.init(hash.SHA256);
  hash.update(bytes, bytes.length);
  return Array.from(hash.finish(false), char => char.charCodeAt(0).toString(16).padStart(2, '0')).join('');
}

function serverPort(Zotero) {
  const port = Zotero.Prefs.get('extensions.paperdeck.exportPort', true) ?? 4173;
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 4173;
}

export async function attachOfflineTranslation(Zotero, attachment, { port = serverPort(Zotero) } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !attachmentFor([attachment])) {
    throw new Error('Choose one original PDF attached to a Zotero item.');
  }
  if (jobs.has(attachment.id)) throw new Error('This PDF is already being translated.');
  const job = { cancelled: false, cancelRequest: null, committing: false };
  jobs.set(attachment.id, job);
  const parentID = attachment.parentID;
  const origin = `http://127.0.0.1:${port}`;
  const request = (method, endpoint, options) => Zotero.HTTP.request(method, origin + endpoint, {
    ...options, followRedirects: false, errorDelayMax: 0,
    cancellerReceiver(cancel) {
      job.cancelRequest = cancel;
      if (job.cancelled) cancel();
    },
  });
  const checkActive = () => {
    if (job.cancelled) throw new Error('Translation cancelled.');
    const latest = Zotero.Items.get(attachment.id);
    const parent = Zotero.Items.get(parentID);
    const library = parent && Zotero.Libraries.get(parent.libraryID);
    if (!latest || latest.deleted || latest.parentID !== parentID || !parent || parent.deleted ||
        !library?.editable || !library.filesEditable) {
      throw new Error('The original attachment moved or its parent cannot accept files.');
    }
    return parent;
  };
  let temp;
  try {
    checkActive();
    await attachment.loadDataType('note');
    if (attachment.getNote().includes(`${tag} · `)) throw new Error('Choose the original PDF to translate.');
    const source = await attachment.getFilePathAsync();
    if (!source) throw new Error('The original PDF is unavailable on this device.');
    const size = (await IOUtils.stat(source)).size;
    if (!size || size > 50 * 1024 * 1024) throw new Error('Choose a PDF of 50 MiB or less.');
    const original = await IOUtils.read(source);
    if (!original.length || original.length > 50 * 1024 * 1024) throw new Error('The original PDF has changed.');
    const health = await request('GET', '/api/health', { responseType: 'json', timeout: 5000 });
    const pair = health.response?.translationPair;
    if (!health.response?.localTranslation || !/^[a-z][a-zA-Z0-9-]{1,15}$/.test(pair?.target || '') ||
        !/^[0-9a-f]{16}$/.test(pair?.revision || '')) {
      throw new Error('Open the updated Paperdeck reader and check that the local model is ready.');
    }
    const build = String(health.response.version || '0').replace(/[^A-Za-z0-9.-]/g, '');
    const signature = `${tag} · ${attachment.key} · ${hashBytes(original)} · ${build} · ${pair.revision}`;
    const parent = checkActive();
    await parent.loadDataType('childItems');
    const siblings = await Zotero.Items.getAsync(parent.getAttachments());
    for (const sibling of siblings) {
      if (sibling.id === attachment.id || sibling.attachmentContentType !== 'application/pdf') continue;
      await sibling.loadDataType('note');
      if (sibling.getNote().includes(signature) && await sibling.getFilePathAsync()) {
        checkActive();
        return { item: sibling, reused: true };
      }
    }
    checkActive();
    const reply = await request('POST', '/api/export/pdf', { body: original, responseType: 'arraybuffer',
      timeout: 16 * 60 * 1000, successCodes: false,
      headers: { 'Content-Type': 'application/pdf', 'X-Paperdeck-Export': '1', 'X-Paperdeck-Model': pair.revision } });
    if (reply.status !== 200) {
      let message;
      try { message = JSON.parse(new TextDecoder().decode(reply.response)).error; } catch { /* Non-JSON error. */ }
      throw new Error(message || `Paperdeck HTTP ${reply.status}`);
    }
    const data = new Uint8Array(reply.response);
    if (String.fromCharCode(...data.subarray(0, 5)) !== '%PDF-' || reply.getResponseHeader('X-Paperdeck-Target') !== pair.target) {
      throw new Error('Paperdeck returned an invalid PDF.');
    }
    const metrics = JSON.parse(reply.getResponseHeader('X-Paperdeck-Metrics') || '{}');
    checkActive();
    temp = await IOUtils.createUniqueDirectory(PathUtils.tempDir, 'paperdeck-export');
    await parent.loadDataType('itemData');
    const name = titleFor(parent.getField('title'), pair.target);
    const file = PathUtils.join(temp, name);
    await IOUtils.write(file, data);
    checkActive();
    job.committing = true;
    const item = await Zotero.Attachments.importFromFile({ file, title: name, parentItemID: parentID,
      contentType: 'application/pdf' });
    try {
      await item.loadDataType('note');
      item.setNote(`<p>${signature}</p>`);
      await item.saveTx();
    } catch (error) {
      await item.eraseTx();
      throw error;
    }
    return { item, reused: false, metrics };
  } finally {
    jobs.delete(attachment.id);
    if (temp) await IOUtils.remove(temp, { recursive: true, ignoreAbsent: true }).catch(error => Zotero.logError(error));
  }
}

function cancelJob(job) {
  if (!job || job.committing) return;
  job.cancelled = true;
  job.cancelRequest?.();
}

export function installExportMenu(Zotero, Services, pluginID) {
  let active = true;
  function run(item) {
    if (!item) return;
    if (jobs.has(item.id)) return cancelJob(jobs.get(item.id));
    const progress = new Zotero.ProgressWindow();
    progress.changeHeadline('Paperdeck PDF');
    const status = new progress.ItemProgress('chrome://zotero/skin/item-type-attachment-pdf.png', 'Translating locally…');
    progress.show();
    attachOfflineTranslation(Zotero, item).then(({ reused, metrics }) => {
      status.setText(reused ? 'Existing translation is attached' :
        metrics.unresolved || metrics.unmapped || metrics.emptyPages ? 'PDF attached with untranslated sections marked' : 'Translated PDF attached');
      status.setProgress(100);
    }, error => {
      status.setText(error.message || 'Paperdeck PDF export failed');
      status.setError();
    }).finally(() => progress.startCloseTimer(6500));
  }

  let removeMenu;
  if (Zotero.MenuManager?.registerMenu) {
    const id = Zotero.MenuManager.registerMenu({
      menuID: 'paperdeck-export-local', pluginID, target: 'main/library/item',
      menus: [{ menuType: 'menuitem', l10nID: 'paperdeck-export-local',
        onShowing(_event, context) {
          const item = attachmentFor(context.items);
          context.setVisible(Boolean(item));
          if (item && context.menuElem) {
            context.menuElem.removeAttribute('data-l10n-id');
            context.menuElem.label = jobs.has(item.id) ? cancelLabel : commandLabel;
          }
        },
        onCommand(_event, context) { run(attachmentFor(context.items)); },
      }],
    });
    removeMenu = () => Zotero.MenuManager.unregisterMenu(id);
  } else {
    const windows = new Map();
    function attach(win) {
      const popup = win.document.getElementById('zotero-itemmenu');
      if (!active || !popup || windows.has(win)) return;
      const entry = win.document.createXULElement('menuitem');
      entry.id = 'paperdeck-export-local';
      entry.hidden = true;
      const item = () => attachmentFor(win.ZoteroPane.getSelectedItems());
      const showing = event => {
        if (event.target !== popup) return;
        const selected = item();
        entry.hidden = !selected;
        entry.setAttribute('label', selected && jobs.has(selected.id) ? cancelLabel : commandLabel);
      };
      entry.addEventListener('command', () => run(item()));
      popup.addEventListener('popupshowing', showing);
      popup.append(entry);
      const remove = () => {
        popup.removeEventListener('popupshowing', showing);
        entry.remove();
        windows.delete(win);
      };
      win.addEventListener('unload', remove, { once: true });
      windows.set(win, remove);
    }
    const listener = {
      onOpenWindow(xul) {
        const win = xul.docShell.domWindow;
        win.addEventListener('load', () => attach(win), { once: true });
      },
      onCloseWindow() {},
      onWindowTitleChange() {},
    };
    for (const win of Services.wm.getEnumerator('navigator:browser')) attach(win);
    Services.wm.addListener(listener);
    removeMenu = () => {
      Services.wm.removeListener(listener);
      for (const remove of windows.values()) remove();
    };
  }
  return () => {
    active = false;
    removeMenu();
    for (const job of jobs.values()) cancelJob(job);
  };
}
