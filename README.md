# IRON.LOG

| Feld | Wert |
| --- | --- |
| **Zweck** | Überblick über Architektur, Funktionsumfang, Build und Tests der IRON.LOG-PWA |
| **Zielgruppe** | Nutzer, die die App selbst hosten, und Entwickler, die sie erweitern |
| **Stand** | `v18` (geprüft am 2026-11-29) |

IRON.LOG ist eine offline-fähige Progressive Web App (PWA) für Krafttraining, Cardio/WOD, Körpergewicht und Ernährung. Alle Trainings- und Ernährungsdaten bleiben lokal im Browser (`localStorage`). Optional ergänzt ein persönlicher Cloudflare Worker (Free Tier) einen direkten Zwei-Wege-Sync mit Garmin Connect, sodass die App auch aus **Firefox auf Android** (ohne Web Bluetooth) mit einer **Garmin Forerunner 245 Music** zusammenarbeitet.

## Architektur und Grenzen

```
┌──────────────────────────────────────────────┐
│ IRON.LOG PWA (statisches HTML/JS, offline)   │
│  index.html + sw.js (v18) + garmin-*.js      │
│  Speicher: localStorage (nur auf dem Gerät)  │
└───────────────┬──────────────────────┬───────┘
                │ HTTPS + Bearer Token │ Offline-Fallbacks:
                ▼                      │ .FIT (USB) / BLE / JSON
┌───────────────────────────────┐      ▼
│ Persönlicher Cloudflare Worker│   ┌────────────────────┐
│ worker/ (Garmin-Login + KV)   │   │ Garmin-Uhr / Datei │
└───────────────┬───────────────┘   └────────────────────┘
                │ DI OAuth2 (Tokens im Worker-KV)
                ▼
┌───────────────────────────────┐
│ Garmin Connect ⇄ Garmin-Uhr   │
└───────────────────────────────┘
```

Warum diese Trennung besteht:

- **Keine Geheimnisse im Browser:** Die PWA speichert weder dein Garmin-Passwort noch Garmin-OAuth-Tokens. Beim Verbinden unter **Einstellungen → Garmin** geht das Passwort einmalig an deinen persönlichen Cloudflare Worker, der nur die Garmin-Tokens (KV) behält; `Export (JSON)` entfernt das `IRONLOG_SYNC_TOKEN` automatisch.
- **Einheitlicher Übungskatalog:** `garmin-catalog.js` bildet die gemeinsame Quelle für `.FIT`-Export (`garmin.js`), Connect-Workout-JSON (`garmin-connect.js`) und Rück-Sync (`garmin-sync.js`), geprüft gegen `@garmin/fitsdk`.
- **Sofortige Updates trotz Offline-Cache:** `sw.js` lädt App-HTML und lokale `.js`-Dateien nach dem Prinzip „Netz zuerst mit Cache-Fallback“ und umgeht API-Aufrufe (`/api/*` und `Authorization`-Header). `tools/build-dist.mjs` bricht den Build ab, falls `APP_VERSION` in `index.html` und `CACHE` in `sw.js` auseinanderlaufen.

## Dokumentation im Repository

| Dokument | Inhalt | Wann öffnen |
| --- | --- | --- |
| [`worker/README.md`](worker/README.md) | Einrichtung, Garmin-Login, API-Referenz und Fehlerbehebung des Cloudflare Workers | Wenn du Garmin Connect per Cloud-Sync einrichtest oder aktualisierst |
| [`GARMIN-RELEASE-0.md`](GARMIN-RELEASE-0.md) | Offline-Wege (USB `.FIT`, Web Bluetooth, Connect-JSON) und Hardware-Checkliste für echte Uhren | Wenn du ohne Cloudflare Worker arbeitest oder eine neue Uhr testest |

## Funktionen

- **Sichtbare App-Version:** Die aktive Version (`v18`) steht im Header unter dem Logo, im Footer unter **Heute** und in den **Einstellungen**, damit du nach einem Deploy sofort siehst, ob das Update auf dem Smartphone angekommen ist.
- **Trainings-Tracking:** Pausen-Timer mit Ring-Anzeige, Supersätze, Progressions-Hinweise, Fortschritts-Diagramme und Kalender-Tagesdetails.
- **Live-Bearbeitung im Training:** Übungen während einer laufenden Einheit tauschen (1-Tipp-Alternative aus dem Plan oder Katalog-Suche), hinzufügen, entfernen, per `↑`/`↓` umsortieren, einer Supersatz-Gruppe (`A`–`D`) zuordnen und Sätze (`+ Satz`/`− Satz`) anpassen. Änderungen gelten auf Wunsch nur für heute oder werden direkt im aktiven Plan gespeichert.
- **Garmin-Sync (Cloudflare Worker, Free Tier):**
  - **Senden:** Überträgt Kraft-, Cardio- (`ENG`) und WOD-Tage (`EMOM`, `AMRAP`, `For Time`, `Runden`) direkt nach Garmin Connect. Bestehende Workouts werden per `PUT` aktualisiert statt dupliziert; die Kalender-Planung ist auf **Heute**, **Morgen** oder **Aus** einstellbar. Für ältere Uhren wie die Forerunner 245 Music wird `skipLastRestStep` weggelassen und ab >50 Schritten gewarnt.
  - **Zurückholen:** Importiert abgeschlossene Krafttrainings (optional auch Cardio/WOD) inkl. Sätzen, Gewichten, Wiederholungen, Dauer, Puls und Kalorien. Stimmt ein importiertes Training mit einer noch offenen Session überein, werden getauschte Übungsnamen und bereits abgehakte Gewichte übernommen und die offene Session sauber geschlossen.
  - **Gewichte nachtragen:** Fehlt das Gewicht nach einem Uhr-Sync (z. B. wenn auf der Uhr „Gewicht bearbeiten“ aus war), ergänzt du es im Kalender-Tagesdetail über **Gewichte nachtragen** (inkl. `↓ alle`-Übernahme und Session-Löschen). Die gespeicherten Gewichte fließen beim nächsten Export automatisch ein.
- **Offline-Fallbacks:** `.FIT`-Workout-Export für USB (`Garmin/NewFiles`), Connect-Workout-JSON, direkter Web-Bluetooth-Transfer (Chrome/Edge) und manueller `.FIT`-Import mit plattformübergreifender Cloud↔FIT-Duplikaterkennung.
- **Profil, Ernährung und Backups:** Konfigurierbares Profil mit automatischen Kalorien-/Makro-Zielen und Kalorien-Cycling, Ernährungs-Log mit Barcode-Scanner (OpenFoodFacts) und Mahlzeiten-Gruppen, Mehrplan-Verwaltung sowie JSON-/CSV-Backups.

## Bauen und hosten

Voraussetzungen: Node.js 22+ (mindestens 20+) und ein statischer HTTPS-Host (HTTPS wird für PWA-Installation und Kamera-Barcode-Scanner benötigt).

1. Abhängigkeiten installieren und das PWA-Bundle erzeugen:

   ```sh
   npm install
   npm run build
   ```

   Ergebnis: `dist/` enthält alle 11 Laufzeitdateien; der Build bestätigt, dass `index.html` und `sw.js` dieselbe Version tragen.
2. Optional zusätzlich fertige `.FIT`-Workouts unter `dist/workouts/` (mit und ohne Pausenschritte) erzeugen:

   ```sh
   npm run dist:all
   ```
3. Den Inhalt von `dist/` auf einen statischen HTTPS-Host deployen (z. B. automatisch über `.github/workflows/pages.yml` auf GitHub Pages).
4. Die HTTPS-URL am Smartphone öffnen und über das Browser-Menü zum Startbildschirm hinzufügen. Prüfe oben links im Header, dass die aktuelle Versionsnummer erscheint.

## Automatisierte Tests

Voraussetzungen: Node.js 22+ und Playwright Chromium.

```sh
npm install
npx playwright install chromium
npm run test:e2e
```

Die Suite umfasst 42 Tests in 9 Spec-Dateien (CI-Workflow: `.github/workflows/e2e.yml`):

| Spec | Prüft |
| --- | --- |
| `tests/garmin-export.spec.js` | `.FIT`-Export für jeden Plantag, große Workouts (>16 Definitionen), Supersatz-Wiederholungsblöcke, eigene Übungstitel, CLI-Parität |
| `tests/garmin-import.spec.js` | Import abgeschlossener `.FIT`-Kraftaktivitäten inkl. Zeitübungen, UTC-Datum, Fehlerbehandlung und Duplikaterkennung |
| `tests/garmin-roundtrip.spec.js` | Kompletter `.FIT`-Umlauf (Export → Aktivität → Import → Historie) |
| `tests/garmin-connect.spec.js` | Connect-Workout-JSON für alle 4 Standard-Plantage (`UA`, `LA`, `UB`, `LB`), Cardio- & WOD-Formate (`ENG`, `EMOM`, `AMRAP`, `FT`, `RND`), `skipLastRestStep`-Freiheit und UI-Download |
| `tests/garmin-worker.spec.js` | Cloudflare-Worker-API (Auth, CORS, DI OAuth2 Refresh, Legacy-OAuth1, Update-in-Place `PUT`, `includeCardio=1`), Session-Abgleich, Gewichte nachtragen (`↓ alle`), Live-Reihenfolge/Supersätze, Backup-Token-Redaktion und `APP_VERSION`-Anzeige |
| `tests/training-live-edit.spec.js` | Live-Tauschen (Session & Plan), Hinzufügen/Entfernen, Sätze anpassen, Mobile-Eingabe-Stabilität (Firefox-Android-Regression, 320px-Layout, Touch-Checkbox) |
| `tests/garmin-codec.spec.js` | Protobuf- und COBS-Kodierung für das Garmin-Multi-Link-Protokoll |
| `tests/garmin-ble.spec.js` & `tests/garmin-ble-ui.spec.js` | Serialisierte BLE-Übertragung gegen Mock-Uhr und App-UI |

## Daten und Privatsphäre

Alle Trainings-, Gewichts- und Ernährungsdaten bleiben im lokalen Browser-Speicher (`localStorage`). Externe Anfragen sendet die App nur bei aktiver Barcode-Suche (OpenFoodFacts) sowie optional an deinen selbst gehosteten Cloudflare Worker. Das optionale Feedback-Formular ist standardmäßig ohne externen Versanddienst konfiguriert (`FEEDBACK_CONFIG.accessKey = ""`).
