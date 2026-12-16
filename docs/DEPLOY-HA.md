# Copying the dev database to the Home Assistant production Pi

This is the **proven** procedure for replacing the production database with the full
dev database. First validated on 2026-05-31; revised 2026-12-16 after the Supervisor
moved add-on data and key-based SSH started working (the whole apply now runs from dev).

> **Why not `scripts/migrate-dev-to-prod.ps1`?**
> That script assumes it can `ssh`/`scp` directly to `/data/achilles.db` on the Pi.
> That is **not** how this deployment works. Achilles runs as a **Home Assistant
> add-on**, and every add-on has an isolated `/data` that the SSH add-on container
> **cannot see**. Its snapshot-building part is still fine; the apply part below
> replaces its SSH logic.

## Topology

- **Prod:** RPi 5 running Home Assistant, add-on slug **`59d464f5_achilles_wines`**,
  container **`app_59d464f5_achilles_wines`** (was `addon_…` before the Supervisor
  renamed add-ons to "apps").
- **DB host path:** `/mnt/data/supervisor/apps/data/59d464f5_achilles_wines/achilles.db`
  (this is the add-on's `/data`). The old `/mnt/data/supervisor/addons/data/…` directory
  still exists but is **empty** — do not use it.
- **Pi:** `192.168.0.251` · **Dev machine:** `192.168.0.6`.
- **Access:** frenck's **Advanced SSH & Web Terminal** add-on, key-based SSH from dev
  via the `rpi-achilles` host entry in `~/.ssh/config`. The SSH user has passwordless
  `sudo`; Docker needs `sudo docker` and **Protection mode OFF** on the SSH add-on.

### SSH gotchas

- You land **inside the SSH add-on container**, not on the host: its `/tmp` and `/mnt`
  are not the host's. Host paths only exist inside `sudo docker run -v <host path>:…`,
  so files are streamed through `docker run -i` (step 2), never copied via `/tmp`.
- The add-on **regenerates `authorized_keys` from its config on every restart**; the key
  must be listed in the add-on's *Configuration*, not appended by hand.
- The `ha` CLI has **no API token in a non-interactive SSH session**
  (`unauthorized: missing or invalid API token`). Stop/start the add-on from the HA UI
  (Settings → Apps → Achilles's Wines) or with the `hassio.app_stop` / `hassio.app_start`
  services (`app: 59d464f5_achilles_wines`). In the **web Terminal** tab
  `ha apps stop|start` works (`ha addons …` is the old spelling).
- When piping a script from PowerShell, strip CRs (`tr -d '\r'`) or `sh` fails with
  `unexpected end of file`.

## Procedure

Run **step 0** first: the apply is a **full overwrite** — including `cellar_*`,
`tasting_*`, `dim_source` and all `ops_*`. Anything entered on the live system that is
not in dev is lost.

### 0. Check the live cellar has not moved on (dev, PowerShell)

```powershell
$q = "select 'inv',count(*),sum(qty) from cellar_inventory; select 'cons',count(*),datetime(max(consumed_at),'unixepoch') from cellar_consumption; select 'tast',count(*) from tasting_sessions;"
$q | ssh rpi-achilles "sudo docker run --rm -i -v /mnt/data/supervisor/apps/data/59d464f5_achilles_wines:/d alpine sh -c 'apk add --no-cache sqlite >/dev/null 2>&1; sqlite3 -readonly /d/achilles.db'"
```

Compare with the same three queries on `data/achilles.db`. If they differ, **stop** —
merge the live cellar/tasting tables into dev first.

### 1. Build a clean snapshot (dev, PowerShell)

The live DB is in WAL mode and heavily fragmented (~1.5 GB). `VACUUM INTO` produces a
consistent, defragmented single file (~178 MB), which gzips to ~57 MB.

```powershell
$py = @'
import sqlite3, os, gzip, shutil, hashlib
dev  = r"C:/Claude/achilles-wines/data/achilles.db"
snap = r"C:/Claude/achilles-wines/data/_prodsnap_tmp.db"
gz   = r"C:/Claude/achilles-wines/data/achilles-prod-snapshot.db.gz"
for p in (snap, gz):
    if os.path.exists(p): os.remove(p)
src = sqlite3.connect(dev); src.execute("VACUUM INTO '" + snap.replace("'", "''") + "'"); src.close()
chk = sqlite3.connect(snap); res = chk.execute("PRAGMA integrity_check").fetchone()[0]; chk.close()
assert res == "ok", "integrity failed: " + res
with open(snap, "rb") as fi, gzip.open(gz, "wb", compresslevel=6) as fo:
    shutil.copyfileobj(fi, fo, 8*1024*1024)
os.remove(snap)
h = hashlib.sha256()
with open(gz, "rb") as f:
    for blk in iter(lambda: f.read(8*1024*1024), b""): h.update(blk)
print("integrity:", res, "| size_MB:", round(os.path.getsize(gz)/1048576,1), "| sha256:", h.hexdigest())
'@
$tmp = "$env:TEMP\build_snap.py"; [System.IO.File]::WriteAllText($tmp, $py, (New-Object System.Text.UTF8Encoding($false)))
& "C:\Claude\achilles-wines\scraper\.venv\Scripts\python.exe" $tmp; Remove-Item $tmp
```

Note the printed **sha256** — you verify it on the Pi in step 3.

### 2. Upload + verify (dev, PowerShell)

Streams the file straight into the add-on's data dir as a *separate* file; the live DB
is not touched yet.

```powershell
cmd /c "ssh rpi-achilles ""sudo docker run --rm -i -v /mnt/data/supervisor/apps/data/59d464f5_achilles_wines:/d alpine sh -c 'cat > /d/incoming-snapshot.db.gz && sha256sum /d/incoming-snapshot.db.gz'"" < data\achilles-prod-snapshot.db.gz"
# sha256 must equal the one printed in step 1
```

Then unpack and integrity-check. Save this as `unpack.sh` (LF line endings):

```sh
apk add --no-cache sqlite >/dev/null 2>&1
set -e
gunzip -c /d/incoming-snapshot.db.gz > /d/achilles.db.new
sqlite3 /d/achilles.db.new "pragma integrity_check; select count(*) from dim_wine;"
```

```powershell
Get-Content unpack.sh -Raw | ssh rpi-achilles "tr -d '\r' | sudo docker run --rm -i -v /mnt/data/supervisor/apps/data/59d464f5_achilles_wines:/d alpine sh -s"
```

### 3. Stop the add-on

HA UI, or the `hassio.app_stop` service. Confirm it is really down before swapping:

```powershell
ssh rpi-achilles "sudo docker ps --format '{{.Names}}' | grep -i achilles"   # must print nothing
```

### 4. Back up + swap (dev, PowerShell)

Save as `swap.sh` and pipe it exactly like `unpack.sh`:

```sh
set -e
cd /d
TS=$(date +%Y%m%d-%H%M%S)
test -f achilles.db.new
cp achilles.db achilles.db.bak-$TS
[ -f achilles.db-wal ] && cp achilles.db-wal achilles.db.bak-$TS-wal || true
mv achilles.db.new achilles.db
rm -f achilles.db-wal achilles.db-shm incoming-snapshot.db.gz
ls -l /d
```

The add-on does not always checkpoint its WAL on stop, which is why the `-wal` file is
backed up alongside the DB — a rollback needs both.

### 5. Start + verify

Start the add-on (HA UI or `hassio.app_start`), then:

```powershell
Invoke-RestMethod http://192.168.0.251:3000/api/stats | ConvertTo-Json   # bottles / uniqueWines / ratings
ssh rpi-achilles "sudo docker logs --tail 12 app_59d464f5_achilles_wines"  # ends with 'Scheduler started'
```

- Turn **Protection mode back ON** for the SSH add-on if you turned it off.
- Keep the rollback backup (`achilles.db.bak-<TS>` + `-wal`) a few days, then delete.

### Rollback

Stop the add-on, then pipe this (with `<TS>` filled in) like the scripts above, and
start the add-on again:

```sh
set -e
cd /d
rm -f achilles.db-wal achilles.db-shm
cp achilles.db.bak-<TS> achilles.db
[ -f achilles.db.bak-<TS>-wal ] && cp achilles.db.bak-<TS>-wal achilles.db-wal || true
```

### Fallback without SSH

If key auth breaks, use the add-on's **web Terminal** tab (root; `ha` works there): serve
the `.gz` from dev with `python -m http.server 8099`, pull it **from inside the helper
container** (`docker run --rm -v /mnt/data/supervisor/apps/data/59d464f5_achilles_wines:/d alpine wget -O /d/incoming-snapshot.db.gz http://192.168.0.6:8099/achilles-prod-snapshot.db.gz`)
and run the same step 2–5 scripts there.
