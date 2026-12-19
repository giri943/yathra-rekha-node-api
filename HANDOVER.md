# Handover: setting up Yathra Rekha on a new laptop

A short checklist for the owner. The details are in `CLAUDE.md` (this repo)
and in the app repo's `CLAUDE.md`, `HANDOVER.md` and `docs/DECISIONS.md`.

> **Claude memory does not carry over.** The old laptop's Claude Code account,
> its memory folder and its chat history are gone with it. The `CLAUDE.md`
> files in both repos restore that context: Claude Code reads them by itself.
> On the new laptop, start Claude Code inside the repo folder.
> **This backend repo is public**, so keep secrets and personal details out of
> it.

## 1. Accounts and links

- GitHub: **giri943**
  - App (private): https://github.com/giri943/yaathra-rekha-app
  - Backend (public): https://github.com/giri943/yathra-rekha-node-api
  - CV site: https://github.com/giri943/girishsoman (moved from `MY-CV-WEBSITE`)
- Render (backend hosting, auto-deploys `master`): https://yaathra-rekha-app.onrender.com
- MongoDB Atlas: database `yathra-rekha` (the production data)
- Telegram: the bot made with BotFather. cron-job.org runs the 9:00, 19:00
  and 20:30 jobs.
- Google Cloud/Firebase: the OAuth client and the app's release SHA-1
- API Sathi (apisathi.in): RC lookups, prepaid balance

## 2. Install

- Node **24.x** (package.json needs `>=24.22.3 <25`)
- MongoDB Community **8.0** (for local tests only)
- Git. GitHub CLI `gh` is optional (`gh auth login`).
- For the app: Flutter **3.35.7**, Android Studio (SDK + its JDK). See the app
  repo's HANDOVER.md.

## 3. Clone

```bash
git clone https://github.com/giri943/yathra-rekha-node-api.git yathra-rekha-node-backend
git clone https://github.com/giri943/yaathra-rekha-app.git yathra-rekha-app
cd yathra-rekha-node-backend && npm ci
```

Keeping the two folders side by side is easiest; the notes assume it.

## 4. Restore the secrets (from the private backup, never from git)

- Backend `.env`: copy `.env.example` to `.env`, then fill in the values from
  **Render → Environment** or the private backup. The key names are listed in
  CLAUDE.md under "Environment variables". A `.env` that holds the production
  `MONGODB_URI` reaches the live database. For day-to-day work, keep the
  local one pointing at a local mongod.
- App signing (`android/key.properties` + `yathra-rekha-upload.jks`): see the
  app repo's HANDOVER.md.

## 5. Run locally and test

See CLAUDE.md → "Running locally" and "Tests". In short: start a local mongod
on 27299, run the API on 3999 with local values, then run
`TEST_MONGODB_URI=mongodb://127.0.0.1:27299/yathra-test npm test`. About 259
tests should pass.

## 6. Build the APK

Done in the app repo: `flutter build apk --release --split-per-abi
--build-number=16` (the last build was 15). See the app repo's HANDOVER.md for
which file goes to which phone.

## 7. Deploy

1. Push a branch and open a PR into `master`.
2. Merge it. Render deploys `master` by itself. Wait for "Live" in the Render
   dashboard and check that `GET https://yaathra-rekha-app.onrender.com/`
   answers.
3. Then install the matching APK on both phones.
4. If a deploy hangs at "Deploying...": Manual Deploy → Clear build cache &
   deploy.

## 8. Things only the owner can keep (back these up privately)

- The release keystore `yathra-rekha-upload.jks` and the passwords and alias in
  `android/key.properties`. **Without them, no update will ever install over
  the existing app.**
- Every `.env` value: `MONGODB_URI`, `JWT_SECRET`, `GOOGLE_CLIENT_ID`,
  `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, `TELEGRAM_WEBHOOK_SECRET`,
  `CRON_SECRET` and `API_SATHI_KEY`. Render keeps a copy too.
- The GitHub fine-grained token used by cron-job.org, and when it expires.
- Logins: Render, Atlas, cron-job.org, BotFather (Telegram), Google
  Cloud/Firebase and API Sathi.
