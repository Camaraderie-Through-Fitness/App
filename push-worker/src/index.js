// CTF push notification sender (Cloudflare Worker, free plan).
// Runs every minute. Reads the app's Firestore with a service account and sends
// Firebase Cloud Messaging notifications for:
//   - friend requests (to the person asked) and accepted requests (to the asker)
//   - comments on your Fox Hole post (to the post's owner)
//   - new Fox Hole posts (to everyone who wants them; at most once a day per author)
//   - event reminders at 9 AM Eastern the day before an event you RSVP'd to
//   - "send me a test" from the app's notification settings
// Each person's choices and device tokens live in pushTokens/{uid}.
// Secret: FIREBASE_SERVICE_ACCOUNT (the service account JSON from Firebase).

const PROJECT = "ctf-community-app";
const APP_URL = "https://app.camaraderietf.org/";
const TZ = "America/New_York";
const REMIND_HOUR = 9;
const DB = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const STATE = "pushState/main";

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(run(env).catch(e => console.error("run failed", e && e.stack || e)));
  },
  async fetch() {
    return new Response("CTF notification sender is running.", { headers: { "content-type": "text/plain" } });
  },
};

async function run(env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) { console.error("missing FIREBASE_SERVICE_ACCOUNT secret"); return; }
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  const token = await accessToken(sa);
  const fsx = firestore(token);
  const now = Date.now();

  const state = (await fsx.get(STATE)) || {};
  if (!state.since) { // first run: start from now, don't notify about the past
    await fsx.set(STATE, { since: now, storyNotified: {}, reminderDay: "" });
    console.log("initialized state");
    return;
  }
  const since = state.since;
  const storyNotified = state.storyNotified || {};

  const people = {}; // uid -> {tokens:{key:{t,p}}, prefs:{...}, test}
  for (const d of await fsx.list("pushTokens")) people[d.id] = d.data;
  const wants = (u, pref) => {
    const p = people[u]; if (!p || !p.tokens || !Object.keys(p.tokens).length) return false;
    return !p.prefs || p.prefs[pref] !== false;
  };
  const blockCache = {};
  const blocked = async (target, sender) => {
    if (!(target in blockCache)) { const b = await fsx.get("blocks/" + target); blockCache[target] = new Set((b && b.ids) || []); }
    return blockCache[target].has(sender);
  };
  const nameCache = {};
  const nameOf = async u => {
    if (!(u in nameCache)) { const m = await fsx.get("members/" + u); nameCache[u] = (m && m.name) || "A CTF member"; }
    return nameCache[u];
  };
  const out = []; // {uid, title, body, go}

  // Test notifications requested from the app.
  for (const [u, p] of Object.entries(people)) {
    if (p.test && p.test > since) out.push({ uid: u, title: "CTF notifications are working", body: "You'll get the notifications you picked in your settings.", go: "" });
  }

  // Friend requests and accepted requests.
  for (const d of await fsx.list("buddies")) {
    const b = d.data || {};
    if (b.status === "pending" && b.createdAt > since && b.to && b.from && wants(b.to, "friends") && !(await blocked(b.to, b.from)))
      out.push({ uid: b.to, title: "New friend request", body: `${await nameOf(b.from)} sent you a friend request.`, go: "members" });
    if (b.status === "accepted" && b.acceptedAt > since && b.from && b.to && wants(b.from, "friends") && !(await blocked(b.from, b.to)))
      out.push({ uid: b.from, title: "Friend request accepted", body: `${await nameOf(b.to)} accepted your friend request.`, go: "members" });
  }

  // Comments on Fox Hole posts (stories/{ownerUid}/comments/{id}).
  for (const c of await fsx.groupList("comments")) {
    const parts = c.path.split("/"); // stories/{sid}/comments/{cid}
    if (parts[0] !== "stories") continue;
    const owner = parts[1], x = c.data || {};
    if (!(x.at > since) || !x.uid || x.uid === owner || !wants(owner, "comments") || (await blocked(owner, x.uid))) continue;
    out.push({ uid: owner, title: `${x.name || "Someone"} commented on your post`, body: clip(x.text || "", 120), go: "stories" });
  }

  // New Fox Hole posts: one notification per author per 24 hours, so edits don't spam everyone.
  let storyStateChanged = false;
  for (const d of await fsx.list("stories")) {
    const s = d.data || {}, author = d.id;
    if (!(s.updatedAt > since)) continue;
    if (storyNotified[author] && now - storyNotified[author] < 24 * 3600e3) continue;
    storyNotified[author] = now; storyStateChanged = true;
    for (const u of Object.keys(people)) {
      if (u === author || !wants(u, "foxhole") || (await blocked(u, author))) continue;
      out.push({ uid: u, title: `${s.name || "A member"} posted in the Fox Hole`, body: clip(s.text || "", 120), go: "stories" });
    }
  }

  // Event reminders: once a day at 9 AM Eastern, for events tomorrow.
  const local = nyParts(now);
  let reminderDay = state.reminderDay || "";
  if (local.hour >= REMIND_HOUR && reminderDay !== local.ymd) {
    reminderDay = local.ymd;
    const tomorrow = nyParts(now + 24 * 3600e3).ymd;
    const overrides = {};
    for (const d of await fsx.list("events")) overrides[d.id] = d.data || {};
    for (const r of await fsx.list("rsvps")) {
      if (!wants(r.id, "events")) continue;
      const evs = (r.data && r.data.events) || {};
      for (const [id, snap] of Object.entries(evs)) {
        const ev = Object.assign({}, typeof snap === "object" && snap ? snap : {}, overrides[id] || {});
        if (ev.deleted || ev.date !== tomorrow) continue;
        const when = ev.time ? ` at ${prettyTime(ev.time)}` : "";
        out.push({ uid: r.id, title: `Tomorrow${when}: ${ev.title || "CTF workout"}`, body: `You're on the list${ev.location ? " at " + ev.location : ""}. Can't make it? Update your RSVP in the app.`, go: "events" });
      }
    }
  }

  // Send.
  let sent = 0, dead = 0;
  for (const n of out) {
    const p = people[n.uid]; if (!p || !p.tokens) continue;
    for (const [key, tk] of Object.entries(p.tokens)) {
      if (!tk || !tk.t) continue;
      const r = await sendFcm(token, tk.t, n);
      if (r === "ok") sent++;
      else if (r === "dead") { dead++; await fsx.deleteField("pushTokens/" + n.uid, "tokens." + fieldKey(key)); }
    }
  }

  await fsx.set(STATE, { since: now, storyNotified: pruneOld(storyNotified, now), reminderDay });
  if (out.length || dead) console.log(`notifications: ${out.length}, deliveries: ${sent}, removed dead tokens: ${dead}`);
}

// ---------- FCM ----------
async function sendFcm(token, deviceToken, n) {
  const link = APP_URL + (n.go ? "?go=" + n.go : "");
  const body = {
    message: {
      token: deviceToken,
      notification: { title: n.title, body: n.body },
      data: { go: n.go || "" },
      webpush: { fcm_options: { link }, notification: { icon: APP_URL + "logo.png", badge: APP_URL + "logo.png" } },
      apns: { payload: { aps: { sound: "default" } } },
    },
  };
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${PROJECT}/messages:send`, {
    method: "POST", headers: { Authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  if (res.ok) return "ok";
  const txt = await res.text();
  if (res.status === 404 || /UNREGISTERED|registration-token-not-registered|INVALID_ARGUMENT.*token/i.test(txt)) return "dead";
  console.warn("fcm error", res.status, txt.slice(0, 300));
  return "error";
}

// ---------- Firestore REST ----------
function firestore(token) {
  const h = { Authorization: "Bearer " + token, "content-type": "application/json" };
  const ok = async (res, what) => { if (!res.ok) throw new Error(`${what}: ${res.status} ${(await res.text()).slice(0, 300)}`); return res.json(); };
  return {
    async get(path) {
      const res = await fetch(`${DB}/${path}`, { headers: h });
      if (res.status === 404) return null;
      const d = await ok(res, "get " + path);
      return decode({ mapValue: { fields: d.fields || {} } });
    },
    async list(col) {
      const out = []; let page = "";
      do {
        const res = await fetch(`${DB}/${col}?pageSize=300${page ? "&pageToken=" + encodeURIComponent(page) : ""}`, { headers: h });
        const j = await ok(res, "list " + col);
        for (const d of j.documents || []) out.push({ id: d.name.split("/").pop(), data: decode({ mapValue: { fields: d.fields || {} } }) });
        page = j.nextPageToken || "";
      } while (page);
      return out;
    },
    async groupList(col) {
      const res = await fetch(`${DB}:runQuery`, { method: "POST", headers: h, body: JSON.stringify({ structuredQuery: { from: [{ collectionId: col, allDescendants: true }] } }) });
      const j = await ok(res, "query " + col);
      return j.filter(r => r.document).map(r => ({ path: r.document.name.split("/documents/")[1], data: decode({ mapValue: { fields: r.document.fields || {} } }) }));
    },
    async set(path, obj) {
      const res = await fetch(`${DB}/${path}`, { method: "PATCH", headers: h, body: JSON.stringify({ fields: encode(obj).mapValue.fields }) });
      await ok(res, "set " + path);
    },
    async deleteField(path, field) {
      const res = await fetch(`${DB}/${path}?updateMask.fieldPaths=${encodeURIComponent(field)}`, { method: "PATCH", headers: h, body: JSON.stringify({ fields: {} }) });
      if (!res.ok) console.warn("delete field", path, field, res.status);
    },
  };
}
function decode(v) {
  if (v == null) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("timestampValue" in v) return Date.parse(v.timestampValue);
  if ("mapValue" in v) { const o = {}, f = v.mapValue.fields || {}; for (const k of Object.keys(f)) o[k] = decode(f[k]); return o; }
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(decode);
  return null;
}
function encode(x) {
  if (x === null || x === undefined) return { nullValue: null };
  if (typeof x === "boolean") return { booleanValue: x };
  if (typeof x === "number") return Number.isInteger(x) ? { integerValue: String(x) } : { doubleValue: x };
  if (typeof x === "string") return { stringValue: x };
  if (Array.isArray(x)) return { arrayValue: { values: x.map(encode) } };
  const fields = {}; for (const [k, v] of Object.entries(x)) fields[k] = encode(v);
  return { mapValue: { fields } };
}
const fieldKey = k => /^[A-Za-z_][A-Za-z_0-9]*$/.test(k) ? k : "`" + k.replace(/[`\\]/g, m => "\\" + m) + "`";

// ---------- Google OAuth for the service account ----------
async function accessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const b64u = s => btoa(s).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64u(JSON.stringify({
    iss: sa.client_email, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
    scope: "https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging",
  }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(head + "." + claim)));
  const jwt = head + "." + claim + "." + b64u(String.fromCharCode(...sig));
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" + jwt,
  });
  if (!res.ok) throw new Error("token: " + res.status + " " + (await res.text()).slice(0, 300));
  return (await res.json()).access_token;
}

// ---------- small helpers ----------
function nyParts(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}
function prettyTime(hm) {
  const [h, m = 0] = String(hm).split(":").map(Number);
  return ((h % 12) || 12) + ":" + (m < 10 ? "0" : "") + m + " " + (h >= 12 ? "PM" : "AM");
}
function clip(s, n) { s = String(s).replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; }
function pruneOld(map, now) { const o = {}; for (const [k, v] of Object.entries(map)) if (now - v < 2 * 24 * 3600e3) o[k] = v; return o; }
