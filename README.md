# VOMP

**사이트:** https://vomp.vercel.app

여러 웹 프로젝트의 접속 상태, 장애 이력, 서버 트래픽을 한곳에서 보는 운영 콘솔입니다. React와 Python FastAPI를 사용하고, 프로젝트 설정과 이력은 SQLite에 저장합니다.

## 로컬에서 실행

저장소 루트에서 실행합니다. Node.js 22.12 이상과 Python 3.11 이상이 필요합니다.

```sh
python3 -m venv .venv
.venv/bin/pip install -r backend/requirements.txt
npm --prefix frontend ci
npm --prefix frontend run build
.venv/bin/python -m uvicorn backend.main:app
```

[http://127.0.0.1:8000](http://127.0.0.1:8000)을 열고 관리자 계정을 만든 뒤 프로젝트를 등록하세요. 화면을 개발할 때는 FastAPI를 실행한 상태로 별도 터미널에서 `npm --prefix frontend run dev`를 실행하면 됩니다.

공개 웹 주소를 등록할 수 있습니다. 로컬 테스트 서버나 사설망 서버를 확인하려면 VOMP를 실행할 때 운영자가 허용할 호스트와 포트를 정확히 지정합니다.

```sh
VOMP_PRIVATE_TARGETS=127.0.0.1:9000 .venv/bin/python -m uvicorn backend.main:app
```

VOMP는 관리자 한 명, 일반 회원 여러 명과 FastAPI 워커 한 개를 지원합니다. 첫 관리자 설정 뒤 일반 회원은 초기 설정 코드 없이 가입할 수 있습니다. 회원은 자신의 프로젝트를 보고, 관리자는 **회원 관리**에서 전체 회원의 등록 프로젝트를 확인할 수 있습니다. 프로젝트 등록과 운영 설정에서 카테고리와 그룹을 지정할 수 있습니다.

다른 장치에 공개하는 경우 HTTPS 리버스 프록시를 사용하고 `VOMP_ORIGIN`을 접속 주소, `VOMP_SECURE_COOKIE`를 `1`, `VOMP_SETUP_CODE`를 초기 계정 생성에 사용할 비밀 코드로 설정하세요. SQLite 파일을 다른 위치에 두려면 `VOMP_DB`에 경로를 지정합니다.

## 웹과 백엔드를 별도 배포

- GCP VM에는 `backend/`를 복사하고 `backend/requirements.txt`의 의존성을 설치합니다. `VOMP_API_ONLY=1`, `VOMP_WEB_ORIGIN`에는 배포된 웹의 정확한 출처(예: `https://vomp.example.com`), `VOMP_SETUP_CODE`에는 초기 설정 비밀값을 지정합니다. `VOMP_DB`는 서버 재시작 후에도 유지되는 경로로 설정합니다.
- VM에서는 FastAPI를 루프백 주소에 실행하고 HTTPS 리버스 프록시를 통해 API를 공개합니다.
- 웹 빌드에는 HTTPS API 주소를 지정합니다. 예를 들어 `VITE_API_ORIGIN=https://api.vomp.example.com npm --prefix frontend run build`를 실행한 뒤 생성된 `frontend/dist/`를 프런트엔드 호스팅에 배포합니다.
- 별도 웹은 탭 내 세션 저장소에 8시간짜리 로그인 토큰을 보관합니다. 백엔드는 `VOMP_WEB_ORIGIN`에 지정한 웹 출처를 CORS 허용 목록에 추가합니다.

## Vercel 배포

`frontend/`는 Vercel 프로젝트 `vomp`(https://vomp.vercel.app)에 연결되어 있습니다. `frontend/api/proxy.js`가 같은 주소의 `/api` 요청을 GCP 백엔드로 전달하므로 `VITE_API_ORIGIN`과 백엔드의 CORS 설정은 필요 없습니다. 백엔드 주소가 바뀌면 이 파일의 `BACKEND`를 수정하세요. 다시 배포할 때는 `frontend/`에서 `vercel deploy --prod`를 실행합니다.

## 프로젝트 소개

프로젝트를 추가할 때나 상세 화면의 **프로젝트 소개**에서 설명(2,000자)과 관련 링크(10개)를 저장할 수 있습니다. 등록한 본인만 볼 수 있습니다.

## 트래픽 연결

접속 확인은 프로젝트 등록 직후 시작됩니다. 요청 수, 5xx 비율, 응답시간과 상세 로그를 보려면 모니터링 대상 서버의 접근 로그를 연결합니다.

Vercel처럼 화면과 API 서버가 따로 있는 프로젝트는 **트래픽 보기 → 백엔드 서버**에서 백엔드 주소를 입력하고 **백엔드 연결**을 누릅니다. 이미 VOMP에서 SSH로 접속해 본 서버면 바로 연결되고, 처음이면 서버에 한 번 로그인합니다. 요청 수, 5xx 오류율, 응답시간을 선그래프로 보고 요청이 많은 경로와 5xx 로그를 확인할 수 있습니다. **트래픽 설정**에서 주소를 바꾸거나 연결을 끊습니다.

서버에서 바로 여는 사이트는 상세 화면에서 **트래픽 연결**을 누르고 서버 주소(`계정@주소`)를 입력하면 VOMP가 SSH로 Nginx, Apache, Caddy의 접근 기록을 읽습니다. 서버에 설치할 프로그램은 없습니다. 기록 파일을 읽을 수 있는 계정이거나 비밀번호 없이 `sudo`를 쓸 수 있어야 합니다. Caddy에 접근 기록이 꺼져 있으면 관리 API로 실행 중인 설정에서만 켜고 Caddyfile은 바꾸지 않습니다. Nginx와 Apache 기본 형식에는 응답시간이 없습니다.

직접 만든 수집 프로그램을 쓸 때만 아래 순서를 따릅니다.

1. 상세 화면에서 **트래픽 설정 → 수집 API 직접 사용 (고급) → 수집 키 발급**을 선택합니다. 수집 API 주소와 키를 확인합니다.
2. 모니터링 대상 서버의 Nginx에서 아래와 같이 별도의 JSON 접근 로그를 설정합니다. `log_format`은 `http` 블록에 두고 `access_log`는 모니터링할 사이트 블록에 둡니다.

```nginx
log_format vomp escape=json '{"id":"$request_id","time":"$msec","method":"$request_method","route":"$uri","status":"$status","duration_seconds":"$request_time"}';
access_log /var/log/nginx/vomp-access.log vomp;
```

3. 대상 서버에 이 저장소의 `backend/collector.py`를 복사합니다. 해당 로그를 읽을 수 있는 계정에서 `VOMP_COLLECTOR_URL`과 `VOMP_COLLECTOR_KEY`를 환경 변수로 설정한 다음 실행합니다.

```sh
tail -n 0 -F /var/log/nginx/vomp-access.log | python3 collector.py
```

수집기는 요청이 없는 시간에도 연결 신호를 보냅니다. 상세 차트에서 시간대를 선택하면 해당 구간의 최근 요청 로그를 볼 수 있습니다. 요청 로그는 일주일 동안 보관합니다. URL 경로 자체에 개인 식별자나 비밀값이 들어가는 서비스는 수집 전에 해당 경로를 마스킹하세요.

배포 상태는 별도의 값으로 표시합니다. 배포 시스템에서 수집 API로 `{"deployment":"success"}`를 전송할 수 있습니다. 지원 값은 `success`, `failed`, `building`이며, 이 API도 프로젝트의 수집 키를 Bearer 토큰으로 받습니다.

## 브라우저 SSH

프로젝트 상세의 **SSH 터미널 열기**를 누르면 화면 안에 실제 서버 셸이 열립니다. 처음에는 `계정@주소` 형식으로 서버 주소를 입력하고 서버 비밀번호나 개인 키 파일로 한 번 로그인합니다. 이 정보는 VOMP 접속 키를 등록하는 데만 쓰고 저장하지 않습니다. 서버에서 직접 명령을 실행해 등록할 수도 있습니다. 이후에는 버튼을 누르면 바로 접속합니다.

- 회원마다 별도의 키를 만들어 백엔드 DB에 보관합니다. DB와 백업 파일은 비밀값으로 다루세요. 접속을 끊으려면 대상 서버의 `~/.ssh/authorized_keys`에서 `vomp-`로 끝나는 줄을 지웁니다.
- 서버 키는 첫 접속 때 저장합니다. 서버를 새로 만들어 키가 바뀌면 접속 정보를 다시 저장하세요.
- 공개 주소에만 접속할 수 있습니다. 사설 주소나 VOMP 서버 자신은 `VOMP_PRIVATE_TARGETS=127.0.0.1:22`처럼 허용합니다.
- 브라우저는 백엔드의 `/api/terminal`에 WebSocket으로 직접 연결하므로 `VOMP_ORIGIN`이 공개 API 주소여야 합니다.
