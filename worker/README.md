# IRON.LOG Garmin Sync Worker (Cloudflare Workers Free Tier)

Ein schlanker, persönlicher Sync-Proxy auf Cloudflare Workers (kostenloser Plan: 100.000 Requests/Tag).
Damit funktioniert der komplette Garmin-Umlauf direkt aus **Firefox auf Android** (und jedem anderen Browser — ohne Web Bluetooth und ohne Browser-Erweiterung):

1. **IRON.LOG → Garmin Connect → Forerunner 245 Music**: Workout wird an Garmin Connect übertragen und direkt für heute im Kalender eingeplant. Beim nächsten Sync über die Garmin-Connect-App (oder WLAN) landet es automatisch auf der Uhr unter **Training → Trainingskalender / Krafttraining**.
2. **Forerunner 245 Music → Garmin Connect → IRON.LOG**: Nach dem Training holt IRON.LOG die abgeschlossenen Krafttrainings inkl. Sätzen, Gewicht, Wiederholungen, Dauer, Puls und Kalorien mit einem Tipp zurück.

## Sicherheit & Privatsphäre

- Dein Garmin-Passwort wird **weder** in der PWA **noch** im Worker gespeichert.
- Der Worker speichert ausschließlich dein langlebiges Garmin OAuth1-Token-Paar (sowie bei 2FA/MFA optional `GARMIN_MFA_TOKEN`) verschlüsselt als **Cloudflare Worker Secret**.
- Der Zugriff von IRON.LOG auf deinen Worker ist durch ein eigenes `IRONLOG_SYNC_TOKEN` (Constant-Time-Prüfung) + CORS (`ALLOWED_ORIGINS`) geschützt.

## Schnellstart (1 Befehl für den Testrun)

**Ohne Cloudflare-Login (temporärer Testrun, 60 Min aktiv, inkl. Claim-URL):**

```sh
npm --prefix worker run setup:temp
```

**Mit eigenem Cloudflare-Konto (dauerhaft):**

```sh
npm --prefix worker run setup
```

Das geführte Skript ([`scripts/setup-testrun.sh`](scripts/setup-testrun.sh)):
1. Loggt sich einmalig lokal via `garminconnect` (`>= 0.3`, mit `curl_cffi` Browser-TLS-Impersonation, inkl. 2FA/MFA-Unterstützung) bei Garmin ein und holt die DI-OAuth2-Tokens (`GARMIN_DI_TOKEN`, `GARMIN_DI_REFRESH_TOKEN`, `GARMIN_DI_CLIENT_ID`).
2. Erzeugt ein zufälliges `IRONLOG_SYNC_TOKEN` und deployt den Worker inkl. aller Secrets atomar per `--secrets-file` (im `--temporary`-Modus ohne Cloudflare-Login, 60 Min aktiv, inkl. Claim-URL).
3. Zeigt dir anschließend **Worker-URL** und **Sync-Token** zum Eintragen in IRON.LOG an.

## Manuelle Einrichtung (Alternative)

### 1. Cloudflare Worker deployen

```sh
cd worker
npm install
npx wrangler login
npx wrangler deploy
```

Notiere dir die erzeugte Worker-URL, z. B. `https://ironlog-garmin-sync.<dein-name>.workers.dev`.
In `worker/wrangler.jsonc` ist `ALLOWED_ORIGINS` bereits auf `https://jo3rg.github.io,http://127.0.0.1:4173,http://localhost:4173` gesetzt (bei anderer Hosting-URL entsprechend anpassen).

### 2. Eigenes Sync-Token setzen

```sh
openssl rand -hex 24
npx wrangler secret put IRONLOG_SYNC_TOKEN
```

### 3. Garmin OAuth1-Token einmalig erzeugen & als Secret speichern

```sh
python3 worker/scripts/get-garmin-tokens.py
```

Anschließend die angezeigten Werte als Worker Secrets speichern:

```sh
npx wrangler secret put GARMIN_OAUTH1_TOKEN
npx wrangler secret put GARMIN_OAUTH1_SECRET
# Nur falls 2FA/MFA aktiv und angezeigt:
npx wrangler secret put GARMIN_MFA_TOKEN
```

*(Optional: Für persistentes Token-Caching über Isolate-Neustarts hinweg kannst du einen kostenlosen Cloudflare-KV-Namespace anlegen und in `wrangler.jsonc` als `TOKEN_CACHE` einbinden. Ohne KV nutzt der Worker bereits einen In-Memory-Cache im laufenden Isolat.)*

## Testrun-Checkliste (Firefox auf Android + Forerunner 245 Music)

1. **App öffnen**: `https://jo3rg.github.io/ironlog-tracker/` in **Firefox auf Android** (einmal neu laden, damit Service Worker `ironlog-v11` aktiv wird).
2. **Verbinden**: Oben rechts **Einstellungen (⚙)** → **Garmin Sync (Cloudflare Worker)** → Worker-URL & Sync-Token eintragen → **Verbindung testen** (erwartet: `✓ Verbunden – Garmin-Secrets aktiv`).
3. **Live-Änderung testen**: Auf **Heute** → **Training starten** → bei einer Übung **Tauschen** (oder 1-Tipp **`Alt:`**-Chip) nutzen, eine Übung über **+ Übung hinzufügen** ergänzen, einen Satz mit **`+ Satz`** testen und Dezimalgewicht (z. B. `82,5`) eintippen + direkt auf **✓** tippen.
4. **Auf die Forerunner 245 Music senden**: Auf **Training** → **„UA“ an Garmin senden** tippen → Toast bestätigt Upload + Kalender-Einplanung für heute.
5. **Uhr synchronisieren & trainieren**: Garmin-Connect-App am Android-Handy öffnen und synchronisieren → auf der **Forerunner 245 Music** unter **Krafttraining → Trainingskalender / Trainings** das geplante IRON.LOG-Workout starten, ein paar Sätze (oder komplettes Training) tracken und speichern → erneut mit Garmin Connect synchronisieren.
6. **Zurück nach IRON.LOG synchronisieren**: In IRON.LOG auf **Heute** → **Garmin Sync** tippen → Toast zeigt importierte Sätze; unter **Stats → Kalender** den Tag öffnen und prüfen, dass Sätze, Gewichte, Dauer, Ø/Max-Puls und Kalorien angezeigt werden.

### Live-Logs beim Testrun (optional)

Falls bei einem Schritt ein Fehler auftritt, zeigt dieser Befehl die strukturierten JSON-Logs des Workers live im Terminal:

```sh
npm --prefix worker run tail
```

## API-Endpunkte

Alle Endpunkte erwarten `Authorization: Bearer <IRONLOG_SYNC_TOKEN>`.

- `GET /api/health` — Prüft Verbindung, Token und ob Garmin-Secrets konfiguriert sind.
- `POST /api/workouts/push` — Body `{ workout, scheduleDate?: "YYYY-MM-DD" }` (max. 256 KB). Erstellt das Krafttraining in Garmin Connect und plant es optional im Kalender ein.
- `GET /api/activities?limit=10&startDate=YYYY-MM-DD` — Liefert die letzten Krafttrainings inkl. aktiver Sätze (`exerciseSets`), Puls, Dauer und Kalorien.
- `GET /api/activities/:id/fit` — Streamt die Original-`.zip`/`.fit`-Datei einer Aktivität.
