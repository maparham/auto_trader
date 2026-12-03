#!/usr/bin/env bash
# Deploy the authenticated hosted app (https://chartkar.app) in one go:
#   backend  -> Lightsail box aws-vps-2 3.139.146.5 (us-east-2, 2 GB, Amazon
#               Linux 2023; it also runs MT5, the WireGuard exit and the aws-vps
#               tunnel). systemd auto-trader-demo as user chartkar, uvicorn on
#               127.0.0.1:8010, nginx serves api.chartkar.app by SNI on 443
#               (conf.d/zz-chartkar-api.conf, certbot cert) with a DNS-only A
#               record. Moved here from the Iran VPS on 2026-11-23, when Iran
#               started dropping the Xray link that box used for all foreign
#               traffic. This box reaches brokers and Telegram directly, no proxy.
#               Root SSH is off on this box (sshd hardening), so the script logs
#               in as ec2-user and uses sudo; MT5 also runs as ec2-user.
#   frontend -> Cloudflare Pages project auto-trader-demo (chartkar.app,
#               www.chartkar.app + auto-trader-demo.pages.dev; the old
#               trader.rahkar.pro 301s to chartkar.app via a Cloudflare
#               redirect rule)
#
# Builds from committed HEAD via a temporary worktree, NEVER from the working
# tree — concurrent sessions share this checkout, so the working tree may hold
# someone else's uncommitted WIP. Commit what you want deployed first.
#
# Sign-in required (Clerk) — the box env must carry CLERK_JWKS_URL and
# CLERK_AUTHORIZED_PARTIES. VITE_CLERK_PUBLISHABLE_KEY is baked into the
# frontend build. The preflight check fails the deploy if Clerk vars are missing.
#
# Broker credentials and the prod Telegram token are SYNCED to the box from
# backend/.env on every backend deploy (see "backend: sync credentials" below,
# and SYNC_KEYS), so rotating a key means editing backend/.env and re-running
# this script — never hand-editing /etc/auto-trader/demo.env. Only those keys
# are touched, and only the ones actually present in the local file; the box's
# hosted-only settings (Clerk, ADMIN_*, CORS_ORIGINS, FRONTEND_URL) are never
# read from the local file and never removed. COMPUTE_* is deliberately NOT
# synced: it points at this laptop.
#
# Telegram: prod and the laptop run SEPARATE bots, because the backend
# long-polls getUpdates and only one process may poll a token (a shared bot let
# a local run steal hosted /start link codes). backend/.env's plain
# TELEGRAM_BOT_TOKEN is the laptop's dev bot and is NEVER synced. The prod
# bot's token lives in backend/.env as PROD_TELEGRAM_BOT_TOKEN and lands on the
# box renamed to TELEGRAM_BOT_TOKEN; leave it out and the box keeps its value.
#
# Snapshots: PROD_SNAPSHOT_DISABLED in backend/.env lands on the box as
# SNAPSHOT_DISABLED (prod only, so local dev keeps live-chart alert photos).
# It was set on the old 916 MB AWS box, where Chromium froze the API. The
# Iran box (2 GB + 2 GB swap) runs photos again, so the key is commented out
# locally and absent on the box. Any non-empty value disables, so disabling
# again means setting it here and redeploying; re-enabling means deleting the
# line on the box as well as here.
#
# Assistant: ASSISTANT_API_KEY (the in-app assistant's gateway key) is synced
# as is. CI runners have no backend/.env, so it reaches the box only from a
# laptop deploy (`--backend-only` is enough); the box then keeps it. Without it
# /api/assistant/status answers configured:false and the toolbar hides it.
#
# Optional box env: CLERK_SECRET_KEY — backend only, powers the admin console
# Users panel (/admin). Without it the panel reports "Clerk not configured".
# It must never reach the browser; the frontend build below fails closed if a
# secret key ever appears in the bundle.
#
# Prereqs: `wrangler login` (pages:write), ssh access via ~/.ssh/id_ed25519.
# CI (.github/workflows/ci.yml) runs this on every green push to main, with
# CLOUDFLARE_API_TOKEN in place of `wrangler login` and a deploy-only key.
#
# Usage: scripts/deploy-demo.sh [--frontend-only | --backend-only]

set -euo pipefail

HOST="ec2-user@3.139.146.5"
SSH_KEY="$HOME/.ssh/id_ed25519"
SSH=(ssh -i "$SSH_KEY" -o BatchMode=yes)
PAGES_PROJECT="auto-trader-demo"
API_BASE="https://api.chartkar.app"
CLERK_PK="pk_live_Y2xlcmsuY2hhcnRrYXIuYXBwJA"

DO_FRONTEND=1
DO_BACKEND=1
case "${1:-}" in
  --frontend-only) DO_BACKEND=0 ;;
  --backend-only) DO_FRONTEND=0 ;;
  "") ;;
  *) echo "usage: $0 [--frontend-only | --backend-only]" >&2; exit 2 ;;
esac

echo "==> preflight: box env must be hosted-mode (Clerk vars present)"
rc=0
"${SSH[@]}" "$HOST" '
  sudo grep -q "^CLERK_JWKS_URL=" /etc/auto-trader/demo.env \
    && sudo grep -q "^CLERK_AUTHORIZED_PARTIES=" /etc/auto-trader/demo.env
' || rc=$?
if [ "$rc" -eq 1 ]; then
  echo "FAIL: /etc/auto-trader/demo.env is missing CLERK_JWKS_URL / CLERK_AUTHORIZED_PARTIES — add them first (see docs/superpowers/specs/2026-09-02-hosted-deployment-design.md §5)" >&2
  exit 1
elif [ "$rc" -ne 0 ]; then
  echo "FAIL: could not reach the box over SSH (exit $rc) — preflight not run" >&2
  exit 1
fi

echo "==> preflight: broker credentials (if any) must be admin-gated"
# Broker creds are ALLOWED on the box since the admin gate (spec
# 2026-09-03-admin-gated-brokers-design.md): restricted brokers and all
# dealing are admin-only. But creds WITHOUT an admin gate would expose
# dealing to every signed-in user, so that combination fails the deploy.
# The cred regex matches env ASSIGNMENTS only (comments legitimately mention
# broker names); keep it in sync with config.py's env_prefix set.
ROOT="$(git rev-parse --show-toplevel)"
# Broker-credential keys this script owns on the box. Keep in sync with
# config.py's env_prefix set (and with the cred regex just below).
CRED_KEYS='^(CAPITAL_[A-Z_]*|IG_[A-Z_]*|MT5MCP_[A-Z_]*)='
# Every key this script pushes to the box. A SUPERSET of CRED_KEYS, and
# deliberately a separate variable: CRED_KEYS also decides whether the
# admin-gate check below applies (a deploy that pushes broker creds needs the
# gate), so folding a non-broker key into it would let a Telegram-only .env
# waive that gate.
# PROD_TELEGRAM_BOT_TOKEN, never the plain key: see the Telegram note above.
SYNC_KEYS='^(CAPITAL_[A-Z_]*|IG_[A-Z_]*|MT5MCP_[A-Z_]*|PROD_TELEGRAM_BOT_TOKEN|PROD_SNAPSHOT_DISABLED|ASSISTANT_API_KEY)='
LOCAL_ENV="$ROOT/backend/.env"
SYNC_CREDS=0
if [ "$DO_BACKEND" = 1 ] && [ -f "$LOCAL_ENV" ] \
   && grep -Eq "$CRED_KEYS.+" "$LOCAL_ENV"; then
  SYNC_CREDS=1
fi
DO_SYNC=0
if [ "$DO_BACKEND" = 1 ] && [ -f "$LOCAL_ENV" ] \
   && grep -Eq "$SYNC_KEYS.+" "$LOCAL_ENV"; then
  DO_SYNC=1
fi

rc=0
"${SSH[@]}" "$HOST" 'sudo grep -Eiq "^[a-z_]*(capital|mt5|metaapi)[a-z0-9_]*=|^ig_" /etc/auto-trader/demo.env' || rc=$?
# A deploy that is about to PUSH creds needs the same gate as a box that
# already holds them — otherwise syncing would quietly bypass this check.
if [ "$rc" -eq 1 ] && [ "$SYNC_CREDS" = 1 ]; then rc=0; fi
if [ "$rc" -eq 0 ]; then
  rc2=0
  "${SSH[@]}" "$HOST" 'sudo grep -Eq "^ADMIN_EMAILS=..*|^ADMIN_USER_IDS=..*" /etc/auto-trader/demo.env' || rc2=$?
  if [ "$rc2" -eq 1 ]; then
    echo "FAIL: broker credentials present in /etc/auto-trader/demo.env but no ADMIN_EMAILS/ADMIN_USER_IDS — add the admin gate first (see docs/superpowers/specs/2026-09-03-admin-gated-brokers-design.md §6)" >&2
    exit 1
  elif [ "$rc2" -ne 0 ]; then
    echo "FAIL: could not reach the box over SSH (exit $rc2) — admin-gate check not run" >&2
    exit 1
  fi
elif [ "$rc" -ne 1 ]; then
  echo "FAIL: could not reach the box over SSH (exit $rc) — broker-cred check not run" >&2
  exit 1
fi

HEAD_SHA="$(git -C "$ROOT" rev-parse --short HEAD)"
WT="$(mktemp -d)/demo-deploy"
cleanup() { git -C "$ROOT" worktree remove --force "$WT" 2>/dev/null || true; }
trap cleanup EXIT

echo "==> building from committed HEAD ($HEAD_SHA) in a clean worktree"
git -C "$ROOT" worktree add --detach --quiet "$WT" HEAD

# Frontend first: the new frontend reads storage keys from both the old and
# the new backend, while an old frontend on a new backend could overwrite
# migrated keys. Keep this order.
if [ "$DO_FRONTEND" = 1 ]; then
  echo "==> frontend: vite build (VITE_API_BASE=$API_BASE)"
  ln -s "$ROOT/frontend/node_modules" "$WT/frontend/node_modules"
  (cd "$WT/frontend" && VITE_API_BASE="$API_BASE" VITE_CLERK_PUBLISHABLE_KEY="$CLERK_PK" npx vite build >/dev/null)
  grep -rq "$API_BASE" "$WT/frontend/dist/assets" \
    || { echo "API base not found in bundle — build misconfigured" >&2; exit 1; }
  grep -rq "$CLERK_PK" "$WT/frontend/dist/assets" \
    || { echo "Clerk publishable key not found in bundle — build misconfigured" >&2; exit 1; }
  # The Clerk BACKEND secret must never ship to the browser. Fail closed.
  if grep -rqE 'sk_(live|test)_' "$WT/frontend/dist"; then
    echo "FATAL: a Clerk secret key appears in the frontend bundle" >&2
    exit 1
  fi
  printf '/* /index.html 200\n' > "$WT/frontend/dist/_redirects"

  echo "==> frontend: wrangler pages deploy ($PAGES_PROJECT)"
  (cd "$WT/frontend" \
    && npx wrangler pages deploy dist --project-name "$PAGES_PROJECT" --branch main)
fi

if [ "$DO_BACKEND" = 1 ]; then
  echo "==> backend: rsync -> $HOST:/opt/auto-trader/backend"
  rsync -az --delete \
    --exclude '__pycache__' --exclude '*.db' --exclude '.pytest_cache' \
    -e "ssh -i $SSH_KEY -o BatchMode=yes" --rsync-path="sudo rsync" \
    "$WT/backend/" "$HOST:/opt/auto-trader/backend/"
  # Not rsync --chown: macOS ships openrsync, which lacks it.
  "${SSH[@]}" "$HOST" 'sudo chown -R chartkar:chartkar /opt/auto-trader/backend'

  if [ "$DO_SYNC" = 1 ]; then
    echo "==> backend: sync credentials -> $HOST:/etc/auto-trader/demo.env"
    # Values travel over stdin, never on the remote command line (argv is world
    # readable via ps on the box). The remote side rewrites the file in place:
    # every line for a synced KEY is dropped (which also collapses the
    # duplicate assignments a hand-edit can leave behind) and the incoming
    # values are appended; every other line is preserved byte for byte.
    #
    # Only keys PRESENT in the local file are touched, so commenting one out
    # locally leaves the box's existing value alone rather than clearing it.
    grep -E "$SYNC_KEYS.+" "$LOCAL_ENV" \
      | sed -e 's/^PROD_TELEGRAM_BOT_TOKEN=/TELEGRAM_BOT_TOKEN=/' \
            -e 's/^PROD_SNAPSHOT_DISABLED=/SNAPSHOT_DISABLED=/' \
      | "${SSH[@]}" "$HOST" '
      set -e
      incoming="$(mktemp)"; merged="$(mktemp)"
      trap "rm -f $incoming $merged" EXIT
      cat > "$incoming"
      keys="$(sed -n "s/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p" "$incoming" | sort -u)"
      sudo cat /etc/auto-trader/demo.env > "$merged"
      for k in $keys; do
        grep -v "^$k=" "$merged" > "$merged.tmp" || true
        mv "$merged.tmp" "$merged"
      done
      cat "$incoming" >> "$merged"
      sudo cp /etc/auto-trader/demo.env /etc/auto-trader/demo.env.bak
      sudo chmod 600 /etc/auto-trader/demo.env.bak  # a NEW file: umask, not 600
      sudo cp "$merged" /etc/auto-trader/demo.env
      sudo chmod 600 /etc/auto-trader/demo.env
      echo "    synced: $(echo $keys | tr "\n" " ")"
    '
  fi

  # mt5-self market hours: the terminal's MCP has no sessions tool, so the
  # backend runs this MQL5 script (brokers/_mt5_sessions.py). Copy and compile
  # it into the terminal when it changed. MCP can run only scripts the
  # terminal already knows: a NEW script path needs a restart or a Navigator
  # refresh in the terminal, once. A compile failure warns and does not stop
  # the deploy (the hours then stay unknown, which reads as open).
  echo "==> backend: MT5 sessions script"
  "${SSH[@]}" "$HOST" '
    T="$HOME/mt5/prefix/drive_c/Program Files/MetaTrader 5"
    [ -d "$T/MQL5" ] || { echo "    no MT5 terminal on the box, skipped"; exit 0; }
    src=/opt/auto-trader/backend/chartkar/brokers/mql5/ChartkarSessions.mq5
    dir="$T/MQL5/Scripts/Chartkar"
    if cmp -s "$src" "$dir/ChartkarSessions.mq5" && [ -f "$dir/ChartkarSessions.ex5" ]; then
      echo "    unchanged"; exit 0
    fi
    # Drop the old .ex5 first: a failed compile then leaves none, so the next
    # deploy retries instead of reading "unchanged".
    mkdir -p "$dir" && cp "$src" "$dir/ChartkarSessions.mq5" && rm -f "$dir/ChartkarSessions.ex5" && cd "$T"
    WINEPREFIX="$HOME/mt5/prefix" DISPLAY=:99 WINEDEBUG=-all timeout 120 \
      "$HOME/mt5/wine-11.18-amd64-wow64/bin/wine" MetaEditor64.exe \
      /compile:"MQL5\\Scripts\\Chartkar\\ChartkarSessions.mq5" \
      /log:"MQL5\\Scripts\\Chartkar\\compile.log" || true
    if iconv -f UTF-16LE -t UTF-8 "$dir/compile.log" 2>/dev/null | grep -q "Result: 0 errors"; then
      echo "    compiled"
    else
      echo "    WARNING: ChartkarSessions.mq5 did not compile; see $dir/compile.log" >&2
    fi
  '

  # agent-ui-bridge is a git dependency declared under [tool.uv.sources], which
  # plain pip on the box cannot see. Install the commit uv.lock pins first, so
  # the package install below finds it already satisfied.
  bridge_rev=$(grep -A2 'name = "agent-ui-bridge"' backend/uv.lock | sed -n 's/.*python#\([0-9a-f]*\)".*/\1/p' | head -1)
  [ -n "$bridge_rev" ] || { echo "could not read the agent-ui-bridge commit from backend/uv.lock" >&2; exit 1; }
  # The repo is public, so a CI deploy's log is too: never dump production
  # journal lines (user ids, admin emails, audit lines) into it.
  if [ -n "${CI:-}" ]; then
    log_tail="echo 'backend failed to come up; see journalctl -u auto-trader-demo on the box' >&2"
  else
    log_tail="echo 'backend failed to come up; last log lines:' >&2; sudo journalctl -u auto-trader-demo -n 20 --no-pager >&2"
  fi
  # Playwright + Chromium for alert snapshots run in their own unit (own
  # memory cgroup), fully isolated from auto-trader-demo; see the unit file
  # for why (2026-10-20 incident: a dying in-API Playwright driver froze the
  # whole API). Install or update the unit before the API restart below, and
  # migrate off the old CDP-split sidecar unit it replaces.
  # Skipped while the box runs with SNAPSHOT_DISABLED (the Iran box has no
  # Chromium installed, and alert photos fall back to matplotlib).
  if "${SSH[@]}" "$HOST" 'sudo grep -Eq "^SNAPSHOT_DISABLED=.+" /etc/auto-trader/demo.env'; then
  echo "==> backend: snapshot renderer skipped (SNAPSHOT_DISABLED on the box)"
  else
  echo "==> backend: snapshot renderer unit"
  "${SSH[@]}" "$HOST" 'cat > /tmp/chartkar-snapshot-renderer.service' \
    < "$WT/deploy/demo/chartkar-snapshot-renderer.service"
  "${SSH[@]}" "$HOST" '
    set -e
    if systemctl list-unit-files chartkar-snapshot-browser.service >/dev/null 2>&1; then
      sudo systemctl disable --now chartkar-snapshot-browser.service >/dev/null 2>&1 || true
      sudo rm -f /etc/systemd/system/chartkar-snapshot-browser.service
    fi
    unit=/etc/systemd/system/chartkar-snapshot-renderer.service
    if ! sudo cmp -s /tmp/chartkar-snapshot-renderer.service "$unit"; then
      sudo cp /tmp/chartkar-snapshot-renderer.service "$unit"
      sudo systemctl daemon-reload
    fi
    sudo systemctl enable chartkar-snapshot-renderer >/dev/null 2>&1
    # Always restart: the renderer runs the rsynced source, so its code can
    # change while the unit file does not.
    sudo systemctl restart chartkar-snapshot-renderer
    rm -f /tmp/chartkar-snapshot-renderer.service
  '
  echo "==> backend: waiting for snapshot renderer /healthz"
  "${SSH[@]}" "$HOST" '
    for i in $(seq 1 30); do
      sleep 1
      if curl -sf -m 5 http://127.0.0.1:9223/healthz >/dev/null; then exit 0; fi
    done
    echo "snapshot renderer failed to come up; see journalctl -u chartkar-snapshot-renderer" >&2
    exit 1
  '
  fi

  # Liveness watchdog for auto-trader-demo itself: Restart=always only
  # catches the process exiting, not an internal hang (2026-10-20, the
  # process stayed alive but stopped accepting connections). See
  # backend/scripts/api_watchdog.sh for why it waits for three consecutive
  # misses, not one.
  echo "==> backend: watchdog timer"
  "${SSH[@]}" "$HOST" 'cat > /tmp/auto-trader-watchdog.service' \
    < "$WT/deploy/demo/auto-trader-watchdog.service"
  "${SSH[@]}" "$HOST" 'cat > /tmp/auto-trader-watchdog.timer' \
    < "$WT/deploy/demo/auto-trader-watchdog.timer"
  "${SSH[@]}" "$HOST" '
    set -e
    sudo cp /tmp/auto-trader-watchdog.service /etc/systemd/system/auto-trader-watchdog.service
    sudo cp /tmp/auto-trader-watchdog.timer /etc/systemd/system/auto-trader-watchdog.timer
    rm -f /tmp/auto-trader-watchdog.service /tmp/auto-trader-watchdog.timer
    sudo systemctl daemon-reload
    sudo systemctl enable --now auto-trader-watchdog.timer >/dev/null 2>&1
  '

  echo "==> backend: pip install (agent-ui-bridge@${bridge_rev:0:7}) + restart auto-trader-demo"
  "${SSH[@]}" "$HOST" "
    set -e
    sudo -u chartkar /opt/auto-trader/venv/bin/pip install -q --no-cache-dir 'agent-ui-bridge @ https://github.com/maparham/agent-ui-bridge/archive/$bridge_rev.tar.gz#subdirectory=python'
    sudo -u chartkar /opt/auto-trader/venv/bin/pip install -q --no-cache-dir /opt/auto-trader/backend
    # The Python package is chartkar; point the unit's ExecStart at it.
    unit=/etc/systemd/system/auto-trader-demo.service
    if ! sudo grep -q ' chartkar.api.app:app' \$unit; then
      sudo sed -i 's#[a-z_]*[.]api[.]app:app#chartkar.api.app:app#' \$unit
      sudo systemctl daemon-reload
    fi
    sudo systemctl restart auto-trader-demo
    # A restart takes ~35s on the box (old process drains ~10s, imports ~20s),
    # so give it 90s rather than failing the deploy on a healthy start.
    for i in \$(seq 1 90); do
      sleep 1
      if curl -sf -m 5 http://127.0.0.1:8010/health >/dev/null; then exit 0; fi
    done
    $log_tail
    exit 1
  "
fi

echo "==> smoke test"
curl -sf -m 15 "$API_BASE/health" >/dev/null || { echo "FAIL: $API_BASE/health" >&2; exit 1; }
# /api/brokers is on the public-demo GET allowlist (api/demo_access.py), so it
# answers 200 as the shared demo principal. Prove hosted-mode auth is on with a
# route that is NOT allowlisted.
AUTH_CODE="$(curl -s -m 15 -o /dev/null -w '%{http_code}' "$API_BASE/api/state")"
[ "$AUTH_CODE" = 401 ] || { echo "FAIL: unauthenticated /api/state returned $AUTH_CODE (want 401 — is the box env hosted-mode?)" >&2; exit 1; }
BROKERS_CODE="$(curl -s -m 15 -o /dev/null -w '%{http_code}' "$API_BASE/api/brokers")"
[ "$BROKERS_CODE" = 200 ] || { echo "FAIL: demo /api/brokers returned $BROKERS_CODE (want 200)" >&2; exit 1; }
CORS="$(curl -s -m 15 -o /dev/null -w '%{http_code}' -X OPTIONS \
  -H 'Origin: https://chartkar.app' -H 'Access-Control-Request-Method: GET' \
  "$API_BASE/api/brokers")"
[ "$CORS" = 200 ] || { echo "FAIL: CORS preflight returned $CORS" >&2; exit 1; }
SITE="$(curl -s -m 15 -o /dev/null -w '%{http_code}' https://chartkar.app/)"
[ "$SITE" = 200 ] || { echo "FAIL: site returned $SITE" >&2; exit 1; }

# What the box's backend now runs, for CI's skip-unchanged-backend check.
# Outside backend/, which rsync --delete would wipe; written only after the
# smoke test, so a failed deploy never claims to be live.
if [ "$DO_BACKEND" = 1 ]; then
  "${SSH[@]}" "$HOST" "echo $(git -C "$ROOT" rev-parse HEAD) | sudo tee /opt/auto-trader/.deployed-backend-sha >/dev/null"
fi

echo "==> deployed $HEAD_SHA — https://chartkar.app"
