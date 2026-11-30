# Moving the app to a different Cloudflare account

These steps install the Wedding Enquiry Tracker in a new Cloudflare account, for example one owned by Scouts SA ICT. They also cover how to bring the existing enquiries across, if you want to.

## What it needs

- **A Cloudflare account.** The app runs on Cloudflare Workers with a Cloudflare D1 database. The free plan is enough. Use an account owned by the organisation, with two-factor sign-in turned on, and at least two people who can sign in to it.
- **It won't run on ordinary shared web hosting** (cPanel, PHP or WordPress hosting). It needs Cloudflare Workers. Running it on another server would need code changes.
- **To deploy from a computer:** Node.js 22 or later.

> **The dashboard's "Upload" / drag-and-drop option won't work.** It only handles plain static websites, and says *"This uploader does not yet support projects that require a build process"*. Use option A (no terminal) or option B below.

## A. Deploy without a terminal (import from GitHub)

1. **Create the database first, in Australia/Oceania.** In the new Cloudflare account, open **Storage & databases → D1 → Create database**. Name it exactly `wedding-enquiries` and set **Location** to **Oceania**. Do this before step 3, otherwise the deploy creates its own database without a location.
2. **Make an encryption key** and back it up (password manager, or printed and kept somewhere safe). If you're bringing data across and the old site already has a `DATA_ENCRYPTION_KEY`, use **that same key** instead.
   - **Windows:** open PowerShell and paste:

     ```powershell
     $b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)
     ```

   - **Mac:** open Terminal and paste:

     ```bash
     openssl rand -base64 32
     ```

3. Open **Workers & Pages → Create → Import a repository**. Connect GitHub and pick the repository. Leave the build command empty; the deploy command is `npx wrangler deploy`. Choose the branch that has this version of the code. If the pull request isn't merged yet, that's `claude/modest-planck-x3ok54`.
4. Deploy. Until the key is set, the site only shows "This app isn't ready yet: the data encryption key hasn't been set". That's expected. Nothing is saved, and the database isn't touched.
5. Open the new Worker's **Settings → Variables and secrets → Add**. Choose type **Secret**, name it `DATA_ENCRYPTION_KEY`, paste the key and save. Cloudflare redeploys by itself.
6. Check **Settings → Bindings**: `DB` should point to the `wedding-enquiries` database you created in step 1.
7. Open the site. On a fresh database it asks you to create the first admin account. To bring existing enquiries across, do section 2 *before* this step.

## B. Deploy from a computer (terminal)

1. Unzip the package and open a terminal in the folder.
2. Install and sign in to the **new** account:

   ```bash
   npm install
   ```

   ```bash
   npx wrangler login
   ```

3. **Create the database in Australia/Oceania** (this is a location hint, the best Cloudflare offers):

   ```bash
   npx wrangler d1 create wedding-enquiries --location=oc
   ```

   Copy the `database_id` it prints into `wrangler.jsonc`, inside the `d1_databases` entry:

   ```jsonc
   "d1_databases": [
     { "binding": "DB", "database_name": "wedding-enquiries", "database_id": "PASTE-ID-HERE", "migrations_dir": "migrations" }
   ],
   ```

4. If the new account already has a Worker called `wedding-enquiry-tracker`, change `"name"` in `wrangler.jsonc`.
5. **Set the encryption key** (see "Encryption key" in README.md). For a fresh start, make a new key with `openssl rand -base64 32` and back it up. If you're bringing data across (step 2), use the **same key as the old site**.

   ```bash
   npx wrangler secret put DATA_ENCRYPTION_KEY
   ```

6. Deploy:

   ```bash
   npm run deploy
   ```

7. Open the address it prints. On a fresh database, it asks you to create the first admin account.

## 2. Bring existing enquiries across (optional)

Do this **before anyone opens the new site**, so the database is still empty.

1. Signed in to the **old** account (`npx wrangler login`), export it:

   ```bash
   npx wrangler d1 export wedding-enquiries --remote --output=wedding-backup.sql
   ```

2. Signed in to the **new** account, import it:

   ```bash
   npx wrangler d1 execute wedding-enquiries --remote --file=wedding-backup.sql
   ```

3. Make sure the new site's `DATA_ENCRYPTION_KEY` is the same as the old one. Otherwise, the enquiries can't be read.
4. **Delete `wedding-backup.sql` from your computer** once it's imported. Enquiry details in it are encrypted, but it also holds staff names, emails and password hashes.

Staff keep their existing passwords. Everyone signs in again on the new address.

## 3. Afterwards

- Add a custom domain (for example on a Scouts SA domain) under the Worker's **Settings → Domains & Routes**.
- Optional: put the site behind **Cloudflare Access** with the organisation's Microsoft 365 sign-in (see "Security notes" in README.md).
- Once the new site is working, delete the old Worker and database in the old account, so there's only one copy of the data.
