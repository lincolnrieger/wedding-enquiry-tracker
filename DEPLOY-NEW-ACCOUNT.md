# Moving the app to a different Cloudflare account

These steps install the Wedding Enquiry Tracker in a new Cloudflare account, for example one owned by Scouts SA ICT. They also cover how to bring the existing enquiries across, if you want to.

## What it needs

- **A Cloudflare account.** The app runs on Cloudflare Workers with a Cloudflare D1 database. The free plan is enough. Use an account owned by the organisation, with two-factor sign-in turned on, and at least two people who can sign in to it.
- **It won't run on ordinary shared web hosting** (cPanel, PHP or WordPress hosting). It needs Cloudflare Workers. Running it on another server would need code changes.
- **To deploy from a computer:** Node.js 22 or later.

## 1. Deploy to the new account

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

Instead of steps 2 to 6, you can put the code in a GitHub repository the organisation owns and use **Workers & Pages → Create → Import a repository**. Do step 3 first, and set the secret in **Settings → Variables and secrets** before the first visit.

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
