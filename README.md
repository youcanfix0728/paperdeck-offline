# Paperdeck r19 · Windows x64

영문 연구 논문 PDF를 Windows에서 한국어로 읽는 오프라인 리더입니다. 페이지 위에서 원문과 번역을 전환하고, 필요한 전문 용어는 영어로 유지할 수 있습니다.

## Windows x64에서 시작

1. [r19 Windows 프리릴리스](https://github.com/youcanfix0728/paperdeck-offline/releases/tag/r19)에서 `Paperdeck-r19-Windows-x64.zip`을 받습니다. 기존 버전이 실행 중이면 먼저 종료합니다. [r18](https://github.com/youcanfix0728/paperdeck-offline/releases/tag/r18)은 별도로 보관할 수 있습니다.
2. ZIP을 폴더에 풀고 그 폴더에서 `Paperdeck.exe`를 실행합니다. 포터블 폴더의 파일을 함께 보관하세요.
3. 브라우저에서 **PDF 열기**를 누르고, 번역을 켭니다. 번역에는 계정이나 API 키가 필요 없습니다. Windows에서 실행 파일 확인이 필요하면 릴리스에 게시한 SHA-256으로 다운로드를 대조할 수 있습니다.

기본 주소는 `localhost:4173`입니다. 기존 버전이 사용 중이면 기존 서버를 종료하지 않고 `localhost:42719`를 사용합니다. 브라우저의 라이브러리와 설정은 주소별로 저장됩니다. 이전 라이브러리를 그대로 열고 싶다면 이전 서버를 종료하고 기본 주소에서 실행하세요.

## r19 변경점

- 의약학 영한 대응 구간 1,000쌍을 이용해 추가 학습한 오프라인 번역 모델을 포함합니다. [모델 설명과 한계](MODEL_CARD.md) · [출처](MODEL_SOURCES.md)
- 합자와 줄바꿈으로 나뉜 용어 복원, 영어 자동 추천과 사용자 지정 번역, 출판 정보 열과 초록 분리를 개선했습니다.
- 수식과 측정값을 검사하고 용어를 유지할 때도 혈압 측정 부위와 통계값이 함께 표시되도록 개선했습니다. 긴 쪽은 분량과 용어 처리에 따라 번역 시간을 조정합니다.
- 자동 추천이나 MeSH를 켜도 일부 용어가 누락될 수 있습니다. 운동 강도, 연령, 단위처럼 해석에 중요한 부분은 원문과 대조하세요. 이 버전은 연구용 미리보기입니다.

## 구현과 검증

- PDF.js와 PDFium을 이용해 PDF를 읽고 PP-DocLayoutV4로 문단의 위치와 읽기 순서를 분석합니다.
- Helsinki-NLP OPUS-MT 영한 모델을 CTranslate2 INT8로 실행합니다. 숫자·수식·전문 용어를 따로 검사합니다.
- 메인 리더는 원래 지면에 번역을 표시합니다. PDF 내보내기는 원문 페이지와 읽기용 번역 페이지를 묶습니다.
- Windows 로컬 사용을 대상으로 한 프리릴리스입니다. 복잡한 PDF에서는 문장이 단 경계에서 분리되거나 과학적 조건이 오역될 수 있습니다. 글자 레이어가 없는 스캔 PDF는 번역 범위에서 제외됩니다.

소스를 실행하려면 Node.js와 npm을 설치해 `npm ci`를 실행하고, 배포 파일의 `translation-local/.venv`와 `translation-local/models`를 소스의 같은 경로에 둔 뒤 `npm start`를 실행합니다. 기존 Git 작업본과 폴더를 분리하면 버전별 동작을 비교할 수 있습니다.

`node --test tests/*.mjs`로 JavaScript 테스트를, `python -m pytest translation-local/test_*.py`로 Python 검증을 실행합니다. `tests/test_offline_export.py`는 런타임이 준비된 환경에서 PDF 내보내기를 실행합니다.

같은 런타임을 사용해 포터블을 조립하려면 Python 3.11 이상에서 `python windows/build_portable.py Paperdeck-r18-Windows-x64.zip path/to/opus-en-ko new-r19.zip`을 실행합니다. 두 번째 인자는 r19 ZIP의 `translation-local/models/opus-en-ko` 폴더입니다. 스크립트는 원본 r18 ZIP과 r19 모델 5개 파일의 SHA-256을 검사합니다. 일반 모델 설치 스크립트는 원래 OPUS 모델을 받으므로 r19 추가 학습 가중치가 필요한 경우 릴리스에 포함된 모델을 사용하세요.

문제를 제보할 때는 [Issues](https://github.com/youcanfix0728/paperdeck-offline/issues)에 r19, PDF 쪽 번호, 용어 설정, 기대한 결과와 실제 화면을 적어주세요. 공개 논문은 DOI나 출판사 링크를 남길 수 있습니다.

Paperdeck 소스는 MIT로 공개합니다. 모델·런타임·폰트의 라이선스와 출처는 [제3자 고지](windows/ThirdParty.md)를 참고하세요.
