# Snabbit voice agent – mock booking APIs

Stand-in APIs for the Snabbit Service Booking voice agent (Smallest.ai Atoms), built from the Snabbit BRD while the client's real APIs are pending. Zero dependencies, Node 18+.

Run locally: `npm start` (port 3000, or `PORT`).

## Endpoints (all JSON, POST unless noted)

| Step in BRD | Endpoint | Body |
|---|---|---|
| Serviceability | `/api/serviceability` | `{ pincode }` |
| Instant availability + price | `/api/instant-availability` | `{ pincode }` |
| Today's slots + price | `/api/slots` | `{ pincode }` |
| Send WhatsApp payment link | `/api/payments/link` | `{ phone, service_type, pincode, slot_id? }` |
| Wait for payment | `/api/payments/status` | `{ payment_id, wait_seconds? (≤20, long-poll) }` |
| Payment gateway webhook | `/api/payments/webhook` | Razorpay-style `payment.captured` / `payment.failed`, HMAC `x-razorpay-signature` |
| Cancel after fail/timeout | `/api/payments/cancel` | `{ payment_id }` |
| Confirm booking | `/api/bookings` | `{ pincode, service_type, payment_mode (pay_now/pay_after), slot_id?, payment_id?, phone }` |
| Lookup | `GET /api/bookings/:id`, `GET /api/payments/:id` | |
| Debug | `GET /api/debug/state`, `GET /api/debug/whatsapp` | |

`GET /demo` is a test console: it lists recent payment links (WhatsApp is mocked, so open links here) and bookings, refreshing every 5 s.

`/pay/:payment_id` is a test checkout page (the link sent on WhatsApp) with **Pay** and **Simulate failure** buttons; it fires the webhook like a real gateway would.

## Test data

- Serviceable prefixes: 5600xx/5601xx Bengaluru, 4000xx/4001xx Mumbai, 1100xx Delhi, 1220xx Gurugram, 5000xx Hyderabad, 4110xx Pune.
- Not serviceable: anything else, plus 560099 and 400099.
- Instant busy: 560037, 110099.
- Prices: instant ₹499, scheduled ₹399 (env `INSTANT_PRICE`, `SCHEDULED_PRICE`).
- Slots: next 3 open hourly slots today between 8 AM and 10 PM IST (≥1 h ahead); after hours, tomorrow's.
- Payment links expire after 10 minutes (`PAYMENT_TTL_MIN`).

## Env vars

`API_KEY` (if set, `/api/*` needs `x-api-key`), `WEBHOOK_SECRET`, `PUBLIC_BASE_URL`, `PAYMENT_TTL_MIN`, `INSTANT_PRICE`, `SCHEDULED_PRICE`.

## Known limits

- In-memory store: data resets on restart/redeploy.
- WhatsApp sending is mocked (logged at `/api/debug/whatsapp`). Plug in Karix WhatsApp API in `/api/payments/link`.
- Replace each handler's internals with Snabbit's real APIs when shared; keep the response fields the agent reads (`serviceable`, `available`, `price`, `slots`, `payment_id`, `status`, `booking_id`, `message`).

## Team test page (`/test`)

Testers enter their mobile number and the Smallest.ai agent calls them (Atoms `POST /conversation/outbound`).

| Env var | Required | Purpose |
|---|---|---|
| `SMALLEST_API_KEY` | yes | Smallest API key (Dashboard → API keys). Set it in Render only, never in the repo. |
| `SMALLEST_FROM_NUMBER` | yes, unless a caller ID is attached to the agent | Caller ID owned in Smallest, E.164, e.g. `+9180XXXXXXXX` |
| `SMALLEST_AGENT_ID` | no | Defaults to the Snabbit Booking Assistant |
| `TEST_ACCESS_CODE` | no | If set, testers must type this code before a call is placed |
| `TEST_CALLS_PER_HOUR` | no | Global cap on successful test calls per hour (default 30) |

Indian 10-digit mobiles only; one call per number every 2 minutes.
