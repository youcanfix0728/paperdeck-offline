export const termLimit = 20;
const glossaryLimit = 40;

export function normalizeGlossaryRules(rules) {
  if (!Array.isArray(rules) || rules.length > glossaryLimit) return null;
  const result = [];
  const sources = new Set();
  for (const rule of rules) {
    if (!rule || typeof rule.source !== 'string' || !['keep', 'ignore', 'force_map'].includes(rule.action)) return null;
    const source = rule.source.trim().replace(/\s+/gu, ' ');
    const key = source.toLowerCase().replace(/[\s‐‑–-]+/gu, ' ');
    if (!source || source.length > 250 || !/[\p{L}\p{N}]/u.test(source) ||
        /[\p{Cc}\p{Cf}|]/u.test(rule.source) || sources.has(key)) return null;
    sources.add(key);
    if (rule.action === 'force_map') {
      if (typeof rule.target !== 'string' || /[\p{Cc}\p{Cf}|]/u.test(rule.target)) return null;
      const target = rule.target.trim();
      if (!target || target.length > 100 || !/\p{L}/u.test(target)) return null;
      result.push({ action: rule.action, source, target });
    } else {
      if (rule.target !== undefined) return null;
      result.push({ action: rule.action, source });
    }
  }
  return result;
}

export function parseGlossaryRules(text) {
  const rules = [];
  for (const line of text.split(/\r?\n/u).filter(line => line.trim())) {
    const [action, source, target, ...extra] = line.split('|').map(value => value.trim());
    if (extra.length) return null;
    rules.push({ action, source, ...(target !== undefined && { target }) });
  }
  return normalizeGlossaryRules(rules);
}

const stop = new Set(('a an and are as at be been both but by can could did do does for from had has have hence ' +
  'in into is it its may must of on or our that the their them then these they this those through to under was ' +
  'were when where which will with would used using showed shown shows included also respectively however ' +
  'study studies results research data figure table calculated performed developed predict determine identify ' +
  'evaluated evaluate limiting provides provide represents represent describes describe').split(' '));
const common = new Set(('model method results data analysis system group study time value effect rate number paper ' +
  'treatment different various total present following other approach cases model models').split(' '));
// C-value ranks overlapping phrases by frequency, which cannot by itself
// distinguish a noun phrase from a repeated scientific statement.
const functionWord = /^(?:remains?|remained|becomes?|became|seems?|seemed|appears?|appeared|suggests?|suggested|demonstrates?|demonstrated|indicates?|indicated|found|finds|reported|observed|involves?|involved|yielded|yields|reveals?|revealed|compared|received|underwent|led|therefore|thus|moreover|furthermore|overall|such|during|between|among|over|after|before|than|very|these|those|we|they|this|there|which|different|various)$/u;
const nonNominalEnd = /(?:ly|ous|able|ible|ical|ive|less|ened|ized|ised|ated)$/u;
const nounSuffix = /(?:tion|sion|ment|ness|ity|ance|ence|sis|osis|ase|ome|omics|tomy|graphy|metry|ology|pathy|emia|statin|mab|nib|ide|ium|ism|age|ure|ing)s?$/u;
const nounHeads = new Set(('index indices matrix matrices basis score volume mass weight length dose dosage level levels ' +
  'axis axes cell cells tissue tissues blood pressure pressures flow rate rates half-life clearance uptake onset ' +
  'velocity protein proteins receptor receptors channel channels coefficient coefficients ratio ratios acid acids ' +
  'phase state states disease trial pain loss risk assay bias model models cache caches memory network algorithm').split(' '));
const closedStart = /^(?:a|an|the|its|their|each|using|with|without|of|for|in|on|by)$/iu;
const closedEnd = /^(?:is|are|was|were|has|have|had|can|might|may|and|or|of|in|for|from|with|between|showed|increased|decreased)$/iu;
function nominalWindow(words, start, end) {
  const phrase = words.slice(start, end+1);
  if (phrase.some(w => functionWord.test(w.toLowerCase()) ||
      (w.length > 4 && /ly$/iu.test(w) && !/^(?:assembly|family|supply)$/iu.test(w)))) return false;
  const raw = words[end], head = raw.toLowerCase();
  if (nounHeads.has(head) || nounSuffix.test(head) || /^[A-Z][A-Z0-9-]{1,}$/u.test(raw)) return true;
  if (nonNominalEnd.test(head) || /(?:ed|est)$/u.test(head) ||
      /^(?:spent|taken|given|found|seen|shown|made|known|held|done|lost|higher|lower)$/u.test(head)) return false;
  // Unfamiliar nouns can still qualify in noun position, without a dictionary.
  return (start===0 || closedStart.test(words[start-1])) && (end===words.length-1 || closedEnd.test(words[end+1]));
}
const curated = [
  'tissue-to-plasma partition coefficient', 'physiologically based pharmacokinetic model',
  'physiologically based pharmacokinetic modeling', 'pegylated liposomal doxorubicin',
  'free doxorubicin', 'encapsulated doxorubicin', 'plasma protein binding',
  'glomerular filtration rate', 'hepatic clearance', 'maximum likelihood estimation',
  'profile likelihood', 'cluster gauss-newton method', 'confidence interval',
  'drug-drug interaction', 'sensitivity analysis', 'dose-response relationship',
  'concentration-time profile', 'area under the curve', 'Doxil', 'PBPK', 'AUC',
];
const normalize = term => term.toLowerCase().replace(/\s*[-‐‑–]\s*/g, '-').replace(/\s+/g, ' ').trim();
const containsTerm = (text, term) => new RegExp('(?:^|[^a-z0-9])' + normalize(term) + '(?=$|[^a-z0-9])', 'u').test(text);

export function pageDefinitionTerms(blocks) {
  const terms = [];
  for (const {text, role} of blocks) {
    if (role === 'unreadable-text' || !/^(?:where\b|in which\b)|[A-Za-zα-ω]\w{0,6}_\{[^}]+\}\s+(?:is|denotes|represents)\b/iu.test(text)) continue;
    const source = normalize(text);
    const compounds = source.matchAll(/\b(?:encapsulated|free|unbound) ([a-z][a-z-]+)(?=\s+(?:in|of|and|concentrations?)\b|[.,;)]|$)/gu);
    for (const match of compounds) if (!stop.has(match[1]) && !common.has(match[1])) terms.push(match[0]);
    const parameters = source.matchAll(/\b(?:[a-z]+-to-[a-z]+ partition coefficient|(?:plasma|blood|lymphatic|lymph) flow(?: rate)?|(?:membrane|vascular|plasma protein) (?:permeability|binding|reflection) coefficient|lymphatic reflection coefficient)\b/gu);
    for (const match of parameters) terms.push(match[0]);
  }
  return cleanPaperTerms(terms.sort((a, b) => b.length - a.length)).filter((term, index, all) =>
    !all.slice(0, index).some(longer => containsTerm(normalize(longer), term))).slice(0, 8);
}

export function cleanPaperTerms(terms) {
  const unique = new Map();
  for (const term of terms) {
    const key = normalize(term);
    if (key.length < 2 || key.length > 84 || !/^[a-z][a-z0-9 -]*[a-z0-9]$/u.test(key) ||
        !/[a-z]{2}/u.test(key) || unique.has(key)) continue;
    unique.set(key, term.trim());
    if (unique.size === termLimit) break;
  }
  return [...unique.values()];
}

export function rankPaperTerms(title, excerpts, { legacy = false } = {}) {
  const candidates = new Map();
  const record = (term, emphasis, abbreviation = false) => {
    const key = normalize(term);
    const words = key.split(' ');
    const previous = candidates.get(key);
    if (previous) {
      previous.count++;
      previous.emphasis = Math.max(emphasis, previous.emphasis);
      previous.abbreviation ||= abbreviation;
    } else candidates.set(key, { key, term, words: words.length, count: 1, emphasis, abbreviation, longer: [] });
  };
  const sections = [[title, 3], ...excerpts.map((text, index) => [text, index === 0 ? 1 : 0])];
  for (const [text, emphasis] of sections) {
    for (const match of text.matchAll(/((?:[A-Za-z][A-Za-z0-9‐‑–-]*[ \t]+){1,8}[A-Za-z][A-Za-z0-9‐‑–-]*)[ \t]*\(([A-Z][A-Z0-9]{1,7})\)/gu)) {
      const phrase = match[1].split(/\s+/u).slice(-match[2].length).join(' ');
      if (phrase.split(/[\s-]+/u).map(word => word[0]).join('').toUpperCase() === match[2]) record(phrase, 4, true);
    }
    for (const chunk of text.matchAll(/[A-Za-z][A-Za-z0-9‐‑–-]*(?:[ \t]+[A-Za-z0-9][A-Za-z0-9‐‑–-]*)*/gu)) {
      const words = chunk[0].split(/\s+/u);
      for (let i = 0; i < words.length; i++) {
        if (stop.has(normalize(words[i])) || !/[A-Za-z]{2}/u.test(words[i])) continue;
        for (let end = i + 1; end < Math.min(i + 5, words.length); end++) {
          const tail = normalize(words[end]);
          if (stop.has(tail) || !/[a-z]{2}/u.test(tail)) break;
          if (!common.has(tail) && (legacy || nominalWindow(words, i, end))) record(words.slice(i, end + 1).join(' '), emphasis);
        }
      }
    }
  }
  const ranked = [...candidates.values()].filter(item => item.abbreviation || (item.count >= 2 && item.emphasis > 0));
  // C-value discounts an occurrence when the same phrase is routinely nested
  // inside a longer candidate. Title and abbreviation cues break ties.
  for (const item of ranked) {
    const words = item.key.split(' ');
    for (let start = 0; start < words.length; start++) {
      for (let end = start + 2; end <= words.length; end++) {
        if (end - start === words.length) continue;
        const nested = candidates.get(words.slice(start, end).join(' '));
        if (nested) nested.longer.push(item.count);
      }
    }
  }
  const score = item => Math.log2(item.words) * (item.count -
    (item.longer.reduce((sum, value) => sum + value, 0) / (item.longer.length || 1))) +
    item.emphasis + (item.abbreviation ? 4 : 0);
  const source = normalize([title, ...excerpts].join(' '));
  const known = curated.filter(term => (` ${source} `).includes(` ${normalize(term)} `) ||
    new RegExp(`(?:^|[^a-z0-9])${normalize(term)}(?=$|[^a-z0-9])`, 'u').test(source));
  const keywords = excerpts.flatMap(text => [...text.matchAll(/^\s*key\s*words\s*[:—–-]\s*([^\n]+)/gimu)]
    .flatMap(match => match[1].replace(/\.$/u, '').split(/\s*[,;·]\s*/u)));
  const selected = cleanPaperTerms([...keywords, ...known]);
  for (const item of ranked.sort((a, b) => score(b) - score(a))) {
    if (selected.length >= 12 || score(item) < 3) break;
    // Keep the distinctive measured quantity when a longer n-gram merely
    // adds a generic head ("... levels/parameters"). Leave that word to MT.
    if (!legacy && selected.some(term => {
      const prefix=normalize(term)+' ';
      return item.key.startsWith(prefix) && /^(?:levels?|values?|parameters?|estimates?|measurements?|results?)$/u.test(item.key.slice(prefix.length));
    })) continue;
    if (!selected.some(term => (` ${normalize(term)} `).includes(` ${item.key} `))) selected.push(item.term);
  }
  return cleanPaperTerms(selected);
}
