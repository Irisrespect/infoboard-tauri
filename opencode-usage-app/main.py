#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""OpenCode Go 用量本地桥（InfoBoard 插件 `opencode-usage` 的伴随程序）

为什么需要它
────────────
InfoBoard 的插件跑在 WebView 里，`tauri.conf.json` 的 CSP `connect-src` 只放行了
少数域名 + 一个本机端口（`http://127.0.0.1:17831`，内置 MusicPlayer 桥用的同一个），
所以插件**发不出**对 opencode.ai 的请求。于是把"发请求"这一步交给这个伴随程序：

    插件 ──POST/GET http://127.0.0.1:17831/opencode/usage──▶ 本程序 ──https──▶ opencode.ai

本程序由宿主 `companion_launch` 用 `pythonw` 拉起（无控制台窗口、detached）。

多 Key
──────
一个供应商可以有多个 Key，每个 Key 各自查、各自缓存、各自出结果：

    POST /opencode/usage
    {"accounts":[{"id":"a1","name":"主号","key":"oc_sk_…"}, …], "refresh":false}

→ {"ok":true,"accounts":[{"id":"a1","ok":true,"usage":{…},"source":"api"}, …]}

`key` 为空的账户 = "自动检测"：按 环境变量 → opencode CLI 的 auth.json 找 Key。
没有任何账户时也走这条兜底路径，所以"装完不用配置"依然成立。

上游（官方文档 https://opencode.ai/docs/console/go/ 的「用量」一节）
────────────────────────────────────────────────────────────────────
GET https://opencode.ai/inference/go/v1/usage
    Authorization: Bearer <OpenCode API Key>
→ {"usage":{"rolling":{status,percent,resetsAt},"weekly":{…},"monthly":{…}}}

Key 从哪来（按优先级）
──────────────────────
1. 请求里带上的 `key`（用户在信息卡的二级设置页里填的，只存本机 localStorage）
2. 环境变量 `OPENCODE_GO_API_KEY` / `OPENCODE_API_KEY`
3. opencode CLI 自己的凭据文件（`opencode auth login` 写的那个）：
   `$XDG_DATA_HOME/opencode/auth.json`、`~/.local/share/opencode/auth.json`、
   `%LOCALAPPDATA%\\opencode\\auth.json`、`%APPDATA%\\opencode\\auth.json`
   形状：`{ "<provider id>": { "type": "api", "key": "…" } }`，
   provider 可能是 `opencode-go`（新版）或 `opencode`（旧版）

本程序只绑定 127.0.0.1，日志里不写 Key，也不把 Key 回传给前端。
"""

from __future__ import annotations

import json
import os
import re
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# ─── 常量 ───

DEFAULT_PORT = 17831          # 与应用 CSP connect-src 里放行的端口一致，别改
UPSTREAM = "https://opencode.ai/inference/go/v1/usage"
UA = "infoboard-opencode-usage/1.1 (+https://opencode.ai/docs/console/go)"
VERSION = "1.1.0"

CACHE_TTL = 60.0              # 上游结果缓存秒数（插件默认 60s 轮询一次）
IDLE_EXIT_SECONDS = 1800.0    # 连续这么久没请求就自己退出，不留常驻进程
UPSTREAM_TIMEOUT = 20.0
MAX_ACCOUNTS = 8              # 一次最多查几个 Key（防手滑粘贴一堆）
MAX_BODY_BYTES = 64 * 1024

# provider 优先顺序：新版 opencode 用 `opencode-go`，旧版是 `opencode`
PROVIDER_PREFERENCE = (
    "opencode-go",
    "opencode_go",
    "opencodego",
    "opencode",
    "opencode-zen",
    "opencode-zen-go",
)

# 浏览器侧 Origin 白名单：只回给应用自己的 WebView（插件在 tauri.localhost 里跑）
ORIGIN_ALLOW = re.compile(
    r"^(https?://(tauri\.localhost|localhost|127\.0\.0\.1)(:\d+)?|tauri://localhost)$",
    re.IGNORECASE,
)

# 用量里的三项限额
METERS = ("rolling", "weekly", "monthly")


# ─── 日志 ───


def _log_dir() -> str:
    base = os.environ.get("APPDATA") or os.path.expanduser("~")
    return os.path.join(base, "com.infoboard.tauri", "opencode-usage")


_LOG_LOCK = threading.Lock()


def log(message: str) -> None:
    """写日志文件（pythonw 下没有 stdout，print 会炸，所以只认文件）"""
    try:
        os.makedirs(_log_dir(), exist_ok=True)
        path = os.path.join(_log_dir(), "helper.log")
        if os.path.exists(path) and os.path.getsize(path) > 256 * 1024:
            os.replace(path, path + ".1")
        line = "%s %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), message)
        with _LOG_LOCK, open(path, "a", encoding="utf-8") as fh:
            fh.write(line)
    except Exception:
        pass


# ─── Key 解析（自动检测路径） ───


def auth_json_paths() -> list[str]:
    paths = []
    xdg = os.environ.get("XDG_DATA_HOME")
    if xdg:
        paths.append(os.path.join(xdg, "opencode", "auth.json"))
    home = os.path.expanduser("~")
    paths.append(os.path.join(home, ".local", "share", "opencode", "auth.json"))
    local = os.environ.get("LOCALAPPDATA")
    if local:
        paths.append(os.path.join(local, "opencode", "auth.json"))
    roaming = os.environ.get("APPDATA")
    if roaming:
        paths.append(os.path.join(roaming, "opencode", "auth.json"))
    paths.append(os.path.join(home, ".config", "opencode", "auth.json"))
    # 去重但保序
    seen = set()
    out = []
    for p in paths:
        key = os.path.normcase(os.path.abspath(p))
        if key not in seen:
            seen.add(key)
            out.append(p)
    return out


def _pick_entry(data: dict, preferred: str | None) -> tuple[str, str] | None:
    """从 auth.json 里挑一个能用的凭据：返回 (provider, key)"""
    if not isinstance(data, dict):
        return None
    order = list(PROVIDER_PREFERENCE)
    if preferred:
        order = [preferred] + [p for p in order if p != preferred]

    def extract(node) -> str | None:
        if not isinstance(node, dict):
            return None
        for field in ("key", "apiKey", "api_key", "access", "token"):
            value = node.get(field)
            if isinstance(value, str) and value.strip():
                return value.strip()
        return None

    for provider in order:
        for name, node in data.items():
            if name.lower() != provider:
                continue
            key = extract(node)
            if key:
                return name, key

    # 兜底：任何形如 opencode* 的条目
    for name, node in data.items():
        if name.lower().startswith("opencode"):
            key = extract(node)
            if key:
                return name, key
    return None


def detect_key() -> tuple[str | None, str]:
    """自动检测：环境变量 → opencode CLI 的 auth.json。返回 (key, 来源说明)"""
    for env_name in ("OPENCODE_GO_API_KEY", "OPENCODE_API_KEY"):
        value = os.environ.get(env_name)
        if value and value.strip():
            return value.strip(), "环境变量 %s" % env_name

    for path in auth_json_paths():
        try:
            with open(path, "r", encoding="utf-8-sig") as fh:
                data = json.load(fh)
        except Exception:
            continue
        picked = _pick_entry(data, None)
        if picked:
            provider, key = picked
            label = os.path.basename(os.path.dirname(path)) or "opencode"
            return key, "opencode 凭据（%s: %s）" % (label, provider)
    return None, "未找到"


def mask(key: str | None) -> str:
    if not key:
        return "(空)"
    if len(key) <= 10:
        return key[:2] + "***"
    return "%s…%s" % (key[:6], key[-4:])


# ─── 上游请求 ───


def upstream_url() -> str:
    # 只为自测/自建反代留的口子；默认就是官方端点
    override = os.environ.get("INFOBOARD_OPENCODE_USAGE_UPSTREAM")
    return override.strip() if override and override.strip() else UPSTREAM


def normalize_usage(raw: dict) -> dict:
    """把上游返回收敛成界面要的形状（缺字段不炸，percent 夹到 0..100）"""
    node = raw.get("usage") if isinstance(raw.get("usage"), dict) else raw
    out: dict[str, dict] = {}
    for meter in METERS:
        item = node.get(meter) if isinstance(node, dict) else None
        if not isinstance(item, dict):
            out[meter] = None
            continue
        percent = item.get("percent")
        try:
            percent = max(0, min(100, int(round(float(percent)))))
        except (TypeError, ValueError):
            percent = None
        status = item.get("status")
        out[meter] = {
            "status": (status if isinstance(status, str) and status else "ok"),
            "percent": percent,
            "resetsAt": item.get("resetsAt") if isinstance(item.get("resetsAt"), str) else None,
        }
    return out


def fetch_usage(key: str) -> dict:
    """请求用量端点；成功返回 {"ok": True, "raw": <parsed json>}"""
    url = upstream_url()
    request = urllib.request.Request(
        url,
        method="GET",
        headers={
            "Authorization": "Bearer %s" % key,
            "Accept": "application/json",
            "User-Agent": UA,
            "x-opencode-session": "infoboard-%d" % (os.getpid() & 0xFFFF),
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=UPSTREAM_TIMEOUT) as response:
            body = response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        body = ""
        try:
            body = exc.read().decode("utf-8", "replace")
        except Exception:
            pass
        detail = ""
        try:
            parsed = json.loads(body)
            err = parsed.get("error")
            if isinstance(err, dict):
                detail = str(err.get("message") or err.get("type") or "")
            elif isinstance(err, str):
                detail = err
            elif isinstance(parsed.get("message"), str):
                detail = parsed["message"]
        except Exception:
            detail = body.strip()[:200]

        if exc.code == 401:
            return {
                "ok": False,
                "code": "unauthorized",
                "error": "Key 无效或已失效（HTTP 401）%s" % ("：" + detail if detail else ""),
            }
        if exc.code == 403:
            return {
                "ok": False,
                "code": "forbidden",
                "error": "这个 Key 没有 OpenCode Go 权限（HTTP 403）%s" % ("：" + detail if detail else ""),
            }
        return {
            "ok": False,
            "code": "http_%d" % exc.code,
            "error": "上游返回 HTTP %d%s" % (exc.code, "：" + detail if detail else ""),
        }
    except urllib.error.URLError as exc:
        return {
            "ok": False,
            "code": "network",
            "error": "连不上 opencode.ai：%s" % (exc.reason,),
        }
    except socket.timeout:
        return {"ok": False, "code": "network", "error": "上游超时（%ds）" % int(UPSTREAM_TIMEOUT)}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "code": "network", "error": "请求失败：%s" % (exc,)}

    try:
        parsed = json.loads(body)
    except Exception:
        preview = body.strip()[:200] if isinstance(body, str) else ""
        return {
            "ok": False,
            "code": "bad_response",
            "error": "上游不是合法 JSON：%s" % preview,
        }
    return {"ok": True, "raw": parsed}


# ─── 缓存（每个 Key 一份） ───


_CACHE: dict[str, dict] = {}
_CACHE_LOCK = threading.Lock()


def cache_get(fingerprint: str, max_age: float) -> tuple[dict, float] | None:
    with _CACHE_LOCK:
        item = _CACHE.get(fingerprint)
        if not item:
            return None
        age = time.time() - item["at"]
        if max_age > 0 and age > max_age:
            return None
        return item["payload"], age


def cache_put(fingerprint: str, payload: dict) -> None:
    with _CACHE_LOCK:
        _CACHE[fingerprint] = {"payload": payload, "at": time.time()}


def cache_clear() -> None:
    with _CACHE_LOCK:
        _CACHE.clear()


LAST_REQUEST = [time.time()]


# ─── 查询 ───


def now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"


def query_account(account: dict, force: bool, max_age: float) -> dict:
    """查一个账户。返回 {id,name,ok,usage?,error?,code?,keySource,source,fetchedAt}"""
    account_id = str(account.get("id") or "auto")
    name = str(account.get("name") or "").strip()
    raw_key = account.get("key")
    key_in = raw_key.strip() if isinstance(raw_key, str) else ""

    if key_in:
        key, key_source = key_in, "本卡填写"
    else:
        key, key_source = detect_key()
        if not name:
            name = "自动检测"

    base = {"id": account_id, "name": name, "keySource": key_source}
    if not key:
        return {
            **base,
            "ok": False,
            "code": "no_key",
            "error": "没有可用的 Key",
            "hint": "在「Key 与设置」里加一个 OpenCode Go 个人 API Key，"
            "或先在本机跑 `opencode auth login` 选 OpenCode Go。",
            "fetchedAt": now_iso(),
        }

    fingerprint = "%s|%s" % (key[-8:], upstream_url())
    if not force:
        cached = cache_get(fingerprint, max_age)
        if cached:
            payload, age = cached
            return {**base, **payload, "source": "cache", "age": round(age, 1)}

    result = fetch_usage(key)
    fetched_at = now_iso()
    if not result.get("ok"):
        payload = {
            "ok": False,
            "code": result.get("code", "error"),
            "error": result.get("error", "未知错误"),
            "keySource": "%s（%s）" % (key_source, mask(key)),
            "fetchedAt": fetched_at,
        }
        # 失败也缓存一小会儿，避免用户狂点刷新把上游打爆
        cache_put(fingerprint, payload)
        return {**base, **payload}

    payload = {
        "ok": True,
        "usage": normalize_usage(result["raw"]),
        "fetchedAt": fetched_at,
        "source": "api",
    }
    cache_put(fingerprint, payload)
    return {**base, **payload}


def query_accounts(accounts: list[dict], force: bool, max_age: float) -> dict:
    """批量查（并行，最多 MAX_ACCOUNTS 个）。空列表 = 只查自动检测那一个。"""
    if not accounts:
        accounts = [{"id": "auto", "name": "自动检测", "key": ""}]

    workers = min(MAX_ACCOUNTS, max(1, len(accounts)))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        results = list(pool.map(lambda acc: query_account(acc, force, max_age), accounts))

    return {
        "ok": any(item.get("ok") for item in results),
        "accounts": results,
        "version": VERSION,
        "upstream": upstream_url(),
        "fetchedAt": now_iso(),
    }


# ─── HTTP 服务 ───


class Handler(BaseHTTPRequestHandler):
    server_version = "InfoBoardOpenCodeUsage/%s" % VERSION
    sys_version = ""

    # 不把请求行写进 stderr（查询串里可能带 Key）
    def log_message(self, fmt, *args):  # noqa: A003
        try:
            log("http %s %s" % (self.command, self.path.split("?")[0]))
        except Exception:
            pass

    # ── CORS ──

    def _origin(self) -> str:
        return self.headers.get("Origin") or ""

    def _origin_ok(self) -> bool:
        origin = self._origin()
        # 没有 Origin = 本机脚本/curl/插件之外的调用方，不算跨域
        return (not origin) or bool(ORIGIN_ALLOW.match(origin))

    def _cors(self) -> dict[str, str]:
        origin = self._origin()
        headers = {
            "Cache-Control": "no-store",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
            "Access-Control-Allow-Private-Network": "true",
            "Vary": "Origin",
        }
        if origin and ORIGIN_ALLOW.match(origin):
            headers["Access-Control-Allow-Origin"] = origin
        return headers

    def _send_json(self, payload: dict, code: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        for name, value in self._cors().items():
            self.send_header(name, value)
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def do_OPTIONS(self):  # noqa: N802
        self.send_response(204)
        for name, value in self._cors().items():
            self.send_header(name, value)
        self.send_header("Content-Length", "0")
        self.end_headers()

    # ── GET ──

    def do_GET(self):  # noqa: N802
        LAST_REQUEST[0] = time.time()
        parsed = urllib.parse.urlparse(self.path)
        route = parsed.path.rstrip("/") or "/"
        params = urllib.parse.parse_qs(parsed.query)

        if route in ("/opencode/health", "/health"):
            self._send_json(
                {
                    "ok": True,
                    "app": "infoboard-opencode-usage",
                    "version": VERSION,
                    "port": self.server.server_address[1],
                    "python": sys.version.split()[0],
                    "maxAccounts": MAX_ACCOUNTS,
                }
            )
            return

        if route in ("/opencode/usage", "/usage"):
            # 单账户快查（自测 / 命令行用）：带上 key 就用它，否则自动检测
            query_key = (params.get("key") or [None])[0]
            force = (params.get("refresh") or [""])[0] in ("1", "true", "yes")
            max_age = self._float_param(params, CACHE_TTL)
            if force:
                cache_clear()
            result = query_account({"id": "auto", "name": "", "key": query_key or ""}, force, max_age)
            payload = {**result, "version": VERSION, "upstream": upstream_url()}
            self._send_json(payload)
            return

        if route in ("/opencode/debug", "/debug"):
            detected, detected_source = detect_key()
            self._send_json(
                {
                    "ok": True,
                    "version": VERSION,
                    "upstream": upstream_url(),
                    "python": sys.version.split()[0],
                    "executable": sys.executable,
                    "authFiles": [
                        {"path": path, "exists": os.path.exists(path)} for path in auth_json_paths()
                    ],
                    "detectedKey": mask(detected),
                    "detectedSource": detected_source,
                    "env": {
                        "OPENCODE_GO_API_KEY": bool(os.environ.get("OPENCODE_GO_API_KEY")),
                        "OPENCODE_API_KEY": bool(os.environ.get("OPENCODE_API_KEY")),
                    },
                    "cachedAccounts": len(_CACHE),
                }
            )
            return

        self._send_json(
            {
                "ok": False,
                "code": "not_found",
                "error": "未知路径 %s（可用：/opencode/health、/opencode/usage、/opencode/debug）" % route,
            },
            404,
        )

    # ── POST（多 Key 批量查询） ──

    def do_POST(self):  # noqa: N802
        LAST_REQUEST[0] = time.time()
        parsed = urllib.parse.urlparse(self.path)
        route = parsed.path.rstrip("/") or "/"

        # 只回给白名单 Origin：跨站页面虽然能发请求，但别让它们白拿用量
        if not self._origin_ok():
            self._send_json({"ok": False, "code": "forbidden", "error": "Origin 不被允许"}, 403)
            return
        # 强制 application/json：这样跨站的 text/plain 简单请求也带不进来
        content_type = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if content_type != "application/json":
            self._send_json(
                {"ok": False, "code": "unsupported_media_type", "error": "需要 Content-Type: application/json"},
                415,
            )
            return

        if route not in ("/opencode/usage", "/usage"):
            self._send_json({"ok": False, "code": "not_found", "error": "未知路径 %s" % route}, 404)
            return

        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY_BYTES:
            self._send_json({"ok": False, "code": "bad_request", "error": "请求体为空或过大"}, 400)
            return

        try:
            body = json.loads(self.rfile.read(length).decode("utf-8", "replace"))
        except Exception as exc:  # noqa: BLE001
            self._send_json({"ok": False, "code": "bad_request", "error": "请求体不是合法 JSON：%s" % exc}, 400)
            return

        raw_accounts = body.get("accounts") if isinstance(body, dict) else None
        accounts = [item for item in raw_accounts if isinstance(item, dict)] if isinstance(raw_accounts, list) else []
        if len(accounts) > MAX_ACCOUNTS:
            self._send_json(
                {
                    "ok": False,
                    "code": "too_many_accounts",
                    "error": "一次最多查 %d 个 Key" % MAX_ACCOUNTS,
                },
                400,
            )
            return

        force = bool(body.get("refresh")) if isinstance(body, dict) else False
        try:
            max_age = float(body.get("maxAge")) if isinstance(body, dict) and body.get("maxAge") is not None else CACHE_TTL
        except (TypeError, ValueError):
            max_age = CACHE_TTL
        if force:
            cache_clear()

        try:
            payload = query_accounts(accounts, force, max_age)
        except Exception as exc:  # noqa: BLE001
            log("批量查询异常: %r" % (exc,))
            payload = {"ok": False, "code": "internal", "error": str(exc), "accounts": []}
        self._send_json(payload)

    # ── 小工具 ──

    @staticmethod
    def _float_param(params: dict, fallback: float) -> float:
        try:
            return float((params.get("maxAge") or [str(fallback)])[0])
        except ValueError:
            return fallback


class Server(ThreadingHTTPServer):
    daemon_threads = True
    # Windows 上 `SO_REUSEADDR` 会让**两个进程绑同一个端口都"成功"**，于是会出现
    # 两个 helper 抢同一批请求（实测过：第二次启动也打出了"已启动"）。
    # 所以 NT 下关掉它，靠 bind 失败 + 下面那次探活来判断"是不是已经在跑"。
    allow_reuse_address = os.name != "nt"


def port_busy_is_us(port: int) -> bool:
    """端口已经有人监听：是不是我们自己（上一轮起的 helper）"""
    try:
        with urllib.request.urlopen(
            "http://127.0.0.1:%d/opencode/health" % port, timeout=1.5
        ) as response:
            body = json.loads(response.read().decode("utf-8", "replace"))
        return isinstance(body, dict) and body.get("app") == "infoboard-opencode-usage"
    except Exception:
        return False


def watchdog(server: Server, idle_seconds: float) -> None:
    while True:
        time.sleep(30)
        if time.time() - LAST_REQUEST[0] > idle_seconds:
            log("空闲 %ds，退出" % int(idle_seconds))
            server.shutdown()
            return


def main(argv: list[str]) -> int:
    port = DEFAULT_PORT
    for i, arg in enumerate(argv):
        if arg in ("--port", "-p") and i + 1 < len(argv):
            try:
                port = int(argv[i + 1])
            except ValueError:
                pass
        elif arg in ("--once",):
            # 一次性模式：查一轮（自动检测的 Key）就打印结果退出，自测/排查用
            payload = query_accounts([], True, 0)
            sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
            return 0 if payload.get("ok") else 1
        elif arg in ("--debug",):
            detected, source = detect_key()
            sys.stdout.write(
                json.dumps(
                    {
                        "version": VERSION,
                        "upstream": upstream_url(),
                        "authFiles": [
                            {"path": p, "exists": os.path.exists(p)} for p in auth_json_paths()
                        ],
                        "detectedKey": mask(detected),
                        "detectedSource": source,
                    },
                    ensure_ascii=False,
                    indent=2,
                )
                + "\n"
            )
            return 0

    # 幂等启动：插件在"没 ping 通"时才会拉我们，但两次刷新贴得很近时仍可能各拉一次。
    # 先探一下这个端口上是不是已经有同款服务，是就安静退出（别报错，也别起第二个进程）。
    if port_busy_is_us(port):
        log("端口 %d 上已有同款服务，直接退出（幂等启动）" % port)
        return 0

    try:
        server = Server(("127.0.0.1", port), Handler)
    except OSError as exc:
        # 抢跑（两个实例几乎同时启动）时这里也可能失败：再探一次，是同类就谢幕
        time.sleep(0.3)
        if port_busy_is_us(port):
            log("端口 %d 上已有同款服务，直接退出（幂等启动）" % port)
            return 0
        log("绑定 127.0.0.1:%d 失败：%s（可能被 MusicPlayer 之类占用）" % (port, exc))
        return 2

    LAST_REQUEST[0] = time.time()
    threading.Thread(target=watchdog, args=(server, IDLE_EXIT_SECONDS), daemon=True).start()
    log("已启动 v%s，监听 127.0.0.1:%d，上游 %s" % (VERSION, port, upstream_url()))
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        try:
            server.server_close()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    # pythonw 下 sys.stdout/stderr 是 None，底层库或错误回显可能碰到它
    for stream in ("stdout", "stderr"):
        if getattr(sys, stream, None) is None:
            try:
                setattr(sys, stream, open(os.devnull, "w", encoding="utf-8"))
            except Exception:
                pass
    sys.exit(main(sys.argv[1:]))
