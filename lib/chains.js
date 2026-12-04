// RvnLight: everything that differs between Ravencoin and Evrmore, in one table. Shared by the seller, the
// swapservice and the buyer page (in the browser it is the global rvnlightChains).
//
// Evrmore keeps EvrLight's values (kinds, relay, RPC proxy), so chain=evrmore talks to EvrLight's live services.
// Ravencoin gets its own Nostr kinds, ten above Evrmore's, so an offer can never be taken on the wrong chain;
// every message also names its chain and network. There is no public Ravencoin RPC proxy: rpc_url must point at
// the operator's own node (with -addressindex).
(function (root) {
  "use strict";

  const CHAINS = {
    evrmore: {
      name: "Evrmore",
      app: "EvrLight",
      ticker: "EVR",
      networks: { mainnet: "evrmore", testnet: "evrmoreTestnet", regtest: "evrmoreRegtest" },
      kinds: {
        offer: [10042, 10043],
        dm: [4044, 4045],
        priceSuggestion: [10044, 10045],
        coordinatorAd: [10046, 10047],
        status: [30042, 30043],
        rpc: [20044, 20045],
      },
      relay: "wss://nostr4evr.evrmorecoin.org",
      rpcUrl: (network) => (network === "regtest" ? "" : `https://evr-rpc-${network}.evrmorecoin.org`),
      explorerTx: (network, txid) => (network === "regtest" ? "" : `https://evr-rpc-${network}.evrmorecoin.org/explorer/#/tx/${txid}`),
    },
    ravencoin: {
      name: "Ravencoin",
      app: "RvnLight",
      ticker: "RVN",
      networks: { mainnet: "ravencoin", testnet: "ravencoinTestnet", regtest: "ravencoinRegtest" },
      kinds: {
        offer: [10052, 10053],
        dm: [4054, 4055],
        priceSuggestion: [10054, 10055],
        coordinatorAd: [10056, 10057],
        status: [30052, 30053],
        rpc: [20054, 20055],
      },
      relay: "",
      rpcUrl: () => "",
      explorerTx: () => "",
    },
  };

  const NETWORKS = ["mainnet", "testnet", "regtest"];

  /** The settings for one chain and network: lib network object, kinds, names. Throws on an unknown pair. */
  function resolve(lib, chain, network) {
    const c = CHAINS[chain || "evrmore"];
    if (!c) throw new Error(`unknown chain "${chain}" (evrmore or ravencoin)`);
    if (!NETWORKS.includes(network)) throw new Error(`unknown network "${network}" (mainnet, testnet or regtest)`);
    const i = network === "mainnet" ? 1 : 0; // regtest uses the testnet kinds
    const kinds = {};
    for (const k of Object.keys(c.kinds)) kinds[k] = c.kinds[k][i];
    return {
      chain: chain || "evrmore",
      network,
      name: c.name,
      app: c.app,
      ticker: c.ticker,
      lib: lib ? lib.networks[c.networks[network]] : undefined,
      kinds,
      relay: c.relay,
      rpcUrl: c.rpcUrl(network),
      explorerTx: (txid) => c.explorerTx(network, txid),
    };
  }

  /** EvrLight's HTLC (core's "evrlight" template), byte for byte as EvrLight_seller's generateHtlc builds it. */
  function htlcScript(lib, serverPubkey, userPubkey, pmthash, timelock) {
    const num = (n) => Buffer.from(lib.script.number.encode(n)).toString("hex");
    return lib.script.fromASM(
      `OP_SIZE ${num(32)} OP_EQUALVERIFY OP_SHA256 ${pmthash} OP_EQUAL OP_IF ${userPubkey} OP_ELSE ${num(timelock)} ` +
        `OP_CHECKLOCKTIMEVERIFY OP_DROP ${serverPubkey} OP_ENDIF OP_CHECKSIG`
    );
  }

  /** ECPair (Node only; the browser page loads ecpair.js itself). */
  function ecpair() {
    return require("./ecpair.js");
  }

  const api = { CHAINS, NETWORKS, resolve, htlcScript, ecpair };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.rvnlightChains = api;
})(this);
