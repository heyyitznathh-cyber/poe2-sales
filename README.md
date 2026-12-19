# PoE2 Sales Tracker - NOTIINATE

Watches NOTIINATE#2510's Path of Exile 2 merchant listings on the official trade site
about every 15 minutes, sends a phone push (via the ntfy app) when an item sells, and
shows listings, sold history and earnings on a phone-friendly dashboard:

https://heyyitznathh-cyber.github.io/poe2-sales/

- `check_listings.py` - the checker (runs on GitHub Actions)
- `.github/workflows/tracker.yml` - the 15-minute timer
- `index.html` - the dashboard
- `data.json` - created automatically after the first check

Needs the repository secret `NTFY_TOPIC`.
"Sold" means the item left the trade site, so it could also be one you took down yourself.
