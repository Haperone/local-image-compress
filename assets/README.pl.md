# Local Image Compress

Kompresuj pliki PNG i JPEG bezpośrednio w magazynie Obsidian na komputerze i na urządzeniach mobilnych, bez usług chmurowych i API. Zmniejsz miejsce zajmowane przez obrazy o 30–70% bez utraty jakości.

Na telefonach i tabletach wtyczka działa z limitami bezpiecznymi dla urządzeń mobilnych: jeden worker kompresji i pliki wejściowe do 25 MB / 50 megapikseli; większe pliki są pomijane z jasnym powodem. Otwieranie folderów kopii zapasowych w menedżerze plików systemu pozostaje dostępne tylko na komputerze.

Read in your language: [English](https://github.com/Haperone/local-image-compress/blob/main/README.md) • [العربية](https://github.com/Haperone/local-image-compress/blob/main/assets/README.ar.md) • [Deutsch](https://github.com/Haperone/local-image-compress/blob/main/assets/README.de.md) • [Español](https://github.com/Haperone/local-image-compress/blob/main/assets/README.es.md) • [فارسی](https://github.com/Haperone/local-image-compress/blob/main/assets/README.fa.md) • [Français](https://github.com/Haperone/local-image-compress/blob/main/assets/README.fr.md) • [Bahasa Indonesia](https://github.com/Haperone/local-image-compress/blob/main/assets/README.id.md) • [Italiano](https://github.com/Haperone/local-image-compress/blob/main/assets/README.it.md) • [Nederlands](https://github.com/Haperone/local-image-compress/blob/main/assets/README.nl.md) • [Polski](https://github.com/Haperone/local-image-compress/blob/main/assets/README.pl.md) • [Português](https://github.com/Haperone/local-image-compress/blob/main/assets/README.pt.md) • [Português (Brasil)](https://github.com/Haperone/local-image-compress/blob/main/assets/README.pt-br.md) • [Русский](https://github.com/Haperone/local-image-compress/blob/main/assets/README.ru.md) • [ไทย](https://github.com/Haperone/local-image-compress/blob/main/assets/README.th.md) • [Türkçe](https://github.com/Haperone/local-image-compress/blob/main/assets/README.tr.md) • [Українська](https://github.com/Haperone/local-image-compress/blob/main/assets/README.uk.md) • [Tiếng Việt](https://github.com/Haperone/local-image-compress/blob/main/assets/README.vi.md) • [日本語](https://github.com/Haperone/local-image-compress/blob/main/assets/README.ja.md) • [한국어](https://github.com/Haperone/local-image-compress/blob/main/assets/README.ko.md) • [中文简体](https://github.com/Haperone/local-image-compress/blob/main/assets/README.zh-cn.md) • [中文繁體](https://github.com/Haperone/local-image-compress/blob/main/assets/README.zh-tw.md)

![Local Image Compress features](https://raw.githubusercontent.com/Haperone/local-image-compress/main/assets/Features.gif)

### Spis treści
- [Funkcje](#funkcje)
- [Obsługiwane formaty](#obsługiwane-formaty)
- [Ustawienia](#ustawienia)
- [Jak to działa](#jak-to-działa)
- [Przechowywanie danych i kopie zapasowe](#przechowywanie-danych-i-kopie-zapasowe)
- [Automatyzacja](#automatyzacja)
- [Współpraca z Paste Image Rename](#współpraca-z-paste-image-rename)
- [Prywatność i zachowanie zewnętrzne](#prywatność-i-zachowanie-zewnętrzne)
- [Wskazówki](#wskazówki)
- [Częste pytania](#częste-pytania)
- [Licencja](#licencja)

### Funkcje
- **Kompresja lokalna**: obrazy PNG i JPEG są kompresowane lokalnie.
- **Polecenia**:
  - **Kompresuj wszystkie obrazy w notatce**: przetwarza obrazy używane lub przywołane w aktywnej notatce.
  - **Kompresuj wszystkie obrazy w folderze**: pozwala wybrać folder i kompresuje wszystkie obsługiwane obrazy poza folderem wyjściowym.
  - **Kompresuj wszystkie obrazy w magazynie**: skanuje cały magazyn poza folderem wyjściowym.
  - **Przenieś skompresowane pliki**: przenosi wyniki do lokalizacji oryginałów. Wcześniej tworzy kopię wersji oryginalnej i skompresowanej.
- **Automatyzacja**:
  - Automatycznie kompresuj nowe pliki po dodaniu
  - Kompresuj w tle po bezczynności, gdy liczba nieskompresowanych obrazów osiągnie próg
- **Interfejs i wygoda**:
  - Menu kontekstowe plików i folderów
  - Wskaźnik oszczędzonego miejsca ze szczegółową podpowiedzią
  - Wskaźnik postępu na pasku stanu
- **Bezpieczeństwo i niezawodność**:
  - Pamięć podręczna przetworzonych plików z kopiami
  - Kopie zapasowe przed przeniesieniem skompresowanych plików, z automatycznym usuwaniem

### Obsługiwane formaty
- PNG (potok WASM `imagequant`)
- JPEG/JPG (potok WASM `mozjpeg`)

WebP, GIF, BMP, HEIC/HEIF i AVIF są celowo pomijane w tej wersji, ponieważ wtyczka nie zawiera ich koderów.

### Ustawienia

| Ustawienie | Opis | Typ/zakres | Domyślnie |
|---|---|---|---|
| Jakość PNG (min-maks) | Zakres jakości stratnej kwantyzacji PNG | 1-100 (np. `65-80`) | `65-80` |
| Jakość JPEG | Jakość kompresji JPEG | 1-95 | `85` |
| Dozwolone katalogi główne | Ścieżki względne, w których można kompresować. Puste = cały magazyn | lista ciągów | puste |
| Folder wyjściowy | Folder zapisu skompresowanych plików | ciąg | `Compressed` |
| Oszczędzaj zasoby | Kompresuj po jednym obrazie i ogranicz równoczesne sprawdzanie plików. Jakość pozostaje bez zmian. | wartość logiczna | `false` |
| Automatycznie kompresuj nowe pliki | Kompresuj nowe obrazy po dodaniu | wartość logiczna | `false` |
| Kompresja w tle | Kompresuj w tle podczas bezczynności | wartość logiczna | `true` |
| Próg kompresji w tle | Liczba nieskompresowanych obrazów wymagana do automatycznego startu | 10-1000 | `50` |
| Próg bezczynności | Minuty bez aktywności przed rozpoczęciem kompresji w tle | 1-60 minut | `2` |
| Automatyczna retencja kopii | Automatycznie usuń stare kopie sprzed przeniesienia | wartość logiczna | `false` |
| Przechowuj kopie, dni | Usuń kopie przenoszenia starsze niż N dni, gdy retencja jest włączona | 1-365 | `30` |
| Automatycznie przenoś skompresowane pliki | Przy starcie przenieś pliki do lokalizacji oryginałów i zastąp je | wartość logiczna | `false` |
| Próg automatycznego przenoszenia | Liczba gotowych plików uruchamiająca automatyczne przenoszenie | 1-1000 | `50` |


### Jak to działa
1. Skompresowane pliki są zapisywane w `Compressed` z zachowaniem pierwotnej struktury ścieżek.
2. Pamięć podręczna zapisuje przetworzone pliki i ich pierwotne rozmiary, aby zapobiec ponownej kompresji i poprawnie obliczać oszczędność.
3. „Przenieś skompresowane pliki” przenosi pliki z `Compressed` do pierwotnych lokalizacji, jeśli oryginał znajduje się w dozwolonym katalogu. Wcześniej tworzona jest kopia.

Przed ręcznym uruchomieniem serii sprawdź szacowaną oszczędność miejsca. Możesz wstrzymać, wznowić lub anulować kolejkę. W ustawieniach znajdziesz powody pominięcia plików w ostatniej serii tej sesji oraz oszczędności według folderu i formatu.

Przed ręcznym przeniesieniem sprawdź, które pliki zostaną zastąpione i ile miejsca zajmie kopia zapasowa. Możesz sprawdzić historię bez wprowadzania zmian i porównać kopię z bieżącą historią przed potwierdzeniem przywrócenia.

Bardzo małe pliki są zwykle pomijane (`<5KB` dla PNG i `<10KB` dla JPEG).

Kontrakt platform jest jawny: desktop przyjmuje dane do `100 MB / 100 MP`; urządzenia mobilne do `25 MB / 50 MP` i używają jednego workera kompresji. Większe dane są pomijane przed pełnym przetwarzaniem.

### Przechowywanie danych i kopie zapasowe
- **Główna pamięć podręczna:** przechowywana w folderze wtyczki.
- **Kopie pamięci podręcznej:** w `Vault/.local-image-compress/backups/cache/`; przechowywanych jest maksymalnie 50 plików.
- **Kopie obrazów:** w `Vault/.local-image-compress/backups/originals/`; tworzone przed zastąpieniem oryginałów.
- **Przywracanie pamięci podręcznej (`restore parity`):** kopie pamięci podręcznej można przywracać na desktopie i urządzeniach mobilnych. Tylko otwieranie folderu w systemowym menedżerze plików jest dostępne wyłącznie na desktopie.
- **Odzyskiwanie migracji (`durable migration journal`):** przed kwarantanną starszych danych wtyczka zapisuje metadane odzyskiwania; podczas uruchamiania uzgadnia przerwane migracje bez cichego usuwania konfliktujących bajtów.

### Automatyzacja
- Włączenie „Kompresji w tle” udostępnia dwa suwaki:
  - Próg kompresji w tle: 10–1000 obrazów, domyślnie 50.
  - Próg bezczynności: 1–60 minut, domyślnie 2.
- Włączenie „Przechowuj kopie, dni” pokazuje suwak okresu retencji.
- Włączenie „Automatycznie przenoś skompresowane pliki” pokazuje próg liczby plików. Przy starcie przenoszenie rozpoczyna się, gdy liczba plików w `Compressed` osiągnie lub przekroczy próg.

### Współpraca z Paste Image Rename

Podczas kompresji lub przenoszenia ta wtyczka tymczasowo wyłącza `obsidian-paste-image-rename`. Ochrony nie można wyłączyć, ponieważ powiązanie skompresowanego wyniku z oryginałem wymaga, by inna wtyczka nie zmieniła nazwy nowego pliku.

<details>
<summary>Dlaczego ta ochrona jest potrzebna</summary>

Dlaczego jest potrzebna:

- Paste Image Rename rejestruje obsługę `vault.on("create")`, która uruchamia się dla każdego obrazu dodanego do magazynu około sekundy po jego utworzeniu. Zawsze obsługuje nazwy zaczynające się od `Pasted image `, a wszystkie inne obrazy, gdy włączono „Handle all attachments”.
- Kopie zapisywane w folderze wyjściowym uruchamiają tę obsługę. Przy aktywnym widoku Markdown zmienia ona nazwę wyniku i zrywa powiązanie potrzebne do przenoszenia albo pokazuje okno zmiany nazwy dla każdego pliku. Bez aktywnego widoku pokazuje `Error: No active file found` dla każdego pliku i zalewa interfejs błędami podczas przetwarzania grupowego.
- Obsidian nie udostępnia publicznego API, którym jedna wtyczka może wstrzymać inną. Tymczasowe wyłączenie tylko tej wtyczki jest jedynym niezawodnym rozwiązaniem.

Bezpieczna obsługa:

- Dotyczy tylko znanego identyfikatora `obsidian-paste-image-rename` i tylko podczas kompresji lub przenoszenia.
- Wtyczka jest potem przywracana, w razie potrzeby z ponowieniami, chyba że jej stan zmieni się zewnętrznie. Mechanizm zapisuje, czy sam ją wyłączył, i po takiej zmianie nie próbuje jej przywracać.
- Włączanie i wyłączanie używa wewnętrznego API Obsidian `app.plugins`, ponieważ brak publicznego odpowiednika. Dostępność funkcji jest sprawdzana, a błędy łagodnie obsługiwane.

</details>

### Prywatność i zachowanie zewnętrzne

- **Sieć**: brak żądań sieciowych w czasie działania. Kodeki PNG/JPEG są wbudowane w `main.js`; obrazy nie są wysyłane.
- **Telemetria i reklamy**: brak analityki, telemetrii, raportowania awarii, śledzenia, reklam dynamicznych i samoczynnych aktualizacji.
- **Konta i płatności**: konto, subskrypcja, klucz licencyjny ani płatność nie są potrzebne. Wtyczka nigdy nie otwiera opcjonalnego odnośnika finansowania z manifestu.
- **Pliki magazynu**: wtyczka czyta obsługiwane obrazy wybrane przez polecenia, automatyzację lub dozwolone katalogi. Wyniki zapisuje w skonfigurowanym folderze względnym, a oryginały zastępuje tylko przez opisane przenoszenie ręczne lub automatyczne po utworzeniu kopii.
- **Stan lokalny**: dane pamięci podręcznej są w folderze wtyczki. Kopie pamięci i przenoszenia są w `Vault/.local-image-compress/backups/`.
- **Pliki zewnętrzne**: dane zarządzane przez wtyczkę pozostają w bieżącym magazynie. „Otwórz folder” tylko prosi system o pokazanie opisanych folderów kopii i niczego nie przesyła.
- **Inne wtyczki**: `obsidian-paste-image-rename` może zostać tymczasowo wyłączony jak opisano wyżej, a następnie przywrócony po sprawdzeniu właściciela zmiany stanu.

### Wskazówki
- Rozsądne zakresy jakości: PNG `65-80`, JPEG `75-90`.
- Ustaw „Dozwolone katalogi główne”, aby kompresować tylko foldery takie jak `files/` lub `images/`.
- Używaj kompresji w tle, gdy magazyn zawiera wiele nieskompresowanych obrazów.

### Częste pytania
**Wtyczka zgłasza błąd inicjalizacji modułów WebAssembly.**
Przeładuj wtyczkę. Jeśli błąd się powtórzy, dołącz do zgłoszenia wersję Obsidian, platformę i błąd konsoli.

**Gdzie są zapisywane skompresowane pliki?**
Domyślnie w `Compressed`. Aby zastąpić oryginały, użyj „Przenieś skompresowane pliki”.

**Jak obliczana jest oszczędność?**
Wtyczka porównuje rozmiar oryginału z rozmiarem po kompresji. Jeśli w starszym wpisie brakuje rozmiaru oryginału, znak `~` oznacza wartość szacunkową. Pominięte i nieprzetworzone obrazy nie zwiększają oszczędności.

**Jak zachować ustawienia i historię podczas aktualizacji?**
Pozostaw `data.json` i `tinyLocal-cache.json` w folderze wtyczki. Przy ręcznej aktualizacji zastąp tylko pliki `main.js`, `manifest.json` i `styles.css`.

### Licencja
GPL-3.0-or-later. Licencje i informacje stron trzecich: [THIRD_PARTY_NOTICES.md](https://github.com/Haperone/local-image-compress/blob/main/THIRD_PARTY_NOTICES.md).
