"use strict";

const crypto = require("crypto");
const { withTransformation } = require("./cloudinary");

const CONSENT_VERSION = "newsletter-consent-v1";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const safeEmail = value => typeof value === "string" && value.trim().length <= 254 && EMAIL_RE.test(value.trim());
const escapeHtml = value => String(value || "").replace(/[&<>"']/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]));
const csvCell = value => {
  let text = String(value ?? "");
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
};
const cleanUrl = value => {
  if (!value) return "";
  try { const u = new URL(String(value).trim()); return ["https:", "http:"].includes(u.protocol) ? u.href : ""; }
  catch { return ""; }
};

function renderMarkdown(source) {
  const safe = escapeHtml(String(source || "").slice(0, 30000));
  return safe.split(/\n{2,}/).map(block => {
    const lines = block.split("\n");
    const inline = text => text
      .replace(/\[([^\]]{1,300})\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" rel="nofollow noopener" style="color:#0F2A6B;text-decoration:underline;">$1</a>')
      .replace(/\*\*([^*\n]{1,500})\*\*/g, "<strong>$1</strong>")
      .replace(/_([^_\n]{1,500})_/g, "<em>$1</em>");
    if (lines.every(line => /^\s*[-*]\s+/.test(line))) {
      return `<ul style="padding-left:22px;margin:0 0 14px;">${lines.map(line => `<li style="margin:4px 0;">${inline(line.replace(/^\s*[-*]\s+/, ""))}</li>`).join("")}</ul>`;
    }
    return `<p style="font-size:15px;line-height:1.7;color:#34415a;margin:0 0 14px;">${lines.map(inline).join("<br>")}</p>`;
  }).join("");
}

function plainFromMarkdown(source) {
  return String(source || "").replace(/\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/g, "$1").replace(/[\*_]/g, "").slice(0, 30000);
}

function cleanCampaign(body) {
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 120) : "";
  const subject = typeof body.subject === "string" ? body.subject.trim().replace(/[\r\n\t]/g, " ").slice(0, 180) : "";
  const heading = typeof body.heading === "string" ? body.heading.trim().slice(0, 180) : "";
  const message = typeof body.message === "string" ? body.message.trim().slice(0, 30000) : "";
  const bannerUrl = cleanUrl(body.bannerUrl);
  const ctaLabel = typeof body.ctaLabel === "string" ? body.ctaLabel.trim().slice(0, 60) : "";
  const ctaUrl = cleanUrl(body.ctaUrl);
  if (!name || !subject || !heading || !message) return { error: "Campaign name, subject, heading and message are required" };
  if (body.bannerUrl && (typeof body.bannerUrl !== "string" || !bannerUrl)) return { error: "Promotional image must use an http or https URL" };
  if (bannerUrl.length > 1000) return { error: "Promotional image link is too long" };
  if ((ctaLabel || body.ctaUrl) && (!ctaLabel || !ctaUrl)) return { error: "Enter both a button label and a valid http or https link" };
  return { value: { name, subject, heading, message, bannerUrl, ctaLabel, ctaUrl } };
}

// Cloudinary images are delivered resized for email (max 1200px wide, auto quality) and WebP
// is converted to JPG because several desktop email clients cannot display WebP. Any other
// URL (manually entered, older campaigns) is used exactly as saved.
function emailImageUrl(url) {
  if (!url) return "";
  const transform = /\.webp(\?.*)?$/i.test(url) ? "f_jpg,q_auto,c_limit,w_1200" : "q_auto,c_limit,w_1200";
  return withTransformation(url, transform);
}

function buildEmail(campaign, { websiteUrl, contactEmail, unsubscribeUrl }) {
  const banner = campaign.banner_url || campaign.bannerUrl;
  const ctaLabel = campaign.cta_label || campaign.ctaLabel;
  const ctaUrl = campaign.cta_url || campaign.ctaUrl;
  const heading = campaign.heading || "News from MyShopSwift";
  const message = campaign.message_markdown || campaign.message || "";
  const bannerSrc = emailImageUrl(banner);
  const html = `<!doctype html><html><body style="margin:0;background:#f2f4f8;padding:24px 10px;font-family:Arial,Helvetica,sans-serif;color:#14264f;"><div style="max-width:620px;margin:0 auto;background:#fff;border:1px solid #e3e7ef;border-radius:12px;overflow:hidden;"><header style="padding:22px;text-align:center;border-bottom:3px solid #e97824;"><a href="${escapeHtml(websiteUrl)}" style="color:#0F2A6B;font-size:25px;font-weight:bold;text-decoration:none;">MyShopSwift</a><div style="font-size:11px;letter-spacing:1.5px;margin-top:6px;">SHOP EASY · ORDER FAST · DELIVERED SWIFT</div></header><main style="padding:28px 30px;"><h1 style="font-size:24px;line-height:1.3;color:#0F2A6B;margin:0 0 18px;">${escapeHtml(heading)}</h1>${bannerSrc ? `<img src="${escapeHtml(bannerSrc)}" alt="${escapeHtml(heading)}" width="560" border="0" style="display:block;width:100%;max-width:100%;height:auto;border:0;outline:none;text-decoration:none;border-radius:8px;margin:0 0 20px;">` : ""}${renderMarkdown(message)}${ctaLabel && ctaUrl ? `<p style="text-align:center;margin:24px 0;"><a href="${escapeHtml(ctaUrl)}" style="display:inline-block;background:#C2410C;color:#fff;padding:13px 24px;border-radius:5px;font-weight:bold;text-decoration:none;">${escapeHtml(ctaLabel)}</a></p>` : ""}</main><footer style="background:#f7f8fb;border-top:1px solid #e5e9f1;padding:18px 24px;text-align:center;color:#68738a;font-size:12px;line-height:1.8;"><a href="${escapeHtml(websiteUrl)}" style="color:#0F2A6B;">myshopswift.co.uk</a> · <a href="mailto:${escapeHtml(contactEmail)}" style="color:#0F2A6B;">Contact us</a><br><a href="${escapeHtml(websiteUrl)}/privacy.html" style="color:#0F2A6B;">Privacy Policy</a> · <a href="${escapeHtml(unsubscribeUrl)}" style="color:#0F2A6B;">Unsubscribe</a></footer></div></body></html>`;
  const text = `${heading}\n\n${plainFromMarkdown(message)}${banner ? `\n\nPromotional image: ${banner}` : ""}${ctaLabel && ctaUrl ? `\n\n${ctaLabel}: ${ctaUrl}` : ""}\n\nMyShopSwift · ${websiteUrl}\nPrivacy Policy: ${websiteUrl}/privacy.html\nUnsubscribe: ${unsubscribeUrl}`;
  return { html, text };
}

function createNewsletter({ db, mailer, publicUrl, contactEmail, adminEmail, deliveryWebhookSecret = "", sendRateMs = 1000, retryLimit = 3 }) {
  sendRateMs = Number.isFinite(Number(sendRateMs)) ? Math.max(1000, Math.floor(Number(sendRateMs))) : 1000;
  retryLimit = Number.isFinite(Number(retryLimit)) ? Math.max(1, Math.min(10, Math.floor(Number(retryLimit)))) : 3;
  let workerBusy = false;
  let workerTimer = null;
  const baseUrl = String(publicUrl || "http://localhost:3000").replace(/\/$/, "");

  async function ensureSchema() {
    await db.query(`CREATE TABLE IF NOT EXISTS newsletter_subscribers (
      id UUID PRIMARY KEY, email TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','unsubscribed','suppressed')),
      source TEXT NOT NULL, consent_at TIMESTAMPTZ NOT NULL, consent_version TEXT NOT NULL,
      first_order_coupon_code TEXT UNIQUE, coupon_redeemed_order_id TEXT, coupon_email_sent_at TIMESTAMPTZ, coupon_email_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await db.query(`CREATE TABLE IF NOT EXISTS newsletter_consent_events (
      id BIGSERIAL PRIMARY KEY, subscriber_id UUID NOT NULL REFERENCES newsletter_subscribers(id), action TEXT NOT NULL CHECK(action IN ('subscribed','unsubscribed','suppressed')),
      occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), source TEXT NOT NULL, consent_version TEXT NOT NULL
    )`);
    await db.query(`CREATE TABLE IF NOT EXISTS newsletter_suppressions (
      email TEXT PRIMARY KEY, reason TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await db.query(`CREATE TABLE IF NOT EXISTS newsletter_campaigns (
      id UUID PRIMARY KEY, name TEXT NOT NULL, subject TEXT NOT NULL, heading TEXT NOT NULL, message_markdown TEXT NOT NULL,
      banner_url TEXT NOT NULL DEFAULT '', cta_label TEXT NOT NULL DEFAULT '', cta_url TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','queued','sending','sent','partial','failed')),
      recipient_count INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      started_at TIMESTAMPTZ, completed_at TIMESTAMPTZ
    )`);
    await db.query(`CREATE TABLE IF NOT EXISTS newsletter_campaign_recipients (
      id UUID PRIMARY KEY, campaign_id UUID NOT NULL REFERENCES newsletter_campaigns(id), subscriber_id UUID NOT NULL REFERENCES newsletter_subscribers(id),
      email_snapshot TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','sending','sent','failed','suppressed')),
      attempts INTEGER NOT NULL DEFAULT 0, retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), error_code TEXT,
      smtp_accepted_at TIMESTAMPTZ, delivery_status TEXT NOT NULL DEFAULT 'unknown' CHECK(delivery_status IN ('unknown','accepted','delivered','bounced','complaint')),
      provider_message_id TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(campaign_id, subscriber_id)
    )`);
    await db.query(`CREATE TABLE IF NOT EXISTS newsletter_unsubscribe_tokens (
      token_hash TEXT PRIMARY KEY, subscriber_id UUID NOT NULL REFERENCES newsletter_subscribers(id), campaign_id UUID REFERENCES newsletter_campaigns(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), used_at TIMESTAMPTZ
    )`);
    await db.query("CREATE INDEX IF NOT EXISTS newsletter_subscribers_status_email_idx ON newsletter_subscribers(status, email)");
    await db.query("CREATE INDEX IF NOT EXISTS newsletter_campaigns_status_created_idx ON newsletter_campaigns(status, created_at)");
    await db.query("CREATE INDEX IF NOT EXISTS newsletter_recipients_campaign_status_idx ON newsletter_campaign_recipients(campaign_id, status, retry_at)");
    await db.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS newsletter_discount NUMERIC(10,2) NOT NULL DEFAULT 0");
    await db.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS newsletter_coupon_code TEXT");
    await db.query("ALTER TABLE newsletter_subscribers ADD COLUMN IF NOT EXISTS coupon_email_error TEXT");
    await db.query("ALTER TABLE newsletter_campaign_recipients ADD COLUMN IF NOT EXISTS delivery_status TEXT NOT NULL DEFAULT 'unknown'");
    await db.query("ALTER TABLE newsletter_campaign_recipients ADD COLUMN IF NOT EXISTS provider_message_id TEXT");
    await db.query("CREATE INDEX IF NOT EXISTS newsletter_recipients_provider_message_idx ON newsletter_campaign_recipients(provider_message_id) WHERE provider_message_id IS NOT NULL");
    await db.query(`CREATE TABLE IF NOT EXISTS newsletter_delivery_events (
      id BIGSERIAL PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, provider_message_id TEXT, email TEXT NOT NULL,
      event_type TEXT NOT NULL CHECK(event_type IN ('delivered','bounced','complaint')), received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await db.query("CREATE UNIQUE INDEX IF NOT EXISTS orders_newsletter_coupon_active_uq ON orders(newsletter_coupon_code) WHERE newsletter_coupon_code IS NOT NULL AND status <> 'cancelled'");
    if (!workerTimer) { workerTimer = setInterval(() => pump().catch(error => console.error("[newsletter] worker error:", error.code || "database_error")), Math.max(1000, sendRateMs)); workerTimer.unref?.(); }
  }

  function unsubscribeLink(rawToken) { return `${baseUrl}/newsletter/unsubscribe?token=${encodeURIComponent(rawToken)}`; }
  function newCoupon() { return `SWIFT5-${crypto.randomBytes(5).toString("hex").toUpperCase()}`; }

  async function validateCoupon(code, user) {
    const clean = typeof code === "string" ? code.trim().toUpperCase().slice(0, 40) : "";
    if (!clean) return { ok: true, discountAmount: 0, code: "" };
    const result = await db.query(`SELECT s.id, s.email, s.status, s.consent_at, s.coupon_redeemed_order_id,
        EXISTS(SELECT 1 FROM orders o WHERE o.user_id=$2 AND o.status<>'cancelled') AS has_prior_order
      FROM newsletter_subscribers s LEFT JOIN newsletter_suppressions x ON x.email=s.email
      WHERE s.first_order_coupon_code=$1 AND s.email=LOWER($3) AND s.status='active' AND s.consent_at IS NOT NULL AND x.email IS NULL LIMIT 1`, [clean, user.id, String(user.email || "").trim().toLowerCase()]);
    const row = result.rows[0];
    if (!row || row.has_prior_order || row.coupon_redeemed_order_id) return { ok: false, error: "That offer code is invalid, already used, or not eligible for this account" };
    return { ok: true, code: clean, subscriberId: row.id };
  }

  async function releaseCoupon(orderId) {
    await db.query("UPDATE newsletter_subscribers SET coupon_redeemed_order_id=NULL,updated_at=NOW() WHERE coupon_redeemed_order_id=$1", [orderId]);
  }

  async function unsubscribeToken(req, res) {
    const token = String(req.body?.token || req.query.token || "").trim();
    if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return res.status(400).send("<p>This unsubscribe link is invalid or expired.</p>");
    const hash = crypto.createHash("sha256").update(token).digest("hex");
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const lookup = await client.query(`SELECT t.subscriber_id, s.email FROM newsletter_unsubscribe_tokens t
        JOIN newsletter_subscribers s ON s.id=t.subscriber_id WHERE t.token_hash=$1 FOR UPDATE`, [hash]);
      const row = lookup.rows[0];
      if (!row) { await client.query("ROLLBACK"); return res.status(400).send("<p>This unsubscribe link is invalid or expired.</p>"); }
      await client.query("UPDATE newsletter_subscribers SET status='unsubscribed', updated_at=NOW() WHERE id=$1 AND status<>'suppressed'", [row.subscriber_id]);
      await client.query(`INSERT INTO newsletter_suppressions(email,reason) VALUES($1,'unsubscribe') ON CONFLICT(email) DO NOTHING`, [row.email]);
      await client.query(`INSERT INTO newsletter_consent_events(subscriber_id,action,source,consent_version) VALUES($1,'unsubscribed','email_link',$2)`, [row.subscriber_id, CONSENT_VERSION]);
      await client.query("UPDATE newsletter_unsubscribe_tokens SET used_at=COALESCE(used_at,NOW()) WHERE token_hash=$1", [hash]);
      await client.query("COMMIT");
      return res.json ? res.json({ ok: true, message: "You have been unsubscribed from MyShopSwift marketing emails." })
        : res.send("<!doctype html><meta name=viewport content='width=device-width'><title>Unsubscribed</title><main style='font:16px Arial;max-width:520px;margin:12vh auto;padding:24px;color:#0F2A6B'><h1>You’re unsubscribed</h1><p>You will no longer receive MyShopSwift marketing emails.</p><a href='/'>Return to MyShopSwift</a></main>");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("[newsletter] unsubscribe failed:", error.code || "database_error");
      return res.status(500).send("<p>We couldn’t complete that request. Please try again.</p>");
    } finally { client.release(); }
  }

  async function sendOne(campaign, recipient) {
    const eligible = await db.query(`SELECT s.id, s.email, s.status FROM newsletter_subscribers s
      LEFT JOIN newsletter_suppressions x ON x.email=s.email WHERE s.id=$1 AND s.status='active' AND s.consent_at IS NOT NULL AND x.email IS NULL
      AND length(s.email)<=254 AND s.email ~* '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'`, [recipient.subscriber_id]);
    if (!eligible.rows.length) {
      await db.query("UPDATE newsletter_campaign_recipients SET status='suppressed',updated_at=NOW(),error_code='not_eligible' WHERE id=$1", [recipient.id]);
      return;
    }
    const rawToken = crypto.randomBytes(32).toString("base64url");
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
    await db.query("INSERT INTO newsletter_unsubscribe_tokens(token_hash,subscriber_id,campaign_id) VALUES($1,$2,$3)", [tokenHash, recipient.subscriber_id, campaign.id]);
    const unsubscribeUrl = unsubscribeLink(rawToken);
    const content = buildEmail(campaign, { websiteUrl: baseUrl, contactEmail, unsubscribeUrl });
    const result = await mailer.sendMarketingEmail({
      to: recipient.email_snapshot, subject: campaign.subject, ...content,
      headers: { "List-Unsubscribe": `<${unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }
    });
    if (result?.delivered) {
      await db.query("UPDATE newsletter_campaign_recipients SET status='sent',smtp_accepted_at=NOW(),delivery_status=COALESCE((SELECT event_type FROM newsletter_delivery_events WHERE provider_message_id=$2 AND email=$3 ORDER BY received_at DESC LIMIT 1),'accepted'),provider_message_id=$2,updated_at=NOW(),error_code=NULL WHERE id=$1", [recipient.id, result.messageId || null, recipient.email_snapshot]);
      return;
    }
    const code = String(result?.errorCode || "smtp_error").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "smtp_error";
    const temporary = result?.temporary === true;
    if (temporary && recipient.attempts < retryLimit) {
      const backoffSeconds = Math.min(900, 30 * (2 ** Math.max(0, recipient.attempts - 1)));
      await db.query("UPDATE newsletter_campaign_recipients SET status='queued',retry_at=NOW()+($2 * INTERVAL '1 second'),updated_at=NOW(),error_code=$3 WHERE id=$1", [recipient.id, backoffSeconds, code]);
      return;
    }
    await db.query("UPDATE newsletter_campaign_recipients SET status='failed',updated_at=NOW(),error_code=$2 WHERE id=$1", [recipient.id, code]);
  }

  async function pumpCampaign(campaign) {
    const claimed = await db.query(`WITH next AS (
        SELECT id FROM newsletter_campaign_recipients WHERE campaign_id=$1 AND status='queued' AND retry_at<=NOW()
          ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED
      ) UPDATE newsletter_campaign_recipients r SET status='sending',attempts=attempts+1,updated_at=NOW()
        FROM next WHERE r.id=next.id RETURNING r.*`, [campaign.id]);
    if (claimed.rows[0]) {
      try { await sendOne(campaign, claimed.rows[0]); }
      catch (error) {
        const code = String(error.code || "delivery_error").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
        const temporary = ["ECONNECTION","ETIMEDOUT","ESOCKET","ECONNRESET","EAI_AGAIN"].includes(error.code) || (Number(error.responseCode) >= 400 && Number(error.responseCode) < 500);
        if (temporary && claimed.rows[0].attempts < retryLimit) {
          const delay = Math.min(900, 30 * (2 ** Math.max(0, claimed.rows[0].attempts - 1)));
          await db.query("UPDATE newsletter_campaign_recipients SET status='queued',retry_at=NOW()+($2 * INTERVAL '1 second'),updated_at=NOW(),error_code=$3 WHERE id=$1", [claimed.rows[0].id, delay, code]);
        } else await db.query("UPDATE newsletter_campaign_recipients SET status='failed',updated_at=NOW(),error_code=$2 WHERE id=$1", [claimed.rows[0].id, code]);
      }
      await new Promise(resolve => setTimeout(resolve, Math.max(0, sendRateMs)));
      return;
    }
    const counts = await db.query(`SELECT count(*) FILTER (WHERE status='queued')::int AS queued,
      count(*) FILTER (WHERE status='sending')::int AS sending,
      count(*) FILTER (WHERE status='sent')::int AS sent,
      count(*) FILTER (WHERE status='failed')::int AS failed,
      count(*) FILTER (WHERE status='suppressed')::int AS suppressed
      FROM newsletter_campaign_recipients WHERE campaign_id=$1`, [campaign.id]);
    const c = counts.rows[0] || {};
    if (Number(c.queued || 0) || Number(c.sending || 0)) return;
    const sent = Number(c.sent || 0), failed = Number(c.failed || 0);
    const status = sent && failed ? "partial" : sent ? "sent" : "failed";
    await db.query(`UPDATE newsletter_campaigns SET status=$2,completed_at=NOW() WHERE id=$1 AND status='sending'`, [campaign.id, status]);
  }

  async function pump() {
    if (workerBusy || !mailer.isConfigured) return;
    workerBusy = true;
    try {
      const result = await db.query(`WITH next AS (
        SELECT c.id FROM newsletter_campaigns c WHERE c.status IN ('queued','sending')
          AND (
            EXISTS(SELECT 1 FROM newsletter_campaign_recipients r WHERE r.campaign_id=c.id AND r.status='queued' AND r.retry_at<=NOW())
            OR NOT EXISTS(SELECT 1 FROM newsletter_campaign_recipients r WHERE r.campaign_id=c.id AND r.status IN ('queued','sending'))
          )
          ORDER BY c.created_at LIMIT 1 FOR UPDATE SKIP LOCKED
      ) UPDATE newsletter_campaigns c SET status='sending',started_at=COALESCE(started_at,NOW())
        FROM next WHERE c.id=next.id RETURNING c.*`);
      await db.query("UPDATE newsletter_campaign_recipients SET status='failed',error_code='worker_interrupted',updated_at=NOW() WHERE status='sending' AND updated_at<NOW()-INTERVAL '30 minutes'");
      if (result.rows[0]) await pumpCampaign(result.rows[0]);
    } catch (error) { console.error("[newsletter] worker error:", error.code || "database_error"); }
    finally { workerBusy = false; }
  }

  function mount(app, { requireAdmin, requireAuth }) {
    const subscribeHits = new Map();
    setInterval(() => { const now=Date.now();for(const [ip,v] of subscribeHits)if(now-v.started>15*60*1000)subscribeHits.delete(ip); }, 15*60*1000).unref?.();
    app.post("/api/newsletter/subscribe", async (req, res) => {
      const ip=req.ip||"unknown",now=Date.now(),hit=subscribeHits.get(ip);
      if(hit&&now-hit.started<15*60*1000&&hit.count>=10)return res.status(429).json({error:"Too many subscription attempts. Please try again later."});
      if(!hit||now-hit.started>=15*60*1000)subscribeHits.set(ip,{count:1,started:now});else hit.count++;
      const rawEmail = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
      if (!safeEmail(rawEmail)) return res.status(400).json({ error: "Enter a valid email address" });
      if (req.body?.consent !== true) return res.status(400).json({ error: "Please agree to receive MyShopSwift marketing emails to subscribe" });
      const source = "website_footer";
      const client = await db.connect();
      let subscriber, fresh = false;
      try {
        await client.query("BEGIN");
        const existing = await client.query("SELECT * FROM newsletter_subscribers WHERE email=$1 FOR UPDATE", [rawEmail]);
        const suppression = await client.query("SELECT reason FROM newsletter_suppressions WHERE email=$1", [rawEmail]);
        if (suppression.rows[0] && suppression.rows[0].reason !== "unsubscribe") {
          await client.query("ROLLBACK");
          return res.status(409).json({ error: "This address cannot be subscribed. Contact support if you need help." });
        }
        if (existing.rows[0]?.status === "active") {
          subscriber = existing.rows[0];
        } else if (existing.rows[0]) {
          const id = existing.rows[0].id;
          await client.query("DELETE FROM newsletter_suppressions WHERE email=$1 AND reason='unsubscribe'", [rawEmail]);
          const updated = await client.query(`UPDATE newsletter_subscribers SET status='active',source=$2,consent_at=NOW(),consent_version=$3,updated_at=NOW()
            WHERE id=$1 RETURNING *`, [id, source, CONSENT_VERSION]);
          subscriber = updated.rows[0]; fresh = true;
          await client.query("INSERT INTO newsletter_consent_events(subscriber_id,action,source,consent_version) VALUES($1,'subscribed',$2,$3)", [id, source, CONSENT_VERSION]);
        } else {
          const id = crypto.randomUUID();
          const coupon = newCoupon();
          const inserted = await client.query(`INSERT INTO newsletter_subscribers(id,email,status,source,consent_at,consent_version,first_order_coupon_code)
            VALUES($1,$2,'active',$3,NOW(),$4,$5) RETURNING *`, [id, rawEmail, source, CONSENT_VERSION, coupon]);
          subscriber = inserted.rows[0]; fresh = true;
          await client.query("INSERT INTO newsletter_consent_events(subscriber_id,action,source,consent_version) VALUES($1,'subscribed',$2,$3)", [id, source, CONSENT_VERSION]);
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        if (error.code === "23505") {
          const duplicate = await db.query("SELECT * FROM newsletter_subscribers WHERE email=$1 AND status='active'", [rawEmail]).catch(() => ({rows:[]}));
          if (duplicate.rows[0]) { subscriber = duplicate.rows[0]; fresh = false; }
          else {
            console.error("[newsletter] subscription failed:", error.code);
            return res.status(500).json({ error: "Could not save your subscription. Please try again." });
          }
        } else {
        console.error("[newsletter] subscription failed:", error.code || "database_error");
        return res.status(500).json({ error: "Could not save your subscription. Please try again." });
        }
      } finally { client.release(); }

      let offerDelivered=false;
      if (fresh && subscriber?.first_order_coupon_code && mailer.isConfigured) {
        try {
          const rawToken = crypto.randomBytes(32).toString("base64url");
          const hash = crypto.createHash("sha256").update(rawToken).digest("hex");
          await db.query("INSERT INTO newsletter_unsubscribe_tokens(token_hash,subscriber_id) VALUES($1,$2)", [hash, subscriber.id]);
          const url = unsubscribeLink(rawToken);
          const campaign = { heading: "Welcome to MyShopSwift", message_markdown: `Thanks for choosing to receive MyShopSwift emails.\n\nUse your personal **${subscriber.first_order_coupon_code}** code for 5% off your first order. It is valid for the first eligible order on the account that uses this email address.` };
          const content = buildEmail(campaign, { websiteUrl: baseUrl, contactEmail, unsubscribeUrl: url });
          const sent = await mailer.sendMarketingEmail({ to: rawEmail, subject: "Your MyShopSwift 5% first-order offer", ...content, headers: { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } });
          if (sent?.delivered) { offerDelivered=true;await db.query("UPDATE newsletter_subscribers SET coupon_email_sent_at=NOW(),coupon_email_error=NULL WHERE id=$1", [subscriber.id]); }
          else await db.query("UPDATE newsletter_subscribers SET coupon_email_error=$2 WHERE id=$1", [subscriber.id,String(sent?.errorCode||"smtp_error").slice(0,40)]);
        } catch (error) { await db.query("UPDATE newsletter_subscribers SET coupon_email_error=$2 WHERE id=$1",[subscriber.id,String(error.code||"delivery_error").slice(0,40)]).catch(()=>{});console.error("[newsletter] welcome email failed:", error.code || "delivery_error"); }
      }
      res.status(200).json({ ok: true, alreadySubscribed:!fresh, message: fresh ? (offerDelivered ? "Thanks for subscribing. Check your inbox for your 5% first-order offer." : "You’re subscribed. The offer email isn’t available right now; please contact the store for help.") : "This email is already subscribed." });
    });

    app.post("/api/newsletter/validate-offer", requireAuth, async (req,res) => {
      try {
        if (typeof req.body?.code !== "string" || !req.body.code.trim()) return res.status(400).json({valid:false,error:"Enter your offer code"});
        const result=await validateCoupon(req.body?.code,req.user);
        if(!result.ok)return res.status(400).json({valid:false,error:result.error});
        res.json({valid:true,discountPercent:result.code?5:0});
      } catch(error) { console.error("[newsletter] offer validation failed:",error.code||"database_error");res.status(500).json({error:"Could not validate offer code"}); }
    });

    app.get("/newsletter/unsubscribe", (req, res) => {
      const token = String(req.query.token || "");
      if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return res.status(400).send("<!doctype html><p>This unsubscribe link is invalid or expired.</p>");
      res.type("html").send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Unsubscribe — MyShopSwift</title><main style="font:16px Arial;max-width:520px;margin:12vh auto;padding:24px;color:#0F2A6B"><h1>Unsubscribe from marketing emails</h1><p>Confirm below to stop receiving MyShopSwift promotional emails.</p><button id="confirm" style="background:#0F2A6B;color:#fff;padding:12px 20px;border:0;border-radius:4px">Unsubscribe</button><p id="result" role="status"></p><script>document.getElementById('confirm').onclick=async()=>{const b=document.getElementById('confirm'),r=document.getElementById('result');b.disabled=true;try{const x=await fetch('/newsletter/unsubscribe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:${JSON.stringify(token)}})}),d=await x.json();r.textContent=d.message||d.error||'Request complete';}catch(e){r.textContent='Could not complete this request. Please retry.'}finally{b.disabled=false}}</script></main>`);
    });
    app.post("/newsletter/unsubscribe", require("express").urlencoded({ extended: false, limit: "2kb" }), async (req, res) => unsubscribeToken(req, res));

    app.post("/api/newsletter/delivery-events", async (req,res) => {
      if (!deliveryWebhookSecret) return res.status(503).json({error:"Delivery event reporting is not configured"});
      const supplied = String(req.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const expected = Buffer.from(String(deliveryWebhookSecret));
      const actual = Buffer.from(supplied);
      if (!supplied || actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return res.status(401).json({error:"Unauthorized"});
      const body = req.body || {};
      const type = ({ delivered:"delivered", bounce:"bounced", bounced:"bounced", complaint:"complaint" })[String(body.type || body.event || "").toLowerCase()];
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const messageId = typeof body.messageId === "string" ? body.messageId.trim().slice(0,255) : "";
      if (!type || !safeEmail(email) || !messageId) return res.status(400).json({error:"Event type, valid email and provider message ID are required"});
      const eventId = typeof body.eventId === "string" && body.eventId.trim()
        ? body.eventId.trim().slice(0,255)
        : crypto.createHash("sha256").update([type,messageId,email].join("|")).digest("hex");
      const client = await db.connect();
      try {
        await client.query("BEGIN");
        const inserted = await client.query("INSERT INTO newsletter_delivery_events(event_id,provider_message_id,email,event_type) VALUES($1,$2,$3,$4) ON CONFLICT(event_id) DO NOTHING RETURNING id",[eventId,messageId || null,email,type]);
        if (!inserted.rowCount) { await client.query("COMMIT"); return res.json({ok:true,duplicate:true}); }
        if (messageId) await client.query("UPDATE newsletter_campaign_recipients SET delivery_status=$2,error_code=CASE WHEN $2 IN ('bounced','complaint') THEN $2 ELSE error_code END,updated_at=NOW() WHERE provider_message_id=$1 AND email_snapshot=$3",[messageId,type,email]);
        if (type === "bounced" || type === "complaint") {
          const reason = type === "bounced" ? "bounce" : "complaint";
          const changed = await client.query("UPDATE newsletter_subscribers SET status='suppressed',updated_at=NOW() WHERE email=$1 AND status='active' RETURNING id",[email]);
          await client.query("INSERT INTO newsletter_suppressions(email,reason) VALUES($1,$2) ON CONFLICT(email) DO UPDATE SET reason=EXCLUDED.reason",[email,reason]);
          for (const row of changed.rows) await client.query("INSERT INTO newsletter_consent_events(subscriber_id,action,source,consent_version) VALUES($1,'suppressed','delivery_webhook',$2)",[row.id,CONSENT_VERSION]);
        }
        await client.query("COMMIT");
        res.json({ok:true});
      } catch(error) {
        await client.query("ROLLBACK").catch(()=>{});
        console.error("[newsletter] delivery event failed:",error.code||"database_error");
        res.status(500).json({error:"Could not record delivery event"});
      } finally { client.release(); }
    });

    app.get("/api/admin/newsletter/overview", requireAdmin, async (_req, res) => {
      try {
        const [subs, campaigns] = await Promise.all([
          db.query(`SELECT count(*)::int AS total, count(*) FILTER(WHERE status='active' AND consent_at IS NOT NULL)::int AS active,
            count(*) FILTER(WHERE status='unsubscribed')::int AS unsubscribed FROM newsletter_subscribers`),
          db.query(`SELECT count(*)::int AS total_campaigns,
            (SELECT count(*)::int FROM newsletter_campaign_recipients WHERE status='sent') AS sent,
            (SELECT count(*)::int FROM newsletter_campaign_recipients WHERE delivery_status='delivered') AS delivered,
            (SELECT count(*)::int FROM newsletter_campaign_recipients WHERE delivery_status IN ('bounced','complaint')) AS bounced,
            (SELECT count(*)::int FROM newsletter_campaign_recipients WHERE status='failed') AS failed FROM newsletter_campaigns WHERE status<>'draft'`)
        ]);
        res.json({ subscribers: subs.rows[0], campaigns: campaigns.rows[0] });
      } catch (error) { console.error("[newsletter] overview failed:", error.code || "database_error"); res.status(500).json({ error: "Could not load newsletter overview" }); }
    });

    app.get("/api/admin/newsletter/subscribers", requireAdmin, async (req, res) => {
      const q = String(req.query.q || "").trim().toLowerCase().slice(0, 254);
      const status = ["active","unsubscribed","suppressed","all"].includes(req.query.status) ? req.query.status : "active";
      try {
        const result = await db.query(`SELECT s.id,s.email,s.status,s.source,s.consent_at,s.created_at
          FROM newsletter_subscribers s WHERE ($1='all' OR s.status=$1) AND ($2='' OR s.email LIKE '%'||$2||'%')
          ORDER BY s.created_at DESC LIMIT 500`, [status,q]);
        res.json({ subscribers: result.rows });
      } catch (error) { console.error("[newsletter] subscribers failed:", error.code || "database_error"); res.status(500).json({ error: "Could not load subscribers" }); }
    });

    app.get("/api/admin/newsletter/export.csv", requireAdmin, async (_req, res) => {
      try {
        const result = await db.query(`SELECT email,consent_at,source FROM newsletter_subscribers s
          WHERE s.status='active' AND s.consent_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM newsletter_suppressions x WHERE x.email=s.email)
          ORDER BY email`);
        const csv = ["email,consent_at,source", ...result.rows.map(r => [r.email,r.consent_at?.toISOString?.() || r.consent_at,r.source].map(csvCell).join(","))].join("\r\n");
        res.set("Content-Type","text/csv; charset=utf-8").set("Content-Disposition","attachment; filename=myshopswift-newsletter-subscribers.csv").send(csv);
      } catch (error) { console.error("[newsletter] export failed:", error.code || "database_error"); res.status(500).json({ error: "Could not export subscribers" }); }
    });

    app.post("/api/admin/newsletter/subscribers/:id/suppress", requireAdmin, async (req, res) => {
      if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: "Invalid subscriber" });
      try {
        const row = await db.query("SELECT id,email FROM newsletter_subscribers WHERE id=$1", [req.params.id]);
        if (!row.rows[0]) return res.status(404).json({ error: "Subscriber not found" });
        await db.query("UPDATE newsletter_subscribers SET status='suppressed',updated_at=NOW() WHERE id=$1", [req.params.id]);
        await db.query("INSERT INTO newsletter_suppressions(email,reason) VALUES($1,'admin') ON CONFLICT(email) DO UPDATE SET reason='admin'", [row.rows[0].email]);
        await db.query("INSERT INTO newsletter_consent_events(subscriber_id,action,source,consent_version) VALUES($1,'suppressed','admin',$2)", [req.params.id,CONSENT_VERSION]);
        res.json({ ok: true });
      } catch (error) { console.error("[newsletter] suppression failed:", error.code || "database_error"); res.status(500).json({ error: "Could not suppress subscriber" }); }
    });

    app.get("/api/admin/newsletter/eligible-count", requireAdmin, async (req, res) => {
      const ids = String(req.query.ids || "").split(",").filter(Boolean);
      if (ids.length && ids.some(id => !UUID_RE.test(id))) return res.status(400).json({ error: "Invalid subscriber selection" });
      try {
        const result = await db.query(`SELECT count(*)::int AS count FROM newsletter_subscribers s WHERE s.status='active' AND s.consent_at IS NOT NULL
          AND length(s.email)<=254 AND s.email ~* '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
          AND NOT EXISTS(SELECT 1 FROM newsletter_suppressions x WHERE x.email=s.email) AND ($1::uuid[] IS NULL OR s.id=ANY($1::uuid[]))`, [ids.length ? ids : null]);
        res.json({ count: result.rows[0].count });
      } catch (error) { console.error("[newsletter] recipient count failed:", error.code || "database_error"); res.status(500).json({ error: "Could not count eligible subscribers" }); }
    });

    app.post("/api/admin/newsletter/campaigns", requireAdmin, async (req, res) => {
      const parsed = cleanCampaign(req.body || {});
      if (parsed.error) return res.status(400).json({ error: parsed.error });
      try {
        const id = crypto.randomUUID(), c = parsed.value;
        await db.query(`INSERT INTO newsletter_campaigns(id,name,subject,heading,message_markdown,banner_url,cta_label,cta_url,status,created_by)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,'draft',$9)`, [id,c.name,c.subject,c.heading,c.message,c.bannerUrl,c.ctaLabel,c.ctaUrl,adminEmail]);
        res.status(201).json({ id, status: "draft" });
      } catch (error) { console.error("[newsletter] draft create failed:", error.code || "database_error"); res.status(500).json({ error: "Could not save campaign draft" }); }
    });

    app.put("/api/admin/newsletter/campaigns/:id", requireAdmin, async (req, res) => {
      if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: "Invalid campaign" });
      const parsed = cleanCampaign(req.body || {}); if (parsed.error) return res.status(400).json({ error: parsed.error });
      try {
        const c = parsed.value;
        const result = await db.query(`UPDATE newsletter_campaigns SET name=$2,subject=$3,heading=$4,message_markdown=$5,banner_url=$6,cta_label=$7,cta_url=$8
          WHERE id=$1 AND status='draft' RETURNING id`, [req.params.id,c.name,c.subject,c.heading,c.message,c.bannerUrl,c.ctaLabel,c.ctaUrl]);
        if (!result.rowCount) return res.status(409).json({ error: "Only draft campaigns can be edited" });
        res.json({ ok: true });
      } catch (error) { console.error("[newsletter] draft update failed:", error.code || "database_error"); res.status(500).json({ error: "Could not update campaign draft" }); }
    });

    app.get("/api/admin/newsletter/campaigns", requireAdmin, async (_req, res) => {
      try {
        const result = await db.query(`SELECT c.id,c.name,c.subject,c.status,c.recipient_count,c.created_at,c.started_at,c.completed_at,
          count(r.id) FILTER(WHERE r.status='sent')::int AS sent_count,count(r.id) FILTER(WHERE r.status='failed')::int AS failed_count,
          count(r.id) FILTER(WHERE r.status='queued')::int AS queued_count,count(r.id) FILTER(WHERE r.status='suppressed')::int AS suppressed_count,
          count(r.id) FILTER(WHERE r.delivery_status='delivered')::int AS delivered_count,
          count(r.id) FILTER(WHERE r.delivery_status IN ('bounced','complaint'))::int AS bounced_count
          FROM newsletter_campaigns c LEFT JOIN newsletter_campaign_recipients r ON r.campaign_id=c.id
          GROUP BY c.id ORDER BY c.created_at DESC LIMIT 100`);
        res.json({ campaigns: result.rows });
      } catch (error) { console.error("[newsletter] campaign list failed:", error.code || "database_error"); res.status(500).json({ error: "Could not load campaigns" }); }
    });

    app.get("/api/admin/newsletter/campaigns/:id", requireAdmin, async (req, res) => {
      if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: "Invalid campaign" });
      try {
        const [campaign, recipients] = await Promise.all([
          db.query("SELECT * FROM newsletter_campaigns WHERE id=$1",[req.params.id]),
          db.query("SELECT email_snapshot AS email,status,attempts,error_code,smtp_accepted_at,delivery_status FROM newsletter_campaign_recipients WHERE campaign_id=$1 ORDER BY created_at LIMIT 1000",[req.params.id])
        ]);
        if (!campaign.rows[0]) return res.status(404).json({ error: "Campaign not found" });
        res.json({ campaign: campaign.rows[0], recipients: recipients.rows });
      } catch (error) { console.error("[newsletter] campaign detail failed:", error.code || "database_error"); res.status(500).json({ error: "Could not load campaign details" }); }
    });

    app.post("/api/admin/newsletter/preview", requireAdmin, async (req, res) => {
      const parsed = cleanCampaign(req.body || {}); if (parsed.error) return res.status(400).json({ error: parsed.error });
      const c = parsed.value;
      const rendered = buildEmail({ heading:c.heading,message_markdown:c.message,banner_url:c.bannerUrl,cta_label:c.ctaLabel,cta_url:c.ctaUrl }, { websiteUrl:baseUrl,contactEmail,unsubscribeUrl:`${baseUrl}/newsletter/unsubscribe?token=preview-link-not-valid` });
      res.json({ html: rendered.html });
    });

    app.post("/api/admin/newsletter/campaigns/:id/test", requireAdmin, async (req, res) => {
      if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: "Invalid campaign" });
      if (!mailer.isConfigured) return res.status(503).json({ error: "Configure SMTP delivery before sending test email" });
      try {
        const result = await db.query("SELECT * FROM newsletter_campaigns WHERE id=$1", [req.params.id]);
        if (!result.rows[0]) return res.status(404).json({ error: "Campaign not found" });
        const campaign = result.rows[0];
        const previewUrl = `${baseUrl}/newsletter/unsubscribe?token=preview-link-not-valid`;
        const rendered = buildEmail(campaign,{websiteUrl:baseUrl,contactEmail,unsubscribeUrl:previewUrl});
        const sent = await mailer.sendMarketingEmail({to:adminEmail,subject:`[TEST] ${campaign.subject}`,...rendered,headers:{"List-Unsubscribe":`<${previewUrl}>`,"List-Unsubscribe-Post":"List-Unsubscribe=One-Click"}});
        if (!sent?.delivered) return res.status(502).json({ error: "Test email was not accepted by the SMTP server" });
        res.json({ ok:true,message:`Test email accepted for ${adminEmail}` });
      } catch (error) { console.error("[newsletter] test email failed:",error.code||"delivery_error"); res.status(500).json({error:"Could not send test email"}); }
    });

    app.post("/api/admin/newsletter/campaigns/:id/send", requireAdmin, async (req, res) => {
      if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: "Invalid campaign" });
      if (!mailer.isConfigured) return res.status(503).json({ error: "Configure SMTP delivery before sending a campaign" });
      const mode = req.body?.mode === "selected" ? "selected" : "all";
      const ids = Array.isArray(req.body?.subscriberIds) ? req.body.subscriberIds : [];
      const expectedRecipientCount = Number(req.body?.expectedRecipientCount);
      if (!Number.isInteger(expectedRecipientCount) || expectedRecipientCount < 1) return res.status(400).json({error:"Confirm the current eligible recipient count before sending"});
      if (mode === "selected" && (!ids.length || ids.length > 500 || ids.some(id => typeof id !== "string" || !UUID_RE.test(id)))) return res.status(400).json({ error: "Select at least one valid subscriber" });
      const client = await db.connect();
      try {
        await client.query("BEGIN");
        const locked = await client.query("SELECT id,status,subject FROM newsletter_campaigns WHERE id=$1 FOR UPDATE", [req.params.id]);
        const campaign = locked.rows[0];
        if (!campaign) { await client.query("ROLLBACK"); return res.status(404).json({error:"Campaign not found"}); }
        if (campaign.status !== "draft") { await client.query("ROLLBACK"); return res.status(409).json({error:"This campaign has already been queued or sent"}); }
        const eligible = await client.query(`SELECT s.id,s.email FROM newsletter_subscribers s WHERE s.status='active' AND s.consent_at IS NOT NULL
          AND length(s.email)<=254 AND s.email ~* '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
          AND NOT EXISTS(SELECT 1 FROM newsletter_suppressions x WHERE x.email=s.email) AND ($1::uuid[] IS NULL OR s.id=ANY($1::uuid[])) ORDER BY s.email`, [mode === "selected" ? ids : null]);
        if (!eligible.rows.length) { await client.query("ROLLBACK"); return res.status(400).json({error:"There are no eligible active subscribers in this recipient group"}); }
        if (eligible.rows.length !== expectedRecipientCount) { await client.query("ROLLBACK"); return res.status(409).json({error:"The eligible recipient count changed. Review the count and confirm again."}); }
        for (const row of eligible.rows) await client.query(`INSERT INTO newsletter_campaign_recipients(id,campaign_id,subscriber_id,email_snapshot)
          VALUES($1,$2,$3,$4)`, [crypto.randomUUID(),req.params.id,row.id,row.email]);
        await client.query("UPDATE newsletter_campaigns SET status='queued',recipient_count=$2 WHERE id=$1 AND status='draft'", [req.params.id,eligible.rows.length]);
        await client.query("COMMIT");
        pump().catch(() => {});
        res.status(202).json({ok:true,status:"queued",recipientCount:eligible.rows.length,subject:campaign.subject});
      } catch (error) {
        await client.query("ROLLBACK").catch(()=>{});
        console.error("[newsletter] campaign queue failed:",error.code||"database_error");
        res.status(500).json({error:"Could not queue campaign"});
      } finally { client.release(); }
    });

    app.post("/api/admin/newsletter/campaigns/:id/retry-failed", requireAdmin, async (req,res) => {
      if (!UUID_RE.test(req.params.id)) return res.status(400).json({error:"Invalid campaign"});
      if (!mailer.isConfigured) return res.status(503).json({error:"Configure SMTP delivery before retrying"});
      try {
        const client=await db.connect();await client.query("BEGIN");
        const camp=await client.query("SELECT id,status FROM newsletter_campaigns WHERE id=$1 FOR UPDATE",[req.params.id]);
        if(!camp.rows[0]){await client.query("ROLLBACK");return res.status(404).json({error:"Campaign not found"});}
        const retry=await client.query(`UPDATE newsletter_campaign_recipients r SET status='queued',retry_at=NOW(),error_code=NULL,updated_at=NOW()
          FROM newsletter_subscribers s WHERE r.campaign_id=$1 AND r.subscriber_id=s.id AND r.status='failed' AND r.attempts < $2
          AND s.status='active' AND s.consent_at IS NOT NULL AND r.error_code IS DISTINCT FROM 'worker_interrupted'
          AND NOT EXISTS(SELECT 1 FROM newsletter_suppressions x WHERE x.email=s.email) RETURNING r.id`,[req.params.id,retryLimit]);
        if(!retry.rowCount){await client.query("ROLLBACK");return res.status(409).json({error:"No eligible failed messages remain to retry"});}
        await client.query("UPDATE newsletter_campaigns SET status='queued',completed_at=NULL WHERE id=$1",[req.params.id]);
        await client.query("COMMIT");pump().catch(()=>{});res.json({ok:true,queued:retry.rowCount});
      }catch(error){console.error("[newsletter] retry failed:",error.code||"database_error");res.status(500).json({error:"Could not queue failed email retries"});}
    });
  }

  return { ensureSchema, mount, validateCoupon, releaseCoupon, buildEmail, cleanCampaign };
}

module.exports = { createNewsletter, renderMarkdown, plainFromMarkdown, cleanCampaign, buildEmail, CONSENT_VERSION };
