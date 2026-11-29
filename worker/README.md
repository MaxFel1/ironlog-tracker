# IRON.LOG Garmin Sync Worker

| Feld | Wert |
| --- | --- |
| **Zweck** | Persönlichen Cloudflare Worker (Free Tier) für den Zwei-Wege-Sync zwischen IRON.LOG und Garmin Connect einrichten, aktualisieren und betreiben |
| **Zielgruppe** | Nutzer, die IRON.LOG auf Firefox Android, iOS oder Desktop mit einer Garmin-Uhr (z. B. Forerunner 245 Music) koppeln |
| **Stand** | `v18` (geprüft am 2026-11-29) |

## Warum dieser Ordner existiert

Browser-Apps können wegen CORS nicht direkt mit der Garmin-Connect-API sprechen und sollten niemals Garmin-Tokens speichern. Außerdem unterstützen Firefox auf Android und iOS Safari kein Web Bluetooth.

Dieser Ordner enthält einen persönlichen Proxy auf Cloudflare Workers (Free Tier: 100.000 Requests/Tag), der diese Grenze sauber zieht. Die Garmin-Anmeldung läuft direkt aus der App über den Worker – ohne Python, Skripte oder manuell kopierte Tokens:

```
┌───────────────────────────┐      HTTPS + Bearer IRONLOG_SYNC_TOKEN
│ IRON.LOG PWA              │ ─────────────────────────────────────────┐
│ (Firefox Android / Safari)│                                          ▼
└───────────────────────────┘                     ┌────────────────────────────────────┐
                                                  │ Cloudflare Worker (worker/src/)    │
                                                  │  index.js       Auth, CORS, Routes │
                                                  │  garmin-sso.js  Garmin-Login (SSO) │
                                                  │  oauth.js       Token-Erneuerung   │
                                                  │  garmin-api.js  Push, Put, Sync    │
                                                  │  TOKEN_CACHE    KV: Garmin-Tokens  │
                                                  └────────────────────┬───────────────┘
                                                                       │ Bearer DI Token
                                                                       ▼
                                                  ┌────────────────────────────────────┐
                                                  │ Garmin Connect ⇄ Garmin-Uhr        │
                                                  └────────────────────────────────────┘
```

### Sicherheitsmodell

- Dein Garmin-Passwort wird weder in der PWA noch im Worker gespeichert oder protokolliert. Die App schickt es beim Verbinden einmalig an deinen eigenen Worker, der damit die Garmin-Anmeldung durchführt.
- Der Worker speichert nur die Garmin DI-OAuth2-Tokens im KV-Namespace `TOKEN_CACHE` und erneuert sie selbst (inkl. rotierendem Refresh-Token). Bei 2FA bleiben Garmins Sitzungs-Cookies im Worker; die App erhält nur eine zufällige, 10 Minuten gültige Sitzungs-ID.
- Jede Anfrage an den Worker wird per Constant-Time-Vergleich gegen das Secret `IRONLOG_SYNC_TOKEN` und über die CORS-Allowlist `ALLOWED_ORIGINS` (in `worker/wrangler.jsonc`) geprüft.

## Einrichtung

### Voraussetzungen

- Node.js 22+ (mindestens 20+) und `npm`
- Ein kostenloses Cloudflare-Konto
- Ein Garmin-Connect-Konto (2FA wird unterstützt)

### Schritte

1. Worker-Abhängigkeiten installieren und bei Cloudflare anmelden:

   ```sh
   npm --prefix worker install
   npx --prefix worker wrangler login
   ```
2. `ALLOWED_ORIGINS` in `worker/wrangler.jsonc` auf deine PWA-Origin anpassen (ohne abschließenden Slash).
3. KV-Namespace `TOKEN_CACHE` anlegen, in `worker/wrangler.jsonc` eintragen und den Worker deployen:

   ```sh
   npm --prefix worker run setup:kv
   ```
4. Eigenes Sync-Token erzeugen und als Secret hinterlegen (Wert notieren):

   ```sh
   openssl rand -hex 24
   npx --prefix worker wrangler secret put IRONLOG_SYNC_TOKEN
   ```
5. Öffne IRON.LOG → **Einstellungen (⚙)** → **Garmin** → **Worker-Verbindung (Cloudflare)**, trage Worker-URL (z. B. `https://ironlog-garmin-sync.<deine-subdomain>.workers.dev`) und Sync-Token ein und tippe auf **Verbindung prüfen**.
6. Gib darüber deine Garmin-Connect-E-Mail und dein Passwort ein und tippe auf **Mit Garmin verbinden**. Fragt Garmin nach einem 2FA-Code, erscheint dafür ein zusätzliches Feld.

**Fertig, wenn:** Oben im Abschnitt **Garmin** ein grüner Punkt mit `Mit Garmin Connect verbunden seit …` erscheint.

## Laufender Betrieb

### Worker nach Code-Updates neu deployen

```sh
npm --prefix worker run deploy
```

Die gespeicherte Garmin-Anmeldung (KV) und das Secret `IRONLOG_SYNC_TOKEN` bleiben dabei erhalten.

### Garmin neu verbinden oder abmelden

- Zeigt die App `Garmin-Anmeldung abgelaufen – bitte erneut verbinden.`, hat Garmin den Refresh-Token verworfen (z. B. nach Passwortänderung). Einfach erneut **Mit Garmin verbinden**.
- **Garmin-Konto abmelden** löscht die gespeicherten Tokens im Worker.

### Sync-Token rotieren

Falls dein `IRONLOG_SYNC_TOKEN` kompromittiert oder geteilt wurde:

```sh
openssl rand -hex 24
npx --prefix worker wrangler secret put IRONLOG_SYNC_TOKEN
```

Trage das neue Token anschließend in IRON.LOG unter **Einstellungen → Garmin → Worker-Verbindung** ein.

### Alte Secrets aus früheren Versionen entfernen

Bis `v16` wurden Garmin-Tokens per Setup-Skript als Worker-Secrets hinterlegt. Der Worker nutzt sie nicht mehr; du kannst sie löschen:

```sh
npx --prefix worker wrangler secret list
npx --prefix worker wrangler secret delete GARMIN_DI_TOKEN   # ebenso GARMIN_DI_REFRESH_TOKEN, GARMIN_DI_CLIENT_ID, GARMIN_OAUTH1_* …
```

`IRONLOG_SYNC_TOKEN` muss bestehen bleiben.

### Live-Logs anzeigen

```sh
npm --prefix worker run tail
```

## End-to-End-Prüfung (Firefox Android + Forerunner 245 Music)

1. Öffne deine PWA-URL in Firefox auf Android und prüfe im Header unter `IRON.LOG`, dass die aktuelle Version (z. B. `v18`) aktiv ist.
2. Prüfe unter **Einstellungen → Garmin** den grünen Verbindungsstatus und stelle Kalender-Planung (**Heute** / **Morgen** / **Aus**), **Bestehendes Garmin-Workout aktualisieren** und optional **Cardio- & WOD-Aktivitäten importieren** ein.
3. Starte ein Training, teste nach Bedarf **Tauschen**, `↑`/`↓`-Reihenfolge oder Supersatz-Gruppen und tippe unten auf **„…“ an Garmin senden**. Der Toast bestätigt Upload/Aktualisierung und das eingeplante Datum.
4. Synchronisiere die Uhr in der Garmin-Connect-App. Auf der Forerunner 245 Music erscheint die Einheit unter **Krafttraining → Trainingskalender**.
5. Starte und speichere das Training auf der Uhr und synchronisiere erneut mit Garmin Connect.
6. Tippe in IRON.LOG auf **Heute → Garmin Sync**. Der Toast meldet die importierten Sätze; eine passende offene Session wird automatisch abgeglichen und abgeschlossen.
7. Öffne **Stats → Kalender → Tag** und prüfe Sätze, Puls, Dauer und Kalorien. Falls die Uhr keine Gewichte erfasst hat, ergänze sie über **Gewichte nachtragen** (mit `↓ alle` zum Übernehmen auf alle Sätze).

## Fehlerbehebung

| Symptom | Ursache | Lösung |
| --- | --- | --- |
| `Garmin E-Mail oder Passwort ungültig.` | Tippfehler bei den Zugangsdaten | Zugangsdaten prüfen und erneut verbinden |
| `Garmin verlangt ein CAPTCHA` oder `429` beim Verbinden | Garmins Bot-Schutz nach zu vielen Login-Versuchen | Einige Minuten warten und erneut verbinden |
| `2FA-Sitzung abgelaufen` | Der 2FA-Code wurde nicht innerhalb von 10 Minuten eingegeben | Erneut mit E-Mail und Passwort verbinden |
| `Garmin-Anmeldung abgelaufen` / `Garmin-Token-Erneuerung fehlgeschlagen (400/401)` | Garmin hat den Refresh-Token verworfen | In den Einstellungen erneut **Mit Garmin verbinden** |
| `KV-Namespace TOKEN_CACHE ist nicht gebunden` | KV fehlt in `worker/wrangler.jsonc` | `npm --prefix worker run setup:kv` ausführen |
| Forerunner 245 Music lehnt Workout ab (`does not support skip last rest`) | Ältere Garmin-Firmware verbietet `skipLastRestStep` in `RepeatGroupDTO` | Sowohl `garmin-connect.js` als auch `worker/src/garmin-api.js` entfernen `skipLastRestStep` automatisch; prüfe, dass der Worker aktuell deployt ist (`npm --prefix worker run deploy`) |
| Synchronisierte Sätze haben kein Gewicht | Auf der Uhr ist „Gewicht bearbeiten“ deaktiviert oder leer geblieben | In der Uhr unter *Krafttraining-Einstellungen → Gewicht bearbeiten* einschalten, oder fehlende Gewichte in IRON.LOG über **Stats → Kalender → Gewichte nachtragen** ergänzen |
| CORS-Fehler im Browser | PWA-Origin steht nicht in `ALLOWED_ORIGINS` | Origin exakt (inkl. `https://`, ohne Trailing-Slash) in `worker/wrangler.jsonc` ergänzen und `npm --prefix worker run deploy` ausführen |

## API-Referenz

Alle Endpunkte erwarten den Header `Authorization: Bearer <IRONLOG_SYNC_TOKEN>`. CORS-Preflights (`OPTIONS`) werden anhand von `ALLOWED_ORIGINS` beantwortet.

| Methode & Pfad | Parameter / Body | Antwort (200 OK) | Hinweise |
| --- | --- | --- | --- |
| `GET /api/health` | — | `{ ok, service, garminConnected, needsRelogin, connectedAt, kvBound, domain }` | Prüft Auth-Token und ob ein Garmin-Login gespeichert ist |
| `POST /api/auth/login` | `{ email, password }` oder `{ mfaSession, mfaCode }` | `{ ok, status: "connected", connectedAt }` oder `{ ok, status: "mfa_required", mfaMethod, mfaSession }` | Garmin-Anmeldung im Worker; Tokens werden nur im KV gespeichert, nie zurückgegeben |
| `POST /api/auth/logout` | — | `{ ok, status: "disconnected" }` | Löscht die gespeicherten Garmin-Tokens |
| `POST /api/workouts/push` | JSON (max. 256 KB): `{ workout, scheduleDate?: "YYYY-MM-DD", updateExisting?: boolean, existingWorkoutId?: string }` | `{ ok, workoutId, workoutName, updated, scheduled, scheduleDate, scheduleError? }` | Bereinigt `skipLastRestStep` serverseitig; aktualisiert bei `updateExisting: true` per `PUT` (mit Fallback auf Namenssuche und `POST`) |
| `GET /api/activities` | Query: `limit` (1–20, Default `10`), `startDate` (`YYYY-MM-DD`), `includeCardio` (`1`/`true`, Default `false`) | `{ ok, activities: [...] }` | Liefert Krafttrainings mit aktiven `exerciseSets` (Gramm → kg normalisiert); mit `includeCardio=1` zusätzlich Cardio-/WOD-Aktivitäten mit Dauer und Distanz |
| `GET /api/activities/:id/fit` | Pfad: numerische `activityId` | Binärstream (`application/zip`) | Streamt das Original-`.zip`/`.fit`-Archiv der Aktivität aus Garmin Connect |

## Verwandte Dokumente

- Projektüberblick, Build und Tests: [`README.md`](../README.md)
- Offline-Wege (USB `.FIT`, Bluetooth, Connect-JSON) und Hardware-Checkliste: [`GARMIN-RELEASE-0.md`](../GARMIN-RELEASE-0.md)
