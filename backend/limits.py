"""요청 횟수와 크기 제한. 워커가 한 개이므로 메모리에서 센다."""
import os
import secrets
import time

from fastapi import HTTPException
from fastapi.responses import JSONResponse

MAX_PROJECTS = 20
MAX_BODY = 64 * 1024
MAX_INGEST_BODY = 1024 * 1024
MAX_KEYS = 20000
hits = {}


def allow(key, limit, window):
    """고정 구간에서 limit번까지 허용한다. 넘으면 기다릴 시간(초)을, 아니면 0을 돌려준다."""
    now = time.monotonic()
    if len(hits) >= MAX_KEYS:
        for name in [name for name, entry in hits.items() if entry[1] <= now]:
            del hits[name]
        if len(hits) >= MAX_KEYS and key not in hits:
            return window
    count, until = hits.get(key, (0, 0))
    if until <= now:
        count, until = 0, now + window
    hits[key] = (count + 1, until)
    return 0 if count < limit else int(until - now) + 1


def too_many(wait):
    return HTTPException(429, "요청이 너무 많습니다. 잠시 뒤 다시 시도하세요.", headers={"Retry-After": str(wait)})


def check(key, limit, window):
    if wait := allow(key, limit, window):
        raise too_many(wait)


def client_ip(request):
    """방문자 주소. Vercel 프록시가 비밀값과 함께 보낸 주소만 믿는다."""
    secret = os.getenv("VOMP_PROXY_SECRET", "")
    sent = request.headers.get("x-vomp-proxy", "")
    if secret and secrets.compare_digest(sent.encode(), secret.encode()):
        forwarded = request.headers.get("x-vomp-client", "").strip()[:64]
        if forwarded:
            return forwarded
    return request.client.host if request.client else "unknown"


def reject(request):
    """DB를 읽기 전에 걸러낼 요청이면 응답을 돌려준다."""
    path, ip = request.scope["path"], client_ip(request)
    ingest = path.startswith("/api/ingest/")
    write = request.method not in ("GET", "HEAD", "OPTIONS")
    wait = allow(("all", ip), 600, 60)
    if not wait and write and not ingest:
        wait = allow(("write", ip), 60, 60)
    if wait:
        return JSONResponse({"detail": "요청이 너무 많습니다. 잠시 뒤 다시 시도하세요."}, 429,
                            headers={"Retry-After": str(wait)})
    if write:
        length = request.headers.get("content-length")
        # 방문 수집과 Vercel 로그는 본문을 읽으면서 크기를 직접 확인한다.
        streamed = path == "/api/page-view" or (ingest and path.endswith("/vercel"))
        if length is None and "transfer-encoding" in request.headers and not streamed:
            return JSONResponse({"detail": "요청 크기를 확인할 수 없습니다."}, 411)
        if length and (not length.isdigit() or int(length) > (MAX_INGEST_BODY if ingest else MAX_BODY)):
            return JSONResponse({"detail": "요청이 너무 큽니다."}, 413)
    return None
