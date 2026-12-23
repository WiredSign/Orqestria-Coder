# Orqestria glossary (en · hu · de)

Every user-facing text exists in English, Hungarian and German. This page fixes the shared terms and
the voice so the three languages read as one product. When a term is missing, add it here in the
same change that first uses it.

## Voice

- **English** is the source. Keep it exactly as the UI says it today; tests and screenshots assert it.
- **Hungarian** addresses the reader informally (*te*): "Húzd ide…", "Törlöd ezt a munkaelemet?".
  Buttons are nouns ("Mentés", "Törlés") or short phrases ("Igen, törlés"). Common English developer
  jargon stays English and takes Hungarian suffixes as spoken: commitok, branchek, worktree, review.
- **German** addresses the reader informally (*du*): "Zieh es hierher…", "Möchtest du … löschen?".
  Buttons are infinitives ("Speichern", "Löschen"), progress ends with an ellipsis
  ("Wird gespeichert…"). Nouns are capitalised; compounds are hyphenated after an English word
  ("Skill-Bibliothek", "MCP-Server").
- **Quotes:** en “…”, hu „…”, de „…“. **Ellipsis:** the single character `…` in all three.
- **Placeholders** stay exactly as in English (`{title}`, `{count}`). Hungarian cannot put a case
  ending on a placeholder (`{column}-ba`), so phrase around it with a colon: "áthelyezve ide: {column}".
- **Counts:** English and German need plural variants (`1 skill` / `2 skills`); Hungarian keeps the
  noun singular after a number ("3 skill"), so the Hungarian entry is a plain string.
- **Never translate:** names of agents, projects, people, CLIs and products (Claude Code, Codex,
  Antigravity, Sentry, GitHub, Git, Orqestria, MCP), file names, commands, keyboard keys, code.

## Places in the app

| en | hu | de |
|---|---|---|
| Agent Hub | Ügynökközpont | Agenten-Hub |
| Task Manager | Feladatkezelő | Aufgabenverwaltung |
| Recurring tasks | Ismétlődő feladatok | Wiederkehrende Aufgaben |
| Recurrence | Ismétlődés | Wiederholung |
| Roadmap | Roadmap | Roadmap |
| Board | Tábla | Board |
| Archive | Archívum | Archiv |
| Version Control | Verziókövetés | Versionsverwaltung |
| Knowledge Base | Tudásbázis | Wissensdatenbank |
| Active Agents & Skills | Aktív Agentek és skillek | Aktive Agenten & Skills |
| Skill library | Skill-könyvtár | Skill-Bibliothek |
| Extension catalog | Bővítménykatalógus | Erweiterungskatalog |
| Shared library | Közös könyvtár | Gemeinsame Bibliothek |
| Installed · Partly installed · Not checked | Telepítve · Részben telepítve · Nincs ellenőrizve | Installiert · Teilweise installiert · Nicht geprüft |
| Integrations | Integrációk | Integrationen |
| Dashboard | Irányítópult | Dashboard |
| AI team | AI-csapat | KI-Team |
| System | Rendszer | System |
| Remote Control | Távoli vezérlés | Fernsteuerung |
| End-to-end encrypted | Végpontok között titkosítva | Ende-zu-Ende-verschlüsselt |
| Settings | Beállítások | Einstellungen |
| File hosting | Fájltárhely | Datei-Hosting |
| API token | API-token | API-Token |
| connection token | kapcsolódási token | Verbindungstoken |
| External agents | Külső ügynökök | Externe Agenten |
| Supabase backend | Supabase háttérszolgáltatás | Supabase-Backend |
| Supabase project reference | Supabase-projektazonosító | Supabase-Projektreferenz |
| Cloudflare permissions | Cloudflare-jogosultságok | Cloudflare-Berechtigungen |
| Database connection (DSN) | Adatbázis-kapcsolat (DSN) | Datenbankverbindung (DSN) |
| Read-only development database | Fejlesztői adatbázis, csak olvasás | Entwicklungsdatenbank, nur Lesen |
| Team workspace | Közös munkatér | Team-Arbeitsbereich |
| Bitbucket workspace | Bitbucket-munkaterület | Bitbucket-Workspace |
| Website folder | Weboldal mappája | Website-Ordner |
| Server fingerprint | Szerver ujjlenyomata | Server-Fingerabdruck |
| Main (menu group) | Főmenü | Hauptmenü |
| Project | Projekt | Projekt |
| Project foundation | Projektalap | Projektgrundlage |
| Project planning pack | Projekttervezési csomag | Projektplanungspaket |
| Technology starter | Technológiai indítósablon | Technologievorlage |
| Proposed initial tasks | Javasolt induló feladatok | Vorgeschlagene erste Aufgaben |

## Work

| en | hu | de |
|---|---|---|
| work item | munkaelem | Arbeitselement |
| task | feladat | Aufgabe |
| subtask | részfeladat | Unteraufgabe |
| epic · bug · spike | epik · hiba · spike | Epic · Bug · Spike |
| Backlog | Backlog | Backlog |
| Ready | Indítható | Bereit |
| Running | Folyamatban | Läuft |
| Validating | Ellenőrzés | Validierung |
| Done | Kész | Erledigt |
| Blocked | Elakadt | Blockiert |
| Waiting for approval | Jóváhagyásra vár | Wartet auf Freigabe |
| Paused | Szüneteltetve | Pausiert |
| Failed | Sikertelen | Fehlgeschlagen |
| Cancelled | Megszakítva | Abgebrochen |
| Review · Deploy | Review · Deploy | Review · Deploy |
| priority: Low · Medium · High · Urgent | Alacsony · Közepes · Magas · Sürgős | Niedrig · Mittel · Hoch · Dringend |
| run (an agent's run) | futás | Lauf |
| phase | fázis | Phase |
| attempt | próbálkozás | Versuch |
| lead | felelős | Verantwortlich |
| Project lead | Projektfelelős | Projektverantwortung |
| Project run | Projektfuttatás | Projektdurchlauf |
| Project mandate | Tartós megbízás | Dauerhafter Projektauftrag |
| allowance (a step the owner allowed in advance) | előre engedélyezett lépés | Erlaubnis |
| Full autonomy (Autonomous with every allowance) | Teljes autonómia | Volle Autonomie |
| work mode (the Hub composer): Full team · Quick feature | munkamód: Teljes csapat · Gyors funkcionális | Arbeitsmodus: Ganzes Team · Schnelle Funktion |
| reviewer | reviewer | Reviewer |
| reviewer mode (verifies · challenges · ideates) | ellenőriz · megkérdőjelez · ötletel | prüft · hinterfragt · gibt Ideen |
| weight (light · normal · heavy) | súly (könnyű · normál · nehéz) | Gewicht (leicht · normal · schwer) |
| writer (the team member who keeps the docs) | író | Autor |
| kind of work (an agent's role kind: planner · developer · reviewer…) | munkatípus | Arbeitsart |
| approve · approval | jóváhagy · jóváhagyás | freigeben · Freigabe |
| changes requested | módosítás kérve | Änderungen angefordert |
| verdict | döntés | Urteil |
| finding (review or consistency check) | megállapítás | Befund |
| known limit (of a project's environment: what this computer or the project's access cannot do) | ismert korlát | bekannte Grenze |
| artifact | artefaktum | Artefakt |
| phase: planning · design · implementation · testing · review · fix plan · fix · merge resolution | tervezés · design · megvalósítás · tesztelés · review · javítási terv · javítás · merge-ütközések feloldása | Planung · Design · Umsetzung · Tests · Review · Korrekturplan · Korrektur · Merge-Konfliktlösung |
| approval gates | jóváhagyási pontok | Freigabepunkte |
| specification · acceptance criteria | specifikáció · elfogadási kritériumok | Spezifikation · Akzeptanzkriterien |
| Design critique | Felülettervek értékelése | Designbewertung |
| Design handoff | Tervátadás fejlesztőknek | Designübergabe |
| Game systems & GDD production | Játékrendszerek és GDD tervezés | Spielsysteme & GDD-Konzeption |
| Game architecture & Control Manifest | Játékarchitektúra és vezérlési jegyzék | Spielarchitektur & Kontrollmanifest |
| Game Art Bible & HUD/UX direction | Játék látványbiblia és HUD/UX irányzat | Spiel-Art-Bibel & HUD/UX-Konzeption |
| Game QA, Run-and-Observe & anti-tamper | Játék QA, vizuális futásellenőrzés és csalásvédelem | Spiel-QA, Laufzeitbeobachtung & Manipulationsschutz |
| Game release, certification & live-ops | Játékkiadás, platformtanúsítás és élő üzemeltetés | Spielveröffentlichung, Zertifizierung & Live-Betrieb |
| Anti-slop UI craftsmanship | Sablonmentes UI-igényesség (Anti-slop) | Klischeefreie UI-Qualität (Anti-slop) |
| Scroll-Craft landing pages & homepages | Scroll-Craft landing oldalak és főoldalak | Scroll-Craft Landingpages & Startseiten |
| revision round · fix round (tests) | javítási kör | Überarbeitungsrunde · Korrekturrunde |
| agent runs budget | futási keret | Budget (Agentenläufe) |
| task settings (Agent Hub) | feladatbeállítások | Aufgabeneinstellungen |
| hand-off (the card that closes a finished Agent Hub task) · Ready for you (its label) | átadás · Átadás | Übergabe · Übergabe |
| try out · try-out (the Preview phase running the app) | kipróbál · kipróbálás | ausprobieren · Ausprobieren |
| assignee · reporter | megbízott · bejelentő | zugewiesen · Autor |
| comment | hozzászólás | Kommentar |
| change request | módosítási kérés | Änderungsanfrage |

## Workflows

| en | hu | de |
|---|---|---|
| workflow | munkafolyamat | Ablauf |
| built-in workflow · default workflow | beépített munkafolyamat · alapértelmezett munkafolyamat | integrierter Ablauf · Standardablauf |
| built-in workflow names: Full workflow · Small task · Bug fix · Spike · Epic planning | Teljes munkafolyamat · Kis feladat · Hibajavítás · Spike · Epik tervezése | Vollständiger Ablauf · Kleine Aufgabe · Bugfix · Spike · Epic-Planung |
| step · step type | lépés · lépéstípus | Schritt · Schritttyp |
| automatic step | automatikus lépés | automatischer Schritt |
| Start · Done (the fixed ends) | Start · Kész | Start · Erledigt |
| Auto (the rules pick the lead) | Automatikus | Automatisch |
| reviewer count | reviewerek száma | Reviewer-Anzahl |
| revision rounds | átdolgozási körök | Überarbeitungsrunden |
| fix attempts | javítási próbálkozások | Korrekturversuche |
| budget (agent runs per run) | keret (ügynökfutás) | Budget (Agentenläufe) |
| metric loop (keeps a change only when a measured number improves) | mérőszámos ciklus | Messschleife |
| instructions (of a step) | utasítások | Anweisungen |
| model level: light · balanced · strong | modellszint: könnyű · kiegyensúlyozott · erős | Modellstufe: leicht · ausgewogen · stark |
| canvas (where a workflow is drawn) | vászon | Arbeitsfläche |
| kinds of steps: Document · Code change · Check · Plan · Knowledge | Dokumentum · Kódmódosítás · Ellenőrzés · Terv · Tudás | Dokument · Codeänderung · Prüfung · Plan · Wissen |
| Knowledge steps: Knowledge review · Knowledge update | Tudáslépések: Tudásellenőrzés · Tudásfrissítés | Wissensschritte: Wissensprüfung · Wissensaktualisierung |
| hand on (the review's documents to later steps) | továbbadás · továbbad | weitergeben |
| Board setting | táblabeállítás | Board-Einstellung |

## Agents and runtime

| en | hu | de |
|---|---|---|
| agent | ügynök | Agent |
| AI agent | AI-ügynök | KI-Agent |
| turn on in this project · on in this project (an agent or a skill) | bekapcsolás ebben a projektben · bekapcsolva ebben a projektben | in diesem Projekt aktivieren · in diesem Projekt aktiv |
| secure isolation (the operating-system sandbox agents run in) | biztonságos elkülönítés | sichere Isolation |
| persona · primary objective | persona · fő cél | Persona · Hauptziel |
| CLI (Claude Code, Codex, Antigravity) | CLI | CLI |
| agent programs (the CLIs, where a person reads about keeping them up to date) | ügynökprogramok | Agentenprogramme |
| model · fallback model | modell · tartalékmodell | Modell · Ersatzmodell |
| fallback CLI (a CLI the agent continues on when its first one is missing, signed out or out of quota) | tartalék CLI | Ersatz-CLI |
| (latest) (after a model family that follows new versions by itself: "Opus (latest)") | (legújabb) | (neueste) |
| effort (reasoning effort level) | gondolkodási szint | Aufwand · Aufwandsstufe |
| held (CLI on hold) · degraded | visszatartva · akadozik | zurückgehalten · beeinträchtigt |
| signed in (a CLI's account) · not signed in | bejelentkezve · nincs bejelentkezve | angemeldet · nicht angemeldet |
| provider (a CLI the runs wait for) | szolgáltató | Anbieter |
| quota · usage window | kvóta · használati ablak | Kontingent · Nutzungsfenster |
| frugal mode (a CLI on a small plan or a fast-burning quota saves its strong model) · plan (a CLI subscription: Pro, Plus) | takarékos mód · előfizetés | Sparmodus · Abo |
| runtime | futtatókörnyezet | Laufzeit |
| confine (a CLI to its folder) | elszigetel | abschotten |
| sandbox (the OS-level confinement a CLI runs in) | sandbox | Sandbox |
| PC (the setup assistant's word on Windows; a Mac says "Mac", other systems "computer") | PC | PC |
| Linux distribution (the Windows app's own Linux, a WSL distribution) | Linux-disztribúció | Linux-Distribution |
| window (the console window the assistant opens on Windows; "Terminal" on a Mac) | ablak | Fenster |
| drive (a Windows drive such as C:\; the folder picker's list of them) | meghajtó | Laufwerk |
| live updates | élő frissítés | Live-Updates |
| update (a new version of Orqestria) | frissítés | Update |
| licence (the right to use the shipped Orqestria) | licenc | Lizenz |
| licence key | licenckulcs | Lizenzschlüssel |
| manage subscription | előfizetés kezelése | Abo verwalten |
| activation code | aktiváló kód | Aktivierungscode |
| free community edition (Solo, nothing paid is active) | ingyenes közösségi verzió | kostenlose Community-Version |
| plans (Solo, Remote, Team) | csomagok | Tarife |
| updates included until (a perpetual licence) | frissítések eddig | Updates bis |
| perpetual licence | örökös licenc | unbefristete Lizenz |
| backup | biztonsági mentés | Backup |
| integrity | integritás | Integrität |
| load (machine) | terhelés | Auslastung |
| provider (of a CLI's models) | szolgáltató | Anbieter |
| notification (macOS) · Notification Center · notification settings | értesítés · Értesítési központ · értesítési beállítások | Mitteilung · Mitteilungszentrale · Mitteilungseinstellungen |
| notifications (the bell in the header and its page) · unread · mark as read | értesítések · olvasatlan · olvasottnak jelöl | Mitteilungen · ungelesen · als gelesen markieren |
| events (a run of task notes in the chat, under one header) | események | Ereignisse |
| Script Editor (the macOS app, by the name macOS shows) | Szkriptszerkesztő | Skripteditor |
| Allow (the button on macOS's permission request) | Engedélyezés | Erlauben |

## Agent browser

| en | hu | de |
|---|---|---|
| browser (the Orqestria browser agents drive) | böngésző (az Orqestria-böngésző) | Browser (der Orqestria-Browser) |
| browser preview | böngésző-előnézet | Browser-Vorschau |
| overlay cursor (the agent's cursor on the page) | ügynökkurzor | Agenten-Cursor |
| hand over (to the person) | átad (neked) | übergeben (dir) |
| paid step | fizetős lépés | kostenpflichtiger Schritt |
| stored password | mentett jelszó | gespeichertes Passwort |
| stored sign-in (site, user name, password, authenticator key) | mentett bejelentkezés | gespeicherte Anmeldung |
| authenticator key (two-factor) | hitelesítő kulcs (kétlépcsős) | Authenticator-Schlüssel (Zwei-Faktor) |
| test sign-in (made for one start of the app, for checks) | próbabelépés | Testanmeldung |
| project key | projektkulcs | Projektschlüssel |

## Code and knowledge

| en | hu | de |
|---|---|---|
| repository | repó | Repository |
| line of code | kódsor | Codezeile |
| worktree · branch · commit · merge · push · pull | worktree · branch · commit · merge · push · pull | Worktree · Branch · Commit · Merge · Push · Pull |
| commit message | commitüzenet | Commit-Nachricht |
| uncommitted (changes) | nem commitolt (módosítások) | nicht committet (Änderungen) |
| development (a work item's commits, Git page) | fejlesztés | Entwicklung |
| development log (the Knowledge Base document of an integrated development) | fejlesztési napló | Entwicklungsprotokoll |
| Project overview (the Knowledge Base document a repository scan writes) | Projekt-áttekintés | Projektüberblick |
| Project brief (the project's goal, written by the person) | Projektleírás | Projektbeschreibung |
| token | token | Token |
| project folder (the person's own copy of the repository; texts for people say this, not "checkout") | projektmappa | Projektordner |
| checkout (the same copy, in Git's words: only where a text names a Git operation) | checkout | Checkout |
| untracked (a file Git does not track yet) | nem követett | nicht versioniert |
| checkpoint | mentési pont | Checkpoint |
| document | dokumentum | Dokument |
| Reference (knowledge document purpose) | Alapdokumentum | Referenz |
| Decision record | Döntési feljegyzés | Entscheidungsprotokoll |
| Observation (knowledge document purpose) | Tapasztalat | Beobachtung |
| Development history | Fejlesztési előzmény | Entwicklungsverlauf |
| Unclassified (knowledge document purpose) | Besorolatlan | Nicht zugeordnet |
| source freshness: Source unchanged · Needs review · Freshness unknown | A forrás változatlan · Ellenőrzést igényel · Frissessége nem igazolt | Quelle unverändert · Prüfung erforderlich · Aktualität unbekannt |
| decision lifecycle: Proposed · Current · Superseded · Withdrawn | Javasolt · Érvényes · Felváltott · Visszavont | Vorgeschlagen · Aktuell · Abgelöst · Zurückgezogen |
| revision · version | változat | Version |
| proposal | javaslat | Vorschlag |
| settings change · Apply (a card with a change an agent proposed) | beállítás-módosítás · Alkalmazás | Einstellungsänderung · Übernehmen |
| recommended (quick reply) | ajánlott | empfohlen |
| own answer · Skip (question card) | saját válasz · Kihagyás | eigene Antwort · Überspringen |
| view (a teammate's, in a consult round) | vélemény | Einschätzung |
| asked by (a consulted teammate's reply) | kérdezte | gefragt von |
| how this came together (a folded consult round) | hogyan született | so kam es zustande |
| finish the answer (a round left without one) | válasz befejezése | Antwort abschließen |
| outdated (a document flagged as out of date) · outdated flag | elavult · elavultsági jelzés | veraltet · Veraltet-Markierung |
| ADR | ADR | ADR |
| graph | gráf | Graph |
| template | sablon | Vorlage |
| skill assignment: mandatory · dynamic · disabled | kötelező · dinamikus · kikapcsolva | Pflicht · dynamisch · deaktiviert |
| skill trust: trusted · needs review · blocked | megbízható · ellenőrzésre vár · letiltva | vertrauenswürdig · Prüfung nötig · blockiert |
| Sentry issue · Bug card | Sentry-hiba · hibakártya | Issue · Bug-Karte |
| Error tracking · error ticket · error reporter | Hibakövetés · hibajegy · hibajelző | Fehlerverfolgung · Fehlerticket · Fehlermelder |
| Report a problem · problem report (sent to Orqestria's developers) | Hiba bejelentése · hibajelentés | Problem melden · Problembericht |
| Error report (sent automatically to Orqestria's developers, opt-in) | hibajelentés | Fehlerbericht |
| MCP server · connector | MCP-szerver · konnektor | MCP-Server · Connector |
| plugin (it brings skills and MCP servers to a CLI) | plugin | Plugin |
| MCP assignment (a server given to an agent) · instruction | hozzárendelés · utasítás | Zuweisung · Anweisung |
| install · remove (an MCP server, through a CLI) | telepítés · eltávolítás | Installation · Entfernen |
| header (of an http request) · environment variable | fejléc · környezeti változó | Header · Umgebungsvariable |
| grant (Antigravity allows a server's tools) | engedély | Freigabe |
| read-only tool (an MCP tool the server marks as only reading) | csak olvasó eszköz | nur lesendes Tool |
| tool policy (which tools of an MCP server a run may call): All tools · Read-only tools · Choose | eszközszabály: Minden eszköz · Csak olvasó eszközök · Kiválasztás | Tool-Richtlinie: Alle Tools · Nur lesende Tools · Auswählen |
| MCP registry (registry.modelcontextprotocol.io) | MCP-registry | MCP-Registry |
| kind of MCP server: Remote · Local | Távoli · Helyi | Remote · Lokal |
| command · argument (what starts a local MCP server) | parancs · argumentum | Befehl · Argument |
| Claude Code scope (where it keeps a server): All projects · This project only | Claude Code-scope: Minden projekt · Csak ez a projekt | Claude-Code-Scope: Alle Projekte · Nur dieses Projekt |
| install line (a command that adds an MCP server, as a README shows it) | telepítési sor | Installationszeile |
| webhook | webhook | Webhook |
| API key | API-kulcs | API-Schlüssel |
| rate limit (of an API) | lekérési korlát | Rate-Limit |
| Context7 (a product name, not translated) | Context7 | Context7 |
| ChatGPT (a product name, not translated; the plan Codex signs in with to make images) | ChatGPT | ChatGPT |
| Images (the built-in tool agents make pictures with; its tile on the Integrations page) | Képek | Bilder |
| built in (what the Images tile says it is: Orqestria brings it, nothing to install) | beépített | eingebaut |

## Kinds of project (skill templates)

| en | hu | de |
|---|---|---|
| app · web app | alkalmazás · webalkalmazás | App · Web-App |
| mobile app · desktop app | mobilalkalmazás · asztali alkalmazás | Mobile App · Desktop-App |
| website · landing page · webshop | weboldal · landing page · webshop | Website · Landingpage · Webshop |
| accessibility | akadálymentesség | Barrierefreiheit |
| performance | teljesítmény | Performance |
| checkout · store (App Store, Play) | pénztár · áruház | Checkout · Store |
| monitoring | monitorozás | Monitoring |
| authentication (auth) | hitelesítés | Authentifizierung |

## Conversation and files

| en | hu | de |
|---|---|---|
| conversation | beszélgetés | Unterhaltung |
| chat · reply | chat · válasz | Chat · Antwort |
| idea (an agent's prepared next step on the Agent Hub start screen) | ötlet | Idee |
| read aloud | felolvasás | Vorlesen |
| attachment | csatolmány | Anhang |
| image (a picture an agent makes) | kép | Bild |
| reference image (a picture an image is made after) | referenciakép | Referenzbild |
| prompt (the description an image is made from; common AI jargon, kept as it is in all three) | Prompt | Prompt |
| working folder (where a run works) | munkamappa | Arbeitsordner |
| screenshot | képernyőkép | Screenshot |
| pin | kitűzés | anheften |
| upload · download | feltöltés · letöltés | hochladen · herunterladen |

## Open project

| en | hu | de |
|---|---|---|
| Open project | Projekt megnyitása | Projekt öffnen |
| launch recipe · recipe | indítási recept · recept | Startrezept · Rezept |
| environment (a started project) · task environment | környezet · feladatkörnyezet | Umgebung · Aufgabenumgebung |
| development environment (the tools agents bring in) | fejlesztői környezet | Entwicklungsumgebung |
| plan (what will run) | terv | Plan |
| step (setup step) · service | lépés · szolgáltatás | Schritt · Dienst |
| main checkout · main repo | fő checkout · fő repó | Haupt-Checkout · Haupt-Repository |
| task folder | feladatmappa | Aufgabenordner |
| shared database · database copy | közös adatbázis · adatbázis-másolat | gemeinsame Datenbank · Datenbankkopie |
| test database (one only the tests use and may empty; a person approves it) | tesztadatbázis | Testdatenbank |
| migration · pending migration | migráció · függő migráció | Migration · ausstehende Migration |
| migration check (pending-migration check) | migrációs ellenőrzés | Migrationsprüfung |
| dependency folder | függőségmappa | Abhängigkeitsordner |
| ready check | készenléti ellenőrzés | Bereitschaftsprüfung |
| live third-party keys | éles, külső szolgáltatásokhoz tartozó kulcsok | echte Drittanbieter-Schlüssel |
| send back | visszaküldés | zurückschicken |
| stash · upstream · fast-forward | stash · upstream · fast-forward | Stash · Upstream · Fast-Forward |
| detached HEAD · symlink | detached HEAD · symlink | Detached HEAD · Symlink |
| log (setup or service output) | napló | Log |
| Edit recipe (button) | Recept szerkesztése | Rezept bearbeiten |
| Preview (the phase of a task) | Előnézet | Vorschau |
| Starting… (the tab that waits for the app) | Indítás… | Wird gestartet… |
| target (what the button opens: a task, main, a remote URL) | cél | Ziel |
| Manage running… (menu item) | Futó környezetek kezelése… | Laufende Umgebungen verwalten… |
| Start & open (button) | Indítás és megnyitás | Starten & öffnen |
| Retry step · Skip & continue (buttons) | Lépés újrapróbálása · Kihagyás és tovább | Schritt wiederholen · Überspringen & weiter |
| Fix with agent (button) | Javítás ügynökkel | Mit Agent beheben |
| make the project openable (the task Open hands to an agent) | a projekt megnyithatóvá tétele | Projekt startklar machen |
| Stop all · Restart (buttons) | Összes leállítása · Újraindítás | Alle stoppen · Neu starten |
| Setup (the setup steps, a terminal tab) · Plan (a terminal tab) | Előkészítés · Terv | Einrichtung · Plan |
| changed by this task (badge) | ez a feladat módosította | von dieser Aufgabe geändert |
| Re-detect · Save recipe (buttons of the recipe editor) | Újrafelismerés · Recept mentése | Erneut erkennen · Rezept speichern |
| Save & open (button of the launch recipe proposal) | Mentés és megnyitás | Speichern & öffnen |
| How this project starts · Technical details (the launch recipe proposal: title, folded commands) | Így indul el a projekt · Technikai részletek | So startet das Projekt · Technische Details |
| override (a value written to a task's .env) | felülírás | Überschreibung |
| blanked key (written empty to a task's .env) | üresre állított kulcs | auf leer gesetzter Schlüssel |
| lockfile · queue · scheduler (kinds of service) | lockfile · queue · scheduler | Lockfile · Queue · Scheduler |

## Publish

The feature that puts a project on the internet. One word names it throughout: Publish · Közzététel ·
Veröffentlichen. The word "Deploy" never appears in this feature's texts, in any language.

| en | hu | de |
|---|---|---|
| Publish | Közzététel | Veröffentlichen |
| Test · Live (environment) | Teszt · Éles | Test · Live |
| hosting | tárhely | Hosting |
| host (the service that runs a published app) | tárhely | Hosting |
| Orqestria server (a VPS Orqestria runs for a licence) | Orqestria szerver | Orqestria-Server |
| server place (one VPS a licence may hold) | szerverhely | Serverplatz |
| domain | domain | Domain |
| DNS record · nameserver · email (the records email relies on) | DNS-rekord · névszerver · e-mail | DNS-Eintrag · Nameserver · E-Mail |
| address (where a published app answers) | cím | Adresse |
| version (a published commit) | verzió | Version |
| roll back · rollback | visszaállítás | zurücksetzen · Zurücksetzen |
| standing rule | állandó szabály | Dauerregel |
| health check | működésellenőrzés | Funktionsprüfung |
| phases of the Publish wizard: Project · Hosting · Connect · Domain · Review · Publish | Projekt · Tárhely · Kapcsolódás · Domain · Ellenőrzés · Közzététel | Projekt · Hosting · Verbinden · Domain · Prüfen · Veröffentlichen |
| part of a project (a package of a monorepo, never "package" on screen): website · web app · server app · desktop app · mobile app · tests · shared code | rész: weboldal · webalkalmazás · szerveralkalmazás · asztali alkalmazás · mobilalkalmazás · tesztek · közös kódrész | Teil: Website · Web-App · Server-App · Desktop-App · Mobile App · Tests · gemeinsamer Code |
| a part's folder · the name a part gives itself (labels on the package question: Folder: … · Name: …) | mappa · neve (Mappa: … · Neve: …) | Ordner · Name (Ordner: … · Name: …) |
| states of an environment: Online (published, up; never the word of an environment) · Updating · Needs attention · Ready (set up, never published) · Not set up | Elérhető · Frissül · Figyelmet igényel · Beállítva · Nincs beállítva | Online · Wird aktualisiert · Braucht Aufmerksamkeit · Bereit · Nicht eingerichtet |
| states of a publish run: Publishing · Checking · Needs your decision · Published | Közzététel folyamatban · Ellenőrzés folyamatban · A döntésedre vár · Közzétéve | Wird veröffentlicht · Wird geprüft · Wartet auf deine Entscheidung · Veröffentlicht |
| connection (to a hosting account) · sign-in | kapcsolat · bejelentkezés | Verbindung · Anmeldung |
| command-line tool (the CLI Publish installs) | parancssori eszköz | Kommandozeilen-Tool |
| background worker · scheduled job · live connection (WebSocket) | háttérfolyamat (worker) · időzített feladat · élő kapcsolat (WebSocket) | Hintergrundprozess (Worker) · zeitgesteuerte Aufgabe · Live-Verbindung (WebSocket) |
| Connect Again · Try Again · Check Again (buttons) | Kapcsolódj újra · Próbáld újra · Ellenőrizd újra | Neu verbinden · Erneut versuchen · Erneut prüfen |
| Add Value · Sign In Again (buttons that open the setup at that question) | Add meg az értéket · Jelentkezz be újra | Wert eintragen · Erneut anmelden |
| Review the Plan… · Edit Setup… (buttons that open the wizard) | Terv áttekintése… · Beállítások szerkesztése… | Plan prüfen… · Einrichtung bearbeiten… |
| Fix It with the Team (button) | Javítás a csapattal | Mit dem Team beheben |
| Set Up Publishing · Publish New Version · Roll Back… (buttons) | Közzététel beállítása · Új verzió közzététele · Visszaállítás… | Veröffentlichung einrichten · Neue Version veröffentlichen · Zurücksetzen… |
| test address (the address the host gives an app, before an own domain) | tesztcím | Testadresse |
| Logs (button) | Naplók | Protokolle |
| Save and Continue Later · Approve and Publish · Publish to Test (wizard buttons) | Mentés, folytatás később · Jóváhagyás és közzététel · Közzététel a tesztkörnyezetben | Speichern und später weitermachen · Freigeben und veröffentlichen · Auf Test veröffentlichen |
| Use This Account · Use Another Account… · Start Again · Get a New Code (sign-in buttons) | Ezt a fiókot használom · Másik fiókot használok… · Kezdjük újra · Új kódot kérek | Dieses Konto verwenden · Anderes Konto verwenden… · Neu starten · Neuen Code anfordern |
| value (an env value the app reads) · Set · Not set · Will be created | érték · Megadva · Nincs megadva · Létrejön | Wert · Gesetzt · Nicht gesetzt · Wird erstellt |
| plan (what a publish will do, approved before it runs) | terv | Plan |
| Stop Safely · Details · Copy Log (run view buttons) | Biztonságos leállítás · Részletek · Napló másolása | Sicher anhalten · Details · Protokoll kopieren |
| Treat as Done · Treat as Failed (decisions about a step) | Késznek veszem · Sikertelennek veszem | Als erledigt behandeln · Als fehlgeschlagen behandeln |
| What Went Wrong? · the agent's reading | Mi romlott el? · az ügynök értelmezése | Was ist schiefgelaufen? · die Einschätzung des Agenten |
| run (one publish, step by step) | közzététel menete · folyamat | Veröffentlichungslauf · Ablauf |
| DNS record | DNS-rekord | DNS-Eintrag |
| nameserver | névszerver | Nameserver |
| registrar | regisztrátor | Registrar |
| Make Primary (button: this domain becomes the environment's address) | Legyen ez az elsődleges | Als primär festlegen |
| Disconnect (removes a domain from the hosting project only; never cancels its registration) | Leválasztás | Trennen |
| Connect a Domain… · Connect {domain} (buttons) | Domain bekötése… · Bekötés: {domain} | Domain verbinden… · {domain} verbinden |
| I've Set It, Check (a DNS record set by hand) | Beállítottam, ellenőrzés | Eingetragen, prüfen |
| View the Whole DNS Plan… · View DNS Plan | A teljes DNS-terv megtekintése… · DNS-terv megtekintése | Ganzen DNS-Plan ansehen… · DNS-Plan ansehen |
| Not known (registrar, expiry, auto-renew not reported) | Nem ismert | Nicht bekannt |
| redirect (www to the domain or back) | átirányítás | Weiterleitung |
| subdomain · primary address | aldomain · elsődleges cím | Subdomain · primäre Adresse |
| a domain run's states: In progress · Done (never Publishing · Published) | Folyamatban · Kész | Läuft · Erledigt |
| Connect {domain} Again (button: the ownership TXT is in place, connect the domain again) | Bekötés újra: {domain} | {domain} erneut verbinden |
| Use www.{domain} Instead (button: www becomes the address, the apex kept as it is for its mail) | Inkább ez legyen: www.{domain} | Stattdessen www.{domain} verwenden |

## Automatic go-live

Own-server publishing uses these terms consistently:

| en | hu | de |
|---|---|---|
| Your own server | Saját szerver | Dein eigener Server |
| public SSH key | nyilvános SSH-kulcs | öffentlicher SSH-Schlüssel |
| server fingerprint | szerver ujjlenyomata | Server-Fingerabdruck |
| Automatically · Ask me · Blocked | Automatikusan · Kérdezzen meg · Tiltva | Automatisch · Mich fragen · Gesperrt |
| restricted access | korlátozott hozzáférés | begrenzter Zugang |

Merged work going live by the project's rules (go-live design, `packages/server/src/golive/`). "Deploy"
stays out of these texts too; the board's last column is Live once automatic go-live is on.

| en | hu | de |
|---|---|---|
| go-live and operations rules (the project's rules document) | élesítési és üzemeltetési szabályok · szabálykönyv | Regeln für Livegang und Betrieb · Regelwerk |
| go live · publish to Live | élesbe megy · élesítés | geht live · live veröffentlichen |
| Live (the board's column, with automatic go-live on) | Élesben | Live |
| Automatic publishing (the switch) | Automatikus élesítés | Automatisches Veröffentlichen |
| Merge and publish · Merge only (Hub buttons) | Merge és élesítés · Csak merge | Mergen und veröffentlichen · Nur mergen |
| Waiting for you to publish | Az élesítés rád vár | Die Veröffentlichung wartet auf dich |
| not responding · working again (an app that is down, later milestones) | nem válaszol · újra működik | antwortet nicht · läuft wieder |

## Roadmap

The project's plan in plain words (Roadmap design, `packages/server/src/roadmap/`, `packages/ui/app/roadmap/`).
The name "Roadmap" stays English in all three languages: the person uses the word.

| en | hu | de |
|---|---|---|
| What are we building? (the goal) | Mit építünk? | Was bauen wir? |
| Who is it for? · Goal of the first version | Kinek készül? · Első változat célja | Für wen ist es? · Ziel der ersten Version |
| first version (the release) | első változat | erste Version |
| main part · part (an item of the plan) | fő rész · rész | Hauptteil · Teil |
| project review (the lead measures the whole project against its goal) | projektszemle | Projekt-Review |
| finding (of a project review) | megállapítás | Feststellung |
| idea (a part outside the release; not the Hub's ideas of agents) | ötlet | Idee |
| planned (a part in the release) · Add to the plan | tervezett · Tervbe emelem | geplant · In den Plan aufnehmen |
| + Add here · + New main part | + Ide írok · + Új fő rész | + Hier hinzufügen · + Neuer Hauptteil |
| Keep as a note | Jegyzetként megtartom | Als Notiz behalten |
| Details | Részletek | Details |
| Archived parts · Restore | Archivált részek · Visszaállítás | Archivierte Teile · Wiederherstellen |
| branch not merged · uncommitted changes | nincs mergelve · nem commitolt módosítás | nicht gemergt · nicht committete Änderungen |
| Changes status | Változtatások állapota | Änderungsstatus |
| Unmerged branches (status overview) | Be nem épített változatok | Nicht integrierte Branches |
| Modified files · Blocked changes | Módosított fájlok · Elakadt változtatások | Geänderte Dateien · Blockierte Änderungen |
| not an Orqestria agent (you or another tool) | nem Orqestria-agent (te vagy egy másik eszköz) | kein Orqestria-Agent (du oder ein anderes Werkzeug) |
| Done when… (a part's criteria) · criterion | Akkor kész, ha… · feltétel | Fertig, wenn … · Bedingung |
| Linked work · Unlink | Kapcsolt feladatok · Leválasztás | Verknüpfte Aufgaben · Lösen |
| Put the plan together · Update the plan from the conversations | Terv összeállítása · Terv frissítése a beszélgetésekből | Plan zusammenstellen · Plan aus den Gesprächen aktualisieren |
| Draft plan · Insert · Discard | A terv vázlata · Beillesztem · Elvetem | Planentwurf · Einfügen · Verwerfen |
| you asked · found in the code · suggestion (where a proposed part came from) | kérted · a kódban találtam · javaslat | gewünscht · im Code gefunden · Vorschlag |
| Help me work it out | Segíts kidolgozni | Hilf mir, es auszuarbeiten |
| ✓ Verified · ✓✓ You tried it (a part's chip) | ✓ Ellenőrizve · ✓✓ Kipróbáltad | ✓ Geprüft · ✓✓ Von dir getestet |
| Waiting for a check · Not assessed | Ellenőrzésre vár · Nincs felmérve | Wartet auf Prüfung · Nicht bewertet |
| Check now · I tried it, it works | Ellenőrizzük most · Kipróbáltam, működik | Jetzt prüfen · Ausprobiert, es funktioniert |
| How do we count? · proven (a criterion) · proof · weight | Hogyan számoljuk? · igazolva · igazolás · súly | Wie zählen wir? · belegt · Beleg · Gewicht |

### DigitalOcean publishing

| en | hu | de |
|---|---|---|
| container registry | konténertárhely | Container-Registry |
| development database (Test only) | tesztadatbázis | Testdatenbank |
| managed database | felügyelt adatbázis | verwaltete Datenbank |
| Ask me first | Előbb kérdezzen meg | Frag mich zuerst |
| Allow automatically | Automatikusan engedélyezve | Automatisch erlauben |

## Specialist teams

| en | hu | de |
|---|---|---|
| design system | designrendszer | Designsystem |
| headless component | headless komponens | Headless-Komponente |
| restore drill | visszaállítási próba | Wiederherstellungsübung |
| recovery point | visszaállítási pont | Wiederherstellungspunkt |
| tenant | tenant | Mandant |
| mandatory skill | kötelező skill | verpflichtender Skill |
| dynamic skill | alkalmi skill | bedarfsabhängiger Skill |

## Repository projects

| en | hu | de |
|---|---|---|
| repository source | a repó forrása | Repository-Quelle |
| recommended agent team | ajánlott ügynökcsapat | empfohlenes Agententeam |
| parent folder | szülőmappa | übergeordneter Ordner |

## Purchased licence terms

| en | hu | de |
|---|---|---|
| annual licence | egyéves licenc | Jahreslizenz |
| lifetime licence with unlimited updates | örökös licenc korlátlan frissítéssel | Dauerlizenz mit unbegrenzten Updates |

## Project design

| en | hu | de |
|---|---|---|
| moodboard | moodboard | Moodboard |
| design direction | designirány | Designrichtung |
| accepted reference | elfogadott referencia | freigegebene Referenz |

## Learning and recruitment software

| en | hu | de |
|---|---|---|
| learning management system (LMS) | tanulásmenedzsment-rendszer (LMS) | Lernmanagementsystem (LMS) |
| applicant tracking system (ATS) | jelentkezőkövető rendszer (ATS) | Bewerbermanagementsystem (ATS) |
| vulnerability | sérülékenység | Schwachstelle |
| attack surface map | támadási felület térkép | Angriffsflächen-Karte |

## Security monitoring

| en | hu | de |
|---|---|---|
| production environment (what runs on the live servers) | éles környezet | Produktionsumgebung |
| end of life (no more security fixes for a release) | életciklus vége | Lebenszyklusende |
| security update (a package fix waiting on a server) | biztonsági frissítés | Sicherheitsupdate |

## Project status measurements

| en | hu | de |
|---|---|---|
| measurement | mérés | Messung |
| filesystem (measurement scope, not project size or hosting quota) | fájlrendszer | Dateisystem |
| host (measurement scope: the server machine) | gazdagép | Host |
| application process | alkalmazásfolyamat | Anwendungsprozess |
| mean response time | átlagos válaszidő | mittlere Antwortzeit |
| access token | hozzáférési token | Zugriffstoken |

## Evidence

| en | hu | de |
|---|---|---|
| evidence (what proves an acceptance criterion) | bizonyíték | Nachweis |

## Dynamic workflow

| en | hu | de |
|---|---|---|
| Own rules | Saját szabályok | Eigene Regeln |
| Expert consultation | Szakértői konzultáció | Expertenkonsultation |
| Reserve share | Tartalék aránya | Reserveanteil |
| Independent check | Független ellenőrzés | Unabhängige Prüfung |
| Context level: Question only · Question and goals · Full run | Kontextusszint: Csak a kérdés · Kérdés és célok · Teljes futás | Kontextstufe: Nur die Frage · Frage und Ziele · Gesamter Lauf |
| Recorded expert context | Rögzített szakértői kontextus | Aufgezeichneter Expertenkontext |
| Full run history | A futás teljes előzménye | Vollständiger Verlauf des Laufs |

## Hand-off lessons

| en | hu | de |
|---|---|---|
| lessons (rules an agent wrote from how work built on its briefs) | tanulságok | Lektionen |
| brief (what one agent writes for another to work from) | leírás | Vorgabe |
| signal (a sign that a brief left something out or unclear) | jelzés | Hinweis |
| learned skill (a reusable procedure distilled from project work) | tanult skill | gelernter Skill |
| project rule · module rule (a standing convention remembered in a project) | projektszabály · modulszabály | Projektregel · Modulregel |
| promote to skill library (make a project skill available across projects) | átemelés a Skill-könyvtárba | in die Skill-Bibliothek übernehmen |
| remember for this project (learning proposal card) | megjegyzés a projektben | für dieses Projekt merken |

## Live voice prototype

| en | hu | de |
|---|---|---|
| Voice conversation | Beszélgetés | Sprachgespräch |
| Microphone | Mikrofon | Mikrofon |
| Playback | Lejátszás | Wiedergabe |
| Voice test | Hangteszt | Sprachtest |
| Speaking voice | Beszédhang | Sprechstimme |

## Application topology

| English | Magyar | Deutsch |
| --- | --- | --- |
| service / package | szolgáltatás / csomag | Dienst / Paket |
| application layer | alkalmazásréteg | Anwendungsschicht |
| worker | háttérfeldolgozó | Hintergrundprozess |
| message queue | üzenetsor | Nachrichtenwarteschlange |
| gateway | átjáró | Gateway |
| declared dependency | megadott függőség | deklarierte Abhängigkeit |
| host port | gazdagépport | Host-Port |
| loopback | helyi visszacsatolási cím | Loopback |
| partial map | részleges térkép | unvollständige Karte |
| application code | alkalmazáskód | Anwendungscode |
| endpoint | végpont | Endpunkt |
| controller / handler | controller / kéréskezelő | Controller / Request-Handler |
| business logic | üzleti logika | Geschäftslogik |
| repository / data access | repository / adatelérés | Repository / Datenzugriff |
| data model | adatmodell | Datenmodell |
| source reference | forráskódbeli hivatkozás | Quellcode-Verweis |

| source file | forrásfájl | Quelldatei |
| source modules | forrásmodulok | Quellmodule |
| set aside (a stuck part the agents could not get past) | félretéve | zurückgestellt |
| open point (what a quality gate left open when autonomous work went on without a person) | nyitott pont | offener Punkt |
| assumption (a decision the agents made in the person's place, shown to them) | feltételezés | Annahme |
| passkey (sign-in with Face ID, a fingerprint or Windows Hello) | passkey | Passkey |
