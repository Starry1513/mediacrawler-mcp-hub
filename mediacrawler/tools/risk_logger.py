# -*- coding: utf-8 -*-
"""Lightweight risk & request-budget event logger shared with ReachHub.

Appends one JSON object per line to ~/.agent-reach/risk_events.jsonl so
ReachHub (and any other local dashboard) can display real-time 24h risk
badges next to each platform without making extra network probes.
"""

from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

PLATFORM_ALIAS = {
    "xhs": "xiaohongshu",
    "bili": "bilibili",
    "dy": "douyin",
    "ks": "kuaishou",
    "wb": "weibo",
    "tieba": "tieba",
    "zhihu": "zhihu",
}


def _risk_log_path() -> Path:
    custom = os.environ.get("MEDIA_HUB_RISK_LOG") or os.environ.get("AGENT_REACH_RISK_LOG")
    if custom:
        return Path(custom).expanduser()
    return Path.home() / ".agent-reach" / "risk_events.jsonl"


def normalize_platform(platform: str) -> str:
    key = (platform or "").strip().lower()
    return PLATFORM_ALIAS.get(key, key)


def classify_error(err: BaseException) -> tuple[str, str]:
    """Return (event_type, code) inferred from an exception."""
    msg = f"{type(err).__name__}: {err}".lower()

    if any(k in msg for k in ("captcha", "verify", "slider", "滑块", "验证码", "人机")):
        return "captcha", "CAPTCHA"
    if any(k in msg for k in ("461", "412", "429", "rate_limit", "rate limit", "too many requests", "频繁", "限流", "风控")):
        for code in ("429", "412", "461"):
            if code in msg:
                return "rate_limited", f"HTTP_{code}"
        return "rate_limited", "RATE_LIMITED"
    if any(k in msg for k in ("401", "unauthorized", "login", "cookie", "未登录", "登录失效", "need_login")):
        return "auth_expired", "NEED_LOGIN"
    if "403" in msg or "forbidden" in msg:
        return "rate_limited", "HTTP_403"
    return "upstream_broken", type(err).__name__


def log_risk_event(
    platform: str,
    event: str,
    requests: int = 0,
    code: str = "",
    detail: str = "",
    source: str = "mediacrawler",
) -> None:
    """Append a single risk event record; never raises to avoid breaking crawls."""
    try:
        log_path = _risk_log_path()
        log_path.parent.mkdir(parents=True, exist_ok=True)
        record = {
            "ts": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "platform": normalize_platform(platform),
            "source": source,
            "event": event,
            "requests": max(0, int(requests)),
            "code": code,
            "detail": (detail or "")[:240],
        }
        with log_path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(record, ensure_ascii=False) + "\n")
    except Exception:
        pass


def estimate_crawl_requests(
    max_notes: int,
    enable_comments: bool,
    max_comments_per_note: int,
) -> int:
    """Rough conservative estimate of API requests for a single MediaCrawler run."""
    base = max(1, int(max_notes or 1))
    if enable_comments:
        # Roughly 1 detail + 1-2 comment pages per note
        per_note = 2 + max(0, int(max_comments_per_note or 0) // 10)
    else:
        per_note = 1
    return base * per_note + 2


def log_crawl_success(
    platform: str,
    crawler_type: str,
    max_notes: int,
    enable_comments: bool,
    max_comments_per_note: int,
) -> None:
    est = estimate_crawl_requests(max_notes, enable_comments, max_comments_per_note)
    detail = f"{crawler_type} max_notes={max_notes} comments={enable_comments}"
    log_risk_event(
        platform=platform,
        event="crawl_ok",
        requests=est,
        code="OK",
        detail=detail,
    )


def log_crawl_exception(platform: str, err: BaseException, crawler_type: str = "") -> None:
    event, code = classify_error(err)
    detail = f"{crawler_type}: {type(err).__name__}: {err}" if crawler_type else f"{type(err).__name__}: {err}"
    log_risk_event(
        platform=platform,
        event=event,
        requests=1,
        code=code,
        detail=detail,
    )
