# Paperdeck r20 Medical · English to Korean

한국지능정보사회진흥원의 인공지능 학습용 데이터 구축 사업으로 구축된 AI Hub([aihub.or.kr](https://aihub.or.kr))의 [AI 허브 데이터 활용을 위한 기계 번역앱 구축과 번역기 평가 및 신규 말뭉치 구축](https://aihub.or.kr/aihubdata/data/view.do?dataSetSn=71593) 데이터를 활용했습니다. 한국어 원문과 최종 영어 번역을 선별하여 영한 방향으로 학습했습니다. 데이터 파일과 대응문은 배포하지 않습니다.

The Windows preview defaults to Medical. Its shared r19 checkpoint is documented below. The final decoder layer was further trained on 20,000 AI Hub pairs (11,705 pharmacology/toxicology, 3,630 medicine and 4,665 supplementary domain-filtered segments) for two epochs. We selected epoch two on 284 development pairs. The package reconstructs the exact CT2 INT8 model in memory from r19 plus a 6,714,298-byte delta. Switching to r19 keeps the same reader fixes. The 1 MB research variants are not included.

In a related-source check of 310 segments from ten documents, raw chrF++ was 37.21 for r19 and 46.08 for r20. The references were originally Korean, and document-level separation of the supplementary data cannot be guaranteed. Independent pharmacokinetic page review also found regressions, including omissions. Fix 1 improved selected known examples. These results do not establish overall superiority or clinical suitability. Check original statements, comparisons and dosages. Noncommercial research preview.

Restored Medical model SHA-256 · `37cd1284dd2462aaff8e3ac92dffbef45952f3e094493371370920db508e3e99`

## Shared checkpoint · Paperdeck r19 · English to Korean

This Windows preview uses a locally fine-tuned [Helsinki-NLP OPUS-MT tc-big-en-ko](https://huggingface.co/Helsinki-NLP/opus-mt-tc-big-en-ko) model by Helsinki-NLP and the OPUS-MT authors ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). The last decoder layer was adapted to medical and research writing. The model was converted to CTranslate2 INT8. The release archive includes the model and tokenizers for offline use.

## Training and evaluation

Training started with 237 aligned bilingual segments from published research, guidance and registry documents. A second stage used the 237 segments together with 763 segments selected from the [Hanyang University Medical Center Health Encyclopedia](https://huggingface.co/datasets/hyumc-official/hanyang-university-medical-center-health-encyclopedia), 한양대학교의료원 ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). Texts were aligned, filtered, split or joined, and occasionally edited. The second stage used seed 41920, a batch size of 2, a learning rate of 0.00001 and two epochs. The first epoch was selected among the two checkpoints using development loss. No AI Hub training data was used in r19.

With the same reader code, 39 of 40 manually scored checks had the same grade for the 237- and 1,000-segment models. One improved. The 16 checks on two held-out sets had 10 complete results for each model. This small engineering evaluation does not establish general superiority. The later terminology and layout tests evaluated changes in the reader with the model held fixed.

## Intended use and limitations

For research reading and noncommercial evaluation. Always consult the original, particularly for drug quantities, comparison directions, mathematical notation and clinical conclusions. This software is not a clinical decision tool. Scanned pages, tables and some figure captions may not translate. Preserving a term does not establish that its surrounding sentence is correct.

The MIT license covers Paperdeck's own software. Model and training-source rights are separate. Some source publications carry noncommercial terms. This release does not make any representation that all downstream commercial uses of the adapted weights have been cleared. See [source credits and changes](MODEL_SOURCES.md) and [third-party notices](licenses/ThirdParty.md) in the Windows archive. In the source repository the notices are in [windows/ThirdParty.md](windows/ThirdParty.md).

Model SHA-256 · `5ed1040a6f0778c27cdb30cf28e79c77ff3d401cc37c5166dcc26c3bcc4b761b`
