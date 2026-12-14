#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Puratya (MWS / cloud.puratya.com -> cloud.m-ws.cc) 自动续期脚本

流程:
  1. 打开站点, 注入登录 Cookie (__Host-mrtcloud_token JWT), 或走 handoff 刷新登录态
  2. 调 /api/dashboard 拿到 bot / site 列表与计时器 (remaining_hours / stop_at)
  3. 剩余时间低于阈值时, 在页面里渲染 Cloudflare Turnstile 拿到 token
  4. POST /api/bots/<id>/renew 或 /api/sites/<id>/renew (body: {"turnstile_token": token})
  5. 结果发 Telegram (可选)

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
         or os.environ.get("PURATYA_TOKEN") or "").strip()
# 先走 /api/auth/handoff 刷新 token (换发新 30 天有效期; 失败则继续用原 token)
REFRESH_TOKEN = os.environ.get("REFRESH_TOKEN", "true").lower() == "true"
# 剩余小时低于该值才续期 (站点每 7 天可续一次, 默认 24h 内才续)
RENEW_THRESHOLD_HOURS = float(os.environ.get("RENEW_THRESHOLD_HOURS", "24"))
# 可选代理 (socks5://127.0.0.1:1080 等), 与 Renew-Bothosting 的 setup_proxy.sh 兼容
IS_PROXY = os.environ.get("IS_PROXY", "false").lower() == "true"
PROXY_SERVER = os.environ.get("PROXY_SERVER", "").strip() or "socks5://127.0.0.1:1080"
HEADLESS = os.environ.get("HEADLESS", "false").lower() == "true"

# 站点主域名 (会迁移, 两个域名后端通用; 优先新域名)
BASE_URL = os.environ.get("BASE_URL", "https://cloud.m-ws.cc").rstrip("/")
LEGACY_URL = "https://cloud.puratya.com"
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
def api_in_page(sb, method: str, path: str, body=None):
    """在页面上下文里调同源 API (自动带 Cookie), 返回 (status, json_or_text)"""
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
    return data.get("status", 0), data.get("json") or data.get("text") or data.get("error")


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


def extract_timer(item: dict):
    """从 dashboard 的 bot/site 项里取 timer 信息"""
    t = item.get("timer") or {}
    remaining = t.get("remaining_hours")
    stop_at = t.get("stop_at") or ""
    return {
        "remaining_hours": remaining,
        "remaining_seconds": t.get("remaining_seconds"),
        "stop_at": stop_at,
        "last_renewed_at": t.get("last_renewed_at"),
        "exempt": t.get("exempt", False),
    }


def handle_renew_item(sb, kind: str, item: dict, sitekey: str, results: list):
    """处理单个 bot 或 site。kind: 'bots' | 'sites'"""
    item_id = item.get("id")
    name = item.get("name") or item.get("display_name") or str(item_id)
    timer = extract_timer(item)
    remaining = timer["remaining_hours"]
    exempt = timer["exempt"]
    label = f"{kind[:-1].capitalize()} #{item_id} ({name})"
    print(f"\n—— {label}: 剩余 {remaining}h, 到期 {timer['stop_at'] or '未知'}, exempt={exempt}")

    if exempt:
        print(f"⏭️ {label} 免计时 (exempt), 跳过")
        results.append({"label": label, "status": "exempt", "remaining_hours": remaining, "stop_at": timer["stop_at"]})
        return

    if remaining is not None and remaining >= RENEW_THRESHOLD_HOURS:
        print(f"⏭️ {label} 剩余 {remaining}h >= 阈值 {RENEW_THRESHOLD_HOURS}h, 暂不续期")
        results.append({"label": label, "status": "not_due", "remaining_hours": remaining, "stop_at": timer["stop_at"]})
        return

    # 需要续期
    print(f"🔄 {label} 剩余 {remaining}h < 阈值 {RENEW_THRESHOLD_HOURS}h, 开始续期...")
    token = get_turnstile_token(sb, sitekey, action="renew")
    if not token:
        print(f"❌ {label} Turnstile 未通过, 续期失败")
        results.append({"label": label, "status": "captcha_failed", "remaining_hours": remaining, "stop_at": timer["stop_at"]})
        return

    # 首次尝试带 token; 若服务端要求重新验证, 重试一次
    ok = False
    last_err = ""
    for attempt in range(1, 3):
        status, data = api_in_page(sb, "POST", f"/api/{kind}/{item_id}/renew", {"turnstile_token": token})
        if status == 200 and isinstance(data, dict) and "timer" in data:
            new_timer = data["timer"]
            new_remaining = new_timer.get("remaining_hours")
            new_stop = new_timer.get("stop_at") or ""
            print(f"✅ {label} 续期成功! 新计时: 剩余 {new_remaining}h, 到期 {new_stop}")
            results.append({
                "label": label, "status": "renewed",
                "remaining_hours": new_remaining, "stop_at": new_stop,
                "old_stop_at": timer["stop_at"],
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
        results.append({"label": label, "status": "failed", "remaining_hours": remaining,
                        "stop_at": timer["stop_at"], "error": last_err})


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
            return

    sb_kwargs = {"uc": True, "headless": HEADLESS, "locale_code": "zh-CN"}
    if IS_PROXY:
        print(f"🔗 挂载代理: {PROXY_SERVER}")
        sb_kwargs["proxy"] = PROXY_SERVER
    else:
        print("🍭 未使用代理，直连访问")
    print(f"📍 当前出口IP: {get_current_ip(PROXY_SERVER if IS_PROXY else '')}")

    results = []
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
            return

        # 2. 读取 auth/me 与 dashboard
        status, me = api_in_page(sb, "GET", "/api/auth/me")
        if status != 200 or not isinstance(me, dict):
            print(f"❌ 登录态无效 (HTTP {status}): {str(me)[:200]}")
            send_telegram_message(format_notification("❌ 登录失败", error=f"auth/me HTTP {status}"))
            return

        username = me.get("username") or ""
        sitekey = me.get("turnstile_site_key") or ""
        plan = me.get("plan") or {}
        print(f"✅ 登录成功: {username} (plan={plan.get('tier')}, turnstile_site_key={sitekey})")

        status, dash = api_in_page(sb, "GET", "/api/dashboard")
        if status != 200 or not isinstance(dash, dict):
            print(f"❌ 获取 dashboard 失败 (HTTP {status}): {str(dash)[:200]}")
            send_telegram_message(format_notification("❌ 续期失败", error=f"dashboard HTTP {status}"))
            return

        bots = (dash.get("bots") or {}).get("bots") or []
        sites = dash.get("sites") or []
        print(f"📦 发现 {len(bots)} 个 bot, {len(sites)} 个 site")

        if not bots and not sites:
            print("ℹ️ 没有可续期的 bot 或 site")
            send_telegram_message(format_notification("ℹ️ 无需续期", extra="没有可续期的 Bot / Site"))
            return

        # 3. 逐个处理
        for bot in bots:
            try:
                handle_renew_item(sb, "bots", bot, sitekey, results)
            except Exception as e:
                print(f"❌ 处理 bot #{bot.get('id')} 异常: {type(e).__name__}: {e}")
                results.append({"label": f"Bot #{bot.get('id')}", "status": "error", "error": str(e)})
        for site in sites:
            try:
                handle_renew_item(sb, "sites", site, sitekey, results)
            except Exception as e:
                print(f"❌ 处理 site #{site.get('id')} 异常: {type(e).__name__}: {e}")
                results.append({"label": f"Site #{site.get('id')}", "status": "error", "error": str(e)})

    # 4. 汇总通知
    renewed = [r for r in results if r["status"] == "renewed"]
    failed = [r for r in results if r["status"] in ("failed", "captcha_failed", "error")]
    not_due = [r for r in results if r["status"] in ("not_due", "exempt")]

    print("\n" + "=" * 30)
    print("📊 汇总:")
    for r in results:
        print(f"  - {r['label']}: {r['status']} 剩余={r.get('remaining_hours')}h 到期={r.get('stop_at') or '-'}"
              + (f" 错误={r.get('error')}" if r.get("error") else ""))

    if renewed and not failed:
        extra_lines = []
        for r in renewed:
            extra_lines.append(f"🔄 {r['label']}: 已续期 -> 剩余 {r.get('remaining_hours')}h (到期 {r.get('stop_at') or '未知'})")
        for r in not_due:
            extra_lines.append(f"⏭️ {r['label']}: 剩余 {r.get('remaining_hours')}h, 无需续期")
        expiry = ", ".join(f"{r['label']} {r.get('stop_at')}" for r in renewed if r.get("stop_at"))
        send_telegram_message(format_notification("✅ 续期成功", extra="\n".join(extra_lines), expiry_date=expiry))
    elif failed:
        extra_lines = []
        for r in results:
            if r["status"] == "renewed":
                extra_lines.append(f"✅ {r['label']}: 已续期 -> 剩余 {r.get('remaining_hours')}h")
            elif r["status"] in ("failed", "captcha_failed", "error"):
                extra_lines.append(f"❌ {r['label']}: {r['status']} {r.get('error', '')}".strip())
            else:
                extra_lines.append(f"⏭️ {r['label']}: 剩余 {r.get('remaining_hours')}h, 无需续期")
        send_telegram_message(format_notification("⚠️ 续期部分失败", extra="\n".join(extra_lines)))
    else:
        extra_lines = [f"⏳ {r['label']}: 剩余 {r.get('remaining_hours')}h (到期 {r.get('stop_at') or '未知'})" for r in not_due]
        expiry = ", ".join(f"{r['label']} {r.get('stop_at')}" for r in not_due if r.get("stop_at"))
        send_telegram_message(format_notification("⏳ 未到续期时间", extra="\n".join(extra_lines), expiry_date=expiry))

    print("🏁 脚本执行完毕")


if __name__ == "__main__":
    main()
