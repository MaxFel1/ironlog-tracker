#!/usr/bin/env bash
# Legt einen kostenlosen Cloudflare-KV-Namespace (TOKEN_CACHE) an,
# trägt ihn in worker/wrangler.jsonc ein und deployt den Worker neu.
# Damit überleben rotierende Garmin-DI-Refresh-Tokens Worker-Neustarts.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
WRANGLER_BIN="$WORKER_DIR/node_modules/.bin/wrangler"
WRANGLER_CFG="$WORKER_DIR/wrangler.jsonc"

echo "=== IRON.LOG · Cloudflare KV (TOKEN_CACHE) Setup ==="
echo ""

if [ ! -x "$WRANGLER_BIN" ]; then
  echo "[1/4] Installiere Wrangler lokal im worker/-Ordner..."
  npm --prefix "$WORKER_DIR" install
else
  echo "[1/4] Wrangler ist lokal bereit."
fi

echo "[2/4] Prüfe Cloudflare-Anmeldung..."
if ! "$WRANGLER_BIN" whoami >/dev/null 2>&1; then
  "$WRANGLER_BIN" login
fi

if grep -qE '^\s*"kv_namespaces"\s*:' "$WRANGLER_CFG"; then
  echo "[3/4] TOKEN_CACHE ist bereits in worker/wrangler.jsonc konfiguriert."
else
  echo "[3/4] Erstelle Cloudflare KV-Namespace TOKEN_CACHE (Free Tier)..."
  KV_OUT="$("$WRANGLER_BIN" kv namespace create TOKEN_CACHE 2>&1)"
  echo "$KV_OUT"
  KV_ID="$(printf '%s\n' "$KV_OUT" | grep -oE '"id"\s*:\s*"[a-f0-9]{32}"' | head -n1 | sed -E 's/.*"([a-f0-9]{32})"/\1/' || true)"
  if [ -z "$KV_ID" ]; then
    KV_ID="$(printf '%s\n' "$KV_OUT" | grep -oE '\b[a-f0-9]{32}\b' | head -n1 || true)"
  fi
  if [ -z "$KV_ID" ]; then
    echo "Fehler: Konnte die KV-Namespace-ID nicht aus der Wrangler-Ausgabe lesen." >&2
    echo "Bitte trage die ID manuell in worker/wrangler.jsonc unter kv_namespaces ein." >&2
    exit 1
  fi

  node -e '
    const fs = require("node:fs");
    const cfgPath = process.argv[1];
    const kvId = process.argv[2];
    let src = fs.readFileSync(cfgPath, "utf8");
    const commentBlock = /\n\s*\/\/ Optional free-tier KV cache[\s\S]*?\/\/ \]/;
    const replacement = `,\n  "kv_namespaces": [\n    { "binding": "TOKEN_CACHE", "id": "${kvId}" }\n  ]`;
    if (commentBlock.test(src)) {
      src = src.replace(commentBlock, replacement);
    } else {
      src = src.replace(/\n\}\s*$/, `${replacement}\n}\n`);
    }
    fs.writeFileSync(cfgPath, src, "utf8");
  ' "$WRANGLER_CFG" "$KV_ID"

  echo "✓ TOKEN_CACHE (${KV_ID}) in worker/wrangler.jsonc eingetragen."
fi

echo "[4/4] Deploye Worker mit aktivem KV-Binding..."
(
  cd "$WORKER_DIR"
  "$WRANGLER_BIN" deploy
)

echo ""
echo "✓ Fertig! Garmin DI-Refresh-Tokens werden jetzt dauerhaft im Cloudflare KV gecacht."
