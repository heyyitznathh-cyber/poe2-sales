# Ange's Ledger - shared server

Lets anyone enter their PoE2 account name and get sale alerts.
Runs free on Cloudflare Workers: `src/index.js` (server + once-a-minute checks),
`src/webpush.js` (phone alerts), `public/` (the app), `schema.sql` (database).

Deploys automatically from GitHub (`.github/workflows/deploy-cloud.yml`) once the
repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` exist.

Capacity: `CHECKS_PER_MINUTE` trade searches per minute are shared by all players.
The owner (`OWNER_ACCOUNT`) is checked every minute; everyone else takes turns.
