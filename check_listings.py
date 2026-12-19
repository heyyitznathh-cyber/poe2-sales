#!/usr/bin/env python3
"""
NOTIINATE - PoE2 Sales Tracker
Runs once each time GitHub's timer fires:
  1. Looks up your listings on the official PoE2 trade site
  2. Compares them with the last check (stored in data.json)
  3. Sends a phone push (ntfy) for anything that disappeared = sold
  4. Saves data.json, which the dashboard page reads

Settings come from environment variables (set in the workflow / GitHub secrets):
  POE_ACCOUNT    your account, e.g. NOTIINATE#2510
  POE_LEAGUE     optional, blank = current PoE2 trade league picked automatically
  NTFY_TOPIC     your private ntfy topic name (GitHub secret)
  DASHBOARD_URL  link opened when you tap a notification
  TEST_ALERT     "true" sends a test push and exits
"""
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

BASE = "https://www.pathofexile.com"
UA = "NOTIINATE-PoE2-Sales-Tracker/1.0 (personal sales notifier; contact NOTIINATE#2510)"
DATA_FILE = os.environ.get("DATA_FILE", "data.json")
FETCH_BATCH = 10          # trade site returns max 10 items per fetch
PAUSE = 1.5               # seconds between requests, to stay gentle
SAVE_EVERY_MIN = 15       # save a heartbeat every 15 min even with no changes
MAX_SOLD_HISTORY = 300

CURRENCY_NAMES = {
    "divine": "Divine", "exalted": "Exalted", "chaos": "Chaos", "mirror": "Mirror",
    "aug": "Augmentation", "transmute": "Transmutation", "regal": "Regal",
    "alch": "Alchemy", "vaal": "Vaal", "annul": "Annulment", "chance": "Chance",
    "gcp": "Gemcutter's", "bauble": "Glassblower's", "whetstone": "Whetstone",
    "scrap": "Scrap", "wisdom": "Wisdom", "artificers": "Artificer's",
}


def now_iso():
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def log(msg):
    print(f"[{datetime.now(timezone.utc):%H:%M:%S}] {msg}", flush=True)


# ---------------------------------------------------------------- web helpers
def http_json(method, url, body=None):
    """Call the trade site, respecting its slow-down requests."""
    data = json.dumps(body).encode() if body is not None else None
    headers = {"User-Agent": UA, "Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    for attempt in range(3):
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code == 429:
                wait = min(int(e.headers.get("Retry-After", "60") or 60), 300)
                log(f"Trade site asked us to slow down - waiting {wait}s")
                time.sleep(wait + 1)
                continue
            body_txt = e.read().decode("utf-8", "replace")[:300]
            raise RuntimeError(f"Trade site error {e.code} for {url}: {body_txt}")
    raise RuntimeError("Trade site kept rate-limiting, will try next run")


def send_push(topic, title, message, click=None, tags="moneybag", priority="high"):
    if not topic:
        log("No NTFY_TOPIC set - skipping phone push")
        alert_log("SKIPPED | NTFY_TOPIC secret is empty or not visible to the workflow")
        return
    # JSON publishing: title and message travel in the body, so nothing gets lost
    payload = {
        "topic": topic,
        "title": title,
        "message": message,
        "tags": [t.strip() for t in tags.split(",") if t.strip()],
        "priority": {"min": 1, "low": 2, "default": 3, "high": 4, "max": 5}.get(priority, 4),
    }
    if click:
        payload["click"] = click
    req = urllib.request.Request(
        "https://ntfy.sh/", data=json.dumps(payload).encode("utf-8"), method="POST",
        headers={"Content-Type": "application/json", "User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            reply = r.read().decode("utf-8", "replace")[:400]
            log(f"Push sent: {title} (ntfy replied {r.status})")
            alert_log(f"OK {r.status} | {title} | {reply}")
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")[:400]
        log(f"Push failed: {e.code} {body}")
        alert_log(f"FAILED {e.code} | {title} | {body}")
    except Exception as e:  # a failed push should never break the tracker
        log(f"Push failed: {e}")
        alert_log(f"FAILED | {title} | {e}")


def alert_log(line):
    """Keep the last 20 alert results in alert-log.txt for troubleshooting."""
    path = "alert-log.txt"
    try:
        old = open(path, encoding="utf-8").read().splitlines()
    except FileNotFoundError:
        old = []
    old.append(f"{now_iso()} {line}")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(old[-20:]) + "\n")


# ---------------------------------------------------------------- trade site
def load_currency_info(state):
    """Official currency names + pictures from the trade site, refreshed daily."""
    if state.get("currency") and minutes_since(state.get("currency_at", "")) < 1440:
        return
    try:
        res = http_json("GET", f"{BASE}/api/trade2/data/static")
        out = {}
        for group in res.get("result", []) or []:
            for e in group.get("entries", []) or []:
                cid, img = e.get("id"), e.get("image")
                if not cid or not img:
                    continue
                if img.startswith("/"):
                    img = "https://web.poecdn.com" + img
                out[cid] = {"name": e.get("text") or cid, "icon": img}
        if out:
            state["currency"] = out
            state["currency_at"] = now_iso()
            log(f"Loaded {len(out)} currency pictures")
    except Exception as e:
        log(f"Couldn't load currency pictures (will retry tomorrow): {e}")
        state["currency_at"] = now_iso()


def pick_league(wanted):
    if wanted:
        return wanted
    res = http_json("GET", f"{BASE}/api/trade2/data/leagues")
    leagues = [l for l in res.get("result", []) if l.get("realm", "poe2") == "poe2"]
    skip = ("standard", "hardcore", "hc ", "ssf", "solo", "ruthless")
    for l in leagues:
        name = (l.get("id") or "").lower()
        if not any(s in name + " " for s in skip):
            return l["id"]
    return leagues[0]["id"] if leagues else "Standard"


def search_ids(account, league, sort_dir):
    query = {
        "query": {
            "status": {"option": "any"},
            "filters": {"trade_filters": {"filters": {"account": {"input": account}}}},
        },
        "sort": {"price": sort_dir},
    }
    url = f"{BASE}/api/trade2/search/poe2/{urllib.parse.quote(league)}"
    res = http_json("POST", url, query)
    return res.get("id"), res.get("result", []) or [], int(res.get("total", 0) or 0)


def fetch_items(ids, query_id):
    out = {}
    for i in range(0, len(ids), FETCH_BATCH):
        chunk = ids[i:i + FETCH_BATCH]
        url = f"{BASE}/api/trade2/fetch/{','.join(chunk)}?query={query_id}&realm=poe2"
        res = http_json("GET", url)
        for entry in res.get("result", []) or []:
            if entry and entry.get("id"):
                out[entry["id"]] = simplify(entry)
        time.sleep(PAUSE)
    return out


def simplify(entry):
    item = entry.get("item", {}) or {}
    listing = entry.get("listing", {}) or {}
    price = listing.get("price") or {}
    name = (item.get("name") or "").strip()
    base = (item.get("typeLine") or item.get("baseType") or "").strip()
    cur = price.get("currency")
    return {
        "name": name or base or "Unknown item",
        "base": base if name else "",
        "rarity": item.get("rarity") or ("Unique" if item.get("frameType") == 3 else ""),
        "ilvl": item.get("ilvl"),
        "stack": item.get("stackSize"),
        "icon": item.get("icon"),
        "price_amount": price.get("amount"),
        "price_currency": cur,
        "price_text": price_text(price.get("amount"), cur),
        "listed_at": listing.get("indexed"),
        "tab": (listing.get("stash") or {}).get("name"),
    }


def price_text(amount, cur):
    if amount is None or not cur:
        return "No price"
    amt = int(amount) if float(amount).is_integer() else round(float(amount), 2)
    return f"{amt} {CURRENCY_NAMES.get(cur, cur.title())}"


# ---------------------------------------------------------------- main logic
def load_state():
    try:
        with open(DATA_FILE, encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def save_state(state):
    with open(DATA_FILE, "w", encoding="utf-8") as f:
        json.dump(state, f, indent=1, ensure_ascii=False)


def minutes_since(iso):
    try:
        then = datetime.fromisoformat(iso)
        return (datetime.now(timezone.utc) - then).total_seconds() / 60
    except Exception:
        return 1e9


def run():
    account = os.environ.get("POE_ACCOUNT", "NOTIINATE#2510").strip()
    topic = os.environ.get("NTFY_TOPIC", "").strip()
    dash = os.environ.get("DASHBOARD_URL", "").strip() or None

    if os.environ.get("TEST_ALERT", "").lower() == "true":
        send_push(topic, "PoE2 Sales Tracker is connected",
                  f"Test alert for {account}. You'll get a push like this when an item sells.",
                  click=dash, tags="white_check_mark")
        return

    state = load_state()
    if minutes_since(state.get("paused_until", "")) < 0:
        log(f"Trade site asked us to back off - paused until {state['paused_until']}")
        return True
    first_run = "listings" not in state
    listings = state.get("listings", {})
    sold = state.get("sold", [])
    before = json.dumps([sorted(listings), sold], sort_keys=True)

    try:
        wanted = os.environ.get("POE_LEAGUE", "").strip()
        if not wanted and state.get("league") and minutes_since(state.get("league_at", "")) < 360:
            league = state["league"]
        else:
            league = pick_league(wanted)
            state["league_at"] = now_iso()
        if state.get("league") and state["league"] != league:
            log(f"League changed {state['league']} -> {league}, starting fresh listing list")
            listings, first_run = {}, True

        qid, ids, total = search_ids(account, league, "asc")
        seen = list(ids)
        if total > len(ids):          # more than 100 listings: also grab the priciest 100
            time.sleep(PAUSE)
            _, ids_desc, _ = search_ids(account, league, "desc")
            seen += [i for i in ids_desc if i not in seen]
        complete_view = total <= len(seen)
        log(f"{league}: trade site shows {total} listings, we can see {len(seen)}")
    except Exception as e:
        log(f"Check failed: {e}")
        state["last_error"] = str(e)[:300]
        state["last_error_at"] = now_iso()
        if " 403 " in str(e) or "rate-limiting" in str(e):
            until = datetime.now(timezone.utc).timestamp() + 60 * 60
            state["paused_until"] = datetime.fromtimestamp(until, timezone.utc).replace(microsecond=0).isoformat()
            state["saved_at"] = ""  # make sure the pause gets saved
        if minutes_since(state.get("saved_at", "")) >= SAVE_EVERY_MIN:
            state["saved_at"] = now_iso()
            save_state(state)
        return False

    load_currency_info(state)

    # Details only for new items (plus a full refresh hourly for price edits)
    full_refresh = minutes_since(state.get("full_refresh_at", "")) >= 60
    need = [i for i in seen if full_refresh or i not in listings]
    if need:
        time.sleep(PAUSE)
        fresh = fetch_items(need, qid)
        for i, info in fresh.items():
            info["first_seen"] = listings.get(i, {}).get("first_seen") or now_iso()
            listings[i] = info
    if full_refresh:
        state["full_refresh_at"] = now_iso()

    # Anything we had that is now gone = sold (or taken down)
    seen_set = set(seen)
    gone = [i for i in list(listings) if i not in seen_set]
    suspicious_empty = len(seen) == 0 and len(listings) > 3
    new_sales = []
    for i in gone:
        info = listings[i]
        if not complete_view:
            continue  # can't tell: it might just be outside the 200 we can see
        if suspicious_empty:
            info["misses"] = info.get("misses", 0) + 1
            if info["misses"] < 2:
                continue  # empty result could be a hiccup - confirm next run
        listings.pop(i)
        if not first_run:
            info["sold_at"] = now_iso()
            info.pop("misses", None)
            new_sales.append(info)
    for i in seen_set & set(listings):
        listings[i].pop("misses", None)

    if len(new_sales) > 5:
        for info in new_sales:
            sold.insert(0, info)
        lines = "\n".join(f"- {s['name']}: {s['price_text']}" for s in new_sales[:12])
        more = f"\n...and {len(new_sales) - 12} more" if len(new_sales) > 12 else ""
        send_push(topic, f"{len(new_sales)} items sold!",
                  f"{lines}{more}\nCollect your currency from Ange!", click=dash)
        new_sales_to_push = []
    else:
        new_sales_to_push = new_sales
    for info in new_sales_to_push:
        sold.insert(0, info)
        extra = f" (x{info['stack']})" if info.get("stack") and info["stack"] > 1 else ""
        send_push(topic, f"Sold: {info['name']} - {info['price_text']}",
                  f"{info['name']}{extra}" + (f" ({info['base']})" if info.get("base") else "")
                  + f"\nPrice: {info['price_text']}\nCollect your currency from Ange!",
                  click=dash)
        time.sleep(0.5)
    sold = sold[:MAX_SOLD_HISTORY]

    state.update({
        "account": account,
        "league": league,
        "trade_link": f"{BASE}/trade2/search/poe2/{urllib.parse.quote(league)}/{qid}" if qid else None,
        "total_on_site": total,
        "complete_view": complete_view,
        "listings": listings,
        "sold": sold,
        "last_check": now_iso(),
        "last_error": None,
        "paused_until": None,
    })
    pending = any(v.get("misses") for v in listings.values())
    changed = pending or json.dumps([sorted(listings), sold], sort_keys=True) != before
    if changed or first_run or full_refresh or minutes_since(state.get("saved_at", "")) >= SAVE_EVERY_MIN:
        state["saved_at"] = now_iso()
        save_state(state)
        log(f"Saved: {len(listings)} listed, {len(new_sales)} new sale(s)")
    else:
        log("No changes")
    return True


def commit_and_push():
    """Save data.json / alert-log.txt to GitHub so the app sees them."""
    files = [f for f in ("data.json", "alert-log.txt") if os.path.exists(f)]
    if not files:
        return
    subprocess.run(["git", "add", *files], check=False)
    if subprocess.run(["git", "diff", "--cached", "--quiet"]).returncode == 0:
        return
    subprocess.run(["git", "commit", "-q", "-m", "Update listings"], check=False)
    for _ in range(3):
        subprocess.run(["git", "pull", "-q", "--rebase"], check=False)
        if subprocess.run(["git", "push", "-q"]).returncode == 0:
            return
        time.sleep(5)
    log("Couldn't push update, will try again next minute")


def watch(minutes):
    """Check once a minute for `minutes`, saving to GitHub after each check."""
    end = time.time() + minutes * 60
    while True:
        started = time.time()
        try:
            run()
        except Exception as e:
            log(f"Check crashed: {e}")
        try:
            commit_and_push()
        except Exception as e:
            log(f"Save crashed: {e}")
        every = int(os.environ.get("CHECK_EVERY_SECONDS", "300") or 300)
        if time.time() + every > end:
            break
        time.sleep(max(5, every - (time.time() - started)))


if __name__ == "__main__":
    loop = int(os.environ.get("LOOP_MINUTES", "0") or 0)
    if loop > 0 and os.environ.get("TEST_ALERT", "").lower() != "true":
        watch(loop)
    else:
        ok = run()
        sys.exit(0 if ok is not False else 1)
