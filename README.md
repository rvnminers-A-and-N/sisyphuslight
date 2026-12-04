# RvnLight

RvnLight swaps Bitcoin Lightning payments for RVN or Ravencoin assets with no trusted party. It is Hans Schmidt's
EvrLight carried over to Ravencoin, and it runs on Evrmore too: one seller,
one swapservice and one buyer page serve both chains. The seller and buyer come from EvrLight (MIT, imported
unchanged in the first commit) and are credited in `seller/` and `buyer/`.

## How a swap works

A swap is a reverse submarine swap.

1. A seller publishes an offer on Nostr through a swapservice.
2. The buyer picks a secret and builds an HTLC whose hash is that secret's hash (core calls this the `evrlight`
   template; `decodehtlc` recognises it).
3. The buyer pays a Lightning hold invoice locked to the same hash.
4. Once the payment is held, the seller funds the HTLC on chain.
5. The buyer sweeps the HTLC, which reveals the secret. The secret settles the Lightning payments.
6. If the buyer never sweeps, the seller takes the coins back after the timelock, and the payments are cancelled.

Each chain uses its own Nostr kinds: Ravencoin is ten above Evrmore's. Every message also names its chain and
network, so an offer can't be taken on the wrong chain. See `lib/chains.js`.

## Parts

| Part | What it is |
|---|---|
| `seller/` | EvrLight's seller (Node and LND). Adds `chain=ravencoin`, `network=regtest`, and `rpc_url` for your own node. |
| `swapservice/` | Pairs sellers, publishes their offers and runs each deal. It is written from the protocol, since EvrLight's swapservice is not published. |
| `web/` | The buyer page. Build it with `npm run build:web` and serve it with `node web/server.js`, which also proxies the page's seven RPC calls to your node. Open it at `/?chain=ravencoin`. |
| `lib/` | Shared by all parts: the transaction library (Ravencoin networks, canonical asset scripts), the chain table, NIP-44, LND REST and node RPC. |
| `test/` | A relay, an LND stand-in, a headless buyer, Docker LND, and the whole-swap runner. |

The node needs `-addressindex` (and `-assetindex` for assets). A Ravencoin node needs assets_v2 to send assets to
script hash addresses. There is no public Ravencoin RPC proxy like `evr-rpc-*.evrmorecoin.org`, so point
`rpc_url` (seller and swapservice) and `web/server.js` at a node you run.

## Tests

```
npm install
npm test                                                         # library against the HTLC vectors
node test/regtest-swap.js ravencoin coin sweep                   # a whole swap on regtest
node test/regtest-swap.js <ravencoin|evrmore> <coin|asset> <sweep|refund|tamper|mismatch|page>
LND=docker node test/regtest-swap.js ravencoin asset page        # real LND and bitcoind in Docker
```

The endings:

- `sweep`: the buyer gets the purchase.
- `refund`: the buyer never sweeps, and the seller refunds after the timelock.
- `tamper`: the swapservice alters the PSBT, and the seller refuses to sign.
- `mismatch`: a take for the other chain is refused.
- `page`: the real buyer page runs in headless Chromium.

Regtest only. The node runs with `-connect=0` and nothing listens beyond 127.0.0.1. `RAVEND` and `EVRMORED` set
the node binaries.

## Differences from EvrLight

- **Asset transfer scripts.** These are written in the canonical form `c0 11 "rvnt"/"evrt" ...`. EvrLight's
  library writes a stray byte (`c0 12 13 ...`) that today's nodes accept only through a parser fallback, and a
  node with assets_v2 refuses it. `assetPad: true` on a network object restores EvrLight's bytes.
- **`toOutputScript`.** It keeps the network, so Ravencoin and Evrmore addresses map to their own asset markers.
- **The LND client.** It pins LND's TLS certificate (`lnd_tls_cert`) rather than trusting any certificate.
