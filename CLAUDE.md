# Yathra Rekha backend (yathra-rekha-node-api)

Claude Code loads this file at the start of every session. It is the project's
memory: the laptop where the app was built (and its Claude memory) is gone, so
everything a session needs lives in git. Keep it current when something
important changes. **This repository is PUBLIC on GitHub**, so never write a
secret value, a person's name or contact details, or a vehicle number here.

New laptop? Read [HANDOVER.md](HANDOVER.md) first.

## Project overview (shared with the app repo)

യാത്ര രേഖ (Yathra Rekha) is a Malayalam-only Android app for a small vehicle-hire
business in Kerala. It keeps vehicles and their papers (insurance, tax, fitness
test, pollution), contracts, daily trips (contract and savari), drivers and
driver salary, expenses, monthly bills and statements as PDFs, and a Telegram
bot.

- **Users:** the owner (developer) and their father, who runs the business and
  reads only Malayalam. Two Android phones: a **Samsung A36** (64-bit,
  arm64-v8a, Android 15+, large font) and an older **Redmi 9** (32-bit,
  armeabi-v7a).
- **Two repos, always changed together** when an API contract changes:

| | Repo | Local folder (old laptop) | Stack |
|---|---|---|---|
| Backend (this) | github.com/giri943/yathra-rekha-node-api (public) | `D:\yathra-rekha\yathra-rekha-node-backend` | Node 24 + Express 4 + Mongoose 9, MongoDB Atlas, Render |
| App | github.com/giri943/yaathra-rekha-app (private; note the double "aa") | `D:\yathra-rekha\yathra-rekha-app` | Flutter 3.35.7 (Android, plus a web build for checks) |

- The app repo holds the full **decisions, history and open items** in
  `docs/DECISIONS.md`, the design system notes in its `CLAUDE.md`, and the
  download site in `site/`. Read them when a task touches the product, not
  just this server.

## Branches and deploy

- `master` is production. **Render auto-deploys from `master`**: pushing or
  merging to master deploys the live server at
  `https://yaathra-rekha-app.onrender.com` (API base `/api`).
- Work on a plain feature branch (`feature/...`), open a PR into master, and
  let the owner merge. Branches used so far: `feature/rc-lookup`,
  `feature/bills-and-statements`, `feature/ux-improvements`, `docs/handover`.
- **Deploy the backend together with each new APK.** New app builds call new
  routes; new server rules (required fields) can break old APKs. Order: merge
  backend → wait for Render to say "Live" → install the new APK on both
  phones.
- Render free plan: the server sleeps after ~15 min idle and takes ~20–60 s to
  wake. The app shows a "server waking" banner for slow requests.
- Last known deploy problem (2026-12-18): a deploy of PR #15 hung at
  "Deploying..." for 18 minutes and timed out with no app output. The code
  started fine locally. Fix: Render → Manual Deploy → "Clear build cache &
  deploy"; check status.render.com; Health Check Path empty or `/`.
  **Unverified:** whether master after PR #16 (the bill redesign) is live. Check
  the Render dashboard's latest deploy before assuming it is.

## Architecture

- `server.js` connects Mongoose (`minPoolSize: 20`, so the first screens don't
  wait for new Atlas connections), starts Express and registers the Telegram
  webhook. `app.js` builds the Express app without listening, so tests run it
  in-process.
- Middleware (`middleware/`): `security.js` (headers, body sanitising, plain
  query values, error handler), `auth.js` (JWT bearer tokens; revoked tokens
  are loaded at start), `attemptLimiter.js` (sign-in limits per address;
  `trust proxy` is 1 for Render), `appLevel.js` (see API notes).
- Routes (`routes/`): auth, vehicles, vehicleClassifications, contracts, trips,
  drivers, expenses, reports, undo, telegram.
- Models (`models/`): User, Vehicle, VehicleClassification, Contract, Trip,
  Driver, Expense, DeletedItem (undo, TTL 1 day), RevokedToken, RcLookup,
  RcRecord, SalaryNotice, TelegramLink, TelegramLinkCode, TelegramSettings.
- Services (`services/`): `businessSummary.js` (dashboard figures, shared by the
  app and Telegram), `tripMath.js` (fares and driver salary; the same formulas
  as the app), `expenseRules.js` (which categories need a vehicle; shared fuel
  "cans" split equally across vehicles via `Expense.splitGroup`), `lastKm.js`,
  `tripPlaces.js`, `vehicleReport.js` (per-vehicle profit, fuel ₹/km),
  `undo.js`, `rcLookup.js` + `apiSathi.js` (RC lookup), the PDFs (below), and
  `telegram/*`.
- **Time zone:** Render runs in UTC. The app sends dates as Kerala wall-clock
  time without a zone, and the server stores them as that wall-clock time.
  Use `utils/clock.js` `businessNow()` for "today", "this month" and "has
  this expired". Never set `process.env.TZ` in code; it would shift every
  stored date by 5 h 30 m. For local runs, start the server with `TZ=UTC` to
  behave like Render.
- `utils/vehicleName.js` `vehicleLabel()` gives "P1 · KL 07 B 1003" (short name
  + plate). All PDFs show the plate only (owner's decision).

## Telegram bot

Chosen over WhatsApp (Meta's API costs money and needs a spare SIM). Built
2026-11-12, extended through 2026-12. Code: `services/telegram/{api,bot,entry,
entryFormat,format,send,vehicles,vehicleFormat}.js`, `routes/telegram.js`.

- **Scheduled messages** (`format.dueJobs`, Kerala time, each sent once per day
  or month, claimed atomically in TelegramSettings.sent):
  - **9 AM documents**: every expired paper and every paper due within 30
    days, in 🔴 expired / 🗓️ next-30-days sections, with "പുതുക്കി" (renewed)
    buttons that ask for the new date, plus contracts ending soon. Sent daily
    while anything is expired.
  - **7 PM salary**: per driver, the unpaid trips, with a **"paid" button**
    that settles exactly those trips (SalaryNotice keeps the trip ids).
  - **8:30 PM evening summary**, with a nudge when no trips were added (skipped
    on Sundays and on the 2nd idle day).
  - **1st of the month, 9 AM: monthly report**, vehicle overview, and buttons
    for the contract bills and driver statements.
- **Chat features**: "hi" or any text opens the menu. The bottom keyboard has
  ➕ ട്രിപ്പ് / ➕ ചെലവ് / 📊 ഈ മാസം / ☰ മെനു. You can add trips and expenses (with
  15-min undo), search, list recent entries, delete, get bills on demand, see a
  driver summary, view vehicle profit, and send a WhatsApp link to a driver.
  Every sent message's HTML is validated in tests (`test/telegramHtml.js`).
- **Waking the sleeping server.** Render's free plan refuses to wake for
  cron-job.org requests (503 `hibernate-wake-error`). So cron-job.org starts the
  GitHub Actions workflow `.github/workflows/telegram-run.yml`
  (`workflow_dispatch` through the GitHub API with a fine-grained token that
  has Actions read/write on this repo only). The workflow curls
  `/api/telegram/run` with the `x-cron-key` header and retries. Backup
  schedules run 15 min after 9:00, 19:00 and 20:30 IST. Running it twice is
  harmless.
- **Setup from scratch:**
  1. BotFather: create the bot, set its photo (the app repo has
     `branding/telegram_bot_photo.png`).
  2. Render env: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`,
     `TELEGRAM_WEBHOOK_SECRET`, `CRON_SECRET`. The webhook registers itself on
     boot from `RENDER_EXTERNAL_URL` (or `PUBLIC_URL`).
  3. GitHub repo secret `CRON_SECRET` (the same value as on Render). Optional
     repo variable `BACKEND_URL`.
  4. cron-job.org jobs at 9:00, 19:00 and 20:30 Asia/Kolkata. Each one POSTs to
     `https://api.github.com/repos/giri943/yathra-rekha-node-api/actions/workflows/telegram-run.yml/dispatches`
     with headers `Authorization: Bearer <token>`, `Accept:
     application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28` and
     body `{"ref":"master","inputs":{"reason":"cron-job.org 9:00"}}`. Success
     is **204**. The token is a fine-grained PAT (only this repo, Actions:
     Read and write). **When it expires, the scheduled messages stop**, so
     renew it before then. (Known nit: the 9:00 job's reason label said
     "19:00".)
  5. In the app: ⋮ menu → "Telegram സന്ദേശങ്ങൾ" → link each phone's chat
     (15-minute single-use code).

## AI trip entry (Phase 1 typed, `feature/ai-trip-entry`; Phase 2 voice, `feature/ai-voice-entry`)

A whole trip typed as one Telegram message ("ഇന്നലെ P1 ആലുവ to airport 45230
45410 രാജു, Anoop 1500") is read by Gemini and fills in the usual entry.
**Off unless `GEMINI_API_KEY` is set**; without it the bot behaves exactly as
before. Code: `services/ai/gemini.js` (client), `services/ai/tripExtract.js`
(prompt, schema, checks), `services/telegram/aiEntry.js` (when to try it),
and `entry.startTripFromDraft` + the prefilled `goTo` in `entry.js`.

- **Where it runs:** in `bot.handleMessage`, only for text that is not a
  button, a menu word, a `/command` or an answer to an entry in progress, and
  that looks like a trip (`aiEntry.looksLikeTrip`: digits, or 4+ words).
- **The model only reads.** Vehicles, drivers and active contracts are shown
  to it as short keys (`v1`, `d2`, `c1`) and it picks a key or none; an
  unknown key is dropped. Every value is re-checked
  (`tripExtract.cleanExtraction`: km run forwards, dates 2020 to today,
  place length, money ranges) and anything doubtful is left out, so the entry
  asks for it. Fares and salaries still come from `tripMath.js`, unless he
  stated them (then manual, as when typed in the entry).
- **Prefilled entry:** `flow.prefilled` makes `goTo` pass over steps the
  draft already answers (`TRIP_STEPS`, `tripStepAnswered`) until the summary,
  where the flag is dropped and editing works as always. **Nothing is saved
  without his Save tap.** A contract named without a vehicle takes the
  contract's vehicle; a distance only ("18 km") starts from the vehicle's last
  reading; a passenger named without a phone is not asked for one. A fare he
  stated is kept even when the customer's name and phone are asked after it
  (`afterClient` works out only a fare nobody gave), and "ശമ്പളം കൊടുത്തു"
  saves the trip as salary paid (`driverSalaryPaid`), so the 7 PM salary
  message leaves it out.
- **Fallback model:** when the main model is busy or slow (503 "high demand",
  429, a timeout, no network, a 5xx), the call is tried once on
  `GEMINI_FALLBACK_MODEL`. Each attempt waits `GEMINI_TIMEOUT_MS` (10 s), so
  20 s at the very worst.
- **Failures** (both models busy, a bad answer):
  he is told "വായിക്കാൻ പറ്റിയില്ല", and gets the menu; ➕ ട്രിപ്പ് works as
  always. A message the model says is not a trip gets the menu, as before.
  60 reads per chat per day (in memory).
- **Sent to Google:** the message, today's date, vehicle labels (short name +
  plate + model), driver names and active contract names. No phone numbers,
  no trip history, no money. On Google's free tier prompts may be used to
  improve their products.
- **Logged:** one `[ai] {...}` line per call (model, ms, tokens, outcome).
  Never the message or the answer.
- **Model:** `GEMINI_MODEL`, default `gemini-3.1-flash-lite`; fallback
  `gemini-3.5-flash-lite` (both free tier, December 2026). Calls ask for
  `thinkingLevel: low` (`GEMINI_THINKING`). Models are retired often; change
  the env value, then run the eval.
- **Eval results (2026-12-19, free tier):** `gemini-3.8-flash` timed out at
  20 s on most messages and answered 503 "high demand" on others (Google's
  dashboard showed the calls succeeding, just slowly: queueing, not our
  code). `gemini-3.1-flash-lite`: 24 cases, trip / not-a-trip 100%, expected
  fields 100%, 2 wrong guesses (an unlisted driver taken as the passenger;
  "Raju allenkil Binu" taken as Raju), 1.4 s average, 4.2 s slowest, about
  660 input + 90 output + 135 thinking tokens a message. The prompt then got
  rules for both, and two new cases test the same rules in other words.
  Rerun with those rules: **26 cases, every field right, no wrong guesses**,
  1.4 s average, 3.0 s slowest, about 770 input + 90 output + 130 thinking
  tokens a message. After real messages from the father's style (long,
  descriptive, backdated; "ശമ്പളം കൊടുത്തു", "ഓട്ടം വിളിച്ചത്"), the prompt
  grew: **31 cases, every field right, no wrong guesses**, 2.1 s average,
  4.0 s slowest, about 1,480 input + 95 output + 380 thinking tokens a
  message. 32 cases (after the "വി കോട്ടയം" initials rule): 31 right; the
  miss, which passed in every earlier run, was the regression: for "KL 07 Z
  9999 ഇന്ന് 1200 1260 രാജു" (a vehicle not on the list, a bare name) the
  model dropped Raju and wrote `driverSalary: 0`. Fixed in both layers: the
  server drops a 0 salary (from ₹1, like the fare), and the prompt says a
  bare name on DRIVERS is the driver and an unlisted vehicle leaves only its
  own field out. Saved runs: `evals/trip-extract/results/`.
- **Eval:** `evals/trip-extract/cases.json` holds made-up messages (this repo
  is public: no real names, phones or plates) with what a person would have
  entered. `GEMINI_API_KEY=... node scripts/eval-trip-extract.js [--save]`
  runs them against the real model and reports field accuracy, wrong
  guesses and trip / not-a-trip accuracy. Run it after any prompt or model
  change. Add real-world phrasings (anonymised) as they turn up.
  Answers are cached in `evals/trip-extract/cache.json`, keyed by model,
  thinking, prompt, schema and each case's full request, so only new or
  changed cases call Gemini; a prompt, schema, model or account-list change
  re-runs them all (the regression check). `--fresh` ignores the cache.
  Use a separate Google project (own key, own free quota) for evals: quota
  is per project, and the bot shares it.
- No new APK needed: this is server and Telegram only.

**Voice notes (Phase 2).** A Telegram voice note telling a whole trip is
read the same way: `bot.handleMessage` sends `message.voice` to
`aiEntry.tryTripFromVoice`, which downloads it (`api.downloadFile`) and gives
it to the model **as audio**, with no separate speech-to-text step.

- **One call, listen then extract:** `tripExtract.VOICE_SYSTEM` is `SYSTEM`
  plus how to listen (spoken numbers as digits, "പി വൺ" = P1, a
  self-correction uses the correction, unclear audio is not a trip), and
  `VOICE_SCHEMA` puts `transcript` first, so the model writes down what it
  heard before it fills the fields. `SYSTEM` and `TRIP_SCHEMA` are untouched,
  so typed messages are asked exactly as before and their eval cache stays
  valid. `tripExtract.buildRequest` builds either request.
- **What he sees:** "🎤 കേൾക്കുന്നു…", then "🎤 കേട്ടത്: “…”" (the transcript,
  HTML-escaped) above the usual entry, so a wrong value can be told apart as
  misheard or misread. No trip heard: the transcript, "ഇതിൽ ഒരു ട്രിപ്പ്
  കണ്ടില്ല.", and the menu. Download or model failure: "കേൾക്കാൻ
  പറ്റിയില്ല" and the menu.
- **Limits:** 2 minutes (`MAX_VOICE_SECONDS`; longer is refused before
  downloading), 2 MB, and the same 60 reads per chat per day as typed. About
  32 audio tokens a second, so a 30 s note is about 1,000 extra input tokens.
- **During an entry** a voice note is not read: he is told to type the
  answer, and the entry goes on (`aiEntry.voiceDuringEntry`). Answering a step
  by voice may come later.
- **Sent to Google:** the recording, plus what a typed message sends. It is
  downloaded into memory, sent, and never stored or logged; the transcript is
  shown to him only. On the free tier Google may use it to improve its
  products (the owner agreed to this).
- **Eval:** voice cases in `cases.json` have `audio` (a recording of their
  `script` read aloud, `evals/trip-extract/audio/vNN.ogg`, saved from
  Telegram). The recordings are a real voice, so that folder is
  **gitignored**; a case without its file is skipped, not failed. Their cache
  key adds a hash of the recording. `--voice` / `--text` run one kind; the
  summary shows both side by side, and each voice case prints its
  transcript.
- Next phases (agreed plan): 3 photos (fuel bills, certificates), 4
  questions answered with tools, and throughout: how often he corrects an
  AI-filled field before saving.

## Bill PDFs

PDFKit 0.13. The shared layout is in **`services/pdf/kit.js`**. The documents
are `contractBill.js` (the contract bill and its trip sheet on one page),
`contractBillPdf.js`, `savariBill.js` (a single savari trip receipt) and
`driverStatement.js` (salary only, no fares). Tests are in
`test/bills.test.js`.

- **Fonts:** **Gayathri** (`assets/fonts/Gayathri-Regular.ttf`) for every word.
  **Noto Sans Malayalam** is used for **figures only** (digits, ₹ , . / : %),
  through `figureRuns()`, because fontkit (PDFKit's shaper) **crashes on
  Malayalam words in Noto** ("reading 'xCoordinate'"). Noto digits are
  equal-width, so columns line up, and Noto has weights for the totals. Never
  pass a letter to the Noto fonts.
- **Glyphs missing from Gayathri:** `→ · ✓ ✔ − №` (`MISSING_GLYPHS`) print as
  boxes. Arrows, ticks and dots are drawn as shapes, and "–" is used instead
  of minus/arrow (for example "From – To").
- **Design (owner chose 2026-12-19):** a **navy band** (#172554, with a 3 pt
  #2F4FCD rule) at the top, and a slim band on continuation pages. The bill
  shows the **submitter's name + phone** (from the account, no new field).
  There is **no bill number**. Every page is **A4**. The footer carries the **app credit**
  ("യാത്ര രേഖ ആപ്പിൽ തയ്യാറാക്കിയത്" / "Made with Yathra Rekha" + the app icon), the
  generation date and **page numbering** ("പേജ് 1 / 2", shown only when
  there is more than one page; pages are buffered until `finish()`).
- **Contract bill = one page (owner chose 2026-12-30).** The bill and the
  trip sheet are one A4 page (portrait, `BILL_MARGINS` 36/40 pt; make the
  document with them): a 72 pt band (84 with the owner's address), the
  customer, phone and address on the left, the vehicle (when only one) and
  "അംഗീകരിച്ച നിരക്ക്" / "Approved rate" on the right, then one table (No.,
  date as dd/mm, vehicle only when several, driver, from, to, start km, end
  km, distance), the total distance in a light last row under its column,
  then a navy box on the right (the space to its left is left blank: the
  owner writes there by hand; a printed signature line and name were
  taken out on 2026-12-31): "ആകെ തുക" / "Total", "31 യാത്രകൾ × ₹1,800",
  the amount.
  - **Addresses (owner chose 2026-12-31):** from = the owner's business
    address (`User.address`, set in the app's "എന്റെ വിവരങ്ങൾ", `PUT
    /auth/me`), printed in the band under the phone; to = the customer's
    (`Contract.address`, the contract form), under their phone. Both
    optional, up to 2 lines, cleaned by `utils/address.js` (lines joined
    with ", ", 200 characters at most). Only the contract bill shows them.
  - **Each fact once on the page** (the owner's rule): the month only in
    the band (no period box; the footer middle only on 2+ pages, via
    `finish({ midOnMany })`), the distance only in its row. One exception
    the owner chose (2027-01-01): the rate is at the top as the approved
    rate and again in the total box's sum, so the total explains itself.
  - Not "അടയ്ക്കേണ്ട തുക" / "Amount due": the owner read it as if their
    side were to pay. "ആകെ തുക" / "Total".
  - A തുക / Amount column appears only when the trips' rates differ; the
    approved rate still shows at the top.
  - No weekday column, no year in the row dates, no "നന്ദി" line.
  - Text size is the largest that fits: 10.5 pt for a short month, 9 pt for
    31 trips. A long place takes two lines when there is room, else shrinks
    (7 pt at least) or is cut with "…". Past about 33 trips (a long custom
    period) it continues on more pages at 9 pt, headings repeated, the last
    two rows kept with the totals.
  - Mockups and the prototype: the owner's `D:\yathra-rekha\design-mockups\bills\one-page\`
    and `...\bills\with-address\`.
- File names: `kit.pdfFilename()` gives "<name> - ബിൽ|Bill|ശമ്പള കണക്ക്|Salary
  statement - <month or dd-mm-yyyy>.pdf", sent with an RFC 5987
  `filename*` header. The app shares under an ASCII name, because WhatsApp
  garbles Malayalam file names.
- Languages: `ml` and `en`, chosen per bill in the app and Telegram.

## API notes

- **Errors are in Malayalam.** The app shows a server message only when it
  contains Malayalam; otherwise it shows a generic Malayalam error. Keep
  user-facing messages Malayalam.
- `GET /api/auth/me` includes `address`. `PUT /api/auth/me {name?, phone?,
  address?}` saves the owner's details (each only when sent; blank address
  clears it). The phone is also a sign-in name: it must look like a phone
  and not be another account's; a password account cannot blank it.
- Contracts take an optional `address` (POST/PUT). A PUT without it (older
  APKs) leaves the saved one; `null` or "" clears it.
- `GET /api/reports/dashboard` gives the home and Details figures
  (`businessSummary.js`). `?day=` gives one day. The comparison is "last
  month up to the same day".
- **Financial year** (`feature/financial-year`): `?fy=2026` gives 1 April
  2026 to 31 March 2027 (Indian FY, named by the year it starts in) instead
  of a month. `day` is ignored with it. The answer adds `fy` and `months`:
  12 entries, April first, each `{year, month, tripCount, distance, revenue,
  driverSalary, otherExpense, totalExpense, profit}`. `month` is null. The
  comparison is with the previous FY; while the year is running it is
  like-for-like, up to the same day a year earlier (`previousIsToDate`).
  An `fy` before 2020, after the running year, or not a number falls back to
  the month view, so old APKs and bad input never break. Months are grouped
  with `$bucket` on local month starts (not `$month`), so it is right under
  any server timezone. Tests: `test/financial-year.test.js`.
- `GET /api/reports/financial-year?fy=&lang=ml|en` is the year as a PDF
  (`services/financialYearReport.js`): totals, the comparison with last
  year, a by-month table, by vehicle, and costs by kind. It answers 400
  (Malayalam message) for an invalid year. File name "സാമ്പത്തിക വർഷ
  റിപ്പോർട്ട് | Financial year report - 2026-27.pdf".
- `GET /api/trips/days?start&end[&tripType]` returns per-day trip count,
  revenue and driver salary, grouped by the server-offset day (max 62 days).
  It is used for the trips day headings, the day summary sheet and the
  expenses page's driver-salary row.
- `GET /api/trips/last-km?vehicleId&date` and `/last-places?contractId&date`
  prefill the trip form. last-places also returns the contract's last driver
  and hand-typed salary.
- `GET /api/vehicles/:id/month[?day=N]` feeds the vehicle detail page.
- **Undo:** `DELETE` on trips and expenses returns an `undoId`. `POST
  /api/undo/:id` restores the item; it answers **410** when it's too late
  (DeletedItem TTL 1 day) or the item belongs to another account.
- **Idempotent saves:** `POST /trips` and `POST /expenses` accept
  `clientRequestId`. There is a partial unique index per user, so a retry
  returns the record already saved. The app's offline PendingSaves queue relies
  on this.
- **Duplicate trip:** `POST /trips` answers **409 `DUPLICATE_TRIP`** when the
  same vehicle + day + start km already exists, unless `allowDuplicate: true`
  is sent.
- **Start and end km are required** for every trip. **From/to places are
  required** for contract and savari trips. PUT re-checks them only when km,
  places or tripType are sent, so old trips can still be marked paid.
- **App level:** the app sends `X-App-Level` (`lib/core/app_level.dart`,
  `kAppLevel`, currently **2**). `MIN_APP_LEVEL` (env, **optional, off by
  default**) makes `/api/*` app routes answer **426 `APP_UPDATE_REQUIRED`**
  to older builds, and the app shows a full-screen update page. Telegram and
  cron routes are exempt. Only two phones use the app, so updating both is
  usually enough. Set it only after both phones have the new APK.
- **Savari fare (base-km formula):** fare = base fare + (km past base ×
  per-km rate). A vehicle's own `baseKm` (1–100) counts only together with
  its own base fare, because a vehicle type's fare is a 5 km price. The default
  base is 5 km. Example: 18 km on a 10 km/₹800 base at ₹35/km = ₹1,080. Saved
  on the trip as `Trip.baseKmUsed`. `services/tripMath.js` is mirrored in the
  app.
- **RC lookup** (API Sathi `vehicle-rc-v1`, about ₹4 a call, prepaid
  balance). The server calls API Sathi only when there's no saved record or a
  saved date has expired. Otherwise it serves the saved `RcRecord` for free.
  The limit is 15 lookups per user per day. `test_` keys hit the sandbox and
  save nothing.

## Environment variables

Values live in the **Render dashboard → service → Environment**, and in the
**owner's private backup**. Never in git, never printed. `.env` is
gitignored. `.env.example` lists the basics.

| Name | Needed | What it is |
|---|---|---|
| `MONGODB_URI` | yes | Atlas connection string (production DB `yathra-rekha`). Use the Atlas "legacy" `mongodb://` form, not `mongodb+srv://` (advisory GHSA-qmhq-mh7j-xr7c, switched 2026-12-18; **unverified** whether Render's value was switched too). |
| `JWT_SECRET` | yes | Signs sign-in tokens. Changing it signs everyone out. |
| `JWT_EXPIRES_IN` | no | Token lifetime, default `365d`. |
| `GOOGLE_CLIENT_ID` | yes | Google OAuth web client ID used to verify Google sign-in (was once missing on Render and broke Google sign-in). |
| `PORT` | no | Render sets it; local default 3000. |
| `NODE_ENV` | no | `production` via `npm start`. |
| `TELEGRAM_BOT_TOKEN` | for the bot | From BotFather. |
| `TELEGRAM_BOT_USERNAME` | for the bot | Bot's @name (used in link instructions). |
| `TELEGRAM_WEBHOOK_SECRET` | for the bot | Checked on every webhook call (`x-telegram-bot-api-secret-token`). |
| `CRON_SECRET` | for the bot | Key for `/api/telegram/run` (`x-cron-key`); the same value as the GitHub repo secret. |
| `RENDER_EXTERNAL_URL` | auto | Set by Render; the webhook is registered at this URL. |
| `PUBLIC_URL` | no | Overrides the webhook base URL. |
| `API_SATHI_KEY` | for RC lookup | apisathi.in key; `test_` = sandbox, `live_` = real (costs money). |
| `MIN_APP_LEVEL` | no | Oldest app level served; 0 or unset = off. |
| `GEMINI_API_KEY` | for AI trip entry | Google AI Studio key. Unset = the feature is off. |
| `GEMINI_MODEL` | no | Gemini model id, default `gemini-3.1-flash-lite`. |
| `GEMINI_FALLBACK_MODEL` | no | Tried once when the first model is busy or slow; default `gemini-3.5-flash-lite`; `none` = off. |
| `GEMINI_THINKING` | no | Gemini thinking level, default `low` (fast); `default` = the model's own (slow, `high`). |
| `GEMINI_TIMEOUT_MS` | no | How long each Gemini attempt waits, default 10000. |
| `TEST_MONGODB_URI` | tests only | Local test DB; the name must contain "test". |

Old `.env` files may still hold `APIEXPRESS_API_KEY` and `RAPIDAPI_API_KEY`.
They are unused (that provider turned out to be fake or too expensive) and can
be dropped.

## Running locally (against a local mongod, never production)

MongoDB 8 Community: `C:\Program Files\MongoDB\Server\8.0\bin\mongod`. The
ports used so far: mongod **27299**, API **3999**, Flutter web build **8099**.

```bash
# 1. Throwaway database (any empty folder)
mkdir -p /tmp/mongo-test
"/c/Program Files/MongoDB/Server/8.0/bin/mongod" --dbpath /tmp/mongo-test --port 27299 --bind_ip 127.0.0.1 --quiet

# 2. API on 3999. Every value is given on the command line so nothing from
#    .env (which points at PRODUCTION) is used: external keys are blanked and
#    JWT_SECRET is a local placeholder.
cd yathra-rekha-node-backend && npm ci
TZ=UTC PORT=3999 MONGODB_URI=mongodb://127.0.0.1:27299/yathra-demo \
  JWT_SECRET=local-dev-placeholder GOOGLE_CLIENT_ID= \
  TELEGRAM_BOT_TOKEN= TELEGRAM_BOT_USERNAME= TELEGRAM_WEBHOOK_SECRET= CRON_SECRET= \
  API_SATHI_KEY= PUBLIC_URL= RENDER_EXTERNAL_URL= node server.js

# 3. App web build pointed at it (in yathra-rekha-app), served on 8099
flutter build web --release --dart-define=API_BASE_URL=http://127.0.0.1:3999/api -o /tmp/demo-web
cd /tmp/demo-web && python -m http.server 8099 --bind 127.0.0.1
```

`dotenv` does not override variables that are already set, so the inline
values win over `.env`. Even so, the safest setup on a new laptop is a
`.env` that holds only local values.

Demo data for screenshots came from `seed.cjs` in the owner's local
`D:\portfolio-videos\yathra-assets` folder, which is not in git, and from
Playwright scripts (`lib.mjs`, `capture.mjs`, `redesign.mjs`, `motion.mjs`)
that drive the web build at 390 px. `scripts/seed-demo.js` here seeds
against a real account. Don't edit or run it casually.

## Tests

```bash
# Pure tests (no DB): DB tests skip themselves
npm test
# Everything, with the local mongod from above
TEST_MONGODB_URI=mongodb://127.0.0.1:27299/yathra-test npm test
```

- `node:test`, files in `test/`. About **324 tests** pass with a local mongod.
  Each DB test file uses its own `-<suffix>` database and refuses a database
  whose name lacks "test".
- Known flaky: 4 RC-lookup tests fail when run just after Kerala midnight with
  `TZ=UTC`. The daily-limit count compares Kerala wall clock to real UTC
  `createdAt`. Not fixed yet.

## Rules for Claude (from the owner)

- **NEVER use or write to the production database.** The `.env` `MONGODB_URI`
  is PRODUCTION, and so is any `.env` in a copy of this repo. Run tests and
  local servers only with explicit local values as shown above. Prod access was
  granted once (2026-12-15, copying vehicles to the father's account) and only
  for that task.
- **Never print `.env` values** (no `cat .env`). List key names only.
- **Commit or push only when asked.** If on `master`, create a branch before
  committing. Never push to master; the owner merges PRs (merging deploys).
- **Confirm the approach before building a new feature:** explain how it works,
  its limits, cost and what changes, then wait for an explicit go-ahead. Small
  fixes to agreed things can go ahead.
- **No git worktrees.** Use plain branches in the one folder.
- **Stop only processes you started, by exact PID.** Never kill by name or a
  broad command-line filter (this once killed the owner's own `npm run dev`).
- Don't edit `scripts/seed-demo.js` or `scripts/seed-demo-ids.json`.
- **Preserve each file's line endings.** The working tree is a mix of CRLF and
  LF (`core.autocrlf=true`, LF in the index). Don't reformat whole files.
- Keep server messages that the app shows in Malayalam. Keep `tripMath.js`
  in step with the app's formulas.
- Ship the backend with the matching APK, and say so when a change needs a new
  APK or breaks old APKs.
- Explain things to the owner in plain language. Write they/them when
  referring to the owner in docs.

## Open items touching the backend

The full list is in the app repo's `docs/DECISIONS.md`. Backend-side:

- Onboarding (ON HOLD): `/auth/register` returns no token, so registering
  doesn't sign the user in.
- Confirm that master (PR #16, bill redesign) is deployed and Render is
  healthy; deploy together with APK build 16.
- Set `MIN_APP_LEVEL=2` only if wanted, after both phones run build ≥16.
- Financial year (`feature/financial-year`, from master without voice):
  deploy the backend before the APK that shows it. Older APKs ignore the new
  fields.
- Bill addresses (`feature/bill-address`): deploy the backend before the
  APK with "എന്റെ വിവരങ്ങൾ" and the contract address. Older APKs keep
  working (they send no address; saved ones stay).
- RC-lookup midnight test flake (above). Idea: cache vehicle classifications in
  memory; check that Render and Atlas regions match.
- If the public download page ever ships: limit RC lookups for strangers (they
  would spend the prepaid API Sathi balance).
- Remove the Atlas IP allow-list entry added for the 2026-12-15 data copy if it
  is still there.
