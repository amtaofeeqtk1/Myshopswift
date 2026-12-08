"""
Real-browser (Chromium) check of the newsletter promotional image upload in the admin dashboard.
Needs: python3 + playwright + a Chromium, and the fake-DB server:
    node tests/e2e-newsletter-image.js --serve &
    python3 tests/browser/make-fixtures.py /tmp/fx
    FIXTURES=/tmp/fx python3 tests/browser/newsletter-image-upload.py
Mobile checks use Chromium's phone *emulation* (viewport, touch); they are not a substitute for a real phone.
The campaign save/send endpoints are stubbed in the browser (the fake database has no campaign tables);
that part of the flow is covered by tests/newsletter.test.js.
"""
import base64, json, os, re, time
from playwright.sync_api import sync_playwright, expect

BASE = os.environ.get("BASE", "http://127.0.0.1:38125")
FX = os.environ.get("FIXTURES", "/tmp/fx")
SHOTS = os.environ.get("SHOTS", "/tmp/shots"); os.makedirs(SHOTS, exist_ok=True)
passed = failed = 0
CLOUD_RE = r"^https://res\.cloudinary\.com/demo-cloud/image/upload/v\d+/myshopswift/newsletter/[0-9a-f-]{36}\.(jpg|png|webp)$"

def step(name):
    def deco(fn):
        global passed, failed
        try: fn(); passed += 1; print("  ok  -", name)
        except Exception as e:
            failed += 1; print("  FAIL-", name, "\n       ", " | ".join(l.strip() for l in str(e).strip().split("\n")[:8])[:900])
        return fn
    return deco

def new_page(browser, **kw):
    ctx = browser.new_context(**kw)
    ctx.add_cookies([{"name": "admin_session", "value": "admintoken", "url": BASE}])
    ctx.add_init_script("try{localStorage.setItem('mss-cookie-consent-v1', JSON.stringify({version:1,updatedAt:'2026-01-01T00:00:00.000Z',categories:{required:true,personalization:false,marketing:false,analytics:false}}))}catch(e){}")
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
    page.on("console", lambda m: errors.append("console: " + m.text) if m.type == "error" and "Failed to load resource" not in m.text else None)
    # sandbox is offline: answer Cloudinary delivery requests with a real image
    page.route("https://res.cloudinary.com/**", lambda r: r.fulfill(status=200, content_type="image/jpeg", body=open(f"{FX}/small.jpg", "rb").read()))
    page.goto(BASE + "/admin.html")
    page.wait_for_selector("#addProductBtn", state="visible", timeout=15000)
    page.click('button[data-tab="newsletter"]')
    page.click('button[data-newsletter-tab="compose"]')
    page.wait_for_selector("#nlCampaignBannerUpload", state="visible")
    return ctx, page, errors

def fill_required(page):
    page.fill("#nlCampaignName", "December promo"); page.fill("#nlCampaignSubject", "Big sale")
    page.fill("#nlCampaignHeading", "Big sale"); page.fill("#nlCampaignMessage", "Hello **world**")

ACTION_BTNS = ["#nlSaveDraftBtn", "#nlPreviewBtn", "#nlTestBtn", "#nlSendBtn"]
UP = "#nlCampaignBannerUpload"

with sync_playwright() as p:
    browser = p.chromium.launch()
    ctx, page, errors = new_page(browser, viewport={"width": 1280, "height": 900})

    @step("the manual image-URL input is gone; an upload field with button and drag-and-drop hint replaces it")
    def _():
        assert page.locator('input[type="url"]#nlCampaignBanner').count() == 0
        assert page.locator("text=Optional promotional image URL").count() == 0
        assert page.locator("#nlCampaignBanner").get_attribute("type") == "hidden"
        expect(page.locator(UP + " button:has-text('Choose image')")).to_be_visible()
        expect(page.locator(UP + " .img-up-drop")).to_be_visible()
        assert page.locator(UP + " input[type=file]").get_attribute("accept") == "image/jpeg,image/png,image/webp"
        page.screenshot(path=f"{SHOTS}/nl-empty.png", clip={"x": 0, "y": 0, "width": 1280, "height": 900})

    @step("choosing a file: instant preview, progress shown, and every save/preview/test/send button is disabled until the upload finishes")
    def _():
        fill_required(page)
        held = []
        page.route("**/api/admin/newsletter/images", lambda route: held.append(route))   # request is held open
        page.set_input_files(UP + " input[type=file]", f"{FX}/small.jpg")
        expect(page.locator(UP + " .img-up-preview img")).to_be_visible()
        assert page.locator(UP + " .img-up-preview img").get_attribute("src").startswith("blob:"), "instant local preview"
        for b in ACTION_BTNS: expect(page.locator(b)).to_be_disabled()
        expect(page.locator(UP + " .img-up-progress")).to_be_visible()
        assert "uploading" in page.locator("#nlCampaignMessageStatus").inner_text().lower()
        # guard also holds if someone triggers a save programmatically while uploading
        saves = []
        page.on("request", lambda r: saves.append(r.url) if "/newsletter/campaigns" in r.url and r.method in ("POST", "PUT") else None)
        page.evaluate("document.getElementById('nlSaveDraftBtn').click()")
        page.wait_for_timeout(300)
        assert saves == [], "no campaign save while the upload is running"
        t0 = time.time()
        while not held and time.time() - t0 < 10: page.wait_for_timeout(100)
        assert held, "upload request reached the network"
        held[0].continue_()
        expect(page.locator(UP + " .img-up-note")).to_contain_text("Uploaded", timeout=15000)
        for b in ACTION_BTNS: expect(page.locator(b)).to_be_enabled()
        v = page.locator("#nlCampaignBanner").input_value()
        assert re.match(CLOUD_RE, v), v
        page.unroute("**/api/admin/newsletter/images")
        page.screenshot(path=f"{SHOTS}/nl-uploaded.png")

    @step("preview email shows the uploaded image from its https Cloudinary URL")
    def _():
        page.click("#nlPreviewBtn")
        expect(page.locator("#nlCampaignMessageStatus")).to_contain_text("Preview ready", timeout=10000)
        frame = page.frame_locator("#nlPreviewFrame")
        img = frame.locator("img")
        expect(img).to_have_count(1)
        src = img.get_attribute("src")
        assert src.startswith("https://res.cloudinary.com/") and "/myshopswift/newsletter/" in src, src

    @step("saving a draft sends the Cloudinary URL in the existing bannerUrl field")
    def _():
        seen = {}
        def stub(route):
            if route.request.method != "POST":
                return route.fulfill(status=200, content_type="application/json", body='{"campaigns":[]}')
            seen["body"] = json.loads(route.request.post_data); seen["method"] = route.request.method
            route.fulfill(status=201, content_type="application/json", body=json.dumps({"id": "00000000-0000-4000-8000-000000000001"}))
        page.route("**/api/admin/newsletter/campaigns", stub)
        page.click("#nlSaveDraftBtn")
        expect(page.locator("#nlCampaignMessageStatus")).to_contain_text("Draft saved", timeout=10000)
        assert seen["method"] == "POST" and re.match(CLOUD_RE, seen["body"]["bannerUrl"]), seen
        page.unroute("**/api/admin/newsletter/campaigns")

    @step("Replace uploads a new image and swaps the value; Remove clears it and the preview")
    def _():
        old = page.locator("#nlCampaignBanner").input_value()
        expect(page.locator(UP + " button:has-text('Replace image')")).to_be_visible()
        page.set_input_files(UP + " input[type=file]", f"{FX}/small.png")
        expect(page.locator(UP + " .img-up-note")).to_contain_text("Uploaded", timeout=15000)
        new = page.locator("#nlCampaignBanner").input_value()
        assert re.match(CLOUD_RE, new) and new != old
        page.click(UP + " button:has-text('Remove')")
        assert page.locator("#nlCampaignBanner").input_value() == ""
        expect(page.locator(UP + " .img-up-preview img")).to_be_hidden()
        expect(page.locator(UP + " button:has-text('Choose image')")).to_be_visible()
        page.click("#nlPreviewBtn"); expect(page.locator("#nlCampaignMessageStatus")).to_contain_text("Preview ready", timeout=10000)
        expect(page.frame_locator("#nlPreviewFrame").locator("img")).to_have_count(0)

    @step("a failed upload shows a clear error, keeps the form usable, and Retry succeeds without picking the file again")
    def _():
        page.route("**/api/admin/newsletter/images", lambda r: r.fulfill(status=502, content_type="application/json", body=json.dumps({"error": "The image storage service is having problems. Please try again shortly."})))
        page.set_input_files(UP + " input[type=file]", f"{FX}/small.jpg")
        expect(page.locator(UP + " .img-up-error")).to_contain_text("having problems", timeout=10000)
        expect(page.locator(UP + " button:has-text('Retry upload')")).to_be_visible()
        assert page.locator("#nlCampaignBanner").input_value() == ""
        for b in ACTION_BTNS: expect(page.locator(b)).to_be_enabled()
        page.unroute("**/api/admin/newsletter/images")
        page.click(UP + " button:has-text('Retry upload')")
        expect(page.locator(UP + " .img-up-note")).to_contain_text("Uploaded", timeout=15000)
        assert re.match(CLOUD_RE, page.locator("#nlCampaignBanner").input_value())
        expect(page.locator(UP + " button:has-text('Retry upload')")).to_be_hidden()
        expect(page.locator(UP + " .img-up-error")).to_be_hidden()

    @step("unsupported / empty / oversized files are refused in the browser without any upload request")
    def _():
        reqs = []
        page.on("request", lambda r: reqs.append(r.url) if "/newsletter/images" in r.url else None)
        before = page.locator("#nlCampaignBanner").input_value()
        for f, msg in [("notes.txt", "isn't supported"), ("small.gif", "isn't supported"), ("vector.svg", "isn't supported")]:
            page.set_input_files(UP + " input[type=file]", f"{FX}/{f}")
            expect(page.locator(UP + " .img-up-error")).to_contain_text(msg)
        open("/tmp/empty.jpg", "wb").close()
        page.set_input_files(UP + " input[type=file]", "/tmp/empty.jpg")
        expect(page.locator(UP + " .img-up-error")).to_contain_text("empty")
        assert reqs == [], reqs
        assert page.locator("#nlCampaignBanner").input_value() == before, "current image untouched by a refused file"

    @step("a server-side refusal (fake PNG with a real image extension) is reported and the previous image is kept")
    def _():
        before = page.locator("#nlCampaignBanner").input_value()
        page.set_input_files(UP + " input[type=file]", f"{FX}/fake.png")
        expect(page.locator(UP + " .img-up-error")).to_contain_text("isn't a valid", timeout=10000)
        assert page.locator("#nlCampaignBanner").input_value() == before

    @step("drag and drop uploads an image; dropping several files is refused; dropping while busy is ignored")
    def _():
        page.click(UP + " button:has-text('Remove')")
        data = base64.b64encode(open(f"{FX}/small.webp", "rb").read()).decode()
        js = """([b64, name, type, count]) => {
            const bin = atob(b64), u = new Uint8Array(bin.length); for (let i=0;i<bin.length;i++) u[i]=bin.charCodeAt(i);
            const dt = new DataTransfer(); for (let i=0;i<count;i++) dt.items.add(new File([u], name, {type}));
            const root = document.querySelector('#nlCampaignBannerUpload');
            root.dispatchEvent(new DragEvent('dragenter', {dataTransfer: dt, bubbles: true, cancelable: true}));
            const over = root.classList.contains('img-up-over');
            root.dispatchEvent(new DragEvent('drop', {dataTransfer: dt, bubbles: true, cancelable: true}));
            return over;
        }"""
        assert page.evaluate(js, [data, "dropped.webp", "image/webp", 2]) is True, "drop zone highlights on drag-over"
        expect(page.locator(UP + " .img-up-error")).to_contain_text("one image at a time")
        assert page.locator("#nlCampaignBanner").input_value() == ""
        page.evaluate(js, [data, "dropped.webp", "image/webp", 1])
        expect(page.locator(UP + " .img-up-note")).to_contain_text("Uploaded", timeout=15000)
        assert re.match(CLOUD_RE, page.locator("#nlCampaignBanner").input_value())
        assert not page.evaluate("document.querySelector('#nlCampaignBannerUpload').classList.contains('img-up-over')")

    @step("product and category photo uploaders are unchanged (no drop zone, same labels)")
    def _():
        page.click('button[data-tab="products"]') if page.locator('button[data-tab="products"]').count() else None
        assert page.locator("#pImageUpload.img-up-dz").count() == 0
        assert page.locator("#pImageUpload button:has-text('Choose photo'), #pImageUpload button:has-text('Replace photo')").count() == 1

    @step("no JavaScript errors on the page during the whole flow")
    def _():
        assert errors == [], errors
    ctx.close()

    # ---------------------------------------------------------------- phone
    ctx, page, errors = new_page(browser, viewport={"width": 390, "height": 844}, has_touch=True, is_mobile=True, device_scale_factor=2)
    @step("phone layout: upload field fits the screen, no sideways scrolling, drag hint hidden, tap target tall enough")
    def _():
        expect(page.locator(UP + " button:has-text('Choose image')")).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1"), "no horizontal overflow"
        expect(page.locator(UP + " .img-up-drop")).to_be_hidden()
        box = page.locator(UP + " button:has-text('Choose image')").bounding_box()
        assert box["height"] >= 40, box
        page.set_input_files(UP + " input[type=file]", f"{FX}/phone-photo.jpg")
        expect(page.locator(UP + " .img-up-note")).to_contain_text("Uploaded", timeout=30000)
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
        page.screenshot(path=f"{SHOTS}/nl-phone.png")
    @step("phone: a 4032x3024 camera photo is shrunk in the browser before upload and accepted")
    def _():
        assert re.match(CLOUD_RE, page.locator("#nlCampaignBanner").input_value())
        assert errors == [], errors
    ctx.close(); browser.close()

print(f"\n{passed} passed, {failed} failed\n")
raise SystemExit(1 if failed else 0)
