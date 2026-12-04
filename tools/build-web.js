#!/usr/bin/env node
// build-web.js: makes web/ from EvrLight's buyer page, for both chains and without third-party CDNs.
//
//  - web/vendor/: buffer and noble-secp256k1 bundled locally (upstream loads them from bundle.run), with the
//    same global names.
//  - web/evrmorejs-lib.js: lib/evrmorejs-lib.js (Ravencoin networks, canonical asset scripts).
//  - web/index.html: buyer/index.html with the chain as a setting. ?chain=ravencoin|evrmore (default evrmore)
//    picks the networks, Nostr kinds, ticker and texts; ?rpc=<base> points the page at a node RPC proxy
//    (web/server.js serves one at /rpc/); network may be regtest as well as testnet and mainnet.
// Every replacement must match exactly as often as expected, so a changed upstream page fails here, loudly.
"use strict";
const fs = require("fs");
const path = require("path");
const esbuild = require("esbuild");

const root = path.join(__dirname, "..");
const out = path.join(root, "web");
fs.mkdirSync(path.join(out, "vendor"), { recursive: true });

async function vendor() {
  const bundles = { buffer: "buffer", "noble-secp256k1": "nobleSecp256k1" };
  for (const [mod, global] of Object.entries(bundles)) {
    await esbuild.build({
      stdin: { contents: `module.exports = require(${JSON.stringify(mod)});`, resolveDir: root },
      bundle: true,
      format: "iife",
      globalName: global,
      platform: "browser",
      define: { global: "globalThis", "process.env.NODE_DEBUG": "false" },
      outfile: path.join(out, "vendor", mod + ".js"),
      logLevel: "warning",
    });
  }
}

function patchPage() {
  let s = fs.readFileSync(path.join(root, "buyer", "index.html"), "utf8");
  const rep = (a, b, n = 1) => {
    const c = s.split(a).length - 1;
    if (c !== n) throw new Error(`expected ${n} of ${JSON.stringify(a.slice(0, 80))}, found ${c}`);
    s = s.split(a).join(b);
  };
  rep('<script src="https://bundle.run/buffer@6.0.3"></script>', '<script src="vendor/buffer.js"></script>');
  rep('<script src="https://bundle.run/noble-secp256k1@1.2.14"></script>', '<script src="vendor/noble-secp256k1.js"></script>');
  // upstream loads browserify-cipher (NIP-04 days) but no longer calls it
  rep('<script src="https://bundle.run/browserify-cipher@1.0.1"></script>', "");
  rep('<script src="evrmorejs-lib.js"></script>', '<script src="evrmorejs-lib.js"></script>\n    <script src="chains.js"></script>');

  // header texts follow the chain
  rep("<h2>Bitcoin Lightning to Evrmore On-Chain Swap Service</h2>", '<h2>Bitcoin Lightning to <span class="chain-name">Evrmore</span> On-Chain Swap Service</h2>');
  rep("<p>Pay L-sats on Bitcoin Lightning Network to receive EVR or Evrmore assets on the Evrmore base layer</p>",
    '<p>Pay L-sats on Bitcoin Lightning Network to receive <span class="chain-ticker">EVR</span> or <span class="chain-name">Evrmore</span> assets on the <span class="chain-name">Evrmore</span> base layer</p>');
  rep('placeholder="EVR or asset name"', 'placeholder="coin or asset name"');

  // regtest in the settings dialog
  rep('<option value="mainnet">mainnet</option>', '<option value="mainnet">mainnet</option>\\n                <option value="regtest">regtest</option>');

  // the chain table, from the URL
  rep("async function startSwapService(config) {\n", `async function startSwapService(config) {
    var CHAIN = rvnlightChains.resolve(evrmorejs, new URLSearchParams(location.search).get("chain") || "evrmore", config.network);
    var TICKER = CHAIN.ticker, CHAIN_NAME = CHAIN.name;
    document.querySelectorAll(".chain-name").forEach(function(e) { e.textContent = CHAIN_NAME; });
    document.querySelectorAll(".chain-ticker").forEach(function(e) { e.textContent = TICKER; });
`);
  rep('var network = evrmorejs.networks[config.network === "testnet" ? "evrmoreTestnet" : "evrmore"];', "var network = CHAIN.lib;");
  rep('var evrRpcBase = "https://evr-rpc-" + evrRpcPrefix + ".evrmorecoin.org";',
    'var evrRpcBase = new URLSearchParams(location.search).get("rpc") || (CHAIN.chain === "evrmore" && config.network !== "regtest" ? "https://evr-rpc-" + evrRpcPrefix + ".evrmorecoin.org" : location.origin);');
  rep('var offerKind = config.network === "testnet" ? 10042 : 10043;', "var offerKind = CHAIN.kinds.offer;");
  rep('var dmKind = config.network === "testnet" ? 4044 : 4045;', "var dmKind = CHAIN.kinds.dm;");
  rep('var statusKind = config.network === "testnet" ? 30042 : 30043;', "var statusKind = CHAIN.kinds.status;");
  rep('var priceSuggestionKind = config.network === "testnet" ? 10044 : 10045;', "var priceSuggestionKind = CHAIN.kinds.priceSuggestion;");

  // offers on Ravencoin carry a "chain" key; EvrLight's Evrmore offers don't
  rep("if (Object.keys(parsedEvent).length !== 13) return;", 'if (Object.keys(parsedEvent).length - (CHAIN.chain !== "evrmore" ? 1 : 0) !== 13) return;\n                if (CHAIN.chain !== "evrmore" && parsedEvent.chain !== CHAIN.chain) return;');
  rep("if (Object.keys(parsedEvent).length !== 10) return;", 'if (Object.keys(parsedEvent).length - (CHAIN.chain !== "evrmore" ? 1 : 0) !== 10) return;\n                if (CHAIN.chain !== "evrmore" && parsedEvent.chain !== CHAIN.chain) return;');
  rep('message["buyer_protocol_version"] = BUYER_PROTOCOL_VERSION;', 'message["buyer_protocol_version"] = BUYER_PROTOCOL_VERSION;\n                    if (CHAIN.chain !== "evrmore") message["chain"] = CHAIN.chain;');

  // ticker and chain name in the texts
  rep(': "EVR"}', ": TICKER}", 2);
  rep('})} EVR', "})} ${TICKER}", s.split("})} EVR").length - 1);
  rep('.toFixed(8)} EVR<', ".toFixed(8)} ${TICKER}<");
  rep("purchased assets and/or EVR<", "purchased assets and/or ${TICKER}<");
  rep("receive this much EVR,", "receive this much ${TICKER},");
  rep('+ " EVR";', '+ " " + TICKER;');
  rep('if (coin === "EVR") return !isAssetOffer;', "if (coin === TICKER) return !isAssetOffer;");
  rep('|| "EVR") : "";', "|| TICKER) : \"\";");
  rep("(EVR, or a valid Evrmore asset name)", '(" + TICKER + ", or a valid " + CHAIN_NAME + " asset name)');
  rep("Please enter a valid Evrmore address (starts with E/e on mainnet, or m/n/2 on testnet)", 'Please enter a valid " + CHAIN_NAME + " ' + "address");
  rep("on the Evrmore blockchain", "on the ${CHAIN_NAME} blockchain", 3);
  rep("The Evrmore address shown", 'The " + CHAIN_NAME + " address shown');
  rep("Evrmore address where you want", "${CHAIN_NAME} address where you want");
  rep("Evrmore mining fee", "${CHAIN_NAME} mining fee");
  rep("what you will receive on Evrmore", "what you will receive on ${CHAIN_NAME}", 2);
  // the explorer link exists for Evrmore main and test only
  rep("https://evr-rpc-${evrRpcPrefix}.evrmorecoin.org/explorer/#/tx/${confirmedTxid}",
    '${CHAIN.chain === "evrmore" && config.network !== "regtest" ? "https://evr-rpc-" + evrRpcPrefix + ".evrmorecoin.org/explorer/#/tx/" + confirmedTxid : "#"}');
  fs.writeFileSync(path.join(out, "index.html"), "<!-- RvnLight: built by tools/build-web.js from EvrLight_buyer/index.html -->\n" + s);
}

function copyAssets() {
  for (const f of ["ecpair.js", "nip44-deps.js", "bolt11.js", "qrcode.js", "LICENSE"]) fs.copyFileSync(path.join(root, "buyer", f), path.join(out, f));
  fs.copyFileSync(path.join(root, "lib", "evrmorejs-lib.js"), path.join(out, "evrmorejs-lib.js"));
  // lib/chains.js sets the global rvnlightChains in a browser
  fs.copyFileSync(path.join(root, "lib", "chains.js"), path.join(out, "chains.js"));
}

(async () => {
  await vendor();
  copyAssets();
  patchPage();
  console.log("web/ built");
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
