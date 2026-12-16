# Mehrbenutzer: Login, Team, Rechte

Ziel: Eine Harnold-Instanz (z. B. harnold.kasoria.dev) mit mehreren echten Nutzern. Ergänzt den einzelnen `HARNOLD_TOKEN` um echte Konten.

## Grundsätze

- **Der Agent darf nie mehr als sein Nutzer.** Jeder Durchlauf läuft im Namen des Nutzers, der die Nachricht geschickt hat (bei Tasks/Channels/Postfächern: dem Besitzer der Einheit).
- Desktop-App ohne Server bleibt Einzelnutzer ohne Login (lokaler Owner).
- `HARNOLD_TOKEN` bleibt voller Zugang (Owner-Rechte) für Maschinen und Umzüge (z. B. Core lokal → Server).
- Ersteinrichtung: Gibt es noch keinen Nutzer, legt man mit dem Token das Owner-Konto an.

## Login

- E-Mail + Passwort (scrypt), Sitzung als httpOnly-, Secure-, SameSite=Lax-Cookie. Sitzungsliste mit Abmelden pro Gerät.
- 2FA per Authenticator-App (TOTP) + 10 Wiederherstellungscodes. Admin kann 2FA für alle erzwingen.
- Passkeys (WebAuthn): als zweiter Faktor oder als Login ohne Passwort.
- Schutz: Rate-Limit pro IP/Konto, Sperre nach Fehlversuchen, Audit-Log (Login, Rechteänderungen).
- Desktop-App mit Remote-Server: Login im Fenster, danach persönlicher Geräte-Token statt Cookie.
- Passwort vergessen: Admin erzeugt Reset-Link (kein Mailversand nötig).

## Nutzer & Einladungen

- Admin erzeugt Einladungslink (Gültigkeit wählbar, Standard in den Einstellungen, einmalig, mit vorab gesetzter Rolle/Projekten). Nutzer legt Namen, Passwort/Passkey an.
- Screen „Team“ bekommt zwei Bereiche: **Menschen** (neu) und **Agents** (wie bisher).

## Rollen & Rechte

Instanz-Rolle:

| Rolle | Darf |
|---|---|
| Owner | alles, inkl. Owner übertragen |
| Admin | Nutzer, Einladungen, Einstellungen, alle Ressourcen |
| Mitglied | nur was ihm freigegeben ist; eigene Quick Chats |

Freigaben pro Ressource (Projekt, Umgebung, Agent, Design System, Channel, Postfach, Task): **Ansehen / Nutzen / Verwalten**.

- Projekt: Ansehen = Sessions lesen (geteilte), Nutzen = chatten/Dateien ändern, Verwalten = Einstellungen, Freigaben, löschen.
- Umgebung: Nutzen = Projekte darin nutzen ihre Konten (Werte sieht nur Verwalten), Verwalten = Konten/MCP/Variablen ändern.
- Agent: Nutzen = mit ihm chatten / @erwähnen; mehrere Nutzer können denselben Agent nutzen. Verwalten = Prompt, Modell, Rechte.
- Gruppen (z. B. „Design“, „Kunde X“) als Freigabe-Ziel, damit nicht jeder einzeln gepflegt werden muss.
- Workspace-weite Dinge (Einstellungen, Workspace-MCP, Plugins, Workspace-Memory): nur Admin ändert, alle nutzen.

Sessions: privat beim Ersteller, teilbar mit dem Projekt-Team (lesen oder mitschreiben). Live-Events gehen nur an Nutzer, die die Ressource sehen dürfen.

## Agent folgt Nutzerrechten

1. **Harnold-Tools** (project_list, session_read, environment_*, mcp_server_*, team_*, …): ✅ gefiltert und geprüft mit den Rechten des Nutzers (`auth/tool-guard.ts`; unbekannte Tools nur für Admins).
2. **Umgebungs-Keys/MCP**: ✅ nur Umgebungen, die der Nutzer nutzen darf (Agent-Turns, Terminals, Git, Tasks, Channels, Mail).
3. **Shell & Dateien**: ✅ Landlock-Sandbox für Mitglieder (siehe Phase 3).

## Phasen

1. ✅ **Login & Nutzer**: Nutzer-Tabelle, Sitzungen, Passwort, TOTP, Passkeys, Einladungslinks, Migration vom Token, Desktop-Login. Rollen Owner/Admin/Mitglied.
2. ✅ **Rechte**: Freigaben + Gruppen, Prüfung in allen API-Routen (≈180) und WebSocket-Events, Sessions privat/teilbar, Agent-Zuweisung, Harnold-Tools nach Nutzerrechten, Audit-Log.
   - Stufen Ansehen / Nutzen / Verwalten je Projekt, Umgebung, Agent, Design System, Channel, Postfach, Task; Ersteller verwaltet. Owner/Admins verwalten alles, private Sessions anderer bleiben privat.
   - Routen: Default-deny-Tabelle in `auth/policy.ts` (Route ohne Regel = nur Admin), Body-Prüfungen in `index.ts`; Listen tragen `access`, Umgebungswerte nur mit Verwalten.
   - Sessions: standardmäßig privat, teilbar „Projekt-Team liest/schreibt mit“; Task-/Postfach-Sessions folgen der Einheit.
   - Agent handelt für den Absender (`agentActors`), Tasks/Channels/Mail für den Ersteller der Einheit; vom Agent angelegte Ressourcen gehören dem Nutzer.
   - WebSocket-Events gefiltert (`auth/event-filter.ts`), Audit-Log ein Jahr (Team → Protokoll), Einladungen mit Freigaben und Gruppen vorbelegt.
3. ✅ **Sandbox**: Shell/Dateien der Agents auf freigegebene Ordner begrenzen (`sandbox.ts`, `sandbox/landlock-exec.py`).
   - Technik: Linux Landlock (Kernel ≥ 5.13, ohne Root, läuft im Docker-Container; bubblewrap scheitert dort an gesperrten User-Namespaces). Ein Python-Helfer setzt die Regeln und startet dann das Programm; alle Kindprozesse erben sie. Ohne Landlock: Mitglieder können keine Agents/Terminals/Git nutzen (fail closed).
   - Gilt für Mitglieder (Owner/Admins ohne Sandbox), schaltbar unter Team → Sandbox (Standard an, Änderung im Protokoll).
   - Sichtbar: Projektordner, Worktree, Kontext-Ordner der Memory-Ebenen (lesen/schreiben); Workspace-/Umgebungs-Memory und Design Systems mit Freigabe (nur lesen); System und Tools (nur lesen); eigenes Home + TMPDIR unter `data/sandbox/users/<id>`. Nicht: Harnolds Daten, andere Projekte, `/tmp`, das Home des Servers.
   - Kein Signal/ptrace auf Prozesse außerhalb (also nicht auf Harnold, `/proc/<pid>/environ` gesperrt), `sudo` wirkungslos (no_new_privs), Docker-Ports (2375/2376, DOCKER_HOST) gesperrt.
   - Env: Harnolds eigene Variablen (Token, Updater, Docker …) fallen weg; Umgebungs-Variablen und Zugangsdaten bleiben. Git-Identität = Konto des Mitglieds, wenn die Umgebung keine setzt.
   - Claude Code: eigener Config-Ordner je Mitglied (Transkripte anderer unsichtbar), Login als kurzlebiges Access-Token (`CLAUDE_CODE_OAUTH_TOKEN`, nie das Refresh-Token; läuft es ab, frischt das Konto es mit einer Mini-Anfrage auf). Transkripte wandern beim Fortsetzen zwischen Config-Ordnern (geteilte Sessions). Codex: eigenes CODEX_HOME mit Kopie des Logins. Harnold-Agent: Shell und MCP-Server in der Sandbox, Datei-Tools prüfen die Pfade (inkl. Symlinks).
   - Git, das Harnold selbst ausführt, läuft mit Konten immer in einer Sandbox auf das Projekt (Hooks/Repo-Config können Code ausführen) – für Admins mit lesbaren Git-Zugangsdaten.
   - Grenzen: Admin-Agents laufen ohne Sandbox und führen in geteilten Projekten auch von Mitgliedern geschriebenen Code aus (npm-Skripte, Hooks). Das Access-Token des Claude-Kontos ist im Agent sichtbar (wie ein API-Key). Netzwerk sonst offen.
