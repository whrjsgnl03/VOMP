"""VOMP JSON Lines 수집기. 표준 입력의 요청 기록을 배치로 전송한다."""

import json
import os
import queue
import sys
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

INTERVAL = 10
END_OF_INPUT = object()


class RejectRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def read_events(events):
    for line in sys.stdin:
        try:
            record = json.loads(line)
            event = {
                "id": str(record["id"]),
                "occurred_at": int(float(record["time"])),
                "method": record["method"],
                "route": record["route"].split("?", 1)[0],
                "status": int(record["status"]),
                "duration_ms": round(float(record["duration_seconds"]) * 1000, 2),
            }
            # 유효하지 않은 요청 한 건 때문에 다른 기록의 전송이 막히지 않게 한다.
            if (
                not 100 <= event["status"] <= 599
                or not 0 <= event["duration_ms"] <= 3_600_000
                or not 0 < len(event["id"]) <= 120
                or not 2 <= len(event["method"]) <= 12
                or not event["method"].isascii() or not event["method"].isupper()
                or not event["method"].isalpha()
                or not event["route"].startswith("/") or len(event["route"]) > 300
                or "\n" in event["route"] or "\r" in event["route"]
                or any(not (char.isascii() and (char.isalnum() or char in "_.:-")) for char in event["id"])
            ):
                raise ValueError("Invalid access record")
            events.put(event)
        except (ValueError, TypeError, KeyError, AttributeError, OverflowError):
            print("형식이 올바르지 않은 접근 로그 한 건을 건너뛰었습니다.", file=sys.stderr)
    events.put(END_OF_INPUT)


def send_batch(opener, endpoint, key, batch):
    now = time.time()
    valid = [event for event in batch if now - 7 * 86400 <= event["occurred_at"] <= now + 60]
    if len(valid) != len(batch):
        print("시간 범위를 벗어난 접근 로그를 보내지 않았습니다.", file=sys.stderr)
    request = Request(endpoint, data=json.dumps({"events": valid}).encode(), method="POST", headers={
        "Content-Type": "application/json",
        "Authorization": "Bearer " + key,
    })
    with opener.open(request, timeout=8) as response:
        response.read(1024)


def main():
    endpoint = os.getenv("VOMP_COLLECTOR_URL", "")
    key = os.getenv("VOMP_COLLECTOR_KEY", "")
    target = urlsplit(endpoint)
    local = target.hostname in {"localhost", "127.0.0.1", "::1"}
    if not key or not target.hostname or not (
        target.scheme == "https" or (local and target.scheme == "http")
    ):
        sys.exit("VOMP_COLLECTOR_KEY와 수집 URL을 설정하세요. 로컬 외 주소는 HTTPS를 사용하세요.")

    opener = build_opener(RejectRedirect)
    events = queue.Queue(maxsize=1000)
    threading.Thread(target=read_events, args=(events,), daemon=True).start()
    batch = []
    ended = False
    deadline = time.monotonic()
    while not ended or batch:
        while not ended and len(batch) < 250 and time.monotonic() < deadline:
            try:
                item = events.get(timeout=max(0, deadline - time.monotonic()))
            except queue.Empty:
                break
            if item is END_OF_INPUT:
                ended = True
            else:
                batch.append(item)

        try:
            send_batch(opener, endpoint, key, batch)
        except HTTPError as error:
            if error.code < 500 and error.code not in (408, 425, 429):
                sys.exit(f"VOMP 수집 API 응답 HTTP {error.code}. 주소, 키와 입력 형식을 확인하세요.")
            print(f"VOMP 수집 API 응답 HTTP {error.code}. 재시도합니다.", file=sys.stderr)
            time.sleep(INTERVAL)
        except (URLError, TimeoutError):
            print("수집 API 연결에 실패했습니다. 재시도합니다.", file=sys.stderr)
            time.sleep(INTERVAL)
        else:
            batch.clear()
            deadline = time.monotonic() + INTERVAL


if __name__ == "__main__":
    main()
