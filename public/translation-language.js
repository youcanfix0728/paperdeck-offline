const portugueseWords = new Set('não uma umas uns dos das pelos pelas para pode delas seus suas essa esse este esta isso aquilo são porém assim então também mais sobre onde enquanto quando mesmo lugar relações língua há à às nós vocês'.split(' '));
const englishWords = new Set('the and was were this these their those such which with have will also than from for both through our could moreover within between among use used shows using results'.split(' '));

export function detectLocalSourceLanguage(blocks) {
  let pt = 0, en = 0;
  for (const { text } of blocks) {
    for (const token of text.toLowerCase().match(/\p{L}+/gu) || []) {
      if (portugueseWords.has(token)) pt++;
      if (englishWords.has(token)) en++;
    }
  }
  return pt >= 6 && pt / Math.max(1, en) >= 1.4 ? 'pt' : 'en';
}
