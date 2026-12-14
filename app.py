#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Puratya (MWS / cloud.puratya.com -> cloud.m-ws.cc) 自动续期脚本

流程:
  1. 注入登录 Cookie (__Host-mrtcloud_token JWT); 先走 /api/auth/handoff 换发新 token (30 天)
  2. 通过 /api/bots 与 /api/sites 拿全部实例 (含 shared_bots / shared_sites)
  3. 剩余时间低于阈值才续期: 离线实例先 POST /start 唤醒 -> 页面内渲染 Turnstile 拿 token
     -> POST /api/bots/<id>/renew 或 /api/sites/<id>/renew (body: {"turnstile_token": token})
  4. 续期后重新拉取列表二次核验 (剩余时间增加或 >= 167h 才算成功)
  5. 截图归档 + Telegram 图文报告 (可选); 有失败时 exit 1 让 Actions 标红

为什么不能在 Cloudflare Worker 里纯 HTTP 跑:
  续期接口服务端强制校验 Turnstile (无 token 返回 403 {"code":"captcha_required"}),
  Turnstile 需要真实浏览器环境执行挑战, Worker 里无法生成有效 token。
  因此本脚本用 SeleniumBase (undetected Chrome) 在 GitHub Actions 里运行。
"""

import os
import sys
import time
import json
import random
import base64

import requests
from seleniumbase import SB

# ---------------- 配置 ----------------
# 多账号: 分支 acc1~acc5 读取 ACC1_TOKEN~ACC5_TOKEN, main 回退到 TOKEN
BRANCH = os.environ.get("GITHUB_REF_NAME") or ""
PREFIX = BRANCH.upper() + "_" if BRANCH.startswith("acc") else ""

EMAIL = os.environ.get(f"{PREFIX}EMAIL") or os.environ.get("EMAIL") or ""
TG_CHAT_ID = os.environ.get("TG_CHAT_ID") or ""
TG_BOT_TOKEN = os.environ.get("TG_BOT_TOKEN") or ""
# 登录 cookie: __Host-mrtcloud_token (JWT), 由浏览器 F12 从 cloud.puratya.com 复制
TOKEN = (os.environ.get(f"{PREFIX}TOKEN") or os.environ.get("TOKEN")
         or os.environ.get("MWS_TOKEN") or os.environ.get("PURATYA_TOKEN") or "").strip()
# 先走 /api/auth/handoff 刷新 token (换发新 30 天有效期; 失败则继续用原 token)
REFRESH_TOKEN = os.environ.get("REFRESH_TOKEN", "true").lower() == "true"
# 剩余小时低于该值才续期 (站点每 7 天可续一次, 默认 24h 内才续)
RENEW_THRESHOLD_HOURS = float(os.environ.get("RENEW_THRESHOLD_HOURS", "24"))
# 可选代理 (socks5://127.0.0.1:1080 等), 与 Renew-Bothosting 的 setup_proxy.sh 兼容
IS_PROXY = os.environ.get("IS_PROXY", "false").lower() == "true"
PROXY_SERVER = os.environ.get("PROXY_SERVER", "").strip() or "socks5://127.0.0.1:1080"
HEADLESS = os.environ.get("HEADLESS", "false").lower() == "true"
SCREENSHOT_DIR = os.environ.get("SCREENSHOT_DIR", "./screenshots")

# 站点主域名 (会迁移, 两个域名后端通用; 优先新域名)
BASE_URL = os.environ.get("BASE_URL", "https://cloud.m-ws.cc").rstrip("/")
COOKIE_NAME = "__Host-mrtcloud_token"

if not TOKEN:
    print("ℹ️ 未配置 TOKEN (登录 Cookie __Host-mrtcloud_token), 脚本终止。")
    print("   获取方法: 浏览器登录 cloud.puratya.com, F12 -> Application -> Cookies -> 复制 __Host-mrtcloud_token 的值")
    sys.exit(1)


# ---------------- 通知 ----------------
def mask_email(email: str) -> str:
    if "@" in email:
        name, domain = email.split("@", 1)
        if len(name) > 4:
            return f"{name[:2]}****{name[-2:]}@{domain}"
        return f"{name}@{domain}"
    return email[:2] + "****" if email else ""


def send_telegram_message(message: str):
    if not TG_BOT_TOKEN or not TG_CHAT_ID:
        print("⚠️ Telegram 未配置，跳过通知")
        return
    url = f"https://api.telegram.org/bot{TG_BOT_TOKEN}/sendMessage"
    try:
        requests.post(url, json={"chat_id": TG_CHAT_ID, "text": message}, timeout=10)
        print("✅ Telegram 通知已发送")
    except Exception as e:
        print(f"❌ Telegram 发送失败: {e}")


def send_telegram_photo(path: str, caption: str = ""):
    """发图 + 说明; 无图或失败时回退纯文本"""
    if not TG_BOT_TOKEN or not TG_CHAT_ID:
        print("⚠️ Telegram 未配置，跳过通知")
        return
    if not path or not os.path.exists(path):
        send_telegram_message(caption)
        return
    url = f"https://api.telegram.org/bot{TG_BOT_TOKEN}/sendPhoto"
    try:
        with open(path, "rb") as f:
            r = requests.post(url, data={"chat_id": TG_CHAT_ID, "caption": caption[:1024]},
                              files={"photo": f}, timeout=30)
        if r.status_code == 200:
            print("✅ Telegram 图文通知已发送")
            return
        send_telegram_message(caption)
    except Exception as e:
        print(f"❌ Telegram 图文发送失败: {e}, 回退纯文本")
        send_telegram_message(caption)


def format_notification(status: str, extra: str = "", error: str = "", expiry_date: str = "") -> str:
    local_time = time.gmtime(time.time() + 8 * 3600)
    now = time.strftime("%Y-%m-%d %H:%M:%S", local_time)
    lines = [
        "☁️ Puratya (MWS) 续期通知",
        "",
        f"{status}",
    ]
    if EMAIL:
        lines.append(f"👤 登录账户: {mask_email(EMAIL)}")
    if expiry_date:
        lines.append(f"📅 到期时间: {expiry_date}")
    if extra:
        lines.append(extra)
    if error:
        lines.append(f"⚠️ 错误信息: {error}")
    lines.append(f"⏱️ 执行时间: {now}")
    return "\n".join(lines)


# ---------------- 工具 ----------------
def decode_jwt_exp(token: str):
    """返回 token 的过期 unix 时间戳, 解析失败返回 None"""
    try:
        payload = token.split(".")[1]
        payload += "=" * (-len(payload) % 4)
        data = json.loads(base64.urlsafe_b64decode(payload).decode())
        return int(data.get("exp")) if data.get("exp") else None
    except Exception:
        return None


def fmt_ts(ts: int) -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(ts))


def get_current_ip(proxy_server: str = "") -> str:
    proxies = {"http": proxy_server, "https": proxy_server} if proxy_server else None
    try:
        r = requests.get("https://api.ip.sb/ip", proxies=proxies, timeout=15)
        r.raise_for_status()
        return r.text.strip()
    except Exception as e:
        return f"(获取失败: {e})"


def js(sb, script, default=None):
    try:
        result = sb.execute_script(script)
        return default if result is None else result
    except Exception:
        return default


def save_screenshot(sb, name: str):
    """保存截图到 SCREENSHOT_DIR, 返回路径 (失败返回空串)"""
    try:
        os.makedirs(SCREENSHOT_DIR, exist_ok=True)
        path = os.path.join(SCREENSHOT_DIR, name)
        sb.save_screenshot(name, folder=SCREENSHOT_DIR)
        print(f"📸 截图已保存: {path}")
        return path
    except Exception as e:
        print(f"⚠️ 截图失败: {type(e).__name__}: {e}")
        return ""


def load_turnstile_script(sb, timeout=30) -> bool:
    """注入 Turnstile api.js, 等待 window.turnstile 可用"""
    js(sb, """
        if (!window.__ts_ready) {
            window.__ts_token = '';
            window.__ts_err = '';
            var s = document.createElement('script');
            s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
            s.onload = function(){ window.__ts_ready = true; };
            s.onerror = function(){ window.__ts_err = 'script_load_failed'; };
            document.head.appendChild(s);
        }
    """)
    deadline = time.time() + timeout
    while time.time() < deadline:
        if js(sb, "return !!window.__ts_ready", False):
            return True
        time.sleep(0.5)
    return False


def get_turnstile_token(sb, sitekey: str, action: str = "renew", timeout: int = 90) -> str:
    """在页面里渲染 Turnstile 组件并等待 token (undetected Chrome 一般自动通过, 无需点击)"""
    if not sitekey:
        print("⚠️ 未拿到 turnstile_site_key")
        return ""
    if not load_turnstile_script(sb):
        print("❌ Turnstile 脚本加载失败")
        return ""

    # 清理旧的渲染容器, 重新渲染
    js(sb, """
        var old = document.getElementById('ts-box');
        if (old) old.remove();
        try { if (window.turnstile && window.__ts_widget !== undefined) window.turnstile.remove(window.__ts_widget); } catch (e) {}
        window.__ts_token = '';
        window.__ts_err = '';
        var d = document.createElement('div');
        d.id = 'ts-box';
        d.style.cssText = 'position:fixed;top:100px;left:100px;z-index:99999;background:#fff';
        document.body.appendChild(d);
        window.__ts_widget = window.turnstile.render('#ts-box', {
            sitekey: %s,
            action: %s,
            callback: function(t){ window.__ts_token = t; },
            'error-callback': function(e){ window.__ts_err = 'error:' + e; },
            'expired-callback': function(){ window.__ts_err = 'expired'; }
        });
    """ % (json.dumps(sitekey), json.dumps(action)))

    deadline = time.time() + timeout
    next_click = time.time() + 8
    clicks = 0
    while time.time() < deadline:
        token = js(sb, "return window.__ts_token || ''", "")
        if token:
            print(f"✅ Turnstile 已通过 (token 长度 {len(token)})")
            return token
        err = js(sb, "return window.__ts_err || ''", "")
        if err:
            print(f"⚠️ Turnstile 错误: {err}")
            if err == "expired":
                return ""
        if time.time() >= next_click:
            # 兜底: 坐标点击 Turnstile 验证框 (无头/部分环境下需要)
            clicks += 1
            coords = js(sb, """
                var els = document.querySelectorAll('iframe[src*="challenges.cloudflare.com"]');
                for (var i = 0; i < els.length; i++) {
                    var r = els[i].getBoundingClientRect();
                    if (r.width > 50 && r.height > 20) return {cx: Math.round(r.x + 30), cy: Math.round(r.y + r.height / 2)};
                }
                var box = document.getElementById('ts-box');
                if (box) { var b = box.getBoundingClientRect(); if (b.width > 50) return {cx: Math.round(b.x + 30), cy: Math.round(b.y + b.height / 2)}; }
                return null;
            """)
            if coords:
                try:
                    print(f"🖱️ 第 {clicks} 次点击 Turnstile ({coords['cx']},{coords['cy']})")
                    if hasattr(sb, "cdp") and hasattr(sb.cdp, "gui_click_x_y"):
                        sb.cdp.gui_click_x_y(int(coords["cx"]), int(coords["cy"]))
                except Exception as e:
                    print(f"⚠️ 点击失败: {e}")
            next_click = time.time() + 10 + random.uniform(0, 3)
        time.sleep(1)
    print("❌ Turnstile 未通过 (超时)")
    return ""


# ---------------- 业务 ----------------
def _api_in_page_once(sb, method: str, path: str, body=None):
    body_js = "undefined" if body is None else json.dumps(json.dumps(body))
    result = js(sb, """
        var out = null;
        await fetch(%s, {
            method: %s,
            credentials: 'include',
            headers: {'Content-Type': 'application/json'},
            body: %s
        }).then(async r => {
            var text = await r.text();
            var j = null;
            try { j = JSON.parse(text); } catch (e) {}
            out = {status: r.status, json: j, text: text};
        }).catch(e => { out = {status: 0, error: String(e)}; });
        return JSON.stringify(out);
    """ % (json.dumps(path), json.dumps(method), body_js))
    if not result:
        return 0, {"error": "page fetch failed"}
    data = json.loads(result)
    if data.get("json") is not None:
        return data.get("status", 0), data["json"]
    if data.get("text") is not None:
        return data.get("status", 0), data["text"]
    return data.get("status", 0), data.get("error")


def api_in_page(sb, method: str, path: str, body=None, retries: int = 2):
    """在页面上下文里调同源 API (自动带 Cookie), 返回 (status, json_or_text)。
    偶发 page fetch failed 时重试 (页面导航/重载瞬间执行 JS 会失败)。"""
    status, data = _api_in_page_once(sb, method, path, body)
    for i in range(retries):
        if status != 0:
            break
        print(f"⚠️ 页面内请求 {method} {path} 失败 ({data}), 重试 {i + 1}/{retries}...")
        time.sleep(1.5)
        try:
            sb.wait_for_ready_state_complete()
        except Exception:
            pass
        status, data = _api_in_page_once(sb, method, path, body)
    return status, data


def refresh_token_via_handoff(sb, base_url: str, old_token: str) -> str:
    """走 /api/auth/handoff 换发新 token (有效期约 30 天)。
    流程: 带旧 cookie 请求 handoff -> 302 到 /auth/success?code=... -> 服务端 Set-Cookie 新 token。
    成功返回新 token, 失败返回空串。"""
    try:
        sb.open(f"{base_url}/api/health")
        sb.delete_all_cookies()
        sb.add_cookie({"name": COOKIE_NAME, "value": old_token, "path": "/", "secure": True, "httpOnly": True})
        sb.open(f"{base_url}/api/auth/handoff")
        sb.wait_for_ready_state_complete()
        sb.sleep(3)
        for c in sb.get_cookies():
            if c.get("name") == COOKIE_NAME and c.get("value") and c.get("value") != old_token:
                new_tok = c["value"]
                exp = decode_jwt_exp(new_tok)
                print(f"🔄 handoff 已刷新 token: 新过期时间 {fmt_ts(exp) if exp else '未知'} UTC")
                return new_tok
    except Exception as e:
        print(f"⚠️ handoff 刷新 token 失败: {type(e).__name__}: {e}")
    return ""


def is_offline(item: dict) -> bool:
    """实例是否处于离线/停止状态 (只有 running 算在线)"""
    st = item.get("status")
    if isinstance(st, bool):
        return not st
    return str(st or "").lower() not in ("running", "online", "started")


def extract_timer(item: dict):
    """从 bot/site 项里取 timer 信息"""
    t = item.get("timer") or {}
    remaining = t.get("remaining_hours")
    return {
        "remaining_hours": remaining,
        "remaining_seconds": t.get("remaining_seconds"),
        "stop_at": t.get("stop_at") or "",
        "last_renewed_at": t.get("last_renewed_at"),
        "exempt": t.get("exempt", False),
    }


def collect_items(sb):
    """通过 /api/bots 与 /api/sites 拉取全部实例 (含共享实例)。
    返回 list[dict]: {kind, id, name, remaining_hours, stop_at, exempt, status, offline}"""
    items = []

    status, data = api_in_page(sb, "GET", "/api/bots")
    if status != 200 or not isinstance(data, dict):
        print(f"⚠️ /api/bots 获取失败 (HTTP {status}): {str(data)[:160]}")
    else:
        for b in (data.get("bots") or []):
            items.append(_to_item("bots", b))
        for b in (data.get("shared_bots") or []):
            items.append(_to_item("bots", b, shared=True))

    status, data = api_in_page(sb, "GET", "/api/sites")
    if status != 200:
        print(f"⚠️ /api/sites 获取失败 (HTTP {status}): {str(data)[:160]}")
    else:
        sites = data if isinstance(data, list) else (data.get("sites") or [])
        for s in sites:
            items.append(_to_item("sites", s))
        for s in ((data.get("shared_sites") or []) if isinstance(data, dict) else []):
            items.append(_to_item("sites", s, shared=True))

    return items


def _to_item(kind: str, obj: dict, shared: bool = False) -> dict:
    timer = extract_timer(obj)
    oid = obj.get("id")
    name = obj.get("name") or obj.get("display_name") or obj.get("username") or f"id:{oid}"
    return {
        "kind": kind,
        "id": oid,
        "name": name,
        "shared": shared,
        "remaining_hours": timer["remaining_hours"],
        "stop_at": timer["stop_at"],
        "exempt": timer["exempt"],
        "status": obj.get("status") or obj.get("state"),
        "offline": is_offline(obj),
    }


def find_item(items, kind: str, oid):
    for it in items:
        if it["kind"] == kind and it["id"] == oid:
            return it
    return None


def wake_item(sb, item: dict, sitekey: str = "") -> bool:
    """离线实例续期前先 start 唤醒 (start 可能需要 Turnstile, 失败不阻断续期)"""
    if not item["offline"]:
        return True
    kind, oid = item["kind"], item["id"]
    print(f"⏰ {item['name']} 处于离线状态, 尝试 start 唤醒...")
    status, data = api_in_page(sb, "POST", f"/api/{kind}/{oid}/start", {})
    if status == 403 and isinstance(data, dict) and data.get("code") == "captcha_required" and sitekey:
        print("🛡️ start 需要 Turnstile 验证, 获取 token 后重试...")
        token = get_turnstile_token(sb, sitekey, action="renew")
        if token:
            status, data = api_in_page(sb, "POST", f"/api/{kind}/{oid}/start", {"turnstile_token": token})
    if status == 200:
        print(f"✅ 已发送启动指令, 等待 8 秒...")
        time.sleep(8)
        return True
    detail = data.get("detail") if isinstance(data, dict) else str(data)[:120]
    print(f"⚠️ start 未成功 (HTTP {status}: {detail}), 继续尝试续期")
    return False


def handle_renew_item(sb, item: dict, sitekey: str, results: list):
    """处理单个 bot 或 site。"""
    kind, item_id, name = item["kind"], item["id"], item["name"]
    remaining = item["remaining_hours"]
    label = f"{kind[:-1].capitalize()} #{item_id} ({name})"
    print(f"\n—— {label}: 剩余 {remaining}h, 到期 {item['stop_at'] or '未知'}, "
          f"exempt={item['exempt']}, status={item['status']}")

    if item["exempt"]:
        print(f"⏭️ {label} 免计时 (exempt), 跳过")
        results.append({"label": label, "kind": kind, "id": item_id, "status": "exempt",
                        "remaining_hours": remaining, "stop_at": item["stop_at"]})
        return

    if remaining is not None and remaining >= RENEW_THRESHOLD_HOURS:
        print(f"⏭️ {label} 剩余 {remaining}h >= 阈值 {RENEW_THRESHOLD_HOURS}h, 暂不续期")
        results.append({"label": label, "kind": kind, "id": item_id, "status": "not_due",
                        "remaining_hours": remaining, "stop_at": item["stop_at"]})
        return

    # 需要续期: 先唤醒离线实例
    wake_item(sb, item, sitekey)

    print(f"🔄 {label} 剩余 {remaining}h < 阈值 {RENEW_THRESHOLD_HOURS}h, 开始续期...")
    token = get_turnstile_token(sb, sitekey, action="renew")
    if not token:
        print(f"❌ {label} Turnstile 未通过, 续期失败")
        results.append({"label": label, "kind": kind, "id": item_id, "status": "captcha_failed",
                        "remaining_hours": remaining, "old_remaining_hours": remaining,
                        "stop_at": item["stop_at"]})
        return

    # 首次尝试带 token; 若服务端要求重新验证, 重试一次
    ok = False
    last_err = ""
    new_remaining = None
    new_stop = ""
    for attempt in range(1, 3):
        status, data = api_in_page(sb, "POST", f"/api/{kind}/{item_id}/renew", {"turnstile_token": token})
        if status == 200 and isinstance(data, dict) and "timer" in data:
            new_timer = data["timer"]
            new_remaining = new_timer.get("remaining_hours")
            new_stop = new_timer.get("stop_at") or ""
            print(f"✅ {label} 续期成功! 新计时: 剩余 {new_remaining}h, 到期 {new_stop}")
            results.append({
                "label": label, "kind": kind, "id": item_id, "status": "renewed",
                "remaining_hours": new_remaining, "old_remaining_hours": remaining,
                "stop_at": new_stop,
                "old_stop_at": item["stop_at"],
            })
            ok = True
            break
        last_err = f"HTTP {status}: {json.dumps(data, ensure_ascii=False)[:200] if not isinstance(data, str) else data[:200]}"
        print(f"⚠️ {label} 第 {attempt} 次续期失败: {last_err}")
        code = data.get("code") if isinstance(data, dict) else ""
        if code == "captcha_required" and attempt == 1:
            token = get_turnstile_token(sb, sitekey, action="renew")
            if not token:
                break
            continue
        break

    if not ok:
        results.append({"label": label, "kind": kind, "id": item_id, "status": "failed",
                        "remaining_hours": remaining, "old_remaining_hours": remaining,
                        "stop_at": item["stop_at"], "error": last_err})


def verify_results(sb, results: list):
    """续期后重新拉取列表二次核验:
    - 剩余时间增加 或 >= 167h 视为 renewed
    - Site 续期前后都是 0h 视为 skipped (不可续期, 不计失败)
    - 其他标记为 failed
    就地修改 results"""
    items = collect_items(sb)
    for r in results:
        if r["status"] not in ("renewed", "failed", "captcha_failed"):
            continue
        cur = find_item(items, r["kind"], r["id"])
        if cur is None:
            if r["status"] == "renewed":
                r["status"] = "failed"
                r["error"] = "二次核验未找到实例"
            print(f"⚠️ 二次核验: {r['label']} 不在列表中")
            continue
        after = cur["remaining_hours"]
        before = r.get("old_remaining_hours")
        a = after if after is not None else 0
        b = before if before is not None else 0
        renewed_ok = (after is not None) and (a >= 167 or a > b)

        if r["kind"] == "sites" and a == 0 and b == 0:
            r["status"] = "skipped"
            r["remaining_hours"] = a
            r["stop_at"] = cur["stop_at"]
            r["error"] = ""
            print(f"⏭️ 二次核验: {r['label']} 处于 0h 不可续期状态, 标记 skipped")
        elif renewed_ok:
            r["status"] = "renewed"
            r["remaining_hours"] = after
            r["stop_at"] = cur["stop_at"]
            r["error"] = ""
            print(f"✅ 二次核验: {r['label']} {b}h → {a}h")
        else:
            if r["status"] == "renewed":
                r["error"] = f"续期未生效 ({b}h → {a}h)"
            r["status"] = "failed"
            r["remaining_hours"] = after
            r["stop_at"] = cur["stop_at"]
            print(f"❌ 二次核验: {r['label']} 未生效 ({b}h → {a}h)")
    return results


def main():
    print("#" * 25)
    print("   Puratya (MWS) 自动续期")
    print("#" * 25)

    token = TOKEN
    exp = decode_jwt_exp(token)
    if exp:
        left_hours = (exp - time.time()) / 3600
        print(f"🔑 Token 过期时间: {fmt_ts(exp)} UTC (剩余 {left_hours:.1f}h)")
        if left_hours <= 0:
            print("❌ Token 已过期, 请重新获取 __Host-mrtcloud_token")
            send_telegram_message(format_notification("❌ 登录失败", error="TOKEN 已过期"))
            sys.exit(1)

    sb_kwargs = {"uc": True, "headless": HEADLESS, "locale_code": "zh-CN"}
    if IS_PROXY:
        print(f"🔗 挂载代理: {PROXY_SERVER}")
        sb_kwargs["proxy"] = PROXY_SERVER
    else:
        print("🍭 未使用代理，直连访问")
    print(f"📍 当前出口IP: {get_current_ip(PROXY_SERVER if IS_PROXY else '')}")

    results = []
    screenshot_path = ""
    with SB(**sb_kwargs) as sb:
        # 0. 先刷新 token (handoff 换发新 30 天有效期; 新 token 通过 GITHUB_OUTPUT 回写 Secret)
        if REFRESH_TOKEN:
            new_token = refresh_token_via_handoff(sb, BASE_URL, token)
            if new_token:
                token = new_token
                gh_out = os.environ.get("GITHUB_OUTPUT")
                if gh_out:
                    try:
                        with open(gh_out, "a", encoding="utf-8") as f:
                            f.write(f"new_token={new_token}\n")
                        print("💾 新 token 已写入 GITHUB_OUTPUT (workflow 会回写 Secret)")
                    except Exception as e:
                        print(f"⚠️ 写 GITHUB_OUTPUT 失败: {e}")

        # 1. 打开站点并注入 cookie
        try:
            sb.open(f"{BASE_URL}/api/health")
            sb.add_cookie({"name": COOKIE_NAME, "value": token, "path": "/", "secure": True, "httpOnly": True})
            sb.open(f"{BASE_URL}/dash")
            sb.wait_for_ready_state_complete()
            sb.sleep(3)
            print(f"📝 当前URL: {sb.get_current_url()}")
        except Exception as e:
            print(f"❌ 打开站点失败: {type(e).__name__}: {e}")
            send_telegram_message(format_notification("❌ 续期失败", error=f"打开站点失败: {e}"))
            sys.exit(1)

        # 2. 读取 auth/me
        status, me = api_in_page(sb, "GET", "/api/auth/me")
        if status != 200 or not isinstance(me, dict):
            print(f"❌ 登录态无效 (HTTP {status}): {str(me)[:200]}")
            send_telegram_message(format_notification("❌ 登录失败", error=f"auth/me HTTP {status}"))
            sys.exit(1)

        username = me.get("username") or ""
        sitekey = me.get("turnstile_site_key") or ""
        plan = me.get("plan") or {}
        print(f"✅ 登录成功: {username} (plan={plan.get('tier')}, turnstile_site_key={sitekey})")

        # 3. 拉取全部实例 (bots + sites + shared)
        items = collect_items(sb)
        bots_n = sum(1 for i in items if i["kind"] == "bots")
        sites_n = sum(1 for i in items if i["kind"] == "sites")
        print(f"📦 发现 {bots_n} 个 bot, {sites_n} 个 site")

        if not items:
            print("ℹ️ 没有可续期的 bot 或 site")
            send_telegram_message(format_notification("ℹ️ 无需续期", extra="没有可续期的 Bot / Site"))
            return

        # 4. 逐个处理
        for item in items:
            try:
                handle_renew_item(sb, item, sitekey, results)
            except Exception as e:
                print(f"❌ 处理 {item['kind']} #{item['id']} 异常: {type(e).__name__}: {e}")
                results.append({"label": f"{item['kind']} #{item['id']}", "kind": item["kind"], "id": item["id"],
                                "status": "error", "remaining_hours": item["remaining_hours"],
                                "stop_at": item["stop_at"], "error": str(e)})

        # 5. 二次核验 (有续期/失败时才重新拉列表)
        if any(r["status"] in ("renewed", "failed", "captcha_failed") for r in results):
            print("\n🔍 二次核验续期结果...")
            try:
                verify_results(sb, results)
            except Exception as e:
                print(f"⚠️ 二次核验异常: {type(e).__name__}: {e}")

        # 6. 刷新页面截图 (TG 图文报告 / artifact 归档)
        try:
            sb.refresh()
            sb.wait_for_ready_state_complete()
            sb.sleep(2)
            screenshot_path = save_screenshot(sb, "dash_after.png")
        except Exception as e:
            print(f"⚠️ 截图刷新失败: {e}")

    # 7. 汇总通知
    renewed = [r for r in results if r["status"] == "renewed"]
    failed = [r for r in results if r["status"] in ("failed", "captcha_failed", "error")]
    skipped = [r for r in results if r["status"] in ("not_due", "exempt", "skipped")]

    print("\n" + "=" * 30)
    print("📊 汇总:")
    for r in results:
        print(f"  - {r['label']}: {r['status']} 剩余={r.get('remaining_hours')}h 到期={r.get('stop_at') or '-'}"
              + (f" 错误={r.get('error')}" if r.get("error") else ""))

    if failed:
        status_line = "⚠️ 续期部分失败"
        extra_lines = []
        for r in results:
            if r["status"] == "renewed":
                extra_lines.append(f"✅ {r['label']}: 已续期 -> 剩余 {r.get('remaining_hours')}h")
            elif r["status"] in ("failed", "captcha_failed", "error"):
                extra_lines.append(f"❌ {r['label']}: {r['status']} {r.get('error', '')}".strip())
            elif r["status"] == "skipped":
                extra_lines.append(f"⏭️ {r['label']}: 0h 不可续期, 已跳过")
            else:
                extra_lines.append(f"⏭️ {r['label']}: 剩余 {r.get('remaining_hours')}h, 无需续期")
    elif renewed:
        status_line = "✅ 续期成功"
        extra_lines = []
        for r in renewed:
            extra_lines.append(f"🔄 {r['label']}: 已续期 -> 剩余 {r.get('remaining_hours')}h (到期 {r.get('stop_at') or '未知'})")
        for r in skipped:
            extra_lines.append(f"⏭️ {r['label']}: 剩余 {r.get('remaining_hours')}h, 无需续期")
    else:
        status_line = "⏳ 未到续期时间"
        extra_lines = [f"⏳ {r['label']}: 剩余 {r.get('remaining_hours')}h (到期 {r.get('stop_at') or '未知'})"
                       for r in results]

    expiry = ", ".join(f"{r['label']} {r.get('stop_at')}" for r in results
                       if r["status"] == "renewed" and r.get("stop_at"))
    caption = format_notification(status_line, extra="\n".join(extra_lines), expiry_date=expiry)
    send_telegram_photo(screenshot_path, caption)

    print("🏁 脚本执行完毕")
    if failed:
        print(f"❌ 有 {len(failed)} 个实例续期失败, 以非零状态退出")
        sys.exit(1)


if __name__ == "__main__":
    main()
