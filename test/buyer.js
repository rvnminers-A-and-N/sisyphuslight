// A headless buyer that follows EvrLight_buyer/index.html step for step (same messages, same price arithmetic, same
// HTLC and sweep), for regtest runs and for embedding. buy({...}) takes the first matching offer and resolves when
// the purchase is swept into the buyer's address and confirmed.
"use strict";
const crypto = require("crypto");
const lib = require("../lib/evrmorejs-lib.js");
const chains = require("../lib/chains.js");
const nostr = require("../lib/nostr.js");
const bolt11 = require("../buyer/bolt11.js");
const ECPair = chains.ecpair();

const BUYER_PROTOCOL_VERSION = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (b) => crypto.createHash("sha256").update(b).digest();

async function feeRate(rpc) {
  try {
    const r = await rpc("estimatesmartfee", [1, "CONSERVATIVE"]);
    if (r && "feerate" in r) return Math.ceil((r.feerate * 1e8) / 1e3);
  } catch (e) {}
  return 5e3;
}

/**
 * opts: chain, network, relays, rpc (lib/noderpc client), pay(bolt11) -> {preimage}|{error} (the buyer's Lightning
 * wallet), address (where the purchase goes), amount (coin or asset units), asset (name, or "" for the coin),
 * mine() (regtest: make a block; optional), log, timeoutMs, skipSweep (test: take and pay, then never sweep).
 */
async function buy(opts) {
  const ci = chains.resolve(lib, opts.chain, opts.network);
  const network = ci.lib;
  const rpc = opts.rpc;
  const log = opts.log || (() => {});
  const key = nostr.randomKey();
  const me = nostr.publicKey(key);
  const htlcMasterKey = crypto.randomBytes(32);
  const pool = new nostr.RelayPool(opts.relays, log);
  await pool.start();
  const deadline = Date.now() + (opts.timeoutMs || 10 * 60 * 1000);
  try {
    // 1. the offer
    const offer = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("no offer seen")), 60000);
      pool.subscribe([{ kinds: [ci.kinds.offer], since: Math.floor(Date.now() / 1000) - 600 }], (ev) => {
        let c;
        try {
          c = JSON.parse(ev.content);
        } catch (e) {
          return;
        }
        const isAsset = typeof c.asset_name !== "undefined";
        const keys = Object.keys(c).length - (ci.chain !== "evrmore" ? 1 : 0);
        if (keys !== (isAsset ? 13 : 10)) return;
        if (c.network !== ci.network || c.buyer_protocol_version !== BUYER_PROTOCOL_VERSION) return;
        if (ci.chain !== "evrmore" && c.chain !== ci.chain) return;
        if ((opts.asset || "") !== (isAsset ? c.asset_name : "")) return;
        clearTimeout(t);
        resolve({ author: ev.pubkey, c, isAsset });
      });
    });
    const { c } = offer;
    log(`offer ${c.offer_id.slice(0, 8)} from ${offer.author.slice(0, 8)}: ${offer.isAsset ? c.asset_name : ci.ticker}`);

    // 2. the price, exactly as the page computes it
    let amount = Number(opts.amount), total, htlcSats, assetSats, message;
    if (offer.isAsset) {
      const base = (amount / c.rate_asset_per_btc) * 1e8 + (c.evr_bundle_amount / c.rate_evr_per_btc) * 1e8;
      total = c.fee_type === "absolute" ? base + c.fee : base * ((100 + c.fee) / 100);
      htlcSats = Math.round(c.evr_bundle_amount * 1e8);
      assetSats = Math.round(amount * 1e8);
    } else {
      const original = amount;
      amount += (350 * (await feeRate(rpc))) / 1e8;
      total = (amount / c.rate_evr_per_btc) * 1e8;
      if (c.fee_type === "absolute") total += c.fee;
      else total = (amount / c.rate_evr_per_btc) * 1e8 * ((100 + c.fee) / 100);
      htlcSats = Math.round(amount * 1e8);
      void original;
    }
    total = Number(total.toFixed(0));

    // 3. secret, HTLC key, contract
    const preimage = Buffer.from(ECPair.makeRandom().privateKey).toString("hex");
    const hash = sha256(Buffer.from(preimage, "hex")).toString("hex");
    const htlcPair = ECPair.fromPrivateKey(crypto.createHmac("sha256", htlcMasterKey).update(Buffer.from(c.offer_id, "hex")).digest());
    const htlcPub = Buffer.from(htlcPair.publicKey).toString("hex");
    const timelock = (await rpc("getblockcount")) + 100;
    const redeem = chains.htlcScript(lib, c.pubkey, htlcPub, hash, timelock);
    const htlcAddress = lib.payments.p2sh({ redeem: { output: redeem, network }, network }).address;
    message = { offer_id: c.offer_id };
    if (offer.isAsset) message.asset_amount = amount;
    else message.amount = amount;
    Object.assign(message, { hash, script_address: htlcAddress, pubkey: htlcPub, timelock, network: ci.network, buyer_protocol_version: BUYER_PROTOCOL_VERSION });
    if (ci.chain !== "evrmore") message.chain = ci.chain;
    if (opts.claimChain) message.chain = opts.claimChain; // tests: a take that names another chain

    // 4. take, wait for the invoice
    const invoice = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("no invoice from the swapservice")), 60000);
      pool.subscribe([{ kinds: [ci.kinds.dm], "#p": [me], since: Math.floor(Date.now() / 1000) - 5 }], (ev) => {
        if (ev.pubkey !== offer.author) return;
        const text = nostr.decrypt(key, ev.pubkey, ev.content);
        if (!text) return;
        clearTimeout(t);
        try {
          const j = JSON.parse(text);
          if (j && typeof j.error === "string") return reject(new Error("swapservice: " + j.error));
        } catch (e) {}
        resolve(text);
      });
    });
    pool.publish(await nostr.sign({ kind: ci.kinds.dm, tags: [["p", offer.author]], content: nostr.encrypt(key, offer.author, JSON.stringify(message)) }, key));
    const pr = await invoice;
    const d = bolt11.decode(pr);
    if (Number(d.satoshis) !== total) throw new Error(`invoice amount ${d.satoshis}, expected ${total}`);
    if (d.tags.find((t) => t.tagName === "payment_hash").data !== hash) throw new Error("the invoice is not locked to our payment hash");
    log(`invoice for ${total} sats, paying`);
    const payment = opts.pay(pr);
    const result = { hash, preimage, total, htlcAddress, timelock, redeem, payment };
    if (opts.skipSweep) return result;

    // 5. wait for the contract, check it, sweep it
    let coinLeg, assetLeg;
    for (;;) {
      if (Date.now() > deadline) throw new Error("timed out waiting for the HTLC to be funded");
      const utxos = (await rpc("getaddressutxos", [{ addresses: [htlcAddress] }])) || [];
      const assets = offer.isAsset ? (await rpc("getaddressutxos", [{ addresses: [htlcAddress], assetName: c.asset_name }])) || [] : [];
      coinLeg = utxos.find((u) => !u.assetName || u.assetName === ci.ticker || u.assetName === "EVR");
      assetLeg = assets.find((u) => u.assetName === c.asset_name);
      if (coinLeg && (!offer.isAsset || assetLeg)) break;
      await sleep(500);
      if (opts.mine) await opts.mine(1); // the address index shows confirmed outputs; regtest blocks come on demand
    }
    if (coinLeg.satoshis !== htlcSats) throw new Error(`the contract holds ${coinLeg.satoshis}, expected ${htlcSats}`);
    if (offer.isAsset && assetLeg.satoshis !== assetSats) throw new Error(`the contract holds ${assetLeg.satoshis} ${c.asset_name}, expected ${assetSats}`);
    result.funding = coinLeg.txid;
    log(`contract funded by ${coinLeg.txid}`);
    const fee = Math.ceil(350 * (await feeRate(rpc)));
    const psbt = new lib.Psbt({ network });
    psbt.setMaximumFeeRate(5e4);
    const raw = async (txid) => Buffer.from(await rpc("getrawtransaction", [txid]), "hex");
    psbt.addInput({ hash: coinLeg.txid, index: coinLeg.outputIndex, sequence: 4294967294, nonWitnessUtxo: await raw(coinLeg.txid), redeemScript: redeem });
    if (offer.isAsset) psbt.addInput({ hash: assetLeg.txid, index: assetLeg.outputIndex, sequence: 4294967294, nonWitnessUtxo: await raw(assetLeg.txid), redeemScript: redeem });
    psbt.addOutput({ address: opts.address, value: htlcSats - fee });
    if (offer.isAsset) psbt.addOutput({ address: opts.address, value: 0, asset: { name: c.asset_name, amount: assetSats } });
    const signer = { publicKey: Buffer.from(htlcPair.publicKey), sign: (h) => Buffer.from(htlcPair.sign(h)) };
    const finalize = (i, input, script) => ({
      finalScriptSig: lib.payments.p2sh({ redeem: { output: script, input: lib.script.compile([input.partialSig[0].signature, Buffer.from(preimage, "hex")]) } }).input,
    });
    for (let i = 0; i < (offer.isAsset ? 2 : 1); i++) {
      psbt.signInput(i, signer);
      psbt.finalizeInput(i, finalize);
    }
    const sweep = psbt.extractTransaction().toHex();
    result.sweep = await rpc("sendrawtransaction", [sweep]);
    log(`swept by ${result.sweep}`);
    if (opts.mine) await opts.mine(1);
    for (;;) {
      if (Date.now() > deadline) throw new Error("timed out waiting for the sweep to confirm");
      const tx = await rpc("getrawtransaction", [result.sweep, true]).catch(() => null);
      if (tx && tx.confirmations >= 1) break;
      await sleep(500);
    }
    return result;
  } finally {
    pool.close();
  }
}

module.exports = { buy };
