"use strict";

const OUTWARD = /^(?:[A-PR-UWYZ][0-9][0-9A-HJKPSTUW]?|[A-PR-UWYZ][A-HK-Y][0-9][0-9ABEHMNPRVWXY]?)$/;
const INWARD = /^[0-9][ABD-HJLNP-UW-Z]{2}$/;

function postcodeRule(value) {
  if (typeof value !== "string" || value.length > 30) return null;
  const key = value.toUpperCase().replace(/\s/g, "");
  if (key === "GIR0AA") return { postcode: key, outward: "GIR", kind: "full" };
  if (key.length > 3 && OUTWARD.test(key.slice(0, -3)) && INWARD.test(key.slice(-3))) {
    return { postcode: key, outward: key.slice(0, -3), kind: "full" };
  }
  if (OUTWARD.test(key)) return { postcode: key, outward: key, kind: "outward" };
  return null;
}

function fullPostcode(value) {
  const rule = postcodeRule(value);
  return rule?.kind === "full" ? rule : null;
}

function overlaps(a, b) {
  if (!a || !b) return false;
  return a.postcode === b.postcode ||
    (a.outward === b.outward && (a.kind === "outward" || b.kind === "outward"));
}

function validateZone(input) {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 120) throw new Error("Enter a zone name of up to 120 characters.");
  const rawFee = String(input.fee ?? "").trim();
  if (!/^\d{1,8}(?:\.\d{1,2})?$/.test(rawFee)) throw new Error("Enter a non-negative fee with up to two decimal places.");
  if (typeof input.active !== "boolean") throw new Error("Choose whether the zone is active.");
  const entries = Array.isArray(input.postcodes) ? input.postcodes : typeof input.postcodes === "string" ? input.postcodes.split(/[,\n\r]+/) : [];
  const rules = [];
  for (const entry of entries) {
    if (typeof entry === "string" && !entry.trim()) continue;
    const rule = postcodeRule(entry);
    if (!rule) throw new Error(`Invalid UK postcode rule: ${String(entry).slice(0, 30)}`);
    if (rules.some(r => r.postcode === rule.postcode)) continue;
    if (rules.some(r => overlaps(r, rule))) throw new Error(`Redundant postcode coverage: ${rule.postcode}`);
    rules.push(rule);
  }
  if (!rules.length) throw new Error("Enter at least one UK postcode or outward code.");
  return { name, fee: rawFee, active: input.active, rules };
}

function createDeliveryZones(db) {
  async function lookup(postcode) {
    const rule = fullPostcode(postcode);
    if (!rule) return { valid: false, zone: null };
    const result = await db.query(`SELECT DISTINCT z.id,z.name,z.fee FROM delivery_zones z
      JOIN delivery_zone_postcodes r ON r.zone_id=z.id
      WHERE z.active=true AND (r.postcode=$1 OR (r.kind='outward' AND r.outward=$2))`, [rule.postcode, rule.outward]);
    return { valid: true, zone: result.rows.length === 1 ? result.rows[0] : null };
  }

  async function calculate(userId, subtotal, postcode) {
    const { valid, zone } = await lookup(postcode);
    if (!valid) return { available: false, error: "Enter a valid full UK postcode." };
    if (!zone) return { available: false, error: "Delivery is not currently available to this postcode." };
    const coverage = { available: true, zone: { id: zone.id, name: zone.name } };
    if (subtotal > 100) return { ...coverage, fee: 0, reason: "Order over £100" };
    const result = await db.query(`SELECT COUNT(*)::int AS n FROM orders WHERE user_id = $1 AND status != 'awaiting_payment'`, [userId]);
    if (result.rows[0].n === 0) return { ...coverage, fee: 0, reason: "First order" };
    return { ...coverage, fee: Number(zone.fee), reason: null };
  }

  async function list(client = db) {
    const zones = (await client.query(`SELECT id,name,fee,active,created_at,updated_at FROM delivery_zones ORDER BY name,id`)).rows;
    const rules = (await client.query(`SELECT zone_id,postcode,kind,outward FROM delivery_zone_postcodes ORDER BY postcode`)).rows;
    return zones.map(z => ({ ...z, fee: Number(z.fee), postcodes: rules.filter(r => String(r.zone_id) === String(z.id)).map(r => r.postcode) }));
  }

  async function change(id, input, operation) {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      // Serialize zone changes so two simultaneous edits cannot create overlapping coverage.
      await client.query("LOCK TABLE delivery_zones IN EXCLUSIVE MODE");
      const zones = await list(client);
      const current = zones.find(z => String(z.id) === String(id));
      if (operation !== "create" && !current) throw Object.assign(new Error("Zone not found."), { status: 404 });
      if (operation === "delete") {
        await client.query("DELETE FROM delivery_zones WHERE id=$1", [id]);
      } else {
        const values = validateZone(operation === "status" ? { ...current, active: input.active } : input);
        if (values.active) {
          for (const zone of zones) {
            if (!zone.active || String(zone.id) === String(id)) continue;
            if (zone.postcodes.some(p => values.rules.some(r => overlaps(postcodeRule(p), r)))) {
              throw Object.assign(new Error(`Postcode coverage overlaps active zone ${zone.name}.`), { status: 409 });
            }
          }
        }
        let zoneId = id;
        if (operation === "create") {
          zoneId = (await client.query(`INSERT INTO delivery_zones(name,fee,active) VALUES($1,$2,$3) RETURNING id`, [values.name, values.fee, values.active])).rows[0].id;
        } else {
          await client.query(`UPDATE delivery_zones SET name=$1,fee=$2,active=$3,updated_at=NOW() WHERE id=$4`, [values.name, values.fee, values.active, id]);
          await client.query("DELETE FROM delivery_zone_postcodes WHERE zone_id=$1", [id]);
        }
        for (const rule of values.rules) {
          await client.query(`INSERT INTO delivery_zone_postcodes(zone_id,postcode,kind,outward) VALUES($1,$2,$3,$4)`, [zoneId, rule.postcode, rule.kind, rule.outward]);
        }
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  function mount(app, requireAdmin) {
    const handle = fn => async (req, res) => {
      try { await fn(req, res); }
      catch (error) { res.status(error.status || (error.message?.startsWith("Invalid UK postcode") || error.message?.startsWith("Redundant postcode") || error.message?.startsWith("Enter ") || error.message?.startsWith("Choose ") ? 400 : 500)).json({ error: error.status || /^(Invalid UK postcode|Redundant postcode|Enter |Choose )/.test(error.message) ? error.message : "Could not save delivery zones." }); }
    };
    app.get("/api/admin/delivery-zones", requireAdmin, handle(async (_req, res) => res.json({ zones: await list() })));
    for (const [method, path, operation] of [["post", "/api/admin/delivery-zones", "create"], ["put", "/api/admin/delivery-zones/:id", "update"], ["patch", "/api/admin/delivery-zones/:id/status", "status"], ["delete", "/api/admin/delivery-zones/:id", "delete"]]) {
      app[method](path, requireAdmin, handle(async (req, res) => {
        if (operation !== "create" && !/^\d+$/.test(req.params.id)) return res.status(400).json({ error: "Invalid zone ID." });
        await change(req.params.id, req.body || {}, operation);
        res.json({ zones: await list() });
      }));
    }
  }
  return { lookup, calculate, list, change, mount };
}

module.exports = { postcodeRule, fullPostcode, overlaps, validateZone, createDeliveryZones };
