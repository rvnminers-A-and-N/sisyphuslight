// The patched library against the HTLC vectors shared with Ravencoin/Evrmore core and the Go sisyphus-wallet.
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const lib = require("../lib/evrmorejs-lib.js");
const chains = require("../lib/chains.js");
const vectors = require("./htlc_vectors.json");

const evrlight = vectors.vectors.filter((v) => v.template === "evrlight");

test("the evrlight template is the script RvnLight builds", () => {
  assert.ok(evrlight.length >= 3);
  for (const v of evrlight) {
    const s = chains.htlcScript(lib, vectors.refund_pubkey, vectors.recipient_pubkey, vectors.hash, v.locktime);
    assert.strictEqual(s.toString("hex"), v.script, `locktime ${v.locktime}`);
  }
});

test("addresses on every network", () => {
  for (const v of evrlight) {
    const ps = Buffer.from(v.p2sh_script, "hex");
    assert.strictEqual(lib.address.fromOutputScript(ps, lib.networks.ravencoin), v.addresses["rvn-main"]);
    assert.strictEqual(lib.address.fromOutputScript(ps, lib.networks.evrmore), v.addresses["evr-main"]);
    for (const n of ["ravencoinRegtest", "ravencoinTestnet", "evrmoreRegtest", "evrmoreTestnet"])
      assert.strictEqual(lib.address.fromOutputScript(ps, lib.networks[n]), v.addresses.regtest, n);
  }
});

test("asset locks: canonical on both chains, EvrLight's padded form on request", () => {
  for (const v of evrlight) {
    const asset = { name: "GOLD", amount: 500000000 };
    const rvn = lib.address.toOutputScript(v.addresses.regtest, lib.networks.ravencoinRegtest, asset);
    assert.strictEqual(rvn.toString("hex"), v.asset_locks.rvn);
    const evr = lib.address.toOutputScript(v.addresses.regtest, lib.networks.evrmoreRegtest, asset);
    // c0 11 "evrt"... is canonical; upstream writes c0 12 13 "evrt"...
    const canon = v.asset_locks.evr, pad = canon.replace("c011657672", "c01213657672");
    assert.strictEqual(evr.toString("hex"), canon);
    const net = Object.assign({}, lib.networks.evrmoreRegtest, { assetPad: true });
    assert.strictEqual(lib.address.toOutputScript(v.addresses.regtest, net, asset).toString("hex"), pad);
  }
});

test("Ravencoin key and address versions", () => {
  const priv = Buffer.from(vectors.private_keys.recipient, "hex");
  const ECPair = chains.ecpair();
  const kp = ECPair.fromPrivateKey(priv, { network: lib.networks.ravencoin });
  const addr = lib.payments.p2pkh({ pubkey: Buffer.from(kp.publicKey), network: lib.networks.ravencoin }).address;
  assert.match(addr, /^R/);
  assert.match(kp.toWIF(), /^[KL]/);
  const t = lib.payments.p2pkh({ pubkey: Buffer.from(kp.publicKey), network: lib.networks.ravencoinRegtest }).address;
  assert.match(t, /^[mn]/);
});
