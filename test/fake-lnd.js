// A stand-in for LND's REST API, for regtest runs: several nodes in one process, one HTTP port each, with payments
// between them and real hold-invoice semantics (a payment to a hold invoice stays in flight until the payee settles
// it with the preimage, which the payer then gets, or cancels it). Invoices are real BOLT11 (lnbcrt), signed with
// the node's key. Only the calls RvnLight makes:
//   GET  /v1/getinfo                      GET  /v1/invoice/{hash hex}
//   POST /v2/invoices/hodl                POST /v2/invoices/settle      POST /v2/invoices/cancel
//   POST /v1/channels/transactions        (SendPaymentSync: answers when the payment settles or fails)
// plus, for a test buyer's wallet: POST /test/pay {payment_request} (starts a payment, answers at once) and
// GET /test/payment/{hash hex}.
"use strict";
const http = require("http");
const crypto = require("crypto");
const bolt11 = require("../buyer/bolt11.js");
const nobleSecp256k1 = require("noble-secp256k1");

const NETWORK = { bech32: "bcrt", pubKeyHash: 111, scriptHash: 196, validWitnessVersions: [0] };
const invoices = new Map(); // nodePubkey + hash -> invoice
const nodes = new Map(); // pubkey -> node
const payments = new Map(); // hash -> { state, preimage } for /test/pay

function body(req) {
  return new Promise((resolve) => {
    let d = "";
    req.on("data", (c) => (d += c));
    req.on("end", () => {
      try {
        resolve(d ? JSON.parse(d) : {}); // LND's gateway takes JSON whatever the content type says
      } catch (e) {
        resolve({});
      }
    });
  });
}

function makeInvoice(node, hashHex, sats, expiry) {
  const enc = bolt11.encode({
    network: NETWORK,
    satoshis: sats,
    timestamp: Math.floor(Date.now() / 1000),
    tags: [
      { tagName: "payment_hash", data: hashHex },
      { tagName: "payment_secret", data: crypto.randomBytes(32).toString("hex") },
      { tagName: "description", data: "rvnlight regtest" },
      { tagName: "expire_time", data: 3600 },
      { tagName: "min_final_cltv_expiry", data: Number(expiry) || 40 },
    ],
  });
  const pr = bolt11.sign(enc, node.priv).paymentRequest;
  const inv = { node, hash: hashHex, sats, pr, state: "OPEN", waiters: [] };
  invoices.set(node.pubkey + hashHex, inv);
  return inv;
}

function finish(inv, state, preimage) {
  inv.state = state;
  inv.preimage = preimage;
  for (const w of inv.waiters.splice(0)) w(state, preimage);
}

/** Pay a BOLT11 request; resolves when it settles ({preimage}) or fails ({error}) */
function pay(pr) {
  let d;
  try {
    d = bolt11.decode(pr);
  } catch (e) {
    return Promise.resolve({ error: "invalid payment request" });
  }
  const hash = d.tags.find((t) => t.tagName === "payment_hash").data;
  const inv = invoices.get(d.payeeNodeKey + hash);
  if (!inv) return Promise.resolve({ error: "no route" });
  if (inv.state !== "OPEN") return Promise.resolve({ error: "invoice is already " + inv.state.toLowerCase() });
  inv.state = "ACCEPTED";
  inv.amt_paid_sat = inv.sats;
  return new Promise((resolve) => inv.waiters.push((state, preimage) => resolve(state === "SETTLED" ? { preimage } : { error: "payment failed: " + state.toLowerCase() })));
}

function send(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

function startNode(name, port = 0) {
  const priv = crypto.createHash("sha256").update("fake-lnd " + name + " " + crypto.randomBytes(8).toString("hex")).digest("hex");
  const pk = nobleSecp256k1.getPublicKey(priv, true);
  const node = { name, priv, pubkey: typeof pk === "string" ? pk : Buffer.from(pk).toString("hex") };
  nodes.set(node.pubkey, node);
  const server = http.createServer(async (req, res) => {
    const url = req.url.split("?")[0];
    try {
      if (req.method === "GET" && url === "/v1/getinfo") return send(res, 200, { identity_pubkey: node.pubkey, alias: name, synced_to_chain: true });
      if (req.method === "POST" && url === "/v2/invoices/hodl") {
        const b = await body(req);
        const hash = Buffer.from(b.hash || "", "base64").toString("hex");
        if (hash.length !== 64 || !(Number(b.value) > 0)) return send(res, 400, { message: "bad hash or value" });
        if (invoices.has(node.pubkey + hash)) return send(res, 400, { message: "invoice with payment hash already exists" });
        return send(res, 200, { payment_request: makeInvoice(node, hash, Number(b.value), b.cltv_expiry).pr });
      }
      if (req.method === "GET" && url.startsWith("/v1/invoice/")) {
        const inv = invoices.get(node.pubkey + url.slice(12));
        if (!inv) return send(res, 404, { message: "unable to locate invoice" });
        return send(res, 200, { state: inv.state, value: String(inv.sats), amt_paid_sat: String(inv.amt_paid_sat || 0), payment_request: inv.pr, r_hash: Buffer.from(inv.hash, "hex").toString("base64") });
      }
      if (req.method === "POST" && url === "/v2/invoices/settle") {
        const pre = Buffer.from((await body(req)).preimage || "", "base64");
        const hash = crypto.createHash("sha256").update(pre).digest("hex");
        const inv = invoices.get(node.pubkey + hash);
        if (!inv || inv.state !== "ACCEPTED") return send(res, 400, { message: "invoice not accepted: " + (inv ? inv.state : "unknown") });
        finish(inv, "SETTLED", pre.toString("hex"));
        return send(res, 200, {});
      }
      if (req.method === "POST" && url === "/v2/invoices/cancel") {
        const hash = Buffer.from((await body(req)).payment_hash || "", "base64").toString("hex");
        const inv = invoices.get(node.pubkey + hash);
        if (!inv || inv.state === "SETTLED") return send(res, 400, { message: "cannot cancel: " + (inv ? inv.state : "unknown") });
        finish(inv, "CANCELED");
        return send(res, 200, {});
      }
      if (req.method === "POST" && url === "/v1/channels/transactions") {
        const r = await pay((await body(req)).payment_request);
        return send(res, 200, r.preimage ? { payment_error: "", payment_preimage: Buffer.from(r.preimage, "hex").toString("base64") } : { payment_error: r.error });
      }
      if (req.method === "POST" && url === "/test/pay") {
        const pr = (await body(req)).payment_request;
        const hash = bolt11.decode(pr).tags.find((t) => t.tagName === "payment_hash").data;
        payments.set(hash, { state: "IN_FLIGHT" });
        pay(pr).then((r) => payments.set(hash, r.preimage ? { state: "SUCCEEDED", preimage: r.preimage } : { state: "FAILED", error: r.error }));
        return send(res, 200, { state: "IN_FLIGHT" });
      }
      if (req.method === "GET" && url.startsWith("/test/payment/")) return send(res, 200, payments.get(url.slice(14)) || { state: "UNKNOWN" });
      send(res, 404, { message: "not implemented: " + req.method + " " + url });
    } catch (e) {
      send(res, 500, { message: e.message });
    }
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ name, pubkey: node.pubkey, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() })));
}

module.exports = { startNode };

if (require.main === module) {
  // fake-lnd.js name1 name2 ...: prints one "name url pubkey" line per node, then serves until killed by its parent
  (async () => {
    for (const n of process.argv.slice(2)) {
      const s = await startNode(n);
      console.log(`${n} ${s.url} ${s.pubkey}`);
    }
  })();
}
