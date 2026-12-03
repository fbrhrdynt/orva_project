#!/usr/bin/env bash
# Deploy ORVA on the VPS: backup → update source → install → check → migrate →
# restart → verify. Rolls the source back automatically if any step fails.
#
#   sudo bash scripts/deploy-orva.sh <git-ref-or-bundle> [branch]
#
# <git-ref-or-bundle>: a remote name ("origin") or a path to a git bundle.
set -Eeuo pipefail

APP_DIR="/opt/orva"
SOURCE="${1:-origin}"
BRANCH="${2:-feat/erp-console-crm-sales}"
SERVICE="orva.service"
ENV_FILE="/etc/orva/crm.env"
BACKUP_DIR="/home/ubuntu/backups"
APP_USER="orva"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
PREVIOUS_COMMIT=""
SOURCE_CHANGED=0
DB_BACKUP=""

on_exit() {
  local code=$?
  trap - EXIT
  if [[ $code -ne 0 ]]; then
    echo "[ERROR] Deploy gagal (exit $code)." >&2
    if [[ $SOURCE_CHANGED -eq 1 && -n "$PREVIOUS_COMMIT" ]]; then
      echo "[ROLLBACK] Mengembalikan source ke $PREVIOUS_COMMIT dan me-restart $SERVICE" >&2
      sudo -u "$APP_USER" git -C "$APP_DIR" checkout -q -f "$PREVIOUS_COMMIT" || true
      systemctl restart "$SERVICE" || true
    fi
    echo "[INFO] Backup database: ${DB_BACKUP:-belum dibuat}. Migration bersifat additive; restore hanya bila diperlukan:" >&2
    echo "       sudo -u postgres pg_restore --clean --if-exists -d orva < $DB_BACKUP" >&2
  fi
  exit $code
}
trap on_exit EXIT

[[ $EUID -eq 0 ]] || { echo "Jalankan dengan sudo."; exit 1; }
for c in git node npm psql pg_dump pg_restore systemctl curl; do command -v "$c" >/dev/null || { echo "Command tidak ada: $c"; exit 1; }; done
[[ -d "$APP_DIR/.git" && -f "$ENV_FILE" ]] || { echo "$APP_DIR atau $ENV_FILE tidak ditemukan"; exit 1; }
[[ -z "$(sudo -u "$APP_USER" git -C "$APP_DIR" status --porcelain --untracked-files=no)" ]] || { echo "Working tree $APP_DIR tidak bersih."; exit 1; }

echo "[1/8] Fetch $BRANCH dari $SOURCE"
sudo -u "$APP_USER" git -C "$APP_DIR" fetch -q "$SOURCE" "$BRANCH:refs/remotes/deploy/$BRANCH" --force
TARGET="$(sudo -u "$APP_USER" git -C "$APP_DIR" rev-parse "refs/remotes/deploy/$BRANCH")"
PREVIOUS_COMMIT="$(sudo -u "$APP_USER" git -C "$APP_DIR" rev-parse HEAD)"
echo "      $PREVIOUS_COMMIT → $TARGET"

echo "[2/8] Backup database dan source"
install -d -o ubuntu -g ubuntu -m 750 "$BACKUP_DIR"
DB_BACKUP="$BACKUP_DIR/orva-predeploy-$STAMP.dump"
sudo -u postgres pg_dump -Fc --dbname=orva > "$DB_BACKUP"
pg_restore --list "$DB_BACKUP" >/dev/null
sudo -u "$APP_USER" git -C "$APP_DIR" bundle create "/tmp/orva-src-$STAMP.bundle" --all >/dev/null 2>&1
mv "/tmp/orva-src-$STAMP.bundle" "$BACKUP_DIR/"
chown ubuntu:ubuntu "$DB_BACKUP" "$BACKUP_DIR/orva-src-$STAMP.bundle"; chmod 640 "$DB_BACKUP" "$BACKUP_DIR/orva-src-$STAMP.bundle"

echo "[3/8] Checkout source"
SOURCE_CHANGED=1
sudo -u "$APP_USER" git -C "$APP_DIR" checkout -q -B "$BRANCH" "$TARGET"

echo "[4/8] Install dependency"
(cd "$APP_DIR" && sudo -u "$APP_USER" HOME=/tmp npm ci --omit=dev --no-audit --no-fund --loglevel=error)

echo "[5/8] Cek sintaks & manifest modul"
(cd "$APP_DIR" && sudo -u "$APP_USER" node scripts/check-syntax.mjs)
(cd "$APP_DIR" && sudo -u "$APP_USER" bash -c "set -a; source '$ENV_FILE'; set +a; node scripts/module.mjs check && node scripts/module.mjs list")

echo "[6/8] Migration database"
(cd "$APP_DIR" && sudo -u "$APP_USER" bash -c "set -a; source '$ENV_FILE'; set +a; node apps/platform/migrate.mjs")

echo "[7/8] Restart $SERVICE"
systemctl restart "$SERVICE"
PORT="$(systemctl show "$SERVICE" -p Environment --value | tr ' ' '\n' | sed -n 's/^PORT=//p')"; PORT="${PORT:-3210}"
for i in $(seq 1 30); do curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 && break; sleep 1; done

echo "[8/8] Verifikasi"
curl -fsS "http://127.0.0.1:$PORT/healthz"; echo
[[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/login")" == "200" ]]
[[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/crm")" == "302" ]]
[[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/console/me")" == "401" ]]
systemctl is-active --quiet "$SERVICE"
# Keep only the newest backups of successful deploys (database dumps and source bundles).
KEEP_BACKUPS="${ORVA_KEEP_BACKUPS:-3}"
for pattern in 'orva-predeploy-*.dump' 'orva-src-*.bundle'; do
  find "$BACKUP_DIR" -maxdepth 1 -type f -name "$pattern" -printf '%T@ %p\n' | sort -rn | tail -n +"$((KEEP_BACKUPS + 1))" | cut -d' ' -f2- | xargs -r -d '\n' rm -f --
done
echo "[OK] ORVA $(sudo -u "$APP_USER" git -C "$APP_DIR" rev-parse --short HEAD) aktif. Backup: $DB_BACKUP"
