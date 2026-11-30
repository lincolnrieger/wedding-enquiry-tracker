# Wedding Enquiry Tracker

A web app for logging and following up wedding enquiries. It replaces the "Tracked Wedding Conversion Summary" spreadsheet. It runs on **Cloudflare Workers**, and the data lives in a **Cloudflare D1** database.

## What it does

Built for venue staff on computers, iPads and phones: big buttons, plain words, and every mistake can be undone.

- **Today** (the first screen): four cards that each answer "what do I need to do?": **Needs a reply** (new enquiries nobody has answered, oldest first, with how many days they've waited and a **Mark as replied** button), **Tours this week**, **Follow up** (toured over a week ago but not booked) and **Recently booked** 🎉.
- **One clear next step on each enquiry**: the top of an enquiry shows its stage as a coloured banner with one button for the next step, for example **✓ Mark as replied → Responded**. Moving on fills in the matching ticks and dates (such as "Initial response sent" and "Date of response"). Ticking one of those suggests moving the stage too.
- **Short form**: a new enquiry shows only the essentials (couple, email, phone, date of enquiry, how they found you, wedding date or season, guest numbers). Everything else is under **Show more details**. Admins choose which fields are essential in **Admin settings → Form fields**. If the email or phone is already in the list, the form says so and offers to open that enquiry instead.
- **Undo**: changing a stage, ticking a box or deleting shows a message with an **Undo** button for 8 seconds.
- **Not finished?** Closing a half-filled new enquiry asks **Add enquiry** or **Not now**. "Not now" keeps it on this device, and a banner offers to finish it or throw it away.
- **Quiet header**: it shows "Saving…" and "✓ Saved", or a red "Not saved – check your internet" with **Try again**. Changes are retried by themselves when the internet comes back. "Updates from others" only appears when someone else changed something you're looking at.
- **Phones**: enquiries show as cards, the search bar stays at the top, the tabs sit at the bottom, and a floating **+ Add enquiry** button is always in reach.

- **Add new enquiry**: one button opens a form with all the enquiry details. The first date field is pre-filled with today's date.
- **Search**: type any mix of words in any order. "sarah tom" and "tom sarah" both find "Sarah & Tom". Case, accents and punctuation don't matter. Phone numbers match on digits only (0412345678 finds 0412 345 678). Dates match as 2026-11-01, 1 Nov 2026, 1/11/2026 or 01/11/2026. Search also covers the stage, the assigned staff member and the enquiry number (#12). The search box works with phone and tablet keyboards, and live updates never interrupt typing.
- **Enquiries list**: filter by stage and sort any column. You can change an enquiry's stage, and tick or untick checklist items, straight from the list. The stage and name columns stay pinned while you scroll sideways.
- **Auto-save**: changes to an enquiry save by themselves as you type, and straight away when you tick, pick or click out of a box. There's no Save button to forget. If you close a half-filled *new* enquiry, you're asked whether to add it, keep it as a draft or discard it. Drafts are kept in your browser, even through a refresh, until you finish them.
- **Live updates for everyone**: the app pulls the latest from the database when you switch tabs, close a form, finish saving or come back to the window, and every 15 seconds while it's open, without interrupting typing.
- **Conversion & drop-off** (Summary): how many enquiries reached each stage, what share went on to the next stage, and how many were lost after each one. For example, it shows lost after touring separately from bookings that were later cancelled. It works from every stage an enquiry has been in. This history is recorded from this update onwards, so older enquiries only know their current stage.
- **Instant saving**: changes appear on screen straight away and save to the database in the background. "Saving…" shows in the header until the save finishes. If a save fails, you get a message and the list reloads from the database.
- **Board**: enquiries in columns by workflow stage (New enquiry → Responded → Tour booked → Toured → Booked / Lost). Tap **Move to ▾** on a card (or at the top of an enquiry) to change its stage. This works on iPads and phones. With a mouse you can also drag cards between columns.
- **Notes and history**: every change is logged with who made it and when. You can also add notes, such as a phone call or a follow-up.
- **Summary**: totals, conversion rate, average days to confirm, breakdowns by stage, by source and by any other dropdown, checklist progress, and enquiries per month.
- **Download for Excel**: download the current list to open in Excel. Cells that start with `=`, `+`, `-` or `@` get a leading `'` so text from web forms can't run as a spreadsheet formula.
- **Accounts**:
  - *Wedding staff* can add, edit and update enquiries.
  - *Admins* can also delete enquiries (they go to **Recently deleted** for 30 days) and use **Admin settings**:
    - **Form fields**: add, rename, reorder or remove fields. Field types are tick box, dropdown, date, text, long text, number, email, phone, and "days between two dates" (calculated automatically). Removed fields keep their saved answers and can be restored.
    - **Workflow stages**: add, rename, recolour, reorder or delete stages, and mark which stages count as "booked" and "lost".
    - **Staff accounts**: add people, switch roles, and deactivate people who leave. When you add someone, you get a **link to send them**. They open it and choose their own password. **Get password reset link** does the same for anyone who forgets their password. Links work once and expire after 7 days.
    - **Import**: bring in enquiries from a spreadsheet saved as CSV. Columns are matched to fields automatically, and you can change any match before importing. Dates like 26/10/2026 work. Values that don't fit their field are kept in Comments. New dropdown choices are added automatically. Big spreadsheets are sent in small batches, so imports of hundreds of rows with long comments work.
    - **Recently deleted**: bring back an enquiry deleted in the last 30 days.
    - **Activity log**: a read-only record of admin actions: accounts added, changed or deactivated, invite and reset links, changes to fields and stages, imports, exports, deleted and restored enquiries, and settings.
    - **General & privacy**: the venue or app name, and the optional "Remove contact details from lost enquiries after N months" setting (see Privacy below).

## First run

Open the deployed site. Because the database has no users yet, it asks you to create the **admin account**. After that, add staff from **Admin settings → Staff accounts**.

## Encryption key (do this before deploying)

Couples' details and notes are encrypted inside the app before they're saved. The app needs a secret key to do this. **Without the key the app won't start**: the sign-in screen tells you the key is missing, and nothing is saved.

1. Make a key. On a Mac or Linux computer, run:

   ```bash
   openssl rand -base64 32
   ```

   (Any 32 random bytes in base64 will do. The result is 44 characters long.)
2. **Back it up first.** Store it in your password manager, or print it and keep it somewhere safe. **If you lose the key, the enquiry data can't be read by anyone, including you.** Cloudflare backups don't include it.
3. Give it to Cloudflare as a secret called `DATA_ENCRYPTION_KEY`. Either run `npx wrangler secret put DATA_ENCRYPTION_KEY` and paste it, or in the dashboard open **Workers & Pages → wedding-enquiry-tracker → Settings → Variables and secrets → Add**, choose type **Secret**, name it `DATA_ENCRYPTION_KEY` and paste the key.

Never put the key in `wrangler.jsonc`, in the repo or in a chat message.

**Upgrading an existing site:** add the secret, then deploy. On first start the app encrypts the existing enquiries and notes in the background, in batches of 100. The app keeps working while this happens. Everyone has to sign in once more, because the sign-in cookie has a new name.

**Changing the key (rotation):** make a new key, set the current one as `DATA_ENCRYPTION_KEY_OLD` and the new one as `DATA_ENCRYPTION_KEY`. The app reads with either key and re-encrypts everything with the new one in the background. Once a day has passed, you can delete `DATA_ENCRYPTION_KEY_OLD`. Back up the new key before you start.

**What this protects against:** someone getting a copy of the database, a database export or backup, or access to the D1 console in Cloudflare. They see only scrambled text like `v1.HTU23KZ1:…`.

**What it doesn't protect against:** someone who signs in with a stolen login (especially an admin's), or someone who can change or deploy the Worker code, because the Worker has to decrypt the data to show it. Two-step sign-in and Cloudflare Access (below) help with stolen logins.

Search and the summary work as before, because they run in the browser on the decrypted list. Stage history, dates of changes, field settings and staff accounts aren't encrypted. Staff passwords are stored as one-way hashes.

## Deploying (GitHub → Cloudflare)

Set the encryption key first (see above). You don't need to set up a database by hand. On the first deploy, Wrangler creates a D1 database called `wedding-enquiries` in your Cloudflare account. The app creates its tables the first time someone opens it.

1. In the Cloudflare dashboard, go to **Workers & Pages → Create → Import a repository**. Pick this GitHub repo.
2. Leave the build command empty. The deploy command is `npx wrangler deploy`, which is the default.
3. Deploy. Every push to `main` then redeploys automatically.

To deploy from your own computer instead, run `npm install`, then `npx wrangler login`, then `npm run deploy`.

The deploy also sets up a free sign-in rate limiter (`LOGIN_LIMITER` in `wrangler.jsonc`) and a daily clean-up job (the `triggers` cron). Neither needs any setup.

**Moving to another Cloudflare account** (for example one owned by the organisation), including bringing existing enquiries across: see [DEPLOY-NEW-ACCOUNT.md](DEPLOY-NEW-ACCOUNT.md).

### If a Cloudflare build fails

- **Fails instantly with no log**: Cloudflare couldn't read the repo. In GitHub, open **Settings → Integrations → Applications → Cloudflare Workers and Pages → Configure** and make sure this repo is selected. Then click **Retry build** in Cloudflare.
- **"name mismatch"**: the Worker in Cloudflare must be called `wedding-enquiry-tracker`, the same as `name` in `wrangler.jsonc`.
- **Node version errors**: `.node-version` pins Node 22, which Wrangler 4 requires.

### GitHub branches

`main` is the branch Cloudflare deploys. Make it the default branch in GitHub under **Settings → General → Default branch**. Changes are made on another branch and merged into `main` with a pull request. Each merge redeploys the site.

### Database changes

All the customisation (fields, stages, accounts) is stored as data, so day-to-day changes never need a database migration. When a developer adds a new file to `migrations/`, they also add it to the `MIGRATIONS` list in `src/worker.js`. The app then applies it automatically the next time it starts.

## Local development

```bash
npm install
cp .dev.vars.example .dev.vars   # then put a key in it: openssl rand -base64 32
npm run dev                      # sets up a local database and serves http://localhost:8787
```

`.dev.vars` is never committed. Use a different key for development than in production.

## Project layout

```
src/worker.js        API: auth, encryption, enquiries, admin (fields/stages/users/audit)
src/common-passwords.txt  The 1,000 most common passwords, which are refused
public/              Frontend (plain HTML/CSS/JS, no build step)
public/_headers      Security headers for the pages and files
public/fonts/        Self-hosted fonts (Inter, Cormorant Garamond; SIL Open Font License)
public/vendor/       qrcode-generator (MIT) for the two-step sign-in QR code
migrations/          D1 schema and default fields and stages
wrangler.jsonc       Cloudflare config (Worker + static assets + D1 binding)
```

## Security notes

Layers, from the outside in:

- **Optional extra gate: Cloudflare Access.** For a zero-code extra layer, put the whole site behind [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/applications/configure-apps/self-hosted-public-app/) (free for up to 50 people). In the Cloudflare dashboard open **Zero Trust → Access → Applications → Add an application → Self-hosted**, enter the site's address, and add a policy such as "Emails ending in @yourvenue.com.au" or a list of staff emails. Staff then confirm their email with a one-time code before they even see the sign-in page. The app's own sign-in still applies.
- **Security headers** on every page and API response: a strict Content Security Policy (only the site's own scripts, styles and fonts; the site can't be framed), HSTS, `nosniff`, `Referrer-Policy: no-referrer` and a `Permissions-Policy` that turns off camera, microphone, location and payments. Pages get them from `public/_headers`, and the Worker adds them to `/api` responses. The fonts are self-hosted, so no visitor data goes to Google. Check them with `curl -I https://your-site/`.
- **Cross-site request protection:** every change must be JSON, must come with an `Origin` header matching the site, and the cookie is `SameSite=Lax`.
- **Sign-in protection:**
  - After 5 wrong passwords, the account pauses sign-in for 15 minutes.
  - Each network address is also limited: 10 sign-in attempts a minute (Workers Rate Limiting binding) and 30 failed attempts per 15 minutes across all accounts (a small D1 table). This stops guessing spread across many accounts.
  - Wrong passwords, unknown emails and paused accounts all get the same message, so nobody can find out which emails have accounts.
- **Passwords** are hashed with PBKDF2-SHA256 (100,000 iterations). Staff passwords can be any length. Admin passwords need at least 8 characters. The 1,000 most common passwords (such as `password1`) are refused for everyone. The app suggests three random words, like *teapot-river-garden*.
- **Two-step sign-in (optional, admins):** **account menu → Turn on two-step sign-in** walks you through scanning a QR code with an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password and others). You get 10 recovery codes for when a phone is lost; each works once. If an admin loses both, another admin can turn it off under **Staff accounts → Edit**. The authenticator secret is stored encrypted. It's off by default and not offered to staff accounts.
- **Sessions:** a random token in a `__Host-wet_session` cookie (HttpOnly, Secure, SameSite=Lax, this site only). The database stores only the token's hash. You're signed out after 8 hours without using the app, and after 14 days at most. Every sign-in gets a new token. The header always shows who is signed in, because venue computers are shared. **Account menu → Sign out on every device** ends all your sessions. Deactivating a user, changing their role or resetting their password signs them out everywhere.
- **Invite and reset links** are random, single-use and expire after 7 days. The database stores only their hashes. The code sits after the `#` in the link, so it never shows up in server logs.
- **Encryption at rest** of enquiry details and notes with AES-256-GCM, on top of Cloudflare's own disk encryption. See "Encryption key" above.
- **Activity log and safe delete:** admin actions are recorded in **Admin settings → Activity log**. Deleted enquiries go to **Recently deleted** for 30 days, then are removed for good by the daily clean-up.

## Privacy (Australian Privacy Act)

- **Remove old contact details:** in **Admin settings → General & privacy**, you can turn on "Remove contact details from lost enquiries after N months". It removes names, emails, phone numbers and notes from enquiries in a "lost" stage that haven't changed for that long. The stage and dates stay, so the Summary numbers don't change. It's off by default, and it can't be undone, so pick a period that suits your business (for example 24 months).
- **Backups:** D1 keeps a rolling 30-day history called [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/). You can restore the database to any minute in the last 30 days with `npx wrangler d1 time-travel restore wedding-enquiries --timestamp=<time>`. Restoring also brings back data that was deleted or removed since that time. Restored data is still encrypted, so you need the same encryption key to read it.
