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
from itertools import islice
from urllib.parse import urlsplit

import asyncssh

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
        if not isinstance(proxy, dict):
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
    def __init__(self, host=None):
        self.host = host
        self.repeats = Counter()

    def __call__(self, line):
        line = ANSI.sub("", line).strip()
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
            if self.host and request["host"].rsplit(":", 1)[0].lower() != self.host:
                return None
            return float(item["ts"]), request["method"], request["uri"], int(item["status"]), round(
                float(item["duration"]) * 1000, 2)
        return float(item["time"]), item["method"], item["route"], int(item["status"]), round(
            float(item["duration_seconds"]) * 1000, 2)

    @staticmethod
    def combined_line(line):
        match = COMBINED.match(line)
        if not match:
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


async def enable_caddy_logs(connection):
    """Caddy는 기본으로 접근 기록을 남기지 않는다. 설정 파일은 두고 실행 중인 설정에서만 켠다."""
    servers = await caddy_config(connection, "apps/http/servers")
    if not isinstance(servers, dict):
        return None
    for name, server in servers.items():
        if server.get("logs") is None and re.fullmatch(r"[\w.-]+", name):
            await run(connection, "curl -fsS -m 4 -X POST -H 'Content-Type: application/json' -d '{}' "
                      + shlex.quote(f"{CADDY_API}apps/http/servers/{name}/logs"))
    return servers


def hosts_in(value):
    if isinstance(value, dict):
        found = {host.lower() for host in value.get("host", []) if isinstance(host, str)} \
            if isinstance(value.get("host"), list) else set()
        return found.union(*(hosts_in(item) for item in value.values()))
    if isinstance(value, list):
        return set().union(*(hosts_in(item) for item in value))
    return set()


async def find_source(connection, url):
    """(이름, 기록을 이어 읽는 명령, 해석기)를 돌려준다."""
    host = (urlsplit(url).hostname or "").lower()
    running = await run(connection, "ps -e -o comm= 2>/dev/null || ps ax -o comm=")
    names = {line.strip().rsplit("/", 1)[-1] for line in running.splitlines()}
    if names & {"nginx", "apache2", "httpd"}:
        listed = await run(connection, SUDO + f"$S sh -c {shlex.quote(f'ls -1 {LOG_FILES} 2>/dev/null; true')}")
        files = [line.strip() for line in listed.splitlines() if line.strip().startswith("/")]
        # 이 사이트 전용 기록 파일이 있으면 그 파일만 읽는다.
        files = [file for file in files if host and host in file.lower()] or files
        if files:
            label = "Nginx" if "nginx" in names else "Apache"
            return label, SUDO + f"exec $S tail -q -n 2000 -F {' '.join(map(shlex.quote, files[:20]))}", Parser()

    servers = await enable_caddy_logs(connection)
    if servers is not None:
        parser = Parser(host if host in hosts_in(servers) else None)
        logs = await caddy_config(connection, "logging/logs") or {}
        files = [item["writer"]["filename"] for item in logs.values()
                 if any("http.log.access" in name for name in item.get("include", []))
                 and item.get("writer", {}).get("output") == "file"]
        if files:
            return "Caddy", SUDO + f"exec $S tail -q -n 2000 -F {' '.join(map(shlex.quote, files[:20]))}", parser
        return "Caddy", SUDO + ("exec $S env SYSTEMD_COLORS=0 journalctl -u caddy -o cat -a --no-pager "
                                "-n 2000 -f"), parser
    raise TerminalError("이 서버에서 Nginx, Apache, Caddy의 접속 기록을 찾지 못했습니다.")


def set_state(project_id, message, kind=None):
    with database() as db:
        db.execute("UPDATE projects SET traffic_message = ?, traffic_kind = COALESCE(?, traffic_kind) "
                   "WHERE id = ? AND traffic_enabled = 1",
                   (message, kind, project_id))


def save(project_id, events):
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        if db.execute("SELECT 1 FROM projects WHERE id = ? AND traffic_enabled = 1", (project_id,)).fetchone():
            record_events(db, project_id, events)


async def check_source(project_id, owner_id, url):
    """연결 버튼을 눌렀을 때 접속과 웹 서버 확인을 한 번 해 본다."""
    connection = await connect(project_id, owner_id)
    try:
        return (await find_source(connection, url))[0]
    finally:
        connection.close()


async def follow(project_id, owner_id, url):
    connection = await connect(project_id, owner_id)
    try:
        kind, command, parser = await find_source(connection, url)
        # 터미널을 할당하면 연결이 끊길 때 서버의 tail 프로세스도 함께 종료된다.
        process = await connection.create_process(command, term_type="dumb", stderr=asyncssh.DEVNULL,
                                                  encoding="utf-8", errors="replace")
        await asyncio.to_thread(set_state, project_id, None, kind)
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
                await asyncio.to_thread(save, project_id, batch)
                if kind == "Caddy" and time.monotonic() - checked > CADDY_CHECK_INTERVAL:
                    checked = time.monotonic()
                    await enable_caddy_logs(connection)  # Caddy가 재시작되면 다시 켠다.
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


async def keep_following(project_id, owner_id, url):
    delay = 5
    while True:
        started = time.monotonic()
        message = "서버 연결이 끊어져 다시 연결하는 중입니다."
        try:
            await follow(project_id, owner_id, url)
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
            await asyncio.to_thread(set_state, project_id, message)
        await asyncio.sleep(delay)
        delay = min(delay * 2, 300)


def enabled_sources():
    with database() as db:
        rows = db.execute("""
            SELECT id, owner_id, url, ssh_host, ssh_user, ssh_port, traffic_enabled_at FROM projects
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
                    tasks[source] = asyncio.create_task(keep_following(*source[:3]))
            except Exception:
                LOGGER.exception("Traffic sync failed")
            await asyncio.sleep(2)
    finally:
        for task in tasks.values():
            task.cancel()
        await asyncio.gather(*tasks.values(), return_exceptions=True)
