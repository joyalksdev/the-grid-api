# Changelog — The Grid Arena API

All notable backend releases follow Semantic Versioning (`MAJOR.MINOR.PATCH`).
To bump a release: `npm version patch | minor | major`

## [3.5.0] — 2026-12-06
### Added
- Automated nightly MongoDB Atlas backups (`3:30 AM IST`) to private Backblaze B2 with 30-day daily retention & monthly snapshots (`.github/workflows/mongodb-backup.yml`).
- Backend version reporting (`v3.5.0`) on `GET /health` and `GET /api/service-logs/telemetry` (single source of truth from `package.json`).
- Complete developer documentation (`README.md`, `.env.example`, `docs/ARCHITECTURE.md`, `docs/API_REFERENCE.md`, `BACKUP_RESTORE.md`) and targeted inline comments across core modules.

### Earlier in 3.4.x
- Web Push VAPID background notifications (`webPushService.js`, `VapidConfig`, `PushSubscription`) for 5-min session warnings, time-up alerts, and admin broadcasts.
- Live staff presence tracking (`onlineUsers`, `user_heartbeat`, `presence_list`) and real-time account deactivation over Socket.IO.
- Central `ServiceLog` developer audit trail & client crash ingestion (`/api/service-logs/client-error`).
