#!/usr/bin/env bash
# Geführtes Setup für den IRON.LOG Garmin Sync Testrun (Cloudflare Workers Free Tier).
# Nutzung:
#   npm --prefix worker run setup:temp   (temporärer Preview-Account, 60 Min, ohne Cloudflare-Login)
#   npm --prefix worker run setup        (eigener Cloudflare-Account via wrangler login / CLOUDFLARE_API_TOKEN)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$WORKER_DIR"

USE_TEMP=0
for arg in "$@"; do
  case "$arg" in
    --temporary|--temp) USE_TEMP=1 ;;
    -h|--help)
      echo "Nutzung: bash scripts/setup-testrun.sh [--temporary]"
      exit 0
      ;;
  esac
done

TMP_SECRETS="$(mktemp)"
chmod 600 "$TMP_SECRETS"
cleanup() { rm -f "$TMP_SECRETS"; }
trap cleanup EXIT

echo "=== IRON.LOG · Garmin Sync Testrun Setup ==="
if [ "$USE_TEMP" -eq 1 ]; then
  echo "Modus: Temporäres Cloudflare-Deployment (--temporary, 60 Min aktiv, inkl. Claim-URL)"
else
  echo "Modus: Dauerhaftes Deployment (Cloudflare-Konto)"
fi
echo

# 1. Wrangler-Abhängigkeiten sicherstellen
if [ ! -x "$WORKER_DIR/node_modules/.bin/wrangler" ]; then
  echo "[1/4] Installiere Worker-Abhängigkeiten (wrangler)..."
  npm install --no-fund --no-audit
else
  echo "[1/4] Wrangler ist lokal bereit."
fi

# 2. Bei dauerhaftem Modus: Cloudflare-Anmeldung prüfen (mit echtem TTY)
if [ "$USE_TEMP" -eq 0 ]; then
  echo "[2/4] Prüfe Cloudflare-Anmeldung..."
  if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] && ! ./node_modules/.bin/wrangler whoami >/dev/null 2>&1; then
    echo "Nicht bei Cloudflare angemeldet — starte 'wrangler login'..."
    ./node_modules/.bin/wrangler login
  fi
else
  echo "[2/4] Überspringe Cloudflare-Login (--temporary)."
fi

# 3. Sync-Token erzeugen & Garmin DI OAuth2 Tokens via garminconnect (>=0.3, curl_cffi) abrufen
echo "[3/4] Garmin Connect Login (einmalig lokal via garminconnect + curl_cffi, Passwort wird nirgends gespeichert)..."
SYNC_TOKEN="$(node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))")"

VENV_DIR="$WORKER_DIR/.venv"
if [ ! -x "$VENV_DIR/bin/python" ]; then
  python3 -m venv "$VENV_DIR"
fi
if ! "$VENV_DIR/bin/python" -c "import garminconnect, curl_cffi" >/dev/null 2>&1; then
  echo "Installiere 'garminconnect' + 'curl_cffi' in $VENV_DIR..."
  "$VENV_DIR/bin/pip" install --quiet --upgrade garminconnect curl_cffi
fi

TOKENS_JSON="$("$VENV_DIR/bin/python" "$SCRIPT_DIR/get-garmin-tokens.py" --json)"

# Alle Secrets atomar in temporäre 0600-JSON-Datei schreiben (wird per trap sofort gelöscht)
printf '%s' "$TOKENS_JSON" | node -e "
  const fs = require('node:fs');
  const data = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!data.di_token) {
    console.error('Fehler: Garmin DI Token fehlt.');
    process.exit(1);
  }
  const secrets = {
    IRONLOG_SYNC_TOKEN: process.argv[2],
    GARMIN_DI_TOKEN: data.di_token
  };
  if (data.di_refresh_token) secrets.GARMIN_DI_REFRESH_TOKEN = data.di_refresh_token;
  if (data.di_client_id) secrets.GARMIN_DI_CLIENT_ID = data.di_client_id;
  fs.writeFileSync(process.argv[1], JSON.stringify(secrets), { mode: 0o600 });
" "$TMP_SECRETS" "$SYNC_TOKEN"
echo "✓ Garmin DI-Tokens & IRONLOG_SYNC_TOKEN vorbereitet."
echo

# 4. Worker + alle Secrets in EINEM interaktiven Deploy (echtes TTY, keine Pipe!) hochladen
echo "[4/4] Deploye Cloudflare Worker inkl. Secrets..."
if [ "$USE_TEMP" -eq 1 ]; then
  echo "(Beim ersten Mal bittet Cloudflare um Zustimmung zu den ToS: einfach 'yes' eingeben.)"
  ./node_modules/.bin/wrangler deploy --temporary --secrets-file "$TMP_SECRETS"
else
  ./node_modules/.bin/wrangler deploy --secrets-file "$TMP_SECRETS"
fi

echo
echo "================================================================"
echo "FERTIG FÜR DEN TESTRUN (Firefox auf Android + Forerunner 245M):"
echo "================================================================"
echo "App-URL:                  https://jo3rg.github.io/ironlog-tracker/"
echo "Worker-URL:               siehe 'https://...workers.dev' direkt oben"
echo "Persönliches Sync-Token:  $SYNC_TOKEN"
if [ "$USE_TEMP" -eq 1 ]; then
  echo "Hinweis:                  Temporärer Worker läuft 60 Min — zum dauerhaften"
  echo "                          Übernehmen die Claim-URL oben im Browser öffnen."
fi
echo
echo "In IRON.LOG -> Einstellungen (⚙) -> Garmin Sync (Cloudflare Worker):"
echo "  1) Worker-URL und Sync-Token eintragen"
echo "  2) 'Verbindung testen' antippen"
echo "  3) Auf 'Training' eine Übung tauschen/hinzufügen & 'An Garmin senden' antippen"
echo "  4) Garmin Connect App am Handy synchronisieren -> Forerunner 245 Music"
echo "  5) Auf der Uhr trainieren & speichern -> in IRON.LOG 'Garmin Sync' antippen"
echo "================================================================"
