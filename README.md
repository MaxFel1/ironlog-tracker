# IRON.LOG

Eine schlanke Progressive Web App (PWA) zum Tracken von Krafttraining,
Körpergewicht und Ernährung. Läuft komplett offline, alle Daten werden
lokal im Browser gespeichert — optional ergänzt durch einen persönlichen
Cloudflare Worker (Free Tier) für direkten Zwei-Wege-Sync mit Garmin Connect
(z. B. mit einer **Forerunner 245 Music** aus **Firefox auf Android**).

## Hosting / Installation

Die App ist eine statische PWA. Baue und hoste das komplette Bundle:

1. `npm run build` ausführen.
2. Alle Dateien aus `dist/` auf einen statischen HTTPS-Host legen (z. B. GitHub Pages, Netlify oder Cloudflare Pages).
3. Die HTTPS-URL am Smartphone (Firefox / Chrome) öffnen und zum Startbildschirm hinzufügen.

`npm run dist:all` baut das Bundle und erzeugt zusätzlich `.FIT`-Workout-Dateien unter `dist/workouts/`.

> HTTPS ist erforderlich, damit Kamera-Zugriff und PWA-Installation funktionieren.

## Funktionen (Überblick)

- **Trainings-Tracking** mit Pausen-Timer, Supersätzen, Progressions-Hinweisen und Fortschritts-Diagrammen
- **Live-Bearbeitung im Training**: Übungen während der Einheit tauschen (inkl. 1-Tipp-Alternative aus dem Plan oder Katalog-Suche), neue Übungen hinzufügen, Übungen entfernen und Sätze (`+ Satz` / `− Satz`) dynamisch anpassen — wahlweise nur für heute oder dauerhaft im Plan
- **Garmin-Integration (Zwei-Wege-Sync)**:
  - **Empfohlen (Cloudflare Worker, Free Tier)**: Direkt aus **Heute** oder **Training** das aktuelle (auch live angepasste) Training an Garmin Connect senden und für heute einplanen (landet automatisch auf der Uhr) und abgeschlossene Krafttrainings inkl. Sätzen, Gewicht, Wdh., Dauer, Puls und Kalorien zurücksynchronisieren. Einrichtung siehe [`worker/README.md`](worker/README.md).
  - **Offline-Fallbacks**: `.FIT`-Workout-Export (USB `Garmin/NewFiles`), Connect-Workout-JSON, direkter Web-Bluetooth-Transfer (Chrome/Edge/Android) und manueller `.FIT`-Aktivitäts-Import. Checkliste in [`GARMIN-RELEASE-0.md`](GARMIN-RELEASE-0.md).
- Konfigurierbares Profil → automatische Kalorien-/Makro-Ziele & Kalorien-Cycling
- Ernährungs-Tracking inkl. Barcode-Scanner & Mahlzeiten-Gruppen
- Mehrere Trainingspläne, importier- und exportierbar, sowie JSON-/CSV-Backups

## Daten & Privatsphäre

Alle Eingaben (Training, Körpergewicht, Ernährung) bleiben lokal auf dem Gerät (`localStorage`). Ausgehende Aufrufe erfolgen nur bei Barcode-Suche (OpenFoodFacts) sowie optional an deinen eigenen Cloudflare Worker für den Garmin-Sync. Dein Garmin-Passwort wird nirgends gespeichert.

## Automatisierte Tests

Voraussetzungen: Node.js 20+ und Playwright Chromium.

```sh
npm install
npx playwright install chromium
npm run test:e2e
```

| Spec | Prüft |
| --- | --- |
| `tests/garmin-export.spec.js` | FIT-Export für jeden Plantag, große Workouts (>16 Definitionen), Supersatz-Wiederholungsblöcke, eigene Übungstitel, CLI-Parität |
| `tests/garmin-import.spec.js` | Import abgeschlossener `.FIT`-Kraftaktivitäten inkl. Zeitübungen, UTC-Datum, Fehlerbehandlung und Duplikaterkennung |
| `tests/garmin-roundtrip.spec.js` | Kompletter FIT-Umlauf (Export → Aktivität → Import → Historie) |
| `tests/garmin-connect.spec.js` | Connect-Workout-JSON für alle 4 Standard-Plantage (`UA`, `LA`, `UB`, `LB`), Supersätze, Gewichte und UI-Download |
| `tests/garmin-worker.spec.js` | Cloudflare-Worker-API (Auth, CORS, OAuth1→OAuth2 HMAC-SHA1, Push + Kalender-Planung, Activity-Sync) sowie vollständiger App-E2E-Umlauf |
| `tests/training-live-edit.spec.js` | Live-Tauschen (session-only & dauerhaft im Plan), Hinzufügen, Sätze anpassen und Export der angepassten Einheit |
| `tests/garmin-codec.spec.js` | Protobuf- und COBS-Kodierung |
| `tests/garmin-ble.spec.js` & `tests/garmin-ble-ui.spec.js` | BLE-Upload gegen Mock-Uhr und App-UI |
