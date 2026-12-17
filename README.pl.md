# ihadrop

Wdrażanie plików z gita na serwery po SFTP, FTPS i FTP z wykrywaniem rozjazdów.

Po merge'u ihadrop bierze pliki zmienione w zakresie commitów, pobiera ich aktualne wersje z serwera i klasyfikuje każdy: do wgrania, już wgrany, nowy, do usunięcia albo **rozjazd** (plik na serwerze nie zgadza się ani z wersją sprzed zmiany, ani po niej). Nic nie jest zapisywane, dopóki człowiek nie obejrzy wyniku i nie potwierdzi. Nadpisywane pliki mają lokalną kopię, wgrane pliki są weryfikowane, a dla każdego wdrożenia można zrobić rollback.

Status: zaimplementowane: SFTP, FTPS i FTP, `ihadrop <env> [zakres]`, `ihadrop rollback`, `ihadrop log`, `ihadrop audit` i skan bezpieczeństwa `ihadrop scan` (tylko SSH), kreator konfiguracji (`ihadrop init`, `ihadrop env add`), en/pl. UI później. Wersja angielska: [README.md](README.md).

Wczesna wersja (0.1): używana na prawdziwych serwerach, testowana na Linuksie; Windows jeszcze nietestowany.

## Instalacja

Wymagane Node 22+ i `git`.

```
npm install -g github:tiacocstoe/ihadrop
```

## Komendy w skrócie

Uruchamiaj je w repozytorium projektu (warianty z `--all` i `--help` działają wszędzie).

```
ihadrop                              # środowiska tego projektu
ihadrop init                         # utworzenie konfiguracji (kreator)
ihadrop env add [nazwa]              # dodanie środowiska (kreator)
ihadrop <env> [zakres]               # wdrożenie zakresu commitów (A..B albo jeden commit; bez zakresu = podpowiedź z lokalnego logu)
ihadrop rollback                     # lista kopii
ihadrop rollback <id|env/id>         # cofnięcie wdrożenia
ihadrop log [id]                     # logi przebiegów albo jeden przebieg krok po kroku
ihadrop audit [env]                  # lista audytów albo porównanie serwera z gitem (SSH)
ihadrop audit <env> --scan           # audyt i skan bezpieczeństwa w jednym przebiegu (SSH)
ihadrop scan [env]                   # lista skanów albo szukanie na serwerze plików, których nie powinno tam być (SSH)
ihadrop scan <env> --accept <plik>   # przyjęcie zgłoszonych plików z ostatniego skanu (bez połączenia; --unaccept cofa)
ihadrop fetch <env> <plik>...        # pobranie z serwera tylko tych plików (SSH)
ihadrop prune [--all] [...]          # sprzątanie danych lokalnych (podgląd, potem y/N)
ihadrop config logs on|off [--all]   # logi przebiegów dla projektu albo wszystkich projektów
ihadrop --help | --version
```

Szczegóły każdej komendy są w sekcjach niżej. Przy każdym pytaniu `Esc` (tak jak Ctrl+C) przerywa przebieg.

## Konfiguracja

Dwa pliki. Sekrety nigdy nie trafiają do repozytorium. Najszybciej utworzysz je kreatorem (następna sekcja); ta sekcja opisuje same pliki.

### Kreator

```
ihadrop                   # lista środowisk tego projektu (albo podpowiedź init)
ihadrop init              # nowy projekt: plik projektu, plik prywatny, pierwsze środowisko
ihadrop env add [nazwa]   # kolejne środowisko w istniejącym projekcie
```

Oba działają tylko w terminalu. Kreator podpowiada wartości (nazwa projektu z katalogu, `exclude` z repo, branch, klucz SSH), pyta o resztę, pokazuje podsumowanie i proponuje test połączenia (potwierdzenie klucza hosta lub certyfikatu jak przy wdrożeniu, sprawdzenie webrootu; na serwerze nic nie jest zapisywane). Nic nie jest zapisywane bez Twojej zgody. Nigdy nie nadpisuje istniejącego środowiska, a jedyne hasło, które zapisuje, to wpisane w pytaniu o `password` (FTP/FTPS), do pliku prywatnego z uprawnieniami 600.

Przykładowa sesja (`...` oznacza pytania i komunikaty pominięte tutaj; Enter przyjmuje wartość w nawiasie):

```
$ ihadrop init
Nazwa projektu [example-shop]:
...
Nazwa środowiska [prod]: stage
Protokół (sftp, ftps albo ftp) [sftp]:
Host: stage.example.com
Port [22]:
Webroot na serwerze (ścieżka bezwzględna): /var/www/example
Gałąź, z której wdrażane jest to środowisko [main]: develop
Adres strony (- oznacza brak): https://stage.example.com
Użytkownik: deploy
Plik klucza prywatnego (- oznacza brak: agent ssh albo hasło do klucza przy każdym uruchomieniu) [~/.ssh/id_ed25519]:
...
Przetestować połączenie teraz (łączy się, sprawdza webroot, niczego nie zmienia)?
Wybierz [y] tak, [n] nie: y
...
Połączono z stage.example.com; /var/www/example istnieje i jest katalogiem.
Zapisać pliki konfiguracji?
Wybierz [y] tak, [n] nie: y
Zapisano środowisko "stage".
  konfiguracja projektu: /home/user/example-shop/.ihadrop.json
  konfiguracja prywatna: /home/user/.config/ihadrop/example-shop.json
  .ihadrop.json dopisano do .git/info/exclude.
Dalej: ihadrop stage
Najpierw porównaj serwer z repozytorium: ihadrop audit stage
```

Plik projektu jest na razie lokalny: kreator dopisuje `.ihadrop.json` do `.git/info/exclude` zamiast go commitować. Środowiska edytuje się ręcznie (albo później w UI).

**Plik projektu** `.ihadrop.json` w katalogu głównym repo (patrz `.ihadrop.example.json`):

```json
{
  "project": "example-shop",
  "localRoot": ".",
  "exclude": ["var/**", "*.log"],
  "environments": {
    "stage": {
      "host": "stage.example.com",
      "port": 22,
      "webroot": "/var/www/example",
      "branch": "stage",
      "url": "https://stage.example.com"
    },
    "prod": {
      "host": "example.com",
      "webroot": "/var/www/example",
      "branch": "main",
      "confirmWord": "prod"
    }
  }
}
```

`localRoot` to katalog repo odpowiadający webrootowi, `branch` to jedyna gałąź, z której wolno wdrażać na to środowisko, `confirmWord` domyślnie równa się nazwie środowiska, `url` pojawia się w przypomnieniach. Środowisko nie może nazywać się jak komenda: `rollback`, `log`, `audit`, `init`, `env`, `prune`, `config`, `scan` ani `fetch`. Zawsze wykluczone, niezależnie od `exclude`: `.ihadrop.json`, `.gitignore`, `.gitattributes`, `.gitmodules` (na każdym poziomie) oraz w katalogu głównym `.gitlab-ci.yml`, `.github/`, `.gitlab/`.

**Plik prywatny** `~/.config/ihadrop/<project>.json` (`$XDG_CONFIG_HOME/ihadrop/`, jeśli ustawione; `%APPDATA%\ihadrop` na Windows), nazwany jak `project`:

```json
{
  "language": "pl",
  "environments": {
    "stage": {
      "username": "deploy",
      "privateKey": "~/.ssh/id_ed25519"
    }
  }
}
```

```
chmod 600 ~/.config/ihadrop/example-shop.json
```

ihadrop odmawia pracy, gdy plik prywatny jest dostępny do odczytu dla innych albo gdy plik projektu zawiera pole sekretne. SFTP loguje się najpierw kluczem `privateKey` (zapyta o hasło klucza, jeśli jest zaszyfrowany, i powie, gdy było złe), potem przez agenta SSH, potem hasłem z `passwordCommand` (patrz [Hasło z menedżera haseł](#hasło-z-menedżera-haseł-passwordcommand)), a na końcu pyta o hasło, ale tylko gdy serwer przyjmuje logowanie hasłem lub keyboard-interactive. Hasło (`password`) zapisane w pliku prywatnym jest dla SFTP niedozwolone; wpisanie go na pytanie albo pobranie z `passwordCommand` jest w porządku, zalecany jest klucz. `~/.ssh/config` nie jest czytany: host, port, użytkownik i klucz pochodzą tylko z konfiguracji ihadrop. `host` i `port` można nadpisać per środowisko. `allowNonInteractive` (patrz `--answers`) jest dozwolone tylko tu.

Gdy pliku konfiguracji brakuje albo jest niepełny, błąd podaje plik oraz brakujące środowisko lub pole i pokazuje szablon do skopiowania. Nieznany klucz w którymkolwiek pliku (np. literówka w `exclude`) jest błędem, nigdy nie jest po cichu ignorowany.

Nieznany klucz hosta jest pokazywany z odciskiem i dopisywany do `~/.ssh/known_hosts` dopiero po akceptacji. Zmieniony klucz to twardy stop. Jak w OpenSSH: host, który już jest w known_hosts, może użyć tylko zapisanych tam typów kluczy; jeśli nie oferuje żadnego z nich, to też twardy stop, nigdy nowe pytanie.

### FTP i FTPS

Na hostingach bez SFTP ustaw `protocol` w środowisku:

```json
"prod": { "protocol": "ftps", "host": "ftp.example.com", "webroot": "/public_html", "branch": "main", "connections": 3 }
```

- `ftps` (zalecane) to FTP z jawnym TLS (`AUTH TLS`); port domyślnie 21. Serwer bez TLS to błąd: ihadrop nigdy sam nie przechodzi na zwykły FTP.
- `ftp` wysyła hasło i pliki bez szyfrowania; przy każdym połączeniu pojawia się ostrzeżenie. Używaj tylko, gdy serwer nie ma nic innego.
- `webroot` to ścieżka widziana przez serwer FTP. Na hostingu współdzielonym zwykle względem katalogu konta FTP, np. `/public_html` albo `/domains/example.com/public_html`, a nie pełna ścieżka na serwerze.
- `connections` (1-10, domyślnie 3) to liczba równoległych połączeń FTP. Gdy serwer pozwala na mniej (np. podłączony jest inny klient FTP), ihadrop pracuje na tych, które dostał, i to mówi; jeśli się powtarza, zmniejsz wartość.
- Plik prywatny może zawierać `password` dla `ftp`/`ftps` (plik musi mieć `chmod 600`) albo zamiast niego `passwordCommand` (nie oba). Bez żadnego z nich ihadrop pyta raz na uruchomienie. `privateKey` nie jest używany przez FTP i jest tam błędem.
- Certyfikaty FTPS: certyfikat zaufany przez system i z pasującą nazwą jest przyjmowany bez pytania. W innym wypadku ihadrop go pokazuje (nazwa, wystawca, ważność, odcisk, powód braku zaufania) i pyta; zaakceptowany zapamiętuje w `known_certs` obok plików prywatnych (`~/.config/ihadrop/known_certs`). Zaufany certyfikat wystawiony na inną nazwę (typowe na hostingu: na nazwę serwera hostingu) jest zapamiętywany po tej nazwie, więc odnowienia przechodzą bez pytań; wpisanie w `host` nazwy z certyfikatu całkiem usuwa pytanie. Certyfikat samopodpisany jest zapamiętywany po odcisku. Dla zapamiętanego hosta każdy certyfikat, który nie pasuje do żadnego jego wpisu (inny odcisk, inna nazwa albo zmiana między zaufanym a samopodpisanym), to twardy stop, nigdy pytanie. Jeśli zmiana jest spodziewana, usuń wiersz tego hosta z `known_certs`. Połączenia danych muszą pokazać ten sam certyfikat co połączenie sterujące (albo wznowić jego sesję TLS).
- Niektóre serwery FTP nie podają uprawnień plików albo nie pozwalają na `SITE CHMOD`: wtedy istniejące pliki mają to, co nada serwer, nowe dostają domyślne uprawnienia serwera, a ihadrop mówi o tym raz.
- Serwerowi, który nie ogłasza nazw w UTF-8, nie da się podać ścieżek ze znakami spoza ASCII: takie pliki są wypisane jako pominięte (wgraj je ręcznie), reszta jest wdrażana.
- `ihadrop audit` wymaga wykonywania poleceń przez SSH i nie działa po FTP.

### Hasło z menedżera haseł (`passwordCommand`)

Dla serwera, który przyjmuje tylko hasło (najpierw zapytaj hosting, czy da się dodać klucz), plik prywatny może wskazać komendę wypisującą hasło. Wtedy nie trzeba go wpisywać przy każdym uruchomieniu, a ihadrop go nie przechowuje:

```json
"prod": { "username": "deploy", "passwordCommand": ["pass", "show", "hosting/prod"] }
```

- Działa dla `sftp`, `ftp` i `ftps`; nie razem z `password`. Dozwolone tylko w pliku prywatnym.
- Wartość to program i jego argumenty jako tablica JSON. Uruchamiany bez shella: bez zmiennych, cudzysłowów, globów i potoków; `~/` rozwijane tylko w ścieżce programu.
- Hasło to pierwsza linia standardowego wyjścia komendy (końcowe `\r` usuwane, spacje zostają). Komenda ma terminal dla swoich pytań (passphrase GPG, odblokowanie sejfu) i komunikatów o błędach.
- Kiedy jest uruchamiana: przy SFTP dopiero, gdy klucz i agent nie zadziałały, i tylko jeśli serwer przyjmuje logowanie hasłem; przy FTP przed pierwszym połączeniem, raz na przebieg.
- Nieudana komenda (kod wyjścia różny od 0, brak programu, pusta pierwsza linia) i hasło odrzucone przez serwer dają komunikat, a potem ihadrop pyta o hasło jak zwykle (bez terminala przebieg się kończy). Log przebiegu zapisuje, że hasło przyszło z komendy, nigdy samo hasło ani wyjście komendy.
- Przykłady:
  - `pass` (Linux, także bez środowiska graficznego): `["pass", "show", "hosting/prod"]`. `gpg-agent` pamięta passphrase GPG przez `default-cache-ttl` sekund (przedłużane przy użyciu, najwyżej do `max-cache-ttl`), ustawiane w `~/.gnupg/gpg-agent.conf`, więc wpisujesz ją raz na kilka godzin.
  - Bitwarden CLI: `["bw", "get", "password", "<id wpisu>"]` po `bw unlock` (sesja z `BW_SESSION` jest dziedziczona).
  - libsecret: `["secret-tool", "lookup", "service", "ihadrop-prod"]` (wymaga działającego keyringu, zwykle w sesji graficznej).
  - Pęk kluczy macOS: `["security", "find-generic-password", "-w", "-s", "ihadrop-prod"]`.
  - Windows: pliku `.cmd`/`.bat` (np. `bw` zainstalowany przez npm) nie da się uruchomić bez shella; użyj `.exe`, np. `["pwsh", "-NoProfile", "-Command", "Get-Secret ihadrop-prod -AsPlainText"]` (moduł SecretManagement).
- Komenda działa z twoimi uprawnieniami; kto może edytować twój plik prywatny, może ją zmienić, tak samo jak `privateKey`.

## Wdrażanie

```
ihadrop stage            # ostatni merge HEAD^1..HEAD albo pytanie z podpowiedzią z lokalnego logu
ihadrop prod A..B        # jawny zakres
ihadrop prod <commit>    # pojedynczy commit
```

Domyślny zakres wymaga, by `HEAD` był merge commitem wypchniętym do `origin/<branch>`, a lokalny log wdrożeń (`deploys.jsonl`) albo nic nie wiedział o tym środowisku, albo mówił, że ostatnie wdrożenie skończyło się na pierwszym rodzicu merge'a. W przeciwnym razie ihadrop pokazuje ostatnie commity i pyta (i mówi, czy lokalna gałąź jest za origin, wtedy `git pull`, czy przed nim, wtedy `git push`). Gdy log zna ostatnie wdrożenie na to środowisko i jest ono przodkiem `origin/<branch>`, pytanie podpowiada wszystko jeszcze niewdrożone, `<ostatnio wdrożony>..origin/<branch>` z liczbą commitów: Enter ją przyjmuje. Jeśli wszystko jest już wdrożone, ihadrop to mówi. Na liście ostatnich commitów `|` oznacza commity ze scalonej gałęzi bocznej (zakres od takiego commita do commita z głównej linii to zwykle pomyłka), a ostatnio wdrożony commit ma etykietę. `q` albo `Esc` przerywa; bez podpowiedzi pusta linia pyta ponownie. Log jest per maszyna: wdrożeń zrobionych gdzie indziej albo ręcznie w nim nie ma, a sprawdzenie i tak pokaże pliki już będące na serwerze jako już wgrane. Bieżąca gałąź musi być równa `branch` środowiska, a koniec zakresu wypchnięty. Początek zakresu musi być przodkiem jego końca; żeby wrócić do starszego stanu, zrób commit z revertem i wdróż go. Treść wysyłanych plików pochodzi z obiektów gita, nigdy z katalogu roboczego. Ścieżki z `..`, pustym segmentem, `\` lub `:` nigdy nie są wgrywane (trafiają do pominiętych).

1. **Sprawdzenie.** Każdy plik z zakresu jest pobierany z serwera i klasyfikowany (po kilka naraz). Jeśli log na tej maszynie mówi, że ostatnie wdrożenie na to środowisko skończyło się przed początkiem tego zakresu, ostrzeżenie o luce podaje liczbę commitów pomiędzy: pliki zmienione tylko w nich nie trafią na serwer z tym zakresem. Log jest lokalny, więc zignoruj ostrzeżenie, jeśli wdrożył je ktoś inny. Wypisywane są też pliki tymczasowe pozostawione na serwerze przez wcześniejszy, przerwany przebieg (usuń je ręcznie).
2. **Decyzja.** Widzisz cel (`użytkownik@host:port webroot (środowisko)`) i podsumowanie, każdy rozjazd rozstrzygasz osobno, potwierdzasz usunięcia, na końcu wpisujesz słowo potwierdzenia (cel i plan są pokazane jeszcze raz tuż nad nim). Cokolwiek innego przerywa bez zmian.
3. **Wgranie.** Najpierw lokalna kopia serwerowych wersji nadpisywanych i usuwanych plików. Każdy plik jest sprawdzany ponownie tuż przed zapisem, wgrywany jako plik tymczasowy, sprawdzany jeszcze raz i podmieniany przez rename z zachowaniem trybu istniejącego pliku. Plik zmieniony w międzyczasie na serwerze wymaga twojej decyzji (`o` overwrite, `s` skip, `q` quit). ihadrop nigdy nie podąża za symlinkiem na serwerze ani go nie podmienia (trafia do rozjazdów). Gdy połączenie z serwerem zostanie zerwane, przebieg od razu się zatrzymuje: raport mówi o tym na początku, wypisuje pliki, które mogły się zmienić (sprawdź je ręcznie), i te, których nie próbowano zmieniać. Uwaga: plik tymczasowy + rename tworzy nowy plik, więc podmieniony plik dostaje użytkownika SFTP jako właściciela i traci twarde dowiązania oraz ACL; przenoszone są tylko bity uprawnień. Wdrożenie nie jest atomowe dla całego zestawu plików: każdy plik jest podmieniany osobno, więc w trakcie wgrywania (albo po błędzie) strona może przez chwilę działać na mieszance starych i nowych plików.
4. **Weryfikacja.** Każdy wgrany plik jest pobierany i porównywany, każdy usunięty musi zniknąć. Początek tego etapu ogłasza osobna linia, a postęp pokazuje licznik (`weryfikuję 1200/8141`); przy tysiącach plików może to trwać wiele minut. Na koniec przypomnienia (upgrade modułu, czyszczenie cache). PHP OPcache może jeszcze przez chwilę serwować stary kod: zresetuj go, jeśli serwer nie sprawdza zmian w plikach. Każdy przebieg jest też dopisywany do dziennika `deploys.jsonl` obok kopii (nie jest wypisywany na ekran).

### Rozjazdy

Dla każdego rozjazdu wybierasz: `d` diff (serwer vs wersja bazowa, serwer vs docelowa), `o` overwrite (nadpisz), `s` skip (pomiń), `q` quit (przerwij całość, także `Esc`). Klawisze są takie same w każdym języku interfejsu (tłumaczone są tylko opisy). Nie ma odpowiedzi domyślnej. Pominięte pliki zostają nietknięte i trafiają do raportu. Diffy pomijają CR na końcu linii; gdy różnią się też końce linii, mówi o tym linia nad diffami.

Plik tekstowy, który od wersji bazowej albo docelowej różni się tylko końcami linii (CRLF a LF, porównanie po zamianie CRLF na LF po obu stronach, jak w audycie), nie jest pytaniem: dostaje wersję docelową, z kopią jak każde nadpisanie (plik usunięty w gicie trafia do usunięć do potwierdzenia). Sprawdzenie pokazuje takie pliki osobną listą, plan nad słowem potwierdzenia podaje ich liczbę, a raport kończy się linią "Nadpisano plików różniących się tylko końcami linii: N". Plik jest tekstowy, gdy w pierwszych 8000 bajtach nie ma bajtu NUL (reguła gita).

Kody wyjścia: 0 gotowe lub nic do zrobienia, 1 błąd lub nieudany przebieg, 2 błąd użycia, 3 przerwano.

## Rollback

```
ihadrop rollback                  # lista kopii tego projektu
ihadrop rollback stage/2026-11-15_120000
ihadrop rollback 2026-11-15_120000   # tylko gdy id jest unikalne między środowiskami
```

Raport wdrożenia podaje dokładną komendę. Rollback przywraca nadpisane pliki, usuwa nowe i odtwarza usunięte (z bitami uprawnień, które miały), z tymi samymi krokami: sprawdzenie, decyzja, wgranie, weryfikacja. Działa też po nieudanym lub przerwanym przebiegu: `manifest.json` jest zapisywany przed pierwszą zmianą i na końcu, a wynik każdego pliku jest na bieżąco dopisywany do `journal.jsonl` w katalogu kopii (oba zapisy są utrwalane na dysku); sprawdzenie pomija pliki, które są wciąż w stanie sprzed wdrożenia. Uwaga: rollback przerwanego przebiegu wykonany po udanym ponownym wdrożeniu przywraca też stan sprzed plików wgranych przez to ponowne wdrożenie (zawsze są pokazane i wymagają potwierdzenia). Pliki, których nie da się przywrócić (brak kopii), są pokazane przed pierwszym pytaniem i w linii planu; taki rollback kończy się błędem. Środowisko i host kopii muszą zgadzać się z bieżącą konfiguracją, a webroot musi być tym, dla którego zrobiono kopię, inaczej odmowa. Kopie leżą w `~/.local/share/ihadrop/backups/<project>/<env>/<id>/` (`$XDG_DATA_HOME`, jeśli ustawione). Zawierają kopie plików z serwera (konfigurację, być może sekrety): trzymaj ten katalog prywatnie. Sprzątanie: `ihadrop prune` (zob. "Dane lokalne").

## Log przebiegu

```
ihadrop log                       # przebiegi tego projektu, najnowsze pierwsze, z tym, jak się skończyły
ihadrop log 2026-11-15_120000     # co zrobił dany przebieg, krok po kroku
```

Każde wdrożenie, rollback, audyt i skan, który doszedł do wczytania konfiguracji, zapisuje log, także przebieg, który nic nie zmienił, został przerwany albo skończył się błędem: cel, wynik sprawdzenia, każde pytanie z twoją odpowiedzią, każdy wgrany lub usunięty plik, początek weryfikacji oraz koniec (status, zmienione pliki, błędy, pliki niepróbowane, weryfikacja, kopia). Raport końcowy podaje id logu. Log jest zapisywany na bieżąco, więc przy zabitym procesie widać, co się stało do tej chwili (stan każdego pliku jest w journalu kopii). Sekrety nigdy nie trafiają do logu: przy haśle klucza lub haśle zapisywane jest tylko, że o nie pytano; przy słowie potwierdzenia tylko, czy pasowało. Logi leżą w `~/.local/share/ihadrop/logs/<projekt>/` (`$XDG_DATA_HOME`, jeśli ustawione), jedna linia JSON na zdarzenie. Błąd zapisu logu nigdy nie zatrzymuje przebiegu; raport to zgłasza. Logi przebiegów można wyłączyć (`ihadrop config logs off`, zob. "Dane lokalne"); wtedy przebieg nie zapisuje logu i raport o tym mówi. Środowisko nie może nazywać się `log`.

## Audyt

```
ihadrop audit                     # audyty tego projektu, najnowsze pierwsze
ihadrop audit stage               # porównanie każdego pliku na serwerze z repo
```

`ihadrop audit <env>` wypisuje każdy plik w webroocie z jego hashem i porównuje tę listę z `origin/<branch>` środowiska (najpierw pobieranym). Wymaga SSH z wykonywaniem poleceń (samo konto SFTP albo FTP nie wystarczy; ihadrop mówi to wprost i niczego nie wgrywa na serwer) oraz PHP na serwerze.

1. ihadrop sprawdza, czy da się uruchamiać polecenia, i pyta, zanim cokolwiek wgra: pokazuje cel, tymczasowy skrypt `ihadrop-audit.php` i miejsce: obok webroota (w katalogu nadrzędnym: poza webrootem, więc zwykle niedostępny przez HTTP), albo w webroocie, jeśli do katalogu nadrzędnego nie da się pisać. W obu przypadkach skrypt odmawia działania poza PHP CLI (żądanie HTTP dostaje 404 i nic więcej), jest wgrywany z uprawnieniami 600 i nigdy nie nadpisuje istniejącego pliku. Odpowiedź to `y` albo `n`, bez domyślnej; cokolwiek innego to ponowne pytanie. Odmowa = nic nie trafia na serwer. W pliku odpowiedzi klucz to `"auditScript": true`.
2. Skrypt jest uruchamiany przez SSH, tylko czyta pliki i wypisuje listę na standardowe wyjście (na serwerze nie powstaje żaden plik).
3. Skrypt jest od razu usuwany, także po błędzie i Ctrl+C, a usunięcie jest sprawdzane: raport to podaje. Jeśli usunięcia nie da się potwierdzić, pogrubiona czerwona linia podaje ścieżkę do ręcznego usunięcia. Ścieżka skryptu jest zapisywana lokalnie przed wgraniem, więc następny audyt albo wdrożenie na to środowisko ostrzega, dopóki pozostawiony skrypt istnieje. Jeśli w wybranym miejscu już jest plik `ihadrop-audit.php`, audyt zatrzymuje się bez nadpisywania i bez usuwania.

Dwa opcjonalne ustawienia w pliku projektu: `php` per środowisko (interpreter PHP, domyślnie `php` z PATH serwera, np. `/usr/local/php81/bin/php`, gdy domyślny jest za stary) i `auditExclude` (wzorce jak w `exclude`, tylko dla audytu). Skrypt pomija te wpisy już na serwerze (także wzorce z `*` i `?`, np. `modules/*/_dev`; tylko `**` zostaje dla porównania lokalnego), więc duże katalogi nie są nawet czytane. Dla PrestaShopa:

```json
{
  "auditExclude": ["/img", "/upload", "/download", "/var", "/cache"],
  "environments": { "prod": { "php": "/usr/local/php81/bin/php" } }
}
```

Raport wypisuje pliki według kategorii:

- **starsza wersja z repo**: serwer ma wersję pliku, która jest w historii gita tej ścieżki (niewdrożona zmiana); z commitem, który tę wersję wprowadził (najstarszy zwykły commit z nią, merge tylko gdy żaden inny jej nie ma), jego datą i tematem. Historia jest czytana z gałęzi, gałęzi zdalnych i tagów (bez stasha).
- **wersja z gałęzi niescalonej z wdrażaną**: jak wyżej, ale commita nie ma w `origin/<branch>` (hotfix z nigdy niescalonej gałęzi, funkcja wdrożona z innej gałęzi). Może być nowsza albo starsza od wersji z gałęzi; wdrożenie gałęzi nadpisze ją w obu przypadkach. Z maksymalnie trzema gałęziami albo tagami, które zawierają ten commit, i datą ostatniej zmiany ścieżki w `origin/<branch>`, żeby było widać kierunek. Audyty zapisane przed tą kategorią pokazują takie pliki jako starsze, z oznaczeniem "wersja z innej gałęzi, niescalona z origin/<branch>".
- **zmiana spoza repo**: wersja, której git nigdy nie widział.
- **brak na serwerze**, **tylko na serwerze** (nie ma w repo i repo jej nie ignoruje), **różnią się tylko końce linii** (CRLF vs LF), **nie do odczytu** na serwerze, **dowiązanie symboliczne** (nieporównane). Pliki repo pod katalogiem serwera, który jest dowiązaniem albo nie da się go odczytać, są w tej kategorii z nazwą katalogu, a nie jako brakujące.
- Katalog, którego wszystkie pliki (co najmniej 5) są w tej samej kategorii spośród: zmiana spoza repo, brak na serwerze, tylko na serwerze i końce linii, jest pokazany jedną linią (`modules/extra/ (cały katalog, plików: 612)`); plik audytu zawiera każdą ścieżkę.

Jeśli skrypt się nie powiedzie, raport pokazuje kod wyjścia, wyjście błędów i końcówkę standardowego wyjścia skryptu. Puste wyjście zwykle znaczy, że `php` na serwerze nie jest wersją CLI (np. `php-cgi`): ustaw `php` dla środowiska. Jeśli nie powiedzie się samo porównanie (błąd gita), lista plików z serwera jest już zapisana w pliku audytu podanym w komunikacie błędu, więc nie trzeba niczego wgrywać ponownie, żeby ją obejrzeć.
- Tylko liczone: **zgodne z repo**, **ignorowane przez repo** (`.gitignore`, sprawdzane przez `git check-ignore`), **wykluczone** (`exclude`, `auditExclude` i wykluczenia wbudowane).

Każdy audyt jest zapisywany w `~/.local/share/ihadrop/audits/<projekt>/<env>/<id>.json.gz` (gzip; starsze audyty mogą być zwykłym `.json`, oba są czytane; `$XDG_DATA_HOME`, jeśli ustawione; katalog 700, plik 600) i logowany jak wdrożenie (`ihadrop log`). Środowisko nie może nazywać się `audit`. Kody wyjścia: 0 zrobione, 1 błąd, 3 przerwane (także po odmowie). Zwykły audyt kończy się informacją, kiedy środowisko było ostatnio skanowane (zob. niżej), i komendą.

## Skan bezpieczeństwa

```
ihadrop scan                          # skany tego projektu, od najnowszego
ihadrop scan stage                    # skan serwera
ihadrop scan stage --fetch            # skan, potem pobranie zgłoszonych plików do przeglądu (najpierw pytanie)
ihadrop fetch stage tools/info.php override/classes/x.php   # bez skanu: pobranie tylko tych plików (najpierw pytanie)
ihadrop scan stage --since 30d        # "ostatnio zmienione" sięga 30 dni wstecz (domyślnie 14)
ihadrop scan stage --accept img/p modules/nasz/x.php   # przyjęcie zgłoszonych plików z ostatniego skanu
ihadrop scan stage --unaccept img/p   # usunięcie ich z listy przyjętych
ihadrop audit stage --scan            # audyt i skan w jednym przebiegu (jedno wgranie, jedno przejście po plikach)
ihadrop audit stage --scan --fetch    # to samo, z pobraniem zgłoszonych plików
```

`--accept` i `--unaccept` biorą ścieżki jako argumenty; ścieżka zaczynająca się od `-` wymaga `--` przed nią (`ihadrop scan stage --accept -- -dziwny.php`).

Audyt porównuje tylko pliki śledzone przez gita. Atakujący chowają pliki dokładnie tam, gdzie on nie zagląda: pliki ignorowane, `img/`, `upload/`, `cache/`, backupy w katalogu admina. Skan odpowiada na pytanie "które pliki na serwerze nie mają prawa tam być albo wyglądają na złośliwe". Nie da się obiecać, że wyłapie każdą infekcję: opiera się głównie na regułach strukturalnych (czy ten plik ma prawo tu być), wzorce treści ustalają tylko kolejność. Każdy raport mówi, czego nie sprawdził.

Używa tego samego tymczasowego skryptu co audyt, z tymi samymi zabezpieczeniami (SSH z wykonywaniem poleceń, zgoda, usunięcie zawsze sprawdzane). Przed wgraniem pyta o tryb: `[f]` szybki (domyślny, Enter: nazwy, rozszerzenia, treść plików PHP, JS, `.htaccess` i innych tekstowych do 1 MB) albo `[d]` głęboki (także treść obrazków dowolnego rozmiaru; dłużej, obciąża dysk serwera). W pliku odpowiedzi: `"scanMode": "fast"` albo `"deep"`. Skanowany jest cały webroot, także katalogi z `exclude` i `auditExclude`. Kod, który jest w gicie i jest z nim identyczny, nigdy nie jest zgłaszany (to zadanie audytu).

Reguły w prostych słowach:

- **PHP w katalogu z danymi**: plik PHP (`.php .phtml .phar .php3-8 .phps .inc`, także `x.php.jpg`) w `img/`, `upload/`, `download/`, `cache/`, `var/`, `mails/`, `translations/`, w `backups/import/export` katalogu admina albo w `modules/*/logs`.
- **Ukryty plik PHP** (nazwa od kropki, np. `.defense.php`; poza `.php-cs-fixer.php`, `.php-cs-fixer.dist.php` i `.phpstorm.meta.php`) i **PHP w katalogu szablonów** (`<admin>/themes/`, `themes/*/templates/`, `modules/*/views/templates/`, gdzie są tylko szablony), spoza gita.
- **.htaccess, który uruchamia pliki jako PHP** (PHP przypisany do rozszerzeń innych niż PHP, `SetHandler`/`ForceType` php poza blokiem ograniczonym do plików PHP, `php_value auto_prepend_file`/`auto_append_file`), **.user.ini** z `auto_prepend_file`/`auto_append_file`, **kod PHP w obrazku** (tryb głęboki).
- **Podejrzane wzorce kodu**: `eval` na zdekodowanych danych, polecenia uruchamiane z danymi z żądania, funkcje wywoływane z danych z żądania, budowane nazwy funkcji, napisy pakowane XOR-em, napisy dekodowane bajtowym XOR-em obok `base64_decode`, `include`/`require` na zdekodowanym wyrażeniu albo strumieniu `php://`/`data://`, `~` na zdekodowanym tekście albo napisie z kodami `\x`, łańcuchy `php://filter`, które dekodują, plik PHP zaczynający się jak ZIP, gzip albo obrazek (poliglota), bardzo długie linie.
- **Plik PHP albo JS spoza gita** w dowolnym miejscu webroota (poza generowanymi katalogami cache i standardowym przekierowującym `index.php` PrestaShopa), **dowiązania** w katalogach z danymi albo z nazwą PHP (dowiązanie śledzone przez gita nigdy nie jest zgłaszane; pozostałe są tylko liczone). Zagnieżdżone katalogi `.git` są skanowane, pomijany jest tylko główny `.git`.
- **Ostatnio zmienione**: kod spoza gita albo różny od gita zmieniony w ostatnich 14 dniach (`--since`), pogrupowany po dniu, żeby znaleźć resztę tego, co wrzucono tego samego dnia.

Znaleziska są wypisane od najgroźniejszych, z kategoriami, wzorcami z numerami linii, datą i rozmiarem; katalog z co najmniej 5 plikami jednej kategorii bez wzorców to jedna linia. Na serwerze nic nie jest zmieniane ani usuwane: sprzątanie wdrożeniem z gita albo ręcznie. Skan jest zapisywany w `~/.local/share/ihadrop/scans/<projekt>/<env>/<id>.json.gz` (także przez `audit --scan`, z id audytu) i objęty `ihadrop prune`.

**Przyjęte pliki.** Plik spoza gita, który ma prawo tam być (moduł zainstalowany na serwerze, biblioteka płatności), można przyjąć: `ihadrop scan <env> --accept <ścieżka|katalog>...` bierze pasujące znaleziska z ostatniego zapisanego skanu, pokazuje je i pyta `[y/N]` (tylko w terminalu, bez połączenia). Kolejne skany pomijają przyjęty plik, dopóki jego hasz się nie zmieni; zmieniony jest zgłaszany jako **zmieniony od akceptacji** (najwyższa waga), zniknięty jest odnotowany. Znaleziska bez hasza (np. obrazka) nie da się przyjąć. Lista to `accepted.json` w katalogu skanów środowiska; `prune` nigdy jej nie usuwa.

**Przegląd przez asystenta AI.** Po skanie ze znaleziskami raport kończy się następnym krokiem: `ihadrop scan <env> --fetch` pobiera treść zgłoszonych plików (tylko ich, nigdy przyjętych, obrazki tylko z PHP w środku, każdy do 5 MB, nigdy przez dowiązanie), po pokazaniu listy i pytaniu z liczbą i rozmiarem. Gdy nic się nie kwalifikuje (same obrazki bez PHP, dowiązania albo pliki ponad 5 MB), pytanie nie pada. Przy `audit --scan --fetch` w terminalu część skanu i pytanie o pobranie pojawiają się przed raportem audytu. Trafiają do `~/.local/share/ihadrop/scans/<projekt>/<env>/<id>/files/` (700/600) obok `findings.json`. Pokaż ten katalog i `findings.json` swojemu asystentowi AI (albo przeczytaj sam), potem przyjmij prawidłowe pliki przez `--accept`. Treść jest zawsze czytana z serwera, nigdy z gita. Plik odpowiedzi nigdy nie pobiera.

**Pojedyncze pliki.** `ihadrop fetch <env> <ścieżka>...` pobiera tylko wskazane pliki, bez ponownego skanu: np. plik, który audyt pokazał jako zmieniony poza repo, albo plik obok znaleziska. Ścieżki względem webroota (dopuszczalne `./` na początku albo pełna ścieżka webroota), najwyżej 50 naraz, nie muszą być znaleziskami. Wymaga zapisanego skanu środowiska: pliki trafiają do katalogu tego skanu (`<id>/files/`), a wynik dla każdego jest dopisywany do `<id>/fetched.jsonl`. Przed połączeniem pokazuje każdą ścieżkę z jej kategoriami w tym skanie (albo "nie ma go w znaleziskach tego skanu") i pyta `[y/N]`. Na serwerze nic nie jest wgrywane ani uruchamiane, tylko czytane, na tych samych zasadach co wyżej (tylko zwykłe pliki, nigdy przez dowiązanie, do 5 MB); plik, który już jest w lokalnym katalogu, zostaje, nie jest nadpisywany. Tylko SFTP i terminal (nie z `--answers`). Można wskazać dowolny zwykły plik w webroocie, także konfigurację z sekretami (np. `app/config/parameters.php`): katalog danych trzymaj prywatnie. Logowane jako przebieg pobrania (`ihadrop log`); kod wyjścia 0 zrobione, 3 odmowa albo przerwanie. Środowisko nie może nazywać się `fetch`.

Kody wyjścia: 0 zrobione bez znalezisk, 4 zrobione ze znaleziskami (do skryptów), 1 błąd (także gdy nie dało się usunąć skryptu), 3 przerwane (także przerwane pobieranie: jest niekompletne). Przy `audit --scan` liczy się gorszy wynik z obu części, w kolejności 1, 3, 4, 0.

Czego skan nie sprawdza (wypisane też w każdym raporcie): bazy danych (skimmery w konfiguracji sklepu albo stronach CMS), niczego poza webrootem (cron, `.user.ini` wyżej, konfiguracja serwera), kodu, który jest w gicie i jest z nim identyczny (do tego `ihadrop audit`), treści obrazków w trybie szybkim (w trybie głębokim: krótkiego znacznika `<?=` z mniej niż 8 drukowalnymi znakami po nim w obrazku), wzorców rozbitych na kilka linii, treści plików tekstowych powyżej 1 MB (w `.htaccess` i `.user.ini` powyżej 1 MB sprawdzane są tylko handlery i `auto_prepend_file`; raport wymienia te pliki) i plików o nieznanych rozszerzeniach (decyduje tylko ostatnie rozszerzenie, więc `x.php.bak` nie jest czytany), handlera w bloku `<FilesMatch>` pliku `.htaccess`, którego wzorzec pasuje też do nazwy innej niż PHP (blok jest uznawany za "tylko PHP" na podstawie skończonego zestawu nazw testowych, więc zakotwiczony wzorzec wymieniający nazwę PHP i nazwę spoza PHP może go ukryć), kolejek FIFO i gniazd (nie dają rekordu, nie są zgłaszane), czy trafienia `xor-pack`, `xor-decode` i `long-line` są prawdziwe (wywołują je też biblioteki kryptograficzne i zminifikowane paczki spoza gita; pliki identyczne z gitem nigdy nie są zgłaszane) ani pliku podmienionego w krótkiej chwili między jego sprawdzeniem a pobraniem. Środowisko nie może nazywać się `scan`.

## Dane lokalne

ihadrop trzyma audyty, skany, kopie i logi przebiegów w `~/.local/share/ihadrop/` (`$XDG_DATA_HOME`, jeśli ustawione). Po każdym wdrożeniu, rollbacku, audycie i skanie wypisuje jedną linię z rozmiarem tego katalogu (wszystkie projekty, razem i wg rodzaju) oraz komendami poniżej.

```
ihadrop prune                       # ten projekt: podgląd, potem jedno pytanie [y/N]
ihadrop prune --all                 # wszystkie projekty (działa poza repozytorium)
ihadrop prune --logs --audits --backups --scans   # tylko te rodzaje (domyślnie wszystkie cztery)
ihadrop prune --older-than 30d      # tylko dane starsze niż 30 dni
ihadrop prune --everything          # wszystko w zakresie
ihadrop config logs off             # bez logów przebiegów dla tego projektu
ihadrop config logs off --all       # bez logów przebiegów dla żadnego projektu ("on" włącza z powrotem)
```

- `prune` wymaga terminala. Pokazuje, co usunie albo skompresuje i ile miejsca zwolni, i bez Twojego `y` niczego nie zmienia.
- Reguła domyślna: z audytów zostaje najnowszy na środowisko i najnowszy z raportem (kompletny), reszta jest usuwana (zwykłe audyty `.json` są kompresowane do `.json.gz`); zostaje 5 najnowszych kopii na środowisko oraz każda niezakończona albo taka, która mogła zostawić pliki tymczasowe na serwerze; logi starsze niż 90 dni są usuwane; ze skanów zostaje najnowszy na środowisko, starsze są usuwane razem z pobraną treścią (`<id>/files`, `findings.json`).
- Pozostałości skanów są usuwane, gdy mają ponad godzinę (z `--everything` od razu): pliki tymczasowe zapisywanego skanu (`<id>.json.gz.tmp-*`) i pobrana treść, której plik skanu zniknął (plik skanu usunięto ręcznie: ihadrop zapisuje skan, zanim cokolwiek pobierze, a `prune` usuwa treść przed plikiem skanu).
- Z `--older-than <N>d` znika wszystko z wybranych rodzajów starsze niż N dni, poza najnowszym audytem, najnowszym audytem z raportem, najnowszym skanem i najnowszą kopią każdego środowiska oraz kopiami niezakończonymi, nieczytelnymi lub takimi, które mogły zostawić pliki tymczasowe na serwerze. `--everything` zdejmuje także tę ochronę i, gdy obejmuje kopie, każe wpisać `delete` (potem `ihadrop rollback` nie ma z czego przywracać).
- `prune` nigdy nie rusza, także z `--everything`: rekordów skryptów audytu pozostawionych na serwerze, `backups/<projekt>/deploys.jsonl` ani listy przyjętych plików `scans/<projekt>/<env>/accepted.json`.
- `config logs` zapisuje `logs` w pliku prywatnym projektu (musi istnieć) albo, z `--all`, w `~/.config/ihadrop/_global.json`. Ustawienie projektu wygrywa z globalnym; domyślnie logi są włączone. Kopie, journale i audyty zapisują się niezależnie od tego.

## Plik odpowiedzi (`--answers`)

Potwierdzenia są tylko dla człowieka: wymagają prawdziwego terminala na stdin i stdout, nie ma `--yes`, a przekierowane wejście jest odrzucane. Jedyny wyjątek to plik odpowiedzi JSON:

```
ihadrop stage --answers answers.json
```

Dozwolony tylko, gdy środowisko ma `"allowNonInteractive": true` w pliku prywatnym albo host to `localhost`, `127.0.0.1` lub `::1`. W innym wypadku odmowa. Każda brakująca lub nieoczekiwana odpowiedź to wybór bezpieczny (przerwij, nie usuwaj, odrzuć klucz hosta).

Uwaga: wyjątek dla localhost patrzy tylko na skonfigurowany host. Dostaje go też tunel SSH do prawdziwego serwera (`ssh -L 2222:serwer:22`, host `127.0.0.1`), a wspólny plik projektu może ustawić `host` na `localhost`. Plików odpowiedzi przez tunel używaj tylko świadomie, a `allowNonInteractive` włączaj celowo, dla konkretnego środowiska:

```json
{
  "range": "A..B",
  "hostKeyFingerprint": "SHA256:...",
  "confirmWord": "stage",
  "confirmDeletes": true,
  "drift": { "path/to/file.php": "overwrite" },
  "concurrent": { "path/to/other.php": "skip" }
}
```

## Język

Komunikaty po angielsku lub polsku. Kolejność: `language` w pliku prywatnym (`en` lub `pl`), potem `LC_ALL`, `LC_MESSAGES`, `LANGUAGE` (jego pierwszy wpis), `LANG` (wszystko zaczynające się od `pl` wybiera polski).

## Przerywanie

Pierwsze Ctrl+C (albo `Esc` przy pytaniu) przerywa przebieg czysto: na serwerze nic się już nie zmienia. Żaden nowy plik nie jest zaczynany, plik w trakcie wgrywania nie trafia na swoje miejsce (jego plik tymczasowy jest usuwany), a każdy plik pozostawiony bez zmian jest wypisany jako niepróbowany. Dokończona zostaje tylko zmiana już wysłana na serwer (trwający rename albo usunięcie). To, co zmieniono przed Ctrl+C w trakcie wgrywania, jest jeszcze weryfikowane. Ctrl+C w trakcie weryfikacji zatrzymuje tylko weryfikację: pliki są już na miejscu, raport podaje, ile zweryfikowano, a przebieg kończy się jako przerwany (kod wyjścia 3), więc przy podpowiadaniu domyślnego zakresu nie liczy się jako ostatnie wdrożenie. Żeby dokończyć sprawdzenie, uruchom ten sam zakres jeszcze raz: pliki, które są na miejscu, zostaną pokazane jako już wgrane i nie będą wgrywane ponownie. Tak samo po `q` przy pytaniu o plik zmieniony w międzyczasie, po zerwaniu połączenia albo po nieoczekiwanym błędzie. Zamknięty terminal (SIGHUP) albo SIGTERM działają tak samo. Drugie Ctrl+C to wyjście awaryjne: proces ginie od razu i może zostawić na serwerze pliki `*.ihadrop-tmp-*`. Ich nazwy są zapisywane w journalu kopii przed uploadem, więc następny przebieg dla tego środowiska wypisze te, które nadal tam są. Ctrl+C w trakcie łączenia albo logowania kończy próbę od razu.

## Diagnostyka i ograniczenia

- `IHADROP_DEBUG=1 ihadrop ...` wypisuje stos wywołań nieoczekiwanego błędu.
- `privateKey` musi być ścieżką bezwzględną albo zaczynać się od `~/`. Na Windows najpierw próbowany jest agent OpenSSH (`\\.\pipe\openssh-ssh-agent` albo `SSH_AUTH_SOCK`, jeśli ustawiony), potem Pageant; nie było to jeszcze testowane na Windows.
- Wgrywane są do 4 plików naraz (sprawdzenie i weryfikacja czytają po SFTP 32 naraz, po FTP do 8, ale nie więcej niż jest połączeń w `connections`). Pytania do ciebie, linie postępu i journal kopii idą pojedynczo, a plik w ścieżce, której dotyczy też inny plik z przebiegu (`x` i `x/y`), czeka na niego.
- Plik jest podmieniany przez plik tymczasowy w tym samym katalogu, więc użytkownik SFTP potrzebuje prawa zapisu w katalogu, nie tylko do pliku.
- Rollback odmawia, gdy host środowiska różni się od zapisanego w kopii. Jeśli host zmienił nazwę (ten sam serwer), ustaw na czas rollbacku stary `host` dla tego środowiska w pliku prywatnym.
- Diff rozjazdu dłuższy niż 400 linii na stronę jest ucinany na ekranie.
- Ścieżka na serwerze, gdzie katalog zastąpiono plikiem (albo odwrotnie), nie jest obsługiwana specjalnie: pojawia się jako rozjazd albo błąd, nigdy nie jest po cichu nadpisywana.
- ihadrop nigdy nie ustawia bitu wykonywania: nowy plik dostaje domyślny tryb serwera, a istniejący zachowuje swój. Plik, który w wdrażanym zakresie stał się wykonywalny w gicie, jest wypisany przy sprawdzeniu i ponownie w przypomnieniach po wgraniu: zrób `chmod +x` na serwerze samodzielnie.
- Jeden plik na serwerze, którego nie da się odczytać, zatrzymuje całe sprawdzenie (nic nie jest zmieniane); popraw uprawnienia i uruchom ponownie.
- Kopie plików są zapisywane pod ścieżką pliku: na lokalnym systemie plików bez rozróżniania wielkości liter (Windows, domyślnie macOS) dwa pliki z serwera różniące się tylko wielkością liter trafiłyby do jednej kopii. Unikaj takich nazw.

## Skill dla Claude Code

`skill/SKILL.md` uczy Claude Code pracy z ihadrop w dowolnym projekcie: składnia komend, gdzie leżą dane lokalne i jak je czytać, co znaczą kategorie audytu i skanu. Claude przygotowuje komendy, a uruchamiasz je Ty: skill zabrania mu łączyć się z serwerami i obchodzić potwierdzenia. Instalacja: `ln -s <repo>/skill ~/.claude/skills/ihadrop`.

## Testy

```
npm test                    # testy jednostkowe, bez sieci
npm run test:integration    # testy SFTP, FTP/FTPS, audytu i end-to-end CLI
```

Testy integracyjne wymagają Dockera. Uruchamiają `atmoz/sftp` na `127.0.0.1:2222`, kontener ssh+php na `127.0.0.1:2223` i vsftpd z TLS na `127.0.0.1:2121` (porty pasywne 21100-21110), wszystkie nasłuchujące wyłącznie na `127.0.0.1`, używają tymczasowych katalogów HOME i XDG i usuwają kontener po zakończeniu. Nigdy nie kieruj testów ani prób na prawdziwy serwer.

## Licencja

MIT, zob. [LICENSE](LICENSE).
