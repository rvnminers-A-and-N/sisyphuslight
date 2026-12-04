#!/usr/bin/env node
// server.js: serves the buyer page (web/) and, at /rpc/, the few node RPC calls the page makes, forwarded to your
// own node (it needs -addressindex). Nothing else reaches the node, and the node's credentials stay here.
//
//   RPC_PASSWORD=... node web/server.js --rpc-url http://127.0.0.1:8766 --rpc-user user [--port 8090] [--host 127.0.0.1]
//
// EvrLight's page talks to evr-rpc-*.evrmorecoin.org the same way; Ravencoin has no such public proxy, so run this
// (behind TLS if anyone but you uses it).
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");

const ALLOWED = new Set(["getblockcount", "getrawtransaction", "getaddressbalance", "getaddressutxos", "getaddresstxids", "estimatesmartfee", "sendrawtransaction"]);
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json" };
const MAX_BODY = 1 << 20;

function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith("--")) o[argv[i].slice(2)] = argv[++i];
  return o;
}

function start(opts) {
  const dir = opts.dir || __dirname;
  const auth = "Basic " + Buffer.from(`${opts.rpcUser || ""}:${opts.rpcPassword || ""}`).toString("base64");
  const forward = (body) =>
    new Promise((resolve, reject) => {
      const u = new URL(opts.rpcUrl);
      const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { "Content-Type": "application/json", Authorization: auth } }, (res) => {
        let data = "";
        res.on("data", (d) => (data += d));
        res.on("end", () => resolve(data));
      });
      req.on("error", reject);
      req.end(body);
    });
  const server = http.createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    if (req.method === "OPTIONS") return res.end();
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/rpc/" || url.pathname === "/rpc") {
      if (req.method !== "POST") return res.writeHead(405).end();
      let body = "";
      req.on("data", (d) => {
        body += d;
        if (body.length > MAX_BODY) req.destroy();
      });
      req.on("end", async () => {
        let call;
        try {
          call = JSON.parse(body);
        } catch (e) {
          return res.writeHead(400).end("bad JSON");
        }
        if (!call || !ALLOWED.has(call.method) || !Array.isArray(call.params || []))
          return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ id: call && call.id, result: null, error: { code: -32601, message: "method not allowed here" } }));
        try {
          const reply = await forward(JSON.stringify({ jsonrpc: "1.0", id: call.id, method: call.method, params: call.params || [] }));
          res.writeHead(200, { "Content-Type": "application/json" }).end(reply);
        } catch (e) {
          res.writeHead(502).end("node unreachable");
        }
      });
      return;
    }
    const rel = path.normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, "") || "index.html";
    const file = path.join(dir, rel);
    if (!file.startsWith(dir + path.sep) || path.basename(file) === "server.js") return res.writeHead(404).end();
    fs.readFile(file, (err, data) => {
      if (err) return res.writeHead(404).end();
      res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" }).end(data);
    });
  });
  return new Promise((resolve) => server.listen(Number(opts.port || 0), opts.host || "127.0.0.1", () => resolve(server)));
}

if (require.main === module) {
  const a = args(process.argv.slice(2));
  if (!a["rpc-url"]) {
    console.error("usage: RPC_PASSWORD=... node web/server.js --rpc-url URL --rpc-user USER [--port 8090] [--host 127.0.0.1]");
    process.exit(2);
  }
  start({ rpcUrl: a["rpc-url"], rpcUser: a["rpc-user"], rpcPassword: process.env.RPC_PASSWORD, port: a.port || 8090, host: a.host }).then((s) =>
    console.log(`RvnLight buyer page on http://${s.address().address}:${s.address().port}/?chain=ravencoin`)
  );
}

module.exports = { start, ALLOWED };
