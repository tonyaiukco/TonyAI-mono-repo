> **Redacted copy.** The reference customer's and its companies' names are replaced with examples, because this
> repository is public; every figure, formula and other word is as signed. The owner keeps the signed original
> (SHA-256 `d5033a69f93ce8d5dce0919914b636aa4e1eb464c99251cd19d0951c1514e58c`).

# TONYAI — Hesaplama Motoru (`Calculation Engine`) Sapma Analizi ve Düzeltilmiş Kesin Spesifikasyon (`v2.1`)

**Doküman Kodu:** `TONY-CALC-ENGINE-SPEC-V2.1`  
**Tarih:** 26 Kasım 2026  
**Hazırlayan:** Nebil Arda Gökceviz (CEO & Baş Gözden Geçiren)  
**Referans Doğrulama Dosyası:** `ÖRNEK ENERJİ A.Ş. V8-2.xlsx` (Resmi 2025 Envanteri — Tüm Formüller Satır Satır Doğrulandı)  
**Amaç:** Yazılımda gözlemlenen binde $5$ ($\approx 0,5\%$) civarındaki hesaplama sapmalarının kök nedenlerini gidermek, Yangın Söndürme Sistemleri ve Tüplerinin (Sabit + Taşınabilir + Dolum + Kapsam Dışı KKT/Köpüklü) hesaplama kurallarını netleştirmek ve Excel ile **sıfır sapma ($\pm 0,0001\%$)** üretecek kesin hesaplama motoru kurallarını belirlemek.

---

## 1. Sapma Kök Neden Analizi (Excel vs. Önceki MD Karşılaştırması)

`ÖRNEK ENERJİ A.Ş. V8-2.xlsx` içindeki tüm formüller ile önceki MD dokümanımız satır satır karşılaştırıldığında **6 somut sapma kaynağı** tespit edilmiştir:

| # | Modül / Kalem | Tespit Edilen Hata / Farklılık | Yarattığı Sapma | Kesin Çözüm (`v2.1`) |
| :---: | :--- | :--- | :---: | :--- |
| **1** | **Hareketli Yanma (`1.2`) Birleşik Faktör Tablosu** | Önceki MD Bölüm 4.4'teki "Birleşik Eşdeğer ($\text{kgCO}_2\text{e/L}$)" sütununda `ON ROAD (Diesel)` için $2,668403$ (gerçeği **$2,666195$**), `ON ROAD (LPG)` için $1,656513$ (gerçeği **$1,655666$**), `OFF ROAD (Gasoline)` için $2,277722$ (gerçeği **$2,277026$**), `OFF ROAD (Diesel)` için $2,907271$ (gerçeği **$2,905286$**) yazılmıştı. Yuvarlanmış birleşik katsayılar doğrudan çarpıldığında sapma oluşuyor. | **$+0,31$ ile $+0,83$ binde** | Yazılım asla yuvarlanmış birleşik $\text{kgCO}_2\text{e/L}$ kullanmamalı; her zaman $\text{Miktar} \times \text{Yoğunluk} \times \text{NCV} \times 4,184 \times 10^{-9} \times (\text{EF}_{\text{CO}_2} \times 1 + \text{EF}_{\text{CH}_4} \times 27 + \text{EF}_{\text{N}_2\text{O}} \times 273)$ zincirini çalıştırmalıdır. |
| **2** | **Kalori Çarpanı Tutarsızlığı ($4,184$ vs $4,1868$)** | Excel'in `1.1 Doğalgaz` ve `1.2 Hareketli Yanma` sayfaları **$4,184\text{ kJ/kcal}$** kullanırken, `1.1 Diğer Sabit Yanmalar` (Jeneratör Dizel/Benzin) sayfası **$4,1868\text{ kJ/kcal}$** ($4186,8 / 10^{12}$) kullanmaktadır. | **$+0,67$ binde** ($0,067\%$) | Tüm yakıt modüllerinde tek standart olarak **$4,184\text{ kJ/kcal}$** sabitlenir (Excel'deki `1.1 Diğer Sabit Yanmalar` sayfasındaki $4186,8$ istisnası bilinçli olarak $4,184$'e standardize edilmiştir). |
| **3** | **Doğalgaz (`1.1`) BOTAŞ GCV Düzeltme Oranı ($9155 / \text{GCV}_{\text{fatura}}$)** | Excel'in `1.1 Doğalgaz` sayfasındaki $1.991$ satırın tamamı $M \times (9155 / \text{GCV}_{\text{fatura}}) \times 8250 \times 4,184 \times 10^{-9}$ formülüyle çalışır. Yazılımda $(9155 / \text{GCV}_{\text{fatura}})$ atlanıp düz $8.250$ kullanıldığında toplam doğalgazda **$+21,01$ binde ($+2,10\%$)**, altın vektörde $8.078,668$ yerine yuvarlanmış $8.080$ girildiğinde **$+0,17$ binde** sapma oluşur. | **$+0,17$ ile $+21,01$ binde** | $\text{Sm}^3$ girişinde iki net mod tanımlanır: (a) Fatura GCV girilirse $\text{Efektif NCV} = 8250 \times (9155 / \text{GCV}_{\text{fatura}})$, (b) GCV girilmezse varsayılan $\text{NCV} = 8.250\text{ kcal/Sm}^3$ (elle revize edilebilir). |
| **4** | **Şebeke Kaçağı (`1.4 Atmosfere Kaçan Gazlar`) Sabit vs. Şirket Bazlı Yoğunluk/$\text{CH}_4$** | Önceki MD'de yalnızca Şirket A'nın değerleri ($0,7409$ ve $92\%$) tek sabit gibi verilmişti. Oysa Excel'de her dağıtım şirketinin kendi yıllık fiili yoğunluğu ($0,73068$–$0,75000$) ve $\text{CH}_4$ oranı ($0,92$–$0,96$) vardır. Tek sabit kullanıldığında Şirket B'de $+0,55$, Şirket C'de $-0,95$, Şirket D'de $-1,32$, Şirket E'de $-2,52$, Şirket F'de $+3,08$, Şirket G'de $-6,77$, Şirket H'de $-14,41$, Şirket I'da $-53,29$ binde (toplamda **$-17,85$ binde**) sapma çıkar. Ayrıca $273/288$ yerine $273,15/288,15$ kullanılırsa $+0,03$ binde fark oluşur. | **$0,55$ ile $53,29$ binde** | $\text{Stdm}^3 \rightarrow \text{Sm}^3$ çevrimi tam olarak $\times (273 / 288)$ yapılır. Yoğunluk ve $\text{CH}_4$ oranı son kullanıcıya kapalı kalır, ancak **`super_admin` / iştirak bazlı sabit profil** olarak (varsayılan $0,7409$ ve $0,92$) tanımlanabilir olmalıdır. |
| **5** | **Soğutucu ve Söndürme Gazları (`1.4 Sızıntı`) GWP Hataları ve Eksik Gazlar** | Önceki MD Bölüm 4.6'da **`R-410A`** için $2.256$ (Excel kesin değeri **$2.255,5$** $\rightarrow +0,22$ binde) ve **$\text{SF}_6$** için yanlışlıkla $25.200$ (IPCC AR6 & Excel kesin değeri **$24.300$** $\rightarrow +37,0$ binde) yazılmıştı. Ayrıca Excel'de aktif kullanılan `R-134yf` ($1,0$), `R-600A` ($3,0$) ve `R-123` ($77,0$) gazları MD'de eksikti. | **$+0,22$ ile $+37,0$ binde** | Aşağıdaki Bölüm 2.5'te tüm soğutucu ve yangın söndürücü gazların **IPCC AR6 & Excel doğrulanmış kesin GWP tablosu** güncellenmiştir. |
| **6** | **Ara Basamak Yuvarlaması (Intermediate Rounding)** | Ara basamakta $\text{TJ}$ değerinin 4 haneye yuvarlanması (ör. $0,0024996956$ yerine $0,0025$ alınması) küçük faturalarda **binde $1$–$5$** sapmaya yol açar. | **$1$ ile $5$ binde** | Motor tüm ara çarpımları **tam `IEEE 754 float64` (double precision)** ile yapmalı; yuvarlama **yalnızca UI gösteriminde ve rapor çıktısında** uygulanmalıdır. |

---

## 2. Düzeltilmiş Kesin Hesaplama Motoru Mantığı (`v2.1`)

### 2.1. Genel Hesaplama Sabitleri ve Hassasiyet Kuralı
* **Hassasiyet:** Tüm ara hesaplamalarda ($\text{TJ}$, $\text{kgCO}_2$, $\text{kgCH}_4$, $\text{kgN}_2\text{O}$) yuvarlama **YASAKTIR** (tam `float64`). Sonuç $\text{tCO}_2\text{e}$ olarak veritabanında en az 6 ondalık basamakla saklanır, arayüzde 2 veya 4 basamak gösterilir.
* **Kalori $\rightarrow$ Enerji Sabiti:** $1\text{ kcal} = 4,184\text{ kJ} \implies 1\text{ kcal} = 4,184 \times 10^{-9}\text{ TJ}$
* **Elektrik / Gaz $\text{kWh} \rightarrow \text{TJ}$ Sabiti:** $1\text{ kWh} = 3,6 \times 10^{-6}\text{ TJ}$
* **IPCC AR6 GWP (100 Yıllık):**
  * $\text{CO}_2 = 1,0$
  * $\text{N}_2\text{O} = 273,0$
  * $\text{CH}_4\text{ (Yanma — Sabit \& Hareketli)} = 27,0$
  * $\text{CH}_4\text{ (Kaçak — Fugitive Şebeke)} = 29,8$ *(Legacy $27,9$ aktif hesapta KULLANILMAZ)*

---

### 2.2. Modül 1 — Sabit Yanma (`Scope 1: Stationary Combustion`)

#### A) Doğalgaz (`Natural Gas`, `TR`)
* **Giriş Birimleri:** $\text{Sm}^3$ (ana birim), $\text{m}^3$ (zorunlu `volumeCorrectionFactor` ile $\text{Sm}^3 = \text{m}^3 \times \text{VCF}$), $\text{kWh (doğal gaz)}$ (zorunlu `cvBasis = NET`; `GROSS` ise `HTTP 422` Fail-Closed).
* **Enerji Formülü ($\text{TJ}$, Net CV):**
  * **Eğer $\text{Sm}^3$ (veya $\text{m}^3 \times \text{VCF}$) girildiyse:**
    * *Durum 1 (Fatura GCV girildiyse — Örnek Enerji tam uyumlu mod):*  
      $$\text{Efektif\_NCV} = 8250 \times \frac{9155}{\text{GCV}_{\text{fatura}}}$$
      $$\text{TJ} = \text{Miktar}_{\text{Sm}^3} \times \text{Efektif\_NCV} \times 4,184 \times 10^{-9}$$
    * *Durum 2 (Fatura GCV girilmediyse — Standart / Elle Revize NCV modu):*  
      $$\text{TJ} = \text{Miktar}_{\text{Sm}^3} \times \text{NCV} \times 4,184 \times 10^{-9}$$
      *(Varsayılan $\text{NCV} = 8.250\text{ kcal/Sm}^3$, kullanıcı elle revize edebilir)*
  * **Eğer $\text{kWh (doğal gaz)}$ ve `cvBasis = NET` girildiyse:**  
    $$\text{TJ} = \text{Miktar}_{\text{kWh}} \times 3,6 \times 10^{-6}$$
* **Emisyon Formülü ($\text{tCO}_2\text{e}$):**
  * $\text{tCO}_2 = \frac{\text{TJ} \times 56100 \times 1}{1000}$
  * $\text{tCH}_4\text{e} = \frac{\text{TJ} \times 1 \times 27}{1000}$
  * $\text{tN}_2\text{Oe} = \frac{\text{TJ} \times 0,1 \times 273}{1000}$
  * $\text{tCO}_2\text{e} = \text{tCO}_2 + \text{tCH}_4\text{e} + \text{tN}_2\text{Oe}$ *(Bileşik katsayı: $56.154,3\text{ kgCO}_2\text{e/TJ}$)*

#### B) Diğer Sabit Yanma Yakıtları (`TR`, `cvBasis = NET`)
* **Enerji Formülü ($\text{TJ}$):**
  * Birim `Litre` ise: $\text{TJ} = \text{Miktar}_{\text{L}} \times \text{Yoğunluk (kg/L)} \times \text{NCV (kcal/kg)} \times 4,184 \times 10^{-9}$
  * Birim `kg` ise: $\text{TJ} = \text{Miktar}_{\text{kg}} \times \text{NCV (kcal/kg)} \times 4,184 \times 10^{-9}$ *(Önemli: Birim `kg` iken yoğunlukla çarpılmaz!)*

| Yakıt Türü | Birim | Yoğunluk | NCV ($\text{kcal/kg}$ veya $\text{kcal/Sm}^3$) | $\text{EF CO}_2$ ($\text{kg/TJ}$) | $\text{EF CH}_4$ ($\text{kg/TJ}$) | $\text{EF N}_2\text{O}$ ($\text{kg/TJ}$) | Kesin Çarpan ($\text{kgCO}_2\text{e/birim}$, $4,184$ ile) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Doğalgaz** | $\text{Sm}^3$ | — | $8.250$ | $56.100$ | $1,0$ | $0,1$ | **$1,938334$** *(NCV=$8.250$ iken)* |
| **Dizel (Sabit)** | `Litre` | $0,830\text{ kg/L}$ | $10.200$ | $74.100$ | $3,0$ | $0,6$ | **$2,633422$** |
| **Benzin (Sabit)** | `Litre` | $0,735\text{ kg/L}$ | $10.400$ | $69.300$ | $3,0$ | $0,6$ | **$2,224216$** |
| **LPG (Sabit)** | `kg` | — | $10.900$ | $63.100$ | $1,0$ | $0,1$ | **$2,880190$** |
| **Kömür** | `kg` | — | $6.100$ | $98.300$ | $10,0$ | $1,5$ | **$2,526194$** |
| **LNG** | `kg` | — | $8.250$ | $64.200$ | $3,0$ | $0,6$ | **$2,224506$** |
| **Fuel Oil** | `kg` | — | $9.600$ | $77.400$ | $3,0$ | $0,6$ | **$3,118712$** |

---

### 2.3. Modül 2 — Hareketli Yanma (`Scope 1: Mobile Combustion`, `TR`)
* **Zorunlu Alan:** Araç Modu (`Vehicle Type`) boş bırakılamaz (`HTTP 422`).
* **Enerji Formülü ($\text{TJ}$):** $\text{TJ} = \text{Miktar}_{\text{L}} \times \text{Yoğunluk (kg/L)} \times \text{NCV (kcal/kg)} \times 4,184 \times 10^{-9}$
* **Emisyon Formülü ($\text{tCO}_2\text{e}$):** $\text{tCO}_2\text{e} = \frac{\text{TJ} \times (\text{EF}_{\text{CO}_2} \times 1 + \text{EF}_{\text{CH}_4} \times 27 + \text{EF}_{\text{N}_2\text{O}} \times 273)}{1000}$

| Araç / Yakıt Modu | Birim | Yoğunluk ($\text{kg/L}$) | NCV ($\text{kcal/kg}$) | $\text{EF CO}_2$ | $\text{EF CH}_4$ | $\text{EF N}_2\text{O}$ | Kesin $\text{kgCO}_2\text{e/TJ}$ | Kesin $\text{kgCO}_2\text{e/L}$ (Excel Doğrulandı) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`ON ROAD (Gasoline)`** | `Litre` | $0,735$ | $10.400$ | $69.300$ | $25,0$ | $8,0$ | $72.159,0$ | **$2,307825$** |
| **`ON ROAD (Diesel)`** | `Litre` | $0,830$ | $10.200$ | $74.100$ | $3,9$ | $3,9$ | $75.270,0$ | **$2,666195$** *(Eski MD'deki $2,668403$ düzeltildi)* |
| **`ON ROAD (LPG)`** | `Litre` | $0,560$ | $10.900$ | $63.100$ | $62,0$ | $0,2$ | $64.828,6$ | **$1,655666$** *(Eski MD'deki $1,656513$ düzeltildi)* |
| **`OFF ROAD (Gasoline)`** | `Litre` | $0,735$ | $10.400$ | $69.300$ | $50,0$ | $2,0$ | $71.196,0$ | **$2,277026$** *(Eski MD'deki $2,277722$ düzeltildi)* |
| **`OFF ROAD (Diesel)`** | `Litre` | $0,830$ | $10.200$ | $74.100$ | $4,15$ | $28,6$ | $82.019,85$ | **$2,905286$** *(Eski MD'deki $2,907271$ düzeltildi)* |

---

### 2.4. Modül 3 — Atmosfere Kaçan Doğalgaz (`Scope 1: Fugitive Natural Gas`)
* **Giriş Birimi:** $\text{Stdm}^3$ ($15^\circ\text{C}$ standart hacim).
* **Sıcaklık Düzeltmesi ($15^\circ\text{C} \rightarrow 0^\circ\text{C}$):**
  $$\text{Sm}^3_{0^\circ\text{C}} = \text{Stdm}^3 \times \frac{273}{288}$$
  *(Kesin oran $273/288 = 0,9479166667$; $273,15/288,15$ KULLANILMAZ)*
* **Emisyon Formülü ($\text{tCO}_2\text{e}$):**
  $$\text{kgCH}_4 = \text{Sm}^3_{0^\circ\text{C}} \times \text{Yoğunluk (kg/Sm}^3) \times \text{CH}_4\text{\_Oranı}$$
  $$\text{tCO}_2\text{e} = \frac{\text{kgCH}_4}{1000} \times 29,8 \quad (\text{CO}_2 = 0,\; \text{N}_2\text{O} = 0)$$
* **Parametre Yönetimi:** `Yoğunluk` ve `CH4_Oranı` veri giriş ekranında son kullanıcıya (`data_entry`) kapalıdır. Varsayılan profil $\text{Yoğunluk} = 0,7409\text{ kg/Sm}^3$, $\text{CH}_4\text{\_Oranı} = 0,92$ olup; `super_admin` bağlı şirket ayarlarından iştirak bazlı yıllık ortalama fiili değerleri (ör. Şirket I için $0,75$ ve $0,96$) tanımlayabilmelidir.

---

### 2.5. Modül 4 — Soğutucu Akışkanlar ve Yangın Söndürücüler (`Scope 1: Refrigerants & Fire Suppression`)

#### A) Ortak Hesaplama Formülü (Kurulu Kapasite Sızıntısı + Yıllık Dolum/Boşalma)
Hem soğutma/iklimlendirme ekipmanları hem de yangın söndürme sistemleri/tüpleri **yıllık** olarak aynı iki bileşenli formülle hesaplanır:
$$\text{Sızıntı\_tCO}_2\text{e} = \frac{\text{Adet} \times \text{Birim\_Kapasite\_kg} \times \text{Kaçak\_Oranı} \times \text{GWP}}{1000}$$
$$\text{Dolum\_tCO}_2\text{e} = \frac{\text{Dolum\_veya\_Boşalan\_Miktar\_kg} \times \text{GWP}}{1000}$$
$$\text{Toplam\_tCO}_2\text{e} = \text{Sızıntı\_tCO}_2\text{e} + \text{Dolum\_tCO}_2\text{e}$$

*(Not: Yıl içinde bakım, tatbikat veya yangın müdahalesi nedeniyle boşalan ve yeniden doldurulan gazın $100\%$'ü atmosfere salındığı için `Dolum_tCO2e` bileşeninde kaçak oranıyla çarpılmaz, doğrudan $\text{GWP}$ ile çarpılır).*

#### B) Yangın Söndürme Sistemleri ve Tüpleri — Özel İş Kuralları (`Fire Suppression & Extinguishers`)
1. **Sabit Yangın Söndürme Sistemleri (`Fixed Fire Suppression Systems` — Veri Merkezi, Pano Odası vb.):**
   * **Varsayılan Yıllık Kaçak Oranı:** **$2,0\%$** ($0,02$) *(Örnek Enerji V8-2 `EF Tablolar` Tablo 2 & IPCC 2006 Vol. 3 Ch. 7)*.
   * **Tipik Gazlar:** `FM200 (HFC-227ea)` ($\text{GWP} = 3.600,0$), $\text{CO}_2$ ($\text{GWP} = 1,0$), `Novec 1230 (FK-5-1-12)` ($\text{GWP} = 0,114$ — IPCC AR6).
2. **Taşınabilir Yangın Söndürme Tüpleri (`Portable Fire Extinguishers`):**
   * **Varsayılan Yıllık Kaçak Oranı:** **$4,0\%$** ($0,04$) *(Örnek Enerji V8-2 `EF Tablolar` Tablo 2)*.
   * **Tipik Gaz:** $\text{CO}_2$ ($\text{GWP} = 1,0$).
3. **Sera Gazı İçermeyen Tüpler — Kapsam Dışı (`Zero-GHG`) Kuralı:**
   * **KKT (Kuru Kimyevi Toz / ABC Tozu)**, **Köpüklü (AFFF)** ve **Sulu** yangın söndürme tüpleri sera gazı içermez ($\text{GWP} = 0$).
   * Kullanıcı envanterde bunları seçerse motor $0\text{ tCO}_2\text{e}$ (veya `Kapsam Dışı / Sera Gazı İçermez`) olarak kaydeder; kesinlikle $\text{CO}_2$ tüpü gibi hesaplamaya dahil edilmez.
4. **Geçerli Kanıt Dokümanları (`K5` Kararı Uyarınca):**
   * Kurulu kapasite bazlı hesaplamalarda fatura aranmaz; *İmzalı Yangın Ekipman Envanter Listesi*, *Periyodik Basınç/Bakım Kontrol Formu* veya *Dolum/Tatbikat Servis Tutanağı* kanıt olarak kabul edilir.

#### C) Tüm Cihaz Tipleri Varsayılan Yıllık Kaçak Oranları (Örnek Enerji V8-2 `EF Tablolar` Tablo 2)
* **Yangın Söndürme Sistemi (Sabit):** **$2,0\%$** ($0,02$)
* **Yangın Söndürme Tüpü (Taşınabilir):** **$4,0\%$** ($0,04$)
* **Transformatör Kesici Gazı ($\text{SF}_6$):** **$0,01\%$** ($0,0001$)
* **Klima (Split / Ofis):** **$1,0\%$** ($0,01$)
* **Su Sebili:** **$0,1\%$** ($0,001$)
* **Buzdolabı:** **$0,1\%$** ($0,001$)
* **Chiller:** **$2,0\%$** ($0,02$)
* **Araç Kliması (Mobile AC):** **$15,0\%$** ($0,15$)
* **Taşınabilir Klima:** **$10,0\%$** ($0,10$)

#### D) Düzeltilmiş Kesin AR6 GWP Tablosu (Excel `EF Tablolar` Doğrulandı)
* $\text{CO}_2 = 1,0$ | `Novec 1230 (FK-5-1-12)` $= 0,114$ | `R-134yf` $= 1,0$ | `R-600A` $= 3,0$ | `R-123` $= 77,0$ | `R-32` $= 771,0$ | `R-134a` $= 1.530,0$ | `R-22 (HCFC-22)` $= 1.960,0$ | **`R-410A` $= 2.255,5$** *(Eski MD'deki $2.256$ düzeltildi)* | `FM200 (HFC-227ea)` $= 3.600,0$ | `R-404A` $= 4.728,0$ | **$\text{SF}_6 = 24.300,0$** *(Eski MD'deki $25.200$ düzeltildi)* | `KKT / Köpük / Su` $= 0$ *(Kapsam Dışı)*

---

### 2.6. Modül 5 — Şebeke Elektriği (`Scope 2: Electricity`, `TR`)
* **Giriş Birimi:** `kWh (elektrik)` veya `MWh (elektrik)` ($\times 1000$).
* **Yıl Bazlı TR Şebeke Faktörleri (ETKB EVCED):**
  * `2024`: **$0,442\text{ kgCO}_2\text{e/kWh}$**
  * `2025` & `2026` (`D07` onaylı gecikmeli yıl): **$0,434\text{ kgCO}_2\text{e/kWh}$**
* **İkili Raporlama Formülleri:**
  * $\text{Location\_tCO}_2\text{e} = \frac{\text{Şebeke\_kWh} \times \text{EF}}{1000}$
  * $\text{Market\_tCO}_2\text{e}$: Eğer sertifika (`I-REC`/`YEK-G`) veya tedarikçi faktörü girildiyse $\frac{(\text{Şebeke\_kWh} - \text{Sertifika\_kWh}) \times \text{EF}_{\text{tedarikçi}}}{1000}$; piyasa verisi **girilmediyse** `null` döner ve ekranda **"Piyasa bazlı sonuç bulunmamaktadır"** yazar.

---

## 3. Sıfır Sapma ($0,0000\%$) Doğrulama Altın Vektörleri (`v2.1`)

Yazılım ekibi bu 9 referans testi çalıştırdığında aşağıdaki **6 ondalık basamaklı** sonuçlarla birebir eşleşmelidir:

| # | Kategori | Girdi | Parametre | Kesin Beklenen Sonuç ($\text{tCO}_2\text{e}$) |
| :---: | :--- | :--- | :--- | :---: |
| **GV-1** | **Elektrik (`TR`, 2025/2026)** | $4.180,559066\text{ kWh}$ | $\text{EF} = 0,434$ | **$1,814363\text{ tCO}_2\text{e}$** |
| **GV-2** | **Elektrik (`TR`, 2024)** | $4.180,559066\text{ kWh}$ | $\text{EF} = 0,442$ | **$1,847807\text{ tCO}_2\text{e}$** |
| **GV-3** | **Doğalgaz (`TR`, 2025 — GCV Düzeltmeli)** | $73,95310345\text{ Sm}^3$ | $\text{GCV}_{\text{fatura}} = 9.349,174 \rightarrow \text{Efektif NCV} = 8.078,668$ | **$0,140369\text{ tCO}_2\text{e}$** |
| **GV-4** | **Doğalgaz (`TR`, 2025 — Varsayılan NCV)** | $100,00\text{ Sm}^3$ | $\text{NCV} = 8.250$ (Sabit) | **$0,193833\text{ tCO}_2\text{e}$** |
| **GV-5** | **Hareketli Yanma — Benzin (`TR`, 2025)** | $15.973,75\text{ Litre}$ | `ON ROAD (Gasoline)` ($2,307825\text{ kg/L}$) | **$36,864618\text{ tCO}_2\text{e}$** |
| **GV-6** | **Hareketli Yanma — Dizel (`TR`, 2025)** | $3.784,51\text{ Litre}$ | `ON ROAD (Diesel)` ($2,666195\text{ kg/L}$) | **$10,090240\text{ tCO}_2\text{e}$** |
| **GV-7** | **Şebeke Kaçağı (`TR`, 2025)** | $84.783,36\text{ Stdm}^3$ | $\times (273/288) \times 0,7409 \times 0,92 \times 29,8$ | **$1.632,467220\text{ tCO}_2\text{e}$** |
| **GV-8** | **Sabit Yangın Söndürme Sistemi (`FM200`)** | $40\text{ kg}$ kurulu kapasite | `Yangın Söndürme Sistemi` ($2\%$), $\text{GWP} = 3.600$ | **$2,880000\text{ tCO}_2\text{e}$** |
| **GV-9** | **Taşınabilir Yangın Tüpü ($\text{CO}_2$) + Dolum** | $10\text{ adet} \times 5\text{ kg}$ ($50\text{ kg}$) + $5\text{ kg}$ dolum | `Yangın Söndürme Tüpü` ($4\%$ sızıntı $= 2\text{ kg}$) + $5\text{ kg}$ dolum, $\text{GWP} = 1,0$ | **$0,007000\text{ tCO}_2\text{e}$** *(Dolumsuz: $0,002000$)* |