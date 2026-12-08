"""
Real-browser (Chromium) smoke test of every public page and the admin dashboard, on a phone-sized and a
desktop-sized screen: JavaScript errors, sideways overflow, failed same-site assets, broken internal links.
Needs: python3 + playwright + a Chromium, and the fake-DB server:
    node tests/e2e-newsletter-image.js --serve &
    python3 tests/browser/page-smoke.py
External hosts (fonts, Stripe, analytics) are blocked, as the sandbox is offline; that is expected.
"""
import os, sys, urllib.parse
from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE", "http://127.0.0.1:38125")
PAGES = ["index.html", "about.html", "contact.html", "faq.html", "help.html", "privacy.html", "terms.html",
         "returns.html", "GDPR.html", "careers.html", "track-order.html", "reset-password.html",
         "verify-email.html", "admin.html"]
CONSENT = "try{localStorage.setItem('mss-cookie-consent-v1',JSON.stringify({version:1,updatedAt:'2026-01-01T00:00:00.000Z',categories:{required:true,personalization:false,marketing:false,analytics:false}}))}catch(e){}"
problems = 0

with sync_playwright() as p:
    b = p.chromium.launch()
    for vp, name in [({"width": 1280, "height": 900}, "desktop"), ({"width": 390, "height": 844}, "phone")]:
        ctx = b.new_context(viewport=vp, is_mobile=(name == "phone"), has_touch=(name == "phone"))
        ctx.add_init_script(CONSENT)
        ctx.route("https://**", lambda r: r.abort())
        for pg in PAGES:
            page = ctx.new_page(); errs = []; bad = []
            page.on("pageerror", lambda e: errs.append("pageerror: " + str(e)[:160]))
            page.on("console", lambda m: errs.append("console: " + m.text[:160]) if m.type == "error" and "Failed to load resource" not in m.text and "ERR_FAILED" not in m.text else None)
            page.on("response", lambda r: bad.append(f"{r.status} {r.url.replace(BASE, '')}") if r.url.startswith(BASE) and r.status >= 400 and "/api/" not in r.url and "legacy-rice" not in r.url else None)  # legacy-rice = fake fixture product
            try:
                page.goto(f"{BASE}/{pg}", wait_until="load", timeout=20000); page.wait_for_timeout(700)
                over = page.evaluate("document.documentElement.scrollWidth - window.innerWidth")
                hrefs = page.evaluate("[...document.querySelectorAll('a[href]')].map(a=>a.getAttribute('href'))")
                missing = []
                for h in sorted(set(hrefs)):
                    if not h or h.startswith(("#", "mailto:", "tel:", "http", "javascript:", "whatsapp:", "sms:")): continue
                    path = urllib.parse.urlparse(h).path.lstrip("/")
                    if not path or path.startswith("api/"): continue   # API links (e.g. CSV export) need a session
                    r = ctx.request.get(f"{BASE}/{path}")
                    if r.status >= 400: missing.append(f"{h}->{r.status}")
                flag = errs or bad or missing or over > 1
                problems += 1 if flag else 0
                print(f"{name:7} {pg:20} jsErrors={len(errs)} overflowPx={over} badAssets={len(bad)} brokenLinks={missing}")
                for e in errs[:4]: print("          ", e)
                for e in bad[:4]: print("           asset:", e)
            except Exception as e:
                problems += 1
                print(f"{name:7} {pg:20} LOAD FAIL {str(e)[:120]}")
            page.close()
        ctx.close()
    b.close()
print(f"\npages with problems: {problems}")
sys.exit(1 if problems else 0)
