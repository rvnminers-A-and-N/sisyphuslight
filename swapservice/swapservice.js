// RvnLight swapservice: the coordinator between EvrLight-protocol buyers and sellers, on Ravencoin or Evrmore.
//
// EvrLight's own swapservice is not published, so this one is written from the protocol its buyer page and its
// seller speak (EvrLight_buyer/index.html, EvrLight_seller/seller.js). One swapservice serves one paired seller and
// keeps one live offer (offers are a replaceable Nostr kind, one per author). A deal:
//   1. the buyer takes the offer (encrypted DM: amount, payment hash, its HTLC key, timelock, HTLC address);
//   2. we check the HTLC address, quote the price and send the buyer a hold invoice for that hash;
//   3. once the buyer's payment is held: lease the seller's UTXOs, have the seller make its own hold invoice for the
//      same hash (its price, without our fee) and pay it, build the funding PSBT, have the seller sign it, broadcast;
//   4. the buyer sweeps the HTLC with the preimage; the seller sees it and settles its invoice, which hands us the
//      preimage, and we settle the buyer's invoice. If the seller cancels (refund after the timelock), we cancel too.
// Usage: node swapservice.js [swapservice.config]; MACAROON and RPC_PASSWORD may come from the environment.
"use strict";
const fs = require("fs");
const crypto = require("crypto");
const lib = require("../lib/evrmorejs-lib.js");
const chains = require("../lib/chains.js");
const nostr = require("../lib/nostr.js");
const noderpc = require("../lib/noderpc.js");
const lndrest = require("../lib/lnd.js");

const BUYER_PROTOCOL_VERSION = 3;
const SELLER_PROTOCOL_VERSION = 1;
const DUST_THRESHOLD = 3000; // the seller's
const BUYER_PAY_TIMEOUT_MS = 5 * 60 * 1000;
const SELLER_RPC_TIMEOUT_MS = 30 * 1000;

function parseConf(text) {
  const out = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line[0] === "#") continue;
    const i = line.indexOf("=");
    if (i < 0) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function log(...a) {
  console.log(`[${new Date().toISOString()}] swapservice:`, ...a);
}

async function main() {
  const config = parseConf(fs.readFileSync(process.argv[2] || "swapservice.config", "utf8"));
  const ci = chains.resolve(lib, config.chain || "evrmore", config.network);
  const network = ci.lib;
  const rpcUrl = config.rpc_url || (ci.rpcUrl ? ci.rpcUrl + "/rpc/" : "");
  if (!rpcUrl) throw new Error("rpc_url is required on " + ci.name);
  const rpc = noderpc.client(rpcUrl, config.rpc_user, process.env.RPC_PASSWORD || config.rpc_password);
  const lnd = lndrest.client(config.lndendpoint, process.env.MACAROON || config.macaroon || "", config.lnd_tls_cert ? fs.readFileSync(config.lnd_tls_cert) : undefined);
  const fee = Number(config.fee);
  const feeType = config.fee_type || "percentage";
  if (!(fee > 0) || !["absolute", "percentage"].includes(feeType)) throw new Error("fee must be > 0 and fee_type absolute or percentage");
  const idKey = !config.swapservice_id_key || config.swapservice_id_key === "random" ? nostr.randomKey() : config.swapservice_id_key;
  const me = nostr.publicKey(idKey);
  const allowedSellers = (config.seller_keys || "").split(",").map((s) => s.trim()).filter(Boolean);
  const pollMs = Number(config.poll_ms) || 5000;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const relays = (config.relay || ci.relay).split(",").map((s) => s.trim()).filter(Boolean);
  const pool = new nostr.RelayPool(relays, log);
  await pool.start();
  log(`${ci.app} on ${ci.name} ${ci.network}, nostr ${me}, relays ${relays.join(",")}`);

  // ---- seller RPC over Nostr
  const pending = new Map();
  let seller = null; // { pubkey, config }
  const sendRpc = async (method, params) => {
    const id = crypto.randomBytes(16).toString("hex");
    const ev = await nostr.sign({ kind: ci.kinds.rpc, tags: [["p", seller.pubkey]], content: nostr.encrypt(idKey, seller.pubkey, JSON.stringify({ id, method, params })) }, idKey);
    const reply = new Promise((resolve, reject) => {
      pending.set(id, resolve);
      setTimeout(() => {
        if (pending.delete(id)) reject(new Error(`seller RPC ${method} timed out`));
      }, SELLER_RPC_TIMEOUT_MS);
    });
    pool.publish(ev);
    const r = await reply;
    if (r.error) {
      const e = new Error(`seller ${method}: ${typeof r.error === "string" ? r.error : JSON.stringify(r.error)}`);
      e.code = r.code;
      throw e;
    }
    return r.result;
  };

  // ---- offers
  let offer = null; // the live offer
  const offers = new Map(); // offer_id -> offer, for takes of a recently replaced one
  const publishOffer = async (fresh) => {
    if (!seller) return;
    if (fresh || !offer) {
      const { refund_pubkey } = await sendRpc("get_refund_pubkey", {});
      seller.config = await sendRpc("get_config", {});
      offer = { offer_id: crypto.randomBytes(32).toString("hex"), refund_pubkey, created: Date.now(), taken: false };
      offers.set(offer.offer_id, offer);
    }
    const c = seller.config;
    const content = c.asset_name
      ? { offer_id: offer.offer_id, pubkey: offer.refund_pubkey, seller_pubkey: seller.pubkey, asset_name: c.asset_name, asset_min_amount: c.asset_min_amount, asset_max_amount: c.asset_max_amount, fee_type: feeType, fee, rate_asset_per_btc: c.rate_asset_per_btc, evr_bundle_amount: c.asset_evr_bundle_amount, rate_evr_per_btc: c.rate_evr_per_btc, network: ci.network, buyer_protocol_version: BUYER_PROTOCOL_VERSION }
      : { offer_id: offer.offer_id, pubkey: offer.refund_pubkey, seller_pubkey: seller.pubkey, min_amount: c.min_amount, max_amount: c.max_amount, fee_type: feeType, fee, rate_evr_per_btc: c.rate_evr_per_btc, network: ci.network, buyer_protocol_version: BUYER_PROTOCOL_VERSION };
    // EvrLight's buyer checks the exact key count; on Ravencoin (own kinds already) the chain is named as well
    if (ci.chain !== "evrmore") content.chain = ci.chain;
    pool.publish(await nostr.sign({ kind: ci.kinds.offer, content: JSON.stringify(content) }, idKey));
  };
  const publishStatus = async (offerId, status) => pool.publish(await nostr.sign({ kind: ci.kinds.status, tags: [["d", offerId]], content: JSON.stringify({ status }) }, idKey));
  const publishAd = async () =>
    pool.publish(await nostr.sign({ kind: ci.kinds.coordinatorAd, content: JSON.stringify({ chain: ci.chain, network: ci.network, fee, fee_type: feeType, persistent_or_ephemeral: config.swapservice_id_key && config.swapservice_id_key !== "random" ? "persistent" : "ephemeral", seller_protocol_version: SELLER_PROTOCOL_VERSION, supported_asset_name: config.supported_asset_name || "" }) }, idKey));

  // ---- pricing, as the buyer page computes it (its invoice check is exact)
  const quote = (o, msg) => {
    const c = o.config;
    if (c.asset_name) {
      const base = (msg.asset_amount / c.rate_asset_per_btc) * 1e8 + (c.asset_evr_bundle_amount / c.rate_evr_per_btc) * 1e8;
      const total = feeType === "absolute" ? base + fee : base * ((100 + fee) / 100);
      return { total: Number(total.toFixed(0)), amountSats: Math.round(c.asset_evr_bundle_amount * 1e8), assetSats: Math.round(msg.asset_amount * 1e8) };
    }
    const base = (msg.amount / c.rate_evr_per_btc) * 1e8;
    const total = feeType === "absolute" ? base + fee : base * ((100 + fee) / 100);
    return { total: Number(total.toFixed(0)), amountSats: Math.round(msg.amount * 1e8) };
  };
  const compensation = (c, q) => (c.asset_name ? Math.round(q.assetSats / 1e8 / c.rate_asset_per_btc * 1e8) + Math.round(q.amountSats / 1e8 / c.rate_evr_per_btc * 1e8) : Math.round(q.amountSats / 1e8 / c.rate_evr_per_btc * 1e8));

  const dm = async (to, text) => pool.publish(await nostr.sign({ kind: ci.kinds.dm, tags: [["p", to]], content: nostr.encrypt(idKey, to, text) }, idKey));

  // ---- one deal
  const deals = new Map(); // payment hash -> deal
  async function takeOffer(buyer, msg) {
    const o = offers.get(msg.offer_id);
    const fail = async (why) => {
      log(`take refused: ${why}`);
      await dm(buyer, JSON.stringify({ error: why }));
    };
    if (!o || o.taken) return fail("that offer is no longer available");
    if (msg.network !== ci.network || (msg.chain && msg.chain !== ci.chain)) return fail("wrong network");
    if (msg.buyer_protocol_version !== BUYER_PROTOCOL_VERSION) return fail("unsupported buyer protocol version");
    if (!/^[0-9a-f]{64}$/.test(msg.hash) || !/^0[23][0-9a-f]{64}$/.test(msg.pubkey) || !Number.isInteger(msg.timelock)) return fail("malformed take");
    if (deals.has(msg.hash)) return fail("payment hash already in use");
    o.config = seller.config;
    const c = o.config;
    const amount = c.asset_name ? Number(msg.asset_amount) : Number(msg.amount);
    if (c.asset_name ? !(amount >= c.asset_min_amount && amount <= c.asset_max_amount) : !(amount >= c.min_amount)) return fail("amount outside the offer's range");
    const redeem = chains.htlcScript(lib, o.refund_pubkey, msg.pubkey, msg.hash, msg.timelock);
    const address = lib.payments.p2sh({ redeem: { output: redeem, network }, network }).address;
    if (address !== msg.script_address) return fail("the HTLC address does not match its parameters");
    const q = quote(o, msg);
    const check = await sendRpc("has_sufficient_balance", { amount: q.amountSats, asset_name: c.asset_name || "", asset_amount: q.assetSats }).catch((e) => ({ sufficient: false, reason: e.message }));
    if (!check.sufficient) return fail("the seller can't fund this right now: " + check.reason);
    o.taken = true;
    const invoice = await lnd.holdInvoice(msg.hash, q.total, 80);
    const deal = { buyer, msg, offer: o, q, address, state: "invoiced" };
    deals.set(msg.hash, deal);
    await dm(buyer, invoice);
    await publishStatus(o.offer_id, "offer_taken");
    log(`offer ${o.offer_id.slice(0, 8)} taken: ${amount} ${c.asset_name || ci.ticker} for ${q.total} sats, hash ${msg.hash.slice(0, 16)}`);
    publishOffer(true).catch((e) => log("new offer: " + e.message));
    runDeal(deal).catch(async (e) => {
      log(`deal ${msg.hash.slice(0, 16)} failed: ${e.message}`);
      deal.state = "failed";
      await lnd.cancel(msg.hash).catch(() => {});
    });
  }

  async function runDeal(deal) {
    const { msg, q } = deal;
    const c = deal.offer.config;
    const t0 = Date.now();
    for (;;) {
      const inv = await lnd.lookup(msg.hash);
      if (inv.state === "ACCEPTED") break;
      if (inv.state === "CANCELED") throw new Error("buyer invoice cancelled");
      if (Date.now() - t0 > BUYER_PAY_TIMEOUT_MS) throw new Error("the buyer didn't pay in time");
      await sleep(pollMs / 5);
    }
    await publishStatus(deal.offer.offer_id, "buyer_invoice_paid");
    deal.state = "paid";
    const lease = await sendRpc("lease_utxos", { refund_pubkey: deal.offer.refund_pubkey, buyer_pubkey: msg.pubkey, payment_hash: msg.hash, timelock: msg.timelock, amount: q.amountSats, asset_name: c.asset_name || "", asset_amount: q.assetSats });
    const comp = compensation(c, q);
    if (comp >= q.total) throw new Error(`the seller's price ${comp} leaves no fee in ${q.total}`);
    const hold = await sendRpc("make_hold_invoice", { lease_id: lease.lease_id, payment_hash: msg.hash, amount: comp, expiry: 40 });
    const payment = lnd.pay(hold.invoice);
    // The funding transaction
    const psbt = new lib.Psbt({ network });
    psbt.setMaximumFeeRate(1e7);
    let totalIn = 0;
    for (const u of lease.utxos) {
      const raw = await rpc("getrawtransaction", [u.tx_hash]);
      psbt.addInput({ hash: u.tx_hash, index: Number(u.vout), nonWitnessUtxo: Buffer.from(raw, "hex") });
      if (!c.asset_name || u.asset !== c.asset_name) totalIn += Number(u.value); // coin UTXOs ("None", "EVR" or the ticker)
    }
    if (c.asset_name) {
      psbt.addOutput({ address: deal.address, value: 0, asset: { name: c.asset_name, amount: q.assetSats } });
      psbt.addOutput({ address: deal.address, value: q.amountSats });
      const assetChange = Number(lease.total_in_asset) - q.assetSats;
      if (assetChange > 0) psbt.addOutput({ address: lease.change_address, value: 0, asset: { name: c.asset_name, amount: assetChange } });
    } else psbt.addOutput({ address: deal.address, value: q.amountSats });
    const change = totalIn - q.amountSats - Number(lease.fee);
    if (change > DUST_THRESHOLD) psbt.addOutput({ address: lease.change_address, value: Math.floor(change) });
    if (config.test_tamper === "1") {
      // tests only: pay the contract one unit less than agreed; the seller must refuse to sign
      psbt.txOutputs; // keep the library's view in step
      psbt.data.globalMap.unsignedTx.tx.outs[c.asset_name ? 1 : 0].value -= 1;
    }
    let signed;
    for (let i = 0; ; i++) {
      try {
        signed = await sendRpc("sign_psbt", { lease_id: lease.lease_id, psbt_base64: psbt.toBase64() });
        break;
      } catch (e) {
        if (e.code !== "compensation_not_held" || i > 50) throw e; // our payment to the seller is still on its way
        await sleep(200);
      }
    }
    const fin = lib.Psbt.fromBase64(signed.psbt_base64, { network });
    fin.setMaximumFeeRate(1e7);
    fin.finalizeAllInputs();
    const tx = fin.extractTransaction();
    const txid = await rpc("sendrawtransaction", [tx.toHex()]);
    deal.state = "funded";
    deal.funding = txid;
    log(`deal ${msg.hash.slice(0, 16)} funded: ${txid}`);
    // Settlement follows the seller: it settles when the sweep confirms, or cancels when it refunds
    const r = await payment;
    if (r.preimage) {
      await lnd.settle(r.preimage);
      deal.state = "settled";
      log(`deal ${msg.hash.slice(0, 16)} settled`);
    } else {
      await lnd.cancel(msg.hash).catch(() => {});
      deal.state = "cancelled";
      log(`deal ${msg.hash.slice(0, 16)} cancelled: ${r.error}`);
    }
  }

  // ---- incoming
  pool.subscribe([{ kinds: [ci.kinds.dm, ci.kinds.rpc], "#p": [me], since: Math.floor(Date.now() / 1000) - 5 }], async (ev) => {
    const text = nostr.decrypt(idKey, ev.pubkey, ev.content);
    if (!text) return;
    let j;
    try {
      j = JSON.parse(text);
    } catch (e) {
      return;
    }
    if (ev.kind === ci.kinds.rpc) {
      if (seller && ev.pubkey === seller.pubkey && j.id && pending.has(j.id)) {
        pending.get(j.id)(j);
        pending.delete(j.id);
      }
      return;
    }
    if (j.type === "pair_request") {
      const ok = j.network === ci.network && (j.chain || "evrmore") === ci.chain && j.seller_protocol_version === SELLER_PROTOCOL_VERSION && (!allowedSellers.length || allowedSellers.includes(ev.pubkey)) && (!seller || seller.pubkey === ev.pubkey);
      await dm(ev.pubkey, JSON.stringify(ok ? { type: "pair_ack" } : { type: "pair_reject", reason: seller ? "this swapservice already serves a seller" : "network, chain, version or key not accepted", swapservice_network: ci.network, swapservice_seller_protocol_version: SELLER_PROTOCOL_VERSION }));
      if (!ok) return;
      if (!seller) {
        seller = { pubkey: ev.pubkey };
        log(`paired with seller ${ev.pubkey}`);
        await sleep(1000);
        await publishOffer(true).catch((e) => log("offer: " + e.message));
      }
      return;
    }
    if (j.offer_id) await takeOffer(ev.pubkey, j).catch((e) => log("take: " + e.message));
  });

  await publishAd();
  setInterval(() => publishAd().catch(() => {}), 30000);
  setInterval(() => publishOffer(Date.now() - (offer ? offer.created : 0) > 10 * 60 * 1000).catch((e) => log("offer: " + e.message)), 60000);
  // The heartbeat a test or a watchdog can read
  if (config.status_file)
    setInterval(() => fs.writeFileSync(config.status_file, JSON.stringify({ ts: new Date().toISOString(), nostr_pubkey: me, seller: seller && seller.pubkey, offer: offer && offer.offer_id, deals: [...deals.values()].map((d) => ({ hash: d.msg.hash, state: d.state, funding: d.funding })) })), 1000);
}

main().catch((e) => {
  process.stderr.write("swapservice.js: " + e.message + "\n");
  process.exit(1);
});
