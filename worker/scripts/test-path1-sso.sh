#!/usr/bin/env bash
# Testet live gegen deinen deployten Cloudflare Worker, ob Garmin SSO (Path 1:
# reines JS direkt im Worker ohne Python-Bridge) von Cloudflare-IPs akzeptiert wird.
set -euo pipefail

echo "=== IRON.LOG · Path-1-Test (Direkter Garmin-SSO im Cloudflare Worker) ==="
echo ""
read -r -p "Worker-URL [https://ironlog-garmin-sync.garminlog.workers.dev]: " WORKER_URL
WORKER_URL="${WORKER_URL:-https://ironlog-garmin-sync.garminlog.workers.dev}"
WORKER_URL="${WORKER_URL%/}"

read -r -s -p "IRONLOG_SYNC_TOKEN: " SYNC_TOKEN
echo ""
if [ -z "$SYNC_TOKEN" ]; then
  echo "Abbruch: IRONLOG_SYNC_TOKEN fehlt." >&2
  exit 1
fi

echo ""
echo "[1/2] Teste Schritt 1 (GET sso.garmin.com/mobile/sso/en_US/sign-in – ohne Zugangsdaten)..."
PROBE_JSON="$(curl -sS -w '\n%{http_code}' -H "Authorization: Bearer $SYNC_TOKEN" "$WORKER_URL/api/auth/probe")"
PROBE_CODE="$(printf '%s\n' "$PROBE_JSON" | tail -n1)"
PROBE_BODY="$(printf '%s\n' "$PROBE_JSON" | sed '$d')"
echo "HTTP $PROBE_CODE: $PROBE_BODY"

if [ "$PROBE_CODE" != "200" ]; then
  echo "Fehler beim Probe-Aufruf (Token oder Deploy prüfen)." >&2
  exit 1
fi

echo ""
read -r -p "[2/2] Auch vollständigen Login (Schritt 2 + 3: /mobile/api/login + diauth) testen? [y/N]: " DO_LOGIN
case "$DO_LOGIN" in
  y|Y|j|J) ;;
  *) echo "Nur Probe ausgeführt."; exit 0 ;;
esac

read -r -p "Garmin Connect E-Mail: " G_EMAIL
read -r -s -p "Garmin Connect Passwort: " G_PASS
echo ""
echo "Sende Test-Login über Cloudflare Worker (~3-6s)..."

PAYLOAD="$(G_EMAIL="$G_EMAIL" G_PASS="$G_PASS" node -e 'console.log(JSON.stringify({ email: process.env.G_EMAIL, password: process.env.G_PASS }))')"
unset G_PASS

RESP="$(curl -sS -w '\n%{http_code}' -X POST \
  -H "Authorization: Bearer $SYNC_TOKEN" \
  -H "Content-Type: application/json" \
  -d "$PAYLOAD" \
  "$WORKER_URL/api/auth/test-login")"
unset PAYLOAD

HTTP_CODE="$(printf '%s\n' "$RESP" | tail -n1)"
RESP_BODY="$(printf '%s\n' "$RESP" | sed '$d')"
echo "HTTP $HTTP_CODE: $RESP_BODY"

if printf '%s' "$RESP_BODY" | grep -q '"status":"mfa_required"'; then
  echo ""
  read -r -p "2FA-Code (E-Mail/SMS/Authenticator): " MFA_CODE
  MFA_PAYLOAD="$(MFA_CODE="$MFA_CODE" RESP_BODY="$RESP_BODY" node -e '
    const prev = JSON.parse(process.env.RESP_BODY);
    console.log(JSON.stringify({ mfaCode: process.env.MFA_CODE, mfaMethod: prev.mfaMethod, cookies: prev.cookies }));
  ')"
  MFA_RESP="$(curl -sS -w '\n%{http_code}' -X POST \
    -H "Authorization: Bearer $SYNC_TOKEN" \
    -H "Content-Type: application/json" \
    -d "$MFA_PAYLOAD" \
    "$WORKER_URL/api/auth/test-login")"
  echo "MFA HTTP $(printf '%s\n' "$MFA_RESP" | tail -n1): $(printf '%s\n' "$MFA_RESP" | sed '$d')"
fi
