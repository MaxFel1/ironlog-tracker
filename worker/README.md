# IRON.LOG Garmin Sync Worker

| Feld | Wert |
| --- | --- |
| **Zweck** | Persönlichen Cloudflare Worker (Free Tier) für den Zwei-Wege-Sync zwischen IRON.LOG und Garmin Connect einrichten, aktualisieren und betreiben |
| **Zielgruppe** | Nutzer, die IRON.LOG auf Firefox Android, iOS oder Desktop mit einer Garmin-Uhr (z. B. Forerunner 245 Music) koppeln |
| **Stand** | `v15` (geprüft am 2026-11-29) |

## Warum dieser Ordner existiert

Browser-Apps können wegen CORS nicht direkt mit der Garmin-Connect-API sprechen und sollten niemals Garmin-Zugangsdaten speichern. Außerdem unterstützen Firefox auf Android und iOS Safari kein Web Bluetooth.

Dieser Ordner enthält einen persönlichen Proxy auf Cloudflare Workers (Free Tier: 100.000 Requests/Tag), der diese Grenze sauber zieht:

```
┌───────────────────────────┐      HTTPS + Bearer IRONLOG_SYNC_TOKEN
│ IRON.LOG PWA              │ ─────────────────────────────────────────┐
│ (Firefox Android / Safari)│                                          ▼
└───────────────────────────┘                     ┌────────────────────────────────────┐
                                                  │ Cloudflare Worker (worker/src/)    │
                                                  │  index.js       Auth, CORS, Routes │
                                                  │  oauth.js       DI OAuth2 Refresh  │
                                                  │  garmin-api.js  Push, Put, Sync    │
                                                  │  TOKEN_CACHE    opt. KV-Namespace  │
                                                  └────────────────────┬───────────────┘
                                                                       │ Bearer DI Token
                                                                       ▼
                                                  ┌────────────────────────────────────┐
                                                  │ Garmin Connect ⇄ Garmin-Uhr        │
                                                  └────────────────────────────────────┘
```

### Sicherheitsmodell

- Dein Garmin-Passwort wird weder in der PWA noch im Worker gespeichert. Es wird nur einmalig lokal im Setup-Skript verwendet, um die Garmin DI-OAuth2-Tokens abzuholen.
- Alle sensiblen Werte liegen verschlüsselt als Cloudflare Worker Secrets: `GARMIN_DI_TOKEN`, `GARMIN_DI_REFRESH_TOKEN`, `GARMIN_DI_CLIENT_ID` und dein persönliches `IRONLOG_SYNC_TOKEN`.
- Jede Anfrage an den Worker wird per Constant-Time-Vergleich gegen `IRONLOG_SYNC_TOKEN` und über die CORS-Allowlist `ALLOWED_ORIGINS` (in `worker/wrangler.jsonc`) geprüft.

## Schnellstart (empfohlen)

### Voraussetzungen

- Node.js 22+ (mindestens 20+) und `npm`
- Python 3.10+ (das Skript legt eine eigene virtuelle Umgebung unter `worker/.venv/` an)
- Ein Garmin-Connect-Konto (2FA/MFA wird unterstützt)
- Für den dauerhaften Betrieb: ein kostenloses Cloudflare-Konto

### Dauerhaftes Deployment

1. Starte das geführte Setup im Projekt-Hauptverzeichnis:

   ```sh
   npm --prefix worker run setup
   ```

   Das Skript (`worker/scripts/setup-testrun.sh`) prüft Wrangler und deinen Cloudflare-Login, meldet sich einmalig lokal über `garminconnect` (`>= 0.3` mit `curl_cffi` Browser-TLS-Impersonation) bei Garmin Connect an, erzeugt ein zufälliges `IRONLOG_SYNC_TOKEN` und deployt den Worker samt Secrets atomar per `--secrets-file`.
2. Notiere die am Ende ausgegebene **Worker-URL** (z. B. `https://ironlog-garmin-sync.<deine-subdomain>.workers.dev`) und das **Sync-Token**.
3. Öffne IRON.LOG → **Einstellungen (⚙)** → **Garmin Sync (Cloudflare Worker)**, trage Worker-URL und Sync-Token ein und tippe auf **Verbindung testen**.

**Fertig, wenn:** In den Einstellungen `✓ Verbunden (garmin.com) – Garmin-Secrets aktiv.` erscheint.

### Alternative: Temporärer Testrun (ohne Cloudflare-Login)

Wenn du den Sync zuerst 60 Minuten lang ohne eigenes Cloudflare-Konto testen willst:

```sh
npm --prefix worker run setup:temp
```

Wrangler erstellt eine temporäre Workers-URL inkl. Claim-URL zum späteren Übernehmen in ein Konto.

## Laufender Betrieb und Upgrades

### Worker nach Code-Updates neu deployen

Wenn du neue Commits pullst, die Dateien unter `worker/src/` ändern (z. B. Update-in-Place oder Cardio-Sync), deploye den Worker ohne erneutes Garmin-Login neu:

```sh
npm --prefix worker run deploy
```

Bestehende Cloudflare Worker Secrets bleiben dabei unverändert erhalten.

### Optional: Dauerhaften KV-Cache (`TOKEN_CACHE`) aktivieren

Garmin rotiert DI-Refresh-Tokens bei der Erneuerung. Ohne KV speichert der Worker erneuerte Tokens nur im RAM des laufenden Isolats; nach einem Kaltstart greift er wieder auf das Secret zurück.

Um rotierte Tokens dauerhaft im kostenlosen Cloudflare-KV-Tarif zu sichern:

```sh
npm --prefix worker run setup:kv
```

Das Skript (`worker/scripts/setup-kv.sh`) erstellt den Namespace `TOKEN_CACHE`, trägt die ID in `worker/wrangler.jsonc` ein und deployt den Worker direkt neu.

### Sync-Token rotieren

Falls dein `IRONLOG_SYNC_TOKEN` kompromittiert oder geteilt wurde:

```sh
openssl rand -hex 24
npx --prefix worker wrangler secret put IRONLOG_SYNC_TOKEN
```

Trage das neue Token anschließend in IRON.LOG unter **Einstellungen → Garmin Sync** ein.

### Live-Logs anzeigen

```sh
npm --prefix worker run tail
```

## Manuelle Einrichtung (ohne Setup-Skript)

Nutze diesen Weg, wenn du jeden Schritt selbst ausführen willst:

1. Worker-Abhängigkeiten installieren und bei Cloudflare anmelden:

   ```sh
   cd worker
   npm install
   npx wrangler login
   ```
2. `ALLOWED_ORIGINS` in `worker/wrangler.jsonc` auf deine PWA-Origin anpassen (ohne abschließenden Slash).
3. Eigenes Sync-Token erzeugen und als Secret hinterlegen:

   ```sh
   openssl rand -hex 24
   npx wrangler secret put IRONLOG_SYNC_TOKEN
   ```
4. Garmin DI-OAuth2-Tokens einmalig lokal über das Python-Skript abrufen (benötigt `garminconnect` + `curl_cffi`):

   ```sh
   python3 scripts/get-garmin-tokens.py
   ```
5. Die drei ausgegebenen Werte als Secrets speichern und deployen:

   ```sh
   npx wrangler secret put GARMIN_DI_TOKEN
   npx wrangler secret put GARMIN_DI_REFRESH_TOKEN
   npx wrangler secret put GARMIN_DI_CLIENT_ID
   npx wrangler deploy
   ```

*(Hinweis: `worker/src/oauth.js` unterstützt aus Kompatibilitätsgründen weiterhin bestehende Legacy-OAuth1-Secrets `GARMIN_OAUTH1_TOKEN`/`GARMIN_OAUTH1_SECRET`, neue Einrichtungen nutzen aber ausschließlich DI OAuth2.)*

## End-to-End-Prüfung (Firefox Android + Forerunner 245 Music)

1. Öffne deine PWA-URL in Firefox auf Android und prüfe im Header unter `IRON.LOG`, dass die aktuelle Version (z. B. `v15`) aktiv ist.
2. Konfiguriere in **Einstellungen → Garmin Sync** URL, Sync-Token, Kalender-Planung (**Heute** / **Morgen** / **Aus**), **Bestehendes Garmin-Workout aktualisieren** und optional **Cardio- & WOD-Aktivitäten importieren**.
3. Starte ein Training, teste nach Bedarf **Tauschen**, `↑`/`↓`-Reihenfolge oder Supersatz-Gruppen und tippe unten auf **„…“ an Garmin senden**. Der Toast bestätigt Upload/Aktualisierung und das eingeplante Datum.
4. Synchronisiere die Uhr in der Garmin-Connect-App. Auf der Forerunner 245 Music erscheint die Einheit unter **Krafttraining → Trainingskalender**.
5. Starte und speichere das Training auf der Uhr und synchronisiere erneut mit Garmin Connect.
6. Tippe in IRON.LOG auf **Heute → Garmin Sync**. Der Toast meldet die importierten Sätze; eine passende offene Session wird automatisch abgeglichen und abgeschlossen.
7. Öffne **Stats → Kalender → Tag** und prüfe Sätze, Puls, Dauer und Kalorien. Falls die Uhr keine Gewichte erfasst hat, ergänze sie über **Gewichte nachtragen** (mit `↓ alle` zum Übernehmen auf alle Sätze).

## Fehlerbehebung

| Symptom | Ursache | Lösung |
| --- | --- | --- |
| `429 Too Many Requests` beim Garmin-Login | Garmins Cloudflare-WAF blockiert alte Clients (`garth`) oder zu viele Login-Versuche | Immer das aktuelle `setup`-Skript (`garminconnect >= 0.3` + `curl_cffi`) nutzen; bei wiederholtem 429 kurz warten und erneut starten |
| `401 Unauthorized` beim Login | Tippfehler bei E-Mail/Passwort (z. B. Copy-Paste in WSL) | Zugangsdaten direkt tippen; das Skript zeigt die erkannte Passwortlänge zur Kontrolle an |
| Forerunner 245 Music lehnt Workout ab (`does not support skip last rest`) | Ältere Garmin-Firmware verbietet `skipLastRestStep` in `RepeatGroupDTO` | Sowohl `garmin-connect.js` als auch `worker/src/garmin-api.js` entfernen `skipLastRestStep` automatisch; prüfe, dass der Worker aktuell deployt ist (`npm --prefix worker run deploy`) |
| Synchronisierte Sätze haben kein Gewicht | Auf der Uhr ist „Gewicht bearbeiten“ deaktiviert oder leer geblieben | In der Uhr unter *Krafttraining-Einstellungen → Gewicht bearbeiten* einschalten, oder fehlende Gewichte in IRON.LOG über **Stats → Kalender → Gewichte nachtragen** ergänzen |
| Worker meldet abgelaufenes Token (`401`) nach längerer Pause | Rotierter DI-Refresh-Token ging beim Isolat-Neustart verloren | `npm --prefix worker run setup` einmalig neu ausführen und anschließend `npm --prefix worker run setup:kv` aktivieren |
| CORS-Fehler im Browser | PWA-Origin steht nicht in `ALLOWED_ORIGINS` | Origin exakt (inkl. `https://`, ohne Trailing-Slash) in `worker/wrangler.jsonc` ergänzen und `npm --prefix worker run deploy` ausführen |

## API-Referenz

Alle Endpunkte erwarten den Header `Authorization: Bearer <IRONLOG_SYNC_TOKEN>`. CORS-Preflights (`OPTIONS`) werden anhand von `ALLOWED_ORIGINS` beantwortet.

| Methode & Pfad | Parameter / Body | Antwort (200 OK) | Hinweise |
| --- | --- | --- | --- |
| `GET /api/health` | — | `{ ok, service, garminConfigured, domain }` | Prüft Auth-Token und ob Garmin-Secrets vorhanden sind |
| `POST /api/workouts/push` | JSON (max. 256 KB): `{ workout, scheduleDate?: "YYYY-MM-DD", updateExisting?: boolean, existingWorkoutId?: string }` | `{ ok, workoutId, workoutName, updated, scheduled, scheduleDate, scheduleError? }` | Bereinigt `skipLastRestStep` serverseitig; aktualisiert bei `updateExisting: true` per `PUT` (mit Fallback auf Namenssuche und `POST`) |
| `GET /api/activities` | Query: `limit` (1–20, Default `10`), `startDate` (`YYYY-MM-DD`), `includeCardio` (`1`/`true`, Default `false`) | `{ ok, activities: [...] }` | Liefert Krafttrainings mit aktiven `exerciseSets` (Gramm → kg normalisiert); mit `includeCardio=1` zusätzlich Cardio-/WOD-Aktivitäten mit Dauer und Distanz |
| `GET /api/activities/:id/fit` | Pfad: numerische `activityId` | Binärstream (`application/zip`) | Streamt das Original-`.zip`/`.fit`-Archiv der Aktivität aus Garmin Connect |

## Verwandte Dokumente

- Projektüberblick, Build und Tests: [`README.md`](../README.md)
- Offline-Wege (USB `.FIT`, Bluetooth, Connect-JSON) und Hardware-Checkliste: [`GARMIN-RELEASE-0.md`](../GARMIN-RELEASE-0.md)
