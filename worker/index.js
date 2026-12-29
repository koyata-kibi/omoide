/* プッシュ通知の送信役（Cloudflare Workers）。
   日記や声かけの中身は端末で暗号化されていて、ここでは読めない。暗号文をそのまま届けて、受け取った端末が開く。
   ここに置くのは、通知の宛先・お薬の時刻・送信用の鍵だけ。 */
import { DurableObject } from "cloudflare:workers";
import { newVapid, sendPush } from "./webpush.js";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "86400" };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json", ...CORS } });
const isId = (s) => typeof s === "string" && /^[\w-]{1,128}$/.test(s);
const isStr = (s, max) => typeof s === "string" && s.length > 0 && s.length <= max;

// 宛先は、本物のプッシュ配信サービスだけに限る
function allowed(endpoint, env) {
  try {
    const u = new URL(endpoint);
    if (env.TEST_PUSH_HOST && u.host === env.TEST_PUSH_HOST) return true;
    return u.protocol === "https:" && !u.port && (u.hostname === "fcm.googleapis.com" || u.hostname.endsWith(".push.apple.com")
      || u.hostname.endsWith(".push.services.mozilla.com") || u.hostname.endsWith(".notify.windows.com"));
  } catch { return false; }
}

/* 本人確認：届いたログイン情報でFirestoreを読んでみる。
   署名の確認も「本人だけ」「部屋のメンバーだけ」の判断も、Firestoreのルールに任せられる */
async function readAs(env, token, path) {
  const r = await fetch(`${env.FIRESTORE}/${path}`, { headers: { Authorization: "Bearer " + token } });
  return r.ok ? (await r.json()).fields || {} : null;
}
function uidIn(token) {
  try { return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).user_id; } catch { return null; }
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    const path = new URL(req.url).pathname, hub = env.HUB.getByName("main");
    if (req.method === "GET" && path === "/") return json({ ok: true, app: "omoide-push" });
    if (req.method === "GET" && path === "/key") return json({ key: await hub.publicKey() });
    if (req.method !== "POST") return json({ error: "not found" }, 404);

    const token = (req.headers.get("Authorization") || "").replace(/^Bearer /, ""), uid = uidIn(token);
    if (!isId(uid)) return json({ error: "login" }, 401);
    let b; try { b = await req.json(); } catch { b = null; }
    if (!b || typeof b !== "object") return json({ error: "bad request" }, 400);

    if (path === "/subscribe") {
      if (!isStr(b.endpoint, 1000) || !allowed(b.endpoint, env) || !isStr(b.p256dh, 200) || !isStr(b.auth, 100)
        || !Array.isArray(b.times) || b.times.length > 50 || !b.times.every((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t))) return json({ error: "bad request" }, 400);
      if (!await readAs(env, token, `users/${uid}`)) return json({ error: "login" }, 403);
      await hub.subscribe(uid, { endpoint: b.endpoint, p256dh: b.p256dh, auth: b.auth, times: [...new Set(b.times)] }, b.hello === true);
      return json({ ok: true });
    }
    if (path === "/unsubscribe") {
      if (!isStr(b.endpoint, 1000)) return json({ error: "bad request" }, 400);
      if (!await readAs(env, token, `users/${uid}`)) return json({ error: "login" }, 403);
      await hub.unsubscribe(uid, b.endpoint);
      return json({ ok: true });
    }
    if (path === "/notice") {
      if (!isId(b.cid) || !isId(b.id) || !isStr(b.c, 2800)) return json({ error: "bad request" }, 400);
      const room = await readAs(env, token, `couples/${b.cid}`);
      const members = (room?.members?.arrayValue?.values || []).map((v) => v.stringValue);
      if (room?.status?.stringValue !== "active" || !members.includes(uid)) return json({ error: "not a member" }, 403);
      await hub.notice(members.filter((m) => m !== uid), { t: "n", id: b.id, c: b.c });
      return json({ ok: true });
    }
    return json({ error: "not found" }, 404);
  },
  // 毎分：その時刻（UTC）のお薬を登録している端末に届ける
  async scheduled(ctl, env) {
    await env.HUB.getByName("main").tick(Math.floor(ctl.scheduledTime / 60000) * 60000);
  },
};

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS conf (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, uid TEXT, p256dh TEXT, auth TEXT, at INTEGER);
      CREATE INDEX IF NOT EXISTS subs_uid ON subs (uid);
      CREATE TABLE IF NOT EXISTS times (hm TEXT, endpoint TEXT, PRIMARY KEY (hm, endpoint));
      CREATE INDEX IF NOT EXISTS times_ep ON times (endpoint);`);
    // 送信用の鍵（VAPID）は最初に一度だけ作って、ここに保存する
    ctx.blockConcurrencyWhile(async () => {
      const row = this.sql.exec("SELECT v FROM conf WHERE k = 'vapid'").toArray()[0];
      if (row) this.vapid = JSON.parse(row.v);
      else { this.vapid = await newVapid(); this.sql.exec("INSERT INTO conf VALUES ('vapid', ?)", JSON.stringify(this.vapid)); }
    });
  }
  publicKey() { return this.vapid.publicKey; }
  drop(endpoint) {
    this.sql.exec("DELETE FROM times WHERE endpoint = ?", endpoint);
    this.sql.exec("DELETE FROM subs WHERE endpoint = ?", endpoint);
  }
  async subscribe(uid, s, hello) {
    this.drop(s.endpoint);
    this.sql.exec("INSERT INTO subs VALUES (?, ?, ?, ?, ?)", s.endpoint, uid, s.p256dh, s.auth, Date.now());
    for (const t of s.times) this.sql.exec("INSERT INTO times VALUES (?, ?)", t, s.endpoint);
    for (const old of this.sql.exec("SELECT endpoint FROM subs WHERE uid = ? ORDER BY at DESC LIMIT -1 OFFSET 5", uid).toArray()) this.drop(old.endpoint);
    if (hello) await this.send([s], { t: "hi" }, 3600);
  }
  unsubscribe(uid, endpoint) {
    if (this.sql.exec("SELECT 1 FROM subs WHERE endpoint = ? AND uid = ?", endpoint, uid).toArray().length) this.drop(endpoint);
  }
  async notice(uids, payload) {
    for (const uid of uids) await this.send(this.sql.exec("SELECT * FROM subs WHERE uid = ?", uid).toArray(), payload, 86400);
  }
  async tick(at) {
    const hm = new Date(at).toISOString().slice(11, 16);
    await this.send(this.sql.exec("SELECT s.* FROM times t JOIN subs s ON s.endpoint = t.endpoint WHERE t.hm = ?", hm).toArray(), { t: "med", at }, 3600);
  }
  async send(subs, payload, ttl) {
    await Promise.all(subs.map(async (s) => {
      try {
        const r = await sendPush(s, JSON.stringify(payload), this.vapid, ttl);
        if (r.status === 404 || r.status === 410) this.drop(s.endpoint);   // もう使われていない宛先
        else if (!r.ok) console.error("push failed", r.status, (await r.text()).slice(0, 200));
      } catch (e) { console.error("push error", e.message); }
    }));
  }
}
