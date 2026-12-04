// Real Lightning for regtest-swap.js (LND=docker): bitcoind and three LND nodes (seller, swapservice, buyer) in
// Docker on a private network, with channels buyer -> swapservice -> seller. Regtest only; nothing is published
// beyond 127.0.0.1. Containers and the network are named rvnlight-<random> and removed by stop().
"use strict";
const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const lndrest = require("../lib/lnd.js");

const LND_IMAGE = process.env.LND_IMAGE || "lightninglabs/lnd:v0.20.0-beta";
const BTC_IMAGE = process.env.BTC_IMAGE || "bitcoin/bitcoin:29.5";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (...a) => execFileSync("docker", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function until(what, fn, ms = 120000) {
  const t0 = Date.now();
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => undefined);
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error("timed out: " + what);
    await sleep(1000);
  }
}

async function start(dir, log = () => {}) {
  const tag = "rvnlight-" + crypto.randomBytes(4).toString("hex");
  const names = [];
  const stop = () => {
    for (const n of names) try { docker("rm", "-f", n); } catch (e) {}
    try { docker("network", "rm", tag); } catch (e) {}
  };
  try {
    docker("network", "create", tag);
    const btc = tag + "-btc";
    names.push(btc);
    docker("run", "-d", "--name", btc, "--network", tag, "--cpus", "1", BTC_IMAGE, "bitcoind", "-regtest", "-server", "-rpcuser=u", "-rpcpassword=p", "-rpcbind=0.0.0.0", "-rpcallowip=0.0.0.0/0",
      "-zmqpubrawblock=tcp://0.0.0.0:28332", "-zmqpubrawtx=tcp://0.0.0.0:28333", "-fallbackfee=0.0002", "-txindex=1", "-listen=0", "-dnsseed=0");
    const cli = (...a) => docker("exec", btc, "bitcoin-cli", "-regtest", "-rpcuser=u", "-rpcpassword=p", ...a);
    await until("bitcoind", () => cli("getblockcount") !== "");
    cli("createwallet", "miner");
    const minerAddr = cli("getnewaddress");
    const mine = (n) => cli("generatetoaddress", String(n), minerAddr);
    mine(101);

    const nodes = {};
    for (const role of ["seller", "swapservice", "buyer"]) {
      const n = `${tag}-${role}`;
      names.push(n);
      docker("run", "-d", "--name", n, "--network", tag, "--cpus", "1", "-p", "127.0.0.1::8080", LND_IMAGE, "--bitcoin.regtest", "--bitcoin.node=bitcoind",
        `--bitcoind.rpchost=${btc}:18443`, "--bitcoind.rpcuser=u", "--bitcoind.rpcpass=p", `--bitcoind.zmqpubrawblock=tcp://${btc}:28332`, `--bitcoind.zmqpubrawtx=tcp://${btc}:28333`,
        "--noseedbackup", "--restlisten=0.0.0.0:8080", "--rpclisten=0.0.0.0:10009", "--listen=0.0.0.0:9735", `--externalip=${n}`, "--tlsextradomain=localhost", `--alias=${role}`,
        "--debuglevel=info", "--protocol.wumbo-channels", "--accept-keysend");
      const port = docker("port", n, "8080/tcp").split("\n")[0].split(":").pop();
      nodes[role] = { name: n, url: `https://127.0.0.1:${port}` };
    }
    for (const [role, nd] of Object.entries(nodes)) {
      const macPath = "/root/.lnd/data/chain/bitcoin/regtest/admin.macaroon";
      await until(`${role} macaroon`, () => docker("exec", nd.name, "sh", "-c", `test -f ${macPath} && echo ok`) === "ok");
      nd.macaroon = docker("exec", nd.name, "sh", "-c", `od -An -tx1 -v ${macPath} | tr -d ' \\n'`);
      nd.certPath = path.join(dir, `${role}-tls.cert`);
      fs.writeFileSync(nd.certPath, docker("exec", nd.name, "cat", "/root/.lnd/tls.cert") + "\n");
      nd.cert = fs.readFileSync(nd.certPath);
      nd.lnd = lndrest.client(nd.url, nd.macaroon, nd.cert);
      await until(`${role} synced`, async () => (await nd.lnd.getinfo()).synced_to_chain);
      nd.pubkey = (await nd.lnd.getinfo()).identity_pubkey;
    }
    log("LND nodes up: " + Object.keys(nodes).join(", "));

    // funds and channels: buyer -> swapservice -> seller
    for (const role of ["buyer", "swapservice"]) {
      const a = (await nodes[role].lnd.call("GET", "/v1/newaddress?type=WITNESS_PUBKEY_HASH")).address;
      cli("-rpcwallet=miner", "sendtoaddress", a, "1");
    }
    mine(6);
    const open = async (from, to) => {
      await nodes[from].lnd.call("POST", "/v1/peers", { addr: { pubkey: nodes[to].pubkey, host: `${nodes[to].name}:9735` }, perm: false }).catch((e) => { if (!/already connected/.test(e.message)) throw e; });
      await until(`${from} funds`, async () => Number((await nodes[from].lnd.call("GET", "/v1/balance/blockchain")).confirmed_balance) > 0);
      await nodes[from].lnd.call("POST", "/v1/channels", { node_pubkey: Buffer.from(nodes[to].pubkey, "hex").toString("base64"), local_funding_amount: "5000000", spend_unconfirmed: false });
    };
    await open("buyer", "swapservice");
    await open("swapservice", "seller");
    mine(6);
    for (const role of ["buyer", "swapservice"]) await until(`${role} channel active`, async () => ((await nodes[role].lnd.call("GET", "/v1/channels?active_only=true")).channels || []).length > 0);
    log("channels open: buyer -> swapservice -> seller");

    // the buyer's wallet: pays and waits; the invoice is a hold invoice, so this resolves when it settles or fails
    const pay = async (pr) => nodes.buyer.lnd.pay(pr).catch((e) => ({ error: e.message }));
    const invoiceState = async (role, hash) => (await nodes[role].lnd.lookup(hash)).state;
    return { nodes, pay, invoiceState, mine, stop };
  } catch (e) {
    stop();
    throw e;
  }
}

module.exports = { start };
