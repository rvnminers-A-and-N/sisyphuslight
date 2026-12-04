// A small NIP-01 relay for regtest runs: EVENT, REQ (kinds, authors, ids, #p, #d, since, until, limit), CLOSE.
// Replaceable kinds (10000-19999) and parameterised replaceable kinds (30000-39999) keep only the newest event.
// Ephemeral kinds (20000-29999) are forwarded and not stored. Not for production.
"use strict";
const http = require("http");
const WebSocketServer = require("websocket").server;
const { verify } = require("../lib/nostr.js");

function matches(f, ev) {
  if (f.ids && !f.ids.includes(ev.id)) return false;
  if (f.kinds && !f.kinds.includes(ev.kind)) return false;
  if (f.authors && !f.authors.includes(ev.pubkey)) return false;
  if (f.since && ev.created_at < f.since) return false;
  if (f.until && ev.created_at > f.until) return false;
  for (const k of Object.keys(f))
    if (k[0] === "#") {
      const vals = ev.tags.filter((t) => t[0] === k.slice(1)).map((t) => t[1]);
      if (!f[k].some((v) => vals.includes(v))) return false;
    }
  return true;
}

function startRelay(port = 0) {
  const events = [];
  const clients = new Set();
  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ httpServer: server, autoAcceptConnections: false, maxReceivedFrameSize: 1 << 20 });
  wss.on("request", (req) => {
    const conn = req.accept(null, req.origin);
    const c = { conn, subs: new Map() };
    clients.add(c);
    conn.on("close", () => clients.delete(c));
    conn.on("message", async (m) => {
      let msg;
      try {
        msg = JSON.parse(m.utf8Data);
      } catch (e) {
        return;
      }
      if (msg[0] === "EVENT") {
        const ev = msg[1];
        const ok = ev && (await verify(ev));
        conn.sendUTF(JSON.stringify(["OK", ev && ev.id, !!ok, ok ? "" : "invalid: bad signature"]));
        if (!ok) return;
        const k = ev.kind;
        if (!(k >= 20000 && k < 30000)) {
          if ((k >= 10000 && k < 20000) || k === 0 || k === 3) {
            for (let i = events.length - 1; i >= 0; i--) if (events[i].kind === k && events[i].pubkey === ev.pubkey) events.splice(i, 1);
          } else if (k >= 30000 && k < 40000) {
            const d = (ev.tags.find((t) => t[0] === "d") || [])[1] || "";
            for (let i = events.length - 1; i >= 0; i--) {
              const e = events[i];
              if (e.kind === k && e.pubkey === ev.pubkey && ((e.tags.find((t) => t[0] === "d") || [])[1] || "") === d) events.splice(i, 1);
            }
          }
          events.push(ev);
        }
        for (const o of clients)
          for (const [id, filters] of o.subs) if (filters.some((f) => matches(f, ev))) o.conn.sendUTF(JSON.stringify(["EVENT", id, ev]));
      } else if (msg[0] === "REQ") {
        const [, id, ...filters] = msg;
        c.subs.set(id, filters);
        for (const f of filters) {
          let found = events.filter((ev) => matches(f, ev));
          if (f.limit) found = found.slice(-f.limit);
          for (const ev of found) conn.sendUTF(JSON.stringify(["EVENT", id, ev]));
        }
        conn.sendUTF(JSON.stringify(["EOSE", id]));
      } else if (msg[0] === "CLOSE") c.subs.delete(msg[1]);
    });
  });
  return new Promise((resolve) =>
    server.listen(port, "127.0.0.1", () =>
      resolve({
        url: `ws://127.0.0.1:${server.address().port}`,
        close: () => {
          for (const c of clients) c.conn.close();
          server.close();
        },
      })
    )
  );
}

module.exports = { startRelay };

if (require.main === module) startRelay(Number(process.argv[2] || 0)).then((r) => console.log("relay " + r.url));
