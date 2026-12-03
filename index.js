'use strict';
// LiveVault v1.1.0 - standalone Stremio addon.
//  Row 1: Recent Live Events (last 15 days): TVmaze award shows + hand-kept live-events.json
//  Rows 2-4: official YouTube highlights (last 3 days): football (big clubs), international football, NBA
// Every YouTube video is checked against Tunisia (TN): blocked or restricted videos are hidden.
// No dependencies (Node 18+). Needs the env var YOUTUBE_API_KEY for the highlights rows.

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 7000;
const WINDOW_DAYS = 15;
const DAY_MS = 86400000;
const REFRESH_MS = 60 * 60 * 1000; // TVmaze: every hour
const HL_REFRESH_MS = 2 * 60 * 60 * 1000; // YouTube: every 2 hours (uses about 25 of the 10,000 free daily units per run)
const YT_KEY = process.env.YOUTUBE_API_KEY || '';
const COUNTRY = (process.env.WATCH_COUNTRY || 'TN').toUpperCase();
const MANUAL_FILE = path.join(__dirname, 'live-events.json');
const HL_FILE = path.join(__dirname, 'highlights-config.json');
const BLOCKED = /concert|world tour|wrestl|wwe|\baew\b/i; // no concerts, no wrestling
// TVmaze does not say "live", so we take every "Award Show" plus Variety shows that look like one-off TV specials
const SPECIAL_HINT = /parade|tree lighting|christmas in|holiday special|ceremony|countdown|new year|halftime|gala|tribute|telethon|honors|special/i;

const manifest = {
  id: 'community.livevault',
  version: '1.1.1',
  name: 'LiveVault',
  description: 'Recent live events (last 15 days) plus fresh football and NBA highlights that you can watch from Tunisia.',
  resources: ['catalog', 'meta', 'stream'],
  types: ['movie'],
  idPrefixes: ['livevault:'],
  catalogs: [
    { type: 'movie', id: 'livevault-recent', name: 'Recent Live Events' },
    { type: 'movie', id: 'hl-football', name: 'Latest Football Highlights' },
    { type: 'movie', id: 'hl-international', name: 'International Football Highlights' },
    { type: 'movie', id: 'hl-nba', name: 'NBA Full Game Highlights' },
  ],
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stripHtml = (s) => String(s || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
const redact = (s) => String(s).replace(/key=[^&\s]+/g, 'key=***'); // never leak the API key on the status page

// A date like 2026-12-10 counts as the END of that day (UTC), so the event shows only after it is over.
// Use a full time like 2026-12-05T20:00:00-05:00 to show it from the moment it starts.
function parseWhen(value) {
  if (!value) return NaN;
  const s = String(value).trim();
  return Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(s) ? s + 'T23:59:59Z' : s);
}

async function getJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'LiveVault/1.1 (personal Stremio addon)' } });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + redact(url));
  return res.json();
}

// ---------- YouTube helpers ----------
async function yt(endpoint, params) {
  return getJson('https://www.googleapis.com/youtube/v3/' + endpoint + '?' + new URLSearchParams({ ...params, key: YT_KEY }));
}

// Can this video be watched from Tunisia? (public, embeddable, not blocked/limited in the country)
function watchable(v) {
  const st = v.status || {};
  if (st.privacyStatus && st.privacyStatus !== 'public') return false;
  if (st.embeddable === false) return false;
  const rr = v.contentDetails && v.contentDetails.regionRestriction;
  if (rr) {
    if (Array.isArray(rr.blocked) && rr.blocked.includes(COUNTRY)) return false;
    if (Array.isArray(rr.allowed) && !rr.allowed.includes(COUNTRY)) return false;
  }
  return true;
}

const ytVerdict = new Map(); // videoId -> 'ok' | 'blocked'   (missing = could not be checked = treated as NOT watchable)

async function verifyIds(ids) {
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const r = await yt('videos', { part: 'status,contentDetails', id: batch.join(',') });
    const byId = new Map((r.items || []).map((v) => [v.id, v]));
    for (const id of batch) ytVerdict.set(id, byId.has(id) && watchable(byId.get(id)) ? 'ok' : 'blocked');
  }
}

const channelCache = new Map();
const channelFailedAt = new Map();

async function resolveChannel(ch) {
  const key = ch.handle || ch.name;
  if (channelCache.has(key)) return channelCache.get(key);
  let uploads = '';
  let title = ch.name;
  let via = '';
  if (ch.handle) {
    const r = await yt('channels', { part: 'contentDetails,snippet', forHandle: '@' + String(ch.handle).replace(/^@/, '') });
    const it = r.items && r.items[0];
    if (it) {
      uploads = it.contentDetails.relatedPlaylists.uploads;
      title = it.snippet.title;
      via = 'handle';
    }
  }
  if (!uploads && Date.now() - (channelFailedAt.get(key) || 0) > DAY_MS) {
    channelFailedAt.set(key, Date.now()); // the name search costs 100 units, so try it once a day at most
    const r = await yt('search', { part: 'snippet', type: 'channel', q: ch.name, maxResults: '1' });
    const it = r.items && r.items[0];
    const id = it && ((it.id && it.id.channelId) || (it.snippet && it.snippet.channelId));
    if (id) {
      uploads = 'UU' + id.slice(2);
      title = (it.snippet && it.snippet.channelTitle) || ch.name;
      via = 'name search';
    }
  }
  const val = { uploads, title, via };
  if (uploads) channelCache.set(key, val);
  return val;
}

function pickThumb(t) {
  t = t || {};
  const x = t.maxres || t.standard || t.high || t.medium || t.default;
  return (x && x.url) || '';
}

async function recentUploads(uploads, sinceMs) {
  const r = await yt('playlistItems', { part: 'snippet,contentDetails', playlistId: uploads, maxResults: '50' });
  return (r.items || [])
    .map((it) => ({
      id: it.contentDetails && it.contentDetails.videoId,
      title: (it.snippet && it.snippet.title) || '',
      when: Date.parse((it.contentDetails && it.contentDetails.videoPublishedAt) || (it.snippet && it.snippet.publishedAt) || ''),
      thumb: pickThumb(it.snippet && it.snippet.thumbnails),
    }))
    .filter((v) => v.id && v.when >= sinceMs && v.when <= Date.now());
}

function buildMatcher(spec) {
  const must = new RegExp(spec.titleMatch || 'highlights', 'i');
  let extra = null;
  if (spec.clubs && spec.clubs.length) {
    // Latin names need a word boundary; Arabic names also allow the attached "و" (and) prefix, but not a longer word (روما vs رومانيا)
    const parts = spec.clubs.map((c) => (/[؀-ۿ]/.test(c) ? '(?<![\\p{L}])و?' + escapeRe(c) : '(?<![\\p{L}])' + escapeRe(c)) + '(?![\\p{L}])');
    extra = new RegExp('(?:' + parts.join('|') + ')', 'iu');
  } else if (spec.keywords && spec.keywords.length) {
    extra = new RegExp(spec.keywords.join('|'), 'i');
  }
  return (title, ch) => must.test(title) && (ch.any || !extra || extra.test(title));
}

// ---------- highlights state ----------
const hl = { rows: { football: [], international: [], nba: [] }, hidden: {}, resolved: [], errors: [], updatedAt: null, windowDays: 3, loading: null };

async function refreshHighlights() {
  if (hl.loading) return hl.loading;
  hl.loading = (async () => {
    const errors = [];
    const resolved = [];
    const hidden = {};
    if (!YT_KEY) {
      hl.errors = ['YOUTUBE_API_KEY is not set on Render, so the three highlights rows stay empty.'];
      hl.updatedAt = new Date().toISOString();
      return;
    }
    let cfg;
    try {
      cfg = JSON.parse(fs.readFileSync(HL_FILE, 'utf8'));
    } catch (e) {
      hl.errors = ['Could not read highlights-config.json: ' + e.message];
      hl.updatedAt = new Date().toISOString();
      return;
    }
    const windowDays = cfg.windowDays || 3;
    const since = Date.now() - windowDays * DAY_MS;
    const found = {};
    for (const rowName of ['football', 'international', 'nba']) {
      const spec = cfg[rowName];
      found[rowName] = new Map();
      if (!spec) continue;
      const matches = buildMatcher(spec);
      for (const ch of spec.channels || []) {
        try {
          const info = await resolveChannel(ch);
          if (!info.uploads) {
            errors.push('Channel not found: ' + ch.name);
            resolved.push(ch.name + ': NOT FOUND');
            continue;
          }
          resolved.push(ch.name + ' -> ' + info.title + ' (' + info.via + ')');
          for (const v of await recentUploads(info.uploads, since)) {
            if (matches(v.title, ch)) found[rowName].set(v.id, { ...v, channel: info.title });
          }
        } catch (e) {
          errors.push(ch.name + ': ' + redact(e.message));
        }
      }
    }
    const ids = [...new Set(Object.values(found).flatMap((m) => [...m.keys()]))];
    try {
      await verifyIds(ids);
    } catch (e) {
      errors.push('Could not check Tunisia availability, so no highlights are shown: ' + redact(e.message));
    }
    const rows = { football: [], international: [], nba: [] };
    for (const rowName of Object.keys(rows)) {
      let dropped = 0;
      for (const v of found[rowName].values()) {
        if (ytVerdict.get(v.id) !== 'ok') {
          dropped++;
          continue;
        }
        rows[rowName].push({
          id: 'livevault:yt-' + v.id,
          title: v.title,
          when: v.when,
          platform: v.channel,
          category: 'Highlights',
          description: '',
          poster: v.thumb,
          shape: 'landscape',
          links: [
            { title: 'Watch highlights', ytId: v.id },
            { title: 'Open on YouTube', url: 'https://www.youtube.com/watch?v=' + v.id },
          ],
          source: 'youtube',
        });
      }
      rows[rowName].sort((a, b) => b.when - a.when);
      hidden[rowName] = dropped;
    }
    hl.rows = rows;
    hl.hidden = hidden;
    hl.resolved = resolved;
    hl.errors = errors.slice(0, 8);
    hl.windowDays = windowDays;
    hl.updatedAt = new Date().toISOString();
  })().finally(() => {
    hl.loading = null;
  });
  return hl.loading;
}

// ---------- hand-kept list ----------
function loadManual() {
  const out = { events: [], problems: [] };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(MANUAL_FILE, 'utf8'));
  } catch (e) {
    out.problems.push('Could not read live-events.json: ' + e.message);
    return out;
  }
  const list = Array.isArray(raw) ? raw : raw.events || [];
  list.forEach((e, i) => {
    const when = parseWhen(e && e.date);
    if (!e || !e.title || isNaN(when)) {
      out.problems.push('Entry #' + (i + 1) + ' needs a "title" and a valid "date" - skipped.');
      return;
    }
    out.events.push({
      id: 'livevault:m-' + slug(e.title + '-' + String(e.date).slice(0, 10)),
      title: String(e.title),
      when,
      platform: e.platform || '',
      category: e.category || '',
      description: e.description || '',
      poster: e.poster || '',
      youtube: e.youtube ? String(e.youtube).trim() : '', // optional YouTube video id, checked for Tunisia
      links: e.url ? [{ title: 'Open ' + (e.platform || 'official page'), url: e.url }] : [],
      source: 'list',
    });
  });
  return out;
}

async function ensureManualVerified() {
  if (!YT_KEY) return;
  const ids = [...new Set(loadManual().events.map((e) => e.youtube).filter((id) => id && !ytVerdict.has(id)))];
  if (!ids.length) return;
  try {
    await verifyIds(ids);
  } catch (e) {
    hl.errors = hl.errors.concat(['YouTube check for live events failed: ' + redact(e.message)]).slice(-8);
  }
}

// ---------- TVmaze (award shows that aired on US TV / streaming) ----------
const auto = { events: [], updatedAt: null, errors: [], loading: null, typeCounts: {} };

async function refreshAuto() {
  if (auto.loading) return auto.loading;
  auto.loading = (async () => {
    const now = Date.now();
    const found = new Map();
    const errors = [];
    const typeCounts = {};
    for (let i = 0; i <= WINDOW_DAYS; i++) {
      const day = new Date(now - i * DAY_MS).toISOString().slice(0, 10);
      const urls = [
        'https://api.tvmaze.com/schedule?country=US&date=' + day,
        'https://api.tvmaze.com/schedule/web?country=US&date=' + day,
      ];
      for (const url of urls) {
        try {
          const items = await getJson(url);
          for (const ep of items) {
            const show = (ep._embedded && ep._embedded.show) || ep.show;
            if (!show) continue;
            const t = String(show.type || '');
            typeCounts[t] = (typeCounts[t] || 0) + 1;
            const isAward = /award/i.test(t); // TVmaze calls it "Award Show"
            const isSpecial = /variety/i.test(t) && SPECIAL_HINT.test(show.name + ' ' + (ep.name || ''));
            if (!isAward && !isSpecial) continue;
            const when = Date.parse(ep.airstamp || '');
            if (!when || when > now || when < now - WINDOW_DAYS * DAY_MS) continue;
            const epName = ep.name || '';
            const useEp = epName && epName.toLowerCase() !== show.name.toLowerCase() && !/^episode\s*\d+$/i.test(epName);
            const links = [{ title: 'TVmaze page', url: ep.url || show.url }];
            if (show.officialSite) links.push({ title: 'Official site', url: show.officialSite });
            found.set(ep.id, {
              id: 'livevault:tvmaze-' + ep.id,
              title: show.name + (useEp ? ' - ' + epName : ''),
              when,
              platform: (show.webChannel && show.webChannel.name) || (show.network && show.network.name) || '',
              category: isAward ? 'Awards Show' : 'TV Special',
              description: stripHtml(ep.summary || show.summary),
              poster: (show.image && (show.image.original || show.image.medium)) || '',
              links,
              source: 'tvmaze',
            });
          }
        } catch (e) {
          errors.push(e.message);
        }
        await sleep(350); // stay well under TVmaze's rate limit
      }
    }
    auto.events = [...found.values()];
    auto.typeCounts = typeCounts;
    auto.updatedAt = new Date().toISOString();
    auto.errors = errors.slice(0, 5);
  })().finally(() => {
    auto.loading = null;
  });
  return auto.loading;
}

// ---------- merged view of the live events row ----------
function currentEvents() {
  const now = Date.now();
  const from = now - WINDOW_DAYS * DAY_MS;
  const manual = loadManual();
  const seen = new Set();
  const list = [];
  for (let e of [...manual.events, ...auto.events]) {
    if (e.when > now || e.when < from) continue;
    if (BLOCKED.test(e.title + ' ' + e.category)) continue;
    if (e.youtube) {
      // only offer the YouTube stream if it is verified watchable from Tunisia; if that was the only way to watch, hide the event
      const links = ytVerdict.get(e.youtube) === 'ok'
        ? [{ title: 'Watch on YouTube', ytId: e.youtube }, { title: 'Open on YouTube', url: 'https://www.youtube.com/watch?v=' + e.youtube }, ...e.links]
        : e.links;
      if (!links.length) continue;
      e = { ...e, links };
    }
    const key = slug(e.title) + '-' + new Date(e.when).toISOString().slice(0, 10);
    if (seen.has(key)) continue; // list entry wins over TVmaze duplicate
    seen.add(key);
    list.push(e);
  }
  list.sort((a, b) => b.when - a.when); // newest first
  return { list, manual };
}

function highlightsRow(name) {
  const from = Date.now() - hl.windowDays * DAY_MS;
  return (hl.rows[name] || []).filter((v) => v.when >= from);
}

function findItem(id) {
  const a = currentEvents().list.find((x) => x.id === id);
  if (a) return a;
  for (const k of Object.keys(hl.rows)) {
    const b = hl.rows[k].find((x) => x.id === id);
    if (b) return b;
  }
  return null;
}

function placeholder(e) {
  const text = e.title.slice(0, 40) + (e.platform ? '\\n' + e.platform.slice(0, 30) : '');
  return 'https://placehold.co/300x450/111827/ffffff/png?text=' + encodeURIComponent(text);
}

function toMeta(e) {
  const day = new Date(e.when).toISOString().slice(0, 10);
  const label = e.category === 'Highlights' ? 'Published: ' : 'Aired live: ';
  const head = label + day + (e.platform ? ' | ' + e.platform : '') + (e.category && e.category !== 'Highlights' ? ' | ' + e.category : '');
  return {
    id: e.id,
    type: 'movie',
    name: e.title,
    poster: e.poster || placeholder(e),
    posterShape: e.shape || 'poster',
    description: head + (e.description ? '\n\n' + e.description : ''),
    releaseInfo: day,
    released: new Date(e.when).toISOString(),
  };
}

// ---------- server ----------
function send(res, code, body, type) {
  res.writeHead(code, {
    'Content-Type': type || 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Cache-Control': 'max-age=600',
  });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function statusPage() {
  const { list, manual } = currentEvents();
  const li = (e) => '<li><b>' + esc(e.title) + '</b> - ' + esc(new Date(e.when).toISOString().slice(0, 16).replace('T', ' ')) + ' UTC - ' + esc(e.platform) + ' <i>(' + e.source + ')</i></li>';
  const rows = list.map(li).join('');
  const hlHtml = ['football', 'international', 'nba']
    .map((n) => '<h4>' + n + ': ' + highlightsRow(n).length + ' shown, ' + (hl.hidden[n] || 0) + ' hidden (not watchable from ' + COUNTRY + ' or not checkable)</h4><ul>' + highlightsRow(n).slice(0, 5).map(li).join('') + '</ul>')
    .join('');
  const problems = manual.problems.concat(auto.errors, hl.errors).map((p) => '<li>' + esc(p) + '</li>').join('');
  return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>LiveVault status</title>' +
    '<body style="font-family:sans-serif;max-width:640px;margin:16px auto;padding:0 12px;line-height:1.5">' +
    '<h2>LiveVault v' + manifest.version + '</h2>' +
    '<p>YouTube key: <b>' + (YT_KEY ? 'set' : 'MISSING') + '</b> | country check: <b>' + esc(COUNTRY) + '</b><br>' +
    'Live events in the last ' + WINDOW_DAYS + ' days: <b>' + list.length + '</b><br>' +
    'TVmaze refreshed: ' + esc(auto.updatedAt || 'still loading, reload in a minute') + '<br>' +
    'TVmaze show types seen: ' + esc(Object.keys(auto.typeCounts).map((k) => k + ' ' + auto.typeCounts[k]).join(', ') || 'none yet') + '<br>' +
    'Highlights refreshed: ' + esc(hl.updatedAt || 'still loading, reload in a minute') + '</p>' +
    '<h3>Recent live events (newest first)</h3><ul>' + (rows || '<li>Nothing yet.</li>') + '</ul>' +
    '<h3>Highlights (last ' + hl.windowDays + ' days)</h3>' + hlHtml +
    '<h3>YouTube channels found</h3><ul>' + (hl.resolved.map((r) => '<li>' + esc(r) + '</li>').join('') || '<li>None yet.</li>') + '</ul>' +
    '<h3>Problems</h3><ul>' + (problems || '<li>None.</li>') + '</ul></body>';
}

async function warmup(catalogId) {
  if (catalogId === 'livevault-recent') {
    if (!auto.updatedAt && auto.loading) await Promise.race([auto.loading, sleep(20000)]);
    await ensureManualVerified();
  } else if (!hl.updatedAt && hl.loading) {
    await Promise.race([hl.loading, sleep(20000)]);
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, '');
  let p;
  try {
    p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch (e) {
    return send(res, 400, { err: 'bad url' });
  }

  if (p === '/manifest.json') return send(res, 200, manifest);

  const cat = p.match(/^\/catalog\/movie\/([A-Za-z0-9-]+)/);
  if (cat) {
    const id = cat[1];
    if (!manifest.catalogs.some((c) => c.id === id)) return send(res, 404, { metas: [] });
    await warmup(id);
    const items = id === 'livevault-recent' ? currentEvents().list : highlightsRow(id.replace(/^hl-/, ''));
    return send(res, 200, { metas: items.slice(0, 100).map(toMeta) });
  }

  let m = p.match(/^\/meta\/movie\/(.+)\.json$/);
  if (m) {
    const e = findItem(m[1]);
    return e ? send(res, 200, { meta: toMeta(e) }) : send(res, 404, { meta: null });
  }

  m = p.match(/^\/stream\/movie\/(.+)\.json$/);
  if (m) {
    const e = findItem(m[1]);
    const streams = e
      ? e.links.map((l) => (l.ytId ? { name: 'LiveVault', title: l.title, ytId: l.ytId } : { name: 'LiveVault', title: l.title, externalUrl: l.url }))
      : [];
    return send(res, 200, { streams });
  }

  if (p === '/status') return send(res, 200, statusPage(), 'text/html; charset=utf-8');

  const host = req.headers.host || 'localhost';
  return send(res, 200,
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<body style="font-family:sans-serif;max-width:640px;margin:16px auto;padding:0 12px;line-height:1.6">' +
    '<h2>LiveVault</h2><p>Recent live events and highlights addon for Stremio.</p>' +
    '<p><a href="stremio://' + esc(host) + '/manifest.json">Install in Stremio</a></p>' +
    '<p><a href="/status">Status page</a></p></body>', 'text/html; charset=utf-8');
});

server.listen(PORT, () => console.log('LiveVault listening on ' + PORT));
refreshAuto().catch((e) => console.error(e));
refreshHighlights().catch((e) => console.error(e));
setInterval(() => refreshAuto().catch((e) => console.error(e)), REFRESH_MS);
setInterval(() => refreshHighlights().catch((e) => console.error(e)), HL_REFRESH_MS);
