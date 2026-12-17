# Bauxite — خطة البداية

**الفكرة:** تطبيق desktop على macOS، مكتوب بـ **Rust**، قريب من Laravel Herd، بس مبني فوق **OrbStack**.
المواقع والـ PHP و Node و Rust apps كلها تشتغل جوّه OrbStack machine، و Bauxite بيديرها من الماك.
فولدر المشاريع **يختاره المستخدم** (مش لازم يبقى `~/www`).

المحرّك الموجود في `~/www/orb-dev` (nginx catch-all، شهادات `.test`، `orb-rust`، اختيار نسخ PHP و Node) هيتنقل لـ Bauxite على مراحل. البداية من اكتشاف OrbStack والـ machines.

## الـ Stack

- **Tauri 2**: الـ core كله Rust (اكتشاف OrbStack، تشغيل أوامر `orb`، الـ state، الإعدادات)، والـ UI بـ webview (React + TS).
  - لو عاوز الـ UI نفسه Rust كمان، فيه بدايل native زي `iced` أو `egui`، بس Tauri أسرع في الواجهات وفيه menu bar و updater جاهزين.
- Crates أساسية: `tokio` و `serde`/`serde_json` (لقراءة `orb list -f json`) و `thiserror` و `tauri-plugin-shell` و `tauri-plugin-store` (الإعدادات) و `tauri-plugin-dialog` (اختيار الفولدر).

## المرحلة 1 (البداية): OrbStack والـ machines

### 1.1 هل OrbStack موجود؟
الفحص بالترتيب:
1. `/Applications/OrbStack.app` موجود؟
2. `orb` و `orbctl` موجودين في الـ PATH؟ (عادةً في `/usr/local/bin`، والتطبيق ما بيورّثش الـ PATH بتاع الـ shell، فلازم نفحص المسارات دي صريح.)
3. `orb version` للنسخة.
4. `orbctl status` للحالة: `Running` أو `Stopped` أو غيرهم.

النتيجة enum في Rust:
```rust
enum OrbState { NotInstalled, Installed { version: String, running: bool } }
```

### 1.2 لو مش متسطّب
- لو Homebrew موجود: نعرض أمر `brew install --cask orbstack` وننفّذه بعد موافقة المستخدم، ونعرض الـ output live.
- لو مش موجود: زر يفتح صفحة تحميل OrbStack الرسمية في المتصفح.
- بعد التسطيب نعيد الفحص تلقائي (polling كل كام ثانية لحد ما `orb` يظهر).
- لو متسطّب بس واقف: زر **Start** (`orbctl start`).

### 1.3 لو موجود: الـ machines
- `orb list -f json` بيرجّع لكل machine: `name` و `state` و `image.distro`/`version`/`arch` و `os_release.pretty_name` و `config.default_username`. نعملها `struct Machine` بـ serde.
- العرض: كارت لكل machine فيه الاسم والتوزيعة والحالة، وأزرار Start/Stop (`orb start <name>` / `orb stop <name>`).
- **إنشاء machine جديدة** لو مفيش: اختيار التوزيعة والاسم، وبعدها `orb create ubuntu <name>`.
- نحفظ الـ machine المختارة في الإعدادات.

### 1.4 اقتراح الحاجات اللي تتسطّب جوّه الـ machine
- **الفحص:** script واحد يتنفّذ بـ `orb -m <name> sh -c '…'` ويطلع JSON بالموجود:
  - `nginx -v`، و `ls /etc/php` و `php -v` لكل نسخة، و `node -v`، و `composer --version`، و `redis-server -v`، و `mysql`/`psql`، و `cargo -V`/`rustup`، و `git`، و `zsh`.
- **الكتالوج (static في الـ app):** كل عنصر ليه اسم ووصف وأمر فحص وأمر تسطيب، وإيه اللي محتاجه:

  | العنصر | ليه | محتاج |
  |---|---|---|
  | nginx | تقديم المواقع `.test` | — |
  | PHP (8.x، تختار النسخ) + fpm + extensions | مواقع Laravel/PHP | sury repo |
  | Composer | Laravel | PHP |
  | Node (LTS) | Vite / `laravel dev` | NodeSource |
  | Rust toolchain (rustup) | تطبيقات Laravel for Rust | build-essential |
  | Redis | queues/cache | — |
  | MySQL / PostgreSQL | قواعد بيانات | — |
  | zsh + oh-my-zsh | راحة الـ shell | — |

- **الاقتراح:** نقارن الكتالوج بالموجود ونعرض "متسطّب" أو "مقترح" أو "اختياري". نعلّم الأساسي (nginx و PHP و Composer و Node) كمقترح لو ناقص. ونكتشف من فولدر المشاريع إيه المطلوب: لو فيه `Cargo.toml` نقترح Rust، ولو فيه `composer.json` نقترح PHP، ولو فيه `package.json` نقترح Node.
- **التسطيب:** المستخدم يختار، وننفّذ أوامر التسطيب (من `vm/stack.sh` و `vm/provision.sh` و `vm/versions.py` في orb-dev) جوّه الـ machine، ونعرض التقدّم والـ logs. المرحلة دي من غير إعداد مواقع لسه.

### 1.5 اختيار فولدر المشاريع
- dialog لاختيار الفولدر، ويتحفظ في الإعدادات (الافتراضي `~/www` لو موجود).
- نعرض قايمة الفولدرات اللي جوّاه ونوع كل مشروع (PHP/Rust/Node/static). عرض بس، من غير `.test` لسه.

**نهاية المرحلة 1:** تفتح Bauxite، فتعرف إن OrbStack موجود ولا لأ وتسطّبه أو تشغّله، وتشوف الـ machines وتختار واحدة أو تنشئ واحدة، وتشوف اقتراحات التسطيب وتسطّب اللي عاوزه، وتختار فولدر المشاريع.

## المراحل الجاية (ملخص)

2. **المواقع `.test`:** dnsmasq و CA في الـ Keychain والشهادة و nginx catch-all، بس على **الفولدر المختار** (orb-dev عامل `~/www` ثابت، و nginx بيوصل للفولدر عن طريق mount OrbStack لـ `/Users/...`). ومعاها watcher على الفولدر (بـ `notify` crate في التطبيق بدل الـ LaunchAgent).
3. **Rust apps:** ننقل `orb-rust` (on-demand، بورت لكل app، idle stop، صفحة Starting) ونضيف له HTTP API للحالة، والتطبيق يعرض status و restart و logs.
4. **PHP لكل موقع** وتبديل الـ default.
5. **الخدمات والـ logs:** nginx و php-fpm و redis و DB.
6. **Menu bar** وتشغيل مع login، و code signing و notarization و auto-update.

## خطوات أول جلسة شغل

1. `git init` و scaffold بـ Tauri 2 + React + TS في الفولدر ده.
2. `src-tauri/src/orb.rs`: `detect()` و `list_machines()` و `start_machine()` مع unit tests على JSON حقيقي من `orb list -f json`.
3. شاشة Welcome: حالة OrbStack، وبعدها قايمة الـ machines.
4. `probe.sh` والكتالوج، وبعدهم شاشة الاقتراحات.

## أسئلة مفتوحة
- الـ UI: Tauri (webview) ولا Rust native بالكامل (`iced`)؟ توصيتي Tauri.
- orb-dev: ننقل الـ scripts جوّه Bauxite (`resources/vm/`) ونوقف تطوير الريبو القديم؟
- قواعد البيانات جوّه نفس الـ machine ولا containers في OrbStack؟
