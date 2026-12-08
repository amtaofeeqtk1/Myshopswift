/* MyShopSwift Clubcard — admin panel. Every call goes to /api/clubcard/admin/*
 * (admin session cookie required). Scanning works with a USB/Bluetooth scanner
 * (it types the payload and presses Enter), by typing a membership number, or
 * with the device camera where the browser supports BarcodeDetector. */
(function () {
  "use strict";
  var st = { q: "", status: "", offset: 0, limit: 25, total: 0, selected: null, stream: null, scanTimer: null };
  var $ = function (id) { return document.getElementById(id); };
  function esc(v) { return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function when(iso) { var d = new Date(iso); return isNaN(d) ? "" : d.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }); }
  function toast(m) { if (typeof showToast === "function") showToast(m); else alert(m); }

  function call(method, url, body) {
    return fetch(url, { method: method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined, credentials: "same-origin" })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { if (!r.ok) { var e = new Error(d.error || "Request failed"); e.status = r.status; e.body = d; throw e; } return d; }); });
  }

  function load() {
    var qs = "?limit=" + st.limit + "&offset=" + st.offset + "&q=" + encodeURIComponent(st.q) + "&status=" + encodeURIComponent(st.status);
    $("ccaBody").innerHTML = '<tr><td colspan="6" style="text-align:center;padding:20px;color:#888">Loading…</td></tr>';
    call("GET", "/api/clubcard/admin/members" + qs).then(function (d) {
      st.total = d.total;
      $("ccaTotal").textContent = d.stats.total; $("ccaActive").textContent = d.stats.active; $("ccaSuspended").textContent = d.stats.suspended;
      $("ccaBody").innerHTML = d.members.length ? d.members.map(function (m) {
        return '<tr data-uid="' + esc(m.userId) + '" style="cursor:pointer"><td>' + esc(m.name) + "<br><small style=\"color:#777\">" + esc(m.email) + "</small></td><td class=\"mono\">" + esc(m.membershipNumberDisplay) +
          "</td><td>" + (m.status === "active" ? "Active" : '<b style="color:var(--rust)">Suspended</b>') + "</td><td>" + esc(m.points) + "</td><td>" + esc(when(m.memberSince)) + '</td><td><button class="btn btn-outline btn-sm" data-open="' + esc(m.userId) + '">View</button></td></tr>';
      }).join("") : '<tr><td colspan="6" style="text-align:center;padding:20px;color:#888">No Clubcard members match.</td></tr>';
      var from = d.total ? st.offset + 1 : 0, to = Math.min(st.offset + st.limit, d.total);
      $("ccaPageInfo").textContent = from + "–" + to + " of " + d.total;
      $("ccaPrev").disabled = st.offset === 0; $("ccaNext").disabled = to >= d.total;
    }).catch(function (e) { $("ccaBody").innerHTML = '<tr><td colspan="6" style="color:var(--rust);padding:16px">' + esc(e.message) + "</td></tr>"; });
  }

  function openMember(uid) {
    st.selected = uid;
    var box = $("ccaDetail"); box.style.display = "block"; box.innerHTML = "Loading…";
    call("GET", "/api/clubcard/admin/members/" + encodeURIComponent(uid)).then(function (d) {
      var m = d.member, qr = window.MswQR.toSvg(window.MswQR.encode(m.qrPayload, { ecc: "Q" }), { border: 2, fg: "#0A1F52" });
      box.innerHTML =
        '<div style="display:flex;gap:18px;flex-wrap:wrap;align-items:flex-start">' +
        '<div style="width:170px;flex:none">' + qr + '<p class="hint" style="text-align:center;margin-top:6px">QR v' + esc(m.qrVersion) + "</p></div>" +
        '<div style="flex:1;min-width:240px"><h3 style="margin:0 0 4px">' + esc(m.name) + '</h3><div style="color:#666;font-size:13px">' + esc(m.email) + (m.phone ? " · " + esc(m.phone) : "") + "</div>" +
        '<p style="margin:10px 0"><b class="mono">' + esc(m.membershipNumberDisplay) + "</b><br>Status: <b>" + (m.status === "active" ? "Active" : "Suspended") + "</b>" + (m.statusReason ? " — " + esc(m.statusReason) : "") +
        "<br>Member since " + esc(when(m.memberSince)) + "<br>Points balance: <b>" + esc(m.points) + "</b> · earned " + esc(d.summary.earned) + " · redeemed " + esc(d.summary.redeemed) + "</p>" +
        '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
        (m.status === "active" ? '<button class="btn btn-danger btn-sm" data-act="suspend">Suspend card</button>' : '<button class="btn btn-dark btn-sm" data-act="activate">Reactivate card</button>') +
        '<button class="btn btn-outline btn-sm" data-act="reissue">Re-issue QR</button><button class="btn btn-outline btn-sm" data-act="adjust">Adjust points</button><button class="btn btn-outline btn-sm" data-act="close">Close</button></div></div></div>' +
        '<h4 style="margin:18px 0 6px">Reward transactions</h4>' + (d.transactions.length ? '<table><thead><tr><th>Date</th><th>Reason</th><th>Points</th><th>Balance</th></tr></thead><tbody>' +
          d.transactions.map(function (t) { return "<tr><td>" + esc(when(t.createdAt)) + "</td><td>" + esc(t.reason || t.type) + "</td><td>" + (t.points > 0 ? "+" : "") + esc(t.points) + "</td><td>" + esc(t.balanceAfter) + "</td></tr>"; }).join("") + "</tbody></table>" : '<p class="hint">No transactions yet.</p>') +
        '<h4 style="margin:18px 0 6px">Audit trail</h4>' + (d.audit.length ? '<table><thead><tr><th>When</th><th>Action</th><th>By</th><th>Points</th><th>Reason</th></tr></thead><tbody>' +
          d.audit.map(function (a) { return "<tr><td>" + esc(when(a.createdAt)) + "</td><td>" + esc(a.action.replace(/_/g, " ")) + "</td><td>" + esc(a.actor) + "</td><td>" + (a.points == null ? "" : (a.points > 0 ? "+" : "") + esc(a.points)) + "</td><td>" + esc(a.reason || "") + "</td></tr>"; }).join("") + "</tbody></table>" : '<p class="hint">No admin actions recorded.</p>');
      box.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }).catch(function (e) { box.textContent = e.message; });
  }

  function act(kind) {
    var uid = st.selected; if (!uid) return;
    if (kind === "close") { $("ccaDetail").style.display = "none"; return; }
    if (kind === "suspend") {
      var r = prompt("Reason for suspending this Clubcard (required, recorded in the audit trail):"); if (!r || !r.trim()) return;
      call("POST", "/api/clubcard/admin/members/" + uid + "/status", { status: "suspended", reason: r.trim() }).then(function () { toast("Clubcard suspended"); openMember(uid); load(); }).catch(function (e) { toast(e.message); });
    } else if (kind === "activate") {
      if (!confirm("Reactivate this Clubcard?")) return;
      call("POST", "/api/clubcard/admin/members/" + uid + "/status", { status: "active" }).then(function () { toast("Clubcard reactivated"); openMember(uid); load(); }).catch(function (e) { toast(e.message); });
    } else if (kind === "reissue") {
      var why = prompt("Why is the QR code being re-issued? (the old QR stops working immediately)"); if (why === null) return;
      call("POST", "/api/clubcard/admin/members/" + uid + "/regenerate-qr", { reason: why }).then(function () { toast("New QR issued"); openMember(uid); }).catch(function (e) { toast(e.message); });
    } else if (kind === "adjust") {
      var pts = prompt("Points to add (positive) or remove (negative):"); if (pts === null) return;
      var n = parseInt(pts, 10); if (!n) { toast("Enter a non-zero whole number"); return; }
      var reason = prompt("Reason (required, recorded with your admin identity):"); if (!reason || !reason.trim()) return;
      call("POST", "/api/rewards/admin/adjust", { userId: uid, points: n, reason: reason.trim() }).then(function () { toast("Adjustment recorded"); openMember(uid); load(); }).catch(function (e) { toast(e.message); });
    }
  }

  // ---------- scanning ----------
  function showScan(html, ok) {
    var el = $("ccaScanResult"); el.style.display = "block";
    el.style.borderColor = ok ? "var(--green)" : "var(--rust)"; el.innerHTML = html;
  }
  function scan(value) {
    value = String(value || "").trim(); if (!value) return;
    var body = /^MSW1\./i.test(value) ? { payload: value } : { membershipNumber: value };
    call("POST", "/api/clubcard/admin/scan", body).then(function (d) {
      var m = d.member;
      showScan('<b style="font-size:16px">' + (d.valid ? "✓ Valid Clubcard" : "✗ Card suspended") + "</b><br>" + esc(m.name) + " · <span class=\"mono\">" + esc(m.membershipNumberDisplay) + "</span><br>Points: <b>" + esc(m.points) + "</b>" +
        (d.valid ? "" : "<br>Do not honour this card." + (m.statusReason ? " (" + esc(m.statusReason) + ")" : "")) + '<br><button class="btn btn-outline btn-sm" style="margin-top:8px" data-open="' + esc(m.userId) + '">Open member</button>', d.valid);
    }).catch(function (e) { showScan("<b>✗ " + esc(e.status === 404 ? "Not a valid MyShopSwift Clubcard" : e.message) + "</b>", false); });
    $("ccaScanInput").value = ""; $("ccaScanInput").focus();
  }
  function stopCamera() { clearInterval(st.scanTimer); if (st.stream) st.stream.getTracks().forEach(function (t) { t.stop(); }); st.stream = null; $("ccaVideoWrap").style.display = "none"; }
  function startCamera() {
    if (!("BarcodeDetector" in window) || !navigator.mediaDevices) { toast("Camera scanning isn't supported in this browser — use a scanner or type the number."); return; }
    var det = new window.BarcodeDetector({ formats: ["qr_code"] }), v = $("ccaVideo");
    navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } }).then(function (s) {
      st.stream = s; v.srcObject = s; v.play(); $("ccaVideoWrap").style.display = "block";
      st.scanTimer = setInterval(function () { det.detect(v).then(function (c) { if (c.length) { stopCamera(); scan(c[0].rawValue); } }).catch(function () {}); }, 400);
    }).catch(function () { toast("Couldn't open the camera"); });
  }

  function init() {
    if (init.done) return; init.done = true;
    var timer;
    $("ccaSearch").addEventListener("input", function (e) { clearTimeout(timer); timer = setTimeout(function () { st.q = e.target.value.trim(); st.offset = 0; load(); }, 300); });
    $("ccaStatus").addEventListener("change", function (e) { st.status = e.target.value; st.offset = 0; load(); });
    $("ccaPrev").addEventListener("click", function () { st.offset = Math.max(0, st.offset - st.limit); load(); });
    $("ccaNext").addEventListener("click", function () { st.offset += st.limit; load(); });
    $("ccaRefresh").addEventListener("click", load);
    $("panel-clubcard").addEventListener("click", function (e) {
      var o = e.target.closest("[data-open]"), a = e.target.closest("[data-act]"), row = e.target.closest("tr[data-uid]");
      if (o) openMember(o.dataset.open); else if (a) act(a.dataset.act); else if (row) openMember(row.dataset.uid);
    });
    $("ccaScanForm").addEventListener("submit", function (e) { e.preventDefault(); scan($("ccaScanInput").value); });
    $("ccaCamera").addEventListener("click", function () { st.stream ? stopCamera() : startCamera(); });
  }

  window.MswClubcardAdmin = { load: function () { init(); load(); } };
})();
