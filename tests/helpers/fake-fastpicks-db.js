"use strict";
// In-memory stand-in for fast_picks + products, understanding exactly the SQL
// fast-picks.js issues. Proves application logic (validation, duplicates, ordering,
// scheduling, security); the SQL itself must be exercised on real PostgreSQL.
const norm = s => s.replace(/\s+/g, " ").trim();
const tick = () => new Promise(r => setImmediate(r));

function createFakeDb({ products = [] } = {}) {
  const state = { products: products.map(p => ({ available: true, category: "", old_price: null, image: "", ...p })), fast_picks: [], seq: 0 };
  const uniq = () => Object.assign(new Error("duplicate key"), { code: "23505" });
  async function run(sql, params = []) {
    const q = norm(sql); await tick();
    if (/^(CREATE|BEGIN|COMMIT|ROLLBACK|SELECT pg_advisory_xact_lock)/.test(q)) return { rows: [] };
    if (q.startsWith("SELECT f.id, f.product_id")) {
      return { rows: state.fast_picks.slice().sort((a, b) => a.display_order - b.display_order || a.id - b.id).map(f => {
        const p = state.products.find(x => x.id === f.product_id); return { ...f, name: p.name, category: p.category, price: p.price, old_price: p.old_price, image: p.image, available: p.available };
      }) };
    }
    if (q.startsWith("SELECT id FROM products WHERE id = ANY")) return { rows: state.products.filter(p => params[0].includes(p.id)).map(p => ({ id: p.id })) };
    if (q.startsWith("SELECT COALESCE(MAX(display_order)")) return { rows: [{ m: Math.max(0, ...state.fast_picks.map(f => f.display_order)) }] };
    if (q.startsWith("INSERT INTO fast_picks")) {
      const [product_id, display_order, is_active, start_at, end_at] = params;
      if (state.fast_picks.some(f => f.product_id === product_id)) return { rows: [] };
      if (start_at && end_at && end_at <= start_at) throw Object.assign(new Error("check violation"), { code: "23514" });
      const row = { id: ++state.seq, product_id, display_order, is_active, start_at, end_at, created_at: new Date(), updated_at: new Date() };
      state.fast_picks.push(row); return { rows: [{ id: row.id }] };
    }
    if (q.startsWith("SELECT * FROM fast_picks WHERE product_id = $1")) return { rows: state.fast_picks.filter(f => f.product_id === params[0]).map(f => ({ ...f })) };
    if (q.startsWith("UPDATE fast_picks SET display_order = t.ord")) {
      params[0].forEach((pid, i) => { state.fast_picks.find(f => f.product_id === pid).display_order = i + 1; }); return { rows: [] };
    }
    if (q.startsWith("UPDATE fast_picks SET")) {
      const row = state.fast_picks.find(f => f.product_id === params[0]);
      for (const m of q.matchAll(/(\w+) = \$(\d+)/g)) row[m[1]] = params[Number(m[2]) - 1];
      row.updated_at = new Date(); return { rows: [] };
    }
    if (q.startsWith("SELECT product_id FROM fast_picks")) return { rows: state.fast_picks.map(f => ({ product_id: f.product_id })) };
    if (q.startsWith("DELETE FROM fast_picks WHERE product_id = $1")) {
      const i = state.fast_picks.findIndex(f => f.product_id === params[0]);
      if (i < 0) return { rows: [] }; const [r] = state.fast_picks.splice(i, 1); return { rows: [{ id: r.id }] };
    }
    throw new Error("fake-fastpicks-db: unhandled SQL: " + q.slice(0, 120));
  }
  let snap = null;
  return {
    state,
    deleteProduct(id) { state.products = state.products.filter(p => p.id !== id); state.fast_picks = state.fast_picks.filter(f => f.product_id !== id); }, // ON DELETE CASCADE
    query: run,
    async connect() {
      return { async query(sql, params) { const q = norm(sql); if (q === "BEGIN") snap = JSON.stringify(state); const r = await run(sql, params); if (q === "ROLLBACK" && snap) { const s = JSON.parse(snap, (k, v) => (/_at$/.test(k) && v ? new Date(v) : v)); state.fast_picks = s.fast_picks; state.seq = s.seq; } return r; }, release() {} };
    }
  };
}
module.exports = { createFakeDb };
