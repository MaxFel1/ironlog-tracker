#!/usr/bin/env bash
# Geführtes Setup für den IRON.LOG Garmin Sync Testrun (Cloudflare Workers Free Tier).
# Nutzung: npm --prefix worker run setup
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$WORKER_DIR"

echo "=== IRON.LOG · Garmin Sync Testrun Setup ==="
echo

# 1. Wrangler-Abhängigkeiten sicherstellen
if [ ! -x "$WORKER_DIR/node_modules/.bin/wrangler" ]; then
  echo "[1/5] Installiere Worker-Abhängigkeiten (wrangler)..."
  npm install --no-fund --no-audit
else
  echo "[1/5] Wrangler ist bereits lokal installiert."
fi

# 2. Cloudflare-Anmeldung prüfen
echo "[2/5] Prüfe Cloudflare-Anmeldung..."
if ! npx wrangler whoami >/dev/null 2>&1; then
  echo "Nicht bei Cloudflare angemeldet — starte 'wrangler login' im Browser..."
  npx wrangler login
fi

# 3. Worker deployen & URL auslesen
echo "[3/5] Deploye Cloudflare Worker (Free Tier)..."
DEPLOY_OUT="$(npx wrangler deploy 2>&1 | tee /dev/stderr)"
WORKER_URL="$(printf '%s\n' "$DEPLOY_OUT" | grep -Eo 'https://[a-zA-Z0-9._-]+\.workers\.dev' | head -n 1 || true)"
if [ -z "$WORKER_URL" ]; then
  read -r -p "Worker-URL aus der Ausgabe oben (https://...workers.dev): " WORKER_URL
fi
WORKER_URL="${WORKER_URL%/}"
echo "Worker-URL: $WORKER_URL"
echo

# 4. Persönliches IRONLOG_SYNC_TOKEN erzeugen & als Secret setzen
echo "[4/5] Erzeuge persönliches IRONLOG_SYNC_TOKEN & speichere als Worker Secret..."
SYNC_TOKEN="$(node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))")"
printf '%s' "$SYNC_TOKEN" | npx wrangler secret put IRONLOG_SYNC_TOKEN >/dev/null
echo "✓ IRONLOG_SYNC_TOKEN im Worker hinterlegt."
echo

# 5. Garmin OAuth1-Tokens über isoliertes Python-venv abrufen & als Secrets setzen
echo "[5/5] Garmin Connect Login (einmalig lokal, Passwort wird nirgends gespeichert)..."
VENV_DIR="$WORKER_DIR/.venv"
if [ ! -x "$VENV_DIR/bin/python" ]; then
  python3 -m venv "$VENV_DIR"
fi
if ! "$VENV_DIR/bin/python" -c "import garth" >/dev/null 2>&1; then
  echo "Installiere 'garth' in $VENV_DIR..."
  "$VENV_DIR/bin/pip" install --quiet garth
fi

TOKENS_JSON="$("$VENV_DIR/bin/python" "$SCRIPT_DIR/get-garmin-tokens.py" --json)"

OAUTH1_TOKEN="$(printf '%s' "$TOKENS_JSON" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); process.stdout.write(d.oauth1_token || '')")"
OAUTH1_SECRET="$(printf '%s' "$TOKENS_JSON" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); process.stdout.write(d.oauth1_secret || '')")"
MFA_TOKEN="$(printf '%s' "$TOKENS_JSON" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); process.stdout.write(d.mfa_token || '')")"

if [ -z "$OAUTH1_TOKEN" ] || [ -z "$OAUTH1_SECRET" ]; then
  echo "Fehler: Garmin OAuth1-Tokens konnten nicht gelesen werden." >&2
  exit 1
fi

printf '%s' "$OAUTH1_TOKEN" | npx wrangler secret put GARMIN_OAUTH1_TOKEN >/dev/null
printf '%s' "$OAUTH1_SECRET" | npx wrangler secret put GARMIN_OAUTH1_SECRET >/dev/null
if [ -n "$MFA_TOKEN" ]; then
  printf '%s' "$MFA_TOKEN" | npx wrangler secret put GARMIN_MFA_TOKEN >/dev/null
  echo "✓ GARMIN_OAUTH1_TOKEN, GARMIN_OAUTH1_SECRET und GARMIN_MFA_TOKEN hinterlegt."
else
  echo "✓ GARMIN_OAUTH1_TOKEN und GARMIN_OAUTH1_SECRET hinterlegt."
fi

# Live Health Check
echo
echo "Prüfe Live-Verbindung ($WORKER_URL/api/health)..."
HEALTH_RESP="$(curl -sS -H "Authorization: Bearer $SYNC_TOKEN" "$WORKER_URL/api/health")"
echo "Antwort: $HEALTH_RESP"

echo
echo "================================================================"
echo "FERTIG FÜR DEN TESTRUN (Firefox auf Android + Forerunner 245M):"
echo "================================================================"
echo "App-URL (nach git push):  https://jo3rg.github.io/ironlog-tracker/"
echo "Worker-URL:               $WORKER_URL"
echo "Persönliches Sync-Token:  $SYNC_TOKEN"
echo
echo "In IRON.LOG -> Einstellungen (⚙) -> Garmin Sync (Cloudflare Worker):"
echo "  1) Worker-URL und Sync-Token eintragen"
echo "  2) 'Verbindung testen' antippen"
echo "  3) Auf 'Training' eine Übung tauschen/hinzufügen & 'An Garmin senden' antippen"
echo "  4) Garmin Connect App am Handy synchronisieren -> Forerunner 245 Music"
echo "  5) Auf der Uhr trainieren & speichern -> in IRON.LOG 'Garmin Sync' antippen"
echo "================================================================"
