"""등록된 서버에 SSH로 접속해 웹 서버의 접근 기록을 읽는다. 서버에 설치하는 프로그램은 없다."""
import asyncio
import contextlib
import hashlib
import json
import logging
import re
import shlex
import time
from collections import Counter, deque
from datetime import datetime
from pathlib import PurePosixPath
from itertools import islice
from urllib.parse import urlsplit

import asyncssh

from .monitor import PROBE_AGENT
from .storage import database
from .terminal import KeyNotInstalled, TerminalError, connect

LOGGER = logging.getLogger(__name__)
LOG_FILES = "/var/log/nginx/*access*.log /var/log/apache2/*access*.log /var/log/httpd/*access*log"
CADDY_API = "http://127.0.0.1:2019/config/"
FLUSH_INTERVAL = 5
CADDY_CHECK_INTERVAL = 60
MAX_SOURCES = 50
KEEP_SECONDS = 7 * 86400
# 비밀번호 없이 sudo를 쓸 수 있을 때만 sudo로 기록을 읽는다.
SUDO = 'S=""; [ "$(id -u)" = 0 ] || { sudo -n true 2>/dev/null && S="sudo -n"; }; '
COMBINED = re.compile(r'^\S+ \S+ .*?\[([^\]]+)\] "([A-Z]{2,12}) (/\S*)[^"]*" (\d{3}) ')
ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


def record_events(db, project_id, events, *, heartbeat=True):
    """요청 기록과 수집 신호를 저장한다. 같은 요청은 한 번만 저장한다."""
    now = int(time.time())
    before = db.total_changes
    db.executemany("""
        INSERT OR IGNORE INTO requests(project_id, event_id, occurred_at, method, route, status, duration_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    """, [(project_id, *event) for event in events])
    added = db.total_changes - before
    if not heartbeat and not added:
        return 0
    seen = db.execute("SELECT agent_seen_at FROM projects WHERE id = ?", (project_id,)).fetchone()[0]
    if heartbeat:
        db.execute("INSERT OR IGNORE INTO collector_heartbeats VALUES (?, ?)", (project_id, now - now % 10))
    db.execute("UPDATE projects SET agent_seen_at = ? WHERE id = ?", (now, project_id))
    if not seen or seen // 3600 != now // 3600:
        db.execute("DELETE FROM requests WHERE project_id = ? AND occurred_at < ?", (project_id, now - KEEP_SECONDS))
        db.execute("DELETE FROM collector_heartbeats WHERE project_id = ? AND seen_at < ?",
                   (project_id, now - KEEP_SECONDS))
    return added


def vercel_hostname(url):
    hostname = (urlsplit(url).hostname or "").lower().rstrip(".")
    return hostname if hostname.endswith(".vercel.app") else None


def vercel_events(records, hostname):
    """Vercel 요청 로그에서 대시보드에 필요한 필드만 가져온다."""
    now = int(time.time())
    for record in records:
        if not isinstance(record, dict) or record.get("environment") not in (None, "production"):
            continue
        proxy = record.get("proxy")
        if not isinstance(proxy, dict) or PROBE_AGENT in (proxy.get("userAgent"), record.get("userAgent")):
            continue
        request_host = proxy.get("host")
        host_match = re.fullmatch(r"([a-zA-Z0-9.-]+)(?::[0-9]{1,5})?", request_host) if isinstance(request_host, str) else None
        if not host_match or host_match[1].lower().rstrip(".") != hostname:
            continue
        method = proxy.get("method")
        route = proxy.get("path")
        status = proxy.get("statusCode", record.get("statusCode"))
        timestamp = proxy.get("timestamp", record.get("timestamp"))
        identifier = proxy.get("vercelId") or record.get("requestId") or record.get("id")
        if (not isinstance(method, str) or not re.fullmatch(r"[A-Z]{2,12}", method)
                or not isinstance(route, str) or not route.startswith("/")
                or type(status) is not int or not 100 <= status <= 599 or status == 101
                or type(timestamp) is not int or not (now - KEEP_SECONDS) * 1000 <= timestamp <= (now + 60) * 1000
                or not isinstance(identifier, str) or not 0 < len(identifier) <= 300):
            continue
        path = re.sub(r"[\x00-\x1f\x7f]", "", route.split("?", 1)[0])[:300]
        try:
            path.encode("utf-8")
            event_id = "vercel-" + hashlib.sha256(identifier.encode("utf-8")).hexdigest()
        except UnicodeEncodeError:
            continue
        # Vercel 기본 요청 로그는 대시보드의 응답시간 지표를 제공하지 않는다.
        yield event_id, timestamp // 1000, method, path, status, None


class Parser:
    def __init__(self, host=None, scope="server"):
        self.host = host
        self.scope = scope
        self.repeats = Counter()

    def __call__(self, line):
        line = ANSI.sub("", line).strip()
        if self.host and COMBINED.match(line):
            raise TerminalError("Caddy 기록에서 요청 도메인을 읽을 수 없습니다. JSON 접근 로그를 사용하세요.")
        try:
            values = self.json_line(line) if line.startswith("{") else self.combined_line(line)
        except (ValueError, TypeError, KeyError, AttributeError, OverflowError):
            return None
        if values is None:
            return None
        at, method, route, status, duration = values
        now = time.time()
        route = re.sub(r"[\x00-\x1f\x7f]", "", route.split("?", 1)[0])[:300]
        if (not now - KEEP_SECONDS <= at <= now + 60 or not re.fullmatch(r"[A-Z]{2,12}", method)
                or not route.startswith("/") or not 100 <= status <= 599 or status == 101):
            return None
        # 같은 초의 똑같은 줄도 각각 세고, 다시 읽은 줄은 같은 ID가 되게 한다.
        digest = hashlib.sha256(line.encode()).hexdigest()[:32]
        self.repeats[digest] += 1
        if len(self.repeats) > 20000:
            self.repeats.clear()
        return f"{digest}-{self.repeats[digest]}", int(at), method, route, status, duration

    def json_line(self, line):
        item = json.loads(line)
        if "request" in item:
            request = item["request"]
            agent = next((value for key, value in request.get("headers", {}).items()
                          if key.lower() == "user-agent"), [])
            if PROBE_AGENT in agent:
                return None
            if self.host and (urlsplit("//" + request["host"]).hostname or "").lower().rstrip(".") != self.host:
                return None
            return float(item["ts"]), request["method"], request["uri"], int(item["status"]), round(
                float(item["duration"]) * 1000, 2)
        if self.host or item.get("user_agent") == PROBE_AGENT:
            return None
        return float(item["time"]), item["method"], item["route"], int(item["status"]), round(
            float(item["duration_seconds"]) * 1000, 2)

    @staticmethod
    def combined_line(line):
        match = COMBINED.match(line)
        if not match or f'"{PROBE_AGENT}"' in line:
            return None
        at = datetime.strptime(match[1], "%d/%b/%Y:%H:%M:%S %z").timestamp()
        return at, match[2], match[3], int(match[4]), None


async def run(connection, command):
    result = await connection.run(command, timeout=8)
    return (result.stdout or "") if result.exit_status == 0 else ""


async def caddy_config(connection, path):
    try:
        return json.loads(await run(connection, f"curl -fsS -m 4 {shlex.quote(CADDY_API + path)}") or "null")
    except ValueError:
        return None


def caddy_hosts(value):
    if isinstance(value, dict):
        hosts = value.get("host")
        found = {host.lower().rstrip(".") for host in hosts if isinstance(host, str)} if isinstance(hosts, list) else set()
        return found.union(*(caddy_hosts(item) for item in value.values()))
    if isinstance(value, list):
        return set().union(*(caddy_hosts(item) for item in value))
    return set()


async def enable_caddy_logs(connection, host):
    """등록 도메인을 처리하는 Caddy 서버의 실행 중 설정에서 접근 기록을 켠다."""
    servers = await caddy_config(connection, "apps/http/servers")
    if not isinstance(servers, dict):
        return False
    matched = False
    for name, server in servers.items():
        hosts = caddy_hosts(server.get("routes", []))
        wildcard = "*." + host.split(".", 1)[1] if "." in host else ""
        if hosts and host not in hosts and wildcard not in hosts:
            continue
        matched = True
        if server.get("logs") is None:
            if not re.fullmatch(r"[\w.-]+", name) or not await run(
                connection, "curl -fsS -m 4 -X POST -H 'Content-Type: application/json' -d '{}' "
                + shlex.quote(f"{CADDY_API}apps/http/servers/{name}/logs") + " && echo enabled"
            ):
                raise TerminalError("Caddy 접속 기록을 켤 수 없습니다. 이 SSH 계정에서 Caddy 관리 API를 사용할 수 있어야 합니다.")
    if not matched:
        raise TerminalError("등록된 도메인을 처리하는 Caddy 사이트를 찾지 못했습니다. 사이트나 백엔드 주소를 확인하세요.")
    return True


async def find_source(connection, url):
    """(이름, 기록을 이어 읽는 명령, 해석기)를 돌려준다."""
    host = (urlsplit(url).hostname or "").encode("idna").decode().lower().rstrip(".")
    running = await run(connection, "ps -e -o comm= 2>/dev/null || ps ax -o comm=")
    names = {PurePosixPath(line.strip().split(maxsplit=1)[0]).name.rstrip(":")
             for line in running.splitlines() if line.strip()}
    if names & {"nginx", "apache2", "httpd"}:
        listed = await run(connection, SUDO + f"$S sh -c {shlex.quote(f'ls -1 {LOG_FILES} 2>/dev/null; true')}")
        files = [line.strip() for line in listed.splitlines() if line.strip().startswith("/")]
        if "nginx" in names and not files:
            # 패키지 기본 경로 밖에 있는 로그도 실제 Nginx 설정에서 찾아 읽는다.
            config = await run(connection, SUDO + "$S nginx -T 2>/dev/null")
            files = list(dict.fromkeys(re.findall(
                r'(?m)^\s*access_log\s+(/[^\s;"\x27$]+)(?=[\s;])', config)))
        readable = []
        for file in files[:20]:
            if await run(connection, SUDO + f"$S test -r {shlex.quote(file)} && echo readable"):
                readable.append(file)
        # 파일 이름이 도메인 전용인 경우에만 범위를 좁힌다.
        dedicated = [file for file in readable if PurePosixPath(file).name.lower() in
                     {f"{host}.access.log", f"{host}-access.log", f"{host}_access.log", f"access-{host}.log"}]
        if readable:
            label = "Nginx" if "nginx" in names else "Apache"
            paths = " ".join(map(shlex.quote, dedicated or readable))
            return label, SUDO + f"exec $S tail -q -n 2000 -F {paths}", Parser(scope="domain" if dedicated else "server")
        raise TerminalError("접속 기록을 읽을 수 없습니다. 이 SSH 계정에 로그 읽기 권한을 주세요.")

    if await enable_caddy_logs(connection, host):
        parser = Parser(host, scope="domain")
        logs = await caddy_config(connection, "logging/logs") or {}
        files = [item["writer"]["filename"] for item in logs.values()
                 if any("http.log.access" in name for name in item.get("include", []))
                 and item.get("writer", {}).get("output") == "file"]
        if files:
            readable = [file for file in files[:20]
                        if await run(connection, SUDO + f"$S test -r {shlex.quote(file)} && echo readable")]
            if not readable:
                raise TerminalError("Caddy 접속 기록을 읽을 수 없습니다. 이 SSH 계정에 로그 읽기 권한을 주세요.")
            files = readable
            return "Caddy", SUDO + f"exec $S tail -q -n 2000 -F {' '.join(map(shlex.quote, files[:20]))}", parser
        if not await run(connection, SUDO + "$S journalctl -u caddy -n 1 -q -o cat -a --no-pager"):
            raise TerminalError("Caddy 저널에서 기록을 읽을 수 없습니다. 이 SSH 계정에 저널 읽기 권한을 주세요.")
        return "Caddy", SUDO + ("exec $S env SYSTEMD_COLORS=0 journalctl -u caddy -o cat -a --no-pager "
                                "-n 2000 -f"), parser
    raise TerminalError("이 서버에서 Nginx, Apache, Caddy의 접속 기록을 찾지 못했습니다.")


def set_state(project_id, revision, url, message, kind=None, scope=None):
    with database() as db:
        db.execute("""UPDATE projects SET traffic_message = ?, traffic_kind = COALESCE(?, traffic_kind),
                   traffic_scope = COALESCE(?, traffic_scope)
                   WHERE id = ? AND probe_revision = ? AND COALESCE(backend_url, url) = ? AND traffic_enabled = 1""",
                   (message, kind, scope, project_id, revision, url))


def save(project_id, revision, url, events):
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        project = db.execute("""SELECT traffic_since FROM projects
                             WHERE id = ? AND probe_revision = ? AND COALESCE(backend_url, url) = ?
                             AND traffic_enabled = 1""", (project_id, revision, url)).fetchone()
        if project:
            record_events(db, project_id, [event for event in events if event[1] >= project["traffic_since"]])


async def check_source(project_id, owner_id, url):
    """연결 버튼을 눌렀을 때 접속과 웹 서버 확인을 한 번 해 본다."""
    connection = await connect(project_id, owner_id)
    try:
        return (await find_source(connection, url))[0]
    finally:
        connection.close()


async def follow(project_id, owner_id, url, revision):
    connection = await connect(project_id, owner_id)
    try:
        kind, command, parser = await find_source(connection, url)
        # 터미널을 할당하면 연결이 끊길 때 서버의 tail 프로세스도 함께 종료된다.
        process = await connection.create_process(command, term_type="dumb", stderr=asyncssh.DEVNULL,
                                                  encoding="utf-8", errors="replace")
        await asyncio.to_thread(set_state, project_id, revision, url, None, kind, parser.scope)
        events = deque(maxlen=5000)

        async def read():
            rest = ""
            while chunk := await process.stdout.read(65536):
                *lines, rest = (rest + chunk).split("\n")
                rest = rest[-65536:]
                events.extend(event for line in lines if (event := parser(line)))

        async def flush():
            checked = time.monotonic()
            await asyncio.sleep(1)
            while True:
                batch = [events.popleft() for _ in range(len(events))]
                await asyncio.to_thread(save, project_id, revision, url, batch)
                if kind == "Caddy" and time.monotonic() - checked > CADDY_CHECK_INTERVAL:
                    checked = time.monotonic()
                    await enable_caddy_logs(connection, parser.host)  # Caddy가 재시작되면 다시 켠다.
                await asyncio.sleep(FLUSH_INTERVAL)

        tasks = [asyncio.create_task(read()), asyncio.create_task(flush())]
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
    finally:
        connection.close()


async def keep_following(project_id, owner_id, url, revision):
    delay = 5
    while True:
        started = time.monotonic()
        message = "서버 연결이 끊어져 다시 연결하는 중입니다."
        try:
            await follow(project_id, owner_id, url, revision)
        except KeyNotInstalled:
            message, delay = "서버에 다시 로그인해야 합니다.", 300
        except TerminalError as error:
            message = str(error)
        except (OSError, asyncssh.Error, asyncio.TimeoutError):
            pass
        except Exception:
            LOGGER.exception("Traffic source failed")
        if time.monotonic() - started > 60:
            delay = 5
        with contextlib.suppress(Exception):
            await asyncio.to_thread(set_state, project_id, revision, url, message)
        await asyncio.sleep(delay)
        delay = min(delay * 2, 300)


def enabled_sources():
    with database() as db:
        rows = db.execute("""
            SELECT id, owner_id, COALESCE(backend_url, url) AS url, probe_revision, ssh_host, ssh_user, ssh_port,
                   traffic_enabled_at FROM projects
            WHERE traffic_enabled = 1 AND ssh_host IS NOT NULL ORDER BY created_at
        """)
        ssh_sources = (tuple(row) for row in rows if not vercel_hostname(row["url"]))
        return list(islice(ssh_sources, MAX_SOURCES))


async def run_traffic():
    tasks = {}
    try:
        while True:
            try:
                wanted = set(await asyncio.to_thread(enabled_sources))
                for source in [item for item in tasks if item not in wanted]:
                    tasks.pop(source).cancel()
                for source in wanted - tasks.keys():
                    tasks[source] = asyncio.create_task(keep_following(*source[:4]))
            except Exception:
                LOGGER.exception("Traffic sync failed")
            await asyncio.sleep(2)
    finally:
        for task in tasks.values():
            task.cancel()
        await asyncio.gather(*tasks.values(), return_exceptions=True)
