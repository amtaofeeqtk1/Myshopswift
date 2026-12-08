/* Today's Fast Picks — admin management. All data comes from /api/admin/fast-picks*
 * (admin session required) and the existing catalogue at /api/products. */
(function () {
  "use strict";
  var st = { picks: [], counts: null, tz: "", date: "", loaded: false, busy: false, dragId: null };
  var $ = function (id) { return document.getElementById(id); };
  function esc(v) { return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function money(n) { return "£" + Number(n).toFixed(2); }
  function toast(m) { if (typeof showToast === "function") showToast(m); else alert(m); }
  function call(method, url, body) {
    return fetch(url, { method: method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin", cache: "no-store" })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { if (!r.ok) { var e = new Error(d.error || "Something went wrong"); e.status = r.status; throw e; } return d; }); });
  }
  function ordered() { return st.picks.slice().sort(function (a, b) { return a.order - b.order || a.id - b.id; }); }

  // ---------- list ----------
  function load() {
    $("fpList").innerHTML = '<div class="fp-empty">Loading…</div>';
    return call("GET", "/api/admin/fast-picks" + (st.date ? "?date=" + encodeURIComponent(st.date) : "")).then(function (d) {
      st.picks = d.picks; st.counts = d.counts; st.tz = d.timezone; st.loaded = true; render();
    }).catch(function (e) { $("fpList").innerHTML = '<div class="fp-empty" style="border-color:var(--rust)">' + esc(e.message) + '<br><br><button class="btn btn-outline btn-sm" data-fp="reload">Try again</button></div>'; });
  }

  var STATE_LABEL = { live: "Live", scheduled: "Scheduled", expired: "Expired", inactive: "Inactive" };
  function rowHtml(p, i, all) {
    var pr = p.product, off = p.state !== "live";
    return '<div class="fp-row' + (off ? " is-off" : "") + '" draggable="' + (st.date ? "false" : "true") + '" data-pid="' + p.productId + '">' +
      '<div class="fp-order" aria-label="Order controls"><button type="button" data-fp="up" data-pid="' + p.productId + '" aria-label="Move up"' + (i === 0 || st.date ? " disabled" : "") + '>▲</button><button type="button" data-fp="down" data-pid="' + p.productId + '" aria-label="Move down"' + (i === all.length - 1 || st.date ? " disabled" : "") + '>▼</button></div>' +
      (pr.image ? '<img class="fp-thumb" src="' + esc(pr.image) + '" alt="" loading="lazy">' : '<div class="fp-thumb"></div>') +
      '<div><div class="fp-name">' + esc(pr.name) + '</div><div class="fp-meta"><span class="fp-price">' + money(pr.price) + '</span>' + (pr.category ? "<span>" + esc(pr.category) + "</span>" : "") +
        '<span class="fp-badge ' + (pr.available ? "ok" : "sold") + '">' + (pr.available ? "In stock" : "Sold out") + '</span><span class="fp-badge ' + esc(p.state) + '">' + STATE_LABEL[p.state] + "</span></div></div>" +
      '<div class="fp-actions"><button class="btn btn-outline btn-sm" data-fp="toggle" data-pid="' + p.productId + '">' + (p.isActive ? "Deactivate" : "Activate") + '</button><button class="btn btn-outline btn-sm" data-fp="sched" data-pid="' + p.productId + '">Schedule</button><button class="btn btn-danger btn-sm" data-fp="remove" data-pid="' + p.productId + '">Remove</button></div>' +
      '<div class="fp-sched" id="fpSched' + p.productId + '" style="display:none"><label>Starts<input type="datetime-local" id="fpS' + p.productId + '" value="' + esc(p.startLocal || "") + '"></label><label>Ends<input type="datetime-local" id="fpE' + p.productId + '" value="' + esc(p.endLocal || "") + '"></label>' +
        '<button class="btn btn-dark btn-sm" data-fp="savesched" data-pid="' + p.productId + '">Save schedule</button><button class="btn btn-outline btn-sm" data-fp="clearsched" data-pid="' + p.productId + '">Always show</button><span class="fp-hint">Times are ' + esc(st.tz) + ".</span></div></div>";
  }
  function render() {
    var c = st.counts || {};
    $("fpChips").innerHTML = ["live", "scheduled", "expired", "inactive"].map(function (k) { return '<span class="fp-chip"><b>' + (c[k] || 0) + "</b>" + STATE_LABEL[k] + "</span>"; }).join("");
    var list = ordered();
    $("fpDateNote").textContent = st.date ? "Showing picks that are live at some point on " + st.date + " (" + st.tz + "). Reordering is disabled in this view." : "";
    $("fpList").innerHTML = list.length ? list.map(function (p, i) { return rowHtml(p, i, list); }).join("")
      : '<div class="fp-empty"><h3>' + (st.date ? "Nothing scheduled for that day" : "No Today’s Fast Picks yet") + "</h3><p>" + (st.date ? "Clear the date to see every pick." : "Add products from your catalogue to feature them on the homepage and in the app.") + "</p>" + (st.date ? "" : '<button class="btn btn-dark" data-fp="add">Add to Today’s Fast Picks</button>') + "</div>";
  }

  function mutate(promise, okMsg) {
    if (st.busy) return; st.busy = true;
    return promise.then(function () { if (okMsg) toast(okMsg); return load(); }).catch(function (e) { toast(e.message); return load(); }).then(function () { st.busy = false; });
  }
  function move(pid, delta) {
    var ids = ordered().map(function (p) { return p.productId; }), i = ids.indexOf(pid), j = i + delta;
    if (i < 0 || j < 0 || j >= ids.length) return;
    ids.splice(j, 0, ids.splice(i, 1)[0]); saveOrder(ids);
  }
  function saveOrder(ids) { mutate(call("PUT", "/api/admin/fast-picks/order", { productIds: ids }), "Order saved"); }

  function onClick(e) {
    var b = e.target.closest("[data-fp]"); if (!b) return;
    var pid = Number(b.dataset.pid), k = b.dataset.fp, pick = st.picks.find(function (p) { return p.productId === pid; });
    if (k === "add") openPicker(); else if (k === "preview") openPreview(); else if (k === "reload") load();
    else if (k === "up") move(pid, -1); else if (k === "down") move(pid, 1);
    else if (k === "toggle") mutate(call("PATCH", "/api/admin/fast-picks/" + pid, { isActive: !pick.isActive }), pick.isActive ? "Deactivated" : "Activated");
    else if (k === "sched") { var el = $("fpSched" + pid); el.style.display = el.style.display === "none" ? "flex" : "none"; }
    else if (k === "savesched") mutate(call("PATCH", "/api/admin/fast-picks/" + pid, { startAt: $("fpS" + pid).value || null, endAt: $("fpE" + pid).value || null }), "Schedule saved");
    else if (k === "clearsched") mutate(call("PATCH", "/api/admin/fast-picks/" + pid, { startAt: null, endAt: null }), "Now always shown while active");
    else if (k === "remove") { if (confirm("Remove “" + pick.product.name + "” from Today’s Fast Picks?\n\nThe product stays in your catalogue.")) mutate(call("DELETE", "/api/admin/fast-picks/" + pid), "Removed"); }
  }

  // drag & drop reordering (desktop); the arrow buttons cover touch devices
  function onDragStart(e) { var r = e.target.closest(".fp-row"); if (!r) return; st.dragId = Number(r.dataset.pid); r.classList.add("dragging"); e.dataTransfer.effectAllowed = "move"; try { e.dataTransfer.setData("text/plain", String(st.dragId)); } catch (_) {} }
  function onDragOver(e) { var r = e.target.closest(".fp-row"); if (!r || st.dragId == null) return; e.preventDefault(); document.querySelectorAll(".fp-row.drop-target").forEach(function (x) { x.classList.remove("drop-target"); }); r.classList.add("drop-target"); }
  function onDrop(e) {
    var r = e.target.closest(".fp-row"); if (!r || st.dragId == null) return; e.preventDefault();
    var ids = ordered().map(function (p) { return p.productId; }), from = ids.indexOf(st.dragId), to = ids.indexOf(Number(r.dataset.pid));
    st.dragId = null; if (from < 0 || to < 0 || from === to) { render(); return; }
    ids.splice(to, 0, ids.splice(from, 1)[0]); saveOrder(ids);
  }
  function onDragEnd() { st.dragId = null; document.querySelectorAll(".fp-row.dragging,.fp-row.drop-target").forEach(function (x) { x.classList.remove("dragging", "drop-target"); }); }

  // ---------- modals ----------
  function overlay(html) {
    var o = document.createElement("div"); o.className = "fp-overlay"; o.setAttribute("role", "dialog"); o.setAttribute("aria-modal", "true"); o.innerHTML = html;
    function close() { o.remove(); document.removeEventListener("keydown", key); } function key(e) { if (e.key === "Escape") close(); }
    o.addEventListener("click", function (e) { if (e.target === o || e.target.closest("[data-close]")) close(); });
    document.addEventListener("keydown", key); document.body.appendChild(o); o._close = close; return o;
  }

  function openPreview() {
    var o = overlay('<div class="fp-modal"><header><h3>Preview — what customers see right now</h3><button class="btn btn-outline btn-sm" data-close>Close</button></header><div class="fp-body" id="fpPrevBody">Loading…</div><footer><span class="fp-hint">Live picks only: active, started and not yet ended. Same data the website and the app use.</span></footer></div>');
    fetch("/api/fast-picks", { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (d) {
      $("fpPrevBody").innerHTML = d.picks.length ? '<div class="fp-preview"><h4>TODAY\'S FAST PICKS</h4>' + d.picks.map(function (p) { return '<div class="r"><span>' + esc(p.name) + (p.available ? "" : ' <small style="color:var(--rust)">(sold out)</small>') + '</span><span class="p">' + money(p.price) + "</span></div>"; }).join("") + "</div>"
        : '<div class="fp-empty">Nothing is live, so the section is hidden on the website and in the app.</div>';
    }).catch(function () { $("fpPrevBody").textContent = "Could not load the preview."; });
  }

  function openPicker() {
    var taken = {}; st.picks.forEach(function (p) { taken[p.productId] = true; });
    var chosen = {}, products = [], cats = {};
    var o = overlay('<div class="fp-modal"><header><h3>Add to Today’s Fast Picks</h3><button class="btn btn-outline btn-sm" data-close>Cancel</button></header><div class="fp-body">' +
      '<div class="fp-filters"><input id="fpQ" placeholder="Search by product name or category" autocomplete="off"><select id="fpCat"><option value="">All categories</option></select><label class="fp-hint" style="display:flex;gap:5px;align-items:center"><input type="checkbox" id="fpStock"> In stock only</label></div>' +
      '<div id="fpProducts">Loading products…</div>' +
      '<details style="margin-top:12px"><summary class="fp-hint" style="cursor:pointer">Optional: schedule these picks (' + esc(st.tz) + ')</summary><div class="fp-sched" style="border:none"><label>Starts<input type="datetime-local" id="fpAddS"></label><label>Ends<input type="datetime-local" id="fpAddE"></label><span class="fp-hint">Leave empty to show straight away with no end.</span></div></details>' +
      '</div><footer><span class="fp-hint" id="fpCount">0 selected</span><button class="btn btn-dark" id="fpConfirm" disabled>Add &amp; publish</button></footer></div>');
    function visible() {
      var q = $("fpQ").value.trim().toLowerCase(), c = $("fpCat").value, stock = $("fpStock").checked;
      return products.filter(function (p) { return (!q || p.name.toLowerCase().indexOf(q) > -1 || String(p.cat || "").toLowerCase().indexOf(q) > -1) && (!c || p.cat === c) && (!stock || p.available !== false); });
    }
    function draw() {
      var list = visible();
      $("fpProducts").innerHTML = list.length ? list.map(function (p) {
        var t = taken[p.id], img = p.image ? '<img src="' + esc(p.image) + '" alt="" loading="lazy">' : "<div></div>";
        return '<label class="fp-pick' + (t ? " taken" : "") + '"><input type="checkbox" data-pid="' + p.id + '"' + (t ? " disabled" : "") + (chosen[p.id] ? " checked" : "") + ">" + img +
          '<div><div class="fp-name">' + esc(p.name) + '</div><div class="fp-meta"><span>' + esc(p.cat || "") + "</span>" + (t ? '<span class="fp-badge ok">Already added</span>' : "") + '</div></div><div style="text-align:right"><div class="fp-price">' + money(p.price) + '</div><span class="fp-badge ' + (p.available !== false ? "ok" : "sold") + '">' + (p.available !== false ? "In stock" : "Sold out") + "</span></div></label>";
      }).join("") : '<div class="fp-empty">No products match.</div>';
      var n = Object.keys(chosen).length; $("fpCount").textContent = n + " selected"; $("fpConfirm").disabled = !n;
    }
    fetch("/api/products", { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (d) {
      products = d.products || []; products.forEach(function (p) { if (p.cat) cats[p.cat] = true; });
      $("fpCat").innerHTML = '<option value="">All categories</option>' + Object.keys(cats).sort().map(function (c) { return '<option value="' + esc(c) + '">' + esc(c) + "</option>"; }).join("");
      draw();
    }).catch(function () { $("fpProducts").innerHTML = '<div class="fp-empty">Could not load your catalogue. Close and try again.</div>'; });
    ["fpQ", "fpCat", "fpStock"].forEach(function (id) { $(id).addEventListener("input", draw); $(id).addEventListener("change", draw); });
    $("fpProducts").addEventListener("change", function (e) { var c = e.target.closest("input[data-pid]"); if (!c) return; if (c.checked) chosen[c.dataset.pid] = true; else delete chosen[c.dataset.pid]; var n = Object.keys(chosen).length; $("fpCount").textContent = n + " selected"; $("fpConfirm").disabled = !n; });
    $("fpConfirm").addEventListener("click", function () {
      var ids = Object.keys(chosen).map(Number); if (!ids.length) return;
      var body = { productIds: ids }, s = $("fpAddS").value, en = $("fpAddE").value; if (s) body.startAt = s; if (en) body.endAt = en;
      $("fpConfirm").disabled = true; $("fpConfirm").textContent = "Publishing…";
      call("POST", "/api/admin/fast-picks", body).then(function (r) {
        var msg = r.added.length + " added" + (r.skipped.length ? " · " + r.skipped.length + " skipped (already added or no longer in the catalogue)" : "");
        o._close(); toast(msg); return load();
      }).catch(function (e) { toast(e.message); $("fpConfirm").disabled = false; $("fpConfirm").textContent = "Add & publish"; });
    });
  }

  function init() {
    if (init.done) return; init.done = true;
    var p = $("panel-fastpicks");
    p.addEventListener("click", onClick);
    var list = $("fpList"); list.addEventListener("dragstart", onDragStart); list.addEventListener("dragover", onDragOver); list.addEventListener("drop", onDrop); list.addEventListener("dragend", onDragEnd);
    $("fpDate").addEventListener("change", function (e) { st.date = e.target.value; load(); });
    $("fpDateClear").addEventListener("click", function () { $("fpDate").value = ""; st.date = ""; load(); });
  }
  window.MswFastPicksAdmin = { load: function () { init(); return load(); } };
})();
