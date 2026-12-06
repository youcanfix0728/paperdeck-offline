# Paperdeck r18

영문 연구 논문 PDF를 Windows에서 한국어로 읽는 오프라인 리더입니다. 페이지 위에서 원문과 번역을 전환하고, 필요한 전문 용어는 영어로 유지할 수 있습니다.

## Windows x64에서 시작

1. [Releases](https://github.com/youcanfix0728/paperdeck-offline/releases)에서 포터블 ZIP을 다운로드합니다.
2. ZIP을 폴더에 풀고 그 폴더에서 `Paperdeck.exe`를 실행합니다. 포터블 폴더의 파일을 함께 보관하세요.
3. 브라우저에서 **PDF 열기**를 누르고, 번역을 켭니다. 번역에는 계정이나 API 키가 필요 없습니다. Windows에서 실행 파일 확인이 필요하면 릴리스에 게시한 SHA-256으로 다운로드를 대조할 수 있습니다.

## 구현과 검증

- PDF.js와 PDFium을 이용해 PDF를 읽고 PP-DocLayoutV4로 문단의 위치와 읽기 순서를 분석합니다.
- Helsinki-NLP OPUS-MT 영한 모델을 CTranslate2 INT8로 실행합니다. 숫자·수식·전문 용어를 따로 검사합니다.
- 메인 리더는 원래 지면에 번역을 표시합니다. PDF 내보내기는 원문 페이지와 읽기용 번역 페이지를 묶습니다.
- Windows 로컬 사용을 대상으로 한 프리릴리스입니다. 복잡한 PDF에서는 문장이 단 경계에서 분리되거나 과학적 조건이 오역될 수 있습니다. 글자 레이어가 없는 스캔 PDF는 번역 범위에서 제외됩니다.

소스를 실행하려면 Node.js와 npm을 설치해 `npm ci`를 실행하고, 배포 파일의 `translation-local/.venv`와 `translation-local/models`를 소스의 같은 경로에 둔 뒤 `npm start`를 실행합니다. 기존 Git 작업본과 폴더를 분리하면 버전별 동작을 비교할 수 있습니다.

`node --test tests/*.mjs`로 JavaScript 테스트를, `python -m pytest translation-local/test_*.py`로 Python 검증을 실행합니다. `tests/test_offline_export.py`는 런타임이 준비된 환경에서 PDF 내보내기를 실행합니다.

문제를 제보할 때는 [Issues](https://github.com/youcanfix0728/paperdeck-offline/issues)에 r18, PDF 쪽 번호, 기대한 결과와 실제 화면을 적어주세요. 공개 논문은 DOI나 출판사 링크를 남길 수 있습니다.

Paperdeck 소스는 MIT로 공개합니다. 모델·런타임·폰트의 라이선스와 출처는 [제3자 고지](windows/ThirdParty.md)를 참고하세요.
