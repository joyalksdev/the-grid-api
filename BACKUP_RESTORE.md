# MongoDB Backup & Restore Guide (The Grid)

Automated nightly backups run via GitHub Actions (`.github/workflows/mongodb-backup.yml`) every night at **3:30 AM IST** (`22:00 UTC`) and upload gzipped `mongodump` archives to **Backblaze B2**.

## Backup Retention Layout
- `daily/grid-backup-YYYY-MM-DD_HH-MM-SS-IST.archive.gz` — auto-deleted after 30 days via Backblaze B2 Lifecycle Rules.
- `monthly/grid-backup-YYYY-MM-01_03-30-00-IST.archive.gz` — saved automatically on the 1st of every month for long-term history.

## Trigger a Manual Snapshot Anytime
1. Open the `backend` repo on GitHub → **Actions** tab.
2. Click **MongoDB Nightly Backup** → **Run workflow**.
3. *(Optional)* Enter a label like `pre-migration` → click **Run workflow**.

---

## How to Restore a Backup

### Prerequisites (one-time on your PC)
Install **MongoDB Database Tools** (gives you `mongorestore`):
- Download from: `https://www.mongodb.com/try/download/database-tools`

### Step 1: Download the backup file from Backblaze B2
1. Log into **Backblaze B2** → **Buckets** → `grid-mongo-backups` → **Browse Files**.
2. Open `daily/` (or `monthly/`) and download the `.archive.gz` file you want.

### Step 2A: Safe Test Restore (Recommended first — into a scratch database)
Never test a restore directly on production! Restore into a temporary database like `Grid_DB_RestoreTest` first to inspect your collections:

```bash
mongorestore \
  --uri="mongodb+srv://<ADMIN_USER>:<ADMIN_PASS>@<CLUSTER>.mongodb.net/" \
  --archive="grid-backup-2026-12-01_03-30-00-IST.archive.gz" \
  --gzip \
  --nsFrom="Grid_DB.*" \
  --nsTo="Grid_DB_RestoreTest.*"
```

Open MongoDB Compass / Atlas Data Explorer, verify `Grid_DB_RestoreTest` looks complete, then drop `Grid_DB_RestoreTest` when done.

### Step 2B: Full Production Restore (Emergency Only)
> **Warning:** `--drop` deletes existing collections in `Grid_DB` before restoring them from the archive. Always take a fresh manual backup first if the live DB still has newer data you might need.

```bash
mongorestore \
  --uri="mongodb+srv://<ADMIN_USER>:<ADMIN_PASS>@<CLUSTER>.mongodb.net/Grid_DB" \
  --archive="grid-backup-2026-12-01_03-30-00-IST.archive.gz" \
  --gzip \
  --drop
```

### Step 2C: Restore Just One Collection (e.g., `bookings` or `users`)
If only one collection was accidentally wiped, restore just that collection without touching anything else:

```bash
mongorestore \
  --uri="mongodb+srv://<ADMIN_USER>:<ADMIN_PASS>@<CLUSTER>.mongodb.net/" \
  --archive="grid-backup-2026-12-01_03-30-00-IST.archive.gz" \
  --gzip \
  --nsInclude="Grid_DB.bookings" \
  --drop
```
