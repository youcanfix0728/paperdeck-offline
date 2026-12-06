# Third-party components

The English-to-Korean model is based on [Helsinki-NLP/opus-mt-tc-big-en-ko](https://huggingface.co/Helsinki-NLP/opus-mt-tc-big-en-ko), © Helsinki-NLP and the OPUS-MT authors. It is distributed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Paperdeck converts the weights to CTranslate2 INT8 format. The model and tokenizer files are bundled for offline use.

The distribution also includes Node.js, PDF.js, CPython, CTranslate2, NumPy, SentencePiece, PyYAML, PDFium via pypdfium2, and Pretendard. Package metadata and available notices are included in the installation directory. [CTranslate2 license](https://github.com/OpenNMT/CTranslate2/blob/v4.8.0/LICENSE) · [SentencePiece license](https://github.com/google/sentencepiece/blob/v0.2.3/LICENSE) · [pypdfium2 licensing](https://github.com/pypdfium2-team/pypdfium2#licensing)

PDF export uses pdf-lib and @pdf-lib/fontkit (MIT), @napi-rs/canvas (MIT), and Pretendard Regular TTF v1.3.9 (SIL Open Font License 1.1). [Pretendard release](https://github.com/orioncactus/pretendard/releases/tag/v1.3.9)

- PP-DocLayoutV4 ONNX (PaddlePaddle) and the PaddleX reading-order decoder, Apache-2.0. See `Apache-2.0.txt`.
  [Model](https://huggingface.co/PaddlePaddle/PP-DocLayoutV4_onnx/tree/70eac53301e3c064b848e7c9ec89b30a6f8d65ff)
  [PaddleX implementation](https://github.com/PaddlePaddle/PaddleX/blob/develop/paddlex/inference/models/layout_analysis/utils.py)
- ONNX Runtime (MIT), flatbuffers (Apache-2.0), packaging (Apache-2.0 or BSD-2-Clause) and protobuf (BSD-3-Clause). Their notices are included in the bundled Python packages.

- Entries in the terms array of the optional glossary are an identified subset of U.S. National Library of Medicine Medical Subject Headings (MeSH 2026). See the [NLM MeSH Terms and Conditions](https://www.nlm.nih.gov/databases/download/terms_and_conditions_mesh.html) and the descriptor identifiers in translation-local/mesh_terms.json. Paperdeck lists additional pharmacokinetic expressions separately in readingTerms with references for their use.

- The bundled English descriptor heading and entry-term index is derived from the U.S. National Library of Medicine, Medical Subject Headings (MeSH), 2026 descriptor XML release. It contains English names and identifiers. NLM is the source of the vocabulary. Paperdeck defines its own automatic translation filters. [MeSH distribution](https://www.nlm.nih.gov/databases/download/mesh.html) · [Terms](https://www.nlm.nih.gov/databases/download/terms_and_conditions_mesh.html).
