import { layoutForTranslation } from './shared/pdf-protection.js';
import { paintTranslationLayer, loadTranslationTypeface, appendNotation } from './shared/translation-overlay.js';
import { setTimeout, clearTimeout } from 'resource://gre/modules/Timer.sys.mjs';

const baseUrl = 'http://127.0.0.1:4173';
const root = 'resource://paperdeck-reader/';
const html = 'http://www.w3.org/1999/xhtml';
const { cloneInto, waiveXrays } = Components.utils;
// The geometry helper uses these PDF.js operator IDs and the affine multiply.
// Verified against the version bundled in Zotero 10.0.8.
const pdfjs = {
  OPS: { setGState: 9, save: 10, restore: 11, transform: 12, fill: 22, eoFill: 23, endPath: 28,
    clip: 29, eoClip: 30, setFillRGBColor: 59, paintFormXObjectBegin: 74, paintFormXObjectEnd: 75,
    paintImageMaskXObject: 83, paintImageXObject: 85, paintInlineImageXObject: 86, constructPath: 91 },
  Util: { transform: (a, b) => [
    a[0]*b[0]+a[2]*b[1], a[1]*b[0]+a[3]*b[1], a[0]*b[2]+a[2]*b[3],
    a[1]*b[2]+a[3]*b[3], a[0]*b[4]+a[2]*b[5]+a[4], a[1]*b[4]+a[3]*b[5]+a[5],
  ] },
};

const create = (doc, name, className) => {
  const element = doc.createElementNS(html, name);
  if (className) element.className = className;
  return element;
};

function pageApi(reader) {
  const host = reader._iframeWindow;
  const frame = host?.document.querySelector('#primary-view iframe');
  const view = frame?.contentWindow;
  return view?.wrappedJSObject?.PDFViewerApplication || view?.PDFViewerApplication
    || host?.wrappedJSObject?.PDFViewerApplication;
}

function addStyle(doc) {
  if (doc.querySelector('link[data-paperdeck]')) return;
  const link = create(doc, 'link');
  link.dataset.paperdeck = 'true';
  link.rel = 'stylesheet';
  link.href = root + 'reader.css';
  doc.documentElement.append(link);
}

function batches(blocks) {
  const output = [];
  let batch = [], length = 0;
  for (const { id, text } of blocks) {
    if (text.length > 15000) continue;
    if (batch.length === 150 || length + text.length > 15000) {
      output.push(batch);
      batch = [];
      length = 0;
    }
    batch.push({ id, text });
    length += text.length;
  }
  if (batch.length) output.push(batch);
  return output;
}

function showDetails(doc, text, heading = '문단 전체 번역') {
  doc.querySelector('.paperdeck-detail')?.remove();
  const dialog = create(doc, 'dialog', 'paperdeck-detail');
  const title = create(doc, 'h3');
  title.textContent = heading;
  const content = create(doc, 'p');
  appendNotation(content, text);
  const close = create(doc, 'button');
  close.textContent = '닫기';
  close.onclick = () => dialog.close();
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  dialog.append(title, content, close);
  doc.body.append(dialog);
  dialog.showModal();
}

function pageViewport(page, options) {
  return waiveXrays(page.getViewport(cloneInto(options, page)));
}

async function pageLayout(source, viewport) {
  // Zotero's PDF.js runs in an iframe with its own JavaScript globals.
  const page = {
    pageNumber: source.pageNumber,
    commonObjs: waiveXrays(source.commonObjs),
    getViewport: options => pageViewport(source, options),
  };
  const [content, operators] = (await Promise.all([source.getTextContent(), source.getOperatorList()]))
    .map(value => waiveXrays(value));
  return layoutForTranslation(page, viewport, content, operators, pdfjs);
}

export function installReader(Zotero, pluginID) {
  const readers = new Map();

  function stop(state) {
    clearTimeout(state.timer);
    const job = state.job;
    state.job = null;
    job?.cancel?.();
  }

  function updateControls(state) {
    const whole = state.scope === 'document';
    const page = state.app?.pdfViewer.currentPageNumber;
    const total = state.app?.pdfDocument?.numPages || 0;
    const job = state.job;
    const failed = state.failures.size - Number(Boolean(job?.retrying && state.failures.has(job.page)));
    const finished = state.cache.size + failed;
    const error = state.failures.get(whole ? state.lastFailed : page);
    state.button.setAttribute('aria-pressed', String(state.enabled));
    state.button.textContent = state.enabled ? '원문 보기' : '번역 켜기';
    state.scopeControl.dataset.scope = state.scope;
    state.scopePage.setAttribute('aria-pressed', String(!whole));
    state.scopeDocument.setAttribute('aria-pressed', String(whole));
    let status = state.readyMessage || '';
    let label = status ? '대기' : '';
    if (state.enabled && whole) {
      const progress = job ? `${job.page}쪽 ${job.phase}` : state.paused ? '전체 번역 중지됨'
        : finished === total ? '전체 처리 완료' : '전체 번역 준비 중';
      status = `${progress} · ${finished}/${total}쪽`;
      if (failed) status += ` · 실패 ${failed}쪽`;
      label = state.paused ? '중지됨' : `${finished}/${total}쪽`;
    } else if (state.enabled) {
      status = job ? `${job.page}쪽 ${job.retrying ? '다시 시도 중' : job.phase}` : error
        || state.layers.get(page)?.summary || state.cache.get(page)?.note || '번역 대기 중…';
      label = job ? (job.retrying ? '재시도 중' : job.phase) : error ? '실패'
        : state.layers.has(page) ? '번역 완료' : state.cache.get(page)?.note ? '본문 없음' : '대기';
    }
    if (state.status.textContent !== status) state.status.textContent = status;
    const detail = whole && error && state.lastFailed !== job?.page ? `\n${state.lastFailed}쪽 · ${error}` : '';
    state.status.title = status + detail;
    state.indicator.hidden = !status;
    state.indicator.title = state.status.title;
    state.indicator.setAttribute('aria-label', state.status.title);
    state.indicator.dataset.busy = String(Boolean(job));
    state.indicator.dataset.error = String(!job && Boolean(error));
    if (state.indicator.textContent !== label) state.indicator.textContent = label;
    const showAction = whole ? Boolean(job || state.paused || state.failures.size) : Boolean(error || job?.retrying);
    state.action.hidden = !state.enabled || !showAction;
    state.action.disabled = !whole && Boolean(job);
    state.action.setAttribute('aria-busy', String(!whole && Boolean(job?.retrying)));
    state.action.textContent = whole && job ? '중지' : whole && state.paused ? '계속'
      : whole ? '실패한 쪽 재시도' : '다시 시도';
  }

  function queue(state, delay = 0, retry = false) {
    clearTimeout(state.timer);
    if (!state.enabled || !state.app?.pdfDocument || state.job || state.paused) return;
    if (delay) state.timer = setTimeout(() => translate(state, retry), delay);
    else translate(state, retry);
  }

  async function requestTranslation(layout, job, active) {
    const results = new Map(), unresolved = new Set();
    const requests = batches(layout.paragraphs);
    if (!requests.length) {
      return { note: layout.paragraphs.length ? '번역 분량 제한을 초과했습니다.' : '선택 가능한 본문이 없습니다.' };
    }
    for (const blocks of requests) {
      if (!active()) return;
      const response = await Zotero.HTTP.request('POST', baseUrl + '/api/translate/local', {
        body: JSON.stringify({ blocks }), headers: { 'Content-Type': 'application/json' }, responseType: 'json',
        timeout: 35000, errorDelayMax: 0, successCodes: false, logBodyLength: 0,
        cancellerReceiver: cancel => { job.cancel = cancel; },
      }).catch(error => {
        if (!active()) throw error;
        const unavailable = !error?.status && !/timeout/i.test(error?.name || '');
        if (!unavailable) throw error;
        throw Object.assign(new Error('Paperdeck을 실행한 뒤 다시 시도하세요.'), { serviceUnavailable: true });
      });
      if (!active()) return;
      job.cancel = null;
      const result = response.response;
      if (response.status !== 200 || !Array.isArray(result?.translations)) {
        const message = response.status === 0 ? 'Paperdeck을 실행한 뒤 다시 시도하세요.' : '로컬 번역을 완료하지 못했습니다.';
        throw Object.assign(new Error(result?.error || message),
          { serviceUnavailable: response.status === 0 || response.status === 503 });
      }
      for (const item of result.translations) results.set(item.id, item.translation);
      for (const id of [...(result.partial || []), ...(result.skipped || []), ...(result.unreadable || [])]) unresolved.add(id);
    }
    return { results, unresolved };
  }

  async function translate(state, retry) {
    const { pdfDocument, pdfViewer } = state.app;
    if (!state.enabled || !pdfDocument || state.job || state.paused) return;
    const scope = state.scope;
    const whole = scope === 'document';
    const candidates = whole ? Array.from({ length: pdfDocument.numPages }, (_, index) => index + 1) : [pdfViewer.currentPageNumber];
    const targets = candidates.filter(page => !state.cache.has(page) && (retry || !state.failures.has(page)));
    if (!targets.length) return;
    const job = { page: targets[0], phase: '본문 읽는 중' };
    state.job = job;
    const active = () => state.job === job;
    try {
      for (const number of targets) {
        if (!active() || (state.scope !== scope && number !== job.page)) break;
        job.page = number;
        job.phase = '본문 읽는 중';
        job.retrying = state.failures.has(number);
        updateControls(state);
        try {
          // Read off-screen pages without making Zotero scroll or creating canvases.
          const source = waiveXrays(await pdfDocument.getPage(number));
          if (!active()) return;
          const rotation = (source.rotate + pdfViewer.pagesRotation + 360) % 360;
          const base = pageViewport(source, { scale: 1, rotation });
          const layout = await pageLayout(source, pageViewport(source, { scale: 780 / base.width, rotation }));
          if (!active()) return;
          job.phase = '번역 중';
          updateControls(state);
          const translated = await requestTranslation(layout, job, active);
          if (!active()) return;
          state.cache.set(number, translated);
          state.failures.delete(number);
          paintPage(state, number);
        } catch (error) {
          if (!active()) return;
          job.cancel = null;
          state.failures.set(number, error?.message || '페이지 번역에 실패했습니다.');
          state.lastFailed = number;
          if (state.scope === 'document' && error?.serviceUnavailable) {
            state.paused = true;
            break;
          }
        }
      }
    } finally {
      if (active()) {
        state.job = null;
        if (state.scope !== scope) queue(state);
        updateControls(state);
      }
    }
  }

  async function paintPage(state, number) {
    const translated = state.cache.get(number);
    const pageView = state.app.pdfViewer.getPageView(number - 1);
    if (!state.enabled || !translated?.results || !pageView?.pdfPage || pageView.renderingState !== 3) return;
    const { div, viewport, pdfPage: source } = pageView;
    const width = div.clientWidth, height = div.clientHeight;
    if (!width || !height) return;
    const previous = state.layers.get(number);
    if (previous?.layer.isConnected && previous.translated === translated &&
        previous.width === width && previous.height === height) {
      previous.layer.hidden = false;
      return;
    }
    if (previous) previous.layer.hidden = true;
    const active = () => state.enabled && state.cache.get(number) === translated &&
      pageView.viewport === viewport && div.isConnected && div.clientWidth === width && div.clientHeight === height;
    try {
      const fitted = pageViewport(source, { scale: viewport.scale * width / viewport.width, rotation: viewport.rotation });
      const layout = await pageLayout(source, fitted);
      if (!active()) return;
      const doc = div.ownerDocument;
      addStyle(doc);
      await loadTranslationTypeface(doc);
      if (!active()) return;
      let layer = div.querySelector('.paperdeck-translation');
      if (!layer) {
        layer = create(doc, 'div', 'paperdeck-translation');
        div.append(layer);
      }
      layer.hidden = false;
      const overflow = paintTranslationLayer(layer, layout.paragraphs, layout.lines, width,
        height, translated.results, text => showDetails(doc, text), layout.protectedLines, layout.artwork);
      const original = layout.paragraphs.filter(block => !translated.results.has(block.id) || translated.unresolved.has(block.id)).length;
      const summary = [original && `원문 유지 ${original}`, overflow.length && `점선에서 보기 ${overflow.length}`]
        .filter(Boolean).join(' · ') || `${number}쪽 번역 완료`;
      state.layers.set(number, { layer, translated, width, height, summary });
      updateControls(state);
    } catch {
      if (active()) {
        state.cache.delete(number);
        state.failures.set(number, '페이지에 번역문을 표시하지 못했습니다.');
        state.lastFailed = number;
        updateControls(state);
      }
    }
  }

  function detach(state) {
    stop(state);
    state.enabled = false;
    for (const [name, handler] of state.events || []) state.app.eventBus.off(name, handler);
    for (const { layer } of state.layers.values()) layer.remove();
    state.wrapper?.remove();
  }

  function onToolbar({ reader, doc, append }) {
    if (reader.type !== 'pdf') return;
    let state = readers.get(reader);
    if (state?.wrapper.isConnected) return;
    if (!state) {
      state = { enabled: false, scope: 'page', paused: false, cache: new Map(), failures: new Map(), layers: new Map() };
      readers.set(reader, state);
    }
    addStyle(doc);
    const wrapper = create(doc, 'span', 'paperdeck-toolbar');
    const button = create(doc, 'button', 'paperdeck-toggle');
    button.type = 'button';
    const scopeControl = create(doc, 'span', 'translation-scope paperdeck-scope');
    scopeControl.setAttribute('role', 'group');
    scopeControl.setAttribute('aria-label', '번역 범위');
    function scopeButton(scope, text, label) {
      const option = create(doc, 'button');
      option.type = 'button';
      option.textContent = text;
      option.setAttribute('aria-label', label);
      option.addEventListener('click', () => {
        if (state.scope === scope) return;
        if (scope === 'page' && state.job?.page !== state.app?.pdfViewer.currentPageNumber) stop(state);
        state.scope = scope;
        state.paused = false;
        queue(state, 0, true);
        updateControls(state);
      });
      return option;
    }
    const scopePage = scopeButton('page', '현재 쪽', '현재 페이지 번역');
    const scopeDocument = scopeButton('document', '전체', '전체 문서 번역');
    scopeControl.append(scopePage, scopeDocument);
    const status = create(doc, 'span', 'paperdeck-status');
    status.setAttribute('role', 'status');
    const indicator = create(doc, 'button', 'paperdeck-indicator');
    indicator.type = 'button';
    indicator.addEventListener('click', () => showDetails(doc, status.title, '번역 상태'));
    const action = create(doc, 'button', 'paperdeck-action');
    action.type = 'button';
    action.addEventListener('click', () => {
      state.paused = Boolean(state.job);
      if (state.paused) stop(state);
      else queue(state, 0, true);
      updateControls(state);
    });
    wrapper.append(scopeControl, button, indicator, action, status);
    Object.assign(state, { wrapper, button, status, indicator, scopeControl, scopePage, scopeDocument, action });
    updateControls(state);
    button.addEventListener('click', () => {
      if (state.enabled) {
        stop(state);
        state.enabled = false;
        for (const { layer } of state.layers.values()) layer.hidden = true;
        updateControls(state);
        return;
      }
      const app = pageApi(reader);
      if (!app?.pdfViewer || !app.eventBus || !app.pdfDocument) {
        state.readyMessage = 'PDF가 열리면 다시 눌러 주세요.';
        updateControls(state);
        return;
      }
      state.readyMessage = '';
      if (state.app !== app) {
        if (state.app) {
          for (const [name, handler] of state.events) state.app.eventBus.off(name, handler);
          for (const { layer } of state.layers.values()) layer.remove();
          state.layers.clear();
          state.cache.clear();
          state.failures.clear();
        }
        state.app = app;
        state.events = [
          ['pagechanging', () => {
            const page = app.pdfViewer.currentPageNumber;
            if (state.scope === 'page' && state.job?.page !== page) {
              stop(state);
              queue(state, 130);
            }
            paintPage(state, page);
            updateControls(state);
          }],
          ['pagerendered', event => paintPage(state, event.pageNumber)],
          ['scalechanging', () => {
            for (const { layer } of state.layers.values()) layer.hidden = true;
          }],
          ['rotationchanging', () => {
            stop(state);
            for (const { layer } of state.layers.values()) layer.remove();
            state.layers.clear();
            state.cache.clear();
            state.failures.clear();
            queue(state, 130);
            updateControls(state);
          }],
        ];
        for (const [name, handler] of state.events) app.eventBus.on(name, handler);
      }
      state.enabled = true;
      state.paused = false;
      const page = app.pdfViewer.currentPageNumber;
      paintPage(state, page);
      for (const number of state.layers.keys()) if (number !== page) paintPage(state, number);
      queue(state, 0, true);
      updateControls(state);
    });
    append(wrapper);
  }

  Zotero.Reader.registerEventListener('renderToolbar', onToolbar, pluginID);
  const observer = Zotero.Notifier.registerObserver({ notify(event, type, ids) {
    if (type !== 'tab' || event !== 'close') return;
    for (const [reader, state] of readers) if (ids.includes(reader.tabID)) {
      detach(state);
      readers.delete(reader);
    }
  } }, ['tab'], 'paperdeck-reader');
  return () => {
    Zotero.Reader.unregisterEventListener('renderToolbar', onToolbar);
    Zotero.Notifier.unregisterObserver(observer);
    for (const state of readers.values()) detach(state);
    readers.clear();
  };
}
