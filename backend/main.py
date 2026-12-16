import asyncio
import hashlib
import json
import os
import re
import secrets
import time
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from threading import BoundedSemaphore
from typing import Literal
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import asyncssh
from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from . import limits
from .monitor import resolve_addresses, reuse_server, run_monitor
from .storage import account_key, database, initialize
from .terminal import (
    KeyNotInstalled, TerminalError, install_command, issue_ticket, terminal_key, terminal_socket, websocket_url,
)
from .traffic import check_source, record_events, run_traffic, vercel_events, vercel_hostname

COOKIE = "vomp_session"
SESSION_TTL = 7 * 24 * 3600
WEB_SESSION_TTL = 8 * 3600
WEB_ORIGIN = os.getenv("VOMP_WEB_ORIGIN", "").rstrip("/")
DIST = Path(__file__).resolve().parents[1] / "frontend" / "dist"
PASSWORD_WORK = BoundedSemaphore(4)


@asynccontextmanager
async def lifespan(_application):
    initialize()
    workers = [asyncio.create_task(run_monitor()), asyncio.create_task(run_traffic())]
    try:
        yield
    finally:
        for worker in workers:
            worker.cancel()
            with suppress(asyncio.CancelledError):
                await worker


app = FastAPI(title="VOMP", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
api = APIRouter(prefix="/api")


@app.exception_handler(RequestValidationError)
async def validation_error(_request, error):
    return JSONResponse({"detail": [{"loc": item["loc"], "msg": item["msg"]}
                                    for item in error.errors()]}, status_code=422)


@app.middleware("http")
async def browser_security(request, call_next):
    if request.url.path.startswith("/api/"):
        if refused := limits.reject(request):
            return refused
        if request.method not in ("GET", "HEAD", "OPTIONS") and request.scope["path"] != "/api/page-view":
            origin = request.headers.get("origin")
            local_origin = os.getenv("VOMP_ORIGIN", "").rstrip("/") or str(request.base_url).rstrip("/")
            allowed_web = WEB_ORIGIN and origin == WEB_ORIGIN
            if not allowed_web and (request.headers.get("sec-fetch-site") == "cross-site" or (
                origin and origin != local_origin
            )):
                return Response(status_code=403)
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
    else:
        response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "no-referrer"
    return response


if WEB_ORIGIN:
    app.add_middleware(CORSMiddleware, allow_origins=[WEB_ORIGIN],
                       allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
                       allow_headers=["Authorization", "Content-Type"])


class Credentials(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=False)
    name: str = Field(min_length=2, max_length=48, pattern=r"^[\w.-]+$")
    password: str = Field(min_length=10, max_length=128)


class SetupCredentials(Credentials):
    setup_code: str = Field(default="", max_length=250)


class ProjectMetadata(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    category: str | None = Field(default=None, max_length=48)
    group_name: str | None = Field(default=None, max_length=48)
    ssh_terminal_url: str | None = Field(default=None, max_length=600)

    @field_validator("ssh_terminal_url")
    @classmethod
    def validate_terminal_url(cls, value):
        if not value:
            return None
        try:
            target = urlsplit(value)
        except ValueError as error:
            raise ValueError("Google Cloud 브라우저 SSH 주소를 입력하세요.") from error
        if target.scheme != "https" or target.netloc != "ssh.cloud.google.com" or not re.fullmatch(
            r"/v2/ssh/projects/[a-z0-9][a-z0-9-]{0,63}/zones/[a-z0-9-]{1,40}/instances/[a-z][a-z0-9-]{0,62}/?",
            target.path,
        ):
            raise ValueError("Google Cloud에서 열린 SSH 터미널의 주소를 입력하세요.")
        # 연결 옵션만 저장하고 브라우저의 계정 선택이나 인증 관련 값은 제외한다.
        options = {
            key: val for key, val in parse_qsl(target.query)
            if (key == "projectNumber" and re.fullmatch(r"[0-9]{1,20}", val))
            or (key == "useAdminProxy" and val in ("true", "false"))
        }
        return urlunsplit(("https", "ssh.cloud.google.com", target.path.rstrip("/"), urlencode(options), ""))


def check_ssh_target(host, user):
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.:-]*", host) or not re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_.-]*", user):
        raise ValueError("SSH 호스트 또는 계정 이름의 형식을 확인하세요.")


class TerminalTarget(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    host: str = Field(min_length=1, max_length=253)
    user: str | None = Field(default=None, max_length=64)
    port: int = Field(default=22, ge=1, le=65535)

    @model_validator(mode="after")
    def validate_target(self):
        check_ssh_target(self.host, self.user or "user")
        return self


class ProjectLink(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    label: str = Field(default="", max_length=40)
    url: str = Field(min_length=1, max_length=2048)

    @field_validator("url")
    @classmethod
    def validate_url(cls, value):
        try:
            target = urlsplit(value)
            valid = (target.scheme in ("http", "https") and target.hostname
                     and target.username is None and target.password is None
                     and not any(char.isspace() or ord(char) < 32 for char in value))
        except ValueError:
            valid = False
        if not valid:
            raise ValueError("관련 링크는 http:// 또는 https://로 시작하는 주소를 입력하세요.")
        return value


class ProjectAbout(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    description: str = Field(default="", max_length=2000)
    links: list[ProjectLink] = Field(default_factory=list, max_length=10)

    def columns(self):
        links = [link.model_dump() for link in self.links]
        return self.description or None, json.dumps(links, ensure_ascii=False) if links else None


def with_scheme(value):
    if re.match(r"^[a-z][a-z0-9+.-]*:", value, re.I) and not re.match(r"^[^/:]+:[0-9]+(?:[/?]|$)", value):
        return value
    return "https://" + value


def check_web_address(value):
    value = with_scheme(value)
    try:
        parsed = urlsplit(value)
        valid = (
            parsed.scheme in ("http", "https") and parsed.hostname
            and parsed.username is None and parsed.password is None
            and not parsed.fragment and not any(char.isspace() or ord(char) < 32 for char in value)
            and (parsed.port is None or parsed.port > 0)
        )
        if valid:
            parsed.hostname.encode("idna")
    except (ValueError, UnicodeError):
        valid = False
    if not valid:
        raise ValueError("http:// 또는 https://로 시작하는 주소를 입력하세요.")
    return value


class ProjectEdit(ProjectMetadata, ProjectAbout):
    name: str = Field(min_length=1, max_length=80)
    url: str = Field(min_length=1, max_length=2048)
    interval_seconds: int = Field(default=60, ge=5, le=3600)
    @field_validator("url")
    @classmethod
    def validate_address(cls, value):
        return check_web_address(value)


class BackendInput(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    url: str = Field(default="", max_length=2048)

    @field_validator("url")
    @classmethod
    def validate_address(cls, value):
        if not value:
            return ""
        value = check_web_address(value)
        if vercel_hostname(value):
            raise ValueError("Vercel 주소에는 SSH로 접속할 수 없습니다. 백엔드 서버의 주소를 입력하세요.")
        return value


class ProjectInput(ProjectEdit):
    ssh_host: str | None = Field(default=None, max_length=253)
    ssh_user: str | None = Field(default=None, max_length=64)
    ssh_port: int = Field(default=22, ge=1, le=65535)

    @model_validator(mode="after")
    def validate_ssh(self):
        if bool(self.ssh_host) != bool(self.ssh_user):
            raise ValueError("SSH 호스트와 계정 이름을 함께 입력하세요.")
        if self.ssh_host:
            check_ssh_target(self.ssh_host, self.ssh_user)
        return self


class ProbeSettings(ProjectMetadata):
    interval_seconds: int = Field(ge=5, le=3600)


class TrafficEvent(BaseModel):
    id: str = Field(min_length=1, max_length=120, pattern=r"^[\w.:-]+$")
    occurred_at: int = Field(ge=0)
    method: str = Field(pattern=r"^[A-Z]{2,12}$")
    route: str = Field(min_length=1, max_length=300, pattern=r"^/[^\r\n]*$")
    status: int = Field(ge=100, le=599)
    duration_ms: float = Field(ge=0, le=3_600_000)


class TrafficBatch(BaseModel):
    events: list[TrafficEvent] = Field(default_factory=list, max_length=250)
    deployment: Literal["success", "failed", "building"] | None = None


def token_hash(value):
    return hashlib.sha256(value.encode()).hexdigest()


def password_hash(password, salt):
    with PASSWORD_WORK:
        return hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=32768, r=8, p=1,
                              maxmem=64 * 1024 * 1024).hex()


def limit_auth(request, scope, window, limit):
    now = int(time.time())
    bucket = now - now % window
    client = token_hash(limits.client_ip(request))
    with database() as db:
        db.execute("DELETE FROM auth_attempts WHERE bucket < ?", (now - 1800,))
        db.execute("""
            INSERT INTO auth_attempts VALUES (?, ?, ?, 1)
            ON CONFLICT(scope, client_key, bucket) DO UPDATE SET attempts = attempts + 1
        """, (scope, client, bucket))
        count = db.execute("SELECT attempts FROM auth_attempts WHERE scope = ? AND client_key = ? AND bucket = ?",
                           (scope, client, bucket)).fetchone()[0]
    if count > limit:
        raise HTTPException(429, "요청이 너무 많습니다. 잠시 뒤 다시 시도하세요.",
                            headers={"Retry-After": str(bucket + window - now)})


def is_external_web(request):
    return bool(WEB_ORIGIN and request.headers.get("origin") == WEB_ORIGIN)


def session_token(request):
    if is_external_web(request):
        auth = request.headers.get("authorization", "")
        return auth[len("Bearer "):] if auth.startswith("Bearer ") else ""
    return request.cookies.get(COOKIE, "")


def create_session(db, request, response, user):
    token = secrets.token_urlsafe(32)
    now = int(time.time())
    external = is_external_web(request)
    ttl = WEB_SESSION_TTL if external else SESSION_TTL
    db.execute("DELETE FROM sessions WHERE expires_at <= ?", (now,))
    db.execute("INSERT INTO sessions(token_hash, expires_at, user_id) VALUES (?, ?, ?)",
               (token_hash(token), now + ttl, user["id"]))
    result = {"name": user["name"], "role": user["role"]}
    if external:
        return {**result, "access_token": token}
    response.set_cookie(COOKIE, token, max_age=ttl, httponly=True,
                        samesite="strict", secure=os.getenv("VOMP_SECURE_COOKIE") == "1")
    return result


def signed_in(request: Request):
    token = session_token(request)
    with database() as db:
        user = db.execute("""
            SELECT users.id, users.name, users.role FROM sessions
            JOIN users ON users.id = sessions.user_id
            WHERE sessions.token_hash = ? AND sessions.expires_at > ?
        """, (token_hash(token), int(time.time()))).fetchone()
    if user is None:
        raise HTTPException(401, "로그인이 필요합니다.")
    # 주소를 바꿔 가며 보내도 계정마다 다시 센다.
    limits.check(("user", user["id"]), 600, 60)
    if request.method not in ("GET", "HEAD"):
        limits.check(("user-write", user["id"]), 40, 60)
    return user


def admin_only(user=Depends(signed_in)):
    if user["role"] != "admin":
        raise HTTPException(403, "관리자 계정으로 접속하세요.")


@api.get("/session")
def session(request: Request):
    with database() as db:
        account = db.execute("SELECT 1 FROM users WHERE role = 'admin'").fetchone()
    if account is None:
        return {"needs_setup": True, "requires_code": bool(os.getenv("VOMP_SETUP_CODE")), "name": None}
    try:
        user = signed_in(request)
    except HTTPException:
        return {"needs_setup": False, "name": None}
    return {"needs_setup": False, "name": user["name"], "role": user["role"]}


@api.post("/setup", status_code=201)
def setup(data: SetupCredentials, request: Request, response: Response):
    limit_auth(request, "setup", 900, 8)
    required = os.getenv("VOMP_SETUP_CODE", "")
    if WEB_ORIGIN and not required:
        raise HTTPException(403, "백엔드에서 초기 설정 코드를 먼저 설정하세요.")
    if required and not secrets.compare_digest(data.setup_code.encode(), required.encode()):
        raise HTTPException(403, "초기 설정 코드를 확인하세요.")
    salt = secrets.token_hex(16)
    digest = password_hash(data.password, salt)
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        if db.execute("SELECT 1 FROM users WHERE role = 'admin'").fetchone():
            raise HTTPException(409, "관리자 계정이 이미 등록되었습니다.")
        user = db.execute("""
            INSERT INTO users(name, name_key, salt, password_hash, role, created_at)
            VALUES (?, ?, ?, ?, 'admin', ?) RETURNING id, name, role
        """, (data.name, account_key(data.name), salt, digest, int(time.time()))).fetchone()
        db.execute("UPDATE projects SET owner_id = ? WHERE owner_id IS NULL", (user["id"],))
        return create_session(db, request, response, user)


@api.post("/register", status_code=201)
def register(data: Credentials, request: Request, response: Response):
    limit_auth(request, "register", 900, 5)
    salt = secrets.token_hex(16)
    digest = password_hash(data.password, salt)
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        if not db.execute("SELECT 1 FROM users WHERE role = 'admin'").fetchone():
            raise HTTPException(409, "관리자 초기 설정이 끝난 뒤 회원가입할 수 있습니다.")
        user = db.execute("""
            INSERT INTO users(name, name_key, salt, password_hash, role, created_at)
            VALUES (?, ?, ?, ?, 'member', ?) ON CONFLICT(name_key) DO NOTHING
            RETURNING id, name, role
        """, (data.name, account_key(data.name), salt, digest, int(time.time()))).fetchone()
        if user is None:
            raise HTTPException(409, "이미 사용 중인 계정 이름입니다.")
        return create_session(db, request, response, user)


@api.post("/login")
def login(data: Credentials, request: Request, response: Response):
    limit_auth(request, "login", 300, 15)
    with database() as db:
        account = db.execute("SELECT * FROM users WHERE name_key = ?", (account_key(data.name),)).fetchone()
        digest = password_hash(data.password, account["salt"] if account else "0" * 32)
        if not account or not secrets.compare_digest(digest, account["password_hash"]):
            raise HTTPException(401, "계정 이름 또는 비밀번호를 확인하세요.")
        return create_session(db, request, response, account)


@api.post("/logout")
def logout(request: Request, response: Response):
    with database() as db:
        db.execute("DELETE FROM sessions WHERE token_hash = ?",
                   (token_hash(session_token(request)),))
    response.delete_cookie(COOKIE)
    return {"ok": True}


def fetch_project(db, project_id, owner_id=None):
    if owner_id is None:
        row = db.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
    else:
        row = db.execute("SELECT * FROM projects WHERE id = ? AND owner_id = ?",
                         (project_id, owner_id)).fetchone()
    if row is None:
        raise HTTPException(404, "프로젝트를 찾을 수 없습니다.")
    return row


def serialize_project(row):
    result = dict(row)
    del result["agent_hash"]
    del result["next_check"]
    hosted_on_vercel = bool(vercel_hostname(row["url"]))
    result["traffic_provider"] = "vercel" if hosted_on_vercel else "ssh"
    result["links"] = json.loads(row["links"] or "[]")
    result["agent_state"] = (
        "live" if row["agent_seen_at"] and row["agent_seen_at"] >= int(time.time()) - 45 else
        "offline" if row["agent_hash"] or (row["traffic_enabled"] and not hosted_on_vercel) else "unconfigured"
    )
    result["ssh_command"] = (
        f'ssh -p {row["ssh_port"]} {row["ssh_user"]}@{row["ssh_host"]}'
        if row["ssh_host"] else None
    )
    return result


@api.get("/page-view.js")
def page_view_script():
    return Response("""
(() => {
  const script = document.currentScript;
  const url = new URL('./page-view', script.src);
  fetch(url, {method: 'POST', mode: 'cors', credentials: 'omit', keepalive: true,
    referrerPolicy: 'no-referrer', body: script.dataset.vompProject}).catch(() => {});
})();
""", media_type="application/javascript")


@api.post("/page-view", status_code=204)
async def page_view(request: Request):
    if not request.headers.get("content-type", "").startswith("text/plain"):
        return Response(status_code=415)
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > 16:
            return Response(status_code=400)
        body.extend(chunk)
    if not re.fullmatch(rb"[0-9a-f]{16}", body):
        return Response(status_code=400)
    return await asyncio.to_thread(record_page_view, body.decode(), request.headers.get("origin", ""))


def web_origin(value):
    try:
        parsed = urlsplit(value)
        if parsed.scheme in ("http", "https") and parsed.hostname and parsed.username is None:
            return parsed.scheme, parsed.hostname.encode("idna").decode().lower(), (
                parsed.port or (443 if parsed.scheme == "https" else 80))
    except (UnicodeError, ValueError):
        pass
    return None


def same_hostname(first, second):
    first, second = web_origin(first), web_origin(second)
    return bool(first and second and first[1].rstrip(".") == second[1].rstrip("."))


def record_page_view(project_id, origin):
    minute = int(time.time()) // 60
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        project = db.execute("SELECT url, traffic_discovery, probe_revision FROM projects WHERE id = ?", (project_id,)).fetchone()
        if (not project or project["traffic_discovery"] != "hosted"
                or not web_origin(origin) or web_origin(origin) != web_origin(project["url"])):
            return Response(status_code=403)
        updated = db.execute("""
            INSERT INTO browser_visits (project_id, revision, minute, visits) VALUES (?, ?, ?, 1)
            ON CONFLICT(project_id, revision, minute) DO UPDATE SET visits = visits + 1
            WHERE visits < 120
        """, (project_id, project["probe_revision"], minute))
        if not updated.rowcount:
            return Response(status_code=429)
        db.execute("DELETE FROM browser_visits WHERE project_id = ? AND minute < ?", (project_id, minute - 1440))
    return Response(status_code=204, headers={"Access-Control-Allow-Origin": origin, "Vary": "Origin"})


@api.get("/project-capabilities")
def project_capabilities(user=Depends(signed_in)):
    return {"organize": True}


@api.get("/projects")
def projects(user=Depends(signed_in)):
    with database() as db:
        rows = db.execute("""
            SELECT * FROM projects WHERE owner_id = ?
            ORDER BY CASE status WHEN 'down' THEN 0 WHEN 'blocked' THEN 1 WHEN 'pending' THEN 2 ELSE 3 END,
                     created_at DESC, name LIMIT 100
        """, (user["id"],))
        return [serialize_project(row) for row in rows]


@api.post("/projects", status_code=201)
def create_project(data: ProjectInput, user=Depends(signed_in)):
    limits.check(("create", user["id"]), 10, 60)
    project_id = secrets.token_hex(8)
    now = int(time.time())
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        count = db.execute("SELECT COUNT(*) FROM projects WHERE owner_id = ?", (user["id"],)).fetchone()[0]
        if count >= limits.MAX_PROJECTS:
            raise HTTPException(409, f"프로젝트는 한 계정에 {limits.MAX_PROJECTS}개까지 등록할 수 있습니다.")
        db.execute("""
            INSERT INTO projects (id, name, url, interval_seconds, ssh_host, ssh_user, ssh_port,
                                  created_at, owner_id, category, group_name, ssh_terminal_url,
                                  description, links)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (project_id, data.name, data.url, data.interval_seconds,
              data.ssh_host or None, data.ssh_user or None, data.ssh_port, now, user["id"],
              data.category or None, data.group_name or None, data.ssh_terminal_url, *data.columns()))
        return serialize_project(fetch_project(db, project_id, user["id"]))


@api.patch("/projects/{project_id}")
def edit_project(project_id: str, data: ProjectEdit, user=Depends(signed_in)):
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        project = fetch_project(db, project_id, user["id"])
        db.execute("""
            UPDATE projects SET name = ?, url = ?, description = ?, links = ?, category = ?,
                group_name = ?, interval_seconds = ?, next_check = MIN(next_check, COALESCE(last_checked, 0) + ?)
            WHERE id = ? AND owner_id = ?
        """, (data.name, data.url, *data.columns(), data.category or None, data.group_name or None,
              data.interval_seconds, data.interval_seconds, project_id, user["id"]))
        if data.url != project["url"]:
            now = int(time.time())
            db.execute("""
                UPDATE projects SET status = 'pending', http_code = NULL, response_ms = NULL,
                    check_message = NULL, last_checked = NULL, next_check = 0,
                    probe_revision = probe_revision + 1
                WHERE id = ? AND owner_id = ?
            """, (project_id, user["id"]))
            if same_hostname(data.url, project["url"]):
                # 경로나 http/https만 바뀌면 같은 사이트이므로 트래픽 연결과 지난 기록을 유지한다.
                db.execute("UPDATE browser_visits SET revision = ? WHERE project_id = ? AND revision = ?",
                           (project["probe_revision"] + 1, project_id, project["probe_revision"]))
            elif project["backend_url"]:
                # 사이트 주소가 바뀌어도 따로 등록한 백엔드 서버의 트래픽은 그대로다.
                db.execute("UPDATE projects SET traffic_discovery = NULL, traffic_address = NULL WHERE id = ?",
                           (project_id,))
            else:
                db.execute("""
                    UPDATE projects SET agent_seen_at = NULL, traffic_enabled = 0,
                        traffic_kind = NULL, traffic_scope = NULL, traffic_message = NULL,
                        traffic_discovery = NULL, traffic_address = NULL, traffic_since = ?
                    WHERE id = ? AND owner_id = ?
                """, (now, project_id, user["id"]))
            db.execute("""
                UPDATE incidents SET resolved_at = ?, end_reason = 'address_changed'
                WHERE project_id = ? AND resolved_at IS NULL
            """, (now, project_id))
        return serialize_project(fetch_project(db, project_id, user["id"]))


def source_filter(project, source):
    """Vercel 사이트와 백엔드 서버의 요청을 구분하는 조건. Vercel Drain 기록의 ID는 vercel-로 시작한다."""
    if not project["backend_url"]:
        return ""
    if not vercel_hostname(project["url"]):
        return " AND 0" if source == "web" else ""
    return " AND event_id LIKE 'vercel-%'" if source == "web" else " AND event_id NOT LIKE 'vercel-%'"


def describe_source(db, row, project, source, now):
    """화면에서 고른 출처의 수집 상태를 구한다."""
    if not vercel_hostname(row["url"]):
        return
    if source == "server":
        seen = db.execute("SELECT MAX(seen_at) FROM collector_heartbeats WHERE project_id = ?",
                          (row["id"],)).fetchone()[0] if row["traffic_enabled"] else None
        project["agent_seen_at"] = seen
        project["agent_state"] = ("live" if seen and seen >= now - 45 else
                                  "offline" if row["traffic_enabled"] else "unconfigured")
    elif row["backend_url"]:
        seen = db.execute("SELECT MAX(occurred_at) FROM requests WHERE project_id = ?" + source_filter(row, source),
                          (row["id"],)).fetchone()[0]
        project["agent_seen_at"] = seen
        project["agent_state"] = ("live" if seen and seen >= now - 45 else
                                  "offline" if row["agent_hash"] else "unconfigured")


@api.get("/projects/{project_id}")
def project_detail(project_id: str, window: Literal["15", "60", "360"] = "60",
                   source: Literal["web", "server"] | None = None, user=Depends(signed_in)):
    now = int(time.time())
    step = {"15": 30, "60": 120, "360": 720}[window]
    end = now - now % step + step
    start = end - int(window) * 60
    with database() as db:
        row = fetch_project(db, project_id, user["id"])
        project = serialize_project(row)
        source = source or ("web" if not row["backend_url"] and (
            vercel_hostname(row["url"]) or row["traffic_discovery"] == "hosted") else "server")
        only = source_filter(row, source)
        describe_source(db, row, project, source, now)
        incidents = db.execute("""
            SELECT id, started_at, resolved_at, end_reason FROM incidents WHERE project_id = ?
            ORDER BY started_at DESC LIMIT 50
        """, (project_id,)).fetchall()
        samples = db.execute(f"""
            SELECT occurred_at - occurred_at % ? AS bucket, COUNT(*) AS requests,
                   SUM(status >= 500) AS errors, ROUND(AVG(duration_ms)) AS latency_ms
            FROM requests WHERE project_id = ? AND occurred_at >= ? AND occurred_at < ? {only}
            GROUP BY bucket
        """, (step, project_id, max(start, project["traffic_since"]), end)).fetchall()
        routes = db.execute(f"""
            SELECT method, route, COUNT(*) AS requests, SUM(status >= 500) AS errors,
                   ROUND(AVG(duration_ms)) AS latency_ms
            FROM requests WHERE project_id = ? AND occurred_at >= ? AND occurred_at < ? {only}
            GROUP BY method, route ORDER BY requests DESC, route LIMIT 8
        """, (project_id, max(start, project["traffic_since"]), end)).fetchall()
        heartbeats = db.execute("""
            SELECT DISTINCT seen_at - seen_at % ? AS bucket FROM collector_heartbeats
            WHERE project_id = ? AND seen_at >= ? AND seen_at < ?
        """, (step, project_id, max(start, project["traffic_since"]), end)).fetchall()
        if source == "web" and row["backend_url"]:
            heartbeats = []  # 이 신호는 백엔드 서버에서 온 것이다.
        recent = db.execute(f"""
            SELECT COUNT(*) FROM requests WHERE project_id = ? AND occurred_at >= ? {source_filter(row, "server")}
        """, (project_id, max(now - 3600, project["traffic_since"]))).fetchone()[0]
        visits = db.execute("""
            SELECT SUM(visits) FROM browser_visits WHERE project_id = ? AND revision = ? AND minute >= ?
        """, (project_id, project["probe_revision"], (now - 3600) // 60)).fetchone()[0]
        first_visit = db.execute("SELECT MIN(minute) FROM browser_visits WHERE project_id = ? AND revision = ?",
                                 (project_id, project["probe_revision"])).fetchone()[0]
        browser_samples = db.execute("""
            SELECT (minute * 60) - (minute * 60) % ? AS bucket, SUM(visits) AS visits
            FROM browser_visits WHERE project_id = ? AND revision = ? AND minute >= ? AND minute < ?
            GROUP BY bucket
        """, (step, project_id, project["probe_revision"], start // 60, (end + 59) // 60)).fetchall()
        project["recent_requests"] = recent if recent or project["agent_state"] == "live" else None
        project["recent_visits"] = visits
    by_time = {row["bucket"]: dict(row) for row in samples}
    observed = {row["bucket"] for row in heartbeats}
    series = []
    for timestamp in range(start, end, step):
        sample = by_time.get(timestamp)
        series.append({
            "start": timestamp,
            "end": timestamp + step,
            "requests": sample["requests"] if sample else 0 if timestamp in observed else None,
            "error_rate": round(sample["errors"] * 100 / sample["requests"], 2) if sample else None,
            "latency_ms": sample["latency_ms"] if sample else None,
        })
    visits_by_time = {row["bucket"]: row["visits"] for row in browser_samples}

    def visit_count(item):
        # 첫 방문을 받은 뒤의 빈 구간은 방문이 없었던 시간이다.
        started = first_visit is not None and item["end"] > first_visit * 60
        return visits_by_time.get(item["start"], 0 if started else None)

    return {"project": project, "incidents": [dict(row) for row in incidents], "series": series, "source": source,
            "routes": [dict(row) for row in routes],
            "visit_series": [{"start": item["start"], "end": item["end"], "requests": visit_count(item)}
                             for item in series]}


@api.delete("/projects/{project_id}")
def delete_project(project_id: str, user=Depends(signed_in)):
    with database() as db:
        fetch_project(db, project_id, user["id"])
        # 장애 기록, 요청 로그, SSH 키는 외래 키 설정에 따라 함께 지워진다.
        db.execute("DELETE FROM projects WHERE id = ? AND owner_id = ?", (project_id, user["id"]))
    return {"ok": True}


@api.get("/projects/{project_id}/logs")
def project_logs(project_id: str, start: int = Query(ge=0), end: int = Query(ge=0),
                 source: Literal["web", "server"] = "server", errors: bool = False, user=Depends(signed_in)):
    if not 0 < end - start <= 3600:
        raise HTTPException(422, "한 시간 이내의 로그 구간을 선택하세요.")
    with database() as db:
        only = source_filter(fetch_project(db, project_id, user["id"]), source)
        rows = db.execute(f"""
            SELECT occurred_at, method, route, status, duration_ms
            FROM requests WHERE project_id = ? AND occurred_at >= ? AND occurred_at < ? {only}
                {"AND status >= 500" if errors else ""}
            ORDER BY occurred_at DESC, rowid DESC LIMIT 100
        """, (project_id, start, end))
        return [dict(row) for row in rows]


@api.patch("/projects/{project_id}/settings")
def update_settings(project_id: str, data: ProbeSettings, user=Depends(signed_in)):
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        project = fetch_project(db, project_id, user["id"])
        category = data.category or None if "category" in data.model_fields_set else project["category"]
        group_name = data.group_name or None if "group_name" in data.model_fields_set else project["group_name"]
        terminal_url = (data.ssh_terminal_url if "ssh_terminal_url" in data.model_fields_set
                        else project["ssh_terminal_url"])
        db.execute("""
            UPDATE projects SET interval_seconds = ?, category = ?, group_name = ?, ssh_terminal_url = ?,
            next_check = CASE WHEN last_checked IS NULL THEN next_check
                              ELSE MAX(?, last_checked + ?) END WHERE id = ? AND owner_id = ?
        """, (data.interval_seconds, category, group_name, terminal_url, int(time.time()), data.interval_seconds,
              project_id, user["id"]))
        return serialize_project(fetch_project(db, project_id, user["id"]))


@api.patch("/projects/{project_id}/about")
def update_about(project_id: str, data: ProjectAbout, user=Depends(signed_in)):
    with database() as db:
        fetch_project(db, project_id, user["id"])
        db.execute("UPDATE projects SET description = ?, links = ? WHERE id = ? AND owner_id = ?",
                   (*data.columns(), project_id, user["id"]))
        return serialize_project(fetch_project(db, project_id, user["id"]))


@api.post("/projects/{project_id}/terminal")
def save_terminal(project_id: str, data: TerminalTarget, user=Depends(signed_in)):
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        fetch_project(db, project_id, user["id"])
        account = data.user
        if not account:
            # 주소만 입력하면 이 회원이 같은 서버, 그다음 최근 서버에서 쓴 계정을 사용한다.
            known = db.execute("""
                SELECT ssh_user FROM projects WHERE owner_id = ? AND ssh_user IS NOT NULL
                ORDER BY ssh_host = ? DESC, created_at DESC LIMIT 1
            """, (user["id"], data.host)).fetchone()
            if known is None:
                raise HTTPException(422, "처음 연결하는 서버입니다. 계정 이름을 붙여 ubuntu@서버주소처럼 입력하세요.")
            account = known["ssh_user"]
        db.execute("UPDATE projects SET ssh_host = ?, ssh_user = ?, ssh_port = ? WHERE id = ? AND owner_id = ?",
                   (data.host, account, data.port, project_id, user["id"]))
        key = terminal_key(db, project_id)
        # 접속 정보를 다시 저장하면 다음 접속에서 서버 키를 새로 확인한다. 서버를 다시 만든 경우를 위해
        # 주소가 같아도 지우고, 같은 서버를 쓰는 이 회원의 다른 프로젝트에도 적용한다.
        db.execute("""
            UPDATE ssh_terminals SET host_key = NULL, verified_ip = NULL WHERE project_id = ? OR project_id IN (
                SELECT id FROM projects WHERE owner_id = ? AND ssh_host = ? AND ssh_port = ?
            )
        """, (project_id, user["id"], data.host, data.port))
        return {"command": install_command(key["public_key"])}


@api.post("/projects/{project_id}/terminal/ticket")
def open_terminal(project_id: str, user=Depends(signed_in)):
    with database() as db:
        project = fetch_project(db, project_id, user["id"])
        if not project["ssh_host"]:
            raise HTTPException(409, "SSH 접속 정보를 먼저 입력하세요.")
        key = terminal_key(db, project_id)
    return {"ticket": issue_ticket(project_id, user["id"]), "url": websocket_url(),
            "command": install_command(key["public_key"])}


@api.put("/projects/{project_id}/backend")
def save_backend(project_id: str, data: BackendInput, user=Depends(signed_in)):
    """사이트와 따로 운영하는 백엔드 서버의 주소를 저장한다. 이미 접속해 본 서버면 바로 수집을 시작한다."""
    addresses = []
    host = urlsplit(data.url).hostname if data.url else None
    if host:
        with suppress(OSError, UnicodeError, ValueError):
            addresses = resolve_addresses(host, 443)
    now = int(time.time())
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        project = fetch_project(db, project_id, user["id"])
        reads_site = not vercel_hostname(project["url"]) and project["traffic_discovery"] != "hosted"
        before = project["backend_url"] or (project["url"] if reads_site else None)
        after = data.url or (project["url"] if reads_site else None)
        db.execute("UPDATE projects SET backend_url = ? WHERE id = ?", (data.url or None, project_id))
        if before and not (after and same_hostname(before, after)):
            # 다른 서버의 지난 요청이 새 서버의 그래프에 섞이지 않게 한다.
            db.execute("""
                UPDATE projects SET agent_seen_at = NULL, traffic_enabled = 0, traffic_kind = NULL,
                    traffic_scope = NULL, traffic_message = NULL, traffic_since = ? WHERE id = ?
            """, (now, project_id))
            db.execute("DELETE FROM collector_heartbeats WHERE project_id = ?", (project_id,))
        project = dict(fetch_project(db, project_id, user["id"]))
        if host and not project["traffic_enabled"]:
            key = db.execute("SELECT host_key FROM ssh_terminals WHERE project_id = ?", (project_id,)).fetchone()
            if not key or not key["host_key"]:
                project["ssh_host"] = None  # 한 번도 접속하지 못한 주소는 무시한다.
            reuse_server(db, project, host, addresses, now)
        return serialize_project(fetch_project(db, project_id, user["id"]))


@api.post("/projects/{project_id}/traffic")
async def start_traffic(project_id: str, user=Depends(signed_in)):
    with database() as db:
        project = fetch_project(db, project_id, user["id"])
    address = project["backend_url"] or project["url"]
    if vercel_hostname(address):
        raise HTTPException(409, "백엔드 서버 주소를 먼저 입력하세요.")
    if not project["ssh_host"]:
        raise HTTPException(409, "서버 주소를 먼저 입력하세요.")
    try:
        kind = await asyncio.wait_for(check_source(project_id, user["id"], address), timeout=17)
    except KeyNotInstalled as error:
        raise HTTPException(409, str(error)) from error
    except TerminalError as error:
        raise HTTPException(422, str(error)) from error
    except (OSError, asyncio.TimeoutError, asyncssh.Error) as error:
        raise HTTPException(422, "서버 확인이 중간에 끊어졌습니다. 다시 시도하세요.") from error
    with database() as db:
        updated = db.execute("""
            UPDATE projects SET traffic_enabled = 1, traffic_auto = 1, traffic_enabled_at = ?, traffic_kind = ?, traffic_message = NULL
            WHERE id = ? AND owner_id = ? AND probe_revision = ? AND COALESCE(backend_url, url) = ?
        """, (int(time.time()), kind, project_id, user["id"], project["probe_revision"], address))
        if not updated.rowcount:
            raise HTTPException(409, "프로젝트 주소가 변경되었습니다. 다시 연결하세요.")
    return {"kind": kind}


@api.delete("/projects/{project_id}/traffic")
def stop_traffic(project_id: str, user=Depends(signed_in)):
    with database() as db:
        fetch_project(db, project_id, user["id"])
        db.execute("""
            UPDATE projects SET traffic_enabled = 0, traffic_auto = 0, traffic_message = NULL, agent_seen_at = NULL
            WHERE id = ? AND owner_id = ?
        """, (project_id, user["id"]))
    return {"ok": True}


@api.post("/projects/{project_id}/collector")
def create_collector_key(project_id: str, request: Request, user=Depends(signed_in)):
    key = secrets.token_urlsafe(32)
    with database() as db:
        project = fetch_project(db, project_id, user["id"])
        db.execute("UPDATE projects SET agent_hash = ?, agent_seen_at = NULL WHERE id = ? AND owner_id = ?",
                   (token_hash(key), project_id, user["id"]))
    result = {"key": key}
    if vercel_hostname(project["url"]):
        origin = os.getenv("VOMP_ORIGIN", "").rstrip("/") or str(request.base_url).rstrip("/")
        result["vercel_endpoint"] = f"{origin}/api/ingest/{project_id}/vercel"
    return result


@api.get("/admin/users", dependencies=[Depends(admin_only)])
def admin_users(q: str = Query(default="", max_length=48), offset: int = Query(default=0, ge=0)):
    query = account_key(q.strip())
    with database() as db:
        users = db.execute("""
            SELECT users.id, users.name, users.role, users.created_at,
                   (SELECT COUNT(*) FROM projects WHERE owner_id = users.id) AS project_count
            FROM users WHERE instr(users.name_key, ?) > 0
            ORDER BY users.id DESC LIMIT 26 OFFSET ?
        """, (query, offset)).fetchall()
    return {"users": [dict(user) for user in users[:25]], "has_more": len(users) > 25}


@api.get("/admin/users/{user_id}/projects", dependencies=[Depends(admin_only)])
def admin_user_projects(user_id: int, offset: int = Query(default=0, ge=0)):
    with database() as db:
        user = db.execute("SELECT id, name FROM users WHERE id = ?", (user_id,)).fetchone()
        if user is None:
            raise HTTPException(404, "회원을 찾을 수 없습니다.")
        projects = db.execute("""
            SELECT id, name, url, category, group_name, status, created_at
            FROM projects WHERE owner_id = ? ORDER BY created_at DESC, id LIMIT 26 OFFSET ?
        """, (user_id, offset)).fetchall()
    return {"user": dict(user), "projects": [dict(project) for project in projects[:25]],
            "has_more": len(projects) > 25}


@api.post("/ingest/{project_id}")
def ingest(project_id: str, batch: TrafficBatch, request: Request):
    token = request.headers.get("authorization", "").removeprefix("Bearer ")
    now = int(time.time())
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        row = fetch_project(db, project_id)
        if not row["agent_hash"] or not secrets.compare_digest(row["agent_hash"], token_hash(token)):
            raise HTTPException(401, "수집 키를 확인하세요.")
        if any(not now - 86400 * 7 <= event.occurred_at <= now + 60 for event in batch.events):
            raise HTTPException(422, "요청 기록의 시간이 허용 범위를 벗어났습니다.")
        added = record_events(db, project_id, [
            (event.id, event.occurred_at, event.method, event.route.split("?")[0], event.status, event.duration_ms)
            for event in batch.events])
        if batch.deployment:
            db.execute("UPDATE projects SET deploy_status = ?, deploy_at = ? WHERE id = ?",
                       (batch.deployment, now, project_id))
    return {"accepted": added}


def vercel_ingest_project(db, project_id, auth_hash):
    project = fetch_project(db, project_id)
    if not project["agent_hash"] or not secrets.compare_digest(project["agent_hash"], auth_hash):
        raise HTTPException(401, "수집 키를 확인하세요.")
    hostname = vercel_hostname(project["url"])
    if not hostname:
        raise HTTPException(409, "Vercel 주소를 등록한 프로젝트만 연결할 수 있습니다.")
    return hostname


def verify_vercel_token(project_id, auth_hash):
    with database() as db:
        vercel_ingest_project(db, project_id, auth_hash)


def save_vercel_batch(project_id, auth_hash, body, is_ndjson):
    try:
        if is_ndjson:
            records = [json.loads(line) for line in body.splitlines() if line.strip()]
        else:
            records = json.loads(body) if body else []
    except (ValueError, UnicodeError, RecursionError) as error:
        raise HTTPException(422, "Vercel Drain의 전송 형식을 확인하세요.") from error
    if not isinstance(records, list):
        raise HTTPException(422, "Vercel 요청 로그 배열을 입력하세요.")
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        hostname = vercel_ingest_project(db, project_id, auth_hash)
        events = list(vercel_events(records, hostname))
        return {"accepted": record_events(db, project_id, events, heartbeat=False) if events else 0}


@api.post("/ingest/{project_id}/vercel")
async def ingest_vercel(project_id: str, request: Request):
    auth = request.headers.get("authorization", "")
    if not auth.startswith("Bearer "):
        raise HTTPException(401, "수집 키를 확인하세요.")
    auth_hash = token_hash(auth.removeprefix("Bearer "))
    await asyncio.to_thread(verify_vercel_token, project_id, auth_hash)
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > 1024 * 1024:
            raise HTTPException(413, "한 번에 최대 1MB까지 받을 수 있습니다.")
        body.extend(chunk)
    media_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    return await asyncio.to_thread(save_vercel_batch, project_id, auth_hash, body,
                                   media_type in {"application/x-ndjson", "application/ndjson"})


app.include_router(api)
app.add_api_websocket_route("/api/terminal", terminal_socket)
if os.getenv("VOMP_API_ONLY") != "1" and DIST.is_dir():
    app.mount("/", StaticFiles(directory=DIST, html=True), name="web")
