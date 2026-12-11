# Paperdeck r20 Medical · Windows x64

영문 논문 PDF를 한국어로 읽는 오프라인 리더입니다. 원래 지면에서 번역과 원문을 전환할 수 있습니다. 영어 용어 유지와 논문별 용어집을 지원합니다.

[Windows 전체판](https://github.com/youcanfix0728/paperdeck-offline/releases/download/r20/Paperdeck-r20-Medical-Windows-x64.zip) · [r19용 업데이트](https://github.com/youcanfix0728/paperdeck-offline/releases/download/r20/Paperdeck-r19-to-r20-Windows-x64.zip) · [릴리스와 체크섬](https://github.com/youcanfix0728/paperdeck-offline/releases/tag/r20)

## 설치와 사용

- 처음이라면 전체판 ZIP을 새 폴더에 모두 풀고 `Paperdeck.exe`를 실행하세요. 기본 번역에는 계정과 API 키가 필요 없습니다.
- [공식 r19 Windows 포터블](https://github.com/youcanfix0728/paperdeck-offline/releases/tag/r19)을 이미 가지고 있다면 **r19 폴더를 새 폴더로 복사**한 다음 복사본의 Paperdeck.exe 옆에 업데이트 ZIP의 내용을 덮어쓰세요. 폴더를 한 겹 더 만들지 마세요. 다른 버전이나 직접 교체한 모델에는 전체판을 사용하세요.
- **⚙ 번역 설정 → 오프라인 번역 모델**에서 기본 선택인 **r20 Medical · 의약학**과 **r19 기본**을 바꿀 수 있습니다. PDF를 열기 전에도 선택 가능합니다. 적용 시 이전 모델의 번역은 다시 만들고, 다음 논문에도 선택을 유지합니다.
- 리더 주소는 localhost:42720이며 사용 중이면 42721을 시도합니다. 주소가 달라지면 브라우저의 문서 목록과 설정도 분리됩니다. ZIP 파일의 SHA-256을 릴리스의 SHA256SUMS.txt와 대조할 수 있습니다.

## r20 Medical 변경점

- r19 체크포인트에 의약학 등 20,000쌍을 추가 학습했습니다. 공통 모델 한 벌과 6,714,298바이트의 차이 파일을 담았습니다. Medical을 고르면 메모리에서 원래 r20 INT8 모델을 복원하고 해시를 검사합니다. 전환 시 이전 번역 프로세스를 종료합니다.
- 수정 1의 그림 패널 뒤 문장 누락, 음수 부호와 연구군 연결, 본문 아래첨자 및 수식 보호 개선을 포함합니다. r19 기본을 골라도 같은 리더 보완이 적용됩니다.
- 비상업적 연구·읽기를 위한 시험판입니다. 의약학은 학습 분야를 가리킵니다. 경고 없이 빠지는 내용이나 오역이 남을 수 있습니다. 투여량, 부호, 단위와 비교 방향은 원문을 확인하세요. [모델 설명](MODEL_CARD.md) · [학습 출처](MODEL_SOURCES.md)

## 구현과 검증

- PDF.js와 PDFium을 이용해 PDF를 읽고 PP-DocLayoutV4로 문단의 위치와 읽기 순서를 분석합니다.
- Helsinki-NLP OPUS-MT 영한 모델을 CTranslate2 INT8로 실행합니다. 숫자·수식·전문 용어를 따로 검사합니다.
- 메인 리더는 원래 지면에 번역을 표시합니다. PDF 내보내기는 원문 페이지와 읽기용 번역 페이지를 묶습니다.
- Windows 로컬 사용을 대상으로 한 프리릴리스입니다. 복잡한 PDF에서는 문장이 단 경계에서 분리되거나 과학적 조건이 오역될 수 있습니다. 글자 레이어가 없는 스캔 PDF는 번역 범위에서 제외됩니다.

소스를 실행하려면 Node.js와 npm을 설치해 `npm ci`를 실행하고, 배포 파일의 `translation-local/.venv`와 `translation-local/models`를 소스의 같은 경로에 둔 뒤 `npm start`를 실행합니다. 기존 Git 작업본과 폴더를 분리하면 버전별 동작을 비교할 수 있습니다.

`node --test tests/test-*.mjs`로 JavaScript 테스트를, `python -m unittest discover -s translation-local -p "test_*.py"`로 Python 검증을 실행합니다. `tests/test_offline_export.py`는 런타임이 준비된 환경에서 PDF 내보내기를 실행합니다.

포터블을 다시 조립하려면 Python 3.11 이상과 Windows .NET Framework 컴파일러가 필요합니다. 공식 r19 ZIP과 r20의 `translation-local/models/opus-en-ko/r20-medical.pdelta`를 준비해 `python windows/build_portable.py Paperdeck-r19-Windows-x64.zip r20-medical.pdelta full.zip update.zip`을 실행합니다. 모델 설치 스크립트가 받는 원래 OPUS 모델에는 이 변경 파일을 적용할 수 없습니다.

문제를 제보할 때는 [Issues](https://github.com/youcanfix0728/paperdeck-offline/issues)에 r20, 선택한 모델, PDF 쪽 번호, 용어 설정, 기대한 결과와 실제 화면을 적어주세요. 공개 논문은 DOI나 출판사 링크를 남길 수 있습니다.

Paperdeck 소스는 MIT로 공개합니다. 모델·런타임·폰트의 라이선스와 출처는 [제3자 고지](windows/ThirdParty.md)를 참고하세요.
