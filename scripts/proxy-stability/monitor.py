#!/usr/bin/env python3
"""ShadowEdge upstream proxy stability and throughput monitor.

Default chain:
    this host -> local HTTP proxy (127.0.0.1:7897) -> upstream proxy -> Internet

Only Python's standard library is required.
"""

from __future__ import annotations

import argparse
import base64
import collections
import datetime as dt
import http.client
import ipaddress
import json
import math
import os
import pathlib
import re
import signal
import socket
import ssl
import statistics
import subprocess
import sys
import time
import urllib.parse
from dataclasses import dataclass
from typing import Dict, Iterable, List, Optional, Tuple


VERSION = "1.0.0"
TRACE_URL = "https://www.cloudflare.com/cdn-cgi/trace"
SPEED_URL = "https://speed.cloudflare.com/__down?bytes=1000000"
USER_AGENT = "proxy-stability-monitor/1.0"
SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
DEFAULT_OUTPUT_ROOT = REPO_ROOT / "data" / "proxy-stability"
DEFAULT_CONFIG_CANDIDATES = (
    REPO_ROOT / "data" / "proxy-stability" / "proxy-monitor.env",
    SCRIPT_DIR / ".env",
    pathlib.Path.home() / ".config" / "shadowedge" / "proxy-monitor.env",
)


class ProbeError(Exception):
    def __init__(
        self,
        kind: str,
        message: str,
        *,
        stage: Optional[str] = None,
        status: Optional[int] = None,
    ) -> None:
        super().__init__(message)
        self.kind = kind
        self.message = message
        self.stage = stage
        self.status = status


@dataclass
class ProxyConfig:
    scheme: str
    host: str
    port: int
    username: Optional[str] = None
    password: Optional[str] = None

    def safe_url(self) -> str:
        return f"{self.scheme}://{self.host}:{self.port}"


def now_iso() -> str:
    return dt.datetime.now().astimezone().isoformat(timespec="seconds")


def load_dotenv(path: pathlib.Path) -> None:
    """Load a small KEY=VALUE env file without overriding existing env vars."""
    if not path.exists():
        return
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        if key and key not in os.environ:
            os.environ[key] = value


def parse_proxy(value: str, default_scheme: str = "http") -> ProxyConfig:
    value = value.strip()
    if "://" not in value:
        value = f"{default_scheme}://{value}"
    parsed = urllib.parse.urlsplit(value)
    scheme = parsed.scheme.lower()
    if scheme == "socks5h":
        scheme = "socks5"
    if scheme not in ("http", "https", "socks5"):
        raise ValueError(f"unsupported proxy scheme: {parsed.scheme}")
    if scheme == "https":
        # HTTPS proxies are intentionally not supported for the proxy connection
        # itself; local Clash-style mixed endpoints are normally plain HTTP.
        raise ValueError("https:// proxy endpoints are not supported; use http:// or socks5://")
    if not parsed.hostname or parsed.port is None:
        raise ValueError(f"proxy must include host and port: {value}")
    username = urllib.parse.unquote(parsed.username) if parsed.username is not None else None
    password = urllib.parse.unquote(parsed.password) if parsed.password is not None else None
    return ProxyConfig(scheme, parsed.hostname, parsed.port, username, password)


def detect_local_proxy() -> str:
    for key in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"):
        if os.environ.get(key):
            return os.environ[key]

    if sys.platform == "darwin":
        try:
            text = subprocess.check_output(["scutil", "--proxy"], text=True, timeout=5)
            values: Dict[str, str] = {}
            for line in text.splitlines():
                match = re.match(r"\s*([A-Za-z0-9]+)\s*:\s*(.*)", line)
                if match:
                    values[match.group(1)] = match.group(2).strip()
            if values.get("HTTPEnable") == "1" and values.get("HTTPProxy") and values.get("HTTPPort"):
                return f"http://{values['HTTPProxy']}:{values['HTTPPort']}"
            if values.get("SOCKSEnable") == "1" and values.get("SOCKSProxy") and values.get("SOCKSPort"):
                return f"socks5://{values['SOCKSProxy']}:{values['SOCKSPort']}"
        except (OSError, subprocess.SubprocessError):
            pass

    # Common Clash Verge mixed port on this machine.
    return "http://127.0.0.1:7897"


def recv_exact(sock: socket.socket, size: int, *, stage: str) -> bytes:
    data = bytearray()
    while len(data) < size:
        chunk = sock.recv(size - len(data))
        if not chunk:
            raise ProbeError(
                f"{stage}_closed",
                f"connection closed while reading {stage} proxy response",
                stage=stage,
            )
        data.extend(chunk)
    return bytes(data)


def read_http_headers(sock: socket.socket, *, stage: str) -> Tuple[int, str]:
    data = bytearray()
    while b"\r\n\r\n" not in data:
        # One-byte reads prevent consuming bytes belonging to the subsequent
        # TLS handshake. Proxy CONNECT headers are small, so this is fine.
        chunk = sock.recv(1)
        if not chunk:
            raise ProbeError(
                f"{stage}_closed_before_response",
                f"{stage} proxy closed the connection before sending a complete response",
                stage=stage,
            )
        data.extend(chunk)
        if len(data) > 32768:
            raise ProbeError(f"{stage}_bad_response", f"{stage} proxy response headers too large", stage=stage)
    text = bytes(data).decode("iso-8859-1", errors="replace")
    first = text.split("\r\n", 1)[0]
    match = re.match(r"HTTP/\d(?:\.\d)?\s+(\d{3})(?:\s+(.*))?", first)
    if not match:
        raise ProbeError(f"{stage}_bad_response", f"invalid {stage} proxy status line: {first}", stage=stage)
    return int(match.group(1)), first


def http_connect(
    sock: socket.socket,
    target_host: str,
    target_port: int,
    proxy: ProxyConfig,
    *,
    stage: str,
) -> None:
    lines = [
        f"CONNECT {target_host}:{target_port} HTTP/1.1",
        f"Host: {target_host}:{target_port}",
        f"User-Agent: {USER_AGENT}",
        "Proxy-Connection: Keep-Alive",
    ]
    if proxy.username is not None:
        raw = f"{proxy.username}:{proxy.password or ''}".encode("utf-8")
        token = base64.b64encode(raw).decode("ascii")
        lines.append(f"Proxy-Authorization: Basic {token}")
    request = "\r\n".join(lines) + "\r\n\r\n"
    sock.sendall(request.encode("utf-8"))
    status, first_line = read_http_headers(sock, stage=stage)
    if status != 200:
        if stage == "upstream" and status in (407, 414):
            kind = "upstream_auth_or_whitelist"
        elif status == 407:
            kind = f"{stage}_auth_required"
        else:
            kind = f"{stage}_connect_http_{status}"
        raise ProbeError(
            kind,
            f"{stage} CONNECT failed: {first_line}",
            stage=stage,
            status=status,
        )


def socks5_connect(
    sock: socket.socket,
    target_host: str,
    target_port: int,
    proxy: ProxyConfig,
    *,
    stage: str,
) -> None:
    methods = b"\x00\x02" if proxy.username is not None else b"\x00"
    sock.sendall(b"\x05" + bytes([len(methods)]) + methods)
    version, method = recv_exact(sock, 2, stage=stage)
    if version != 5:
        raise ProbeError(f"{stage}_bad_socks5", f"invalid SOCKS5 version: {version}", stage=stage)
    if method == 0xFF:
        raise ProbeError(f"{stage}_no_socks_auth_method", f"{stage} SOCKS5 offered no acceptable auth method", stage=stage)
    if method == 2:
        if proxy.username is None:
            raise ProbeError(f"{stage}_auth_required", f"{stage} SOCKS5 requires username/password", stage=stage)
        username = proxy.username.encode("utf-8")
        password = (proxy.password or "").encode("utf-8")
        if len(username) > 255 or len(password) > 255:
            raise ProbeError(f"{stage}_bad_credentials", "SOCKS5 credentials exceed 255 bytes", stage=stage)
        sock.sendall(b"\x01" + bytes([len(username)]) + username + bytes([len(password)]) + password)
        auth_version, auth_status = recv_exact(sock, 2, stage=stage)
        if auth_version != 1 or auth_status != 0:
            raise ProbeError(
                f"{stage}_auth_or_whitelist",
                f"{stage} SOCKS5 authentication rejected (status={auth_status})",
                stage=stage,
            )
    elif method != 0:
        raise ProbeError(f"{stage}_bad_socks_auth_method", f"unsupported SOCKS5 auth method: {method}", stage=stage)

    try:
        address = ipaddress.ip_address(target_host)
        if address.version == 4:
            atyp = b"\x01"
            addr = address.packed
        else:
            atyp = b"\x04"
            addr = address.packed
    except ValueError:
        host_bytes = target_host.encode("idna")
        if len(host_bytes) > 255:
            raise ProbeError(f"{stage}_bad_target", "target hostname too long", stage=stage)
        atyp = b"\x03"
        addr = bytes([len(host_bytes)]) + host_bytes

    sock.sendall(b"\x05\x01\x00" + atyp + addr + target_port.to_bytes(2, "big"))
    header = recv_exact(sock, 4, stage=stage)
    if header[0] != 5:
        raise ProbeError(f"{stage}_bad_socks5", f"invalid SOCKS5 reply version: {header[0]}", stage=stage)
    reply = header[1]
    reserved = header[2]
    address_type = header[3]
    if reserved != 0:
        raise ProbeError(f"{stage}_bad_socks5", "invalid SOCKS5 reserved byte", stage=stage)
    if address_type == 1:
        recv_exact(sock, 4, stage=stage)
    elif address_type == 4:
        recv_exact(sock, 16, stage=stage)
    elif address_type == 3:
        length = recv_exact(sock, 1, stage=stage)[0]
        recv_exact(sock, length, stage=stage)
    else:
        raise ProbeError(f"{stage}_bad_socks5", f"invalid SOCKS5 address type: {address_type}", stage=stage)
    recv_exact(sock, 2, stage=stage)
    if reply != 0:
        kind = f"{stage}_socks_reply_{reply}"
        if reply == 2:
            kind = f"{stage}_connection_not_allowed"
        raise ProbeError(kind, f"{stage} SOCKS5 CONNECT failed with reply code {reply}", stage=stage)


def open_chain_socket(
    local: ProxyConfig,
    upstream: ProxyConfig,
    target_host: str,
    target_port: int,
    timeout: float,
    timings: Dict[str, float],
) -> socket.socket:
    started = time.perf_counter()
    stage = "local"
    sock: Optional[socket.socket] = None
    try:
        sock = socket.create_connection((local.host, local.port), timeout=timeout)
        sock.settimeout(timeout)
        if local.scheme == "http":
            http_connect(sock, upstream.host, upstream.port, local, stage="local")
        else:
            socks5_connect(sock, upstream.host, upstream.port, local.username, local.password, stage="local")
        timings["local_ms"] = round((time.perf_counter() - started) * 1000, 2)

        stage = "upstream"
        started = time.perf_counter()
        if upstream.scheme == "http":
            http_connect(sock, target_host, target_port, upstream, stage="upstream")
        else:
            socks5_connect(sock, target_host, target_port, upstream, stage="upstream")
        timings["upstream_ms"] = round((time.perf_counter() - started) * 1000, 2)
        return sock
    except Exception:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass
        raise


def failure_record(
    *,
    kind: str,
    message: str,
    url: str,
    started_wall: str,
    elapsed_s: float,
    timings: Dict[str, float],
    preflight: bool,
    status: Optional[int] = None,
) -> Dict[str, object]:
    record: Dict[str, object] = {
        "timestamp": started_wall,
        "kind": "speed" if "speed.cloudflare.com" in url else "health",
        "url": url,
        "ok": False,
        "error_kind": kind,
        "error": message,
        "http_status": status,
        "elapsed_s": round(elapsed_s, 3),
        "timings_ms": timings,
        "preflight": preflight,
    }
    return record


def probe_once(
    local: ProxyConfig,
    upstream: ProxyConfig,
    url: str,
    timeout: float,
    *,
    preflight: bool = False,
    expected_download_bytes: int = 0,
) -> Dict[str, object]:
    parsed = urllib.parse.urlsplit(url)
    host = parsed.hostname or ""
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    if parsed.scheme != "https":
        raise ValueError("only https test URLs are supported")
    path = parsed.path or "/"
    if parsed.query:
        path += "?" + parsed.query

    wall_started = now_iso()
    monotonic_started = time.perf_counter()
    timings: Dict[str, float] = {}
    sock: Optional[socket.socket] = None
    tls_sock: Optional[ssl.SSLSocket] = None
    connection: Optional[http.client.HTTPSConnection] = None
    stage = "local"

    try:
        sock = open_chain_socket(local, upstream, host, port, timeout, timings)
        stage = "tls"
        started = time.perf_counter()
        context = ssl.create_default_context()
        tls_sock = context.wrap_socket(sock, server_hostname=host)
        sock = None  # Owned by tls_sock now.
        tls_sock.settimeout(timeout)
        timings["tls_ms"] = round((time.perf_counter() - started) * 1000, 2)

        stage = "http"
        connection = http.client.HTTPSConnection(host, port, timeout=timeout)
        connection.sock = tls_sock
        tls_sock = None  # Owned by connection now.
        request_path = path
        headers = {
            "Host": host,
            "User-Agent": USER_AGENT,
            "Accept": "*/*",
            "Accept-Encoding": "identity",
            "Connection": "close",
        }
        started = time.perf_counter()
        connection.request("GET", request_path, headers=headers)
        response = connection.getresponse()
        timings["ttfb_ms"] = round((time.perf_counter() - started) * 1000, 2)
        status = response.status

        body_started = time.perf_counter()
        try:
            body = response.read()
        except http.client.IncompleteRead as exc:
            body = exc.partial
            raise ProbeError(
                "http_incomplete_body",
                f"response ended early after {len(body)} bytes",
                stage="http",
                status=status,
            )
        body_seconds = time.perf_counter() - body_started
        timings["body_ms"] = round(body_seconds * 1000, 2)

        if status != 200:
            raise ProbeError(
                f"http_status_{status}",
                f"unexpected HTTP status {status}",
                stage="http",
                status=status,
            )

        record: Dict[str, object] = {
            "timestamp": wall_started,
            "kind": "speed" if expected_download_bytes else "health",
            "url": url,
            "ok": True,
            "http_status": status,
            "elapsed_s": round(time.perf_counter() - monotonic_started, 3),
            "timings_ms": timings,
            "preflight": preflight,
        }
        timings["total_ms"] = round((time.perf_counter() - monotonic_started) * 1000, 2)
        record["timings_ms"] = timings

        if expected_download_bytes:
            actual_bytes = len(body)
            record["bytes"] = actual_bytes
            if actual_bytes < expected_download_bytes * 0.95:
                record["ok"] = False
                record["error_kind"] = "short_download"
                record["error"] = f"expected about {expected_download_bytes} bytes, got {actual_bytes}"
            seconds = max(body_seconds, 0.001)
            record["download_mbps"] = round(actual_bytes * 8 / seconds / 1_000_000, 3)
            record["download_MB_s"] = round(actual_bytes / seconds / 1_000_000, 3)
        else:
            text = body.decode("utf-8", errors="replace")
            trace: Dict[str, str] = {}
            for line in text.splitlines():
                if "=" in line:
                    key, value = line.split("=", 1)
                    trace[key] = value.strip()
            if not trace.get("ip"):
                raise ProbeError(
                    "invalid_trace_response",
                    "HTTP 200 response did not contain Cloudflare trace data",
                    stage="http",
                    status=status,
                )
            record["exit_ip"] = trace.get("ip")
            record["exit_country"] = trace.get("loc")
            record["cloudflare_colo"] = trace.get("colo")
            record["http_version"] = trace.get("http")
            record["tls_version"] = trace.get("tls")

        record["elapsed_s"] = round(time.perf_counter() - monotonic_started, 3)
        return record
    except ProbeError as exc:
        timings["total_ms"] = round((time.perf_counter() - monotonic_started) * 1000, 2)
        return failure_record(
            kind=exc.kind,
            message=exc.message,
            url=url,
            started_wall=wall_started,
            elapsed_s=time.perf_counter() - monotonic_started,
            timings=timings,
            preflight=preflight,
            status=exc.status,
        )
    except (socket.timeout, TimeoutError) as exc:
        kind = f"{stage}_timeout"
        message = f"timeout during {stage}: {exc}"
    except ssl.SSLError as exc:
        kind = "tls_error"
        message = f"TLS error: {exc}"
    except (ConnectionResetError, BrokenPipeError, ConnectionAbortedError) as exc:
        kind = f"{stage}_connection_reset"
        message = f"connection reset during {stage}: {exc}"
    except (OSError, http.client.HTTPException) as exc:
        kind = f"{stage}_network_error"
        message = f"{stage}: {type(exc).__name__}: {exc}"
    except Exception as exc:  # Keep the monitor alive for unexpected per-probe errors.
        kind = f"{stage}_unexpected_error"
        message = f"{stage}: {type(exc).__name__}: {exc}"

    finally:
        if connection is not None:
            try:
                connection.close()
            except Exception:
                pass
        if tls_sock is not None:
            try:
                tls_sock.close()
            except OSError:
                pass
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass

    timings["total_ms"] = round((time.perf_counter() - monotonic_started) * 1000, 2)
    return failure_record(
        kind=kind,
        message=message,
        url=url,
        started_wall=wall_started,
        elapsed_s=time.perf_counter() - monotonic_started,
        timings=timings,
        preflight=preflight,
    )


def percentile(values: Iterable[float], q: float) -> Optional[float]:
    ordered = sorted(values)
    if not ordered:
        return None
    if len(ordered) == 1:
        return ordered[0]
    position = (len(ordered) - 1) * q
    lower = math.floor(position)
    upper = math.ceil(position)
    if lower == upper:
        return ordered[lower]
    fraction = position - lower
    return ordered[lower] * (1 - fraction) + ordered[upper] * fraction


def numeric_stats(records: List[Dict[str, object]], field: str) -> Dict[str, object]:
    values = [float(r[field]) for r in records if isinstance(r.get(field), (int, float))]
    if not values:
        return {}
    result: Dict[str, object] = {
        "samples": len(values),
        "min": round(min(values), 2),
        "mean": round(statistics.fmean(values), 2),
        "p50": round(percentile(values, 0.50) or 0.0, 2),
        "p90": round(percentile(values, 0.90) or 0.0, 2),
        "p95": round(percentile(values, 0.95) or 0.0, 2),
        "p99": round(percentile(values, 0.99) or 0.0, 2),
        "max": round(max(values), 2),
    }
    if len(values) > 1:
        result["stdev"] = round(statistics.stdev(values), 2)
    return result


def elapsed_ms_stats(records: List[Dict[str, object]]) -> Dict[str, object]:
    raw = numeric_stats(records, "elapsed_s")
    if not raw:
        return {}
    return {
        key: (round(float(value) * 1000, 2) if key != "samples" else value)
        for key, value in raw.items()
    }


def max_failure_streak(records: List[Dict[str, object]]) -> int:
    maximum = 0
    current = 0
    for record in records:
        if record.get("ok"):
            current = 0
        else:
            current += 1
            maximum = max(maximum, current)
    return maximum


def build_summary(
    records: List[Dict[str, object]],
    *,
    metadata: Dict[str, object],
    started_monotonic: float,
    planned_duration_s: int,
    finished: bool,
) -> Dict[str, object]:
    health = [r for r in records if r.get("kind") == "health" and not r.get("preflight")]
    speed = [r for r in records if r.get("kind") == "speed" and not r.get("preflight")]
    health_ok = [r for r in health if r.get("ok")]
    speed_ok = [r for r in speed if r.get("ok")]

    failures = collections.Counter(str(r.get("error_kind")) for r in health if not r.get("ok"))
    speed_failures = collections.Counter(str(r.get("error_kind")) for r in speed if not r.get("ok"))
    exit_ips = collections.Counter(str(r.get("exit_ip")) for r in health_ok if r.get("exit_ip"))
    exit_countries = collections.Counter(str(r.get("exit_country")) for r in health_ok if r.get("exit_country"))
    colos = collections.Counter(str(r.get("cloudflare_colo")) for r in health_ok if r.get("cloudflare_colo"))

    exit_changes = 0
    previous_ip: Optional[str] = None
    for record in health:
        if not record.get("ok") or not record.get("exit_ip"):
            continue
        current_ip = str(record["exit_ip"])
        if previous_ip is not None and current_ip != previous_ip:
            exit_changes += 1
        previous_ip = current_ip

    buckets: Dict[int, Dict[str, int]] = {}
    bucket_size = 300
    for record in health:
        elapsed = float(record.get("elapsed_s", 0))
        # Timestamp-based bucket is better when a probe itself takes a long time.
        timestamp = str(record.get("timestamp", ""))
        try:
            timestamp_dt = dt.datetime.fromisoformat(timestamp)
            start_dt = dt.datetime.fromisoformat(str(metadata["started_at"]))
            elapsed = max(0.0, (timestamp_dt - start_dt).total_seconds())
        except (ValueError, TypeError):
            pass
        index = int(elapsed // bucket_size)
        bucket = buckets.setdefault(index, {"total": 0, "ok": 0})
        bucket["total"] += 1
        if record.get("ok"):
            bucket["ok"] += 1

    bucket_rows = []
    for index in sorted(buckets):
        total = buckets[index]["total"]
        ok = buckets[index]["ok"]
        bucket_rows.append(
            {
                "bucket": index + 1,
                "window_minutes": f"{index * 5}-{(index + 1) * 5}",
                "samples": total,
                "success": ok,
                "availability_pct": round(ok * 100.0 / total, 2) if total else None,
            }
        )

    actual_elapsed = time.perf_counter() - started_monotonic
    latency_ms_stats = elapsed_ms_stats(health_ok)
    speed_total_ms_stats = elapsed_ms_stats(speed_ok)
    summary: Dict[str, object] = {
        "metadata": {
            **metadata,
            "finished": finished,
            "ended_at": now_iso(),
            "actual_duration_s": round(actual_elapsed, 1),
            "planned_duration_s": planned_duration_s,
        },
        "health": {
            "samples": len(health),
            "success": len(health_ok),
            "failed": len(health) - len(health_ok),
            "availability_pct": round(len(health_ok) * 100.0 / len(health), 2) if health else None,
            "max_consecutive_failures": max_failure_streak(health),
            "failures_by_kind": dict(failures.most_common()),
            "latency_total_ms": latency_ms_stats,
            "by_5_minutes": bucket_rows,
        },
        "speed": {
            "samples": len(speed),
            "success": len(speed_ok),
            "failed": len(speed) - len(speed_ok),
            "success_pct": round(len(speed_ok) * 100.0 / len(speed), 2) if speed else None,
            "failures_by_kind": dict(speed_failures.most_common()),
            "download_mbps": numeric_stats(speed_ok, "download_mbps"),
            "download_MB_s": numeric_stats(speed_ok, "download_MB_s"),
            "total_ms": speed_total_ms_stats,
            "bytes_downloaded": int(sum(int(r.get("bytes", 0)) for r in speed_ok)),
        },
        "exit": {
            "unique_ips": len(exit_ips),
            "ip_counts": dict(exit_ips.most_common()),
            "country_counts": dict(exit_countries.most_common()),
            "cloudflare_colos": dict(colos.most_common()),
            "changes_between_successful_probes": exit_changes,
        },
        "preflight": [
            {
                "ok": r.get("ok"),
                "error_kind": r.get("error_kind"),
                "error": r.get("error"),
                "http_status": r.get("http_status"),
            }
            for r in records
            if r.get("preflight")
        ],
    }

    phase_stats: Dict[str, object] = {}
    for phase in ("local_ms", "upstream_ms", "tls_ms", "ttfb_ms", "body_ms"):
        values = []
        for record in health_ok:
            timings = record.get("timings_ms")
            if isinstance(timings, dict) and isinstance(timings.get(phase), (int, float)):
                values.append(float(timings[phase]))
        if values:
            phase_stats[phase] = numeric_stats([{"value": v} for v in values], "value")
    summary["health"]["phases_ms"] = phase_stats
    return summary


def fmt_number(value: object, suffix: str = "") -> str:
    if value is None or value == "":
        return "—"
    if isinstance(value, float):
        return f"{value:.2f}{suffix}"
    return f"{value}{suffix}"


def render_markdown(summary: Dict[str, object]) -> str:
    metadata = summary["metadata"]
    health = summary["health"]
    speed = summary["speed"]
    exit_info = summary["exit"]
    lines = [
        "# 代理链路稳定性与测速报告",
        "",
        f"- 目标代理：`{metadata['upstream']}`（{metadata['upstream_protocol']}）",
        f"- 本地一级代理：`{metadata['local_proxy']}`",
        f"- 开始时间：{metadata['started_at']}",
        f"- 结束时间：{metadata['ended_at']}",
        f"- 实际运行：{metadata['actual_duration_s']} 秒（计划 {metadata['planned_duration_s']} 秒）",
        f"- 测试方式：本地代理 → 目标代理 → HTTPS 测试站点；健康检查 {metadata['interval_s']} 秒一次，测速间隔 {metadata['speed_interval_s']} 秒",
        "",
        "## 结论摘要",
        "",
    ]

    availability = health.get("availability_pct")
    if health.get("samples"):
        if availability is None:
            pass
        elif float(availability) >= 99:
            lines.append(f"- 请求成功率为 **{availability}%**，从 HTTPS 请求口径看链路较稳定；仍需结合延迟和连续失败次数判断。")
        elif float(availability) >= 90:
            lines.append(f"- 请求成功率为 **{availability}%**，存在可感知的失败或波动。")
        else:
            lines.append(f"- 请求成功率仅 **{availability}%**，链路存在严重失败、阻断或认证/准入问题。")
        lines.append(f"- 最长连续失败：**{health.get('max_consecutive_failures')}** 次。")
    else:
        lines.append("- 尚无正式健康检查样本（可能停在预检阶段）。")

    latency = health.get("latency_total_ms") or {}
    if latency:
        lines.append(
            f"- 成功请求总耗时：中位数 **{fmt_number(latency.get('p50'), ' ms')}**，"
            f"P95 **{fmt_number(latency.get('p95'), ' ms')}**，最大 **{fmt_number(latency.get('max'), ' ms')}**。"
        )
    speed_stats = speed.get("download_mbps") or {}
    if speed_stats:
        lines.append(
            f"- 下载测速（Cloudflare，每次约 {metadata['download_bytes']} 字节）："
            f"中位数 **{fmt_number(speed_stats.get('p50'), ' Mbps')}**，"
            f"平均 **{fmt_number(speed_stats.get('mean'), ' Mbps')}**，"
            f"最小 **{fmt_number(speed_stats.get('min'), ' Mbps')}**，"
            f"最大 **{fmt_number(speed_stats.get('max'), ' Mbps')}**。"
        )
    if exit_info.get("unique_ips"):
        lines.append(
            f"- 成功健康检查观察到 **{exit_info['unique_ips']}** 个出口 IP，"
            f"出口变化 **{exit_info['changes_between_successful_probes']}** 次；出口国家/地区：`{exit_info.get('country_counts')}`。"
        )
    if health.get("failures_by_kind"):
        lines.append(f"- 健康检查错误分类：`{health['failures_by_kind']}`。")
    if speed.get("failures_by_kind"):
        lines.append(f"- 测速错误分类：`{speed['failures_by_kind']}`。")

    preflight = summary.get("preflight") or []
    if any(not item.get("ok") for item in preflight if isinstance(item, dict)):
        lines.extend(["", "## 预检错误", ""])
        for item in preflight:
            if not item.get("ok"):
                lines.append(f"- `{item.get('error_kind')}` HTTP={item.get('http_status')}：{item.get('error')}")

    lines.extend(
        [
            "",
            "## 健康检查",
            "",
            "| 样本 | 成功 | 失败 | 成功率 | 最长连续失败 |",
            "|---:|---:|---:|---:|---:|",
            f"| {health.get('samples', 0)} | {health.get('success', 0)} | {health.get('failed', 0)} | "
            f"{fmt_number(availability, '%')} | {health.get('max_consecutive_failures', 0)} |",
            "",
            "### 成功请求耗时（毫秒）",
            "",
            "| 指标 | min | mean | p50 | p90 | p95 | p99 | max |",
            "|---|---:|---:|---:|---:|---:|---:|---:|",
        ]
    )
    if latency:
        lines.append(
            "| 总耗时 | "
            + " | ".join(fmt_number(latency.get(key)) for key in ("min", "mean", "p50", "p90", "p95", "p99", "max"))
            + " |"
        )
    else:
        lines.append("| 总耗时 | — | — | — | — | — | — | — |")

    phases = health.get("phases_ms") or {}
    if phases:
        lines.extend(["", "### 分阶段耗时（毫秒）", "", "| 阶段 | p50 | p95 | max |", "|---|---:|---:|---:|"])
        phase_names = {
            "local_ms": "本地代理建连",
            "upstream_ms": "目标代理建连/认证",
            "tls_ms": "TLS 握手",
            "ttfb_ms": "请求到响应头",
            "body_ms": "响应体读取",
        }
        for key, label in phase_names.items():
            stats = phases.get(key) or {}
            if stats:
                lines.append(f"| {label} | {fmt_number(stats.get('p50'))} | {fmt_number(stats.get('p95'))} | {fmt_number(stats.get('max'))} |")

    buckets = health.get("by_5_minutes") or []
    if buckets:
        lines.extend(
            [
                "",
                "### 每 5 分钟成功率",
                "",
                "| 时间窗（分钟） | 样本 | 成功 | 成功率 |",
                "|---|---:|---:|---:|",
            ]
        )
        for bucket in buckets:
            lines.append(
                f"| {bucket['window_minutes']} | {bucket['samples']} | {bucket['success']} | "
                f"{fmt_number(bucket['availability_pct'], '%')} |"
            )

    lines.extend(
        [
            "",
            "## 下载测速",
            "",
            "| 样本 | 成功 | 失败 | 成功率 | 下载量 |",
            "|---:|---:|---:|---:|---:|",
            f"| {speed.get('samples', 0)} | {speed.get('success', 0)} | {speed.get('failed', 0)} | "
            f"{fmt_number(speed.get('success_pct'), '%')} | {speed.get('bytes_downloaded', 0)} bytes |",
            "",
        ]
    )
    if speed_stats:
        lines.extend(
            [
                "| 指标 | min | mean | p50 | p90 | p95 | p99 | max |",
                "|---|---:|---:|---:|---:|---:|---:|---:|",
                "| Mbps | "
                + " | ".join(fmt_number(speed_stats.get(key)) for key in ("min", "mean", "p50", "p90", "p95", "p99", "max"))
                + " |",
                "",
            ]
        )

    ip_counts = exit_info.get("ip_counts") or {}
    if ip_counts:
        lines.extend(["## 出口 IP", "", "| IP | 成功样本数 |", "|---|---:|"])
        for ip, count in ip_counts.items():
            lines.append(f"| `{ip}` | {count} |")
        lines.append("")

    lines.extend(
        [
            "## 口径说明",
            "",
            "- 成功率是完整 HTTPS 请求成功率，不等同于 ICMP ping 丢包率；代理认证失败、本地节点失败、TLS 失败和目标站点异常都会计入失败。",
            "- 总耗时包含本地代理建连、目标代理建连/认证、TLS、响应头和响应体；速度是响应体下载阶段的应用层吞吐，受本地一级代理、目标代理、测试站点及运营商共同影响。",
            "- 若出口 IP 多次变化，该代理可能是动态出口而非固定出口；若出口 IP 与 `86.53.86.101` 不同，说明该地址是代理入口，实际网站看到的是另一个出口。",
            "- 本报告不是 SLA 保证；测试目标为 Cloudflare，不同目标网站的结果可能不同。",
            "",
        ]
    )
    return "\n".join(lines)


class StopController:
    def __init__(self) -> None:
        self.requested = False
        signal.signal(signal.SIGINT, self._handle)
        signal.signal(signal.SIGTERM, self._handle)

    def _handle(self, signum: int, frame: object) -> None:
        self.requested = True


def write_reports(
    run_dir: pathlib.Path,
    records: List[Dict[str, object]],
    *,
    metadata: Dict[str, object],
    started_monotonic: float,
    duration: int,
    finished: bool,
) -> Dict[str, object]:
    summary = build_summary(
        records,
        metadata=metadata,
        started_monotonic=started_monotonic,
        planned_duration_s=duration,
        finished=finished,
    )
    (run_dir / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (run_dir / "report.md").write_text(render_markdown(summary), encoding="utf-8")
    return summary


def parse_arguments(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--duration", type=int, default=int(os.environ.get("DURATION", "3600")), help="正式测试时长，秒；0 表示只做预检/单次检查（默认 3600）")
    parser.add_argument("--interval", type=float, default=float(os.environ.get("INTERVAL", "20")), help="健康检查间隔，秒（默认 20）")
    parser.add_argument("--speed-interval", type=float, default=float(os.environ.get("SPEED_INTERVAL", "300")), help="测速间隔，秒；0 关闭（默认 300）")
    parser.add_argument("--download-bytes", type=int, default=int(os.environ.get("DOWNLOAD_BYTES", "1000000")), help="每次测速下载字节数（默认 1000000）")
    parser.add_argument("--timeout", type=float, default=float(os.environ.get("TIMEOUT", "15")), help="单次 socket/HTTP 操作超时，秒（默认 15）")
    parser.add_argument("--config", default=os.environ.get("SHADOWEDGE_PROXY_MONITOR_CONFIG"), help="额外的 KEY=VALUE 配置文件；默认查找 data/proxy-stability/proxy-monitor.env、脚本目录 .env 或 ~/.config/shadowedge/proxy-monitor.env")
    parser.add_argument("--local-proxy", default=os.environ.get("LOCAL_PROXY") or detect_local_proxy(), help="本地一级代理 URL，例如 http://127.0.0.1:7897 或 socks5://127.0.0.1:7897")
    parser.add_argument("--upstream-host", default=os.environ.get("UPSTREAM_HOST"), help="目标代理入口主机或 IP；也可用 UPSTREAM_HOST 配置")
    parser.add_argument("--upstream-port", type=int, default=int(os.environ.get("UPSTREAM_PORT", "0")), help="目标代理入口端口；也可用 UPSTREAM_PORT 配置")
    parser.add_argument("--upstream-protocol", choices=("http", "socks5"), default=os.environ.get("UPSTREAM_PROTOCOL", "http"))
    parser.add_argument("--upstream-user", default=os.environ.get("UPSTREAM_USER"))
    parser.add_argument("--upstream-password", default=os.environ.get("UPSTREAM_PASSWORD"))
    parser.add_argument("--upstream-auth", default=os.environ.get("UPSTREAM_AUTH"), help="认证串，支持 user|password 或 user:password；不会写入报告")
    parser.add_argument("--no-upstream-auth", action="store_true", help="不发送目标代理认证（适用于 IP 白名单代理）")
    parser.add_argument("--speed-now", action="store_true", help="与 --duration 0 配合时额外执行一次下载测速")
    parser.add_argument("--health-url", default=os.environ.get("HEALTH_URL", TRACE_URL))
    parser.add_argument("--speed-url", default=os.environ.get("SPEED_URL", SPEED_URL))
    parser.add_argument(
        "--output-root",
        default=os.environ.get("SHADOWEDGE_PROXY_MONITOR_OUTPUT")
        or os.environ.get("OUTPUT_ROOT")
        or str(DEFAULT_OUTPUT_ROOT),
        help="结果根目录；相对路径按 ShadowEdge 仓库根目录解析（默认 data/proxy-stability）",
    )
    parser.add_argument("--preflight-attempts", type=int, default=3, help="预检次数（默认 3）")
    parser.add_argument("--force", action="store_true", help="即使预检失败也持续运行并记录失败")
    parser.add_argument("--version", action="version", version=VERSION)
    args = parser.parse_args(argv)

    if args.duration < 0 or args.interval <= 0 or args.timeout <= 0:
        parser.error("duration must be >= 0; interval and timeout must be > 0")
    if args.speed_interval < 0 or args.download_bytes <= 0:
        parser.error("speed-interval must be >= 0 and download-bytes must be > 0")
    if not args.upstream_host:
        parser.error("missing --upstream-host or UPSTREAM_HOST")
    if not 1 <= args.upstream_port <= 65535:
        parser.error("--upstream-port or UPSTREAM_PORT must be between 1 and 65535")

    if args.no_upstream_auth:
        args.upstream_user = None
        args.upstream_password = None
    elif args.upstream_auth and not (args.upstream_user is not None and args.upstream_password is not None):
        auth = args.upstream_auth
        if "|" in auth:
            user, password = auth.split("|", 1)
        elif ":" in auth:
            user, password = auth.split(":", 1)
        else:
            user, password = auth, ""
        args.upstream_user = user
        args.upstream_password = password
    return args


def resolve_config_path(argv: Optional[List[str]]) -> Optional[pathlib.Path]:
    preliminary = argparse.ArgumentParser(add_help=False)
    preliminary.add_argument("--config", default=os.environ.get("SHADOWEDGE_PROXY_MONITOR_CONFIG"))
    known, _ = preliminary.parse_known_args(argv)
    if known.config:
        return pathlib.Path(known.config).expanduser().resolve()
    for candidate in DEFAULT_CONFIG_CANDIDATES:
        if candidate.is_file():
            return candidate
    return None


def build_speed_url(base_url: str, download_bytes: int) -> str:
    parsed = urllib.parse.urlsplit(base_url)
    query = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
    replaced = False
    updated_query = []
    for key, value in query:
        if key == "bytes":
            if not replaced:
                updated_query.append((key, str(download_bytes)))
                replaced = True
        else:
            updated_query.append((key, value))
    if not replaced:
        updated_query.append(("bytes", str(download_bytes)))
    updated_query.append(("r", str(int(time.time() * 1000))))
    return urllib.parse.urlunsplit(
        (parsed.scheme, parsed.netloc, parsed.path, urllib.parse.urlencode(updated_query), parsed.fragment)
    )


def main(argv: Optional[List[str]] = None) -> int:
    config_path = resolve_config_path(argv)
    if config_path is not None:
        load_dotenv(config_path)
    args = parse_arguments(argv)

    try:
        local = parse_proxy(args.local_proxy)
        upstream = ProxyConfig(
            scheme=args.upstream_protocol,
            host=args.upstream_host,
            port=args.upstream_port,
            username=args.upstream_user,
            password=args.upstream_password,
        )
        # Validate early without exposing credentials.
        parse_proxy(local.safe_url())
    except ValueError as exc:
        print(f"配置错误: {exc}", file=sys.stderr)
        return 2

    started_at = now_iso()
    run_stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    output_root = pathlib.Path(args.output_root).expanduser()
    if not output_root.is_absolute():
        output_root = REPO_ROOT / output_root
    run_dir = output_root.resolve() / run_stamp
    run_dir.mkdir(parents=True, exist_ok=False)
    samples_path = run_dir / "samples.jsonl"

    metadata: Dict[str, object] = {
        "project": "ShadowEdge",
        "version": VERSION,
        "started_at": started_at,
        "config_file": str(config_path) if config_path is not None else None,
        "local_proxy": local.safe_url(),
        "upstream": f"{upstream.host}:{upstream.port}",
        "upstream_protocol": upstream.scheme,
        "upstream_auth_configured": upstream.username is not None,
        "health_url": args.health_url,
        "speed_url": args.speed_url,
        "interval_s": args.interval,
        "speed_interval_s": args.speed_interval,
        "download_bytes": args.download_bytes,
        "timeout_s": args.timeout,
    }
    (run_dir / "run.json").write_text(json.dumps(metadata, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    records: List[Dict[str, object]] = []
    stop = StopController()
    started_monotonic = time.perf_counter()

    def append_record(record: Dict[str, object]) -> None:
        records.append(record)
        with samples_path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")
        if record.get("ok"):
            extra = ""
            if record.get("exit_ip"):
                extra += f" exit={record['exit_ip']} {record.get('exit_country') or ''}"
            if record.get("download_mbps") is not None:
                extra += f" speed={record['download_mbps']:.2f}Mbps bytes={record.get('bytes')}"
            print(
                f"[{dt.datetime.now().strftime('%H:%M:%S')}] {record.get('kind')} OK"
                f" total={record.get('elapsed_s')}s{extra}",
                flush=True,
            )
        else:
            print(
                f"[{dt.datetime.now().strftime('%H:%M:%S')}] {record.get('kind')} FAIL"
                f" {record.get('error_kind')}: {record.get('error')}",
                flush=True,
            )

    print(f"结果目录: {run_dir}", flush=True)
    print(f"链路: {local.safe_url()} -> {upstream.host}:{upstream.port} ({upstream.scheme})", flush=True)

    preflight_ok = False
    attempts = max(1, args.preflight_attempts)
    for attempt in range(1, attempts + 1):
        if stop.requested:
            break
        print(f"预检 {attempt}/{attempts} ...", flush=True)
        record = probe_once(local, upstream, args.health_url, args.timeout, preflight=True)
        append_record(record)
        if record.get("ok"):
            preflight_ok = True
            break
        if attempt < attempts:
            time.sleep(min(2.0, args.timeout))

    if not preflight_ok and not args.force and not stop.requested:
        summary = write_reports(
            run_dir,
            records,
            metadata=metadata,
            started_monotonic=started_monotonic,
            duration=args.duration,
            finished=False,
        )
        print("\n预检未通过，未启动一小时正式测试。", flush=True)
        print("请检查目标代理协议、账号密码/认证串，以及服务商是否要求出口 IP 白名单。", flush=True)
        print(f"报告: {run_dir / 'report.md'}", flush=True)
        failures = summary["preflight"]
        if failures:
            print(f"最后错误: {failures[-1]}", flush=True)
        return 3

    if args.duration == 0 and args.speed_now and preflight_ok and not stop.requested:
        append_record(
            probe_once(
                local,
                upstream,
                build_speed_url(args.speed_url, args.download_bytes),
                max(args.timeout, 30.0),
                expected_download_bytes=args.download_bytes,
            )
        )

    if args.duration == 0 or stop.requested:
        write_reports(
            run_dir,
            records,
            metadata=metadata,
            started_monotonic=started_monotonic,
            duration=args.duration,
            finished=True,
        )
        print(f"\n报告: {run_dir / 'report.md'}", flush=True)
        return 0 if preflight_ok else 3

    end_monotonic = started_monotonic + args.duration
    next_health = time.perf_counter()
    next_speed = time.perf_counter() if args.speed_interval > 0 else math.inf

    while not stop.requested:
        now = time.perf_counter()
        if now >= end_monotonic:
            break

        did_work = False
        if now >= next_health:
            record = probe_once(local, upstream, args.health_url, args.timeout)
            append_record(record)
            next_health = time.perf_counter() + args.interval
            did_work = True

        now = time.perf_counter()
        if not stop.requested and now < end_monotonic and now >= next_speed:
            record = probe_once(
                local,
                upstream,
                build_speed_url(args.speed_url, args.download_bytes),
                max(args.timeout, 30.0),
                expected_download_bytes=args.download_bytes,
            )
            append_record(record)
            next_speed = time.perf_counter() + args.speed_interval
            did_work = True

        write_reports(
            run_dir,
            records,
            metadata=metadata,
            started_monotonic=started_monotonic,
            duration=args.duration,
            finished=False,
        )

        now = time.perf_counter()
        if now >= end_monotonic:
            break
        candidates = [end_monotonic, next_health]
        if math.isfinite(next_speed):
            candidates.append(next_speed)
        sleep_for = max(0.05, min(candidates) - now)
        time.sleep(min(1.0, sleep_for))
        if not did_work and sleep_for <= 0.05:
            time.sleep(0.05)

    summary = write_reports(
        run_dir,
        records,
        metadata=metadata,
        started_monotonic=started_monotonic,
        duration=args.duration,
        finished=True,
    )
    print("\n测试结束。", flush=True)
    health = summary["health"]
    speed = summary["speed"]
    print(
        f"健康检查: {health['success']}/{health['samples']} 成功，"
        f"成功率 {health['availability_pct']}%，最长连续失败 {health['max_consecutive_failures']} 次。",
        flush=True,
    )
    if speed.get("download_mbps"):
        print(f"下载测速中位数: {speed['download_mbps'].get('p50')} Mbps。", flush=True)
    print(f"报告: {run_dir / 'report.md'}", flush=True)
    print(f"明细: {samples_path}", flush=True)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\n已中断。", file=sys.stderr)
        sys.exit(130)
