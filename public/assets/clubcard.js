/* MyShopSwift Clubcard — customer UI for the website (inside the account modal).
 *
 * Everything shown comes from GET /api/clubcard/me and /api/clubcard/me/history,
 * i.e. the same membership record and the same rewards ledger the mobile app
 * and admin panel read. Nothing is generated or cached in the browser except
 * for display; the QR is drawn locally from the opaque payload the server sends.
 *
 * Public API: MswClubcard.open(container), MswClubcard.close(), MswClubcard.refresh()
 */
(function () {
  "use strict";

  var POLL_MS = 20000;
  var S = { root: null, data: null, history: [], hasMore: false, tab: "activity", status: "idle", error: "", timer: null, loadingMore: false, bound: false, lastPoints: null };

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; });
  }
  function money(n) { return "£" + Number(n || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function dateShort(iso) { var d = new Date(iso); return isNaN(d) ? "" : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }); }
  function monthYear(iso) { var d = new Date(iso); return isNaN(d) ? "" : d.toLocaleDateString("en-GB", { month: "short", year: "numeric" }); }

  function toast(msg) {
    var el = document.createElement("div");
    el.className = "cc-toast"; el.setAttribute("role", "status"); el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(function () { el.remove(); }, 2200);
  }

  var ICONS = {
    qr: '<svg viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><path d="M14 14h3v3h-3zM20 14v.01M14 20h3M20 17v4"/></svg>',
    copy: '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="12" height="12" rx="1"/><path d="M5 15V5a1 1 0 0 1 1-1h10"/></svg>',
    download: '<svg viewBox="0 0 24 24"><path d="M12 3v12M7 10l5 5 5-5M4 20h16"/></svg>',
    print: '<svg viewBox="0 0 24 24"><path d="M6 9V3h12v6M6 18H4v-7h16v7h-2"/><rect x="6" y="14" width="12" height="7"/></svg>'
  };

  // ---------- data ----------
  function getJson(url) {
    return fetch(url, { credentials: "same-origin", cache: "no-store" }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) { var e = new Error(body.error || "Request failed"); e.status = res.status; throw e; }
        return body;
      });
    });
  }

  function refresh(opts) {
    if (!S.root) return Promise.resolve();
    var silent = !!(opts && opts.silent);
    if (!silent && !S.data) { S.status = "loading"; render(); }
    return Promise.all([getJson("/api/clubcard/me"), getJson("/api/clubcard/me/history?limit=20")]).then(function (r) {
      var prev = S.data && S.data.card.points;
      S.data = r[0]; S.history = r[1].transactions; S.hasMore = r[1].hasMore; S.status = "ready"; S.error = "";
      S.lastPoints = prev == null ? null : prev;
      render();
    }).catch(function (e) {
      if (silent && S.data) return; // keep showing the last good card
      S.status = e.status === 401 ? "signedout" : "error";
      S.error = e.status === 503 ? "Your Clubcard is being set up. Please try again in a moment." : (e.message || "Could not load your Clubcard.");
      render();
    });
  }

  function loadMore() {
    if (S.loadingMore) return;
    S.loadingMore = true; render();
    getJson("/api/clubcard/me/history?limit=20&offset=" + S.history.length).then(function (h) {
      S.history = S.history.concat(h.transactions); S.hasMore = h.hasMore;
    }).catch(function () { toast("Could not load more activity"); }).then(function () { S.loadingMore = false; render(); });
  }

  // ---------- rendering ----------
  function qrSvg(payload, opts) {
    return window.MswQR.toSvg(window.MswQR.encode(payload, { ecc: "Q" }), Object.assign({ border: 0, fg: "#0A1F52", bg: "#ffffff" }, opts || {}));
  }

  function cardHtml(d) {
    var c = d.card, suspended = c.status === "suspended";
    var qr = suspended
      ? '<div class="cc-qr" aria-label="QR code unavailable while this card is suspended">Card<br>suspended</div>'
      : '<button type="button" class="cc-qr" data-cc="zoom" aria-label="Enlarge QR code">' + qrSvg(c.qrPayload) + "</button>";
    return '<div class="cc-card-stage"><div class="cc-card' + (suspended ? " is-suspended" : "") + '" role="group" aria-label="MyShopSwift Clubcard">' +
      '<div class="cc-card-inner">' +
        '<div class="cc-top"><div class="cc-brand"><img class="cc-logo" src="assets/logo-cropped.jpg" alt="">' +
          '<div class="cc-brand-text"><div class="cc-brand-name">' + esc(d.business.name) + '</div><div class="cc-label">CLUBCARD</div></div></div>' +
          '<span class="cc-status ' + esc(c.status) + '">' + (suspended ? "Suspended" : "Active") + "</span></div>" +
        '<div class="cc-mid"><div><div class="cc-points-label">Points</div><div class="cc-points" id="ccPoints">' + esc(Number(c.points).toLocaleString("en-GB")) + "</div></div>" + qr + "</div>" +
        '<div class="cc-bottom"><div><div class="cc-holder">' + esc(c.holderName) + '</div><div class="cc-number">' + esc(c.membershipNumberDisplay) + "</div></div>" +
          '<div class="cc-since">Member since<b>' + esc(monthYear(c.memberSince)) + "</b></div></div>" +
      "</div></div></div>";
  }

  function actionsHtml(d) {
    var off = d.card.status !== "active" ? " disabled" : "";
    return '<div class="cc-actions">' +
      '<button type="button" class="cc-action" data-cc="zoom"' + off + ">" + ICONS.qr + "Show QR</button>" +
      '<button type="button" class="cc-action" data-cc="copy">' + ICONS.copy + "Copy number</button>" +
      '<button type="button" class="cc-action" data-cc="download"' + off + ">" + ICONS.download + "Save image</button>" +
      '<button type="button" class="cc-action" data-cc="print"' + off + ">" + ICONS.print + "Print / PDF</button></div>";
  }

  function activityHtml() {
    if (!S.history.length) return '<div class="cc-empty">No points activity yet.<br>Points appear here as you shop with us.</div>';
    return '<div class="cc-list">' + S.history.map(function (t) {
      var pos = t.points >= 0;
      return '<div class="cc-row"><span>' + esc(t.reason || t.type) + '<span class="cc-sub">' + esc(dateShort(t.createdAt)) + " · balance " + esc(t.balanceAfter) + '</span></span><span class="' + (pos ? "cc-pos" : "cc-neg") + '">' + (pos ? "+" : "") + esc(t.points) + "</span></div>";
    }).join("") + "</div>" + (S.hasMore ? '<button type="button" class="cc-btn alt" data-cc="more" style="margin-top:8px;width:100%"' + (S.loadingMore ? " disabled" : "") + ">" + (S.loadingMore ? "Loading…" : "Load more") + "</button>" : "");
  }

  function rewardsHtml(d) {
    var avail = d.vouchers.filter(function (v) { return v.status === "active"; });
    var used = d.vouchers.filter(function (v) { return v.status !== "active"; });
    var s = d.summary, suspended = d.card.status === "suspended";
    var head = '<div class="cc-row"><span>You can redeem<span class="cc-sub">' + esc(s.voucherPointsPerPound) + " points = £1</span></span><b class=\"cc-pos\">" + esc(money(s.redeemableValue)) + "</b></div>" +
      (suspended ? '<p class="cc-hint">Points can’t be redeemed while your Clubcard is suspended.</p>'
        : '<button type="button" class="cc-btn" data-cc="redeem" style="width:100%;margin:8px 0 4px"' + (s.redeemableValue < 1 ? " disabled" : "") + ">Redeem points</button>");
    var list = function (arr, empty) {
      return arr.length ? '<div class="cc-list">' + arr.map(function (v) {
        return '<div class="cc-row"><span><b>' + esc(v.code) + '</b><span class="cc-sub">' + esc(dateShort(v.createdAt)) + " · " + esc(v.pointsUsed) + " points</span></span><span>" + esc(money(v.value)) + "</span></div>";
      }).join("") + "</div>" : '<div class="cc-empty">' + empty + "</div>";
    };
    return head + '<h4 class="cc-h">Available rewards</h4>' + list(avail, "No vouchers ready to use yet.") +
      '<h4 class="cc-h">Redeemed rewards</h4>' + list(used, "Nothing redeemed yet.");
  }

  function detailsHtml(d) {
    var c = d.card;
    return '<dl class="cc-dl"><dt>Name</dt><dd>' + esc(c.holderName) + "</dd><dt>Membership number</dt><dd>" + esc(c.membershipNumberDisplay) +
      "</dd><dt>Status</dt><dd>" + (c.status === "active" ? "Active" : "Suspended") + "</dd><dt>Member since</dt><dd>" + esc(dateShort(c.memberSince)) +
      "</dd><dt>Points balance</dt><dd>" + esc(Number(c.points).toLocaleString("en-GB")) + "</dd></dl>" +
      '<p class="cc-hint" style="margin-top:12px">Show the QR code at the till or when our team asks to confirm your membership. It contains no personal details.</p>';
  }

  function render() {
    var root = S.root; if (!root) return;
    if (S.status === "loading" || (S.status === "idle")) {
      root.innerHTML = '<div class="cc-wrap" aria-busy="true" aria-label="Loading your Clubcard"><div class="cc-skel"></div><div class="cc-skel-line" style="max-width:440px;margin:0 auto;width:100%"></div><div class="cc-skel-line" style="max-width:300px;margin:0 auto;width:70%"></div></div>';
      return;
    }
    if (S.status === "signedout") {
      root.innerHTML = '<div class="cc-error">Please sign in to see your Clubcard.</div>'; return;
    }
    if (S.status === "error") {
      root.innerHTML = '<div class="cc-error">' + esc(S.error) + '<br><br><button type="button" class="cc-btn" data-cc="retry">Try again</button></div>'; return;
    }
    var d = S.data, s = d.summary;
    var tabs = [["activity", "Activity"], ["rewards", "Rewards"], ["details", "Details"]];
    var body = S.tab === "rewards" ? rewardsHtml(d) : S.tab === "details" ? detailsHtml(d) : activityHtml();
    root.innerHTML = '<div class="cc-wrap">' +
      cardHtml(d) +
      (d.card.status === "suspended" ? '<div class="cc-notice"><b>This Clubcard is suspended.</b> Your points are safe, but the QR code is hidden and points can’t be spent for now. Please contact us for help.</div>' : "") +
      actionsHtml(d) +
      '<div class="cc-stats"><div class="cc-stat"><b>' + esc(Number(d.card.points).toLocaleString("en-GB")) + "</b><span>Balance</span></div>" +
        '<div class="cc-stat"><b>' + esc(Number(s.earned).toLocaleString("en-GB")) + "</b><span>Earned</span></div>" +
        '<div class="cc-stat"><b>' + esc(Number(s.redeemed).toLocaleString("en-GB")) + "</b><span>Redeemed</span></div></div>" +
      '<div class="cc-tabs" role="tablist">' + tabs.map(function (t) { return '<button type="button" role="tab" class="cc-tab" data-cc-tab="' + t[0] + '" aria-selected="' + (S.tab === t[0]) + '">' + t[1] + "</button>"; }).join("") + "</div>" +
      '<div role="tabpanel">' + body + "</div></div>";
    animatePoints(d.card.points);
  }

  // Count the balance up/down when it changes so a new purchase feels alive.
  function animatePoints(target) {
    var el = document.getElementById("ccPoints");
    var from = S.lastPoints;
    S.lastPoints = null;
    if (!el || from == null || from === target || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    var start = performance.now(), dur = 700;
    (function step(now) {
      var t = Math.min(1, (now - start) / dur), v = Math.round(from + (target - from) * (1 - Math.pow(1 - t, 3)));
      el.textContent = v.toLocaleString("en-GB");
      if (t < 1 && document.body.contains(el)) requestAnimationFrame(step);
    })(start);
  }

  // ---------- actions ----------
  function zoom() {
    var c = S.data && S.data.card; if (!c || c.status !== "active") return;
    var o = document.createElement("div");
    o.className = "cc-zoom"; o.setAttribute("role", "dialog"); o.setAttribute("aria-modal", "true"); o.setAttribute("aria-label", "Clubcard QR code");
    o.innerHTML = '<div class="cc-zoom-box"><div class="cc-zoom-qr">' + qrSvg(c.qrPayload) + "</div>" +
      '<div class="cc-zoom-name">' + esc(c.holderName) + '</div><div class="cc-zoom-num">' + esc(c.membershipNumberDisplay) + "</div>" +
      '<p class="cc-zoom-note">Turn your screen brightness up if the scanner struggles.</p><button type="button" class="cc-btn" data-cc="closezoom">Close</button></div>';
    function close() { o.remove(); document.removeEventListener("keydown", onKey); }
    function onKey(e) { if (e.key === "Escape") close(); }
    o.addEventListener("click", function (e) { if (e.target === o || e.target.closest('[data-cc="closezoom"]')) close(); });
    document.addEventListener("keydown", onKey);
    document.body.appendChild(o);
    o.querySelector("button").focus();
  }

  function copyNumber() {
    var n = S.data.card.membershipNumberDisplay;
    function fallback() {
      var ta = document.createElement("textarea"); ta.value = n; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      var ok = false; try { ok = document.execCommand("copy"); } catch (e) { /* ignore */ }
      ta.remove(); toast(ok ? "Membership number copied" : "Couldn’t copy — long-press the number instead");
    }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(n).then(function () { toast("Membership number copied"); }, fallback);
    else fallback();
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }

  // Draws the card to a PNG at 3x credit-card proportions. Same data as on screen.
  function cardCanvas() {
    var c = S.data.card, W = 1320, H = Math.round(W / 1.586), k = W / 440;
    var cv = document.createElement("canvas"); cv.width = W; cv.height = H;
    var ctx = cv.getContext("2d");
    return new Promise(function (resolve) {
      var logo = new Image();
      logo.onload = logo.onerror = function () {
        ctx.save(); roundRect(ctx, 0, 0, W, H, 18 * k); ctx.clip();
        var g = ctx.createLinearGradient(0, 0, W, H); g.addColorStop(0, "#143A8F"); g.addColorStop(.45, "#0F2A6B"); g.addColorStop(1, "#0A1F52");
        ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
        var rg = ctx.createRadialGradient(W, 0, 0, W, 0, W * .75); rg.addColorStop(0, "rgba(255,107,0,.32)"); rg.addColorStop(1, "rgba(255,107,0,0)");
        ctx.fillStyle = rg; ctx.fillRect(0, 0, W, H);
        var rib = ctx.createLinearGradient(0, 0, W, 0); rib.addColorStop(0, "rgba(255,107,0,0)"); rib.addColorStop(.4, "#FF6B00"); rib.addColorStop(1, "#ff9a3d");
        ctx.fillStyle = rib; ctx.fillRect(0, 0, W, 4 * k);
        var pad = 28 * k;
        if (logo.naturalWidth) { ctx.fillStyle = "#fff"; roundRect(ctx, pad, pad, 66 * k, 45.5 * k, 8 * k); ctx.fill(); ctx.drawImage(logo, pad + 3 * k, pad + 3 * k, 60 * k, 39.5 * k); }
        ctx.fillStyle = "#fff"; ctx.textBaseline = "alphabetic";
        ctx.font = "700 " + 20 * k + "px Poppins, Arial, sans-serif"; ctx.fillText(S.data.business.name, pad + 80 * k, pad + 22 * k);
        ctx.fillStyle = "#ffb877"; ctx.font = "500 " + 11.5 * k + "px 'IBM Plex Mono', monospace"; ctx.letterSpacing = 3.6 * k + "px"; ctx.fillText("CLUBCARD", pad + 80 * k, pad + 42 * k); ctx.letterSpacing = "0px";
        ctx.fillStyle = "rgba(255,255,255,.7)"; ctx.font = "600 " + 10.5 * k + "px 'Work Sans', Arial, sans-serif"; ctx.letterSpacing = 2 * k + "px"; ctx.fillText("POINTS", pad, H * .56); ctx.letterSpacing = "0px";
        ctx.fillStyle = "#fff"; ctx.font = "700 " + 50 * k + "px Poppins, Arial, sans-serif"; ctx.fillText(Number(c.points).toLocaleString("en-GB"), pad, H * .56 + 52 * k);
        var q = 104 * k, qx = W - pad - q, qy = H * .56 - 38 * k;
        ctx.fillStyle = "#fff"; roundRect(ctx, qx, qy, q, q, 12 * k); ctx.fill();
        var qr = window.MswQR.encode(c.qrPayload, { ecc: "Q" }), px = Math.floor((q - 14 * k) / qr.size);
        var qs = px * qr.size; window.MswQR.drawCanvas(ctx, qr, qx + (q - qs) / 2, qy + (q - qs) / 2, px, { border: 0, fg: "#0A1F52", bg: "#ffffff" });
        ctx.fillStyle = "#fff"; ctx.font = "600 " + 16 * k + "px 'Work Sans', Arial, sans-serif"; ctx.letterSpacing = 1.9 * k + "px";
        var name = String(c.holderName || "").toUpperCase(); while (ctx.measureText(name).width > W * .6 && name.length > 3) name = name.slice(0, -2);
        ctx.fillText(name, pad, H - pad - 22 * k); ctx.letterSpacing = "0px";
        ctx.font = "500 " + 18 * k + "px 'IBM Plex Mono', monospace"; ctx.letterSpacing = 1.8 * k + "px"; ctx.fillText(c.membershipNumberDisplay, pad, H - pad + 2 * k); ctx.letterSpacing = "0px";
        ctx.textAlign = "right"; ctx.fillStyle = "rgba(255,255,255,.65)"; ctx.font = "500 " + 10 * k + "px 'Work Sans', Arial, sans-serif"; ctx.fillText("MEMBER SINCE", W - pad, H - pad - 14 * k);
        ctx.fillStyle = "#fff"; ctx.font = "600 " + 13 * k + "px 'Work Sans', Arial, sans-serif"; ctx.fillText(monthYear(c.memberSince).toUpperCase(), W - pad, H - pad + 2 * k);
        ctx.restore(); resolve(cv);
      };
      logo.src = "assets/logo-cropped.jpg";
    });
  }

  function download() {
    cardCanvas().then(function (cv) {
      cv.toBlob(function (blob) {
        if (!blob) { toast("Could not create the image"); return; }
        var a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "MyShopSwift-Clubcard.png";
        document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
        toast("Clubcard image saved");
      }, "image/png");
    });
  }

  function printCard() {
    cardCanvas().then(function (cv) {
      var sheet = document.getElementById("mswPrintSheet");
      if (!sheet) { sheet = document.createElement("div"); sheet.id = "mswPrintSheet"; document.body.appendChild(sheet); }
      sheet.innerHTML = '<img alt="MyShopSwift Clubcard" src="' + cv.toDataURL("image/png") + '"><p>Keep this card private. Staff scan the QR code to confirm your membership.</p>';
      document.body.classList.add("cc-printing");
      var done = function () { document.body.classList.remove("cc-printing"); sheet.innerHTML = ""; window.removeEventListener("afterprint", done); };
      window.addEventListener("afterprint", done);
      setTimeout(function () { window.print(); }, 50);
    });
  }

  function goToRewardsTab() {
    var tab = document.querySelector('[data-account-tab="rewards"]'); if (tab) tab.click();
  }

  // ---------- lifecycle ----------
  function onClick(e) {
    var t = e.target.closest("[data-cc],[data-cc-tab]"); if (!t || !S.root || !S.root.contains(t)) return;
    if (t.dataset.ccTab) { S.tab = t.dataset.ccTab; render(); return; }
    switch (t.dataset.cc) {
      case "zoom": zoom(); break;
      case "copy": copyNumber(); break;
      case "download": download(); break;
      case "print": printCard(); break;
      case "more": loadMore(); break;
      case "retry": S.status = "loading"; refresh(); break;
      case "redeem": goToRewardsTab(); break;
    }
  }
  function visible() { return S.root && S.root.offsetParent !== null && !document.hidden; }
  function tick() { if (visible()) refresh({ silent: true }); }

  function open(container) {
    S.root = container || document.getElementById("accountClubcardPanel");
    if (!S.root) return;
    if (!S.bound) {
      S.root.addEventListener("click", onClick);
      window.addEventListener("focus", tick);
      document.addEventListener("visibilitychange", tick);
      S.bound = true;
    }
    clearInterval(S.timer); S.timer = setInterval(tick, POLL_MS);
    S.status = S.data ? "ready" : "loading"; render();
    refresh({ silent: !!S.data });
  }
  function close() { clearInterval(S.timer); S.timer = null; }

  // Called when the signed-in customer changes (sign-out, sign-in as someone else)
  // so one customer's card can never be shown to the next person on the same browser.
  function reset(userKey) {
    if (S.userKey === (userKey || null)) return;
    S.userKey = userKey || null;
    close(); S.data = null; S.history = []; S.hasMore = false; S.status = "idle"; S.error = ""; S.tab = "activity"; S.lastPoints = null;
    if (S.root) S.root.innerHTML = "";
  }

  window.MswClubcard = { open: open, close: close, reset: reset, refresh: function () { return refresh({ silent: true }); } };
})();
