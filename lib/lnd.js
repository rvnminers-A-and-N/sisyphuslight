// RvnLight: the LND REST calls the swapservice makes (hold invoices and paying an invoice).
// tlsCert: LND's tls.cert (PEM). Given, the connection is pinned to it; LND's certificate is self-signed, so an
// https endpoint without it fails rather than trusting anything.
"use strict";
const http = require("http");
const https = require("https");

function client(endpoint, macaroonHex, tlsCert) {
  const headers = { "Grpc-Metadata-macaroon": macaroonHex || "", "content-type": "application/json" };
  const call = (method, path, body) =>
    new Promise((resolve, reject) => {
      const u = new URL(endpoint + path);
      const mod = u.protocol === "https:" ? https : http;
      const opts = { method, headers, hostname: u.hostname, port: u.port, path: u.pathname + u.search };
      if (tlsCert) Object.assign(opts, { ca: tlsCert, checkServerIdentity: () => undefined });
      const req = mod.request(opts, (res) => {
        let data = "";
        res.on("data", (d) => (data += d));
        res.on("end", () => {
          let j = {};
          try {
            j = JSON.parse(data);
          } catch (e) {}
          if (res.statusCode !== 200) return reject(new Error(`LND ${path}: ${j.message || res.statusCode}`));
          resolve(j);
        });
      });
      req.on("error", reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  const b64 = (hex) => Buffer.from(hex, "hex").toString("base64");
  return {
    call,
    getinfo: () => call("GET", "/v1/getinfo"),
    holdInvoice: async (hashHex, sats, cltvExpiry) => (await call("POST", "/v2/invoices/hodl", { hash: b64(hashHex), value: String(sats), cltv_expiry: String(cltvExpiry || 80) })).payment_request,
    lookup: (hashHex) => call("GET", "/v1/invoice/" + hashHex),
    settle: (preimageHex) => call("POST", "/v2/invoices/settle", { preimage: b64(preimageHex) }),
    cancel: (hashHex) => call("POST", "/v2/invoices/cancel", { payment_hash: b64(hashHex) }),
    /** Pays and waits: {preimage} or {error} */
    pay: async (paymentRequest) => {
      const j = await call("POST", "/v1/channels/transactions", { payment_request: paymentRequest });
      return j.payment_error ? { error: j.payment_error } : { preimage: Buffer.from(j.payment_preimage, "base64").toString("hex") };
    },
  };
}

module.exports = { client };
