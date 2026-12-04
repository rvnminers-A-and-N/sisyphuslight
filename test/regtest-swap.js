// A whole swap on regtest: node, relay, fake LND (seller, swapservice, buyer wallet), the real seller.js and
// swapservice.js as child processes, and the headless buyer.
//   node test/regtest-swap.js [ravencoin|evrmore] [coin|asset] [sweep|refund]
// Env: RAVEND / EVRMORED (node binaries), KEEP=1 keeps the data directory. Regtest only: the node runs with
// -connect=0 and listens on localhost.
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const crypto = require("crypto");
const { spawn } = require("child_process");
const lib = require("../lib/evrmorejs-lib.js");
const chains = require("../lib/chains.js");
const noderpc = require("../lib/noderpc.js");
const { startRelay } = require("./relay.js");
const fakeLnd = require("./fake-lnd.js");
const { buy } = require("./buyer.js");

const ROOT = path.resolve(__dirname, "..");
const OFFERS = path.resolve(ROOT, "..");
const chain = process.argv[2] || "ravencoin";
const mode = process.argv[3] || "coin";
const ending = process.argv[4] || "sweep";
const BIN = chain === "ravencoin" ? process.env.RAVEND || path.join(OFFERS, "rvn/src/ravend") : process.env.EVRMORED || path.join(OFFERS, "evr/src/evrmored");
const ASSET = "GOLD";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 23)}] test:`, ...a);

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });

async function waitFor(what, fn, ms = 120000, every = 250) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error("timed out: " + what);
    await sleep(every);
  }
}

async function main() {
  const ci = chains.resolve(lib, chain, "regtest");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rvnlight-${chain}-`));
  const children = [];
  const stop = () => { for (const c of children) if (c.exitCode === null) c.kill("SIGTERM"); };
  process.on("exit", stop);
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { stop(); process.exit(1); });
  try {
    // node
    const rpcPort = await freePort(), p2pPort = await freePort();
    const dataDir = path.join(dir, "node");
    fs.mkdirSync(dataDir);
    const node = spawn("nice", ["-n", "19", BIN, "-regtest", `-datadir=${dataDir}`, `-rpcport=${rpcPort}`, `-port=${p2pPort}`, "-connect=0", "-listen=0", "-dnsseed=0", "-rpcuser=u", "-rpcpassword=p", "-addressindex", "-assetindex", "-txindex", "-server", "-fallbackfee=0.01", "-printtoconsole=0"], { stdio: "ignore" });
    children.push(node);
    const rpcUrl = `http://127.0.0.1:${rpcPort}/`;
    const rpc = noderpc.client(rpcUrl, "u", "p");
    await waitFor("node", () => rpc("getblockcount").then((h) => h >= 0), 60000);
    const minerAddr = await rpc("getnewaddress");
    const mine = async (n) => rpc("generatetoaddress", [n, minerAddr]);
    await mine(chain === "ravencoin" ? 432 : 110); // RVN: past the regtest asset activation windows
    log(`${ci.name} regtest node up, height ${await rpc("getblockcount")}`);

    // relay and Lightning
    const relay = await startRelay();
    // Lightning: the LND REST stand-in, or LND=docker for real LND nodes on bitcoind regtest
    let ln, lnConf, invoiceState;
    if (process.env.LND === "docker") {
      ln = await require("./lnd-docker.js").start(dir, log);
      const prevStop = stop;
      process.on("exit", () => ln.stop());
      for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { ln.stop(); prevStop(); process.exit(1); });
      const n = ln.nodes;
      lnConf = {
        seller: `lndendpoint=${n.seller.url}\nsellermac=${n.seller.macaroon}\n`,
        swapservice: `lndendpoint=${n.swapservice.url}\nmacaroon=${n.swapservice.macaroon}\nlnd_tls_cert=${n.swapservice.certPath}\n`,
      };
      invoiceState = ln.invoiceState;
    } else {
      const lnSeller = await fakeLnd.startNode("seller"), lnSvc = await fakeLnd.startNode("swapservice"), lnBuyer = await fakeLnd.startNode("buyer");
      lnConf = { seller: `lndendpoint=${lnSeller.url}\nsellermac=abcd\n`, swapservice: `lndendpoint=${lnSvc.url}\nmacaroon=abcd\n` };
      const urls = { seller: lnSeller.url, swapservice: lnSvc.url };
      invoiceState = async (role, hash) => (await (await fetch(urls[role] + "/v1/invoice/" + hash)).json()).state;
      ln = {
        pay: async (pr) => {
          await fetch(lnBuyer.url + "/test/pay", { method: "POST", body: JSON.stringify({ payment_request: pr }) });
          const hash = require("../buyer/bolt11.js").decode(pr).tags.find((t) => t.tagName === "payment_hash").data;
          return waitFor("buyer payment", async () => { const r = await (await fetch(lnBuyer.url + "/test/payment/" + hash)).json(); return r.state === "IN_FLIGHT" ? undefined : r; }, 15 * 60 * 1000, 500);
        },
      };
    }

    // the seller's key and funds
    const ECPair = chains.ecpair();
    const sellerPair = ECPair.makeRandom({ network: ci.lib });
    const sellerAddr = lib.payments.p2pkh({ pubkey: Buffer.from(sellerPair.publicKey), network: ci.lib }).address;
    for (let i = 0; i < 4; i++) await rpc("sendtoaddress", [sellerAddr, 150]);
    if (mode === "asset") {
      if (chain === "ravencoin") {
        // asset outputs on P2SH come with assets_v2
        for (let i = 0; i < 20; i++) {
          const f = (await rpc("getblockchaininfo")).bip9_softforks || {};
          if (f.assets_v2 && f.assets_v2.status === "active") break;
          await mine(144);
        }
        log("assets_v2: " + JSON.stringify(((await rpc("getblockchaininfo")).bip9_softforks || {}).assets_v2 || null));
      }
      await rpc("issue", [ASSET, 1000, "", "", 8, true]);
      await mine(1);
      for (let i = 0; i < 2; i++) await rpc("transfer", [ASSET, 100, sellerAddr]);
    }
    await mine(1);

    // swapservice and seller processes
    const svcKey = crypto.randomBytes(32).toString("hex");
    const svcPub = require("../lib/nostr.js").publicKey(svcKey);
    const common = `chain=${chain}\nnetwork=regtest\nrpc_url=${rpcUrl}\nrpc_user=u\nrpc_password=p\nrelay=${relay.url}\n`;
    fs.writeFileSync(path.join(dir, "swapservice.config"), common + lnConf.swapservice + `fee_type=percentage\nfee=1\nswapservice_id_key=${svcKey}\npoll_ms=1000\nstatus_file=${path.join(dir, "swapservice-status.json")}\n` + (ending === "tamper" ? "test_tamper=1\n" : ""));
    const sellerDir = path.join(dir, "seller");
    fs.mkdirSync(sellerDir);
    const sellerConf = common + lnConf.seller + `min_amount=1\nmax_amount=100\n` + (mode === "asset" ? `asset_name=${ASSET}\nasset_min_amount=1\nasset_max_amount=50\nasset_evr_bundle_amount=2\n` : "") + `max_aggregate_exposure_evr=1000\nseller_id_key=random\nlease_state_file=seller-lease-state.json\nswapservice_keys=${svcPub}\nmax_paired_swapservices=1\nallow_ephemeral_swapservice=no\nheartbeat_file=seller-heartbeat.json\npoll_scale=0.05\n`;
    fs.writeFileSync(path.join(sellerDir, "seller.config"), sellerConf);
    const out = (name) => fs.openSync(path.join(dir, name + ".log"), "a");
    const svc = spawn("node", [path.join(ROOT, "swapservice/swapservice.js"), path.join(dir, "swapservice.config")], { stdio: ["ignore", out("swapservice"), out("swapservice")] });
    children.push(svc);
    await sleep(1500);
    const seller = spawn("node", [path.join(ROOT, "seller/seller.js"), "seller.config"], { cwd: sellerDir, stdio: ["ignore", out("seller"), out("seller")], env: Object.assign({}, process.env, { SELLER_PRIV_KEY: Buffer.from(sellerPair.privateKey).toString("hex"), COIN_PER_BTC: "100000", ASSET_PER_BTC: "1000" }) });
    children.push(seller);
    await waitFor("seller paired and offer published", async () => JSON.parse(fs.readFileSync(path.join(dir, "swapservice-status.json"))).offer, 90000, 500);
    log("seller paired, offer up");

    // the buyer
    const buyerAddr = await rpc("getnewaddress");
    const pay = ln.pay;
    if (ending === "mismatch") {
      // a take that names the other chain is refused before any invoice
      const other = chain === "ravencoin" ? "evrmore" : "ravencoin";
      let err = null;
      await buy({ chain, network: "regtest", relays: [relay.url], rpc, pay, address: buyerAddr, amount: 10, asset: "", claimChain: other, log: (m) => log("buyer: " + m) }).catch((e) => (err = e));
      if (!err || !/wrong network/.test(err.message)) throw new Error("a take for " + other + " was not refused: " + (err && err.message));
      log(`PASS ${chain} mismatch: ${err.message}`);
      return;
    }
    if (ending === "page") {
      // EvrLight's own buyer page (web/, built by tools/build-web.js) in headless Chromium, behind web/server.js
      const { chromium } = require("playwright-core");
      const web = await require("../web/server.js").start({ rpcUrl, rpcUser: "u", rpcPassword: "p" });
      const base = `http://127.0.0.1:${web.address().port}`;
      const browser = await chromium.launch();
      const miner = setInterval(() => mine(1).catch(() => {}), 1500); // the address index shows confirmed outputs only
      try {
        const page = await browser.newPage();
        const alerts = [];
        page.on("dialog", (d) => { alerts.push(d.message()); log("page alert: " + d.message()); d.dismiss().catch(() => {}); });
        page.on("pageerror", (e) => log("page error: " + e.message));
        const q = new URLSearchParams({ chain, network: "regtest", relay: relay.url, rpc: base, buyer_privkey: "random", coin: mode === "asset" ? ASSET : ci.ticker });
        await page.goto(`${base}/index.html?${q}`);
        log(`page: ${await page.locator("h2").first().innerText()}`);
        const row = page.locator("tr", { has: page.locator("td.rate") }).first();
        await row.waitFor({ timeout: 60000 });
        log(`page: offer row: ${(await row.innerText()).split("\t").slice(0, 4).join(" | ")}`);
        await row.click();
        const want = mode === "asset" ? 5 : 10;
        await page.fill(".enter_amount", String(want));
        await page.fill(".enter_address", buyerAddr);
        await page.click(".finalize_acceptance");
        // confirm the price, then the secret
        let invoice = null;
        for (let i = 0; i < 40 && !invoice; i++) {
          const ok = page.locator(".custom-confirm-ok");
          if (await ok.isVisible().catch(() => false)) { await ok.click(); await sleep(300); continue; }
          const m = (await page.locator(".modal").innerText().catch(() => "")).match(/lnbcrt[0-9a-z]+/);
          if (m) invoice = m[0];
          else await sleep(500);
        }
        if (!invoice) throw new Error("the page showed no invoice; alerts: " + JSON.stringify(alerts));
        log(`page: invoice ${invoice.slice(0, 24)}..., paying`);
        const pr = pay(invoice);
        const done = page.locator(".modal", { hasText: "Your transaction was a success!" });
        await done.waitFor({ timeout: 5 * 60 * 1000 });
        const sweep = (await done.locator("a").first().innerText()).trim();
        const paid = await pr;
        if (!paid.preimage) throw new Error("the payment did not settle: " + JSON.stringify(paid));
        await waitFor("sweep confirmed", async () => (await rpc("getrawtransaction", [sweep, true])).confirmations >= 1, 60000, 500);
        const got = mode === "asset"
          ? (await rpc("listmyassets", [ASSET, true]))[ASSET]
          : (await rpc("getreceivedbyaddress", [buyerAddr, 0]));
        if (mode === "asset" ? !(got && got.balance >= want) : got < want) throw new Error("the buyer did not receive the purchase: " + JSON.stringify(got));
        if (alerts.length) throw new Error("the page raised alerts: " + JSON.stringify(alerts));
        log(`PASS ${chain} ${mode} swap through EvrLight's buyer page: sweep ${sweep}`);
      } finally {
        clearInterval(miner);
        await browser.close();
        web.close();
      }
      return;
    }
    const r = await buy({ chain, network: "regtest", relays: [relay.url], rpc, pay, address: buyerAddr, amount: mode === "asset" ? 5 : 10, asset: mode === "asset" ? ASSET : "", mine, log: (m) => log("buyer: " + m), skipSweep: ending === "refund" || ending === "tamper" });
    if (ending === "tamper") {
      // the seller refuses the PSBT: nothing is funded and the buyer's payment comes back
      const pr = await r.payment;
      if (pr.preimage) throw new Error("the payment settled although the seller refused to sign");
      const log2 = fs.readFileSync(path.join(dir, "swapservice.log"), "utf8");
      if (!/seller sign_psbt: PSBT does not pay exactly/.test(log2)) throw new Error("the seller did not refuse the tampered PSBT");
      const u = await rpc("getaddressutxos", [{ addresses: [r.htlcAddress] }]);
      if (u.length) throw new Error("the contract was funded");
      log(`PASS ${chain} tamper: the seller refused the PSBT, payment ${pr.error}`);
      return;
    }

    // the funding transaction pays the evrlight template, as core decodes it
    const fundTxid = r.funding || (await waitFor("funding", async () => { const u = await rpc("getaddressutxos", [{ addresses: [r.htlcAddress] }]); if (!u.length) await mine(1); return u.length && u[0].txid; }, 120000, 1000));
    const ftx = await rpc("getrawtransaction", [fundTxid, true]);
    log(`funding ${fundTxid}: ${ftx.vout.length} outputs`);
    const decoded = await rpc("decodehtlc", [r.redeem.toString("hex")]).catch((e) => ({ error: e.message }));
    log("core decodehtlc: " + JSON.stringify(decoded).slice(0, 200));
    if (decoded.template !== "evrlight") throw new Error("core does not recognise the contract as the evrlight template");

    if (ending === "sweep") {
      const pr = await r.payment;
      if (!pr.preimage || pr.preimage !== r.preimage) throw new Error("the buyer's payment did not settle with its preimage: " + JSON.stringify(pr));
      await waitFor("seller paid", async () => (await invoiceState("seller", r.hash)) === "SETTLED", 60000);
      await waitFor("swapservice settled", async () => (await invoiceState("swapservice", r.hash)) === "SETTLED", 60000);
      const got = mode === "asset" ? await rpc("listassetbalancesbyaddress", [buyerAddr]) : await rpc("getreceivedbyaddress", [buyerAddr, 1]);
      log("buyer received: " + JSON.stringify(got));
      if (mode === "asset" ? got[ASSET] !== 5 : !(got > 9.9)) throw new Error("the buyer did not receive the purchase");
      log(`PASS ${chain} ${mode} swap: ${r.total} sats for ${mode === "asset" ? "5 " + ASSET : "10 " + ci.ticker}, sweep ${r.sweep}`);
    } else {
      // the buyer never sweeps: past the timelock the seller refunds and every invoice is cancelled
      const h = await rpc("getblockcount");
      await mine(Math.max(1, r.timelock - h + 2));
      const pr = await waitFor("payment failed", async () => { const x = await Promise.race([r.payment, sleep(500).then(() => null)]); if (!x) await mine(1); return x; }, 180000, 500);
      if (pr.preimage) throw new Error("the payment settled although the buyer never swept");
      // the seller refunds 10 blocks past the timelock (TIMELOCK_TRIGGER_BUFFER_BLOCKS); keep the chain moving
      const back = await waitFor("refund", async () => { if ((await rpc("getblockcount")) < r.timelock + 12) await mine(1); return (await rpc("getaddressutxos", [{ addresses: [r.htlcAddress] }])).length === 0; }, 120000);
      log(`PASS ${chain} ${mode} refund: the seller took the contract back after block ${r.timelock}, payment ${pr.error}; ${back}`);
    }
  } finally {
    stop();
    if (!process.env.KEEP) fs.rmSync(dir, { recursive: true, force: true });
    else log("kept " + dir);
  }
}

main().then(() => process.exit(0), (e) => { console.error("FAIL: " + e.message); process.exit(1); });
