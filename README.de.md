# SFTP Commander für Orca

[English](./README.md) · **Deutsch** · [Español](./README.es.md) · [Português (Brasil)](./README.pt-BR.md)

**Lokale und entfernte Dateien nebeneinander in Orca.** SFTP Commander ist ein zweispaltiger Dateimanager für deine SSH-Hosts und Remote Orca Server: Dateien ansehen, kopieren, abgleichen und bearbeiten und Logs verfolgen, ohne die IDE zu verlassen.

**[Aus dem Orca-Plugin-Verzeichnis installieren](https://orca.dev/plugins/iret77/sftp-commander)** · [Changelog](./CHANGELOG.md)

![SFTP Commander](./assets/cover.png)

Basiert auf **[SFTP Bridge](https://github.com/hygorfragas/sftp-bridge) von [Hygor Fragas](https://github.com/hygorfragas)** — danke, Hygor, für die Grundlage. Mehr unter [Danksagung](#danksagung).

## Auf einen Blick

| **Ordnerabgleich mit Vorschau**, bevor etwas übertragen wird | **Konflikte vergleichen**, bevor etwas überschrieben wird |
| --- | --- |
| ![Ordnerabgleich mit Vorschau, bevor etwas übertragen wird](./assets/screenshot-sync.png) | ![Konflikte vergleichen, bevor etwas überschrieben wird](./assets/screenshot-conflict.png) |
| **Entfernte Dateien an einen Agenten geben** | **Logs live verfolgen**, mit Filter |
| ![Entfernte Dateien an einen Agenten geben](./assets/screenshot-agent.png) | ![Logs live verfolgen, mit Filter](./assets/screenshot-log.png) |
| **Direkt von Server zu Server kopieren** | **Übertragungen steuern:** pausieren, fortsetzen, umsortieren |
| ![Direkt von Server zu Server kopieren](./assets/screenshot-servers.png) | ![Übertragungen steuern: pausieren, fortsetzen, umsortieren](./assets/screenshot.png) |

## Installation

1. Öffne [SFTP Commander im Plugin-Verzeichnis](https://orca.dev/plugins/iret77/sftp-commander) und wähle **Open in Orca**, dann **Install**.
2. Öffne **SFTP Commander** in der rechten Seitenleiste von Orca. Deine Orca-Hosts und die Hosts aus `~/.ssh/config` stehen schon in der Liste.

Benötigt Orca 1.4.248 oder neuer. Das Plugin läuft mit vollem Zugriff, weil es SSH-Verbindungen öffnet und deine Dateien liest und schreibt; Orca fragt vor der Installation nach.

## Verbindungen

Eine Liste für alle deine Hosts:

- **SSH-Hosts** aus Orca (`orca host list`) und aus `~/.ssh/config` (übernimmt `ProxyJump`, `IdentityFile`, `ssh-agent` und VPN-Routen)
- **Remote Orca Server** (`ssh-tunnel` wird automatisch verknüpft, dazu Server, die über eine VPN-IP gekoppelt sind, mit automatischer Erkennung und Verknüpfung per Klick)
- **Manuelle SSH-Verbindungen** (privater Schlüssel oder Benutzer/Passwort, gespeichert im verschlüsselten Schlüsselbund des Betriebssystems über `secrets:own`)

## Warum SFTP Commander

SFTP Commander ist aus SFTP Bridge entstanden und heute ein eigenständiges, aktiv gepflegtes Projekt. Das bekommst du:

- **Geprüfte Hosts:** SSH-Host-Schlüssel werden gegen deine `known_hosts` geprüft, unter Beachtung von `StrictHostKeyChecking`, `HostKeyAlias`, `UserKnownHostsFile` und Aliassen aus `~/.ssh/config`, bevor ein Passwort gesendet wird.
- **Kein stiller Datenverlust:** Umbenennen, neue Dateien, Backups, Entpacken und Komprimieren ersetzen vorhandene Dateien nicht ohne Rückfrage, und Downloads können nicht außerhalb ihres Zielordners schreiben.
- **Eine verlässliche Warteschlange:** Pausieren, Fortsetzen und Abbrechen funktionieren ohne beschädigte oder mit Nullen gefüllte Dateien; ein abgebrochener Remote-Job beendet seinen Befehl auf dem Server.
- **Deine Sprache:** Deutsch, English, Español und Português (Brasil), passend zur Sprache der Orca-Oberfläche.

## Funktionen

**Commander-Bedienung.** Ab 520 px sind beide Fenster sichtbar, sofern du keine Tabs gewählt hast. In der Dateiliste bewegst du den Cursor mit ↑/↓, markierst mit der Leertaste, wechselst mit Tab das Fenster und gehst mit der Rücktaste einen Ordner höher. Tippen filtert, ↓ führt zurück in die Liste. Über die Pfadsegmente und den Verlauf wechselst du den Ordner.

Drücke in der Dateiliste erst `/`, dann **A** (Ansehen), **B** (Bearbeiten), **K** (Kopieren), **V** (Verschieben), **N** (Neuer Ordner) oder **L** (Löschen). Escape bricht ab. Die Leiste zeigt die Kürzel deiner Sprache.

Alle Befehle sind anklickbar. Kopieren, Verschieben und Löschen gelten für die sichtbaren Markierungen, sonst für den Eintrag am Cursor. Ein Doppelklick überträgt keine Datei. Verschieben setzt ein freies Ziel voraus und lehnt symbolische Links ab. Jeder Eintrag wird kopiert und bytegenau verglichen, bevor die Originale entfernt werden. Bei einem Abbruch können Dateien in beiden Ordnern liegen.

- **Folgt deinem Orca-Workspace:** Wechselst du in Orca den Workspace, springt das Panel auf dessen Host und Ordner: ein lokaler Workspace ins linke Fenster, ein Workspace auf einem SSH-Host oder Remote Orca Server ins rechte. Der Workspace-Button (Branch-Symbol) neben Home öffnet jederzeit den Ordner des fokussierten Workspace in diesem Fenster und wechselt dafür bei Bedarf auf dessen Host; in seinem Pfeilmenü schaltet „Bei Workspace-Wechsel automatisch öffnen“ das Mitspringen pro Fenster ein oder aus.
- **Lesezeichen pro Host:** Der Stern im Kopf jedes Fensters zeigt den Ordner des aktiven Workspace, deine Lesezeichen für diesen Host und deine gemerkten Abgleiche; „Ordner merken“ steht auch im Kontextmenü.
- **Ordner abgleichen mit Vorschau:** „Ordner abgleichen“ vergleicht die Ordner beider Fenster nach Größe und Änderungsdatum und zeigt, was neu, geändert oder nur auf dem Ziel ist, bevor etwas übertragen wird. Kopien behalten das Änderungsdatum der Quelle, und was sich nach der Vorschau geändert hat, wird weder überschrieben noch gelöscht. Übertragen wird über die normale Warteschlange; Dateien, die nur auf dem Ziel liegen, werden erst gelöscht, wenn du das einschaltest. Abgleiche lassen sich merken und aus den Lesezeichen erneut starten.
- **Terminal hier öffnen:** öffnet ein Terminal im aktiven Orca-Workspace, per SSH direkt im angezeigten Ordner.
- **An Agent übergeben:** startet einen Orca-Agenten im aktiven Workspace mit einem Auftrag zu einer Datei, mit ihren letzten Zeilen im Auftrag, der ganzen Datei als private lokale Kopie außerhalb des Workspace oder nur mit Host und Pfad. Für einen Agenten auf einem Remote Orca Server kommen die letzten Zeilen dort in eine private Datei, nicht in den Auftrag.
- **Lokal ⇄ Remote und Remote A ⇄ Remote B (mehrere Sitzungen):**
  - Startet standardmäßig als **`Lokal × Remote`**; über die Kopfzeile eines Fensters (`LOKAL ⌄` oder `REMOTE ⌄`) wechselst du dessen Quelle auf einen anderen Server und überträgst Dateien direkt **zwischen zwei Remote-Servern** (SSH, Remote Orca Server über VPN/Tunnel oder manuell, in beide Richtungen).
  - Übertragungen **Remote ⇄ Remote** laufen direkt im Speicher (Blöcke zu 64 KB), ohne temporäre Dateien auf der lokalen Platte, und behalten **byte-genaues Pausieren/Fortsetzen**, **visuellen Diff** und **`.bak`-Backup**.
- **Automatischer Abgleich mit Orca + Verbindungsverwaltung:**
  - Hosts und Remote Orca Server, die in Orca schon verbunden sind, stehen in SFTP Commander sofort bereit (🟢), mit Abgleich im Hintergrund (erkennt neue Hosts, verbindet neu und trennt automatisch).
  - Eigene **Verwaltung für SFTP-Verbindungen und Hosts (`🖥️`)** und **Schnellzugriff (`⚡` / Statusleiste)** mit fest angehefteter Kopfleiste, Live-Status (🟢 verbunden · 🟡 verbindet neu · 🔴 getrennt) und `Links`/`Rechts`-Anzeige der benutzten Hosts.
- **Anpassungsfähiges Layout (Tabs ↔ Menü ↔ Geteilt):**
  - **Geteilte Ansicht (`>= 520px`, wie Electerm):** Fenster nebeneinander mit verschiebbarem Trenner, **synchrone Navigation (`🔗 Sync`)**, Ziehen und Ablegen zwischen den Fenstern, **direkt aus dem macOS-Finder ziehen** zum Hochladen, und eine einzeilige Übertragungsleiste mit Gesamtfortschritt, die sich zur vollständigen Liste aufklappen lässt (bei einem Fehler klappt sie von selbst auf).
  - **Tab-Ansicht (`< 520px` oder von Hand):** `Lokal` | `Remote` | `Übertragungen` mit dynamischem Status-Zähler; unter `370px` werden die Tabs zu einem kompakten Auswahlmenü.
- **Sitzung bleibt erhalten:** merkt sich Host und Ordner jedes Fensters (zwei Fenster auf demselben Host behalten jeweils ihren eigenen), Layout, Trenner und `Sync`-Zustand, wenn du das Panel verlässt und zurückkommst.
- **Größtmöglicher Schutz vor Überschreiben:** automatische Konflikterkennung bei Uploads, Downloads und Remote-zu-Remote-Übertragungen, wobei der **Zielserver deutlich hervorgehoben** wird (auch bei identischen Pfaden), **zeilenweiser visueller Diff**, und die Optionen **Vor dem Ersetzen ein `.bak`-Backup anlegen**, **Umbenennen und beide behalten** oder **Konflikte überspringen**.
- **Vollständige Übertragungswarteschlange:** Pausieren, Starten/Fortsetzen ab dem genauen Byte (`.orca-sftp.part`), Stoppen/Abbrechen, Priorität (hoch, normal, niedrig), Umsortieren (ganz nach oben, hoch, runter), Geschwindigkeit, Restzeit und ein Eintrag in Orcas Statusleiste. SFTP meldet Dateizeiten nur in ganzen Sekunden: Ersetzt ein anderes Programm eine Datei auf einem Server während einer Übertragung oder Pause durch eine mit gleicher Größe und Zeit, lässt sich das nicht erkennen.
- **Rekursive Suche in Unterordnern:** findet Dateien in tiefen Verzeichnissen lokal und remote (`find`) und öffnet sie direkt im Editor oder in der Vorschau.
- **Live-Logansicht (`tail -f`):** verfolgt Remote- oder lokale Logs, während sie geschrieben werden, mit Echtzeitfilter, Scroll-Pause und Zeilenumbruch.
- **Schnell-Editor + Vorschau für Markdown und Bilder:** bearbeite `.md`, `.txt`, `.srt`, `.json`, `.yml`, `.env` und Code direkt im Panel (`⌘S` / `⌘F`), wechsle bei Markdown zwischen **Bearbeiten ↔ Vorschau** und zeige Bilder (`.png`, `.jpg`, `.svg`, `.webp`, `.gif`) mit Zoom an, ohne sie herunterzuladen.
- **Kontextmenü (Rechtsklick):** Upload/Download (normal oder mit Priorität), Bearbeiten, Bild anzeigen, `tail -f`, Komprimieren (`.zip` / `.tar.gz` auf dem Server oder lokal), Entpacken (`.zip`, `.tar.gz`, `.tgz`, `.tar`, `.tar.bz2`, `.tar.xz`, `.gz`, `.7z`, `.rar`; Komprimieren und Entpacken laufen ohne Zeitlimit und lassen sich abbrechen), neuer Ordner, neue Datei, Umbenennen, Pfad kopieren, `chmod` und Löschen mit Bestätigung.
- **Sprachen:** Panel, Meldungen und Benachrichtigungen folgen der Sprache der Orca-Oberfläche — Deutsch, English, Español und Português (Brasil); jede andere Sprache fällt auf Englisch zurück. Namen von Befehlen und Einstellungen in Orcas Einstellungen bleiben englisch, weil Orca Plugin-Manifeste nicht übersetzt.

## Steuerung durch Agenten (lokale CLI)

Agenten auf dem Computer, auf dem Orca Desktop läuft, können mit `scripts/sftp-commander-ctl.mjs` eines oder beide Fenster auf einen Ordner setzen (reines Node.js ohne Abhängigkeiten; liegt im Plugin-Ordner):

```bash
node scripts/sftp-commander-ctl.mjs hosts --json        # exakte Host-IDs
node scripts/sftp-commander-ctl.mjs get --json          # wo die Fenster stehen
node scripts/sftp-commander-ctl.mjs set --left-host local --left ./build \
  --right-host "$HOST_ID" --right /var/www/app --open --json
```

- `--*-host` ist `local` oder eine exakte Host-ID aus `hosts`; ohne Angabe behält das Fenster seinen Host. Namen und Teil-IDs werden abgelehnt.
- Jeder Ordner muss existieren und ein Ordner sein; er wird auf seinen echten Pfad aufgelöst. Wird das Ziel eines Fensters abgelehnt, bewegt sich keines der beiden, und kein Fenster weicht je auf einen Home-Ordner aus.
- `--open` zeigt zusätzlich das Panel (`orca plugin open <publisher>.sftp-commander`; der Key wird in `orca plugin list` nachgeschlagen, oder `--plugin-key` angeben).
- Die CLI spricht mit dem Plugin über einen privaten Unix-Socket (`$XDG_RUNTIME_DIR/sftp-commander/control.sock`, sonst `~/.config/sftp-commander/control.sock`; Ordner `0700`, Socket `0600`; `SFTP_COMMANDER_SOCKET` setzt einen anderen Pfad; dessen Ordner muss dir gehören und den Modus `0700` haben). Es gibt keinen TCP-Port.
- Agenten auf einem anderen Host, etwa einem gekoppelten Orca-Server, erreichen diesen Socket nicht; die CLI meldet dort `no_control_socket`. Sie geben dir stattdessen einen Link:

## Links aus dem Chat eines Agenten

Ein Agent auf jedem Host, auf dem Orca chatten kann, auch auf einem gekoppelten Orca-Server, kann dir einen Link wie „Logs in SFTP Commander öffnen“ geben. Ein Klick, und SFTP Commander öffnet diesen Host und Ordner, die Dateien sind schon markiert. Der Link navigiert und markiert nur: Er kopiert, verschiebt und löscht nichts. Fehlt der Ordner oder eine Datei, bewegt sich kein Fenster, und der Tab nennt den Grund.

Agenten müssen das Format kennen. Jeder Rechner oder Server, auf dem deine Agenten laufen, braucht deshalb einmal die Anleitung:

- **In SFTP Commander:** Öffne die SFTP-Zentrale (⚡ oben im Panel), wähle „Agenten-Links“ und schalte sie für diesen Rechner oder einen verbundenen Host ein; ein Terminal ist nicht nötig. Wenn du eine Datei an einen Agenten übergibst, bietet der Dialog sie für dessen Host an. Die Anleitung kommt nach `~/.agents/skills` und in die Skill-Ordner der Agenten, die einen eigenen verwenden, etwa Claude Code. Eine Datei, die du dort geändert hast, wird nie überschrieben oder entfernt; unveränderte bleiben nach einem Plugin-Update aktuell.
- **Im Terminal** auf dem jeweiligen Host:

```bash
npx skills add iret77/sftp-commander -g
```

Die Anleitung ist eine einzige Datei, [`skills/sftp-commander-link/SKILL.md`](skills/sftp-commander-link/SKILL.md) (englisch); du kannst sie auch in die Anweisungen kopieren, die deine Agenten ohnehin lesen.

- Der Link zeigt auf eine kleine `.sftpcmd`-Datei auf dem Host des Agenten, die Orca in einem Tab mit SFTP Commander öffnet. Orca lässt kein Plugin einen Tab schließen; deshalb verwenden Agenten pro Chat immer dieselbe Datei: Es bleibt bei einem Tab, und ältere Links in diesem Chat zeigen den neuesten Ordner.
- Ein neuer Link öffnet seinen Ordner einmal, wenn du ihn anklickst oder sein Tab nach vorn kommt. Danach, und wenn du nur zum Workspace zurückkehrst, bleiben die Fenster, wo sie sind; „In SFTP Commander zeigen“ im Tab öffnet den Ordner.
- Nach einem Start von Orca, dem Neuladen seines Fensters oder einem Plugin-Update kann SFTP Commander einen Klick nicht von einem Tab unterscheiden, den Orca wiederhergestellt hat. In einem Workspace, der schon Links hatte, wartet der erste neue Link dann auf diesen Button; danach genügt wieder ein Klick. Dasselbe kann passieren, wenn du einen neuen Link innerhalb von zehn Sekunden anklickst, nachdem du seinen Tab verlassen hast.
- `sftpcommander://`-Links ignoriert Orca im Chat, deshalb braucht es eine Datei.

## Entwicklung und Prüfung

```bash
npm install
npm run build
npm run typecheck
orca plugin test . --json
orca plugin validate ./plugin --json
orca plugin inspect ./plugin --json
```

Die Übersetzungen liegen in `src/shared/i18n/locales/<locale>/`; Englisch (`en`) ist der Quellkatalog, und jede andere Sprache muss dieselben Schlüssel und Platzhalter definieren (geprüft vom Type-Checker und von `tests/i18n.test.ts`). Für eine neue Sprache den Ordner `en` kopieren, übersetzen und die Sprache in `src/shared/i18n/index.ts` eintragen.

## Danksagung

SFTP Commander begann als Fork von [SFTP Bridge](https://github.com/hygorfragas/sftp-bridge) von [Hygor Fragas](https://github.com/hygorfragas), veröffentlicht unter der MIT-Lizenz. Seine Arbeit ist die Grundlage dieses Plugins. Vielen Dank, dass er sie gebaut und als Open Source geteilt hat.

Die ersten Änderungen hier waren:
- Übersetzungen (English, Deutsch, Español, Português (Brasil));
- Sicherheitskorrekturen: Prüfung der Host-Schlüssel und Schutz davor, dass vom Server gelieferte Dateinamen außerhalb des Download-Ordners schreiben;
- Korrekturen gegen Datenverlust: Umbenennen, neue Datei, Backups, Speichern im Editor, Übertragungswarteschlange;
- Rückfrage, bevor Entpacken oder Komprimieren vorhandene Dateien überschreibt, und abbrechbare Archiv-Jobs;
- Beachtung deiner Host-Schlüssel- und Benutzereinstellungen aus `~/.ssh/config`.

Diese Änderungen gingen als Pull Requests ([#1–#11](https://github.com/hygorfragas/sftp-bridge/pulls?q=is%3Apr+is%3Amerged)) an das Original zurück und sind in [SFTP Bridge 0.4.0](https://github.com/hygorfragas/sftp-bridge/releases/tag/v0.4.0) enthalten. Seitdem entwickeln sich beide Projekte unabhängig voneinander. Commander-Bedienung, Workspace-Folgen, Lesezeichen und Ordnerabgleich kamen in SFTP Commander hinzu.

## Lizenz

MIT — siehe [LICENSE](./LICENSE). Ursprüngliches Werk © Hygor Fragas und die Mitwirkenden von SFTP Bridge.
