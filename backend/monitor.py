import asyncio
import http.client
import ipaddress
import logging
import os
import socket
import ssl
import time
from urllib.parse import quote, urlsplit

from .storage import database

LOGGER = logging.getLogger(__name__)
TLS = ssl.create_default_context()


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


def probe(url):
    started = time.monotonic()
    code = None
    message = None
    try:
        target = urlsplit(url)
        host = target.hostname.encode("idna").decode()
        port = target.port or (443 if target.scheme == "https" else 80)
        addresses = resolve_addresses(host, port)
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
                "User-Agent": "VOMP Uptime/0.1", "Accept": "*/*", "Connection": "close",
            })
            with connection.getresponse() as response:
                code = response.status
        finally:
            connection.close()
    except PermissionError as exc:
        return "blocked", None, None, str(exc)
    except (OSError, http.client.HTTPException, ValueError):
        message = "서버 연결 또는 응답 확인에 실패했습니다."
    elapsed = round((time.monotonic() - started) * 1000)
    status = "up" if code is not None and 200 <= code < 400 else "down"
    return status, code, elapsed if code is not None else None, message


def claim_due():
    now = int(time.time())
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        projects = db.execute("""
            SELECT id, url FROM projects WHERE next_check <= ? ORDER BY next_check LIMIT 8
        """, (now,)).fetchall()
        db.executemany("UPDATE projects SET next_check = ? WHERE id = ?",
                       [(now + 90, project["id"]) for project in projects])
    return projects


def record_probe(project_id, result):
    status, code, duration, message = result
    now = int(time.time())
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        project = db.execute("SELECT interval_seconds, status FROM projects WHERE id = ?",
                             (project_id,)).fetchone()
        if project is None:
            return
        db.execute("""
            UPDATE projects SET status = ?, http_code = ?, response_ms = ?, check_message = ?,
                last_checked = ?, next_check = ? WHERE id = ?
        """, (status, code, duration, message, now, now + project["interval_seconds"], project_id))
        if status == "down":
            db.execute("INSERT OR IGNORE INTO incidents(project_id, started_at) VALUES (?, ?)",
                       (project_id, now))
        elif status == "up":
            db.execute("""
                UPDATE incidents SET resolved_at = ? WHERE project_id = ? AND resolved_at IS NULL
            """, (now, project_id))


async def check_project(project):
    result = await asyncio.to_thread(probe, project["url"])
    await asyncio.to_thread(record_probe, project["id"], result)


async def run_monitor():
    while True:
        try:
            jobs = await asyncio.to_thread(claim_due)
            if jobs:
                await asyncio.gather(*(check_project(project) for project in jobs))
        except Exception:
            LOGGER.exception("Project check failed")
        await asyncio.sleep(1)
