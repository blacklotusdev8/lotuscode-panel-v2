# OpenCode Web Panel — واجهة ويب لـ OpenCode عبر GitHub Actions

واجهة ويب + سيرفر API بسيط بيخليك تتكلم مع OpenCode Agent اللي شغال جوه **GitHub Actions** وكأنك شغال بيه على جهازك: بتكتب الطلب من المتصفح، السيرفر يعمل `repository_dispatch` للـ workflow، والـ workflow يبعت الأحداث لحظيًا للسيرفر، والسيرفر يعرضها في الواجهة عن طريق SSE:

- 🧠 **التفكير (thinking / reasoning)** بيتكتب لحظيًا في بلوك قابل للطي.
- 🛠️ **التول كولز** (read / grep / glob / bash / edit ...) بتظهر ككروت فيها الـ input والـ output والـ diff.
- 💬 **نص الرسالة** بيتكتب تدريجيًا (streaming Markdown) مع أرقام الموديلات والتكلفة والتوكنز.
- 📊 **حالة التشغيل**: queued → running → completed / failed / cancelled، مع heartbeat، المحاولات، رابط GitHub Actions، وتفاصيل الفشل.
- 📄 **التقرير النهائي + اللوج الخام** في لوحة جانبية (Inspector) بلوج يُحمَّل عند الطلب.
- 🗂️ **جلسات متعددة** بقائمة جانبية، بحث، إعادة تسمية، حذف، محفوظة على السيرفر في `data/`.
- 🧵 **ذاكرة محادثة**: السيرفر يبعت للـ workflow ملخص الأدوار السابقة اللي **اكتملت بنجاح** فقط ضمن `context`.
- 🎛️ اختيار الريبو، الفرع (ref)، الـ agent (build / plan)، الموديل، وضع الموديل (auto / exact)، و Android.
- 🌗 ثيم داكن/فاتح، لوحة أوامر (`Ctrl/Cmd+K`)، اختصارات (`Alt+N` لجلسة جديدة)، وتصميم متجاوب للموبايل.

> الواجهة نفسها بالإنجليزية (على نفس نمط OpenCode) وكل النصوص اللي جاية من الـ agent تُعرض مع `dir="auto"` فبتظهر العربي صح. التوثيق هنا بالعربي.

---

## إزاي بيشتغل؟

```
المتصفح (React) ──HTTP API──▶ سيرفر Node/Express ──repository_dispatch──▶ GitHub Actions
      ▲                              │                                        │
      └────── SSE (stream) ◀─────────┘◀──── callbacks /api/status, /api/events, ◀── workflow opencode-agent.yml
                                              /api/report, /api/log, /api/heartbeat   (NDJSON من opencode)
```

1. تسجّل الدخول بكلمة سر واحدة (`PANEL_PASSWORD`)، السيرفر يحط كوكي موقّع `HttpOnly; SameSite=Lax`.
2. لما تبعت رسالة، السيرفر ينشئ Run ويبعت `POST /repos/{owner}/{repo}/dispatches` بـ `event_type: opencode-request` و `client_payload` فيه: `request, context, repo, ref, model, model_mode, agent, android, telegram_chat, panel_run, session, panel_url`.
3. الـ workflow (`opencode-agent.yml`) يشتغل على GitHub Actions، يجيب الريبو المستهدف بـ `PRIVATE_REPO_TOKEN`، يشغّل `opencode run --thinking --format json`، ويبعت كل حدث NDJSON فورًا لـ `/api/events` (بدون ما يطبع أي حاجة في اللوج العام).
4. السيرفر يخزّن الأحداث ويبثّها للمتصفح عبر SSE (`/api/threads/:id/stream`)، وفي الآخر الـ workflow يبعت `/api/report` (التقرير + transcript للـ backfill) و `/api/log` (اللوج الخام).
5. لو فيه تعديلات، الـ workflow يرفع برانش `agent/<run_id>` ويفتح Pull Request، والتقرير يكون جسم الـ PR.
6. **الإلغاء** من الواجهة بينده GitHub Actions Cancel API. لو الـ Run لسه queued والـ GitHub run id لسه مجاش، السيرفر يعلّم الطلب `cancelRequested` وينفّذ الإلغاء أول ما الـ workflow يبعت `github_run_id`.

### الوضعان (Bridge modes)

| الوضع | إيه اللي بيحصل |
|---|---|
| `github` | التشغيل الحقيقي: dispatch + callbacks + cancel مع GitHub Actions. |
| `mock` | ديمو محلي بالكامل بدون أي اتصال بـ GitHub: محاكاة تشغيل (~4 ثواني) فيها reasoning وتول كولز وdiff وتقرير ولوج. مناسب للتجربة وتطوير الواجهة. |

---

## التشغيل المحلي السريع (Demo بدون GitHub)

المتطلبات: **Node.js 22.12 أو أحدث**.

```bash
npm install
npm run dev
```

- الواجهة: `http://localhost:5173` (Vite مع proxy لـ `/api`).
- السيرفر: `http://localhost:8787`.
- في التطوير الافتراضي `BRIDGE_MODE=mock` وكلمة السر `opencode` (وممكن تغيّرهم من `.env`).
- جرّب: سجّل الدخول بـ `opencode` → اكتب أي رسالة → شاهد الـ thinking والتول كولز والـ diff والتقرير والـ Inspector.

### نسخة إنتاج محلية (Mock)

```bash
npm run build
$env:NODE_ENV="production"; $env:BRIDGE_MODE="mock"; $env:PANEL_PASSWORD="your-password"; $env:PANEL_SECRET="your-secret"; $env:SESSION_SECRET="your-session-secret"; npm start
```

على Linux/macOS:

```bash
npm run build
NODE_ENV=production BRIDGE_MODE=mock PANEL_PASSWORD=your-password PANEL_SECRET=your-secret SESSION_SECRET=your-session-secret npm start
```

ثم افتح `http://localhost:8787`.

> في الإنتاج (`NODE_ENV=production`) السيرفر يرفض يبدأ لو `PANEL_PASSWORD` أو `PANEL_SECRET` ناقصين، وفي وضع `github` يرفض كمان لو `GITHUB_REPO` أو `GITHUB_DISPATCH_TOKEN` ناقصين.

---

## الربط الحقيقي مع GitHub Actions

### 1) جهّز الـ workflow

- الملف موجود مرتين ومتطابقين:
  - `opencode-agent.yml` (النسخة الأصلية في جذر المشروع)
  - `.github/workflows/opencode-agent.yml` (النسخة اللي GitHub بيشغّلها)
- ارفع المشروع على ريبو GitHub يكون فيه `.github/workflows/opencode-agent.yml` على الفرع الافتراضي (default branch).
- بعد أي تعديل على الـ workflow شغّل:

```bash
npm run check:workflow
```

> الـ workflow الحالي بيفترض إن الريبوهات المستهدفة تحت الحساب `blacklotusdev8` (سطور checkout/push/PR). لو حسابك مختلف، عدّل `blacklotusdev8` في `opencode-agent.yml` ثم انسخه فوق `.github/workflows/opencode-agent.yml`.

### 2) Secrets المطلوبة في ريبو الـ workflow

Settings → Secrets and variables → Actions → **Secrets**:

| Secret | الغرض |
|---|---|
| `PANEL_SECRET` | نفس قيمة `PANEL_SECRET` في `.env` بالظبط. بيستخدم في `X-Panel-Secret` لكل callbacks. |
| `PRIVATE_REPO_TOKEN` | GitHub token يقدر يقرأ ويكتب على الريبوهات المستهدفة (clone / push branch / فتح PR). Fine-grained PAT بصلاحيات **Contents: Read and write** و **Pull requests: Read and write** على الريبوهات المستهدفة. |
| `TELEGRAM_BOT_TOKEN` | اختياري: لو عايز الـ workflow يبعت التقرير على تليجرام. |

### 3) Variables في ريبو الـ workflow

Settings → Secrets and variables → Actions → **Variables**:

| Variable | الغرض |
|---|---|
| `PANEL_URL` | الرابط العام للسيرفر بدون `/` في الآخر، مثل `https://panel.example.com`. الـ workflow يفضّله على `panel_url` اللي جاي في الـ dispatch payload. لازم يكون GitHub Actions قادر يوصله (HTTPS بشهادة صالحة). |
| `TELEGRAM_CHAT_ID` | اختياري: شات تليجرام لإرسال التقرير (مع secret `TELEGRAM_BOT_TOKEN`). |

### 4) التوكن اللي السيرفر بيستخدمه في الـ dispatch

اعمل GitHub token (Fine-grained PAT) على **ريبو الـ workflow** نفسه بصلاحيات:

- **Actions: Read and write** (عشان cancel run).
- **Contents: Read and write** (عشان `repository_dispatch`).
- (لو classic PAT: scope `repo` + `workflow`.)

وحطّه في `.env` في `GITHUB_DISPATCH_TOKEN`.

### 5) املأ `.env` على السيرفر

```bash
cp .env.example .env    # على Windows PowerShell: Copy-Item .env.example .env
```

القيم المهمة لوضع `github`:

```env
NODE_ENV=production
BRIDGE_MODE=github
PUBLIC_URL=https://panel.example.com
PANEL_PASSWORD=كلمة-سر-قوية
PANEL_SECRET=نفس-قيمة-الـ-GitHub-Secret
SESSION_SECRET=سلسلة-عشوائية-طويلة
GITHUB_OWNER=blacklotusdev8
GITHUB_REPO=اسم-ريبو-الـ-workflow
GITHUB_DISPATCH_TOKEN=github_pat_xxx
```

توليد أسرار عشوائية:

```bash
openssl rand -hex 32
```

أو في PowerShell:

```powershell
-join ((48..57)+(97..102) | Get-Random -Count 64 | ForEach-Object { [char]$_ })
```

### 6) شغّل السيرفر

```bash
npm run build
npm start
```

أو عبر Docker (تحت). بعد كده افتح الرابط العام، سجّل الدخول، وابعت رسالة — هتشوف الـ run بيتنفّذ على GitHub Actions مباشرة.

---

## متغيرات البيئة

| المتغير | الافتراضي | الوصف |
|---|---|---|
| `NODE_ENV` | — | `production` يشغّل التحقق الصارم ويقدّم `web/dist`. |
| `PORT` | `8787` | بورت السيرفر. |
| `HOST` | `0.0.0.0` | العنوان اللي السيرفر يسمع عليه. |
| `DATA_DIR` | `data` | مكان تخزين الجلسات والـ runs (JSON). |
| `WEB_DIST` | `web/dist` | مكان ملفات الواجهة المبنية. |
| `PUBLIC_URL` | — | الرابط العام (يُرسل كـ `panel_url` في الـ dispatch). |
| `PANEL_PASSWORD` | `opencode` في التطوير فقط | كلمة سر الدخول. **مطلوبة في الإنتاج.** |
| `PANEL_SECRET` | `dev-panel-secret` في التطوير فقط | سر الـ callbacks (`X-Panel-Secret`). **مطلوب في الإنتاج** ومطابق لـ GitHub Secret. |
| `SESSION_SECRET` | عشوائي كل تشغيل | توقيع كوكي الجلسة. ثبّته عشان الجلسات ما تتبطلش مع كل restart. |
| `COOKIE_SECURE` | `auto` | `true`/`false`/`auto` لوضع علامة Secure على الكوكي. |
| `TRUST_PROXY` | `false` | `true` لو ورا reverse proxy ينهي TLS (عشان `req.secure` يشتغل صح). |
| `SESSION_TTL_DAYS` | `30` | مدة صلاحية كوكي الدخول بالأيام (1–365). |
| `BRIDGE_MODE` | `github` في الإنتاج / `mock` غيره | `github` أو `mock`. |
| `GITHUB_OWNER` | `blacklotusdev8` | صاحب ريبو الـ workflow. |
| `GITHUB_REPO` | — | ريبو الـ workflow (مطلوب في وضع github). |
| `GITHUB_DISPATCH_TOKEN` | — | توكن الـ dispatch/cancel (مطلوب في وضع github). |
| `GITHUB_API_URL` | `https://api.github.com` | مفيد لـ GitHub Enterprise أو الاختبارات. |
| `ALLOWED_REPOS` | `siacode-apps,opencode-sandbox,blacklotus_conquer,talaby` | الريبوهات المسموح اختيارها من الواجهة (قائمة مفصولة بفواصل). |
| `DEFAULT_REPO` | أول ريبو في `ALLOWED_REPOS` | الريبو الافتراضي. لازم يكون ضمن القائمة. |
| `DEFAULT_REF` | `main` | الفرع الافتراضي. |
| `AUTO_MODELS` | كل الموديلات العشرة في الكتالوج | قائمة الموديلات المجرّبة بالترتيب في وضع `auto`. أي ID مش في الكتالوج بيتجاهل. |
| `MAX_MESSAGE_CHARS` | `12000` | أقصى عدد حروف للرسالة (500–48000). |
| `MAX_MESSAGE_BYTES` | `16000` | أقصى حجم UTF-8 للرسالة (1000–48000). |
| `CONTEXT_BYTES` | `24000` | أقصى حجم لسياق المحادثة المُرسل مع الـ dispatch (2000–32000). |
| `MAX_RUN_EVENTS` | `25000` | أقصى عدد أحداث محفوظة للـ run. |
| `MAX_RUN_EVENT_BYTES` | `6000000` | أقصى حجم لأحداث الـ run. |
| `MAX_REPORT_BYTES` | `600000` | أقصى حجم للتقرير. |
| `MAX_LOG_BYTES` | `400000` | أقصى حجم للوج الخام. |

### الموديلات والأوضاع

- **`auto`**: الـ workflow يجرّب الموديلات في `model` بالترتيب لحد أول واحد يرد؛ لو الكل رفض، الـ run يفشل برسالة توضّح مدة الانتظار لو الحصة المجانية خلصت.
- **`exact`**: يستخدم الموديل المختار بس، ولو رفض يفشل الـ run (بدون تبديل صامت).
- **`agent`**: `build` يقرأ ويعدّل الكود، `plan` قراءة وتحليل وخطة بدون تعديل.

---

## Docker والنشر

```bash
cp .env.example .env
# عدّل .env
docker compose up -d --build
docker compose logs -f panel
```

- الحاوية بتعمل build للواجهة جوه مرحله منفصلة، والتشغيل بيتم بـ `node --import tsx server/src/index.ts` كمستخدم `node` غير root.
- البيانات محفوظة في volume اسمه `panel-data` على `/app/data`.
- الصورة فيها `HEALTHCHECK` على `/api/health`.
- المنفذ `8787` مربوط في `docker-compose.yml`. لو مش هتحط reverse proxy، افتحه في firewall أو غيّر الربط لـ `127.0.0.1:8787:8787` واستخدم Caddy/Nginx.

### HTTPS خلف Reverse Proxy

لازم الرابط العام يكون HTTPS عشان الكوكي والـ callbacks. مثال Caddy:

```
panel.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

مع Caddy/Nginx حط في `.env`:

```env
PUBLIC_URL=https://panel.example.com
TRUST_PROXY=true
COOKIE_SECURE=auto   # هيتحول true تلقائيًا لأن الطلب ورا proxy بـ X-Forwarded-Proto: https
```

Nginx:

```nginx
server {
    listen 443 ssl http2;
    server_name panel.example.com;
    # ssl_certificate ...;
    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_buffering off;          # مهم لـ SSE
        proxy_read_timeout 3600s;
    }
}
```

> `proxy_buffering off` مهم جدًا لـ SSE عشان الأحداث توصل لحظيًا. Caddy بيعمل ده تلقائيًا.

---

## الأمان — إيه اللي متعمل ومتوقع منك

**متعمل في السيرفر والـ workflow:**

- الـ workflow **ما بيطبعش** نص الطلب ولا الرد ولا اللوج ولا أي secret في لوج GitHub العام؛ كل الخطوات بتحوّل stdout/stderr إلى `$RUNNER_TEMP/ci.log` وتبعته للسيرفر عبر POST موثّق بـ `X-Panel-Secret`. الـ Summary العام فيه metadata بس (run id، الموديل، الحالة، رابط الـ Actions).
- كل مسارات `/api/status`, `/api/heartbeat`, `/api/events`, `/api/report`, `/api/log` محتاجة `X-Panel-Secret` ومقارنة ثابتة الزمن.
- الواجهة وكل `/api/*` (غير health/auth) ورا تسجيل الدخول؛ العمليات المعدّلة (POST/PATCH/DELETE) عليها حماية same-origin (`Origin` مقابل `Host`).
- كوكي الجلسة `HttpOnly; SameSite=Lax` وموقّع HMAC مع انتهاء صلاحية.
- Rate limiting لتسجيل الدخول: 8 محاولات فاشلة لكل IP خلال 10 دقايق (في الذاكرة).
- رؤوس أمان: CSP (`script-src 'self'`)، `X-Frame-Options: DENY`، `nosniff`، `Referrer-Policy: no-referrer`، `Cross-Origin-Opener-Policy`.
- الروابط (PR / GitHub run) بتتنضف وتُقبل HTTP(S) فقط.
- حدود لحجم الرسائل والعدد/الحجم للأحداث والتقارير واللوج.

**مطلوب منك:**

- `.env` و `data/` فيهم تقارير ولوجات وأحداث فيها كود وبيانات خاصة — متعملهمش commit (متضافين في `.gitignore`) واحمِ الـ volume/الصلاحيات على السيرفر.
- استخدم HTTPS دايمًا في الإنتاج، وكلمة سر قوية، و`PANEL_SECRET` و`SESSION_SECRET` عشوائيين.
- خلّي `GITHUB_DISPATCH_TOKEN` و`PRIVATE_REPO_TOKEN` أقل صلاحيات ممكنة وعلى الريبوهات المطلوبة بس.
- السيرفر بيخزن في الذاكرة + ملفات JSON، فشغّل **نسخة واحدة** لكل `DATA_DIR` (مش multi-instance).
- الـ CORS غير مفعّل بشكل عام: الواجهة والـ API على نفس الأصل.

---

## استكشاف الأخطاء

| المشكلة | السبب المحتمل والحل |
|---|---|
| `GitHub could not find owner/repo (404)` | `GITHUB_REPO` غلط أو التوكن مش عنده وصول للريبو. |
| `GitHub rejected the dispatch token (401)` | `GITHUB_DISPATCH_TOKEN` غلط أو منتهي. |
| `GitHub refused the dispatch (403)` | التوكن ناقصه صلاحية **Contents: write** على ريبو الـ workflow. |
| الـ run يفضل `queued` ومفيش `github_run_id` | الـ workflow مش موجود على الـ default branch، أو `repository_dispatch` مش متضمّن `opencode-request`، أو الـ workflow نفسه معطّل/فيه خطأ YAML. |
| الـ run يفضل `queued` ومفيش أحداث | `PANEL_URL` (variable في GitHub) مش مضبوط أو مش قابل للوصول من GitHub Actions، أو `PANEL_SECRET` في GitHub مختلف عن `.env`. |
| callbacks بترجع 401 | `PANEL_SECRET` مش متطابق. |
| الكوكي مش بتتحفظ بعد login ورا proxy | حط `TRUST_PROXY=true` و`PUBLIC_URL` بـ https، أو `COOKIE_SECURE=true` لو TLS عندك. |
| لوج GitHub Actions بيظهر خطأ `opencode: command not found` | الـ workflow بيتولى تثبيت OpenCode 2.6.4 — راجع خطوة التثبيت في اللوج الخاص على الـ panel مش اللوج العام. |
| تغييرات في الـ run مش ظاهرة في الواجهة | اضغط Refresh أو افتح الـ run تاني؛ السيرفر بيبث SSE لحظيًا لكن لو الاتصال اتقطع بي reconnect ويعمل snapshot. |
| `EADDRINUSE` | البورت مستخدم — غيّر `PORT`. |
| `npm start` بيعرض رسالة "Build the frontend" | شغّل `npm run build` الأول. |

---

## الأوامر والمشروع

| الأمر | الوظيفة |
|---|---|
| `npm run dev` | سيرفر التطوير + Vite معًا (demo mock افتراضيًا). |
| `npm run dev:server` | السيرفر فقط. |
| `npm run dev:web` | Vite فقط. |
| `npm run build` | بناء الواجهة إلى `web/dist`. |
| `npm start` | تشغيل الإنتاج (`NODE_ENV=production`). |
| `npm run typecheck` | فحص TypeScript. |
| `npm test` | 27 اختبار: وحدات + تكامل HTTP/SSE مع GitHub وهمي + اختبارات reducer الواجهة (`buildBlocks`: ضم الـ deltas ومنع التكرار). |
| `npm run check:workflow` | التحقق من YAML الـ workflow وتطابق النسختين. |

```
├── opencode-agent.yml              # الـ workflow (المصدر)
├── .github/workflows/opencode-agent.yml
├── scripts/check-workflow.mjs
├── shared/
│   ├── types.ts                    # عقود الأنواع المشتركة
│   └── constants.ts                # كتالوج الموديلات، الريبوهات، الـ agents
├── server/
│   ├── src/
│   │   ├── index.ts                # bootstrap + graceful shutdown
│   │   ├── app.ts                  # كل مسارات API + SSE + callbacks + static
│   │   ├── auth.ts                 # كوكي الجلسة + rate limiting
│   │   ├── config.ts               # قراءة env والتحقق
│   │   ├── github.ts               # repository_dispatch + cancel
│   │   ├── mock.ts                 # محاكي OpenCode المحلي
│   │   ├── store.ts                # تخزين JSON للجلسات والـ runs
│   │   ├── events.ts               # تطبيع/تلخيص الأحداث + بناء السياق
│   │   ├── hub.ts                  # بث SSE
│   │   └── util.ts
│   └── test/                       # events / blocks (الواجهة) / config / panel integration tests
├── web/
│   ├── index.html
│   ├── vite.config.ts
│   └── src/
│       ├── App.tsx                 # root state + SSE
│       ├── api.ts, lib/            # عميل API + أدوات
│       ├── index.css               # الثيمات والتنسيقات
│       └── components/             # Sidebar, Composer, RunView, ToolCard, ThinkingBlock, Inspector, ...
├── Dockerfile, docker-compose.yml, .dockerignore
├── .env.example, .gitignore
└── README.md
```

---

## ملاحظات وحدود معروفة

- التشغيل الحقيقي على GitHub Actions متحقَّق منه هنا عبر اختبارات تكامل مع GitHub API وهمي (dispatch / cancel / callbacks / deferred cancel / فشل الإرسال) + وضع mock كامل، لكنه محتاج بياناتك الحقيقية (`GITHUB_REPO`, `GITHUB_DISPATCH_TOKEN`, `PRIVATE_REPO_TOKEN`, `PANEL_URL`) لأول تجربة فعلية.
- لا توجد قاعدة بيانات: التخزين ملفات JSON تحت `data/threads` و `data/runs` بكتابة ذرية (tmp + rename) وتأخير بسيط للحفظ.
- الـ events بتتقص عند تجاوز حدود `MAX_RUN_EVENTS` / `MAX_RUN_EVENT_BYTES` ويظهر `eventsTruncated` في تفاصيل الـ run.
- قائمة الموديلات ثابتة في `shared/constants.ts` (كتالوج OpenCode المجاني المدمج)؛ لتغييرها عدّل الملف و `AUTO_MODELS`.
- الـ workflow الحالي بيشغّل `opencode` 2.6.4 ويثبّت Android SDK عند تفعيل خيار Android (بياخد حوالي 3 دقايق إضافية).

---

## Gotchas found by running it for real

These are not theory. Each one broke a live run on 2026-12-25.

**1. `repository_dispatch` accepts at most 10 properties in `client_payload`.**
Sending 12 returns `422 Invalid request. No more than 10 properties are allowed; 12 were supplied.`
The payload used to carry `request, context, repo, ref, model, model_mode, agent, android, telegram_chat,
panel_run, session, panel_url`. `telegram_chat` and `session` are gone: the workflow falls back to
`vars.TELEGRAM_CHAT_ID`, and every run starts a fresh opencode session anyway. If you add a field,
remove one, and keep the test `buildClientPayload stays within GitHub's 10-property client_payload cap`
passing.

**2. Two workflows in one repo must not share a dispatch event type.**
Every workflow listening for `repository_dispatch` receives every matching event. With v1
(`opencode-agent.yml`) and v2 (`opencode-agent-v2.yml`) both listening for `opencode-request`, one
panel message started two Actions runs, and the v1 run was heading for a commit on the base branch.
v2 listens on `opencode-request-v2` and the panel dispatches that. The same applies to repo secrets
and variables: they are shared across workflows, which is why v2 uses `PANEL_SECRET_V2` and
`PANEL_URL_V2`.

**3. On Cloudflare Workers, `request.headers.get("host")` is null.**
The host lives in the URL, not in the headers. The same-origin guard compared `Origin` against that
null and answered 403 to every browser write, while `curl` (which sends no Origin) worked - so the
panel looked healthy from the command line and refused to create a session from the UI. Use
`new URL(request.url).host`.

**4. Free-plan Durable Objects must use SQLite storage.**
`migrations[].new_sqlite_classes` is required; the key-value backend is paid-only. Also, the workerd
binary that ships with wrangler can be older than the edge: a `compatibility_date` newer than the
binary makes `vitest-pool-workers` refuse to start the runtime even though `wrangler deploy` accepted
the date.

**5. The Durable Object name is the panel's storage identity, not a label.**
Every thread, run, event and session lives under `env.PANEL.idFromName(PANEL_OBJECT_NAME)` in
`src/index.ts`. Renaming that string does not move the panel - it starts an empty object and orphans
everything in the old one, including a session someone is in the middle of. It is pinned to
`panel-sessions`, and the test `pins the Durable Object name so a deploy cannot orphan the panel`
fails if the value changes, so a rename has to be deliberate and has to migrate the old object's
SQLite first. Rule: **never change the object name to force a deploy through.** If the edge is
serving old code, wait for the object to be evicted, or use a new object name only when you accept
losing the old data.

**6. A deploy does not always restart a live Durable Object.**
While a Durable Object instance is alive it can keep running the previous script version, so right
after `wrangler deploy` the panel can answer with old code for minutes. `/api/health` reports the
version from the worker entry, which updates immediately - that proves the upload landed, not that
the object is on the new code. Check a route that changed before believing a fix is live, and prefer
deploying when no session is open. State itself is safe: it is in the object's SQLite, so a deploy
never loses threads, runs or reports.

## Sessions: one Actions run, many turns

A panel thread is a conversation; a **session** is one Actions run; each message inside it is a
**turn**. The first message dispatches `repository_dispatch` once and starts the job. Every later
message is queued in the panel and handed to the already-running job through `/api/session/next`, so
it costs no new run, no checkout, no cold start. The job ends when someone presses Stop, when the
session hits its own 5h45m cap (before GitHub's 6-hour limit), or when the job dies.

A session is only reused while its runner keeps signalling: the runner beats every 20s during a turn
and polls for the next turn every ~27s while idle, and either one counts as a heartbeat. If nothing
arrives for 90s (three missed signals, `SESSION_STALE_MS`) the panel marks the session **dead** with
a reason, fails any turn nobody will run, and the next message starts a fresh session and a fresh
run. Without that, a job cancelled from the GitHub UI would leave a session that looks open forever
and a spinner that never resolves.
