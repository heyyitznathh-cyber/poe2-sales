// Ange's Ledger — shared server.
// Every minute: checks the owner's shop plus the players who've waited longest,
// spots items that left the trade site (= sold) and sends phone alerts.

import { generateVapidKeys, sendPush } from "./webpush.js";

const BASE = "https://www.pathofexile.com";
const FETCH_BATCH = 10;
const MAX_SOLD = 200;
const ACTIVE_DAYS = 21;           // players who haven't opened the app in 3 weeks are paused
const SUBREQUEST_BUDGET = 45;     // Cloudflare free plan allows 50 outbound requests per run
const ACCOUNT_RE = /^[^#\s]{2,40}#\d{4}$/;

const now = () => new Date().toISOString();
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
});
const randomId = (bytes = 16) => [...crypto.getRandomValues(new Uint8Array(bytes))]
  .map(b => b.toString(16).padStart(2, "0")).join("");

// ------------------------------------------------------------------ meta store
async function getMeta(env, k) {
  const row = await env.DB.prepare("SELECT v FROM meta WHERE k = ?").bind(k).first();
  return row ? JSON.parse(row.v) : null;
}
async function setMeta(env, k, v) {
  await env.DB.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
    .bind(k, JSON.stringify(v)).run();
}
async function getVapid(env) {
  let v = await getMeta(env, "vapid");
  if (!v) { v = await generateVapidKeys(); await setMeta(env, "vapid", v); }
  return v;
}

// ------------------------------------------------------------------ trade site
class Budget {
  constructor(n) { this.left = n; }
  take(n = 1) { if (this.left < n) throw new BudgetError(); this.left -= n; }
}
class BudgetError extends Error {}
class RateLimited extends Error { constructor(wait) { super("rate limited"); this.wait = wait; } }

async function trade(env, budget, method, path, body) {
  budget.take();
  const res = await fetch((env.TRADE_BASE || BASE) + path, {
    method,
    headers: {
      "User-Agent": `AngesLedger/1.0 (PoE2 shop sale notifier; contact ${env.CONTACT})`,
      "Accept": "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 429) throw new RateLimited(parseInt(res.headers.get("Retry-After") || "60", 10));
  if (!res.ok) {
    const txt = (await res.text()).slice(0, 200);
    throw new Error(`Trade site ${res.status}: ${txt}`);
  }
  return res.json();
}

async function currentLeague(env, budget) {
  const cached = await getMeta(env, "league");
  if (cached && Date.now() - Date.parse(cached.at) < 6 * 3600e3) return cached.id;
  const res = await trade(env, budget, "GET", "/api/trade2/data/leagues");
  const leagues = (res.result || []).filter(l => (l.realm || "poe2") === "poe2");
  const skip = ["standard", "hardcore", "hc ", "ssf", "solo", "ruthless"];
  const pick = leagues.find(l => !skip.some(s => (l.id.toLowerCase() + " ").includes(s))) || leagues[0];
  const id = pick ? pick.id : "Standard";
  await setMeta(env, "league", { id, at: now() });
  return id;
}

async function refreshCurrency(env, budget) {
  const cached = await getMeta(env, "currency");
  if (cached && Date.now() - Date.parse(cached.at) < 24 * 3600e3) return;
  try {
    const res = await trade(env, budget, "GET", "/api/trade2/data/static");
    const map = {};
    for (const g of res.result || []) for (const e of g.entries || []) {
      if (!e.id || !e.image) continue;
      map[e.id] = { name: e.text || e.id, icon: e.image.startsWith("/") ? "https://web.poecdn.com" + e.image : e.image };
    }
    await setMeta(env, "currency", { at: now(), map });
  } catch (e) {
    if (e instanceof RateLimited || e instanceof BudgetError) throw e;
    await setMeta(env, "currency", { at: now(), map: cached ? cached.map : {} });
  }
}

const SHORT = { divine: "Divine", exalted: "Exalted", chaos: "Chaos", mirror: "Mirror", annul: "Annulment",
  regal: "Regal", alch: "Alchemy", vaal: "Vaal", aug: "Augmentation", transmute: "Transmutation" };
function priceText(amount, cur) {
  if (amount == null || !cur) return "No price";
  const a = Number.isInteger(+amount) ? +amount : Math.round(+amount * 100) / 100;
  return `${a} ${SHORT[cur] || cur[0].toUpperCase() + cur.slice(1)}`;
}
function simplify(entry) {
  const item = entry.item || {}, listing = entry.listing || {}, price = listing.price || {};
  const name = (item.name || "").trim(), base = (item.typeLine || item.baseType || "").trim();
  return {
    name: name || base || "Unknown item", base: name ? base : "",
    rarity: item.rarity || (item.frameType === 3 ? "Unique" : ""), ilvl: item.ilvl || null,
    stack: item.stackSize || null, icon: item.icon || null,
    price_amount: price.amount ?? null, price_currency: price.currency || null,
    price_text: priceText(price.amount, price.currency),
    listed_at: listing.indexed || null, tab: (listing.stash || {}).name || null,
  };
}

async function searchAccount(env, budget, account, league, sort) {
  const q = {
    query: { status: { option: "any" }, filters: { trade_filters: { filters: { account: { input: account } } } } },
    sort: { price: sort },
  };
  const res = await trade(env, budget, "POST", `/api/trade2/search/poe2/${encodeURIComponent(league)}`, q);
  return { qid: res.id, ids: res.result || [], total: res.total || 0 };
}

async function checkUser(env, budget, user, league, vapid) {
  const listings = JSON.parse(user.listings || "{}");
  let sold = JSON.parse(user.sold || "[]");
  const firstRun = !user.baseline_done;

  const { qid, ids, total } = await searchAccount(env, budget, user.account, league, "asc");
  let seen = [...ids];
  if (total > ids.length && budget.left > 2) {
    const more = await searchAccount(env, budget, user.account, league, "desc");
    for (const i of more.ids) if (!seen.includes(i)) seen.push(i);
  }
  const complete = total <= seen.length;

  // details for new items
  const need = seen.filter(i => !listings[i]);
  for (let i = 0; i < need.length && budget.left > 1; i += FETCH_BATCH) {
    const chunk = need.slice(i, i + FETCH_BATCH);
    const res = await trade(env, budget, "GET", `/api/trade2/fetch/${chunk.join(",")}?query=${qid}&realm=poe2`);
    for (const e of res.result || []) if (e && e.id) listings[e.id] = { ...simplify(e), first_seen: now() };
  }

  // gone = sold (or taken down)
  const seenSet = new Set(seen);
  const suspiciousEmpty = seen.length === 0 && Object.keys(listings).length > 3;
  const newSales = [];
  for (const id of Object.keys(listings)) {
    if (seenSet.has(id)) { delete listings[id].misses; continue; }
    if (!complete) continue;
    const info = listings[id];
    if (suspiciousEmpty) { info.misses = (info.misses || 0) + 1; if (info.misses < 2) continue; }
    delete listings[id];
    if (!firstRun) { delete info.misses; info.sold_at = now(); newSales.push(info); }
  }
  sold = [...newSales.reverse(), ...sold].slice(0, MAX_SOLD);

  await env.DB.prepare(`UPDATE users SET listings = ?, sold = ?, last_check = ?, query_id = ?, total = ?,
      complete = ?, baseline_done = 1, error = NULL WHERE id = ?`)
    .bind(JSON.stringify(listings), JSON.stringify(sold), now(), qid, total, complete ? 1 : 0, user.id).run();

  if (newSales.length) await notify(env, budget, user, newSales, vapid);
}

async function notify(env, budget, user, sales, vapid) {
  const { results: subs } = await env.DB.prepare("SELECT * FROM subs WHERE user_id = ?").bind(user.id).all();
  if (!subs.length) return;
  const one = sales.length === 1;
  const data = one
    ? { title: `Sold: ${sales[0].name}`, body: `${sales[0].price_text}. Collect your currency from Ange.`, icon: sales[0].icon }
    : { title: `${sales.length} items sold`, body: sales.slice(0, 6).map(s => `${s.name}: ${s.price_text}`).join("\n") };
  data.url = "/?tab=sales";
  for (const sub of subs) {
    try {
      budget.take();
      const r = await sendPush(sub, data, vapid, `mailto:ledger@users.noreply.github.com`);
      if (r.gone) await env.DB.prepare("DELETE FROM subs WHERE endpoint = ?").bind(sub.endpoint).run();
    } catch (e) {
      if (e instanceof BudgetError) return;
    }
  }
}

// ------------------------------------------------------------------ the minute tick
async function tick(env) {
  const backoff = await getMeta(env, "backoff_until");
  if (backoff && Date.now() < Date.parse(backoff)) return;

  const budget = new Budget(SUBREQUEST_BUDGET);
  const perMinute = Math.max(1, parseInt(env.CHECKS_PER_MINUTE || "6", 10));
  const vapid = await getVapid(env);
  try {
    const league = await currentLeague(env, budget);
    await refreshCurrency(env, budget);
    const activeSince = new Date(Date.now() - ACTIVE_DAYS * 864e5).toISOString();
    const owner = await env.DB.prepare("SELECT * FROM users WHERE lower(account) = lower(?) ORDER BY last_check DESC LIMIT 1")
      .bind(env.OWNER_ACCOUNT).first();
    const { results: others } = await env.DB.prepare(
      `SELECT * FROM users WHERE last_seen > ? AND lower(account) != lower(?)
       ORDER BY (last_check IS NOT NULL), last_check LIMIT ?`)
      .bind(activeSince, env.OWNER_ACCOUNT, owner ? perMinute - 1 : perMinute).all();
    const queue = [...(owner ? [owner] : []), ...others];
    for (const user of queue) {
      if (budget.left < 3) break;
      try {
        await checkUser(env, budget, user, league, vapid);
      } catch (e) {
        if (e instanceof RateLimited || e instanceof BudgetError) throw e;
        await env.DB.prepare("UPDATE users SET error = ?, last_check = ? WHERE id = ?")
          .bind(String(e.message || e).slice(0, 200), now(), user.id).run();
      }
    }
    await setMeta(env, "last_tick", { at: now(), checked: queue.length });
  } catch (e) {
    if (e instanceof RateLimited) {
      await setMeta(env, "backoff_until", new Date(Date.now() + (e.wait + 5) * 1000).toISOString());
    } else if (!(e instanceof BudgetError)) {
      await setMeta(env, "last_tick_error", { at: now(), error: String(e.message || e).slice(0, 300) });
    }
  }
}

// ------------------------------------------------------------------ API for the app
async function userFromToken(env, token) {
  if (!token) return null;
  return env.DB.prepare("SELECT * FROM users WHERE token = ?").bind(token).first();
}

async function checkInterval(env) {
  const activeSince = new Date(Date.now() - ACTIVE_DAYS * 864e5).toISOString();
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE last_seen > ?").bind(activeSince).first();
  const players = row ? row.n : 0;
  const perMinute = Math.max(1, parseInt(env.CHECKS_PER_MINUTE || "6", 10));
  return { players, minutes: Math.max(1, Math.ceil(Math.max(0, players - 1) / Math.max(1, perMinute - 1))) };
}

async function api(request, env, url) {
  const path = url.pathname.replace(/\/+$/, "");
  const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};
  const token = request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") || body.token;

  if (path === "/api/config") {
    const v = await getVapid(env);
    return json({ vapidPublicKey: v.publicKey });
  }

  if (path === "/api/register" && request.method === "POST") {
    const account = String(body.account || "").trim();
    if (!ACCOUNT_RE.test(account)) {
      return json({ error: "Enter your Path of Exile account name with its # number, like Exile#1234." }, 400);
    }
    const id = randomId(8), tok = randomId(24);
    await env.DB.prepare(`INSERT INTO users (id, token, account, created_at, last_seen) VALUES (?, ?, ?, ?, ?)`)
      .bind(id, tok, account, now(), now()).run();
    return json({ token: tok, account });
  }

  const user = await userFromToken(env, token);
  if (!user) return json({ error: "Not signed in" }, 401);

  if (path === "/api/shop") {
    await env.DB.prepare("UPDATE users SET last_seen = ? WHERE id = ?").bind(now(), user.id).run();
    const [cur, league, interval, subs] = await Promise.all([
      getMeta(env, "currency"), getMeta(env, "league"), checkInterval(env),
      env.DB.prepare("SELECT COUNT(*) AS n FROM subs WHERE user_id = ?").bind(user.id).first(),
    ]);
    const isOwner = user.account.toLowerCase() === String(env.OWNER_ACCOUNT).toLowerCase();
    return json({
      account: user.account, league: league ? league.id : null,
      listings: JSON.parse(user.listings || "{}"), sold: JSON.parse(user.sold || "[]"),
      last_check: user.last_check, total_on_site: user.total, complete_view: !!user.complete,
      last_error: user.error, baseline_done: !!user.baseline_done,
      trade_link: user.query_id && league ? `${BASE}/trade2/search/poe2/${encodeURIComponent(league.id)}/${user.query_id}` : null,
      currency: cur ? cur.map : {}, check_every_min: isOwner ? 1 : interval.minutes, players: interval.players,
      alerts: subs ? subs.n : 0,
    });
  }

  if (path === "/api/push" && request.method === "POST") {
    const s = body.subscription || {};
    if (!s.endpoint || !s.keys?.p256dh || !s.keys?.auth) return json({ error: "Bad subscription" }, 400);
    await env.DB.prepare(`INSERT INTO subs (endpoint, user_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`)
      .bind(s.endpoint, user.id, s.keys.p256dh, s.keys.auth, now()).run();
    return json({ ok: true });
  }

  if (path === "/api/push/off" && request.method === "POST") {
    await env.DB.prepare("DELETE FROM subs WHERE user_id = ?").bind(user.id).run();
    return json({ ok: true });
  }

  if (path === "/api/test-alert" && request.method === "POST") {
    const vapid = await getVapid(env);
    const { results: subs } = await env.DB.prepare("SELECT * FROM subs WHERE user_id = ?").bind(user.id).all();
    let sent = 0;
    for (const sub of subs) {
      const r = await sendPush(sub, { title: "Alerts are on", body: `You'll hear from Ange the moment something from ${user.account} sells.`, url: "/" },
        vapid, "mailto:ledger@users.noreply.github.com");
      if (r.ok) sent++;
      if (r.gone) await env.DB.prepare("DELETE FROM subs WHERE endpoint = ?").bind(sub.endpoint).run();
    }
    return json({ sent });
  }

  if (path === "/api/account" && request.method === "POST") {
    const account = String(body.account || "").trim();
    if (!ACCOUNT_RE.test(account)) return json({ error: "Enter your account name with its # number, like Exile#1234." }, 400);
    await env.DB.prepare(`UPDATE users SET account = ?, listings = '{}', sold = '[]', baseline_done = 0,
        last_check = NULL, query_id = NULL, total = 0, error = NULL WHERE id = ?`).bind(account, user.id).run();
    return json({ ok: true, account });
  }

  if (path === "/api/delete" && request.method === "POST") {
    await env.DB.prepare("DELETE FROM subs WHERE user_id = ?").bind(user.id).run();
    await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(user.id).run();
    return json({ ok: true });
  }

  return json({ error: "Not found" }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/.well-known/assetlinks.json") {
      // lets the Google Play version open without a browser bar (filled in when the Play app is made)
      return new Response(env.ASSETLINKS || "[]", { headers: { "Content-Type": "application/json" } });
    }
    if (url.pathname.startsWith("/api/")) {
      try { return await api(request, env, url); }
      catch (e) { return json({ error: "Server error", detail: String(e.message || e).slice(0, 200) }, 500); }
    }
    return env.ASSETS.fetch(request);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env));
  },
};
