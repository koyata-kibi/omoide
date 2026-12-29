/* Web Push の送信（RFC 8291 の暗号化と RFC 8292 の VAPID 署名）。標準の WebCrypto だけで動く */
const te = new TextEncoder();
const EC = { name: "ECDH", namedCurve: "P-256" }, DSA = { name: "ECDSA", namedCurve: "P-256" };
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const concat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const SUBJECT = "https://koyata-kibi.github.io/omoide/";

export async function newVapid() {
  const k = await crypto.subtle.generateKey(DSA, true, ["sign", "verify"]);
  return { publicKey: b64u(await crypto.subtle.exportKey("raw", k.publicKey)), privateKey: await crypto.subtle.exportKey("jwk", k.privateKey) };
}
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}
async function encrypt(sub, text) {
  const uaPub = unb64u(sub.p256dh), me = await crypto.subtle.generateKey(EC, true, ["deriveBits"]);
  const myPub = new Uint8Array(await crypto.subtle.exportKey("raw", me.publicKey));
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: await crypto.subtle.importKey("raw", uaPub, EC, false, []) }, me.privateKey, 256));
  const ikm = await hkdf(unb64u(sub.auth), secret, concat(te.encode("WebPush: info\0"), uaPub, myPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(te.encode(text), new Uint8Array([2]))));
  return concat(salt, new Uint8Array([0, 0, 16, 0, myPub.length]), myPub, body);   // 16バイトの塩・レコード長4096・鍵の長さ・鍵・本文
}
async function vapidHeader(endpoint, vapid) {
  const part = (o) => b64u(te.encode(JSON.stringify(o)));
  const data = part({ typ: "JWT", alg: "ES256" }) + "." + part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SUBJECT });
  const key = await crypto.subtle.importKey("jwk", vapid.privateKey, DSA, false, ["sign"]);
  return `vapid t=${data}.${b64u(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, te.encode(data)))}, k=${vapid.publicKey}`;
}
export async function sendPush(sub, text, vapid, ttl) {
  return fetch(sub.endpoint, {
    method: "POST", body: await encrypt(sub, text), signal: AbortSignal.timeout(10000),
    headers: { "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: String(ttl), Urgency: "high", Authorization: await vapidHeader(sub.endpoint, vapid) },
  });
}
