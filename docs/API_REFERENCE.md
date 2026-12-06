# API Reference — The Grid Arena

Base URL: `/api` (plus `/health` at root).
Auth legend: **Public** = no token | **Customer** = `protectCustomer` | **Staff** = `protect` (`operator`, `admin`, `owner`) | **Admin** = `admin` or `owner` (some routes strictly `admin`).

---

## Health & Waitlist (`server.js`)
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/health` | Public | Server liveness check |
| `POST` | `/api/public/waitlist` | Public (5/hr) | Add contact to launch waitlist |

## Authentication & Invites (`/api/auth`)
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `POST` | `/api/auth/login` | Public (rate-limited) | Staff/admin login (sets HttpOnly cookie + returns user/token) |
| `POST` | `/api/auth/register` | Public | Register user account |
| `POST` | `/api/auth/logout` | Public | Clear auth cookie |
| `GET` | `/api/auth/me` | Staff | Return current authenticated user |
| `POST` | `/api/auth/forgot-password` | Public (3/hr) | Send password reset email |
| `POST` | `/api/auth/reset-password` | Public | Reset password using token |
| `POST` | `/api/auth/invite` | Admin (`admin`) | Create & email staff onboarding invite |
| `GET` | `/api/auth/invites` | Admin (`admin`) | List pending/active invites |
| `DELETE` | `/api/auth/invites/:id` | Admin (`admin`) | Revoke an invite |
| `GET` | `/api/auth/verify-invite/:token` | Public | Validate invite token before onboarding |
| `POST` | `/api/auth/complete-onboarding` | Public | Complete invited staff signup (multipart `avatar`) |

## Live Stations / Screens (`/api/screens`)
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/api/screens` | Staff | Fetch all gaming stations & active timers |
| `POST` | `/api/screens/:id/start` | Staff | Start a new gaming session on a station |
| `POST` | `/api/screens/:id/extend` | Staff | Extend an active session duration & cost |
| `POST` | `/api/screens/:id/checkout` | Staff | End session, record payment, create `ActivityLog` |

## Session Logs & Revenue (`/api/logs`)
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/api/logs` | Staff | Query completed session logs (filters, date range) |
| `POST` | `/api/logs` | Staff | Manually create an activity log entry |
| `GET` | `/api/logs/metrics` | Staff | Aggregate revenue & session counts |
| `GET` | `/api/logs/player/:playerName` | Staff | Lookup session history by player name |
| `PUT` | `/api/logs/:id` | Staff | Edit a log entry |
| `DELETE` | `/api/logs/:id` | Staff | Delete a log entry |

## Bookings (`/api/bookings`)
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `POST` | `/api/bookings/gta6-manual` | Public | GTA 6 manual launch booking submission |
| `GET` | `/api/bookings` | Staff | List all bookings |
| `POST` | `/api/bookings` | Staff | Create walk-in / staff-assisted booking |
| `GET` | `/api/bookings/screen/:screenId` | Staff | Get bookings for a specific screen |
| `PATCH` | `/api/bookings/:id/status` | Staff | Update booking status (`confirmed`, `checked-in`, `cancelled`, etc.) |
| `PATCH` / `POST` | `/api/bookings/:id/extend` | Staff | Extend a booking's duration |
| `PATCH` / `POST` | `/api/bookings/:id/approve` | Staff | Approve & mark paid (triggers Fast2SMS ticket) |
| `POST` / `PATCH` | `/api/bookings/:id/refund` | Staff | Process booking refund |
| `POST` | `/api/bookings/:id/resend-ticket` | Staff | Resend ticket SMS/WhatsApp |
| `DELETE` | `/api/bookings/:id` | Staff | Delete a booking & release slot lock |

## Public Website API (`/api/public`)
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/api/public/config` | Public | Public lounge settings, booking flag, fees |
| `GET` | `/api/public/screens-status` | Public | Live occupancy summary for website display |
| `GET` | `/api/public/availability` | Public | Available time slots for date & station |
| `POST` | `/api/public/calculate-price` | Public | Server-side quote (base + convenience fee + GST) |
| `POST` | `/api/public/bookings` | Public | Create online booking |
| `POST` | `/api/public/bookings/gta6-manual` | Public | Public GTA 6 manual booking |
| `GET` | `/api/public/ticket/:token` | Public | Verify & fetch booking ticket details |
| `POST` | `/api/public/payment/create-order` | Public | Create Cashfree payment session |
| `POST` | `/api/public/payment/verify` | Public | Verify completed Cashfree order |
| `POST` | `/api/public/payment/webhook` | Cashfree Sig | Cashfree async webhook (`req.rawBody` HMAC) |
| `POST` | `/api/public/auth/send-otp` | Public (rate-limited) | Send WhatsApp/SMS OTP via Fast2SMS |
| `POST` | `/api/public/auth/verify-otp` | Public | Verify phone OTP & sign in customer |
| `POST` | `/api/public/auth/check-email` | Public | Check if customer email exists |
| `POST` | `/api/public/auth/send-email-otp` | Public | Send Email OTP via Nodemailer |
| `POST` | `/api/public/auth/verify-email-otp` | Public | Verify Email OTP & sign in customer |
| `GET` | `/api/public/auth/me` | Customer | Fetch customer profile & bookings |
| `PUT` | `/api/public/auth/profile` | Customer | Update customer profile |

## Customers (`/api/customers`)
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/api/customers/search` | Staff | Search customers for staff booking lookup |
| `GET` | `/api/customers/me` | Customer | Current customer profile |
| `PUT` | `/api/customers/profile` | Customer | Update current customer profile |

## Pricing & Offers (`/api/pricing`)
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/api/pricing` | Staff | Get current rate matrix & active offers |
| `PUT` | `/api/pricing` | Admin (`admin`) | Update pricing matrix |
| `POST` | `/api/pricing/reset` | Admin (`admin`) | Reset matrix to defaults |
| `POST` | `/api/pricing/offers` | Admin (`admin`) | Create promotional offer |
| `PUT` | `/api/pricing/offers/:offerId` | Admin (`admin`) | Update promotional offer |
| `DELETE` | `/api/pricing/offers/:offerId` | Admin (`admin`) | Delete promotional offer |

## Games Catalog (`/api/games`)
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/api/games/options` | Staff | Dropdown options (screens, hardware, genres) |
| `GET` | `/api/games` | Staff | List all games |
| `POST` | `/api/games` | Staff | Add game (supports Cloudinary image upload) |
| `PUT` | `/api/games/:id` | Staff | Update game & optional cover image |
| `DELETE` | `/api/games/:id` | Staff | Delete game |

## Hardware Inventory (`/api/hardware`)
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/api/hardware` | Staff | List all hardware assets & health states |
| `POST` | `/api/hardware` | Admin | Register new hardware device |
| `PUT` | `/api/hardware/:id` | Admin | Edit hardware metadata |
| `DELETE` | `/api/hardware/:id` | Admin | Delete hardware device |
| `PATCH` | `/api/hardware/:id/issue` | Staff | Report an issue on a device |
| `PATCH` | `/api/hardware/:id/resolve` | Staff | Mark reported issue resolved |

## Floor Tasks (`/api/tasks`)
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/api/tasks` | Staff | List tasks (triggers lazy rollover check first) |
| `POST` | `/api/tasks` | Staff | Create daily, weekly, regular, or scheduled task |
| `POST` | `/api/tasks/reset-daily` | Staff | Manually trigger daily task rollover |
| `PUT` | `/api/tasks/:id` | Staff | Edit task details |
| `PATCH` | `/api/tasks/:id/status` | Staff | Toggle/update task completion status |
| `DELETE` | `/api/tasks/:id` | Staff | Delete task |

## Users & Team Management (`/api/users`)
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `PUT` | `/api/users/profile` | Staff | Update own profile & avatar (multipart `avatar`) |
| `GET` | `/api/users` | Admin | List all staff/admin members + online/activity state |
| `POST` | `/api/users` | Admin | Create a team member directly |
| `GET` | `/api/users/:id` | Admin | Get single user details |
| `PUT` | `/api/users/:id` | Admin | Update user account/role |
| `DELETE` | `/api/users/:id` | Admin | Permanently delete user |
| `PATCH` | `/api/users/:id/status` | Admin | Activate/deactivate account (revokes live socket) |
| `PATCH` | `/api/users/:id/archive` | Admin | Archive/restore user while preserving log references |
| `POST` | `/api/users/invite` | Admin | Send staff onboarding invite |

## Notifications & Web Push (`/api/notifications`)
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/api/notifications/push-key` | Staff | Fetch public VAPID key for browser subscription |
| `POST` | `/api/notifications/push-subscribe` | Staff | Save browser PushSubscription for current user |
| `POST` | `/api/notifications/push-unsubscribe` | Staff | Remove PushSubscription on logout/disable |
| `GET` | `/api/notifications` | Staff | Fetch user's notifications |
| `POST` | `/api/notifications` | Admin | Broadcast new notification (Socket + Web Push) |
| `PATCH` | `/api/notifications/read-all` | Staff | Mark all notifications read |
| `PATCH` | `/api/notifications/:id/read` | Staff | Mark single notification read |
| `PATCH` | `/api/notifications/:id/acknowledge` | Staff | Acknowledge important/critical modal notice |
| `DELETE` | `/api/notifications/:id` | Admin | Delete notification |

## Analytics & Developer Telemetry (`/api/analytics`, `/api/service-logs`)
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/api/analytics` | Admin | Revenue charts, hourly traffic, top players, GTA 6 & staff metrics |
| `POST` | `/api/service-logs/client-error` | Staff | Report uncaught frontend error / ErrorBoundary crash |
| `GET` | `/api/service-logs/telemetry` | Admin | Live server diagnostics & runtime metrics |
| `POST` | `/api/service-logs/trigger-rollover` | Admin | Force task rollover check from DevTools |
| `DELETE` | `/api/service-logs/clear/:scope` | Admin | Clear logs by scope (`errors`, `all`, etc.) |
| `GET` / `POST` | `/api/service-logs` | Admin | List or manually add service/audit logs |
| `PATCH` / `PUT` / `DELETE` | `/api/service-logs/:id` | Admin | Update or delete a service log entry |
