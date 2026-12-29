"use strict";
/* 通知を受け取るための Service Worker。
   画面のファイルはキャッシュしない（更新がすぐ反映されるように、通信には手を出さない）。
   中身は暗号化されたまま届き、この端末の中の鍵で開いて表示する。 */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));

function kv(keys){
  return new Promise((res, rej) => {
    const r = indexedDB.open("omoide");
    r.onupgradeneeded = () => r.transaction.abort();   // アプリより先に空のデータベースを作らない
    r.onerror = () => rej(r.error);
    r.onsuccess = () => {
      const d = r.result, out = {};
      const t = d.transaction("kv", "readonly"), s = t.objectStore("kv");
      for (const k of keys){ const q = s.get(k); q.onsuccess = () => { out[k] = q.result; }; }
      t.oncomplete = () => { d.close(); res(out); };
      t.onerror = t.onabort = () => { d.close(); rej(t.error); };
    };
  });
}
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
async function open(key, str){
  const [iv, ct] = str.split(".");
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:"AES-GCM", iv:unb64(iv)}, key, unb64(ct))));
}
const p2 = n => String(n).padStart(2, "0");

async function build(m){
  if (m.t === "hi") return {title:"🔔 通知がオンになりました", body:"声かけ・新しい日記・曲・お薬の時間をここにお知らせします", tag:"hi", go:"settings"};
  if (m.t === "med"){
    const d = new Date(m.at), hm = p2(d.getHours()) + ":" + p2(d.getMinutes()), day = `${d.getFullYear()}-${p2(d.getMonth()+1)}-${p2(d.getDate())}`;
    const base = {title:`💊 ${hm} お薬の時間です`, body:"飲んだらアプリでチェックしてね", tag:"med-" + m.at, go:"home"};
    const {settings:s, medlog} = await kv(["settings", "medlog"]);
    const list = (s?.meds || []).filter(x => (x.who || "her") === (s.role || "him") && (x.times || []).includes(hm));
    if (!list.length) return base;
    const left = list.filter(x => !medlog?.[day]?.[`${x.id}@${hm}`]);
    if (!left.length) return {...base, title:`💊 ${hm} のお薬は記録済みです`, body:list.map(x => x.name).join("、")};
    return {...base, body:left.map(x => x.name + (x.note ? `（${x.note}）` : "")).join("、")};
  }
  if (m.t === "n"){
    const {settings:s, pushRoom} = await kv(["settings", "pushRoom"]);
    const r = await open(pushRoom, m.c), who = s?.names?.[r.from] || r.name || "相手";
    const title = {nudge:`💬 ${who}から`, diary:`📖 ${who}の新しい日記`, song:`🎵 ${who}が曲を追加しました`}[r.k];
    if (title) return {title, body:r.text || "", tag:m.id, go:{nudge:"home", diary:"list", song:"two"}[r.k]};
  }
  return null;
}
self.addEventListener("push", e => e.waitUntil((async () => {
  let m = {}, n = null;
  try { m = e.data.json(); n = await build(m); } catch(_){}
  // iPhoneでは、届いたら必ず表示しないと通知そのものが止められてしまう
  n = n || {title:"ふたりの思い出", body:"新しいお知らせがあります", tag:m.id || "new", go:"home"};
  await self.registration.showNotification(n.title, {body:n.body, tag:n.tag, icon:"icon-192.png", data:{go:n.go}});
  for (const c of await self.clients.matchAll({type:"window"})) c.postMessage({sync:true});
})()));
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const go = e.notification.data?.go || "home";
  e.waitUntil((async () => {
    const c = (await self.clients.matchAll({type:"window", includeUncontrolled:true}))[0];
    if (c){ c.postMessage({go, sync:true}); return c.focus(); }
    return self.clients.openWindow("./#go=" + go);
  })());
});
