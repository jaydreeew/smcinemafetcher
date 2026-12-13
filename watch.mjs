// SM Cinema new-screening watcher.
// Gets its own guest token from the homepage, checks showtimes for all branches,
// and sends a Discord and/or Telegram message when screenings it hasn't seen appear.
//
// Usage:  node watch.mjs            normal run (alerts + saves state.json)
//         node watch.mjs --probe    read-only test: prints what the API returns, no alerts

import fs from "node:fs";

const BASE = "https://digital-api.smcinema.com/ocapi/v1";
const HOME = "https://www.smcinema.com/";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const DAYS_AHEAD = Number(process.env.DAYS_AHEAD || 14);
const list = (v) => (v || "").split(",").map((s) => s.trim()).filter(Boolean);
const SITE_FILTER = list(process.env.SITE_IDS); // optional: only these branch ids
const FILM_FILTER = list(process.env.FILM_IDS); // optional: only these film ids
const STATE_FILE = "state.json";
const PROBE = process.argv.includes("--probe");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- token + API ----------
let TOKEN;

async function getToken() {
  const res = await fetch(HOME, { headers: { "user-agent": UA, accept: "text/html" } });
  if (!res.ok) throw new Error(`Homepage returned ${res.status} (possibly blocked from this server)`);
  const html = await res.text();
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error("__NEXT_DATA__ not found in homepage HTML");
  const token = JSON.parse(m[1])?.props?.pageProps?.environment?.gasToken;
  if (!token) throw new Error("gasToken not found in page data");
  return token;
}

async function api(path) {
  const res = await fetch(BASE + path, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${TOKEN}`,
      origin: "https://www.smcinema.com",
      referer: HOME,
      "user-agent": UA,
    },
  });
  if (!res.ok) {
    const e = new Error(`${res.status} ${path}`);
    e.status = res.status;
    throw e;
  }
  return res.json();
}

// ---------- data ----------
function dateWindow() {
  // Dates in Manila time (UTC+8), starting today
  const out = [];
  const now = Date.now() + 8 * 3600 * 1000;
  for (let i = 0; i < DAYS_AHEAD; i++) out.push(new Date(now + i * 86400000).toISOString().slice(0, 10));
  return out;
}

async function getSites() {
  const b = await api("/sites");
  const arr = Array.isArray(b) ? b : b.sites ?? [];
  return arr.map((s) => ({ id: String(s.id), name: s.name?.text ?? s.name ?? String(s.id) }));
}

async function showtimesFor(date, siteIds) {
  let path = `/showtimes/by-business-date/${date}?siteIds=${siteIds.join(",")}`;
  if (FILM_FILTER.length) path += `&filmIds=${FILM_FILTER.join(",")}`;
  try {
    const b = await api(path);
    return b.showtimes ?? [];
  } catch (e) {
    if (e.status === 404) return []; // no showtimes for that date
    throw e;
  }
}

async function collect(sites) {
  const pool = SITE_FILTER.length ? sites.filter((s) => SITE_FILTER.includes(s.id)) : sites;
  const ids = pool.map((s) => s.id);
  const byDate = {};
  for (const date of dateWindow()) {
    try {
      byDate[date] = await showtimesFor(date, ids);
    } catch (e) {
      if (ids.length > 15) {
        throw new Error(
          `Combined all-branch query failed (${e.message}). Set the SITE_IDS variable to a shorter list of branches.`
        );
      }
      byDate[date] = [];
      for (const id of ids) {
        byDate[date].push(...(await showtimesFor(date, [id]).catch(() => [])));
        await sleep(500);
      }
    }
    await sleep(500);
  }
  return byDate;
}

// ---------- notify ----------
function chunk(text, max) {
  const out = [];
  let cur = "";
  for (const line of text.split("\n")) {
    if ((cur + line + "\n").length > max) {
      out.push(cur);
      cur = "";
    }
    cur += line + "\n";
  }
  if (cur.trim()) out.push(cur);
  return out;
}

async function notify(text) {
  for (const c of chunk(text, 1800)) {
    if (process.env.DISCORD_WEBHOOK_URL) {
      const r = await fetch(process.env.DISCORD_WEBHOOK_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: c }),
      });
      if (!r.ok) console.error("Discord send failed:", r.status);
    }
    if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
      const r = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: process.env.TELEGRAM_CHAT_ID,
          text: c,
          disable_web_page_preview: true,
        }),
      });
      if (!r.ok) console.error("Telegram send failed:", r.status);
    }
    await sleep(400);
  }
}

// ---------- state ----------
function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    return { seen: s.seen || {}, covered: s.covered || {}, films: s.films || {} };
  } catch {
    return { seen: {}, covered: {}, films: {} };
  }
}

async function titleFor(state, st) {
  if (state.films[st.filmId]) return state.films[st.filmId];
  let title = st.filmId;
  try {
    const b = await api(`/showtimes/${st.id}`);
    title = b.relatedData?.film?.title?.text ?? st.filmId;
  } catch {}
  state.films[st.filmId] = title;
  return title;
}

const dayLabel = (d) =>
  new Date(d + "T00:00:00Z").toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

// ---------- main ----------
async function main() {
  TOKEN = await getToken();
  const sites = await getSites();
  const siteName = Object.fromEntries(sites.map((s) => [s.id, s.name]));
  const byDate = await collect(sites);

  if (PROBE) {
    console.log("branches listed:", sites.length);
    for (const [d, l] of Object.entries(byDate)) {
      console.log(
        d,
        "|",
        l.length,
        "showtimes |",
        new Set(l.map((s) => s.siteId)).size,
        "branches |",
        new Set(l.map((s) => s.filmId)).size,
        "films"
      );
    }
    return;
  }

  const state = loadState();
  const baseline = Object.keys(state.seen).length === 0 && Object.keys(state.covered).length === 0;
  const fresh = [];

  for (const [date, showtimes] of Object.entries(byDate)) {
    const alreadyCovered = !!state.covered[date];
    for (const st of showtimes) {
      if (!state.seen[st.id]) {
        state.seen[st.id] = date;
        // A date we've never queried before is saved silently, so a window
        // rolling forward doesn't look like a flood of new screenings.
        if (!baseline && alreadyCovered) fresh.push(st);
      }
    }
    state.covered[date] = true;
  }

  // prune past dates
  const today = dateWindow()[0];
  for (const [id, d] of Object.entries(state.seen)) if (d < today) delete state.seen[id];
  for (const d of Object.keys(state.covered)) if (d < today) delete state.covered[d];

  const total = Object.values(byDate).reduce((n, l) => n + l.length, 0);
  console.log(`Checked ${Object.keys(byDate).length} dates, ${total} showtimes, ${fresh.length} new.`);

  if (baseline) {
    await notify(
      `SM Cinema watcher is live. Tracking ${total} showtimes across ${sites.length} branches for the next ${DAYS_AHEAD} days. You'll be pinged when new screenings appear.`
    );
  } else if (fresh.length) {
    // group: branch -> film -> date -> times
    const tree = new Map();
    for (const st of fresh) {
      const title = await titleFor(state, st);
      const branch = siteName[st.siteId] ?? st.siteId;
      const date = st.schedule.businessDate;
      const time = st.schedule.startsAt.slice(11, 16);
      if (!tree.has(branch)) tree.set(branch, new Map());
      const films = tree.get(branch);
      if (!films.has(title)) films.set(title, new Map());
      const dates = films.get(title);
      if (!dates.has(date)) dates.set(date, []);
      dates.get(date).push(time);
    }
    let msg = `New screenings opened (${fresh.length})\n`;
    for (const [branch, films] of [...tree].sort()) {
      msg += `\n${branch}\n`;
      for (const [title, dates] of films) {
        msg += `  ${title}\n`;
        for (const [d, times] of [...dates].sort())
          msg += `    ${dayLabel(d)}: ${times.sort().join(", ")}\n`;
      }
    }
    await notify(msg);
  }

  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
}

main().catch((e) => {
  console.error("Watcher error:", e.message);
  process.exit(1);
});
