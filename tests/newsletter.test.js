"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const express = require("express");
const { createNewsletter, renderMarkdown, cleanCampaign, buildEmail } = require("../newsletter");

test("campaign input and email rendering reject unsafe markup and link schemes", () => {
  const html = renderMarkdown('<script>alert(1)</script>\n\n[bad](javascript:alert(1))\n\n**safe**');
  assert.doesNotMatch(html, /<script>/i);
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.match(html, /&lt;script&gt;/i);
  assert.match(html, /<strong>safe<\/strong>/);
  assert.equal(cleanCampaign({ name:"Sale",subject:"Today",heading:"Hi",message:"Hello",ctaLabel:"Shop",ctaUrl:"javascript:alert(1)" }).error.includes("valid"), true);
  const rendered = buildEmail({ heading:"<hello>",message:"[shop](https://myshopswift.co.uk)",ctaLabel:"Shop",ctaUrl:"https://myshopswift.co.uk",bannerUrl:"https://myshopswift.co.uk/banner.jpg" }, {
    websiteUrl:"https://myshopswift.co.uk",contactEmail:"info@myshopswift.co.uk",unsubscribeUrl:"https://myshopswift.co.uk/newsletter/unsubscribe?token=private"
  });
  assert.match(rendered.html, /&lt;hello&gt;/);
  assert.match(rendered.html, /Privacy Policy/);
  assert.match(rendered.html, /unsubscribe\?token=private/);
  assert.match(rendered.text, /Unsubscribe:/);
});

class MemoryNewsletterDb {
  constructor() {
    this.subscribers = [];
    this.suppressions = new Map();
    this.campaigns = new Map();
    this.recipients = [];
    this.tokens = new Map();
    this.deliveryEvents = new Map();
    this.consentEvents = [];
  }
  async connect() { return { query:(sql,params)=>this.query(sql,params), release(){} }; }
  async query(sql, params = []) {
    const q = sql.replace(/\s+/g, " ").trim();
    if (/^(CREATE TABLE|CREATE INDEX|CREATE UNIQUE INDEX|ALTER TABLE)/.test(q)) return {rows:[],rowCount:0};
    if (["BEGIN","COMMIT","ROLLBACK"].includes(q)) return { rows:[],rowCount:0 };
    if (q.startsWith("SELECT * FROM newsletter_subscribers WHERE email=$1 FOR UPDATE")) {
      const row=this.subscribers.find(s=>s.email===params[0]);return {rows:row?[{...row}]:[],rowCount:row?1:0};
    }
    if (q.startsWith("SELECT * FROM newsletter_subscribers WHERE email=$1 AND status='active'")) {
      const row=this.subscribers.find(s=>s.email===params[0]&&s.status==="active");return {rows:row?[{...row}]:[],rowCount:row?1:0};
    }
    if (q.startsWith("SELECT reason FROM newsletter_suppressions")) {
      const reason=this.suppressions.get(params[0]);return {rows:reason?[{reason}]:[],rowCount:reason?1:0};
    }
    if (q.startsWith("DELETE FROM newsletter_suppressions")) { if(this.suppressions.get(params[0])==="unsubscribe")this.suppressions.delete(params[0]);return {rows:[],rowCount:1}; }
    if (q.startsWith("INSERT INTO newsletter_subscribers")) {
      const [id,email,source,version,coupon]=params,row={id,email,status:"active",source,consent_at:new Date(),consent_version:version,first_order_coupon_code:coupon,coupon_redeemed_order_id:null};
      this.subscribers.push(row);return {rows:[{...row}],rowCount:1};
    }
    if (q.startsWith("UPDATE newsletter_subscribers SET status='active'")) {
      const row=this.subscribers.find(s=>s.id===params[0]);if(!row)return {rows:[],rowCount:0};Object.assign(row,{status:"active",source:params[1],consent_at:new Date(),consent_version:params[2]});return {rows:[{...row}],rowCount:1};
    }
    if (q.startsWith("INSERT INTO newsletter_consent_events")) { this.consentEvents.push({subscriber_id:params[0],action:q.match(/VALUES\(\$1,'([^']+)'/)[1],source:params[1]});return {rows:[],rowCount:1}; }
    if (q.startsWith("INSERT INTO newsletter_unsubscribe_tokens")) { this.tokens.set(params[0],{subscriber_id:params[1],campaign_id:params[2]||null});return {rows:[],rowCount:1}; }
    if (q.startsWith("UPDATE newsletter_subscribers SET coupon_email_sent_at")) { const s=this.subscribers.find(x=>x.id===params[0]);if(s)s.coupon_email_sent_at=new Date();return {rows:[],rowCount:s?1:0}; }
    if (q.startsWith("UPDATE newsletter_subscribers SET coupon_email_error")) { const s=this.subscribers.find(x=>x.id===params[0]);if(s)s.coupon_email_error=params[1];return {rows:[],rowCount:s?1:0}; }
    if (q.startsWith("SELECT s.id, s.email, s.status, s.consent_at")) {
      const s=this.subscribers.find(x=>x.first_order_coupon_code===params[0]&&x.email===String(params[2]).toLowerCase()&&x.status==="active"&&!this.suppressions.has(x.email));
      return {rows:s?[{id:s.id,email:s.email,status:s.status,consent_at:s.consent_at,coupon_redeemed_order_id:s.coupon_redeemed_order_id,has_prior_order:false}]:[],rowCount:s?1:0};
    }
    if (q.startsWith("SELECT s.id, s.email, s.status FROM newsletter_subscribers s")) {
      const s=this.subscribers.find(x=>x.id===params[0]&&x.status==="active"&&!this.suppressions.has(x.email));return {rows:s?[{id:s.id,email:s.email,status:s.status}]:[],rowCount:s?1:0};
    }
    if (q.startsWith("SELECT t.subscriber_id, s.email FROM newsletter_unsubscribe_tokens")) {
      const tok=this.tokens.get(params[0]),s=tok&&this.subscribers.find(x=>x.id===tok.subscriber_id);return {rows:s?[{subscriber_id:s.id,email:s.email}]:[],rowCount:s?1:0};
    }
    if (q.startsWith("UPDATE newsletter_subscribers SET status='unsubscribed'")) { const s=this.subscribers.find(x=>x.id===params[0]);if(s&&s.status!=="suppressed")s.status="unsubscribed";return {rows:[],rowCount:s?1:0}; }
    if (q.startsWith("INSERT INTO newsletter_suppressions")) { this.suppressions.set(params[0],params[1]||"unsubscribe");return {rows:[],rowCount:1}; }
    if (q.startsWith("UPDATE newsletter_unsubscribe_tokens")) return {rows:[],rowCount:1};
    if (q.startsWith("INSERT INTO newsletter_campaigns")) {
      const [id,name,subject,heading,message_markdown,banner_url,cta_label,cta_url,,created_by]=params;
      const campaign={id,name,subject,heading,message_markdown,banner_url,cta_label,cta_url,status:"draft",created_by,recipient_count:0,created_at:new Date()};
      this.campaigns.set(id,campaign);return {rows:[],rowCount:1};
    }
    if (q.startsWith("SELECT * FROM newsletter_campaigns WHERE id=$1")) {const c=this.campaigns.get(params[0]);return {rows:c?[{...c}]:[],rowCount:c?1:0};}
    if (q.startsWith("SELECT id,status,subject FROM newsletter_campaigns")) {const c=this.campaigns.get(params[0]);return {rows:c?[{id:c.id,status:c.status,subject:c.subject}]:[],rowCount:c?1:0};}
    if (q.startsWith("SELECT id,status FROM newsletter_campaigns")) {const c=this.campaigns.get(params[0]);return {rows:c?[{id:c.id,status:c.status}]:[],rowCount:c?1:0};}
    if (q.startsWith("SELECT count(*)::int AS count FROM newsletter_subscribers")) {
      const ids=params[0],rows=this.subscribers.filter(s=>s.status==="active"&&s.consent_at&&!this.suppressions.has(s.email)&&(!ids||ids.includes(s.id)));
      return {rows:[{count:rows.length}],rowCount:1};
    }
    if (q.startsWith("SELECT s.id,s.email FROM newsletter_subscribers s")) {
      const ids=params[0],rows=this.subscribers.filter(s=>s.status==="active"&&s.consent_at&&!this.suppressions.has(s.email)&&(!ids||ids.includes(s.id))).map(s=>({id:s.id,email:s.email}));
      return {rows,rowCount:rows.length};
    }
    if (q.startsWith("INSERT INTO newsletter_campaign_recipients")) {
      const [id,campaign_id,subscriber_id,email_snapshot]=params,r={id,campaign_id,subscriber_id,email_snapshot,status:"queued",attempts:0,retry_at:new Date(),delivery_status:"unknown",created_at:new Date()};
      this.recipients.push(r);return {rows:[],rowCount:1};
    }
    if (q.startsWith("UPDATE newsletter_campaigns SET status='queued'")) {
      const c=this.campaigns.get(params[0]);if(c){c.status="queued";c.recipient_count=params[1];}return {rows:[],rowCount:c?1:0};
    }
    if (q.startsWith("UPDATE newsletter_campaign_recipients r SET status='queued'")) {
      const r=this.recipients.find(x=>x.campaign_id===params[0]&&x.status==="failed"&&x.attempts<params[1]);
      if(r){const s=this.subscribers.find(x=>x.id===r.subscriber_id);if(s&&s.status==="active"&&!this.suppressions.has(s.email)){r.status="queued";r.error_code=null;return {rows:[{id:r.id}],rowCount:1};}}
      return {rows:[],rowCount:0};
    }
    if (q.startsWith("UPDATE newsletter_campaigns SET status='queued',completed_at=NULL")) {const c=this.campaigns.get(params[0]);if(c)c.status="queued";return {rows:[],rowCount:c?1:0};}
    if (q.startsWith("WITH next AS") && q.includes("SELECT c.id FROM newsletter_campaigns c")) {
      const c=[...this.campaigns.values()].find(x=>["queued","sending"].includes(x.status)&&(this.recipients.some(r=>r.campaign_id===x.id&&r.status==="queued")||!this.recipients.some(r=>r.campaign_id===x.id&&["queued","sending"].includes(r.status))));
      if(!c)return {rows:[],rowCount:0};c.status="sending";return {rows:[{...c}],rowCount:1};
    }
    if (q.startsWith("WITH next AS") && q.includes("SELECT id FROM newsletter_campaign_recipients")) {
      const r=this.recipients.find(x=>x.campaign_id===params[0]&&x.status==="queued");if(!r)return {rows:[],rowCount:0};r.status="sending";r.attempts++;return {rows:[{...r}],rowCount:1};
    }
    if (q.startsWith("INSERT INTO newsletter_delivery_events")) {
      const [event_id,provider_message_id,email,event_type]=params;if(this.deliveryEvents.has(event_id))return {rows:[],rowCount:0};
      this.deliveryEvents.set(event_id,{provider_message_id,email,event_type});return {rows:[{id:this.deliveryEvents.size}],rowCount:1};
    }
    if (q.startsWith("UPDATE newsletter_campaign_recipients SET delivery_status=$2")) {
      const [messageId,type,email]=params,r=this.recipients.find(x=>x.provider_message_id===messageId&&x.email_snapshot===email);
      if(r){r.delivery_status=type;if(["bounced","complaint"].includes(type))r.error_code=type;}return {rows:[],rowCount:r?1:0};
    }
    if (q.startsWith("UPDATE newsletter_subscribers SET status='suppressed'")) {
      const s=this.subscribers.find(x=>x.email===params[0]&&x.status==="active");if(s)s.status="suppressed";return {rows:s?[{id:s.id}]:[],rowCount:s?1:0};
    }
    if (q.startsWith("UPDATE newsletter_campaign_recipients SET status='sent'")) {
      const [id,messageId,email]=params,r=this.recipients.find(x=>x.id===id);if(r){r.status="sent";r.smtp_accepted_at=new Date();r.provider_message_id=messageId;r.delivery_status=this.deliveryEvents.size?([...(this.deliveryEvents.values())].find(e=>e.provider_message_id===messageId&&e.email===email)?.event_type||"accepted"):"accepted";}return {rows:[],rowCount:r?1:0};
    }
    if (q.startsWith("UPDATE newsletter_campaign_recipients SET status='failed',updated_at=NOW(),error_code=$2")) {
      const r=this.recipients.find(x=>x.id===params[0]);if(r){r.status="failed";r.error_code=params[1];}return {rows:[],rowCount:r?1:0};
    }
    if (q.startsWith("UPDATE newsletter_campaign_recipients SET status='failed',error_code='worker_interrupted'")) return {rows:[],rowCount:0};
    if (q.startsWith("SELECT count(*) FILTER (WHERE status='queued')")) {
      const rows=this.recipients.filter(r=>r.campaign_id===params[0]);return {rows:[{queued:rows.filter(r=>r.status==="queued").length,sending:rows.filter(r=>r.status==="sending").length,sent:rows.filter(r=>r.status==="sent").length,failed:rows.filter(r=>r.status==="failed").length,suppressed:rows.filter(r=>r.status==="suppressed").length}],rowCount:1};
    }
    if (q.startsWith("UPDATE newsletter_campaigns SET status=$2")) {const c=this.campaigns.get(params[0]);if(c)c.status=params[1];return {rows:[],rowCount:c?1:0};}
    if (q.startsWith("SELECT email_snapshot AS email,status,attempts")) {
      const rows=this.recipients.filter(r=>r.campaign_id===params[0]);return {rows:rows.map(r=>({email:r.email_snapshot,status:r.status,attempts:r.attempts,error_code:r.error_code,smtp_accepted_at:r.smtp_accepted_at,delivery_status:r.delivery_status})),rowCount:rows.length};
    }
    if (q.startsWith("SELECT count(*)::int AS total, count(*) FILTER")) {
      return {rows:[{total:this.subscribers.length,active:this.subscribers.filter(s=>s.status==="active").length,unsubscribed:this.subscribers.filter(s=>s.status==="unsubscribed").length}],rowCount:1};
    }
    if (q.startsWith("SELECT count(*)::int AS total_campaigns")) {
      return {rows:[{total_campaigns:this.campaigns.size,sent:this.recipients.filter(r=>r.status==="sent").length,delivered:this.recipients.filter(r=>r.delivery_status==="delivered").length,bounced:this.recipients.filter(r=>["bounced","complaint"].includes(r.delivery_status)).length,failed:this.recipients.filter(r=>r.status==="failed").length}],rowCount:1};
    }
    if (q.startsWith("SELECT c.id,c.name,c.subject")) {
      return {rows:[...this.campaigns.values()].map(c=>({...c,sent_count:this.recipients.filter(r=>r.campaign_id===c.id&&r.status==="sent").length,failed_count:this.recipients.filter(r=>r.campaign_id===c.id&&r.status==="failed").length,queued_count:this.recipients.filter(r=>r.campaign_id===c.id&&r.status==="queued").length,suppressed_count:0,delivered_count:this.recipients.filter(r=>r.campaign_id===c.id&&r.delivery_status==="delivered").length,bounced_count:this.recipients.filter(r=>r.campaign_id===c.id&&["bounced","complaint"].includes(r.delivery_status)).length})),rowCount:this.campaigns.size};
    }
    if (q.startsWith("SELECT s.id,s.email,s.status,s.source,s.consent_at")) {
      const status=params[0],search=params[1],rows=this.subscribers.filter(s=>(status==="all"||s.status===status)&&(!search||s.email.includes(search)));return {rows,rowCount:rows.length};
    }
    if (q.startsWith("SELECT id,email FROM newsletter_subscribers")) {const s=this.subscribers.find(x=>x.id===params[0]);return {rows:s?[{id:s.id,email:s.email}]:[],rowCount:s?1:0};}
    if (q.startsWith("UPDATE newsletter_subscribers SET status='suppressed'")) {const s=this.subscribers.find(x=>x.id===params[0]);if(s)s.status="suppressed";return {rows:[],rowCount:s?1:0};}
    throw new Error("newsletter test DB did not handle SQL: "+q);
  }
}

test("subscription, offer validation, protected campaign tools, queue, delivery events, and one-click unsubscribe work end to end", { timeout:10000 }, async () => {
  const db=new MemoryNewsletterDb(),emails=[];let failNextEmail=false;
  const mailer={isConfigured:true,sendMarketingEmail:async message=>{emails.push(message);if(failNextEmail){failNextEmail=false;return {delivered:false,errorCode:"mock_failure",temporary:false};}return {delivered:true,messageId:"message-"+emails.length};}};
  const service=createNewsletter({db,mailer,publicUrl:"https://myshopswift.co.uk",contactEmail:"info@myshopswift.co.uk",adminEmail:"admin@myshopswift.co.uk",deliveryWebhookSecret:"test-secret",sendRateMs:1000});
  await service.ensureSchema();
  const app=express();app.use(express.json());
  const requireAdmin=(req,res,next)=>req.get("x-test-admin")==="yes"?next():res.status(401).json({error:"Admin sign-in required"});
  const requireAuth=(req,res,next)=>{if(req.get("x-test-user")!=="yes")return res.status(401).json({error:"Sign-in required"});req.user={id:"user-1",email:"shopper@example.com"};next();};
  service.mount(app,{requireAdmin,requireAuth});
  const server=await new Promise(resolve=>{const s=app.listen(0,()=>resolve(s));});
  const base="http://127.0.0.1:"+server.address().port;
  const call=async(path,options={})=>{const response=await fetch(base+path,options),text=await response.text();let json;try{json=JSON.parse(text);}catch{}return {response,text,json};};
  try {
    let r=await call("/api/newsletter/subscribe",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({email:"not-an-email",consent:true})});
    assert.equal(r.response.status,400);
    r=await call("/api/newsletter/subscribe",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({email:"shopper@example.com",consent:false})});
    assert.equal(r.response.status,400);
    r=await call("/api/newsletter/subscribe",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({email:"shopper@example.com",consent:true})});
    assert.equal(r.response.status,200);assert.equal(db.subscribers.length,1);assert.equal(db.consentEvents.length,1);assert.match(emails[0].text,/SWIFT5-/);
    const coupon=db.subscribers[0].first_order_coupon_code;
    r=await call("/api/newsletter/subscribe",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({email:"shopper@example.com",consent:true})});
    assert.equal(r.response.status,200);assert.equal(r.json.alreadySubscribed,true);assert.equal(emails.length,1);
    r=await call("/api/newsletter/validate-offer",{method:"POST",headers:{"Content-Type":"application/json","x-test-user":"yes"},body:JSON.stringify({code:coupon})});
    assert.equal(r.response.status,200);assert.equal(r.json.valid,true);assert.equal(r.json.discountPercent,5);
    r=await call("/api/admin/newsletter/overview");assert.equal(r.response.status,401);

    const campaign={name:"Weekly restock",subject:"Fresh stock is here",heading:"This week at MyShopSwift",message:"New arrivals now in store.",bannerUrl:"",ctaLabel:"Shop now",ctaUrl:"https://myshopswift.co.uk"};
    r=await call("/api/admin/newsletter/campaigns",{method:"POST",headers:{"Content-Type":"application/json","x-test-admin":"yes"},body:JSON.stringify(campaign)});
    assert.equal(r.response.status,201);const campaignId=r.json.id;
    r=await call("/api/admin/newsletter/preview",{method:"POST",headers:{"Content-Type":"application/json","x-test-admin":"yes"},body:JSON.stringify(campaign)});
    assert.equal(r.response.status,200);assert.match(r.json.html,/This week at MyShopSwift/);
    r=await call("/api/admin/newsletter/campaigns/"+campaignId+"/test",{method:"POST",headers:{"Content-Type":"application/json","x-test-admin":"yes"},body:"{}"});
    assert.equal(r.response.status,200);assert.equal(emails.length,2);
    r=await call("/api/admin/newsletter/eligible-count",{headers:{"x-test-admin":"yes"}});
    assert.equal(r.json.count,1);
    r=await call("/api/admin/newsletter/campaigns/"+campaignId+"/send",{method:"POST",headers:{"Content-Type":"application/json","x-test-admin":"yes"},body:JSON.stringify({mode:"all",subscriberIds:[],expectedRecipientCount:1})});
    assert.equal(r.response.status,202);assert.equal(r.json.recipientCount,1);
    for(let i=0;i<30&&db.campaigns.get(campaignId).status!=="sent";i++)await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(db.campaigns.get(campaignId).status,"sent");assert.equal(emails.length,3);
    const campaignEmail=emails[2],rawUnsubscribe=new URL(campaignEmail.html.match(/href="([^"]*newsletter\/unsubscribe\?token=[^"]+)"/)[1]);
    const messageId=db.recipients[0].provider_message_id;
    r=await call("/api/newsletter/delivery-events",{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer wrong"},body:JSON.stringify({type:"delivered",email:"shopper@example.com",messageId,eventId:"event-1"})});
    assert.equal(r.response.status,401);
    r=await call("/api/newsletter/delivery-events",{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer test-secret"},body:JSON.stringify({type:"delivered",email:"shopper@example.com",messageId,eventId:"event-1"})});
    assert.equal(r.response.status,200);assert.equal(db.recipients[0].delivery_status,"delivered");
    r=await call("/api/admin/newsletter/overview",{headers:{"x-test-admin":"yes"}});
    assert.equal(r.json.campaigns.delivered,1);assert.equal(r.json.campaigns.sent,1);
    r=await call(rawUnsubscribe.pathname+rawUnsubscribe.search,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:"List-Unsubscribe=One-Click"});
    assert.equal(r.response.status,200);assert.equal(db.subscribers[0].status,"unsubscribed");
    r=await call("/api/admin/newsletter/eligible-count",{headers:{"x-test-admin":"yes"}});
    assert.equal(r.json.count,0);
    r=await call("/api/newsletter/subscribe",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({email:"bounce@example.com",consent:true})});
    assert.equal(r.response.status,200);
    r=await call("/api/admin/newsletter/campaigns",{method:"POST",headers:{"Content-Type":"application/json","x-test-admin":"yes"},body:JSON.stringify({...campaign,name:"Second campaign"})});
    assert.equal(r.response.status,201);const secondCampaignId=r.json.id;
    failNextEmail=true;
    r=await call("/api/admin/newsletter/campaigns/"+secondCampaignId+"/send",{method:"POST",headers:{"Content-Type":"application/json","x-test-admin":"yes"},body:JSON.stringify({mode:"all",subscriberIds:[],expectedRecipientCount:1})});
    assert.equal(r.response.status,202);
    for(let i=0;i<30&&db.campaigns.get(secondCampaignId).status!=="failed";i++)await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(db.campaigns.get(secondCampaignId).status,"failed");assert.equal(db.recipients[1].status,"failed");
    r=await call("/api/admin/newsletter/campaigns/"+secondCampaignId+"/retry-failed",{method:"POST",headers:{"Content-Type":"application/json","x-test-admin":"yes"},body:"{}"});
    assert.equal(r.response.status,200);assert.equal(r.json.queued,1);
    for(let i=0;i<30&&db.campaigns.get(secondCampaignId).status!=="sent";i++)await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(db.campaigns.get(secondCampaignId).status,"sent");
    const bouncedRecipient=db.recipients[1];
    r=await call("/api/newsletter/delivery-events",{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer test-secret"},body:JSON.stringify({type:"bounce",email:"bounce@example.com",messageId:bouncedRecipient.provider_message_id,eventId:"event-2"})});
    assert.equal(r.response.status,200);assert.equal(db.subscribers[1].status,"suppressed");assert.equal(db.suppressions.get("bounce@example.com"),"bounce");
    r=await call("/api/admin/newsletter/overview",{headers:{"x-test-admin":"yes"}});
    assert.equal(r.json.campaigns.bounced,1);
    r=await call("/api/admin/newsletter/eligible-count",{headers:{"x-test-admin":"yes"}});
    assert.equal(r.json.count,0);
    r=await call("/api/newsletter/validate-offer",{method:"POST",headers:{"Content-Type":"application/json","x-test-user":"yes"},body:JSON.stringify({code:coupon})});
    assert.equal(r.response.status,400);
  } finally {
    await new Promise(resolve=>server.close(resolve));
  }
});

test("promotional image: Cloudinary URLs are resized for email, other URLs are untouched, URL survives escaping", () => {
  const ctx = { websiteUrl: "https://myshopswift.co.uk", contactEmail: "info@myshopswift.co.uk", unsubscribeUrl: "https://myshopswift.co.uk/newsletter/unsubscribe?token=t" };
  const cld = "https://res.cloudinary.com/demo/image/upload/v1700000001/myshopswift/newsletter/abc.png";
  const html = buildEmail({ heading: "Hi", message: "x", bannerUrl: cld }, ctx).html;
  assert.ok(html.includes('src="https://res.cloudinary.com/demo/image/upload/q_auto,c_limit,w_1200/v1700000001/myshopswift/newsletter/abc.png"'));
  assert.match(html, /<img [^>]*style="[^"]*width:100%;max-width:100%;height:auto/);
  assert.ok(buildEmail({ heading: "Hi", message: "x", bannerUrl: cld.replace(".png", ".webp") }, ctx).html.includes("f_jpg,q_auto,c_limit,w_1200"));
  const legacy = "https://cdn.example.com/a b/promo.jpg";
  const legacyHtml = buildEmail({ heading: "Hi", message: "x", banner_url: cleanCampaign({ name: "n", subject: "s", heading: "h", message: "m", bannerUrl: legacy }).value.bannerUrl }, ctx).html;
  assert.ok(legacyHtml.includes('src="https://cdn.example.com/a%20b/promo.jpg"'));
  assert.ok(!buildEmail({ heading: "Hi", message: "x", bannerUrl: "" }, ctx).html.includes("<img"));
  assert.match(buildEmail({ heading: "Hi", message: "x", bannerUrl: cld }, ctx).text, /Promotional image: https:\/\/res\.cloudinary\.com/);
});

test("promotional image: campaign validation accepts empty/https/http and rejects unsafe or oversized values", () => {
  const base = { name: "n", subject: "s", heading: "h", message: "m" };
  assert.equal(cleanCampaign({ ...base }).value.bannerUrl, "");
  assert.equal(cleanCampaign({ ...base, bannerUrl: "" }).value.bannerUrl, "");
  assert.equal(cleanCampaign({ ...base, bannerUrl: "https://res.cloudinary.com/x/image/upload/v1/a.jpg" }).value.bannerUrl, "https://res.cloudinary.com/x/image/upload/v1/a.jpg");
  for (const bad of ["javascript:alert(1)", "data:image/png;base64,AAAA", "nope", 42, { a: 1 }, "https://x.com/" + "a".repeat(1100)]) {
    assert.ok(cleanCampaign({ ...base, bannerUrl: bad }).error, String(bad).slice(0, 30));
  }
});
