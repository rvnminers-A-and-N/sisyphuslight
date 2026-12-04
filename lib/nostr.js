// RvnLight: the Nostr pieces EvrLight's seller uses (NIP-01 events, NIP-44 v2 encryption), as one module for the
// swapservice and the headless buyer. The crypto is EvrLight_seller's, unchanged, so messages interoperate.
"use strict";
const crypto = require("crypto");
const nobleSecp256k1 = require("noble-secp256k1");
const { chacha20 } = require("@noble/ciphers/chacha");
const { extract: hkdfExtract, expand: hkdfExpand } = require("@noble/hashes/hkdf");
const { hmac } = require("@noble/hashes/hmac");
const { sha256 } = require("@noble/hashes/sha256");
const { equalBytes } = require("@noble/ciphers/utils");
const WebSocketClient = require("websocket").client;

const NIP44_VERSION = 2;

function randomKey() {
  for (;;) {
    const k = crypto.randomBytes(32).toString("hex");
    try {
      publicKey(k);
      return k;
    } catch (e) {}
  }
}

/** x-only public key (64 hex) of a private key (64 hex) */
function publicKey(priv) {
  return nobleSecp256k1.getPublicKey(priv, true).slice(2);
}

const utf8 = (s) => Uint8Array.from(Buffer.from(s, "utf8"));

function concat(...arrs) {
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrs) {
    out.set(a, o);
    o += a.length;
  }
  return out;
}

function conversationKey(priv, pub) {
  const sharedX = Uint8Array.from(Buffer.from(nobleSecp256k1.getSharedSecret(priv, "02" + pub, true).substring(2), "hex"));
  return hkdfExtract(sha256, sharedX, utf8("nip44-v2"));
}

function messageKeys(ck, nonce) {
  const e = hkdfExpand(sha256, ck, nonce, 76);
  return { chachaKey: e.slice(0, 32), chachaNonce: e.slice(32, 44), hmacKey: e.slice(44, 76) };
}

function paddedLen(n) {
  if (n <= 32) return 32;
  const next = Math.pow(2, Math.floor(Math.log2(n - 1)) + 1);
  const chunk = next <= 256 ? 32 : next / 8;
  return chunk * (Math.floor((n - 1) / chunk) + 1);
}

function encrypt(priv, pub, text) {
  const pt = utf8(text);
  if (pt.length < 1 || pt.length > 65535) throw new Error("nip44: plaintext length out of range");
  const padded = concat(Uint8Array.of(pt.length >> 8, pt.length & 255), pt, new Uint8Array(paddedLen(pt.length) - pt.length));
  const nonce = Uint8Array.from(crypto.randomBytes(32));
  const k = messageKeys(conversationKey(priv, pub), nonce);
  const ct = chacha20(k.chachaKey, k.chachaNonce, padded, undefined, 0);
  const mac = hmac(sha256, k.hmacKey, concat(nonce, ct));
  return Buffer.from(concat(Uint8Array.of(NIP44_VERSION), nonce, ct, mac)).toString("base64");
}

/** The plaintext, or null if the payload is not a valid NIP-44 v2 message for this pair */
function decrypt(priv, pub, payload) {
  try {
    if (typeof payload !== "string" || !payload || payload[0] === "#") return null;
    const d = Uint8Array.from(Buffer.from(payload, "base64"));
    if (d[0] !== NIP44_VERSION || d.length < 65) return null;
    const nonce = d.slice(1, 33), mac = d.slice(d.length - 32), ct = d.slice(33, d.length - 32);
    const k = messageKeys(conversationKey(priv, pub), nonce);
    if (!equalBytes(mac, hmac(sha256, k.hmacKey, concat(nonce, ct)))) return null;
    const padded = chacha20(k.chachaKey, k.chachaNonce, ct, undefined, 0);
    const n = (padded[0] << 8) | padded[1];
    const pt = padded.slice(2, 2 + n);
    if (n < 1 || pt.length !== n || padded.length !== 2 + paddedLen(n)) return null;
    return Buffer.from(pt).toString("utf8");
  } catch (e) {
    return null;
  }
}

function eventId(ev) {
  return Buffer.from(sha256(Buffer.from(JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content])))).toString("hex");
}

async function sign(ev, priv) {
  ev.pubkey = ev.pubkey || publicKey(priv);
  ev.created_at = ev.created_at || Math.floor(Date.now() / 1000);
  ev.tags = ev.tags || [];
  ev.id = eventId(ev);
  ev.sig = await nobleSecp256k1.schnorr.sign(ev.id, priv);
  return ev;
}

async function verify(ev) {
  try {
    return eventId(ev) === ev.id && (await nobleSecp256k1.schnorr.verify(ev.sig, ev.id, ev.pubkey));
  } catch (e) {
    return false;
  }
}

/** A tag value: getTag(ev, "d") */
function getTag(ev, name) {
  const t = (ev.tags || []).find((t) => t[0] === name);
  return t ? t[1] : undefined;
}

/**
 * Connections to a set of relays. subscribe(filters, onEvent) re-sends its REQ on every (re)connect; publish(event)
 * sends to every connected relay and resolves to the number of relays that took it. Events are verified and
 * de-duplicated before onEvent sees them.
 */
class RelayPool {
  constructor(urls, log) {
    this.urls = urls;
    this.log = log || (() => {});
    this.conns = new Map();
    this.subs = new Map();
    this.seen = new Set();
    this.closed = false;
  }

  start() {
    for (const url of this.urls) this._connect(url);
    return this.waitConnected();
  }

  waitConnected(ms = 10000) {
    const t0 = Date.now();
    return new Promise((resolve, reject) => {
      const tick = () => {
        if ([...this.conns.values()].some((c) => c.connected)) return resolve();
        if (Date.now() - t0 > ms) return reject(new Error("no relay connected: " + this.urls.join(", ")));
        setTimeout(tick, 100);
      };
      tick();
    });
  }

  _connect(url) {
    if (this.closed) return;
    const client = new WebSocketClient();
    client.on("connectFailed", () => setTimeout(() => this._connect(url), 1000));
    client.on("connect", (conn) => {
      this.conns.set(url, conn);
      conn.on("close", () => {
        this.conns.delete(url);
        if (!this.closed) setTimeout(() => this._connect(url), 1000);
      });
      conn.on("error", () => {});
      conn.on("message", (m) => this._onMessage(m));
      for (const [id, s] of this.subs) conn.sendUTF(JSON.stringify(["REQ", id, ...s.filters]));
    });
    client.connect(url);
  }

  async _onMessage(m) {
    let msg;
    try {
      msg = JSON.parse(m.utf8Data);
    } catch (e) {
      return;
    }
    if (msg[0] !== "EVENT" || !msg[2]) return;
    const sub = this.subs.get(msg[1]);
    const ev = msg[2];
    if (!sub || this.seen.has(msg[1] + ev.id)) return;
    this.seen.add(msg[1] + ev.id);
    if (!(await verify(ev))) return;
    try {
      await sub.onEvent(ev);
    } catch (e) {
      this.log("event handler: " + e.message);
    }
  }

  subscribe(filters, onEvent) {
    const id = crypto.randomBytes(8).toString("hex");
    this.subs.set(id, { filters, onEvent });
    for (const c of this.conns.values()) if (c.connected) c.sendUTF(JSON.stringify(["REQ", id, ...filters]));
    return id;
  }

  unsubscribe(id) {
    this.subs.delete(id);
    for (const c of this.conns.values()) if (c.connected) c.sendUTF(JSON.stringify(["CLOSE", id]));
  }

  publish(ev) {
    let n = 0;
    for (const c of this.conns.values())
      if (c.connected) {
        c.sendUTF(JSON.stringify(["EVENT", ev]));
        n++;
      }
    return n;
  }

  close() {
    this.closed = true;
    for (const c of this.conns.values()) c.close();
  }
}

module.exports = { randomKey, publicKey, encrypt, decrypt, sign, verify, eventId, getTag, RelayPool };
