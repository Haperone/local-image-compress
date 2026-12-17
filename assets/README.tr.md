# Local Image Compress

PNG ve JPEG dosyalarını bulut hizmetleri veya API kullanmadan doğrudan bilgisayarınızdaki ve mobil cihazlarınızdaki Obsidian kasasında sıkıştırın. Görsellerin kullandığı disk alanını kaliteyi düşürmeden %30–70 azaltın.

Telefon ve tabletlerde eklenti, mobil için güvenli sınırlarla çalışır: tek bir sıkıştırma worker'ı ve en fazla 25 MB / 50 megapiksel giriş dosyası; daha büyük dosyalar açık bir gerekçeyle atlanır. Yedek klasörlerini sistem dosya yöneticisinde açma özelliği yalnızca masaüstünde kullanılabilir.

Read in your language: [English](https://github.com/Haperone/local-image-compress/blob/main/README.md) • [العربية](https://github.com/Haperone/local-image-compress/blob/main/assets/README.ar.md) • [Deutsch](https://github.com/Haperone/local-image-compress/blob/main/assets/README.de.md) • [Español](https://github.com/Haperone/local-image-compress/blob/main/assets/README.es.md) • [فارسی](https://github.com/Haperone/local-image-compress/blob/main/assets/README.fa.md) • [Français](https://github.com/Haperone/local-image-compress/blob/main/assets/README.fr.md) • [Bahasa Indonesia](https://github.com/Haperone/local-image-compress/blob/main/assets/README.id.md) • [Italiano](https://github.com/Haperone/local-image-compress/blob/main/assets/README.it.md) • [Nederlands](https://github.com/Haperone/local-image-compress/blob/main/assets/README.nl.md) • [Polski](https://github.com/Haperone/local-image-compress/blob/main/assets/README.pl.md) • [Português](https://github.com/Haperone/local-image-compress/blob/main/assets/README.pt.md) • [Português (Brasil)](https://github.com/Haperone/local-image-compress/blob/main/assets/README.pt-br.md) • [Русский](https://github.com/Haperone/local-image-compress/blob/main/assets/README.ru.md) • [ไทย](https://github.com/Haperone/local-image-compress/blob/main/assets/README.th.md) • [Türkçe](https://github.com/Haperone/local-image-compress/blob/main/assets/README.tr.md) • [Українська](https://github.com/Haperone/local-image-compress/blob/main/assets/README.uk.md) • [Tiếng Việt](https://github.com/Haperone/local-image-compress/blob/main/assets/README.vi.md) • [日本語](https://github.com/Haperone/local-image-compress/blob/main/assets/README.ja.md) • [한국어](https://github.com/Haperone/local-image-compress/blob/main/assets/README.ko.md) • [中文简体](https://github.com/Haperone/local-image-compress/blob/main/assets/README.zh-cn.md) • [中文繁體](https://github.com/Haperone/local-image-compress/blob/main/assets/README.zh-tw.md)

![Local Image Compress features](https://raw.githubusercontent.com/Haperone/local-image-compress/main/assets/Features.gif)

### İçindekiler
- [Özellikler](#özellikler)
- [Desteklenen biçimler](#desteklenen-biçimler)
- [Ayarlar](#ayarlar)
- [Çalışma şekli](#çalışma-şekli)
- [Veri depolama ve yedekler](#veri-depolama-ve-yedekler)
- [Otomasyon](#otomasyon)
- [Paste Image Rename ile etkileşim](#paste-image-rename-ile-etkileşim)
- [Gizlilik ve dış davranış](#gizlilik-ve-dış-davranış)
- [İpuçları](#i̇puçları)
- [Sık sorulan sorular](#sık-sorulan-sorular)
- [Lisans](#lisans)

### Özellikler
- **Yerel sıkıştırma**: PNG ve JPEG görselleri yerel olarak sıkıştırılır.
- **Komutlar**:
  - **Nottaki tüm görselleri sıkıştır**: etkin notta başvurulan veya kullanılan görselleri işler.
  - **Klasördeki tüm görselleri sıkıştır**: klasör seçtirir ve çıktı klasörü dışındaki desteklenen görselleri sıkıştırır.
  - **Kasadaki tüm görselleri sıkıştır**: çıktı klasörü dışında tüm kasayı tarar.
  - **Sıkıştırılmış dosyaları taşı**: sonuçları özgün konumlara taşır; önce özgün ve sıkıştırılmış sürümleri yedekler.
- **Otomasyon**:
  - Yeni dosyaları eklendiklerinde otomatik sıkıştır
  - Sıkıştırılmamış görsel sayısı eşiğe ulaştığında kullanıcı hareketsizliğinden sonra arka planda sıkıştır
- **Arayüz ve kolaylık**:
  - Dosya ve klasörler için bağlam menüsü
  - Ayrıntılı araç ipucuyla alan tasarrufu göstergesi
  - Durum çubuğu ilerleme göstergesi
- **Güvenlik ve güvenilirlik**:
  - İşlenen dosyaların önbelleği ve önbellek yedekleri
  - Sıkıştırılmış dosyaları taşımadan önce yedekleme ve otomatik silme

### Desteklenen biçimler
- PNG (`imagequant` WASM işlem hattı)
- JPEG/JPG (`mozjpeg` WASM işlem hattı)

WebP, GIF, BMP, HEIC/HEIF ve AVIF, eklenti bu biçimlerin kodlayıcılarını içermediği için bu sürümde bilerek atlanır.

### Ayarlar

| Ayar | Açıklama | Tür/aralık | Varsayılan |
|---|---|---|---|
| PNG kalitesi (min-maks) | Kayıplı PNG niceleme kalite aralığı | 1-100 (örn. `65-80`) | `65-80` |
| JPEG kalitesi | JPEG sıkıştırma kalitesi | 1-95 | `85` |
| İzin verilen kökler | Sıkıştırmaya izin verilen göreli yollar. Boş = tüm kasa | dize listesi | boş |
| Çıktı klasörü | Sıkıştırılmış dosyaların kaydedildiği klasör | dize | `Compressed` |
| Kaynak tasarrufu | Görselleri tek tek sıkıştırır ve eş zamanlı dosya denetimlerini sınırlar. Kalite değişmez. | mantıksal | `false` |
| Yeni dosyaları otomatik sıkıştır | Yeni görselleri eklendiklerinde sıkıştır | mantıksal | `false` |
| Arka plan sıkıştırması | Hareketsizlikte arka planda sıkıştır | mantıksal | `true` |
| Arka plan eşiği | Otomatik başlatma için gereken sıkıştırılmamış görsel sayısı | 10-1000 | `50` |
| Hareketsizlik eşiği | Arka plan sıkıştırmasından önce etkinliksiz dakika | 1-60 dakika | `2` |
| Otomatik yedek saklama | Taşıma öncesi eski yedekleri otomatik sil | mantıksal | `false` |
| Yedekleri tut, gün | Saklama etkinse N günden eski taşıma yedeklerini sil | 1-365 | `30` |
| Sıkıştırılmış dosyaları otomatik taşı | Başlangıçta dosyaları özgün konumlara taşıyıp orijinalleri değiştir | mantıksal | `false` |
| Otomatik taşıma eşiği | Otomatik taşımayı başlatan hazır dosya sayısı | 1-1000 | `50` |


### Çalışma şekli
1. Sıkıştırılmış dosyalar özgün yol yapısı korunarak `Compressed` klasörüne kaydedilir.
2. Önbellek, yinelenen sıkıştırmayı önlemek ve tasarrufu doğru hesaplamak için işlenen dosyaları ve özgün boyutları kaydeder.
3. “Sıkıştırılmış dosyaları taşı”, özgün dosya izin verilen bir kökteyse dosyaları `Compressed` konumundan geri taşır. Önce yedek oluşturulur.

Toplu sıkıştırmayı elle başlatmadan önce tahmini tasarrufu görebilirsiniz. Kuyruğu duraklatabilir, sürdürebilir veya iptal edebilirsiniz. Ayarlarda bu oturumun son toplu işleminde dosyaların neden atlandığını ve klasöre ve biçime göre tasarrufu görebilirsiniz.

Dosyaları elle taşımadan önce hangi dosyaların değiştirileceğini ve yedek için gereken alanı kontrol edin. Geçmişi değiştirmeden inceleyebilir ve geri yüklemeyi onaylamadan önce yedeği mevcut geçmişle karşılaştırabilirsiniz.

Çok küçük dosyalar genellikle atlanır (PNG için `<5KB`, JPEG için `<10KB`).

Platform sözleşmesi açıktır: masaüstü `100 MB / 100 MP` boyutuna kadar, mobil ise tek sıkıştırma workerı ile `25 MB / 50 MP` boyutuna kadar girdileri kabul eder. Daha büyük girdiler tam işlenmeden önce atlanır.

### Veri depolama ve yedekler
- **Ana önbellek:** eklenti klasöründe saklanır.
- **Önbellek yedekleri:** `Vault/.local-image-compress/backups/cache/` içinde saklanır; en fazla 50 dosya tutulur.
- **Görsel yedekleri:** `Vault/.local-image-compress/backups/originals/` içinde saklanır; orijinaller değiştirilmeden önce oluşturulur.
- **Önbellek geri yükleme (`restore parity`):** önbellek yedekleri masaüstü ve mobilde geri yüklenebilir. Yalnızca yedek klasörünü sistem dosya yöneticisinde açmak masaüstüne özeldir.
- **Geçiş kurtarma (`durable migration journal`):** eski veriler karantinaya alınmadan önce eklenti kurtarma meta verisi yazar; başlangıçta kesilen geçişleri çakışan baytları sessizce silmeden uzlaştırır.

### Otomasyon
- “Arka plan sıkıştırması” iki kaydırıcıyı kullanılabilir yapar:
  - Arka plan sıkıştırma eşiği: 10–1000 görsel, varsayılan 50.
  - Hareketsizlik eşiği: 1–60 dakika, varsayılan 2.
- “Yedekleri tut, gün” saklama süresi kaydırıcısını gösterir.
- “Sıkıştırılmış dosyaları otomatik taşı” dosya sayısı eşiğini gösterir. Başlangıçta `Compressed` içindeki sayı eşiğe ulaştığında veya aştığında taşıma başlar.

### Paste Image Rename ile etkileşim

Bu eklenti sıkıştırma veya taşıma sırasında `obsidian-paste-image-rename` eklentisini geçici olarak devre dışı bırakır. Sıkıştırılmış çıktının özgün dosyayla eşleşmesi, yeni dosyaların başka bir eklenti tarafından yeniden adlandırılmamasına bağlı olduğundan bu koruma kapatılamaz.

<details>
<summary>Bu koruma neden gerekli</summary>

Neden gereklidir:

- Paste Image Rename, kasaya eklenen her görsel için oluşturulmasından yaklaşık bir saniye sonra çalışan bir `vault.on("create")` işleyicisi kaydeder. `Pasted image ` ile başlayan adları her zaman, “Handle all attachments” açıksa diğer tüm görselleri işler.
- Çıktı klasörüne yazılan kopyalar bu işleyiciyi tetikler. Etkin Markdown görünümünde çıktıyı yeniden adlandırıp taşıma eşleşmesini bozar veya her dosya için yeniden adlandırma iletişim kutusu gösterir. Etkin görünüm yoksa her dosyada `Error: No active file found` göstererek toplu işlem sırasında arayüzü hatalarla doldurur.
- Obsidian, bir eklentinin diğerini duraklatmasını sağlayan genel API sunmaz. Yalnızca bu eklentiyi geçici olarak kapatmak tek güvenilir çözümdür.

Güvenli işleme:

- Yalnızca bilinen `obsidian-paste-image-rename` kimliği ve yalnızca sıkıştırma veya taşıma sırasında etkilenir.
- Eklenti daha sonra gerekirse yeniden denenerek geri yüklenir; durumu dışarıdan değişirse geri yüklenmez. Koruma, eklentiyi kendisinin kapatıp kapatmadığını kaydeder ve böyle bir değişiklikten sonra geri yüklemeyi denemez.
- Genel eşdeğeri olmadığından etkinleştirme ve devre dışı bırakma Obsidian'ın dahili `app.plugins` API'sini kullanır. Özelliklerin varlığı denetlenir ve hatalar düzgün işlenir.

</details>

### Gizlilik ve dış davranış

- **Ağ**: çalışma zamanında ağ isteği yoktur. PNG/JPEG codec'leri `main.js` içindedir; görseller yüklenmez.
- **Telemetri ve reklamlar**: analiz, telemetri, çökme raporu, izleme, dinamik reklam veya otomatik güncelleme yoktur.
- **Hesaplar ve ödemeler**: hesap, abonelik, lisans anahtarı veya ödeme gerekmez. Eklenti manifestteki isteğe bağlı destek bağlantısına erişmez.
- **Kasa dosyaları**: komutlar, otomasyon veya izin verilen köklerle seçilen görseller okunur. Çıktı yapılandırılan göreli klasöre yazılır; orijinaller yalnızca yedek sonrası belgelenen manuel veya otomatik taşıma ile değiştirilir.
- **Yerel durum**: önbellek eklenti klasöründedir. Önbellek ve taşıma yedekleri `Vault/.local-image-compress/backups/` altındadır.
- **Harici dosyalar**: yönetilen veriler geçerli kasada kalır. “Klasörü aç” yalnızca işletim sisteminden belgelenen klasörleri göstermesini ister, veri aktarmaz.
- **Diğer eklentiler**: `obsidian-paste-image-rename` yukarıda açıklandığı gibi geçici kapatılabilir ve durum değişikliğinin sahibi denetlenerek geri yüklenir.

### İpuçları
- Uygun kalite aralıkları: PNG `65-80`, JPEG `75-90`.
- Yalnızca `files/` veya `images/` gibi klasörleri sıkıştırmak için “İzin verilen kökler”i ayarlayın.
- Kasada çok sayıda sıkıştırılmamış görsel varsa arka plan sıkıştırmasını kullanın.

### Sık sorulan sorular
**Eklenti WebAssembly modüllerinin başlatılamadığını bildiriyor.**
Eklentiyi yeniden yükleyin. Hata tekrarlanırsa rapora Obsidian sürümünü, platformu ve konsol hatasını ekleyin.

**Sıkıştırılmış dosyalar nerede saklanır?**
Varsayılan olarak `Compressed` içinde. Orijinalleri değiştirmek için “Sıkıştırılmış dosyaları taşı”yı kullanın.

**Tasarruf nasıl hesaplanır?**
Eklenti özgün dosya boyutuyla sıkıştırma sonrasındaki boyutu karşılaştırır. Eski bir kayıtta özgün boyut eksikse `~` işareti değerin tahmini olduğunu gösterir. Atlanan veya henüz işlenmeyen görseller tasarruf sağlamaz.

**Güncellerken ayarlarımı ve geçmişimi nasıl korurum?**
`data.json` ve `tinyLocal-cache.json` dosyalarını eklenti klasöründe bırakın. Elle güncellerken yalnızca `main.js`, `manifest.json` ve `styles.css` dosyalarını değiştirin.

### Lisans
GPL-3.0-or-later. Üçüncü taraf lisansları ve bildirimleri: [THIRD_PARTY_NOTICES.md](https://github.com/Haperone/local-image-compress/blob/main/THIRD_PARTY_NOTICES.md).
