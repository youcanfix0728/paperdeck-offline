import { translationBatches, validateTranslationResponse } from '/translation-batch.js';
import * as pdfjs from '/vendor/pdfjs/pdf.mjs';
import { layoutForTranslation } from '/pdf-protection.js';
import { pageContinuation, continuationBlocks } from '/page-continuation.js';
import { academicProse, appendDetails, appendNotation, loadTranslationTypeface, paintTranslationLayer } from '/translation-overlay.js';
import { detectedFormulaTiles, fitInlineBlocks, inlineCandidates, needsInlineRecovery } from '/inline-translation.js';
import { chatSelection, refreshChatConnection, setBasicConnection } from '/chat-connection.js';
import { cleanPaperTerms, normalizeGlossaryRules, pageDefinitionTerms, parseGlossaryRules,
  rankPaperTerms, termLimit } from '/paper-terms.js';

pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.mjs';

const $ = id => document.getElementById(id);
const workspace = $('workspace');
const pages = $('pages');
const maxPdfSize = 50 * 1024 * 1024;
const translationPreference = 'paperdeck-translation-enabled';
const spreadPreference = 'paperdeck-spread-enabled';
const translationsKey = 'layoutTranslationsV20';
const partialKey = 'layoutPartialV20';
const historyKey = 'layoutPageResultsV1';
const translationRevision = 20;
const editionKey = 'paperdeck-local-edition';
function selectedPair(connection, id = localStorage.getItem(editionKey)) {
  const pair = connection?.translationPair || defaultPair;
  const editions = connection?.translationEditions || [];
  const edition = editions.find(item => item.id === id) || editions[0];
  return edition ? { ...pair, edition, revision: edition.revision } : pair;
}
function displayEdition(pair) {
  const label = pair.edition?.label;
  $('welcomeLanguagePair').textContent = pairLabel(pair) + (label ? ' · ' + label : '');
  $('translationSettingsBtn').title = label ? '번역 설정 · ' + label : '번역 설정';
}
const paperTermRevision = 2;
const defaultPair = { source: 'en', target: 'ko', glossary: true };
const languageNames = new Intl.DisplayNames(['ko'], { type: 'language' });
const pairLabel = pair => `${languageNames.of(pair.source)} 논문 · ${languageNames.of(pair.target)} 번역`;
const translationCacheKeys = [translationsKey, partialKey, historyKey, 'englishTermCache', 'inlineLayouts', 'regionLayouts'];
const termsPreference = 'paperdeck-keep-english-terms';
const cacheLimit = 10;
let current;
let opening = 0;
let health;
let toastTimer;

const database = new Promise((resolve, reject) => {
  const request = indexedDB.open('paperdeck-library', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('papers', { keyPath: 'id' });
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function readPapers(id) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const store = db.transaction('papers').objectStore('papers');
    const request = id ? store.get(id) : store.getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

const digestOf = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
  value => value.toString(16).padStart(2, '0')).join('');

async function matchingPaper(file, digest) {
  const papers = (await readPapers()).filter(paper => !paper.deleted && paper.blob?.size === file.size);
  const exact = papers.find(paper => paper.digest === digest);
  if (exact) return exact;
  for (const paper of papers.filter(paper => !paper.digest)) {
    if (await digestOf(await paper.blob.arrayBuffer()) === digest) return paper;
  }
}

function selectTranslationProfile(doc, keepTerms) {
  const { dictionary, rules } = doc.glossary;
  const glossary = dictionary || doc.glossary.fullMesh || rules.length ? doc.glossary : null;
  // Increment the glossary profile revision when the bundled dictionary or matching policy changes.
  const key = keepTerms ? JSON.stringify(glossary ? [6, glossary, ...doc.terms] : [3, ...doc.terms]) : '';
  doc.activeGlossary = keepTerms ? glossary : null;
  if (!doc.profiles.has(key)) {
    const record = doc.record.translationRevision === doc.translationRevision ? doc.record : {};
    const profile = key ? (record.englishTermCache?.key === key ? record.englishTermCache : {}) : {
      translations: record[translationsKey], partial: record[partialKey], completed: record[historyKey],
    };
    doc.profiles.set(key, {
      translations: new Map(profile.translations || []), partial: new Set(profile.partial || []),
      notices: new Map((profile.completed || []).map(([page, notice]) => [page, {
        ...notice, unreadable: new Set(notice.unreadable || []),
      }])),
    });
  }
  doc.profileKey = key;
  Object.assign(doc, doc.profiles.get(key));
}

async function suggestedPaperTerms(doc) {
  doc.termTask ||= Promise.all(Array.from({ length: Math.min(3, doc.pdf.numPages) }, async (_, index) => {
    const drawn = doc.pages[index]?.layout;
    if (drawn) return drawn.paragraphs.map(block => block.text.replace(/\bPXM\d{4}\b/g, ' ')).join('\n').slice(0, 18000);
    const page = await doc.pdf.getPage(index + 1);
    const [content, operators] = await Promise.all([page.getTextContent(), page.getOperatorList()]);
    return layoutForTranslation(page, page.getViewport({ scale: 1 }), content, operators, pdfjs)
      .paragraphs.map(block => block.text).join('\n').slice(0, 18000);
  })).catch(() => []).then(excerpts => ({ current: rankPaperTerms(doc.title, excerpts),
    legacy: doc.termMode === 'legacy' ? rankPaperTerms(doc.title, excerpts, {legacy:true}) : null }));
  return doc.termTask;
}

async function paperTerms(doc) {
  if (doc.terms !== null) return doc.terms;
  const {current, legacy} = await suggestedPaperTerms(doc);
  const old = cleanPaperTerms(doc.record.paperTerms || []);
  // Older libraries saved edited and automatic lists in the same field.
  // Replace an identifiable old default, preserve an ambiguous/edited list.
  const edited = doc.termMode === 'legacy' && ![current,legacy].some(v => JSON.stringify(v) === JSON.stringify(old));
  doc.termMode = edited ? 'user' : 'auto';
  return doc.terms = edited ? old : current;
}

const savedTermSettings = doc => ({paperTerms:doc.terms, paperTermsMode:doc.termMode, paperTermRevision});
async function savePaper(doc, changes, pageTranslations = [], completion, pageLayout) {
  const profileKey = doc.profileKey;
  const savedRevision = doc.translationRevision;
  const db = await database;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('papers', 'readwrite');
    const store = transaction.objectStore('papers');
    const request = store.get(doc.id);
    request.onsuccess = () => {
      const paper = { ...(request.result || doc.record), ...changes };
      if (savedRevision !== doc.translationRevision) return resolve();
      if (paper.translationRevision !== savedRevision) {
        for (const key of translationCacheKeys) delete paper[key];
        paper.translationRevision = doc.translationRevision;
      }
      if (pageLayout) paper.regionLayouts = { ...paper.regionLayouts, [pageLayout.number]: pageLayout.regions };
      if (pageTranslations.length || completion) {
        const profile = profileKey ? (paper.englishTermCache?.key === profileKey ? paper.englishTermCache : {}) : {
          translations: paper[translationsKey], partial: paper[partialKey], completed: paper[historyKey],
        };
        const translations = new Map(profile.translations || []);
        const partial = new Set(profile.partial || []);
        const completed = new Map(profile.completed || []);
        for (const item of pageTranslations) {
          translations.set(item.id, item.translation);
          if (item.partial) partial.add(item.id);
          else partial.delete(item.id);
        }
        if (completion) completed.set(completion.number, {
          ...completion.notice, unreadable: [...(completion.notice.unreadable || [])],
        });
        if (profileKey) paper.englishTermCache = {
          key: profileKey, translations: [...translations], partial: [...partial], completed: [...completed],
        };
        else {
          paper[translationsKey] = [...translations];
          paper[partialKey] = [...partial];
          paper[historyKey] = [...completed];
        }
        if (completion?.inlinePlan) paper.inlineLayouts = {
          ...paper.inlineLayouts, [completion.number]: completion.inlinePlan,
        };
      }
      store.put(paper);
      if (changes.updatedAt || ((pageTranslations.length || completion) && !profileHasCache(request.result))) {
        const all = store.getAll();
        all.onsuccess = () => {
          const papers = all.result.filter(profileHasCache).sort((a, b) => b.updatedAt - a.updatedAt);
          for (const stale of papers.slice(cacheLimit)) {
            for (const key of translationCacheKeys) delete stale[key];
            store.put(stale);
          }
        };
      }
    };
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error);
  });
}

function profileHasCache(paper) {
  return Boolean(paper?.[translationsKey]?.length || paper?.[historyKey]?.length || paper?.englishTermCache?.completed?.length ||
    paper?.englishTermCache?.translations?.length);
}

function notice(message) {
  const toast = $('toast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4300);
}

async function renderRecent() {
  const papers = (await readPapers()).filter(paper => !paper.deleted && paper.blob)
    .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, cacheLimit);
  $('recentList').replaceChildren(...papers.map(paper => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button recent-file';
    button.title = paper.title;
    const icon = document.createElement('span');
    icon.className = 'folder-icon';
    icon.setAttribute('aria-hidden', 'true');
    const title = document.createElement('span');
    title.textContent = paper.title;
    button.append(icon, title);
    button.onclick = () => openPdf(paper.blob, paper);
    return button;
  }));
  $('recentFiles').hidden = !papers.length;
}

async function checkHealth() {
  try {
    const response = await fetch('/api/health');
    if (!response.ok) throw new Error();
    health = await response.json();
  } catch {
    health = {};
  }
  setBasicConnection(Boolean(health.configured));
  const pair = selectedPair(health, current?.pair.edition?.id);
  displayEdition(pair);
  if (health.packWarning) notice(health.packWarning);
  $('welcomeSourceCode').textContent = pair.source.toUpperCase();
  $('welcomeTargetCode').textContent = pair.target.toUpperCase();
  $('welcomeTitle').replaceChildren('논문을 열고', document.createElement('br'), `${languageNames.of(pair.target)}로 읽으세요.`);
  return health;
}

function releaseDocument() {
  if (!current) return;
  const doc = current;
  current = undefined;
  stopTranslation(doc);
  doc.question?.abort();
  for (const page of doc.pages) page.renderTask?.cancel();
  doc.loadingTask.destroy().catch(() => {});
}

function toggleQuestionPanel(open) {
  const button = $('toggleInsightPanel');
  $('readerInsights').hidden = !open;
  button.setAttribute('aria-expanded', String(open));
  if (open) {
    if (chatSelection().provider === 'chatgpt') refreshChatConnection();
    $('chatInput').focus({ preventScroll: true });
  }
}

function showHome() {
  opening++;
  if (openingTask) openingTask.destroy().catch(() => {});
  releaseDocument();
  toggleQuestionPanel(false);
  $('welcome').hidden = false;
  $('readerView').hidden = true;
  $('fileName').hidden = true;
  $('toggleInsightPanel').hidden = true;
  pages.replaceChildren();
  renderRecent().catch(() => {});
}

let openingTask;
async function openPdf(file, stored) {
  const filename = file.name || stored?.metadata?.filename || '논문.pdf';
  if (!file.size || file.size > maxPdfSize || (!/\.pdf$/i.test(filename) && file.type !== 'application/pdf')) {
    notice('50MB 이하의 PDF 파일을 선택해 주세요.');
    return;
  }
  const request = ++opening;
  if (openingTask) openingTask.destroy().catch(() => {});
  let loadingTask;
  notice('PDF를 여는 중입니다.');
  try {
    const data = await file.arrayBuffer();
    const digest = stored?.digest || await digestOf(data);
    stored ||= await matchingPaper(file, digest).catch(() => undefined);
    if (request !== opening) return;
    loadingTask = pdfjs.getDocument({ data, isEvalSupported: false, fontExtraProperties: true });
    openingTask = loadingTask;
    const pdf = await loadingTask.promise;
    const [first, metadata, localHealth] = await Promise.all([
      pdf.getPage(1), pdf.getMetadata().catch(() => ({})), health?.translationPair ? health : checkHealth(),
    ]);
    if (request !== opening) return;
    const metaTitle = metadata.info?.Title?.trim();
    const title = stored?.title || (metaTitle && metaTitle !== 'Untitled' ? metaTitle : filename.replace(/\.pdf$/i, ''));
    const base = first.getViewport({ scale: 1 });
    const record = stored ? { ...stored, digest } :
      { id: crypto.randomUUID(), digest, title, blob: file, pages: pdf.numPages, metadata: { filename }, deleted: false };
    const pair = selectedPair(localHealth);
    displayEdition(pair);
    const doc = {
      id: record.id, record, title, pdf, loadingTask, zoom: 1, number: 1, base,
    pair, translationRevision: `${translationRevision}.13:${pair.revision || pair.target}`,
      pages: [], enabled: localStorage.getItem(translationPreference) !== 'false',
      spreadPreferred: localStorage.getItem(spreadPreference) === 'true',
      scope: 'page', batchPaused: false,
      terms: Array.isArray(record.paperTerms) && (record.paperTermsMode === 'user' ||
        record.paperTermsMode === 'auto' && record.paperTermRevision === paperTermRevision) ? cleanPaperTerms(record.paperTerms) : null,
      termMode: record.paperTermsMode || (Array.isArray(record.paperTerms) ? 'legacy' : 'auto'),
      glossary: { dictionary: record.paperGlossary?.dictionary === true,
        ...(record.paperGlossary?.fullMesh && { fullMesh: true }),
        rules: normalizeGlossaryRules(record.paperGlossary?.rules) || [] },
      profiles: new Map(), boundaryPages: new Map(), displayedJoins: new Map(),
      chats: [...(record.chats || [])],
    };
    const keepTerms = pair.glossary && localStorage.getItem(termsPreference) === 'true';
    if (keepTerms && doc.terms === null) doc.terms = await paperTerms(doc);
    if (request !== opening) return;
    releaseDocument();
    selectTranslationProfile(doc, keepTerms);
    openingTask = undefined;
    current = doc;
    $('fileName').hidden = false;
    $('fileName').textContent = title;
    $('fileName').title = title;
    $('welcome').hidden = true;
    $('readerView').hidden = false;
    $('toggleInsightPanel').hidden = false;
    toggleQuestionPanel(false);
    $('chatInput').value = '';
    $('chatStatus').textContent = '';
    $('sendQuestion').disabled = false;
    $('cancelQuestion').hidden = true;
    renderChat(doc);
    $('pageCount').textContent = pdf.numPages;
    $('currentPageInput').style.width = `${String(pdf.numPages).length + 1.7}ch`;
    workspace.scrollTo(0, 0);
    $('toast').hidden = true;
    initializePages(doc, first);
    displayPage(doc, 1);
    savePaper(doc, { digest, updatedAt: Date.now(), ...(doc.terms !== null && savedTermSettings(doc)) })
      .catch(() => notice('이 PDF를 최근 목록에 저장하지 못했습니다.'));
  } catch (error) {
    loadingTask?.destroy().catch(() => {});
    if (request !== opening) return;
    openingTask = undefined;
    notice(error?.name === 'PasswordException' ? '암호가 걸린 PDF는 열 수 없습니다.' : 'PDF를 열 수 없습니다. 파일을 확인해 주세요.');
  }
}

function fitWidth(doc) {
  const padding = Number.parseFloat(getComputedStyle(pages).paddingInlineStart) * 2;
  const available = workspace.clientWidth - padding;
  const width = doc.spread ? (available - 18) / 2 : available;
  return Math.max(160, Math.floor(Math.min(920, width) * doc.zoom));
}

function canShowSpread(doc) {
  return doc.pdf.numPages > 1 && workspace.clientWidth >= 770;
}

function groupPages(doc) {
  const fragment = document.createDocumentFragment();
  doc.rows = [];
  for (const entry of doc.pages) {
    if (!doc.spread || entry.number % 2 === 1) {
      const row = document.createElement('div');
      row.className = 'page-row';
      doc.rows.push({ node: row, page: entry.number });
      fragment.append(row);
    }
    doc.rows.at(-1).node.append(entry.wrapper);
  }
  pages.replaceChildren(fragment);
}

const firstPageInRow = (doc, number) => doc.spread && number % 2 === 0 ? number - 1 : number;
const rowPages = doc => doc.spread && doc.number < doc.pdf.numPages ? [doc.number, doc.number + 1] : [doc.number];

function sizePage(doc, entry) {
  const ratio = entry.ratio || doc.base.height / doc.base.width;
  entry.wrapper.style.width = `${doc.width}px`;
  entry.wrapper.style.height = `${Math.ceil(doc.width * ratio)}px`;
}

function initializePages(doc, first) {
  doc.spread = doc.spreadPreferred && canShowSpread(doc);
  doc.width = fitWidth(doc);
  for (let number = 1; number <= doc.pdf.numPages; number++) {
    const wrapper = document.createElement('section');
    wrapper.className = 'pdf-page';
    wrapper.dataset.page = number;
    wrapper.setAttribute('aria-label', `${number}페이지`);
    const inlinePlan = doc.record.translationRevision === doc.translationRevision ? doc.record.inlineLayouts?.[number] : undefined;
    const regionPlan = doc.record.translationRevision === doc.translationRevision ? doc.record.regionLayouts?.[number] : undefined;
    const entry = { wrapper, number, pdfPage: number === 1 ? first : null, inlinePlan, regionPlan };
    sizePage(doc, entry);
    doc.pages.push(entry);
  }
  groupPages(doc);
}

function ensurePage(doc, number) {
  const entry = doc.pages[number - 1];
  if (entry.layout || entry.pending) return entry.pending || Promise.resolve(entry);
  const width = doc.width;
  const draw = async () => {
    const page = entry.pdfPage ||= await doc.pdf.getPage(number);
    if (current !== doc || width !== doc.width) return;
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: width / base.width });
    entry.ratio = base.height / base.width;
    sizePage(doc, entry);
    const canvas = document.createElement('canvas');
    const resolution = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.ceil(viewport.width * resolution);
    canvas.height = Math.ceil(viewport.height * resolution);
    const textLayer = document.createElement('div');
    textLayer.className = 'text-layer';
    const translationLayer = document.createElement('div');
    translationLayer.className = 'translation-layer';
    const task = page.render({
      canvasContext: canvas.getContext('2d'), viewport,
      transform: [resolution, 0, 0, resolution, 0, 0],
    });
    entry.renderTask = task;
    const [text, operators] = await Promise.all([page.getTextContent(), page.getOperatorList(), task.promise, loadTranslationTypeface()]);
    if (current !== doc || width !== doc.width) return;
    const layout = layoutForTranslation(page, viewport, text, operators, pdfjs, entry.regionPlan, true);
    for (const line of layout.lines) {
      const span = document.createElement('span');
      span.className = 'text-line';
      span.textContent = line.text.replace(/\bPXM\d{4}\b/g, key => layout.formulas.get(key)?.alt || key);
      span.style.cssText = `left:${line.x}px;top:${line.top}px;width:${line.width}px;height:${line.height}px;font-size:${line.height}px`;
      textLayer.append(span);
    }
    entry.text = text.items.map(item => item.str || '').join(' ');
    entry.layout = layout;
    entry.flowBlocks = null;
    entry.inlineBlocks = entry.inlinePlan ? inlineCandidates(layout, entry.inlinePlan, number, viewport.width, viewport.height) : [];
    entry.translationLayer = translationLayer;
    entry.wrapper.replaceChildren(canvas, textLayer, translationLayer);
    entry.wrapper.dataset.rendered = 'true';
    showTranslation(doc, entry);
    return entry;
  };
  const pending = draw().catch(error => {
    if (current !== doc || width !== doc.width || error?.name === 'RenderingCancelledException') return;
    const message = document.createElement('p');
    message.className = 'page-error';
    message.textContent = '페이지를 표시할 수 없습니다.';
    entry.wrapper.replaceChildren(message);
    throw error;
  }).finally(() => {
    if (entry.pending === pending) {
      entry.pending = null;
      entry.renderTask = null;
    }
  });
  entry.pending = pending;
  return pending;
}

function showTranslation(doc, entry) {
  entry.wrapper.classList.toggle('translated', doc.enabled);
  if (!doc.enabled || !entry.layout) return;
  const layer = entry.translationLayer;
  layer.style.visibility = 'hidden';
  const { paragraphs, lines, protectedLines, artwork } = entry.layout;
  layer.lang = doc.pair.target;
  const fitted = fitInlineBlocks(layer, entry.inlineBlocks || [], doc.translations, doc.partial, doc.pair.target);
  const replaced = new Set(fitted.flatMap(({ block }) => block.replaces));
  const standard = (entry.flowBlocks || paragraphs).filter(block => !replaced.has(block.id));
  const cues = standard.filter(block => block.continuationCue);
  const translations = cues.length ? new Map(doc.translations) : doc.translations;
  for (const block of cues) translations.set(block.id, doc.pair.target === 'ko' ? '↖ 앞쪽 문장에 포함' : '↖ Phrase on the previous page');
  entry.visibleParagraphs = [...standard, ...fitted.map(({ block }) => block)];
  const pinned = fitted.map(({ block }) => {
    const [left, top, right, bottom] = block.source;
    return { left, top, right, bottom };
  });
  const tiles = detectedFormulaTiles(entry.wrapper.querySelector('canvas'), entry.layout.formulas,
    entry.wrapper.clientWidth, entry.wrapper.clientHeight);
  entry.overflow = paintTranslationLayer(layer, standard, lines,
    entry.wrapper.clientWidth, entry.wrapper.clientHeight, translations,
    () => $('translationReport').click(), protectedLines, artwork, doc.pair.target, doc.partial, pinned, tiles);
  for (const cue of cues) {
    const line = layer.querySelector('.translated-line[data-block-id="' + CSS.escape(cue.id) + '"]');
    if (!line) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = translations.get(cue.id);
    button.className = 'continuation-link';
    button.addEventListener('click', () => goToPage(entry.number - 1));
    line.replaceChildren(button);
  }
  for (const { block, cover, node } of fitted) {
    layer.prepend(cover);
    layer.append(node);
    if (doc.partial.has(block.id)) appendDetails(layer, block, entry.wrapper.clientWidth, entry.wrapper.clientHeight,
      () => $('translationReport').click(), true);
  }
  for (const block of standard.filter(block => !translations.has(block.id))) {
    const first = block.lines[0];
    const mark = layer.ownerDocument.createElement('span');
    mark.className = 'translation-unresolved';
    mark.dataset.blockId = block.id;
    mark.setAttribute('role', 'img');
    mark.setAttribute('aria-label', '번역 결과가 없는 원문');
    mark.style.cssText = `left:${Math.max(0, first.x - 5)}px;top:${first.top}px;height:${first.height}px`;
    layer.append(mark);
  }
  layer.style.visibility = '';
}

function displayPage(doc, number) {
  doc.number = firstPageInRow(doc, number);
  const visible = rowPages(doc);
  $('currentPageInput').value = doc.number;
  $('currentPageInput').title = visible.length === 2 ? `${visible[0]}–${visible[1]}쪽 표시 중` : '';
  $('previousPage').disabled = doc.number <= 1;
  $('nextPage').disabled = visible.at(-1) >= doc.pages.length;
  $('zoomLabel').textContent = `${Math.round(doc.zoom * 100)}%`;
  $('twoPage').disabled = !canShowSpread(doc);
  $('twoPage').setAttribute('aria-pressed', String(doc.spread));
  updateTranslationStatus(doc);
  for (const page of visible) ensurePage(doc, page).then(() => { if (current === doc) updateTranslationStatus(doc); }).catch(() => {});
  scheduleTranslation(doc);
}

const readingLineOffset = height => Math.min(155, height * .26);

function visiblePage(doc) {
  const view = workspace.getBoundingClientRect();
  const line = view.top + readingLineOffset(view.height);
  let low = 0, high = doc.rows.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (doc.rows[mid].node.getBoundingClientRect().bottom < line) low = mid + 1;
    else high = mid;
  }
  return doc.rows[low].page;
}

function renderNearby(doc) {
  const bottom = workspace.getBoundingClientRect().bottom;
  for (let index = Math.max(0, doc.number - 2); index < doc.pages.length; index++) {
    if (doc.pages[index].wrapper.getBoundingClientRect().top > bottom + 90) break;
    ensurePage(doc, index + 1).catch(() => {});
  }
  // Keep the document scrollable without retaining a canvas for every page.
  for (const entry of doc.pages) discardDistantPage(doc, entry);
}

function discardDistantPage(doc, entry) {
  if (Math.abs(entry.number - doc.number) <= 7 || entry.number === doc.translatingPage || !entry.layout) return;
  entry.layout = entry.translationLayer = null;
  entry.inlineBlocks = entry.visibleParagraphs = entry.overflow = entry.flowBlocks = null;
  entry.wrapper.replaceChildren();
  delete entry.wrapper.dataset.rendered;
}

function goToPage(number) {
  const doc = current;
  if (!doc) return;
  const target = firstPageInRow(doc, Math.min(doc.pages.length, Math.max(1, Math.trunc(number) || doc.number)));
  doc.pages[target - 1].wrapper.scrollIntoView({ block: 'start', behavior: 'instant' });
  if (target !== doc.number && doc.scope === 'page') stopTranslation(doc);
  displayPage(doc, target);
  renderNearby(doc);
}

let scrollFrame;
workspace.addEventListener('scroll', () => {
  if (scrollFrame) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0;
    const doc = current;
    if (!doc) return;
    const number = visiblePage(doc);
    if (number !== doc.number) {
      if (doc.scope === 'page') stopTranslation(doc);
      displayPage(doc, number);
    }
    renderNearby(doc);
  });
}, { passive: true });

function resizePages(doc) {
  const spread = doc.spreadPreferred && canShowSpread(doc);
  const changedMode = spread !== doc.spread;
  const activePage = doc.pages[doc.number - 1].wrapper;
  const offset = (workspace.getBoundingClientRect().top - activePage.getBoundingClientRect().top) / activePage.offsetHeight;
  doc.spread = spread;
  const width = fitWidth(doc);
  $('twoPage').disabled = !canShowSpread(doc);
  if (width === doc.width && !changedMode) return;
  if (changedMode) groupPages(doc);
  const visible = doc.pages[firstPageInRow(doc, doc.number) - 1].wrapper;
  stopTranslation(doc);
  doc.width = width;
  for (const entry of doc.pages) {
    entry.renderTask?.cancel();
    entry.pending = entry.renderTask = entry.layout = entry.translationLayer = null;
    entry.overflow = [];
    entry.wrapper.replaceChildren();
    delete entry.wrapper.dataset.rendered;
    sizePage(doc, entry);
  }
  workspace.scrollTop += visible.getBoundingClientRect().top - workspace.getBoundingClientRect().top + offset * visible.offsetHeight;
  displayPage(doc, doc.number);
  renderNearby(doc);
}

new ResizeObserver(() => { if (current) resizePages(current); }).observe(workspace);

function pageCoverage(doc, entry, unreadableIds) {
  const blocks = entry.visibleParagraphs || entry.layout.paragraphs;
  const incomplete = blocks.filter(block => doc.partial.has(block.id)).length;
  const unresolved = blocks.filter(block => !block.continuationCue && !doc.translations.has(block.id));
  const unreadable = unresolved.filter(block => block.role === 'unreadable-text' || unreadableIds?.has(block.id)).length;
  const oversized = unresolved.filter(block => !unreadableIds?.has(block.id) && block.text.length > 15000).length;
  return { unmapped: entry.layout.unmappedProse.length, unreadable, incomplete, oversized,
    rejected: unresolved.length - unreadable, overflow: entry.overflow?.length || 0 };
}

function reportPage(doc, number) {
  const entry = doc.pages[number - 1];
  const message = doc.notices.get(number);
  const empty = { unmapped: 0, unreadable: 0, incomplete: 0, oversized: 0, rejected: 0, overflow: 0 };
  const coverage = message?.processed && entry.layout && entry.visibleParagraphs
    ? pageCoverage(doc, entry, message.unreadable) : message?.coverage || empty;
  return { number, message, ...coverage, termMisses: message?.termMisses || 0 };
}

function pageTranslationReports(doc) {
  return rowPages(doc).map(number => reportPage(doc, number));
}

function updateTranslationStatus(doc) {
  const button = $('translatePageBtn');
  const busy = Boolean(doc.translation);
  button.setAttribute('aria-checked', String(doc.enabled));
  button.setAttribute('aria-busy', String(busy));
  const whole = doc.scope === 'document';
  $('translationMotion').hidden = !busy || whole;
  updateDocumentProgress(doc, whole, busy);
  const reports = pageTranslationReports(doc);
  const unplaced = reports.reduce((total, page) => total + page.overflow, 0);
  const original = reports.reduce((total, page) => total + page.rejected + page.unreadable, 0);
  const incomplete = reports.reduce((total, page) => total + page.incomplete, 0);
  const unmapped = reports.reduce((total, page) => total + page.unmapped, 0);
  const termMisses = reports.reduce((total, page) => total + page.termMisses, 0);
  const message = reports.find(page => page.message?.text)?.message;
  const done = reports.every(page => page.message?.processed);
  $('translationStatus').hidden = whole && busy;
  const outcomes = [unmapped && `본문 인식 확인 ${unmapped}줄`,
    original ? `번역 없음 ${original}문단` : '', incomplete && `추가 확인 ${incomplete}문단`,
    unplaced && `지면 배치 확인 ${unplaced}문단`, termMisses && `용어 미보존 ${termMisses}문단`].filter(Boolean);
  $('translationStatus').textContent = !doc.enabled ? '원문 보기' : busy
    ? `번역 중 · ${doc.translatingPage || doc.number}쪽`
    : [message?.text, ...outcomes].filter(Boolean).join(' · ') ||
      (done ? '번역 완료' : '');
  const report = $('translationReport');
  report.hidden = !doc.enabled || (busy && !whole) || !outcomes.length;
  report.textContent = unplaced ? `번역문 ${unplaced}개 보기` : '상세';
  report.setAttribute('aria-label', unplaced ? report.textContent : '페이지 번역 상태 보기');
  $('retryTranslation').hidden = !doc.enabled || busy || !reports.some(page => page.message?.retry);
}

function updateDocumentProgress(doc, whole, busy) {
  $('scopePage').setAttribute('aria-pressed', String(!whole));
  $('scopeDocument').setAttribute('aria-pressed', String(whole));
  $('scopePage').parentElement.dataset.scope = doc.scope;
  $('batchProgress').hidden = !whole || !doc.enabled;
  if (!whole || !doc.enabled) return;
  const total = doc.pages.length;
  const retries = [...doc.notices.values()].filter(notice => notice.retry);
  const failed = retries.filter(notice => !notice.processed).length;
  const needsReload = [...doc.notices.values()].some(notice => notice.modelUnavailable && !notice.retry);
  const reported = [...doc.notices.keys()].map(number => reportPage(doc, number));
  const attention = reported.filter(page => page.unmapped || page.unreadable || page.incomplete ||
    page.rejected || page.overflow || page.termMisses || (page.message?.text && !page.message.retry && !page.message.noBody)).length;
  const finished = reported.length;
  const meter = $('batchMeter');
  meter.setAttribute('aria-valuemax', String(total));
  meter.setAttribute('aria-valuenow', String(finished));
  meter.style.setProperty('--progress', finished / total);
  const state = busy ? `${doc.translatingPage || 1}쪽 번역 중` : needsReload ? 'Paperdeck을 다시 열어 주세요' : doc.batchPaused
    ? '전체 번역 중지됨' : finished !== total ? '전체 번역 준비 중'
      : failed || attention ? '전체 처리 결과 확인 필요' : '전체 번역 완료';
  const message = `${state} · ${finished}/${total}쪽${failed ? ` · 요청 오류 ${failed}쪽` : ''}${attention ? ` · 추가 확인 ${attention}쪽` : ''}`;
  const status = $('batchStatus');
  if (status.textContent !== message) status.textContent = message;
  const action = $('batchAction');
  action.hidden = !busy && (needsReload || (!doc.batchPaused && !retries.length));
  action.textContent = busy ? '중지' : doc.batchPaused ? '계속' : '확인할 쪽 재시도';
}

function stopTranslation(doc) {
  clearTimeout(doc.translationTimer);
  const job = doc.translation;
  doc.translation = doc.translatingPage = null;
  job?.abort();
}

function scheduleTranslation(doc, retry = false) {
  clearTimeout(doc.translationTimer);
  if (!doc.enabled || doc.translation) return;
  const needsTranslation = number => !doc.notices.has(number) || (retry && doc.notices.get(number).retry);
  const whole = doc.scope === 'document';
  if (whole && doc.batchPaused) return;
  const numbers = (whole ? doc.pages.map(entry => entry.number) : rowPages(doc)).filter(needsTranslation);
  if (!numbers.length) return;
  doc.translationTimer = setTimeout(() => translatePages(doc, numbers), whole || retry ? 0 : 180);
}

async function translatePages(doc, numbers) {
  if (current !== doc || !doc.enabled || doc.translation) return;
  const controller = new AbortController();
  doc.translation = controller;
  const whole = doc.scope === 'document';
  const active = () => current === doc && doc.translation === controller && !controller.signal.aborted;
  try {
    for (const page of numbers) {
      if (!active()) return;
      doc.translatingPage = page;
      updateTranslationStatus(doc);
      await translatePage(doc, page, controller, active, Boolean(doc.notices.get(page)?.retry));
      if (!active()) {
        if (current === doc && whole) discardDistantPage(doc, doc.pages[page - 1]);
        return;
      }
      doc.translatingPage = null;
      if (whole) discardDistantPage(doc, doc.pages[page - 1]);
      if (whole && doc.notices.get(page)?.modelUnavailable) {
        doc.batchPaused = true;
        break;
      }
    }
  } finally {
    if (active()) {
      doc.translation = doc.translatingPage = null;
      updateTranslationStatus(doc);
    }
  }
}

async function preparePageRegions(doc, entry, controller, active) {
  if (entry.regionPlan !== undefined || (health || await checkHealth()).localLayout !== 'pp-doclayout-v4') return;
  const source = entry.wrapper.querySelector('canvas');
  if (!source || !active()) return;
  const raster = document.createElement('canvas');
  raster.width = raster.height = 800;
  const context = raster.getContext('2d', { alpha: false, willReadFrequently: true });
  context.fillStyle = '#fff';
  context.fillRect(0, 0, 800, 800);
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, 800, 800);
  const response = await fetch('/api/layout/regions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-Paperdeck-Layout': '1' },
    body: context.getImageData(0, 0, 800, 800).data,
    signal: controller.signal,
  });
  if ([429, 502, 503, 504].includes(response.status)) return false;
  if (!response.ok) throw new Error('페이지 구조를 분석하지 못했습니다. 다시 시도해 주세요.');
  const { regions } = await response.json();
  if (!active()) return;
  const page = entry.pdfPage;
  const [text, operators] = await Promise.all([page.getTextContent(), page.getOperatorList()]);
  if (!active()) return;
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: doc.width / base.width });
  const layout = layoutForTranslation(page, viewport, text, operators, pdfjs, regions, true);
  await savePaper(doc, {}, [], undefined, { number: entry.number, regions });
  if (!active()) return;
  entry.regionPlan = regions;
  entry.layout = layout;
  entry.inlineBlocks = entry.inlinePlan ? inlineCandidates(layout, entry.inlinePlan, entry.number, viewport.width, viewport.height) : [];
  showTranslation(doc, entry);
}

function boundaryPage(doc, number) {
  if (number < 1 || number > doc.pages.length) return null;
  const entry = doc.pages[number - 1];
  if (entry.layout && entry.regionPlan) return { layout: entry.layout,
    width: entry.wrapper.clientWidth, height: entry.wrapper.clientHeight };
  if (!doc.boundaryPages.has(number)) {
    const pending = (async () => {
      const page = await doc.pdf.getPage(number);
      const [content, operators] = await Promise.all([page.getTextContent(), page.getOperatorList()]);
      const viewport = page.getViewport({ scale: 1 });
      const layout = layoutForTranslation(page, viewport, content, operators, pdfjs);
      return { layout, width: viewport.width, height: viewport.height };
    })().catch(() => null);
    doc.boundaryPages.set(number, pending);
    if (doc.boundaryPages.size > 6) doc.boundaryPages.delete(doc.boundaryPages.keys().next().value);
  }
  return doc.boundaryPages.get(number);
}

async function preparePageContinuations(doc, entry, active) {
  const currentPage = { layout: entry.layout, width: entry.wrapper.clientWidth, height: entry.wrapper.clientHeight };
  const [previous, next] = await Promise.all([boundaryPage(doc, entry.number - 1), boundaryPage(doc, entry.number + 1)]);
  if (!active()) return null;
  const replaced = new Set((entry.inlineBlocks || []).flatMap(block => block.replaces));
  let incoming = pageContinuation(previous, currentPage);
  let outgoing = pageContinuation(currentPage, next);
  if (replaced.has(incoming?.incoming)) incoming = null;
  if (replaced.has(outgoing?.outgoing)) outgoing = null;
  const owner = doc.displayedJoins.get(entry.number);
  const carried = owner?.prefix === incoming?.prefix && Boolean(owner &&
    doc.translations.has(owner.id) && !doc.partial.has(owner.id));
  entry.flowBlocks = continuationBlocks(entry.layout.paragraphs, outgoing, incoming, carried);
  return outgoing;
}

async function translatePage(doc, number, controller, active, retryDrafts) {
  try {
    const entry = await ensurePage(doc, number);
    if (!active() || !entry) return;
    const layoutFallback = await preparePageRegions(doc, entry, controller, active) === false;
    if (!active()) return;
    let blocks = entry.layout.paragraphs;
    if (!blocks.length) {
      const unmapped = entry.layout.unmappedProse.length;
      const notice = { text: entry.layout.referencesOnly ? '참고문헌 · 원문 유지' : unmapped ? 'PDF에서 번역할 본문을 인식하지 못했습니다.'
        : entry.text.trim() ? '번역할 본문이 없습니다.' : 'PDF에서 선택 가능한 텍스트가 없습니다.',
        noBody: !unmapped && Boolean(entry.text.trim()),
        coverage: { unmapped, unreadable: 0, incomplete: 0, oversized: 0, rejected: 0, overflow: 0 } };
      doc.notices.set(number, notice);
      await savePaper(doc, {}, [], { number, notice }).catch(() => {});
      return;
    }
    const untranslated = block => !block.continuationCue && (!doc.translations.has(block.id) || doc.partial.has(block.id));
    if (blocks.some(untranslated)) {
      const connection = health?.localTranslation ? health : await checkHealth();
      if (!connection.localTranslation || !doc.pair.revision || doc.pair.revision !== selectedPair(connection, doc.pair.edition?.id).revision) {
        const text = !connection.localTranslation ? '로컬 번역 모델을 찾을 수 없습니다. Paperdeck 실행 상태를 확인하세요.'
          : !connection.translationPair ? '리더와 서버 버전이 다릅니다. 최신 Paperdeck에서 PDF를 다시 열어 주세요.'
            : '로컬 번역 모델이 바뀌었습니다. Paperdeck을 새로고침해 주세요.';
        if (active()) doc.notices.set(number, { text, retry: !connection.localTranslation, modelUnavailable: true });
        return;
      }
    }
    if (!active()) return;
    const unreadable = new Set();
    const termMisses = new Set();
    const previousReview = doc.notices.get(number)?.review || [];
    const issues = new Map(previousReview.map(row => [row.id, row.issues]));
    const drafts = new Map(previousReview.map(row => [row.id, row.sentences]));
    const attempted = new Set();
    let definitions = [];
    async function translateBlocks(pending) {
      for (const batch of translationBatches(pending.filter(block => block.text.length <= 15000))) {
        const response = await fetch('/api/translate/local', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ blocks: batch.map(({ id, text }) => ({ id, text })),
            includeDrafts: true,
            ...(retryDrafts && { retryDrafts: true }),
            ...(doc.pair.revision && { modelRevision: doc.pair.revision }),
            ...(doc.profileKey && { keepTerms: cleanPaperTerms([...definitions, ...doc.terms]) }),
            ...(doc.profileKey && { terminology: doc.activeGlossary || {dictionary: false, rules: []} }) }),
          signal: controller.signal,
        });
        const result = await response.json().catch(error => { if (response.ok) throw error; return {}; });
        if (!active()) return;
        if (!response.ok) {
          const error = new Error(result.error || '페이지 번역에 실패했습니다.');
          error.retry = response.status === 408 || response.status === 429 || response.status >= 500;
          error.modelUnavailable = response.status === 409;
          throw error;
        }
        validateTranslationResponse(batch, result);
        const partial = new Set(result.partial);
        const kept = new Set(result.skipped.filter(id => doc.partial.has(id)));
        for (const { id } of batch) {
          attempted.add(id);
          if (kept.has(id)) continue;
          issues.delete(id);
          drafts.delete(id);
        }
        for (const { id, sentence, reason } of result.issues || []) {
          if (kept.has(id)) continue;
          if (!issues.has(id)) issues.set(id, []);
          issues.get(id).push({ sentence, reason });
        }
        for (const { id, sentences } of result.drafts || []) {
          if (kept.has(id)) continue;
          drafts.set(id, sentences.map(({ text, translation, reason, candidate }) => ({ text, translation, reason, candidate })));
        }
        for (const id of result.unreadable || []) unreadable.add(id);
        for (const id of result.termMisses || []) termMisses.add(id);
        const records = result.translations.map(item => ({ ...item, partial: partial.has(item.id) }));
        for (const item of records) {
          doc.translations.set(item.id, item.translation);
          if (item.partial) doc.partial.add(item.id);
          else doc.partial.delete(item.id);
        }
        showTranslation(doc, entry);
        if (records.length) savePaper(doc, {}, records).catch(() => {});
      }
    }
    if (entry.inlinePlan === undefined && !entry.layout.formulas.size && needsInlineRecovery(entry.layout) && doc.record.blob?.size <= 24 * 1024 * 1024) {
      const recovered = await fetch(`/api/layout/inline?page=${number}`, {
        method: 'POST', headers: { 'Content-Type': 'application/pdf', 'X-Paperdeck-Layout': '1' },
        body: doc.record.blob, signal: controller.signal,
      }).then(response => response.ok ? response.json() : null).catch(() => null);
      if (!active()) return;
      entry.inlinePlan = recovered;
      if (recovered) entry.inlineBlocks = inlineCandidates(entry.layout, recovered, number, entry.wrapper.clientWidth, entry.wrapper.clientHeight);
    }
    const outgoing = await preparePageContinuations(doc, entry, active);
    if (!active()) return;
    blocks = entry.flowBlocks;
    showTranslation(doc, entry);
    if (doc.profileKey) definitions = pageDefinitionTerms([...blocks, ...(entry.inlineBlocks || [])].map(block =>
      ({ ...block, text: block.text.replace(/\bPXM\d{4}\b/g, ' ') })));
    if (entry.inlineBlocks?.length) {
      const replaced = new Set(entry.inlineBlocks.flatMap(block => block.replaces));
      const pending = [...entry.inlineBlocks, ...blocks.filter(block => !replaced.has(block.id))].filter(untranslated);
      if (pending.length) await translateBlocks(pending);
      else showTranslation(doc, entry);
      if (!active()) return;
    }
    const activeBlocks = new Set((entry.visibleParagraphs || blocks).map(block => block.id));
    await translateBlocks(blocks.filter(block => activeBlocks.has(block.id) && untranslated(block) && !attempted.has(block.id)));
    if (!active()) return;
    showTranslation(doc, entry);
    if (outgoing) {
      const id = blocks.find(block => block.id.endsWith('-joined') && block.text.endsWith(outgoing.completed))?.id;
      const rendered = id && entry.translationLayer.querySelector('.translated-line[data-block-id="' + CSS.escape(id) + '"]');
      if (rendered && !doc.partial.has(id)) doc.displayedJoins.set(number + 1, { id, prefix: outgoing.prefix });
      else doc.displayedJoins.delete(number + 1);
    }
    const coverage = pageCoverage(doc, entry, unreadable);
    const visible = entry.visibleParagraphs || blocks;
    const unresolved = visible.filter(untranslated);
    const notice = { processed: true, unreadable, coverage, termMisses: termMisses.size,
      text: layoutFallback ? (unresolved.length ? '기본 레이아웃 분석 사용' : '번역 완료 · 기본 레이아웃 분석 사용') : '',
      retry: unresolved.some(block => block.text.length <= 15000 && !unreadable.has(block.id)),
      review: unresolved.filter(block => issues.has(block.id) && !unreadable.has(block.id))
        .map(({ id }) => ({ id, issues: issues.get(id), sentences: drafts.get(id) || [] })) };
    doc.notices.set(number, notice);
    await savePaper(doc, {}, [], { number, notice, inlinePlan: entry.inlinePlan?.blocks?.length ? entry.inlinePlan : null })
      .catch(() => { if (active()) window.console.warn('Paperdeck: translation cache could not be saved'); });
  } catch (error) {
    if (active()) doc.notices.set(number, { ...doc.notices.get(number), text: error.message || '페이지 번역에 실패했습니다.',
      retry: error.retry !== false, modelUnavailable: error.modelUnavailable });
  }
}

function renderChat(doc) {
  const container = $('chatMessages');
  $('chatEmpty').hidden = Boolean(doc.chats.length);
  container.replaceChildren(...doc.chats.map(message => {
    const bubble = document.createElement('div');
    bubble.className = `chat-message ${message.role === 'user' ? 'user' : 'assistant'}`;
    bubble.textContent = message.content;
    if (message.model) {
      const label = document.createElement('small');
      label.className = 'answer-model';
      label.textContent = message.model;
      bubble.prepend(label);
    }
    if (message.citations?.length) {
      const list = document.createElement('div');
      list.className = 'citation-list';
      for (const citation of message.citations) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'button citation';
        button.textContent = `원문 ${citation.page}쪽`;
        button.title = citation.quote || '';
        button.onclick = () => goToPage(citation.page);
        list.append(button);
      }
      bubble.append(list);
    }
    return bubble;
  }));
  $('chatScroll').scrollTop = $('chatScroll').scrollHeight;
}

async function readAnswer(response, onDelta) {
  if (!response.ok || !response.headers.get('content-type')?.includes('application/x-ndjson')) {
    const result = await response.json();
    if (!response.ok || !result.answer) throw new Error(result.error || '답변을 받지 못했습니다.');
    return result;
  }
  const decoder = new TextDecoder();
  let pending = '', result;
  for await (const chunk of response.body) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const line of lines) {
      if (!line) continue;
      const item = JSON.parse(line);
      if (item.error) throw new Error(item.error);
      if (item.delta) onDelta(item.delta);
      if (item.done) result = item;
    }
  }
  if (!result?.answer) throw new Error('답변이 완료되지 않았습니다.');
  return result;
}

async function questionContext(doc, signal) {
  const order = new Set([doc.number, 1, doc.number + 1, doc.number - 1, 2, 3]);
  const stride = Math.max(1, Math.floor(doc.pages.length / 6));
  for (let index = 4; index <= doc.pages.length; index += stride) order.add(index);
  order.add(doc.pages.length);
  const blocks = [];
  for (const number of order) {
    if (number < 1 || number > doc.pages.length) continue;
    signal.throwIfAborted();
    const entry = doc.pages[number - 1];
    if (!entry.text) {
      const page = entry.pdfPage ||= await doc.pdf.getPage(number);
      const content = await page.getTextContent();
      entry.text = content.items.map(item => item.str || '').join(' ');
    }
    const text = entry.text.replace(/\s+/g, ' ').trim().slice(0, 3600);
    if (text) blocks.push({ id: `page-${number}`, page: number, text });
    if (blocks.length === 12) break;
  }
  return blocks;
}

async function askQuestion(question) {
  const doc = current;
  if (!doc || !question || doc.question) return;
  const selected = chatSelection();
  const controller = new AbortController();
  doc.question = controller;
  $('sendQuestion').disabled = true;
  $('cancelQuestion').hidden = false;
  $('chatStatus').textContent = '원문 근거를 찾고 있습니다…';
  try {
    if (!selected.ready && !(selected.provider === 'basic' && (await checkHealth()).configured)) {
      if (selected.provider === 'chatgpt') await refreshChatConnection();
      if (current !== doc) return;
      if (!chatSelection().ready || chatSelection().provider !== selected.provider) {
        if (current === doc) $('settingsDialog').showModal();
        return;
      }
      selected.model = chatSelection().model;
    }
    if (controller.signal.aborted) return;
    const blocks = await questionContext(doc, controller.signal);
    if (!blocks.length) throw new Error('질문에 사용할 원문 텍스트가 없습니다.');
    const container = $('chatMessages');
    const visibleQuestion = document.createElement('div');
    visibleQuestion.className = 'chat-message user';
    visibleQuestion.textContent = question;
    const draft = document.createElement('div');
    draft.className = 'chat-message assistant streaming';
    draft.hidden = true;
    $('chatEmpty').hidden = true;
    container.append(visibleQuestion, draft);
    $('chatScroll').scrollTop = $('chatScroll').scrollHeight;
    $('chatStatus').textContent = '답변을 준비하고 있습니다…';
    const response = await fetch('/api/assistant', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: selected.provider, model: selected.model,
        title: doc.title, question, blocks, history: doc.chats.slice(-8) }),
      signal: controller.signal,
    });
    const result = await readAnswer(response, delta => {
      const first = draft.hidden;
      const scroll = $('chatScroll');
      const follow = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 120;
      draft.hidden = false;
      draft.append(delta);
      if (first) $('chatStatus').textContent = 'ChatGPT가 답변하고 있습니다…';
      if (follow) scroll.scrollTop = scroll.scrollHeight;
    });
    if (current !== doc) return;
    doc.chats.push({ role: 'user', content: question }, { role: 'assistant', content: result.answer,
      citations: result.citations, model: result.model || '기본 AI' });
    if ($('chatInput').value.trim() === question) $('chatInput').value = '';
    renderChat(doc);
    savePaper(doc, { chats: doc.chats }).catch(() => {});
  } catch (error) {
    if (current === doc) {
      renderChat(doc);
      $('chatStatus').textContent = controller.signal.aborted ? '답변을 중지했습니다.' : error.message || '질문을 다시 보내 주세요.';
    }
  } finally {
    doc.question = null;
    if (current === doc) {
      $('sendQuestion').disabled = false;
      $('cancelQuestion').hidden = true;
      if ($('chatStatus').textContent.endsWith('…')) $('chatStatus').textContent = '';
    }
  }
}

$('homeButton').onclick = showHome;
$('openUpload').onclick = $('choosePdf').onclick = () => $('pdfInput').click();
$('pdfInput').onchange = event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (file) openPdf(file);
};
$('previousPage').onclick = () => goToPage(current.number - (current.spread ? 2 : 1));
$('nextPage').onclick = () => goToPage(current.number + (current.spread ? 2 : 1));
$('twoPage').onclick = () => {
  if (!current) return;
  current.spreadPreferred = !current.spreadPreferred;
  localStorage.setItem(spreadPreference, String(current.spreadPreferred));
  resizePages(current);
};
$('currentPageInput').onchange = event => goToPage(Number(event.target.value));
$('currentPageInput').onkeydown = event => { if (event.key === 'Enter') event.target.blur(); };
for (const [id, adjust] of [
  ['zoomOut', zoom => Math.max(.6, zoom - .2)],
  ['zoomIn', zoom => Math.min(2.4, zoom + .2)],
  ['zoomLabel', () => 1],
]) {
  $(id).onclick = () => {
    if (!current) return;
    current.zoom = adjust(current.zoom);
    resizePages(current);
    $('zoomLabel').textContent = `${Math.round(current.zoom * 100)}%`;
  };
}
$('translatePageBtn').onclick = () => {
  const doc = current;
  if (!doc) return;
  doc.enabled = !doc.enabled;
  localStorage.setItem(translationPreference, String(doc.enabled));
  if (!doc.enabled) stopTranslation(doc);
  else if (doc.notices.get(doc.number)?.retry) doc.notices.delete(doc.number);
  for (const entry of doc.pages) if (entry.layout) showTranslation(doc, entry);
  updateTranslationStatus(doc);
  scheduleTranslation(doc, doc.enabled);
};
function setTranslationScope(scope) {
  const doc = current;
  if (!doc || doc.scope === scope) return;
  stopTranslation(doc);
  doc.scope = scope;
  doc.batchPaused = false;
  updateTranslationStatus(doc);
  scheduleTranslation(doc);
}

$('scopePage').onclick = () => setTranslationScope('page');
$('scopeDocument').onclick = () => setTranslationScope('document');

$('translationSettingsBtn').onclick = async () => {
  const dialog = $('translationSettingsDialog');
  const doc = current;
  const field = $('paperTerms');
  const save = $('saveTranslationSettings');
  if (!health?.translationPair) await checkHealth();
  if (doc !== current || dialog.open) return;
  const pair = doc?.pair || selectedPair(health);
  $('translationPairInfo').textContent = pairLabel(pair);
  const editions = health?.translationEditions || [];
  $('editionSection').hidden = !editions.length;
  $('translationEdition').replaceChildren(...editions.map(item => new Option(item.label, item.id)));
  $('translationEdition').value = pair.edition?.id || '';
  $('editionHint').textContent = health?.packWarning || '모델을 바꾸면 현재 번역을 새로 만듭니다. 다음 논문에도 이 선택을 사용합니다.';
  $('keepEnglishTermsOption').hidden = !pair.glossary;
  $('keepEnglishTerms').checked = localStorage.getItem(termsPreference) === 'true';
  $('paperTermOptions').hidden = !doc || !pair.glossary;
  $('useMeshTerms').checked = doc?.glossary.dictionary === true;
  $('useFullMesh').checked = doc?.glossary.fullMesh === true;
  $('meshQuery').value = '';
  $('meshHits').replaceChildren();
  $('paperGlossaryFile').value = '';
  $('paperGlossary').value = doc?.glossary.rules.map(({ action, source, target }) =>
    [action, source, target].filter(value => value !== undefined).join(' | ')).join('\n') || '';
  field.value = '';
  field.disabled = save.disabled = Boolean(doc && pair.glossary);
  $('paperTermsStatus').textContent = doc ? '논문에서 용어를 찾는 중…' : '';
  dialog.showModal();
  if (!doc || !pair.glossary) return;
  const terms = await paperTerms(doc);
  if (!dialog.open || current !== doc) return;
  field.value = terms.join('\n');
  field.dataset.initial = JSON.stringify(terms);
  field.dataset.mode = doc.termMode;
  field.disabled = save.disabled = false;
  $('paperTermsStatus').textContent = `최대 ${termLimit}개까지 저장합니다.`;
};
$('resetPaperTerms').onclick = async () => {
  const doc = current, field = $('paperTerms');
  if (!doc || field.disabled) return;
  const {current: terms} = await suggestedPaperTerms(doc);
  if (current !== doc || !$('translationSettingsDialog').open) return;
  field.value = terms.join('\n');
  field.dataset.initial = JSON.stringify(terms);
  field.dataset.mode = 'auto';
  $('paperTermsStatus').textContent = '자동 추천을 불러왔습니다. 적용하면 저장합니다.';
};
$('cancelTranslationSettings').onclick = () => $('translationSettingsDialog').close();
let meshRequest;
$('useFullMesh').onchange = () => {
  if ($('useFullMesh').checked) $('keepEnglishTerms').checked = true;
};
$('meshQuery').onkeydown = event => {
  if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); $('meshSearch').click(); }
};
$('meshSearch').onclick = async () => {
  meshRequest?.abort();
  const controller = meshRequest = new AbortController();
  const query = $('meshQuery').value.trim();
  const doc = current;
  const hits = $('meshHits');
  hits.replaceChildren();
  if (!query) return;
  try {
    const response = await fetch('/api/mesh?q=' + encodeURIComponent(query), { signal: controller.signal });
    if (!response.ok) throw Error();
    const result = await response.json();
    if (current !== doc || query !== $('meshQuery').value.trim() || controller.signal.aborted) return;
    if (!result.hits.length) hits.textContent = '일치하는 표기가 없습니다.';
    for (const { spelling, heading, id } of result.hits) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button';
      button.textContent = spelling + ' · ' + heading + ' (' + id + ')';
      button.title = '이 표기를 논문의 원어 유지 규칙에 추가';
      button.onclick = () => {
        const field = $('paperGlossary');
        const next = [field.value.trim(), 'keep | ' + spelling].filter(Boolean).join('\n');
        if (!parseGlossaryRules(next)) {
          $('paperTermsStatus').textContent = '규칙의 중복, 표기 형식 또는 40개 한도를 확인해 주세요.';
          return;
        }
        field.value = next;
        $('keepEnglishTerms').checked = true;
        $('paperTermsStatus').textContent = '적용을 누르면 이 논문에서 선택한 표기를 영어로 유지합니다.';
      };
      hits.append(button);
    }
  } catch {
    if (!controller.signal.aborted && doc === current) hits.textContent = '로컬 MeSH 검색에 실패했습니다.';
  }
};
$('paperGlossaryFile').onchange = async event => {
  const input = event.currentTarget;
  const file = input.files[0];
  if (!file) return;
  const doc = current;
  const field = $('paperGlossary');
  const before = field.value;
  const stillOpen = () => current === doc && $('translationSettingsDialog').open && input.files[0] === file;
  try {
    if (file.size > 36000) throw new Error();
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()).trim();
    if (!stillOpen() || field.value !== before) return;
    if (text.length > field.maxLength || !parseGlossaryRules(text)?.length) throw new Error();
    field.value = text;
    $('paperTermsStatus').textContent = '용어집을 불러왔습니다. 적용을 누르면 이 논문에 저장합니다.';
  } catch {
    if (stillOpen()) $('paperTermsStatus').textContent = 'UTF-8 규칙 파일을 확인해 주세요. 최대 40개, 9000자입니다.';
  }
};
$('translationSettingsForm').onsubmit = event => {
  event.preventDefault();
  const keepTerms = $('keepEnglishTerms').checked;
  const doc = current;
  if (!(doc?.pair || health?.translationPair || defaultPair).glossary) {
    $('translationSettingsDialog').close();
    return;
  }
  const rules = doc ? parseGlossaryRules($('paperGlossary').value) : [];
  if (rules === null) {
    $('paperTermsStatus').textContent = '용어집 형식 또는 중복 항목을 확인해 주세요. 최대 40개입니다.';
    $('paperGlossary').focus();
    return;
  }
  const next = selectedPair(health, $('translationEdition').value);
  const changed = Boolean(doc && next.edition && next.revision !== doc.pair.revision);
  if (next.edition) {
    localStorage.setItem(editionKey, next.edition.id);
    displayEdition(next);
  }
  if (changed) {
    stopTranslation(doc);
    doc.pair = next;
    doc.translationRevision = `${translationRevision}.13:${next.revision}`;
    doc.profiles.clear();
    doc.displayedJoins.clear();
    for (const page of doc.pages) page.flowBlocks = null;
    notice(next.edition.label + ' 모델을 선택했습니다.');
  }
  localStorage.setItem(termsPreference, String(keepTerms));
  $('translationSettingsDialog').close();
  if (!doc) return;
  const previous = doc.profileKey;
  doc.glossary = { dictionary: $('useMeshTerms').checked,
    ...($('useFullMesh').checked && { fullMesh: true }), rules };
  doc.terms = cleanPaperTerms($('paperTerms').value.split(/\r?\n/u));
  doc.termMode = JSON.stringify(doc.terms) === $('paperTerms').dataset.initial ? $('paperTerms').dataset.mode : 'user';
  savePaper(doc, { ...savedTermSettings(doc), paperGlossary: doc.glossary }).catch(() => notice('용어 목록을 저장하지 못했습니다.'));
  selectTranslationProfile(doc, keepTerms);
  if (!changed && previous === doc.profileKey) return;
  stopTranslation(doc);
  doc.batchPaused = false;
  doc.pages.forEach(entry => { if (entry.layout) showTranslation(doc, entry); });
  updateTranslationStatus(doc);
  scheduleTranslation(doc);
};

$('batchAction').onclick = () => {
  const doc = current;
  if (!doc) return;
  doc.batchPaused = Boolean(doc.translation);
  if (doc.batchPaused) stopTranslation(doc);
  else scheduleTranslation(doc, true);
  updateTranslationStatus(doc);
};
$('retryTranslation').onclick = () => scheduleTranslation(current, true);
const validationReasons = {
  number_changed: '수치 불일치', identifier_changed: '식별자 불일치', notation_changed: '기호 불일치',
  scientific_context_missing: '연구 조건 누락', incomplete_prose: '문장 일부 누락 가능성',
  scientific_binding_changed: '수식 또는 측정 대상 확인', scientific_alignment_review: '수식·측정값 주변의 문장 연결 확인',
  quantity_or_unit_changed: '수량 또는 단위 불일치', reference_identifier_changed: '인용 표기 불일치',
  dose_route_changed_or_unclear: '투여 경로 불일치', experimental_context_changed: '실험 조건 불일치',
  literal_changed: '원문 표기 불일치', term_changed: '용어 불일치', copied_source_prose: '원문 문장 잔류',
  invalid_translation: '번역 표현 확인', input_too_long: '입력 문장 길이 초과', output_too_long: '번역 길이 초과',
};
$('translationReport').onclick = () => {
  const doc = current;
  if (!doc) return;
  const body = $('translationReportBody');
  body.replaceChildren();
  for (const { number, message, unmapped, unreadable, rejected, oversized, incomplete, overflow, termMisses } of pageTranslationReports(doc)) {
    if (!unmapped && !unreadable && !rejected && !incomplete && !overflow && !termMisses) continue;
    const heading = document.createElement('h3');
    heading.textContent = `${number}쪽`;
    body.append(heading);
    for (const text of [
      termMisses ? `${termMisses}문단은 영어 용어를 모두 보존하지 못해 기존 번역이나 원문을 사용했습니다.` : '',
      unmapped ? `본문으로 보이는 ${unmapped}줄을 번역할 문단에 연결하지 못했습니다.` : '',
      unreadable ? `${unreadable}문단은 PDF에서 글자나 기호를 읽지 못해 원문을 유지했습니다.` : '',
      rejected ? `${rejected}문단에서 표시할 번역을 얻지 못해 원문을 유지했습니다.` : '',
      oversized ? `그중 ${oversized}문단은 한 번에 처리할 수 있는 길이를 넘었습니다.` : '',
      incomplete ? `${incomplete}문단의 번역을 지면에 표시했습니다. 물음표를 눌러 원문과 대조할 수 있습니다.` : '',
      overflow ? `${overflow}문단의 번역을 지면에 배치하지 못했습니다.` : '',
    ].filter(Boolean)) {
      const paragraph = document.createElement('p');
      paragraph.textContent = text;
      body.append(paragraph);
    }
    const entry = doc.pages[number - 1];
    const tiles = detectedFormulaTiles(entry.wrapper.querySelector('canvas'), entry.layout?.formulas,
      entry.wrapper.clientWidth, entry.wrapper.clientHeight);
    const sourceLink = id => {
      const source = document.createElement('button');
      source.type = 'button';
      source.className = 'button citation';
      source.textContent = '원문 위치';
      source.onclick = () => {
        $('translationReportDialog').close();
        const markers = entry.translationLayer?.querySelectorAll('.translation-details, .translation-unresolved') || [];
        const marker = [...markers].find(node => node.dataset.blockId === id);
        if (!marker) return goToPage(number);
        const view = workspace.getBoundingClientRect();
        const sheet = entry.wrapper.getBoundingClientRect();
        const at = marker.getBoundingClientRect().top - 72;
        const target = Math.max(sheet.top, Math.min(at, sheet.bottom - readingLineOffset(view.height) - 2));
        workspace.scrollTo({ top: workspace.scrollTop + target - view.top, behavior: 'instant' });
        marker.focus({ preventScroll: true });
      };
      return source;
    };
    for (const { id, issues, sentences } of message?.review || []) {
      const card = document.createElement('article');
      const heading = document.createElement('h4');
      heading.textContent = [...new Set(issues.map(({ reason }) => validationReasons[reason] || '추가 확인'))].join(' · ');
      card.append(heading);
      for (const sentence of sentences) {
        const row = document.createElement('p');
        if (sentence.translation !== null && sentence.reason === null) {
          row.lang = doc.pair.target;
          appendNotation(row, academicProse(sentence.translation, doc.pair.target), tiles);
        } else {
          const label = document.createElement('strong');
          if (sentence.candidate) {
            const preview = document.createElement('p');
            preview.className = 'translation-review-card';
            preview.lang = doc.pair.target;
            appendNotation(preview, `확인 필요 · ${academicProse(sentence.candidate, doc.pair.target)}`, tiles);
            card.append(preview);
          }
          label.textContent = `원문 · ${validationReasons[sentence.reason] || '추가 확인'} `;
          const original = document.createElement('span');
          original.lang = doc.pair.source;
          appendNotation(original, sentence.text, tiles);
          row.append(label, original);
        }
        card.append(row);
      }
      card.append(sourceLink(id));
      body.append(card);
    }
    for (const [index, id] of (entry.overflow || []).entries()) {
      const text = doc.translations.get(id);
      if (!text) continue;
      const card = document.createElement('article');
      const heading = document.createElement('h4');
      heading.textContent = `문단 ${index + 1}`;
      const translation = document.createElement('p');
      translation.lang = doc.pair.target;
      appendNotation(translation, academicProse(text, doc.pair.target), tiles);
      card.append(heading, translation, sourceLink(id));
      body.append(card);
    }
  }
  $('translationReportDialog').showModal();
};
$('toggleInsightPanel').onclick = () => toggleQuestionPanel($('readerInsights').hidden);
$('closeQuestionPanel').onclick = () => {
  toggleQuestionPanel(false);
  $('toggleInsightPanel').focus();
};
$('settingsBtn').onclick = () => {
  $('settingsDialog').showModal();
  if (chatSelection().provider === 'chatgpt') refreshChatConnection();
  else checkHealth();
};
$('checkConnection').onclick = () => chatSelection().provider === 'chatgpt' ? refreshChatConnection() : checkHealth();
$('cancelQuestion').onclick = () => current?.question?.abort();
$('chatForm').onsubmit = event => {
  event.preventDefault();
  askQuestion($('chatInput').value.trim());
};
for (const button of document.querySelectorAll('[data-question]')) button.onclick = () => {
  $('chatInput').value = button.dataset.question;
  $('chatInput').focus();
};

let dragDepth = 0;
window.addEventListener('dragenter', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  dragDepth++;
  document.body.classList.add('dragging');
});
window.addEventListener('dragover', event => {
  if (event.dataTransfer.types.includes('Files')) event.preventDefault();
});
window.addEventListener('dragleave', () => {
  if (dragDepth > 0) dragDepth--;
  if (!dragDepth) document.body.classList.remove('dragging');
});
window.addEventListener('drop', event => {
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  openPdf(event.dataTransfer.files[0]);
});

async function openFromLauncher() {
  const token = /^#open=([a-f0-9]{48})$/.exec(location.hash)?.[1];
  if (!token) return;
  history.replaceState(null, '', location.pathname + location.search);
  try {
    const response = await fetch(`/api/open-pdf/${token}`);
    if (!response.ok) throw new Error();
    const name = decodeURIComponent(response.headers.get('X-Paperdeck-File-Name') || '논문.pdf');
    await openPdf(new File([await response.blob()], name, { type: 'application/pdf' }));
  } catch {
    notice('Windows에서 전달한 PDF를 열 수 없습니다. 파일을 다시 선택해 주세요.');
  }
}

if ([...document.querySelectorAll('link[rel="stylesheet"]')].every(link => link.sheet?.cssRules.length)) {
  $('launchHelp').hidden = true;
  document.querySelector('.app').hidden = false;
}
checkHealth();
renderRecent().catch(() => {});
window.addEventListener('hashchange', openFromLauncher);
openFromLauncher();
