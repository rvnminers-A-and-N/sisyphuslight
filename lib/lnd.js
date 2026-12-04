// RvnLight: the LND REST calls the swapservice makes (hold invoices and paying an invoice).
"use strict";

function client(endpoint, macaroonHex) {
  const headers = { "Grpc-Metadata-macaroon": macaroonHex || "", "content-type": "application/json" };
  const call = async (method, path, body) => {
    const r = await fetch(endpoint + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (r.status !== 200) throw new Error(`LND ${path}: ${j.message || r.status}`);
    return j;
  };
  const b64 = (hex) => Buffer.from(hex, "hex").toString("base64");
  return {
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
