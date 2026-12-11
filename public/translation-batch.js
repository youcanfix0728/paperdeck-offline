export function translationBatches(blocks) {
  const batches = [];
  let batch = [], length = 0;
  for (const block of blocks) {
    if (length + block.text.length > 15000 || batch.length === 150) {
      if (batch.length) batches.push(batch);
      batch = [];
      length = 0;
    }
    batch.push(block);
    length += block.text.length;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

export function validateTranslationResponse(batch, reply) {
  const invalid = () => { throw new Error('일부 문단의 번역 응답이 누락되거나 잘못되었습니다. 다시 시도해 주세요.'); };
  if (!Array.isArray(reply?.translations) || !Array.isArray(reply.skipped) || !Array.isArray(reply.partial)) invalid();
  const missing = new Set(batch.map(block => block.id));
  const expected = new Set(missing);
  const translated = new Set();
  for (const row of reply.translations) {
    if (typeof row?.translation !== 'string' || !row.translation.trim() || !missing.delete(row.id)) invalid();
    translated.add(row.id);
  }
  for (const id of reply.skipped) if (!missing.delete(id)) invalid();
  if (missing.size || reply.partial.some(id => !translated.has(id))) invalid();
  for (const key of ['unreadable', 'termMisses']) {
    if (reply[key] !== undefined && (!Array.isArray(reply[key]) || reply[key].some(id => !expected.has(id)))) invalid();
  }
  if (reply.issues !== undefined && (!Array.isArray(reply.issues) || reply.issues.some(issue =>
    !expected.has(issue?.id) || typeof issue.reason !== 'string'))) invalid();
  if (reply.drafts !== undefined) {
    const failed = new Set([...reply.skipped, ...reply.partial]);
    if (!Array.isArray(reply.drafts) || reply.drafts.some(draft => !failed.delete(draft?.id) ||
      !Array.isArray(draft.sentences) || draft.sentences.some(sentence => typeof sentence?.text !== 'string' ||
        (sentence.translation !== null && (typeof sentence.translation !== 'string' || !sentence.translation.trim())) ||
        (sentence.candidate !== undefined && (typeof sentence.candidate !== 'string' || !sentence.candidate.trim() ||
          sentence.translation !== null || typeof sentence.reason !== 'string')) ||
        (sentence.reason !== null && typeof sentence.reason !== 'string')))) invalid();
  }
}

