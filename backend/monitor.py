import asyncio
import http.client
import ipaddress
import logging
import os
import socket
import ssl
import time
from urllib.parse import quote, urlsplit

from .limits import MAX_PROJECTS
from .storage import database

LOGGER = logging.getLogger(__name__)
TLS = ssl.create_default_context()
PROBE_AGENT = "VOMP Uptime/0.1"


def resolve_addresses(host, port):
    addresses = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    explicitly_allowed = {
        item.strip().lower()
        for item in os.environ.get("VOMP_PRIVATE_TARGETS", "").split(",")
        if item.strip()
    }
    authority = f"[{host}]:{port}" if ":" in host else f"{host}:{port}"
    for address in addresses:
        ip = ipaddress.ip_address(address[4][0])
        effective_ip = getattr(ip, "ipv4_mapped", None) or ip
        if authority.lower() not in explicitly_allowed and (
            not effective_ip.is_global or effective_ip.is_multicast
        ):
            raise PermissionError("이 주소는 서버의 모니터링 허용 범위 밖입니다.")
    return list(dict.fromkeys(address[4][0] for address in addresses))


def probe(url, discovery=None):
    started = time.monotonic()
    code = None
    message = None
    try:
        target = urlsplit(url)
        host = target.hostname.encode("idna").decode()
        port = target.port or (443 if target.scheme == "https" else 80)
        if discovery is not None:
            discovery["kind"] = host_kind(host)
        addresses = resolve_addresses(host, port)
        if discovery is not None:
            discovery["addresses"] = addresses
        path = quote(target.path or "/", safe="/%:@!$&'()*+,;=-._~")
        if target.query:
            path += "?" + quote(target.query, safe="/?%:@!$&'()*+,;=-._~")
        tls = target.scheme == "https"
        connection_type = http.client.HTTPSConnection if tls else http.client.HTTPConnection
        deadline = time.monotonic() + 5

        def connect_to_resolved_address(_address, _timeout, _source_address):
            for address in addresses:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                try:
                    return socket.create_connection((address, port), timeout=min(2, remaining))
                except OSError:
                    continue
            raise TimeoutError("Connection failed")

        options = {"context": TLS} if tls else {}
        connection = connection_type(host, port, timeout=5, **options)
        # 연결에 사용할 IP를 고정하고 TLS 인증서 검증에는 원래 호스트명을 쓴다.
        connection._create_connection = connect_to_resolved_address
        try:
            connection.request("GET", path, headers={
                "User-Agent": PROBE_AGENT, "Accept": "*/*", "Connection": "close",
            })
            with connection.getresponse() as response:
                code = response.status
                if discovery is not None:
                    discovery["kind"] = host_kind(host, response.headers)
                    discovery["responded"] = True
        finally:
            connection.close()
    except PermissionError as exc:
        return "blocked", None, None, str(exc)
    except (OSError, http.client.HTTPException, ValueError):
        message = "서버 연결 또는 응답 확인에 실패했습니다."
    elapsed = round((time.monotonic() - started) * 1000)
    status = "up" if code is not None and 200 <= code < 400 else "down"
    return status, code, elapsed if code is not None else None, message


def host_kind(host, headers=None):
    host = host.lower().rstrip(".")
    headers = headers or {}
    server = headers.get("Server", "").lower()
    if (host.endswith((".vercel.app", ".netlify.app")) or headers.get("X-Vercel-Id")
            or headers.get("X-Nf-Request-Id") or server in ("vercel", "netlify")):
        return "hosted"
    if (host.endswith((".pages.dev", ".workers.dev", ".cloudfront.net", ".cdn.cloudflare.net"))
            or headers.get("CF-Ray") or headers.get("X-Amz-Cf-Id") or server == "cloudflare"):
        return "cdn"
    return "server"


def record_discovery(db, project, discovery, now):
    addresses = discovery.get("addresses", [])
    kind = discovery.get("kind")
    if not addresses and kind != "hosted":
        kind = project["traffic_discovery"] if project["traffic_discovery"] in ("hosted", "cdn") else "unavailable"
    elif not discovery.get("responded") and project["traffic_discovery"] in ("hosted", "cdn"):
        kind = project["traffic_discovery"]
    address = addresses[0] if addresses and kind == "server" else None
    project_id = project["id"]
    db.execute("UPDATE projects SET traffic_discovery = ?, traffic_address = ? WHERE id = ?",
               (kind, address, project_id))
    # 백엔드 주소를 따로 등록한 프로젝트는 사이트 주소로 서버를 고르지 않는다.
    if kind != "server" or project["traffic_enabled"] or not project["traffic_auto"] or project["backend_url"]:
        return
    reuse_server(db, project, urlsplit(project["url"]).hostname, addresses, now)


def reuse_server(db, project, host, addresses, now):
    """실제 접속에 성공해 호스트 키를 저장한 같은 회원의 서버만 재사용한다."""
    project_id = project["id"]
    host = host.rstrip(".").lower()
    donors = db.execute("""
        SELECT ssh_host, ssh_user, ssh_port, private_key, public_key, host_key, verified_ip, project_id
        FROM ssh_terminals JOIN projects ON projects.id = project_id
        WHERE owner_id = ? AND host_key IS NOT NULL AND ssh_host IS NOT NULL AND ssh_user IS NOT NULL
        ORDER BY verified_ip IS NULL, created_at DESC, project_id
    """, (project["owner_id"],)).fetchall()
    candidates = {}
    for donor in donors:
        target = donor["ssh_host"].rstrip(".").lower()
        if project["ssh_host"] and (donor["ssh_host"], donor["ssh_user"], donor["ssh_port"]) != (
            project["ssh_host"], project["ssh_user"], project["ssh_port"]
        ):
            continue
        if target == host or target in addresses or donor["verified_ip"] in addresses:
            # 프로젝트마다 VOMP 키가 달라도 같은 서버다. 키 접속에 성공한 프로젝트의 키를 먼저 쓴다.
            candidates.setdefault((donor["host_key"], donor["ssh_user"], donor["ssh_port"]), donor)
    if len(candidates) != 1:
        return False
    donor = next(iter(candidates.values()))
    pinned = db.execute("SELECT host_key FROM ssh_terminals WHERE project_id = ?", (project_id,)).fetchone()
    if pinned and pinned["host_key"] not in (None, donor["host_key"]):
        return False
    db.execute("""
        INSERT INTO ssh_terminals (project_id, private_key, public_key, host_key, verified_ip)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET
            private_key = excluded.private_key, public_key = excluded.public_key,
            host_key = excluded.host_key, verified_ip = excluded.verified_ip
    """, (project_id, donor["private_key"], donor["public_key"], donor["host_key"], donor["verified_ip"]))
    db.execute("""
        UPDATE projects SET ssh_host = ?, ssh_user = ?, ssh_port = ?,
            traffic_enabled = 1, traffic_enabled_at = ?, traffic_message = NULL
        WHERE id = ?
    """, (donor["ssh_host"], donor["ssh_user"], donor["ssh_port"], now, project_id))
    return True


def claim_due():
    now = int(time.time())
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        projects = db.execute("""
            SELECT id, url, probe_revision FROM projects WHERE next_check <= ? AND (
                SELECT COUNT(*) FROM projects AS older WHERE older.owner_id = projects.owner_id
                    AND (older.created_at, older.id) < (projects.created_at, projects.id)
            ) < ? ORDER BY next_check LIMIT 8
        """, (now, MAX_PROJECTS)).fetchall()
        db.executemany("UPDATE projects SET next_check = ? WHERE id = ?",
                       [(now + 90, project["id"]) for project in projects])
    return projects


def record_probe(project_id, result, revision=0, discovery=None):
    status, code, duration, message = result
    now = int(time.time())
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        project = db.execute("SELECT * FROM projects WHERE id = ?",
                             (project_id,)).fetchone()
        if project is None or project["probe_revision"] != revision:
            return
        db.execute("""
            UPDATE projects SET status = ?, http_code = ?, response_ms = ?, check_message = ?,
                last_checked = ?, next_check = ? WHERE id = ?
        """, (status, code, duration, message, now, now + project["interval_seconds"], project_id))
        if discovery is not None:
            record_discovery(db, project, discovery, now)
        if status == "down":
            db.execute("INSERT OR IGNORE INTO incidents(project_id, started_at) VALUES (?, ?)",
                       (project_id, now))
        elif status == "up":
            db.execute("""
                UPDATE incidents SET resolved_at = ? WHERE project_id = ? AND resolved_at IS NULL
            """, (now, project_id))


async def check_project(project):
    discovery = {}
    result = await asyncio.to_thread(probe, project["url"], discovery)
    await asyncio.to_thread(record_probe, project["id"], result, project["probe_revision"], discovery)


async def run_monitor():
    while True:
        try:
            jobs = await asyncio.to_thread(claim_due)
            if jobs:
                await asyncio.gather(*(check_project(project) for project in jobs))
        except Exception:
            LOGGER.exception("Project check failed")
        await asyncio.sleep(1)
