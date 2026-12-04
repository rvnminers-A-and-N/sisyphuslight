// RvnLight: JSON-RPC to a Ravencoin or Evrmore node (or a proxy in front of one).
"use strict";

/** rpc(method, params) -> result; throws with the node's message on an error */
function client(url, user, password) {
  const auth = "Basic " + Buffer.from(`${user || "whatever"}:${password || "whatever"}`).toString("base64");
  let id = 0;
  return async function rpc(method, params = []) {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: auth }, body: JSON.stringify({ jsonrpc: "1.0", id: ++id, method, params }) });
    const text = await r.text();
    let j;
    try {
      j = JSON.parse(text);
    } catch (e) {
      throw new Error(`${method}: HTTP ${r.status} ${text.slice(0, 200)}`);
    }
    if (j.error) throw new Error(`${method}: ${j.error.message || JSON.stringify(j.error)}`);
    return j.result;
  };
}

module.exports = { client };
