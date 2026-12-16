"""프로젝트 서버의 SSH 셸을 브라우저 터미널로 중계한다."""
import asyncio
import contextlib
import json
import logging
import os
import secrets
import socket as network
import time
from urllib.parse import urlsplit

import asyncssh
from fastapi import WebSocket, WebSocketDisconnect

from .monitor import resolve_addresses
from .storage import database

LOGGER = logging.getLogger(__name__)
# systemd DynamicUser에는 홈 디렉터리가 없어 asyncssh가 기본 설정 경로를 찾다가 실패한다.
# 홈의 SSH 설정은 쓰지 않으므로 존재하지 않는 경로를 지정한다.
os.environ.setdefault("HOME", "/nonexistent")
os.environ.setdefault("USER", "vomp")
TICKET_TTL = 30
IDLE_LIMIT = 15 * 60
SESSION_LIMIT = 4 * 3600
USER_LIMIT = 3
TOTAL_LIMIT = 20
MAX_MESSAGE = 128 * 1024
SETUP_WINDOW = 10 * 60
SETUP_LIMIT = 10

# FastAPI 워커 한 개로 운영하므로 일회용 입장권과 접속 수는 메모리에서 관리한다.
tickets = {}
active = {}
setup_attempts = {}


class TerminalError(Exception):
    kind = "error"


class KeyNotInstalled(TerminalError):
    kind = "key"


def resolve_target(host, port):
    """VOMP 서버 자신의 공개 주소는 방화벽을 거치지 않도록, 허용된 경우 루프백으로 연결한다."""
    addresses = resolve_addresses(host, port)
    own = urlsplit(os.getenv("VOMP_ORIGIN", "")).hostname
    if own:
        try:
            own_addresses = {item[4][0] for item in network.getaddrinfo(own, port, type=network.SOCK_STREAM)}
            if addresses[0] in own_addresses:
                return resolve_addresses("127.0.0.1", port)
        except (OSError, PermissionError):
            pass
    return addresses


def terminal_key(db, project_id):
    """회원의 VOMP 키를 돌려준다. 같은 회원의 프로젝트끼리는 키를 함께 써서 서버마다 한 번만 등록한다."""
    row = db.execute("SELECT * FROM ssh_terminals WHERE project_id = ?", (project_id,)).fetchone()
    if row is None:
        shared = db.execute("""
            SELECT private_key, public_key FROM ssh_terminals JOIN projects ON projects.id = project_id
            WHERE owner_id = (SELECT owner_id FROM projects WHERE id = ?) ORDER BY created_at, projects.id LIMIT 1
        """, (project_id,)).fetchone()
        if shared:
            private_key, public_key = shared
        else:
            key = asyncssh.generate_private_key("ssh-ed25519", comment=f"vomp-{project_id}")
            private_key = key.export_private_key().decode()
            public_key = key.export_public_key().decode().strip()
        db.execute("""
            INSERT INTO ssh_terminals(project_id, private_key, public_key) VALUES (?, ?, ?)
            ON CONFLICT(project_id) DO NOTHING
        """, (project_id, private_key, public_key))
        row = db.execute("SELECT * FROM ssh_terminals WHERE project_id = ?", (project_id,)).fetchone()
    return row


def install_command(public_key):
    # restrict,pty: 이 키로는 터미널만 열 수 있고 포트 포워딩은 할 수 없다.
    # 앞의 빈 줄은 기존 파일이 줄바꿈 없이 끝났을 때 마지막 키가 깨지는 것을 막는다.
    return ("mkdir -p ~/.ssh && chmod 700 ~/.ssh && "
            f"printf '\\n%s\\n' 'restrict,pty {public_key}' >> ~/.ssh/authorized_keys && "
            "chmod 600 ~/.ssh/authorized_keys")


def issue_ticket(project_id, user_id):
    now = time.monotonic()
    for value, entry in list(tickets.items()):
        if entry[2] < now:
            tickets.pop(value, None)
    ticket = secrets.token_urlsafe(32)
    tickets[ticket] = (project_id, user_id, now + TICKET_TTL)
    return ticket


def websocket_url():
    origin = os.getenv("VOMP_ORIGIN", "").rstrip("/")
    return origin.replace("http", "ws", 1) + "/api/terminal" if origin else None


def load_target(project_id, user_id):
    with database() as db:
        project = db.execute("""
            SELECT ssh_host, ssh_user, ssh_port FROM projects WHERE id = ? AND owner_id = ?
        """, (project_id, user_id)).fetchone()
        if project is None or not project["ssh_host"]:
            raise TerminalError("SSH 접속 정보를 먼저 입력하세요.")
        return project, terminal_key(db, project_id)


def remember_host_key(project_id, owner_id, target, host_key, verified_ip):
    with database() as db:
        updated = db.execute("""
            UPDATE ssh_terminals SET host_key = ?, verified_ip = COALESCE(?, verified_ip)
            WHERE project_id = ? AND (host_key IS NULL OR host_key = ?) AND EXISTS (
                SELECT 1 FROM projects WHERE id = ? AND owner_id = ?
                    AND ssh_host = ? AND ssh_user = ? AND ssh_port = ?
            )
        """, (host_key, verified_ip, project_id, host_key, project_id, owner_id,
              target["ssh_host"], target["ssh_user"], target["ssh_port"]))
        return bool(updated.rowcount)


async def connect(project_id, user_id, login=None):
    project, credentials = load_target(project_id, user_id)
    host, port = project["ssh_host"], project["ssh_port"]
    try:
        addresses = await asyncio.to_thread(resolve_target, host, port)
    except PermissionError as error:
        raise TerminalError("이 주소는 서버의 접속 허용 범위 밖입니다.") from error
    except (OSError, UnicodeError) as error:
        raise TerminalError("서버 주소를 찾지 못했습니다.") from error

    seen = {}

    class Client(asyncssh.SSHClient):
        # 첫 접속에서 본 서버 키를 저장하고, 이후 다른 키를 보내는 서버에는 접속하지 않는다.
        def validate_host_public_key(self, _host, _addr, _port, key):
            seen["key"] = " ".join(key.export_public_key().decode().split()[:2])
            return credentials["host_key"] in (None, seen["key"])

    reuse_key = login is None
    login = login or {"client_keys": [asyncssh.import_private_key(credentials["private_key"])],
                      "preferred_auth": "publickey"}
    try:
        connection = await asyncio.wait_for(asyncssh.connect(
            addresses[0], port, username=project["ssh_user"], client_factory=Client,
            known_hosts=([], [], []), config=None, agent_path=None, keepalive_interval=30, **login,
        ), timeout=15)
    except asyncssh.HostKeyNotVerifiable as error:
        raise TerminalError("서버의 SSH 키가 이전과 다릅니다. 서버를 새로 만들었다면 접속 정보를 다시 저장하세요.") from error
    except asyncssh.PermissionDenied as error:
        raise KeyNotInstalled("이 서버에는 처음 접속합니다. 한 번만 로그인하면 다음부터 바로 열립니다.") from error
    except (OSError, asyncssh.Error, asyncio.TimeoutError) as error:
        raise TerminalError("SSH 서버에 연결하지 못했습니다. 호스트, 포트, 방화벽을 확인하세요.") from error
    if not remember_host_key(project_id, user_id, project, seen["key"], addresses[0] if reuse_key else None):
        connection.close()
        raise TerminalError("접속 정보가 변경되었습니다. 다시 연결하세요.")
    return connection


def owner_login(message):
    """첫 접속에만 쓰는 로그인 정보. 메모리에서만 사용하고 저장하거나 기록하지 않는다."""
    password, private_key = message.get("password"), message.get("private_key")
    if isinstance(private_key, str) and private_key:
        try:
            key = asyncssh.import_private_key(private_key, message.get("passphrase") or None)
        except asyncssh.KeyEncryptionError as error:
            raise KeyNotInstalled("키 파일의 암호를 확인하세요.") from error
        except (asyncssh.KeyImportError, ValueError) as error:
            raise KeyNotInstalled("SSH 개인 키 파일이 아닙니다. .pub이 아닌 키 파일을 선택하세요.") from error
        return {"client_keys": [key], "preferred_auth": "publickey"}
    if isinstance(password, str) and password:
        return {"password": password, "client_keys": None, "preferred_auth": "password,keyboard-interactive"}
    return None


async def install_key(project_id, user_id, login):
    now = time.monotonic()
    recent = [at for at in setup_attempts.get(user_id, []) if at > now - SETUP_WINDOW]
    if len(recent) >= SETUP_LIMIT:
        raise TerminalError("로그인 시도가 너무 많습니다. 10분 뒤 다시 시도하세요.")
    setup_attempts[user_id] = [*recent, now]
    try:
        connection = await connect(project_id, user_id, login)
    except KeyNotInstalled as error:
        raise KeyNotInstalled(
            "로그인하지 못했습니다. 비밀번호로 안 되면 키 파일을 사용하세요. GCP와 AWS 서버는 보통 비밀번호 접속이 꺼져 있습니다."
            if "password" in login else "서버가 이 키 파일을 허용하지 않습니다. 계정 이름과 키를 확인하세요.") from error
    try:
        _, credentials = load_target(project_id, user_id)
        result = await asyncio.wait_for(connection.run(install_command(credentials["public_key"])), timeout=15)
        if result.exit_status != 0:
            raise TerminalError("서버에 VOMP 키를 등록하지 못했습니다. 홈 폴더의 쓰기 권한을 확인하세요.")
    finally:
        connection.close()


def size(message):
    cols, rows = message.get("cols"), message.get("rows")
    if not isinstance(cols, int) or not isinstance(rows, int):
        return 80, 24
    return min(max(cols, 2), 500), min(max(rows, 2), 300)


async def read_message(socket):
    text = await socket.receive_text()
    if len(text) > MAX_MESSAGE:
        raise ValueError("Message too large")
    message = json.loads(text)
    if not isinstance(message, dict):
        raise ValueError("Invalid message")
    return message


async def relay(socket, process):
    async def output():
        while data := await process.stdout.read(32768):
            await socket.send_bytes(data)

    async def keyboard():
        while True:
            message = await asyncio.wait_for(read_message(socket), timeout=IDLE_LIMIT)
            if message.get("type") == "input" and isinstance(message.get("data"), str):
                process.stdin.write(message["data"].encode())
                await process.stdin.drain()
            elif message.get("type") == "resize":
                process.change_terminal_size(*size(message))

    tasks = [asyncio.create_task(output()), asyncio.create_task(keyboard())]
    try:
        done, _ = await asyncio.wait(tasks, timeout=SESSION_LIMIT, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
        return "SSH 세션이 종료되었습니다." if done else "최대 접속 시간이 지나 연결을 종료했습니다."
    except asyncio.TimeoutError:
        return "15분 동안 입력이 없어 연결을 종료했습니다."
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def terminal_socket(socket: WebSocket):
    await socket.accept()
    user_id = None
    connection = None

    async def finish(kind, text):
        with contextlib.suppress(RuntimeError, WebSocketDisconnect):
            await socket.send_text(json.dumps({"type": kind, "message": text}, ensure_ascii=False))
            await socket.close()

    try:
        # 입장권은 주소에 남지 않도록 첫 메시지로 받고 한 번만 사용한다.
        hello = await asyncio.wait_for(read_message(socket), timeout=10)
        entry = tickets.pop(str(hello.get("ticket")), None)
        if entry is None or entry[2] < time.monotonic():
            return await finish("error", "접속 시간이 지났습니다. 다시 연결하세요.")
        project_id, owner, _ = entry
        if active.get(owner, 0) >= USER_LIMIT or sum(active.values()) >= TOTAL_LIMIT:
            return await finish("error", "열려 있는 터미널이 너무 많습니다. 다른 터미널을 닫고 다시 시도하세요.")
        user_id = owner
        active[user_id] = active.get(user_id, 0) + 1

        login = owner_login(hello)
        if login:
            await install_key(project_id, user_id, login)
        connection = await connect(project_id, user_id)
        cols, rows = size(hello)
        process = await connection.create_process(
            term_type="xterm-256color", term_size=(cols, rows), encoding=None, stderr=asyncssh.STDOUT)
        await socket.send_text(json.dumps({"type": "ready"}))
        await finish("closed", await relay(socket, process))
    except TerminalError as error:
        await finish(error.kind, str(error))
    except WebSocketDisconnect:
        pass
    except (ValueError, KeyError, asyncio.TimeoutError):
        await finish("error", "터미널 요청을 처리하지 못했습니다.")
    except (OSError, asyncssh.Error):
        await finish("closed", "SSH 연결이 끊어졌습니다.")
    except Exception:
        LOGGER.exception("Terminal failed")
        await finish("error", "터미널을 열지 못했습니다.")
    finally:
        if connection is not None:
            connection.close()
        if user_id is not None:
            active[user_id] -= 1
            if not active[user_id]:
                del active[user_id]
