# IRON.LOG Garmin Sync Worker (Cloudflare Workers Free Tier)

Ein schlanker, persönlicher Sync-Proxy auf Cloudflare Workers (kostenloser Plan: 100.000 Requests/Tag).
Damit funktioniert der komplette Garmin-Umlauf direkt aus **Firefox auf Android** (und jedem anderen Browser — ohne Web Bluetooth und ohne Browser-Erweiterung):

1. **IRON.LOG → Garmin Connect → Forerunner 245 Music**: Workout wird an Garmin Connect übertragen und direkt für heute im Kalender eingeplant. Beim nächsten Sync über die Garmin-Connect-App (oder WLAN) landet es automatisch auf der Uhr unter **Training → Trainingskalender / Krafttraining**.
2. **Forerunner 245 Music → Garmin Connect → IRON.LOG**: Nach dem Training holt IRON.LOG die abgeschlossenen Krafttrainings inkl. Sätzen, Gewicht, Wiederholungen, Dauer, Puls und Kalorien mit einem Tipp zurück.

## Sicherheit & Privatsphäre

- Dein Garmin-Passwort wird **weder** in der PWA **noch** im Worker gespeichert.
- Der Worker speichert ausschließlich deine Garmin DI-OAuth2-Tokens (`GARMIN_DI_TOKEN`, `GARMIN_DI_REFRESH_TOKEN`, `GARMIN_DI_CLIENT_ID`) verschlüsselt als **Cloudflare Worker Secret**.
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

### Optional: Dauerhafter KV-Cache (`TOKEN_CACHE`)

Damit automatisch rotierte Garmin-DI-Refresh-Tokens auch Worker-Neustarts überleben, kannst du einmalig einen kostenlosen Cloudflare-KV-Namespace anlegen und binden:

```sh
npm --prefix worker run setup:kv
```

*(Ohne KV nutzt der Worker bereits einen In-Memory-Cache im laufenden Isolat.)*

## Testrun-Checkliste (Firefox auf Android + Forerunner 245 Music)

1. **App öffnen**: `https://jo3rg.github.io/ironlog-tracker/` in **Firefox auf Android** (oben im Header steht die aktive Version, z. B. `v15`).
2. **Verbinden**: Oben rechts **Einstellungen (⚙)** → **Garmin Sync (Cloudflare Worker)** → Worker-URL & Sync-Token eintragen → **Verbindung testen** (erwartet: `✓ Verbunden – Garmin-Secrets aktiv`).
3. **Live-Änderung testen**: Auf **Heute** → **Training starten** → Übung **Tauschen** (oder 1-Tipp **`Alt:`**-Chip), Reihenfolge mit **`↑`/`↓`** ändern, Supersatz-Gruppe wählen oder eine Übung über **+ Übung hinzufügen** ergänzen.
4. **Auf die Forerunner 245 Music senden**: Auf **Training** → **„UA“ an Garmin senden** tippen → Toast bestätigt Upload/Aktualisierung + Kalender-Einplanung (Heute / Morgen / ohne Datum). Funktioniert auch für Cardio- & WOD-Tage!
5. **Uhr synchronisieren & trainieren**: Garmin-Connect-App am Android-Handy öffnen und synchronisieren → auf der **Forerunner 245 Music** unter **Krafttraining → Trainingskalender / Trainings** das geplante IRON.LOG-Workout starten, Sätze tracken und speichern → erneut mit Garmin Connect synchronisieren.
6. **Zurück nach IRON.LOG synchronisieren**: In IRON.LOG auf **Heute** → **Garmin Sync** tippen → Toast zeigt importierte Sätze (eine noch offene passende Session wird automatisch abgeglichen & abgeschlossen); unter **Stats → Kalender** den Tag öffnen und bei Bedarf über **Gewichte nachtragen** fehlende Gewichte mit `↓ alle` ergänzen.

### Live-Logs beim Testrun (optional)

Falls bei einem Schritt ein Fehler auftritt, zeigt dieser Befehl die strukturierten JSON-Logs des Workers live im Terminal:

```sh
npm --prefix worker run tail
```

## API-Endpunkte

Alle Endpunkte erwarten `Authorization: Bearer <IRONLOG_SYNC_TOKEN>`.

- `GET /api/health` — Prüft Verbindung, Token und ob Garmin-Secrets konfiguriert sind.
- `POST /api/workouts/push` — Body `{ workout, scheduleDate?: "YYYY-MM-DD", updateExisting?: boolean, existingWorkoutId?: string }` (max. 256 KB). Erstellt oder aktualisiert das Training in Garmin Connect (Kraft, Cardio & WOD) und plant es optional im Kalender ein.
- `GET /api/activities?limit=10&startDate=YYYY-MM-DD&includeCardio=1` — Liefert die letzten Krafttrainings inkl. aktiver Sätze (`exerciseSets`), Puls, Dauer und Kalorien (optional auch Cardio/WOD).
- `GET /api/activities/:id/fit` — Streamt die Original-`.zip`/`.fit`-Datei einer Aktivität.
