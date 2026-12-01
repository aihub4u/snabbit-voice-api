// Snabbit Voice Agent - mock booking APIs
// Zero-dependency Node.js (>=18) server. Backs the Smallest.ai voice agent
// until Snabbit shares its real APIs. Swap each handler's internals for the
// real API call later; keep the request/response shapes the agent uses.

const http = require("http");
const crypto = require("crypto");
const { URL } = require("url");

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || "";                 // optional: require x-api-key on /api/*
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "snabbit_test_secret";
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
const PAYMENT_TTL_MIN = Number(process.env.PAYMENT_TTL_MIN || 10);
const INSTANT_PRICE = Number(process.env.INSTANT_PRICE || 499);
const SCHEDULED_PRICE = Number(process.env.SCHEDULED_PRICE || 399);
const TZ = "Asia/Kolkata";

// Real integrations (all secrets come from env vars; never commit them)
const RZP_KEY_ID = process.env.RAZORPAY_KEY_ID || "";
const RZP_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || "";
const RZP_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || "";
const RAZORPAY_ON = Boolean(RZP_KEY_ID && RZP_KEY_SECRET);
// Amount actually charged on the payment link, in rupees. Defaults to 1 for testing.
const PAYMENT_AMOUNT_INR = Number(process.env.PAYMENT_AMOUNT_INR || 1);
const KARIX_WA_URL = process.env.KARIX_WA_URL || "https://rcmapi.instaalerts.zone/services/rcm/sendMessage";
const KARIX_WA_TOKEN = process.env.KARIX_WA_TOKEN || "";
const KARIX_WA_FROM = process.env.KARIX_WA_FROM || "";
const KARIX_WA_TEMPLATE_ID = process.env.KARIX_WA_TEMPLATE_ID || "";
const KARIX_WA_DN_ID = process.env.KARIX_WA_DN_ID || "1001";
// "full" sends the whole payment URL as the button value; "suffix" strips KARIX_WA_URL_PREFIX first
const KARIX_WA_BUTTON_MODE = process.env.KARIX_WA_BUTTON_MODE || "full";
const KARIX_WA_URL_PREFIX = process.env.KARIX_WA_URL_PREFIX || "";
// Karix URL shortening replaces the button value with its own short code; keep it off for /p/{{1}} templates
const KARIX_WA_SHORTEN = process.env.KARIX_WA_SHORTEN === "true";
const WHATSAPP_ON = Boolean(KARIX_WA_TOKEN && KARIX_WA_FROM && KARIX_WA_TEMPLATE_ID);

// ---------------------------------------------------------------- data
// Serviceable pincode prefixes (mock coverage) -> city
const COVERAGE = [
  { prefix: "5600", city: "Bengaluru" }, { prefix: "5601", city: "Bengaluru" },
  { prefix: "4000", city: "Mumbai" }, { prefix: "4001", city: "Mumbai" },
  { prefix: "1100", city: "Delhi" },
  { prefix: "1220", city: "Gurugram" },
  { prefix: "5000", city: "Hyderabad" },
  { prefix: "4110", city: "Pune" },
];
// Explicitly not-serviceable pincodes inside covered prefixes (for testing)
const BLOCKED = new Set(["560099", "400099"]);
// Pincodes where instant service is busy (for testing the fallback)
const INSTANT_BUSY = new Set(["560037", "110099"]);
const SLOT_FIRST_HOUR = 8, SLOT_LAST_HOUR = 22;

const payments = new Map(); // payment_id -> payment
const bookings = new Map(); // booking_id -> booking
const whatsappLog = [];     // mock outbound WhatsApp messages

// ---------------------------------------------------------------- helpers
const id = (p) => `${p}_${crypto.randomBytes(5).toString("hex")}`;
const digits = (v) => String(v ?? "").replace(/\D/g, "");

function istNow() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })
      .formatToParts(new Date()).map((p) => [p.type, p.value])
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) % 24, minute: Number(parts.minute) };
}
function hourLabel(h) {
  const suffix = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12} ${suffix}`;
}
function normalizePhone(v) {
  let d = digits(v);
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return d.length === 10 ? d : null;
}
function checkPincode(raw) {
  const pincode = digits(raw);
  if (!/^[1-9]\d{5}$/.test(pincode)) return { pincode, valid: false, serviceable: false };
  const zone = COVERAGE.find((z) => pincode.startsWith(z.prefix));
  if (!zone || BLOCKED.has(pincode)) return { pincode, valid: true, serviceable: false };
  return { pincode, valid: true, serviceable: true, city: zone.city };
}
function todaysSlots(pincode) {
  // Next 3 open hourly slots between 8 AM and 10 PM IST, starting at least
  // 60 minutes from now. After the last slot of the day, offer tomorrow's.
  const now = istNow();
  const minHour = now.hour + (now.minute > 0 ? 2 : 1);
  const seed = Number(String(pincode || "0").slice(-1));
  const build = (date, day, fromHour) => {
    const out = [];
    for (let h = Math.max(SLOT_FIRST_HOUR, fromHour); h <= SLOT_LAST_HOUR && out.length < 3; h++) {
      if ((h + seed) % 4 === 0) continue; // pretend this hour is fully booked
      out.push({ slot_id: `${date}-${String(h).padStart(2, "0")}00`, label: hourLabel(h), day,
        start_time: `${date}T${String(h).padStart(2, "0")}:00:00+05:30` });
    }
    return out;
  };
  const today = build(now.date, "today", minHour);
  if (today.length) return today;
  const t = new Date(`${now.date}T12:00:00+05:30`); t.setUTCDate(t.getUTCDate() + 1);
  return build(t.toISOString().slice(0, 10), "tomorrow", SLOT_FIRST_HOUR);
}
function expirePayments() {
  const now = Date.now();
  for (const p of payments.values()) {
    if (p.status === "pending" && now > p.expires_at) { p.status = "expired"; p.updated_at = new Date().toISOString(); }
  }
}
function paymentView(p) {
  return {
    payment_id: p.payment_id, status: p.status, amount: p.amount, currency: "INR",
    service_type: p.service_type, slot_id: p.slot_id || null, phone: p.phone,
    payment_link: p.share_link || p.payment_link, gateway: p.gateway, clicks: p.clicks || 0,
    expires_at: new Date(p.expires_at).toISOString(), updated_at: p.updated_at,
  };
}
function baseUrl(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
  const proto = req.headers["x-forwarded-proto"] || "http";
  return `${proto}://${req.headers.host}`;
}

// ---------------------------------------------------------------- http plumbing
function send(res, status, body, type = "application/json", extraHeaders = {}) {
  const payload = type === "application/json" ? JSON.stringify(body, null, 2) : body;
  res.writeHead(status, {
    "Content-Type": `${type}; charset=utf-8`,
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, x-api-key, x-razorpay-signature",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    ...extraHeaders,
  });
  res.end(payload);
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on("end", () => {
      req.rawBody = data;
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); }
      catch { resolve(Object.fromEntries(new URLSearchParams(data))); }
    });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- Razorpay + Karix WhatsApp
async function rzp(method, path, body) {
  const res = await fetch(`${process.env.RAZORPAY_API_BASE || "https://api.razorpay.com/v1"}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: "Basic " + Buffer.from(`${RZP_KEY_ID}:${RZP_KEY_SECRET}`).toString("base64") },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Razorpay ${res.status}: ${json?.error?.description || JSON.stringify(json)}`);
  return json;
}
const RZP_STATUS = { created: "pending", partially_paid: "pending", paid: "success", cancelled: "cancelled", expired: "expired" };

async function sendWhatsAppLink(phone, link, ref) {
  const buttonValue = KARIX_WA_BUTTON_MODE === "suffix" && KARIX_WA_URL_PREFIX && link.startsWith(KARIX_WA_URL_PREFIX)
    ? link.slice(KARIX_WA_URL_PREFIX.length) : link;
  const payload = {
    message: {
      channel: "WABA",
      content: {
        preview_url: false, type: "MEDIA_TEMPLATE",
        mediaTemplate: { templateId: KARIX_WA_TEMPLATE_ID, bodyParameterValues: {},
          buttons: { actions: [{ index: "0", payload: buttonValue, type: "url" }] } },
        shorten_url: KARIX_WA_SHORTEN,
      },
      recipient: { to: `91${phone}`, recipient_type: "individual",
        reference: { cust_ref: ref, messageTag1: "snabbit_payment_link", conversationId: ref } },
      sender: { from: KARIX_WA_FROM },
      preferences: { webHookDNId: KARIX_WA_DN_ID },
    },
    metaData: { version: "v1.0.9" },
  };
  const res = await fetch(KARIX_WA_URL, { method: "POST", headers: { "Content-Type": "application/json", Authentication: `Bearer ${KARIX_WA_TOKEN}` }, body: JSON.stringify(payload) });
  const text = await res.text();
  console.log("karix whatsapp", res.status, text.slice(0, 300));
  return { ok: res.ok, status: res.status, response: text.slice(0, 500) };
}

// ---------------------------------------------------------------- handlers
const routes = {};
const route = (method, path, fn) => { routes[`${method} ${path}`] = fn; };

route("GET", "/", async (req) => ({ status: 200, type: "text/html", body: homePage(baseUrl(req)) }));
route("GET", "/health", async () => ({ body: { ok: true, service: "snabbit-voice-api", time_ist: istNow(), razorpay: RAZORPAY_ON, whatsapp: WHATSAPP_ON, payment_amount_inr: RAZORPAY_ON ? PAYMENT_AMOUNT_INR : null } }));

// 1. Serviceability
// Known customers (outbound calls): saved addresses keyed by 10-digit phone.
// Loaded from the CUSTOMER_PROFILES env var (JSON) so personal data stays out of the repo, e.g.
// {"98xxxxxxxx":{"name":"Raj","addresses":[{"label":"Home","address":"..., Bengaluru 560073"}]}}
const customers = new Map();
try {
  const raw = JSON.parse(process.env.CUSTOMER_PROFILES || "{}");
  for (const [ph, prof] of Object.entries(raw)) {
    const k = normalizePhone(ph);
    if (k) customers.set(k, { name: prof.name || null, addresses: (prof.addresses || []).map((a) => typeof a === "string" ? { label: "Home", address: a } : a) });
  }
} catch (e) { console.error("CUSTOMER_PROFILES is not valid JSON:", e.message); }
function addressView(a) {
  if (!a) return null;
  const pincode = digits(a.pincode || (String(a.address).match(/\b[1-9]\d{5}\b/) || [])[0] || "");
  const r = checkPincode(pincode);
  return { label: a.label || "Home", address: a.address, pincode: r.valid ? r.pincode : null, city: r.city || null, serviceable: r.serviceable };
}
async function customerLookup(req, b) {
  const q = new URL(req.url, "http://x").searchParams;
  const phone = normalizePhone(b.phone || q.get("phone"));
  if (!phone) return { status: 400, body: { found: false, error: "INVALID_PHONE", message: "Phone number is missing or invalid." } };
  const c = customers.get(phone);
  if (!c || !c.addresses.length) return { body: { found: false, phone, has_saved_address: false, message: "No saved address for this customer. Ask for the full service address with pincode." } };
  const addresses = c.addresses.map(addressView);
  const d = addresses[0];
  return { body: { found: true, phone, name: c.name, has_saved_address: true, default_address: d, addresses,
    message: `Saved address: ${d.address}.` + (d.serviceable ? "" : " Note: this address is not in a serviceable area.") } };
}
route("GET", "/api/customer", customerLookup);
route("POST", "/api/customer", customerLookup);

route("POST", "/api/serviceability", async (req, b) => {
  const r = checkPincode(b.pincode);
  let message;
  if (!r.valid) message = "That doesn't seem to be a valid 6-digit pincode.";
  else if (!r.serviceable) message = "Sorry, we currently do not serve this area.";
  else message = `Great, we serve ${r.city}.`;
  return { body: { ...r, city: r.city || null, message } };
});

// 2. Instant availability + price
route("POST", "/api/instant-availability", async (req, b) => {
  const r = checkPincode(b.pincode);
  if (!r.serviceable) return { status: 400, body: { available: false, error: "PINCODE_NOT_SERVICEABLE", message: "This pincode is not serviceable." } };
  const busy = INSTANT_BUSY.has(r.pincode);
  return {
    body: busy
      ? { available: false, pincode: r.pincode, message: "Instant service is not available right now. A scheduled slot can be offered instead." }
      : { available: true, pincode: r.pincode, price: INSTANT_PRICE, currency: "INR", eta_minutes: 45,
          message: `Instant service is available. The price is ${INSTANT_PRICE} rupees and a professional can reach you in about 45 minutes.` },
  };
});

// 3. Today's slots + price
route("POST", "/api/slots", async (req, b) => {
  const r = checkPincode(b.pincode);
  if (!r.serviceable) return { status: 400, body: { error: "PINCODE_NOT_SERVICEABLE", slots: [], message: "This pincode is not serviceable." } };
  const slots = todaysSlots(r.pincode);
  const labels = slots.map((s) => s.label);
  return {
    body: {
      pincode: r.pincode, date: slots[0]?.slot_id.slice(0, 10) || istNow().date, day: slots[0]?.day || "today", price: SCHEDULED_PRICE, currency: "INR", slots,
      slot_labels: labels.join(", "),
      message: slots.length
        ? `Available slots ${slots[0].day}: ${labels.join(", ")}. The price is ${SCHEDULED_PRICE} rupees.`
        : "There are no slots available.",
    },
  };
});

// 4. Create payment link and send it on WhatsApp (mock)
route("POST", "/api/payments/link", async (req, b) => {
  const phone = normalizePhone(b.phone);
  if (!phone) return { status: 400, body: { error: "INVALID_PHONE", message: "A valid 10-digit mobile number is needed to send the payment link." } };
  const service_type = String(b.service_type || "").toLowerCase().includes("instant") ? "instant" : "scheduled";
  const r = checkPincode(b.pincode);
  if (b.pincode && !r.serviceable) return { status: 400, body: { error: "PINCODE_NOT_SERVICEABLE" } };
  let slot = null;
  if (service_type === "scheduled") {
    slot = resolveSlot(r.pincode, b.slot_id || b.slot);
    if (!slot) return { status: 400, body: { error: "INVALID_SLOT", message: "Please pick one of today's available slots." } };
  }
  const price = service_type === "instant" ? INSTANT_PRICE : SCHEDULED_PRICE;
  const amount = RAZORPAY_ON ? PAYMENT_AMOUNT_INR : (Number(b.amount) || price);
  const payment_id = id("pay");
  let payment_link = `${baseUrl(req)}/pay/${payment_id}`;
  let gateway_link_id = null;
  let expires_at = Date.now() + PAYMENT_TTL_MIN * 60 * 1000;
  if (RAZORPAY_ON) {
    // Razorpay needs expire_by at least 15 minutes ahead
    const expireBy = Math.floor(Date.now() / 1000) + Math.max(PAYMENT_TTL_MIN, 16) * 60;
    try {
      const link = await rzp("POST", "/payment_links", {
        amount: Math.round(amount * 100), currency: "INR", accept_partial: false,
        reference_id: payment_id,
        description: `Snabbit ${service_type} service${slot ? `, ${slot.day} ${slot.label}` : ""}`,
        customer: { contact: `+91${phone}` },
        notify: { sms: false, email: false }, reminder_enable: false,
        notes: { payment_id, pincode: r.pincode || "", service_type },
        expire_by: expireBy,
      });
      payment_link = link.short_url; gateway_link_id = link.id; expires_at = expireBy * 1000;
    } catch (e) {
      console.error(e.message);
      return { status: 502, body: { error: "PAYMENT_LINK_FAILED", message: "Could not create the payment link right now." } };
    }
  }
  const p = {
    payment_id, phone, amount, service_type, pincode: r.pincode || null,
    slot_id: slot?.slot_id, slot_label: slot ? `${slot.day} ${slot.label}` : null, gateway: RAZORPAY_ON ? "razorpay" : "mock",
    gateway_link_id, status: "pending", payment_link, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    expires_at,
  };
  payments.set(payment_id, p);
  let whatsapp = { ok: true, mock: true };
  // Customers get our own link; it redirects to the gateway checkout on click
  p.share_link = `${baseUrl(req)}/p/${payment_id}`;
  if (WHATSAPP_ON) {
    try { whatsapp = await sendWhatsAppLink(phone, p.share_link, payment_id); }
    catch (e) { console.error("whatsapp", e.message); whatsapp = { ok: false, error: e.message }; }
  }
  whatsappLog.push({ to: `+91${phone}`, payment_id, link: p.share_link, gateway_link: payment_link, amount, sent_at: new Date().toISOString(), mock: !WHATSAPP_ON, result: whatsapp });
  return { body: { ...paymentView(p), whatsapp_sent: whatsapp.ok, whatsapp_mock: !WHATSAPP_ON,
    message: whatsapp.ok ? `Payment link for ${amount} rupees sent on WhatsApp.` : "The payment link was created but the WhatsApp message failed to send." } };
});

async function refreshFromGateway(p) {
  if (!RAZORPAY_ON || !p.gateway_link_id || p.status !== "pending") return;
  try {
    const link = await rzp("GET", `/payment_links/${p.gateway_link_id}`);
    const st = RZP_STATUS[link.status] || "pending";
    if (st !== p.status) { p.status = st; p.updated_at = new Date().toISOString(); }
  } catch (e) { console.error("rzp status", e.message); }
}

// 5. Payment status (agent polls this; supports long-poll up to 20s)
async function paymentStatus(req, b, params) {
  const pid = params.id || b.payment_id;
  const wait = Math.min(Number(b.wait_seconds ?? 0) || 0, 20);
  const until = Date.now() + wait * 1000;
  let p = payments.get(pid);
  if (!p) return { status: 404, body: { error: "PAYMENT_NOT_FOUND", status: "not_found" } };
  while (true) {
    await refreshFromGateway(p);
    if (!RAZORPAY_ON) expirePayments();
    if (p.status !== "pending" || Date.now() >= until) break;
    await sleep(1500);
  }
  const messages = { pending: "Payment is still pending.", success: "Payment received.", failed: "The payment failed.", expired: "The payment link expired.", cancelled: "The payment was cancelled." };
  return { body: { ...paymentView(p), message: messages[p.status] } };
}
route("POST", "/api/payments/status", paymentStatus);
route("GET", "/api/payments/:id", paymentStatus);

// 6. Payment gateway webhook (Razorpay-style payload)
route("POST", "/api/payments/webhook", async (req, b) => {
  const sig = req.headers["x-razorpay-signature"];
  const secret = RZP_WEBHOOK_SECRET || WEBHOOK_SECRET;
  if (sig || RZP_WEBHOOK_SECRET) {
    const expected = crypto.createHmac("sha256", secret).update(req.rawBody || "").digest("hex");
    if (sig !== expected) return { status: 401, body: { error: "BAD_SIGNATURE" } };
  }
  const entity = b?.payload?.payment?.entity || {};
  const plink = b?.payload?.payment_link?.entity || {};
  const pid = plink.reference_id || plink.notes?.payment_id || entity.notes?.payment_id || b.payment_id;
  const p = payments.get(pid);
  if (!p) return { status: 404, body: { error: "PAYMENT_NOT_FOUND" } };
  const event = b.event || "";
  if (event === "payment_link.paid" || event === "payment.captured" || b.status === "success") p.status = "success";
  else if (event === "payment_link.expired") p.status = "expired";
  else if (event === "payment_link.cancelled") p.status = "cancelled";
  else if (event === "payment.failed" || b.status === "failed") p.status = "failed";
  p.gateway_payment_id = entity.id || p.gateway_payment_id;
  p.updated_at = new Date().toISOString();
  return { body: { ok: true, payment_id: p.payment_id, status: p.status } };
});

// 7. Cancel a pending payment (user chose cancel after failure/timeout)
route("POST", "/api/payments/cancel", async (req, b) => {
  const p = payments.get(b.payment_id);
  if (!p) return { status: 404, body: { error: "PAYMENT_NOT_FOUND" } };
  if (p.status === "pending" && RAZORPAY_ON && p.gateway_link_id) {
    try { await rzp("POST", `/payment_links/${p.gateway_link_id}/cancel`); } catch (e) { console.error("rzp cancel", e.message); }
  }
  if (p.status === "pending") p.status = "cancelled";
  p.updated_at = new Date().toISOString();
  return { body: { ...paymentView(p), message: "Booking process cancelled." } };
});

// 8. Confirm booking
route("POST", "/api/bookings", async (req, b) => {
  const r = checkPincode(b.pincode);
  if (!r.serviceable) return { status: 400, body: { error: "PINCODE_NOT_SERVICEABLE", message: "This pincode is not serviceable." } };
  const service_type = String(b.service_type || "").toLowerCase().includes("instant") ? "instant" : "scheduled";
  const payment_mode = String(b.payment_mode || "").toLowerCase().replace(/[\s-]/g, "_").includes("now") ? "pay_now" : "pay_after";
  let slot = null;
  if (service_type === "scheduled") {
    slot = resolveSlot(r.pincode, b.slot_id || b.slot);
    if (!slot) return { status: 400, body: { error: "INVALID_SLOT", message: "That slot is no longer available." } };
  }
  let p = null;
  if (payment_mode === "pay_now") {
    p = payments.get(b.payment_id);
    expirePayments();
    if (!p) return { status: 400, body: { error: "PAYMENT_REQUIRED", message: "Payment ID is required for pay now bookings." } };
    if (p.status !== "success") return { status: 402, body: { error: "PAYMENT_NOT_COMPLETED", payment_status: p.status, message: "Payment is not completed yet." } };
    if (p.booking_id) return { body: { ...bookings.get(p.booking_id), idempotent_replay: true } };
  }
  const booking_id = `SNB${Date.now().toString().slice(-6)}${crypto.randomInt(10, 99)}`;
  const amount = p ? p.amount : (service_type === "instant" ? INSTANT_PRICE : SCHEDULED_PRICE);
  const booking = {
    booking_id, status: "confirmed", service_type, pincode: r.pincode, city: r.city,
    slot_id: slot?.slot_id || null, slot_label: slot ? `${slot.day} at ${slot.label}` : null,
    payment_mode, payment_status: p ? "paid" : "due_after_service", payment_id: p?.payment_id || null,
    amount, currency: "INR", phone: normalizePhone(b.phone), address: b.address ? String(b.address).slice(0, 300) : null, created_at: new Date().toISOString(),
    message: service_type === "instant"
      ? `Your instant service booking is confirmed. Booking ID ${booking_id}. Our professional will reach you shortly.`
      : `Your service is confirmed for ${slot.day} at ${slot.label}. Booking ID ${booking_id}.`,
  };
  bookings.set(booking_id, booking);
  if (p) p.booking_id = booking_id;
  return { status: 201, body: booking };
});
route("GET", "/api/bookings/:id", async (req, b, params) => {
  const bk = bookings.get(params.id);
  return bk ? { body: bk } : { status: 404, body: { error: "BOOKING_NOT_FOUND" } };
});

// Tester page: WhatsApp is mocked, so testers open payment links from here
route("GET", "/demo", async () => {
  expirePayments();
  const rows = [...payments.values()].reverse().slice(0, 20).map((p) =>
    `<tr><td>${new Date(p.created_at).toLocaleTimeString("en-IN", { timeZone: TZ })}</td><td>${p.phone}</td><td>${p.service_type}${p.slot_label ? ` (${p.slot_label})` : ""}</td><td>₹${p.amount}</td><td>${p.gateway}</td><td><b>${p.status}</b></td><td>${p.status === "pending" ? `<a href="/p/${p.payment_id}" target="_blank">Open link</a> (${p.clicks || 0} clicks)` : ""}</td></tr>`).join("");
  const bk = [...bookings.values()].reverse().slice(0, 10).map((b) =>
    `<tr><td>${b.booking_id}</td><td>${b.service_type}${b.slot_label ? ` (${b.slot_label})` : ""}</td><td>${b.address ? b.address.replace(/</g, "&lt;") : b.pincode}</td><td>${b.payment_mode}</td><td>${b.payment_status}</td></tr>`).join("");
  return { type: "text/html", body: page("Snabbit test console", `<h1>Snabbit test console</h1>
<p class="muted">WhatsApp sending is mocked. When the agent says it sent a payment link, open it here, pay, then tell the agent you've paid. Auto-refreshes every 5 s.</p>
<h3>Payment links</h3><table cellpadding="6" style="font-size:14px;border-collapse:collapse;width:100%">${rows || "<tr><td class=muted>None yet</td></tr>"}</table>
<h3>Bookings</h3><table cellpadding="6" style="font-size:14px;border-collapse:collapse;width:100%">${bk || "<tr><td class=muted>None yet</td></tr>"}</table>
<script>setTimeout(()=>location.reload(),5000)</script>`).replace("max-width:460px", "max-width:760px") };
});

// Short customer-facing link sent on WhatsApp: /p/<payment_id>
async function openPaymentLink(p) {
  await refreshFromGateway(p);
  if (p.gateway !== "razorpay") expirePayments();
  p.clicks = (p.clicks || 0) + 1;
  p.last_clicked_at = new Date().toISOString();
  const info = (title, msg) => ({ type: "text/html", body: page(title, `<div class="card"><h1>Snabbit Services</h1><p>${msg}</p></div>`) });
  if (p.status === "success") return info("Payment received", "Payment received. Your booking is confirmed. You can close this page.");
  if (p.status === "expired") return info("Link expired", "This payment link has expired. Please ask our assistant for a new link.");
  if (p.status === "cancelled") return info("Link cancelled", "This payment link was cancelled.");
  if (p.status === "failed") return info("Payment failed", "This payment didn't go through. Please ask our assistant for a new link.");
  if (p.gateway === "razorpay") return { status: 302, type: "text/plain", body: "", headers: { Location: p.payment_link, "Cache-Control": "no-store" } };
  return { type: "text/html", body: checkoutPage(p) };
}
route("GET", "/p/:id", async (req, b, params) => {
  const p = payments.get(params.id);
  if (!p) return { status: 404, type: "text/html", body: page("Link not found", '<div class="card"><h1>Snabbit Services</h1><p>This payment link is invalid or has expired.</p></div>') };
  return openPaymentLink(p);
});

// ================================================================ Cholamandalam EMI collection demo
// Delinquent-customer collection agent: account lookup, pay-now link on WhatsApp (same
// Razorpay + Karix setup), part-payment plans, promise-to-pay and a call-outcome log
// (stand-in for the Google Sheet in the CL Finance flow). Demo data only.
const CHOLA_EMI = Number(process.env.CHOLA_EMI_AMOUNT || 3500);
const CHOLA_DISCOUNT = Number(process.env.CHOLA_ONCALL_DISCOUNT || 200);
const CHOLA_MIN_PART = Number(process.env.CHOLA_MIN_PART_PAYMENT || 1000);
const CHOLA_OFFER_MIN = Number(process.env.CHOLA_OFFER_MINUTES || 5);
const cholaCustomers = new Map(); // phone -> overrides from CHOLA_CUSTOMERS env (JSON)
try { for (const [ph, v] of Object.entries(JSON.parse(process.env.CHOLA_CUSTOMERS || "{}"))) { const k = normalizePhone(ph); if (k) cholaCustomers.set(k, v); } }
catch (e) { console.error("CHOLA_CUSTOMERS is not valid JSON:", e.message); }
const cholaLog = { payments: [], promises: [], outcomes: [] };

function addDays(dateStr, n) { const d = new Date(dateStr + "T00:00:00+05:30"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function spokenDate(iso) { return new Date(iso + "T12:00:00+05:30").toLocaleDateString("en-IN", { timeZone: TZ, day: "numeric", month: "long", year: "numeric" }); }
function cholaAccount(phone) {
  const o = cholaCustomers.get(phone) || {};
  const today = istNow().date;
  const emi = Number(o.emi_amount || CHOLA_EMI);
  const due_date = o.due_date || addDays(today, -12);
  const days_overdue = Math.max(0, Math.round((new Date(today) - new Date(due_date)) / 864e5));
  const paid = cholaLog.payments.filter((x) => x.phone === phone && x.status === "success").reduce((a, x) => a + x.amount_due_now, 0);
  const outstanding = Math.max(0, emi - paid);
  const half = Math.round(outstanding / 2);
  return {
    found: true, phone, customer_name: o.name || null, lender: "Cholamandalam Finance",
    loan_type: o.loan_type || "vehicle loan", loan_account_last4: String(o.loan_last4 || "4821"),
    emi_amount: emi, outstanding_amount: outstanding, due_date, due_date_spoken: spokenDate(due_date), days_overdue,
    on_call_discount: outstanding === emi ? CHOLA_DISCOUNT : 0,
    pay_now_amount: outstanding === emi ? emi - CHOLA_DISCOUNT : outstanding,
    offer_valid_minutes: CHOLA_OFFER_MIN,
    part_payment: {
      minimum_now: Math.min(CHOLA_MIN_PART, outstanding),
      plans: outstanding > CHOLA_MIN_PART ? [
        { plan: "A", pay_now: half, balance: outstanding - half, balance_due_by: addDays(today, 7), balance_due_by_spoken: spokenDate(addDays(today, 7)) },
        { plan: "B", pay_now: CHOLA_MIN_PART, balance: outstanding - CHOLA_MIN_PART, balance_due_by: addDays(today, 15), balance_due_by_spoken: spokenDate(addDays(today, 15)) },
      ] : [],
      note: "The on-call discount applies only to full payment. Any custom amount at or above the minimum is accepted; the balance must be cleared within 15 days.",
    },
    consequences_note: "Continued non-payment attracts late payment charges and is reported to credit bureaus, which affects the customer's credit score.",
    message: `Overdue EMI of ${emi} rupees on loan account ending ${o.loan_last4 || "4821"}, due on ${spokenDate(due_date)}, ${days_overdue} days overdue. Outstanding ${outstanding} rupees.`,
  };
}
route("POST", "/api/chola/account", async (req, b) => {
  const phone = normalizePhone(b.phone);
  if (!phone) return { status: 400, body: { found: false, error: "INVALID_PHONE", message: "Phone number is missing or invalid." } };
  return { body: cholaAccount(phone) };
});

route("POST", "/api/chola/payment-link", async (req, b) => {
  const phone = normalizePhone(b.phone);
  if (!phone) return { status: 400, body: { error: "INVALID_PHONE", message: "A valid 10-digit mobile number is needed." } };
  const acc = cholaAccount(phone);
  if (acc.outstanding_amount <= 0) return { status: 400, body: { error: "NOTHING_DUE", message: "There is no outstanding amount on this account." } };
  const type = String(b.payment_type || "full").toLowerCase().includes("part") ? "partial" : "full";
  let due_now = type === "full" ? acc.pay_now_amount : Math.round(Number(b.amount));
  if (type === "partial") {
    if (!due_now || due_now < acc.part_payment.minimum_now) return { status: 400, body: { error: "BELOW_MINIMUM", minimum_now: acc.part_payment.minimum_now, message: `The minimum part payment is ${acc.part_payment.minimum_now} rupees.` } };
    if (due_now >= acc.outstanding_amount) { due_now = acc.outstanding_amount; }
  }
  const charged = RAZORPAY_ON ? PAYMENT_AMOUNT_INR : due_now; // test mode charges a token amount
  const payment_id = id("pay");
  let payment_link = `${baseUrl(req)}/pay/${payment_id}`, gateway_link_id = null, expires_at = Date.now() + PAYMENT_TTL_MIN * 60 * 1000;
  if (RAZORPAY_ON) {
    const expireBy = Math.floor(Date.now() / 1000) + Math.max(PAYMENT_TTL_MIN, 16) * 60;
    try {
      const link = await rzp("POST", "/payment_links", {
        amount: Math.round(charged * 100), currency: "INR", accept_partial: false, reference_id: payment_id,
        description: `Cholamandalam EMI ${type} payment, loan ending ${acc.loan_account_last4} (Rs ${due_now})`,
        customer: { contact: `+91${phone}` }, notify: { sms: false, email: false }, reminder_enable: false,
        notes: { payment_id, client: "cholamandalam", payment_type: type, amount_due_now: String(due_now) }, expire_by: expireBy,
      });
      payment_link = link.short_url; gateway_link_id = link.id; expires_at = expireBy * 1000;
    } catch (e) { console.error(e.message); return { status: 502, body: { error: "PAYMENT_LINK_FAILED", message: "Could not create the payment link right now." } }; }
  }
  const p = { payment_id, phone, amount: charged, service_type: `chola_${type}`, gateway: RAZORPAY_ON ? "razorpay" : "mock", gateway_link_id,
    status: "pending", payment_link, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), expires_at, client: "chola", amount_due_now: due_now };
  payments.set(payment_id, p);
  p.share_link = `${baseUrl(req)}/p/${payment_id}`;
  let whatsapp = { ok: true, mock: true };
  if (WHATSAPP_ON) { try { whatsapp = await sendWhatsAppLink(phone, p.share_link, payment_id); } catch (e) { whatsapp = { ok: false, error: e.message }; } }
  whatsappLog.push({ to: `+91${phone}`, payment_id, link: p.share_link, gateway_link: payment_link, amount: charged, sent_at: new Date().toISOString(), mock: !WHATSAPP_ON, result: whatsapp });
  cholaLog.payments.push(p);
  return { body: { ...paymentView(p), payment_type: type, amount_due_now: due_now, test_charge_inr: charged, whatsapp_sent: whatsapp.ok,
    message: whatsapp.ok ? `Payment link for ${due_now} rupees sent on WhatsApp.` : "The payment link was created but the WhatsApp message failed to send." } };
});

route("POST", "/api/chola/promise-to-pay", async (req, b) => {
  const phone = normalizePhone(b.phone);
  if (!phone) return { status: 400, body: { error: "INVALID_PHONE", message: "Phone number is missing or invalid." } };
  const date = String(b.promise_date || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { status: 400, body: { error: "INVALID_DATE", message: "Give the promised date as YYYY-MM-DD." } };
  const today = istNow().date;
  if (date < today) return { status: 400, body: { error: "DATE_IN_PAST", message: "The promised date cannot be in the past." } };
  // Balance after a part payment follows the part-payment plans (up to 15 days); a fresh promise must be within 7 days.
  const partPaid = cholaLog.payments.some((p) => p.phone === phone && p.service_type === "chola_partial" && p.status === "success");
  const maxDays = partPaid ? 15 : 7;
  if (date > addDays(today, maxDays)) return { status: 400, body: { error: "DATE_TOO_FAR", latest_allowed: addDays(today, maxDays), message: `The promise-to-pay date must be within ${maxDays} days, on or before ${spokenDate(addDays(today, maxDays))}.` } };
  const acc = cholaAccount(phone);
  const ptp = { ptp_id: id("ptp"), phone, promise_date: date, promise_date_spoken: spokenDate(date), callback_time: b.callback_time || b.promise_time || null,
    amount: Number(b.amount) || acc.outstanding_amount, reason: b.reason || null, created_at: new Date().toISOString() };
  cholaLog.promises.push(ptp);
  return { status: 201, body: { ...ptp, message: `Promise to pay ${ptp.amount} rupees recorded for ${ptp.promise_date_spoken}${ptp.callback_time ? `, follow-up call at ${ptp.callback_time}` : ""}.` } };
});

route("POST", "/api/chola/call-outcome", async (req, b) => {
  const phone = normalizePhone(b.phone);
  const allowed = ["paid_full", "paid_partial", "promise_to_pay", "refused", "dispute", "callback", "wrong_number", "no_resolution"];
  const status = allowed.includes(b.status) ? b.status : "no_resolution";
  const row = { phone, status, amount_paid: Number(b.amount_paid) || 0, callback_date: b.callback_date || null, reason: b.reason || null, logged_at: new Date().toISOString() };
  cholaLog.outcomes.push(row);
  return { status: 201, body: { ok: true, ...row, message: "Call outcome recorded." } };
});

route("GET", "/chola", async () => {
  const esc = (v) => String(v ?? "").replace(/</g, "&lt;");
  const t = (iso) => new Date(iso).toLocaleTimeString("en-IN", { timeZone: TZ });
  const pays = cholaLog.payments.slice().reverse().slice(0, 15).map((p) => `<tr><td>${t(p.created_at)}</td><td>${p.phone}</td><td>${p.service_type.replace("chola_", "")}</td><td>₹${p.amount_due_now}</td><td><b>${p.status}</b></td><td>${p.status === "pending" ? `<a href="/p/${p.payment_id}" target="_blank">Open link</a>` : ""}</td></tr>`).join("");
  const ptps = cholaLog.promises.slice().reverse().slice(0, 15).map((x) => `<tr><td>${t(x.created_at)}</td><td>${x.phone}</td><td>₹${x.amount}</td><td>${x.promise_date}</td><td>${esc(x.callback_time)}</td><td>${esc(x.reason)}</td></tr>`).join("");
  const outs = cholaLog.outcomes.slice().reverse().slice(0, 20).map((x) => `<tr><td>${t(x.logged_at)}</td><td>${x.phone}</td><td><b>${x.status}</b></td><td>₹${x.amount_paid}</td><td>${esc(x.callback_date)}</td><td>${esc(x.reason)}</td></tr>`).join("");
  const tbl = (h, rows) => `<table cellpadding="6" style="font-size:14px;border-collapse:collapse;width:100%"><tr style="text-align:left;color:#555">${h.map((x) => `<th>${x}</th>`).join("")}</tr>${rows || `<tr><td class=muted colspan=${h.length}>None yet</td></tr>`}</table>`;
  return { type: "text/html", body: page("Cholamandalam collection console", `<h1>Cholamandalam EMI collection – test console</h1>
<p class="muted">Demo data. Payment links use Razorpay test mode (token charge). Auto-refreshes every 5 s.</p>
<h3>Payment links</h3>${tbl(["Time", "Phone", "Type", "Amount", "Status", ""], pays)}
<h3>Promises to pay</h3>${tbl(["Time", "Phone", "Amount", "Date", "Callback", "Reason"], ptps)}
<h3>Call outcomes</h3>${tbl(["Time", "Phone", "Status", "Paid", "Callback date", "Reason"], outs)}
<script>setTimeout(()=>location.reload(),5000)</script>`).replace("max-width:460px", "max-width:860px") };
});

// Debug views
route("GET", "/api/debug/whatsapp", async () => ({ body: whatsappLog.slice(-50).reverse() }));
route("GET", "/api/debug/state", async () => ({ body: { payments: [...payments.values()].map(paymentView).reverse(), bookings: [...bookings.values()].reverse() } }));

// Mock hosted checkout (what the WhatsApp link opens)
route("GET", "/pay/:id", async (req, b, params) => {
  expirePayments();
  const p = payments.get(params.id);
  if (!p) return { status: 404, type: "text/html", body: page("Link not found", "<p>This payment link is invalid.</p>") };
  if (p.gateway === "razorpay") return openPaymentLink(p);
  return { type: "text/html", body: checkoutPage(p) };
});
route("POST", "/pay/:id/:result", async (req, b, params) => {
  const p = payments.get(params.id);
  if (!p) return { status: 404, body: { error: "PAYMENT_NOT_FOUND" } };
  expirePayments();
  if (p.status !== "pending") return { body: { status: p.status } };
  // simulate the gateway calling our webhook
  const event = params.result === "success" ? "payment.captured" : "payment.failed";
  const payload = JSON.stringify({ event, payload: { payment: { entity: { id: id("pay_rzp"), amount: p.amount * 100, currency: "INR", notes: { payment_id: p.payment_id } } } } });
  const sig = crypto.createHmac("sha256", WEBHOOK_SECRET).update(payload).digest("hex");
  const hook = await fetch(`http://127.0.0.1:${PORT}/api/payments/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "x-razorpay-signature": sig }, body: payload });
  return { body: await hook.json() };
});

function resolveSlot(pincode, raw) {
  if (!raw) return null;
  const slots = todaysSlots(pincode);
  const s = String(raw).toLowerCase().replace(/[\s.]/g, "");
  const byId = slots.find((x) => x.slot_id.toLowerCase() === s);
  if (byId) return byId;
  // accept "3 PM", "3pm", "3:00 pm", "15:00", "15", "3"
  const m = s.match(/^(\d{1,2})(?::?00)?(am|pm)?$/);
  if (!m) return null;
  let h = Number(m[1]);
  if (m[2] === "pm" && h < 12) h += 12;
  else if (m[2] === "am" && h === 12) h = 0;
  else if (!m[2] && h >= 1 && h <= 8) h += 12; // bare "3" means 3 PM
  return slots.find((x) => Number(x.slot_id.slice(-4, -2)) === h) || null;
}

// ---------------------------------------------------------------- pages
function page(title, inner) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<meta name="color-scheme" content="light"><style>html{background:#fff;color-scheme:light}body{background:#fff;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:460px;margin:40px auto;padding:0 18px;color:#1a1a1a}
.card{border:1px solid #e5e5e5;border-radius:14px;padding:22px}h1{font-size:20px;margin:0 0 6px}.amt{font-size:34px;font-weight:700;margin:14px 0}
button{width:100%;padding:14px;border-radius:10px;border:0;font-size:16px;font-weight:600;margin-top:10px;cursor:pointer}
.pay{background:#0b5cff;color:#fff}.fail{background:#f1f1f1;color:#333}.muted{color:#666;font-size:14px}code{background:#f4f4f4;padding:2px 5px;border-radius:4px}</style></head>
<body>${inner}</body></html>`;
}
function checkoutPage(p) {
  const done = p.status !== "pending";
  return page("Snabbit payment", `<div class="card"><h1>Snabbit Services</h1>
<div class="muted">${p.service_type === "instant" ? "Instant service" : `Scheduled service, ${p.slot_label}`}</div>
<div class="amt">₹${p.amount}</div><div class="muted">Status: <b id="st">${p.status}</b></div>
${done ? "" : `<button class="pay" onclick="go('success')">Pay ₹${p.amount}</button><button class="fail" onclick="go('failed')">Simulate failure</button>`}
<p class="muted">Test checkout. No real money is charged.</p></div>
<script>async function go(r){document.querySelectorAll('button').forEach(b=>b.disabled=true);
const x=await fetch('/pay/${p.payment_id}/'+r,{method:'POST'});const j=await x.json();document.getElementById('st').textContent=j.status||'error';
document.querySelectorAll('button').forEach(b=>b.remove());}</script>`);
}
function homePage(base) {
  return page("Snabbit voice API", `<h1>Snabbit voice agent API</h1><p class="muted">Mock APIs for the Smallest.ai voice agent. Base URL <code>${base}</code></p>
<ul class="muted"><li>POST /api/serviceability</li><li>POST /api/instant-availability</li><li>POST /api/slots</li><li>POST /api/payments/link</li><li>POST /api/payments/status</li><li>POST /api/payments/webhook</li><li>POST /api/payments/cancel</li><li>POST /api/bookings</li><li>GET /api/debug/state</li><li>GET /api/debug/whatsapp</li></ul>`);
}

// ---------------------------------------------------------------- server
const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") return send(res, 204, "", "text/plain");
    const url = new URL(req.url, "http://x");
    const path = url.pathname.replace(/\/$/, "") || "/";
    let handler = routes[`${req.method} ${path}`], params = {};
    if (!handler) {
      for (const key of Object.keys(routes)) {
        const [m, pattern] = key.split(" ");
        if (m !== req.method || !pattern.includes(":")) continue;
        const pp = pattern.split("/"), ap = path.split("/");
        if (pp.length !== ap.length) continue;
        const got = {};
        if (pp.every((seg, i) => seg.startsWith(":") ? (got[seg.slice(1)] = decodeURIComponent(ap[i]), true) : seg === ap[i])) { handler = routes[key]; params = got; break; }
      }
    }
    if (!handler) return send(res, 404, { error: "NOT_FOUND" });
    const isProtected = path.startsWith("/api/") && path !== "/api/payments/webhook" && !path.startsWith("/api/debug");
    if (API_KEY && isProtected && req.headers["x-api-key"] !== API_KEY) return send(res, 401, { error: "UNAUTHORIZED" });
    const body = req.method === "POST" ? await readBody(req) : {};
    for (const [k, v] of url.searchParams) if (body[k] === undefined) body[k] = v;
    const out = await handler(req, body, params);
    const status = out.status || 200;
    console.log(new Date().toISOString(), req.method, path, status, JSON.stringify(body).slice(0, 300));
    send(res, status, out.body, out.type || "application/json", out.headers || {});
  } catch (e) {
    console.error(e);
    send(res, 500, { error: "INTERNAL_ERROR", message: e.message });
  }
});
server.listen(PORT, () => console.log(`snabbit-voice-api listening on ${PORT}`));
