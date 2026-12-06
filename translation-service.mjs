const instruction = 'Translate scientific English into natural Korean accurately. Preserve uncertainty and modality: may, might, could, suggests, and cannot be ruled out must not become definite claims. Preserve negation, comparisons, numbers, units, citations, abbreviations, equations, and names exactly. Never invent content.';

function validTranslation(value, source) {
  return typeof value === 'string' && /[가-힣]/.test(value) &&
    !/^(?:thinking|thoughts?|reasoning|analysis|we need|the user|let me|i need|first,)/i.test(value.trim()) &&
    !/\*\*(?:analy[sz]|draft|translat|reason)/i.test(value) && value.length <= Math.max(1200, source.length * 4);
}

function clean(text) {
  return String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^```(?:json|text)?\s*/i, '').replace(/\s*```$/, '').trim();
}

// A malformed batch is split until valid outputs can be attributed to each
// original ID. Individual failures never discard successful translations.
export async function translateBlocks(blocks, { complete, model, signal }) {
  const translations = [];
  const failures = [];
  async function run(group) {
    if (signal?.aborted) return;
    try {
      if (group.length === 1) {
        const block = group[0];
        const output = clean(await complete([
          { role: 'system', content: `${instruction} Output ONLY the Korean translation, without preface, explanation, markdown or reasoning.` },
          { role: 'user', content: `Translate this academic paragraph to Korean. Output only the translation.\n\n${block.text}` },
        ], { max_tokens: 1800, model, signal }));
        if (!validTranslation(output, block.text)) throw new Error('모델이 올바른 번역문을 반환하지 않았습니다.');
        translations.push({ id: block.id, translation: output });
        return;
      }
      // Short request-local identifiers reduce output tokens and prevent models
      // from corrupting long PDF-generated IDs. Map back only after validation.
      const numbered = group.map((item, index) => ({ id: `b${index}`, text: item.text }));
      const output = clean(await complete([
        { role: 'system', content: `${instruction} Return ONLY a JSON object with key "translations" containing an array of {"id":"...","translation":"..."}; one entry per input ID. Do not merge paragraphs or add comments.` },
        { role: 'user', content: JSON.stringify(numbered) },
      ], { max_tokens: 2800, model, signal }));
      const parsed = JSON.parse(output);
      if (!Array.isArray(parsed?.translations) || parsed.translations.length !== group.length) throw new Error('번역 결과의 문단 수가 맞지 않습니다.');
      const rows = new Map(parsed.translations.map((row) => [String(row.id), row.translation]));
      if (rows.size !== group.length || numbered.some((item) => !validTranslation(rows.get(item.id), item.text))) throw new Error('번역 결과의 문단 번호가 맞지 않거나 내용이 누락됐습니다.');
      translations.push(...group.map((item, index) => ({ id: item.id, translation: rows.get(numbered[index].id).trim() })));
    } catch (error) {
      if (signal?.aborted) return;
      // Splitting only helps malformed/truncated model output, not HTTP errors:
      // repeating an unavailable model or invalid key wastes time and quota.
      if (group.length > 1 && !error?.status) {
        const middle = Math.ceil(group.length / 2);
        await run(group.slice(0, middle));
        await run(group.slice(middle));
      } else {
        const message = error?.status === 429 ? '무료 모델의 사용량 제한에 도달했습니다. 잠시 후 다시 시도해 주세요.' : error?.status === 401 ? 'LLM API 키를 확인해 주세요.' : (error?.message || '번역에 실패했습니다.');
        failures.push(...group.map((item) => ({ id: item.id, error: message })));
      }
    }
  }
  for (let i = 0; i < blocks.length; i += 4) await run(blocks.slice(i, i + 4));
  return { translations, failures };
}
