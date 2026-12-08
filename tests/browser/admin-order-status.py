"""
Real-browser check of the admin Orders tab when the server refuses a status change
(for example delivering an unpaid card order): the dropdown must go back to the order's real
status and the explanation must stay on screen long enough to read.
Needs the fake-DB server:  node tests/e2e-newsletter-image.js --serve &   then   python3 tests/browser/admin-order-status.py
The orders list and status endpoint are stubbed in the browser; the server-side rule itself is tested in tests/e2e-sms-flow.js.
"""
import json, os
from playwright.sync_api import sync_playwright, expect

BASE = os.environ.get("BASE", "http://127.0.0.1:38125")
MSG = "This order is still awaiting payment, so it can't be marked as delivered (or moved forward) until Stripe confirms the customer's card payment. You can cancel it instead."
ORDER = {"id": "11111111-aaaa-bbbb-cccc-222222222222", "userId": "u1", "customerName": "Test Customer", "customerEmail": "c@example.com", "phone": "07123456789",
         "items": [{"productId": 1, "qty": 1, "name": "Rice", "price": 10}], "subtotal": 10, "deliveryFee": 0, "total": 10, "pointsUsed": 0, "pointsValue": 0,
         "amountDue": 10, "pointsDeducted": False, "paymentMethod": "card", "address": {"line1": "1 High St", "city": "London", "postcode": "E1 6AN"},
         "orderNote": "", "status": "awaiting_payment", "createdAt": "2026-12-08T10:00:00.000Z"}
passed = failed = 0
def step(name, fn):
    global passed, failed
    try: fn(); passed += 1; print("  ok  -", name)
    except Exception as e: failed += 1; print("  FAIL-", name, "\n       ", str(e).strip().replace("\n", " | ")[:700])

with sync_playwright() as p:
    b = p.chromium.launch(); ctx = b.new_context(viewport={"width": 1400, "height": 900})
    ctx.add_cookies([{"name": "admin_session", "value": "admintoken", "url": BASE}])
    ctx.add_init_script("try{localStorage.setItem('mss-cookie-consent-v1', JSON.stringify({version:1,updatedAt:'2026-01-01T00:00:00.000Z',categories:{required:true,personalization:false,marketing:false,analytics:false}}))}catch(e){}")
    page = ctx.new_page(); errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    ctx.route("https://**", lambda r: r.abort())
    puts = []
    def orders_route(route):
        if route.request.method == "GET": route.fulfill(status=200, content_type="application/json", body=json.dumps({"orders": [ORDER]}))
        else: route.continue_()
    def status_route(route):
        puts.append(json.loads(route.request.post_data))
        mode = state["mode"]
        if mode == "refuse": route.fulfill(status=409, content_type="application/json", body=json.dumps({"error": MSG, "code": "awaiting_payment"}))
        elif mode == "network": route.abort()
        else: route.fulfill(status=200, content_type="application/json", body=json.dumps({"ok": True}))
    state = {"mode": "refuse"}
    ctx.route("**/api/orders", orders_route)
    ctx.route("**/api/orders/*/status", status_route)
    page.goto(BASE + "/admin.html"); page.wait_for_selector("#addProductBtn", state="visible", timeout=15000)
    page.click('button[data-tab="orders"]'); page.click("#loadOrdersBtn")
    sel = page.locator("select.status-select").first
    expect(sel).to_have_value("awaiting_payment", timeout=10000)

    def refused():
        sel.select_option("delivered")
        expect(page.locator("#toast")).to_contain_text("still awaiting payment", timeout=5000)
        assert puts[-1] == {"status": "delivered"}
        expect(sel).to_have_value("awaiting_payment")   # dropdown put back: it never shows a status the order doesn't have
    step("refused delivery: the dropdown goes back to the real status and the full explanation is shown", refused)

    def stays():
        page.wait_for_timeout(3500)   # longer than the old 2.2 second toast
        expect(page.locator("#toast")).to_contain_text("You can cancel it instead")
        assert "show" in (page.locator("#toast").get_attribute("class") or "")
    step("the error message stays up long enough to read (still visible after 3.5s)", stays)

    def network():
        state["mode"] = "network"; sel.select_option("processing")
        expect(page.locator("#toast")).to_contain_text("Network error", timeout=5000)
        expect(sel).to_have_value("awaiting_payment")
    step("a network failure also puts the dropdown back", network)

    def accepted():
        state["mode"] = "ok"; sel.select_option("cancelled")
        expect(page.locator("#toast")).to_contain_text("Order status updated live", timeout=5000)
        expect(sel).to_have_value("cancelled")
    step("an accepted change (cancel) keeps the new status as before", accepted)
    step("no JavaScript errors", lambda: (_ for _ in ()).throw(AssertionError(errors)) if errors else None)
    b.close()
print(f"\n{passed} passed, {failed} failed\n"); raise SystemExit(1 if failed else 0)
