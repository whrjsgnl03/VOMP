# 작업 환경 점검표

- [ ] VS Code에서 VOMP 작업 폴더(`/Users/chogunhwy/Downloads/work/study`)를 열었다. — 확인 방법은 VS Code 터미널에서 `pwd`를 실행해 경로가 일치하는지 확인합니다.
- [ ] Codex 확장에 Day 0에서 로그인한 계정으로 로그인했다. — 확인 방법은 Codex 확장의 계정 메뉴에 표시된 계정을 Day 0에 사용한 계정과 비교합니다.
- [ ] 작업 폴더 맨 위에 `AGENTS.md`가 있다. — 확인 방법은 VS Code 탐색기에서 다른 폴더를 펼치지 않고 `AGENTS.md`가 보이는지 확인합니다.
- [ ] 새 대화에서 Codex가 `AGENTS.md` 규칙을 요약했다. — 확인 방법은 새 대화에 작업 폴더의 `AGENTS.md`를 요약해 달라고 요청한 뒤 답변을 파일과 비교합니다.
- [ ] React와 FastAPI 의존성이 설치되어 있다. — 확인 방법은 작업 폴더에서 `npm --prefix frontend ls --depth=0`과 `.venv/bin/python -m pip show fastapi uvicorn`을 실행해 설치된 패키지를 확인합니다.
- [ ] Codex 입력창 아래의 권한 모드가 `Ask for approval`이다. — 확인 방법은 입력창 아래의 권한 메뉴를 열고 현재 선택된 모드의 이름을 확인합니다.
- [ ] 허락을 묻는 창이 뜨면 파일 이름과 명령을 읽고 나서 누른다. — 확인 방법은 승인 버튼을 누르기 전에 창에 표시된 대상 파일과 실행 명령을 확인합니다.
- [ ] `docs/plan.md`와 `docs/prompt-design.md`가 있다. — 확인 방법은 VS Code 탐색기에서 `docs` 폴더를 펼쳐 두 파일을 확인합니다.
- [ ] `git --version`이 동작한다. — 확인 방법은 터미널에서 `git --version`을 실행해 버전이 출력되는지 확인합니다.
- [ ] 브라우저(Windows: Chrome 또는 Edge / macOS: Chrome 또는 Safari)가 열린다. — 확인 방법은 해당 브라우저를 실행해 창이 정상적으로 열리는지 확인합니다.
- [ ] 코드와 문서에 개인정보 · 비밀번호 · API 키가 없다. — 확인 방법은 VS Code의 전체 검색과 파일 검토를 통해 실제 개인정보나 비밀값이 들어 있는지 확인합니다.
