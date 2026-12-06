# Backend Architecture — The Grid Arena

This guide explains how the backend is structured and how data moves through the system so a new developer can safely navigate and extend the codebase.

## High-Level System Overview

```mermaid
flowchart LR
  Console["Staff/Admin Console<br/>(app.thegridgaming.fun)"] -->|HTTPS + Socket.IO| API["Express + Socket.IO<br/>(Hostinger Node.js)"]
  Web["Public Website<br/>(thegridgaming.fun)"] -->|HTTPS /api/public/*| API
  API --> Mongo["MongoDB Atlas<br/>(Grid_DB)"]
  API --> Cloud["Cloudinary<br/>(Avatars & Game Covers)"]
  API --> Cashfree["Cashfree<br/>(Online Payments & Webhooks)"]
  API --> Fast2SMS["Fast2SMS<br/>(WhatsApp/SMS OTP & Tickets)"]
  API --> SMTP["SMTP / Nodemailer<br/>(Invites, Resets, Email OTP)"]
  API --> Push["Browser Push Services<br/>(VAPID Web Push)"]
  GHA["GitHub Actions<br/>(3:30 AM IST Cron)"] -->|Read-Only mongodump| Mongo
  GHA -->|S3 Upload| B2["Backblaze B2<br/>(Private Backup Bucket)"]
```

---

## 1. Request Pipeline (`server.js`)

Incoming requests pass through middleware in a deliberate order:

1. **CORS (`corsOptions`)** — Allows configured production domains (`thegridgaming.fun`, `app.thegridgaming.fun`, `CORS_ORIGIN`), localhost dev ports, and `*.vercel.app` preview URLs with `credentials: true`.
2. **Helmet** — Sets security headers (`crossOriginResourcePolicy: cross-origin` so uploaded media loads cleanly).
3. **Global Rate Limiter (`/api`)** — 300 requests / 15 min per IP (`middleware/rateLimiters.js`).
4. **Body Parsing (`express.json` + `rawBody`)** — 10 KB body limit. **Important:** the `verify` hook captures `req.rawBody` so Cashfree webhook HMAC signatures can be verified against the exact raw payload.
5. **Cookies & Sanitization** — `cookie-parser`, `express-mongo-sanitize` (blocks `$gt`/`$ne` NoSQL injection), and `hpp` (blocks HTTP parameter pollution).
6. **Strict Auth Limiters** — `/api/auth/login` and `/api/public/auth/send-otp` allow 8 failed attempts / 15 min (`skipSuccessfulRequests: true` so shared shop Wi-Fi isn't locked out by normal logins). `/api/auth/forgot-password` allows 3 / hour.
7. **Route Modules** — 14 Express routers under `/api/*`, plus `/health` and `/api/public/waitlist`.
8. **Central Error Handler** — Normalizes CORS errors (403), Mongoose duplicate key `11000` (400), Mongoose validation errors (400), and automatically records all `5xx` errors into `ServiceLog` via `utils/serviceLogger.js`.

---

## 2. Authentication & Roles (`middleware/authMiddleware.js`)

There are **two separate auth systems**:

| System | Users | Middleware | Token Storage |
|---|---|---|---|
| **Staff / Admin Console** | `User` (`operator`, `admin`, `owner`) | `protect`, `authorizeRoles(...)` | `Authorization: Bearer` header or HttpOnly `token` cookie |
| **Public Customer Website** | `Customer` | `protectCustomer` (`customerController.js`) | Customer JWT cookie / header |

Key staff auth behaviors:
- `protect` checks `req.user.isActive` on every request, so deactivating a staff member revokes their session immediately (and emits `account_deactivated` over Socket.IO to force-logout open tabs).
- `protect` throttles `User.lastActive` updates to at most once every 60 seconds without blocking the request.
- Staff onboarding uses single-use expiring `Invite` tokens (`/api/auth/invite` -> `/api/auth/complete-onboarding`).

---

## 3. Database Models (15 Collections)

| Model | Purpose | Key Links |
|---|---|---|
| `Screen` | Live lounge gaming stations (status, active timer, player, mode, extensions) | — |
| `ActivityLog` | Completed session records & revenue ledger | `User` (`loggedBy`) |
| `Booking` | Online & walk-in reservations, status, payment state, ticket token | `Screen`, `Customer`, `User` |
| `Customer` | Public website players (phone/email OTP auth & booking history) | — |
| `PricingConfig` | Dynamic rate matrix (Single/Dual/Big/SimDrive) & promotional offers | `User` |
| `Game` | Game library with Cloudinary cover images & station availability | `Screen`, `Hardware` |
| `HardwareDevice` | Consoles, controllers, headsets, monitors & reported issues | — |
| `Task` | Floor checklists (`daily`, `weekly`, `regular`, `scheduled`) | `User` (`assignedTo`, `completedBy`) |
| `User` | Staff & admin accounts (`operator`, `admin`, `owner`), archive flag, `lastActive` | — |
| `Invite` | Expiring onboarding invite tokens for new staff | `User` |
| `Notification` | Admin broadcasts & alerts (with read/acknowledge tracking) | `User` |
| `PushSubscription` | Browser/PWA Web Push endpoints per staff device | `User` |
| `VapidConfig` | Persisted VAPID keypair (auto-generated once if not set in `.env`) | — |
| `ServiceLog` | Audit trail, hardware service history, backend 500s & frontend crash reports | `Hardware`, `User` |
| `Waitlist` | Public website waitlist signups (deduplicated by `contact`) | — |

---

## 4. Real-Time Engine (`socket.js`)

Socket.IO runs on the same HTTP server (`transports: ['polling', 'websocket']` so mobile/proxy environments connect reliably before upgrading).

### What `socket.js` manages in memory
1. **Live Staff Presence (`onlineUsers` & `socketToUser`):**
   - Tracks multiple open tabs per user (`Set<socketId>`).
   - Clients emit `join_user` on connect/wake, `user_heartbeat` every 45s, and `leave_user` on logout.
   - When the last socket for a user disconnects, `lastActive` is saved to MongoDB and `user_presence_changed` + `presence_list` are broadcast.
2. **5-Minute Slot Locks (`slotLocks`):**
   - Prevents double-booking while a customer is on the Cashfree checkout screen.
   - Keyed by `${screenCode}_${date}_${startTime}` with an auto-expiring 5-minute TTL timer.
   - Released immediately when payment succeeds, fails, or a pending booking expires.

### Key Socket Events
- **Screens & Logs:** `screen_updated`, `log_added`
- **Bookings & Slot Locks:** `booking_created`, `booking_updated`, `booking_deleted`, `slots_locked_updated`, `slot_locked`, `slot_unlocked`, `slot_lock_rejected`
- **Tasks:** `task_created`, `task_updated`, `task_deleted`, `task_status_changed`, `tasks_rolled_over`, `scheduled_task_due`
- **Notifications & Presence:** `notification_created`, `notification_updated`, `notification_deleted`, `presence_list`, `user_presence_changed`, `account_deactivated`, `user:onboarded`
- **Pricing & Dev Logs:** `pricing_updated`, `service_log_created`, `service_log_updated`, `service_log_deleted`, `service_logs_cleared`

> **Scaling Note:** `slotLocks` and `onlineUsers` are stored in Node process memory. This works cleanly on a single-instance Hostinger server; if you ever scale to multiple Node instances, move them to Redis + `@socket.io/redis-adapter`.

---

## 5. Background Scheduler (`jobs/taskScheduler.js`)

All cron jobs run in **`Asia/Kolkata` (IST)** timezone:

1. **Daily/Weekly Task Rollover** (runs on startup + every hour at `:00` + lazily on `GET /api/tasks`):
   - Flags uncompleted `daily` tasks from before IST midnight as `isOverdue: true` / `priority: 'urgent'`.
   - Resets completed `daily`/`weekly` tasks back to `pending` for the new day.
   - Deletes completed one-off `regular`/`scheduled` tasks older than 24 hours.
2. **Scheduled Task Timers** (every 1 minute):
   - Emits `scheduled_task_due` and fires a background Web Push notification when `scheduledFor <= now`.
3. **Expired Pending Bookings Cleanup** (every 1 minute):
   - Deletes abandoned `pending` bookings older than 15 minutes and releases their in-memory slot lock.
4. **Active Station Timer Push Alerts** (every 30 seconds):
   - Sends background Web Push alerts to subscribed staff devices when an active station has **<= 5 minutes remaining** or hits **time up** (even when the PWA is closed).

---

## 6. Public Website Integration (`/api/public/*`)

The customer website (`thegridgaming.fun`) uses the same backend through `routes/publicRoutes.js`:
1. Fetches live lounge config (`/config`), live station occupancy (`/screens-status`), and free time slots (`/availability`).
2. Computes price breakdown with convenience fee + GST (`/calculate-price`).
3. Authenticates customers via WhatsApp/SMS OTP (`Fast2SMS`) or Email OTP (`Nodemailer`).
4. Creates a pending booking + Cashfree order (`/payment/create-order`), verifies payment (`/payment/verify`) and handles async Cashfree webhooks (`/payment/webhook`) using `req.rawBody`.
5. Renders verifiable customer tickets at `/ticket/:token`.

---

## 7. Operational Notes
- **DNS SRV Fix (`config/db.js`):** Explicitly sets `dns.setServers(['8.8.8.8', '8.8.4.4'])` because some local ISP/host resolvers fail `mongodb+srv://` SRV lookups.
- **VAPID Keys (`utils/webPushService.js`):** Uses `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` from `.env` if provided; otherwise generates a keypair once and persists it in the `VapidConfig` collection.
- **Backups:** Automated nightly at 3:30 AM IST via `.github/workflows/mongodb-backup.yml` to Backblaze B2 (see [BACKUP_RESTORE.md](../BACKUP_RESTORE.md)).
