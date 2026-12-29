"use strict";
/* プッシュ通知の送信役（Cloud Functions）。
   日記や声かけの中身は端末で暗号化されていて、ここでは読めない。暗号文をそのまま届けて、受け取った端末が開く。
   ここから分かるのは「だれからだれへ通知があったか」と「お薬の通知の時刻」だけ。 */
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { setGlobalOptions, logger } = require("firebase-functions/v2");
const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const webpush = require("web-push");

initializeApp();
const db = getFirestore();
// 使いすぎ防止：同時に動く数を小さく抑える
setGlobalOptions({ region: "asia-northeast1", maxInstances: 2, memory: "256MiB", timeoutSeconds: 60 });

const APP_URL = "https://koyata-kibi.github.io/omoide/";
const EMU = process.env.FUNCTIONS_EMULATOR === "true";

/* 送信用の鍵（VAPID）は最初に必要になったときに自動で作り、Firestoreの server/vapid に置く。
   ルールで許可していない場所なので、アプリからは読めない。 */
let vapid = null;
async function getVapid() {
  if (vapid) return vapid;
  const ref = db.doc("server/vapid");
  vapid = await db.runTransaction(async (t) => {
    const s = await t.get(ref);
    if (s.exists) return s.data();
    const k = webpush.generateVAPIDKeys();
    t.create(ref, k);
    return k;
  });
  return vapid;
}

// 宛先は、本物のプッシュ配信サービスだけに限る
function allowed(endpoint) {
  try {
    const u = new URL(endpoint);
    if (EMU && u.hostname === "127.0.0.1") return true;
    return u.protocol === "https:" && !u.port && (u.hostname === "web.push.apple.com" || u.hostname === "fcm.googleapis.com"
      || u.hostname.endsWith(".push.apple.com") || u.hostname.endsWith(".push.services.mozilla.com") || u.hostname.endsWith(".notify.windows.com"));
  } catch (_) { return false; }
}

async function send(snap, payload, ttl) {
  const s = snap.data();
  if (!allowed(s.endpoint)) { await snap.ref.delete(); return; }
  const k = await getVapid();
  try {
    await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), {
      vapidDetails: { subject: APP_URL, publicKey: k.publicKey, privateKey: k.privateKey }, TTL: ttl, urgency: "high", timeout: 10000,
    });
  } catch (e) {
    if (e.statusCode === 404 || e.statusCode === 410) await snap.ref.delete();   // もう使われていない宛先
    else logger.error("push failed", { status: e.statusCode, message: e.message, body: String(e.body || "").slice(0, 200) });
  }
}
const subsOf = (uid) => db.collection("pushSubs").where("uid", "==", uid).limit(10).get();

// アプリが通知をオンにするときに使う公開鍵
exports.pushKey = onRequest({ cors: true, invoker: "public" }, async (req, res) => {
  res.set("Cache-Control", "public, max-age=3600").json({ key: (await getVapid()).publicKey });
});

// 通知をオンにした直後の確認の通知
exports.pushHello = onDocumentCreated("pushSubs/{id}", async (event) => {
  if (event.data) await send(event.data, { t: "hi" }, 3600);
});

// 声かけ・新しい日記・曲の追加：相手の端末に届けて、送り終えたら消す
exports.pushNotice = onDocumentCreated("couples/{cid}/notices/{nid}", async (event) => {
  const snap = event.data;
  if (!snap) return;
  const { by, c } = snap.data();
  const room = (await db.doc(`couples/${event.params.cid}`).get()).data();
  if (room && room.status === "active" && room.members.includes(by)) {
    for (const uid of room.members.filter((m) => m !== by)) {
      const subs = await subsOf(uid);
      await Promise.all(subs.docs.map((d) => send(d, { t: "n", id: event.params.nid, c }, 86400)));
    }
  }
  await snap.ref.delete();
});

// お薬の時間：毎分、その時刻（UTC）を登録している端末に届ける
exports.pushMeds = onSchedule({ schedule: "every 1 minutes", retryCount: 0 }, async (event) => {
  const at = Math.floor((Date.parse(event.scheduleTime) || Date.now()) / 60000) * 60000;
  const hm = new Date(at).toISOString().slice(11, 16);
  const subs = await db.collection("pushSubs").where("times", "array-contains", hm).get();
  await Promise.all(subs.docs.map((d) => send(d, { t: "med", at }, 3600)));
});
