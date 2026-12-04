#!/usr/bin/env python3
"""patch-lib.py upstream-evrmorejs-lib.js out.js: one library for both chains.

The upstream bundle (EvrLight_buyer/evrmorejs-lib.js) knows only the Evrmore networks and writes the asset marker
"evr" in seven places. This adds the Ravencoin networks, takes the marker from the network (network.assetMarker),
and passes the network through address.toOutputScript, which upstream drops. Upstream's transfer scripts carry a
stray 0x13 byte before the marker (c0 12 13 "evrt" ... instead of c0 11 "evrt" ...); both nodes accept it only
through the OP_PUSHDATA1 fallback in their asset script parser, and a node with assets_v2 refuses it
(bad-asset-v2-envelope). Every network here writes the canonical form; a network object with assetPad: true writes
upstream's bytes, for a swapservice that has to match an unmodified EvrLight seller."""
import re, sys

src = open(sys.argv[1]).read()
n_sites = 0


def sub(old, new, count=1):
    global src
    assert src.count(old) == count, (old[:60], src.count(old))
    src = src.replace(old, new)


# 1. Networks
sub('exports.evrmoreRegtest = exports.evrmoreTestnet = exports.evrmore = exports.testnet',
    'exports.ravencoinRegtest = exports.ravencoinTestnet = exports.ravencoin = exports.evrmoreRegtest = exports.evrmoreTestnet = exports.evrmore = exports.testnet')
for name in ('evrmore', 'evrmoreTestnet', 'evrmoreRegtest'):
    sub(f'      exports.{name} = {{\n',
        f'      exports.{name} = {{\n        assetMarker: "evr",\n')
rvn = '''      exports.ravencoin = {
        assetMarker: "rvn",
        messagePrefix: "\\x16Raven Signed Message:\\n",
        bech32: "",
        bip32: { public: 76067358, private: 76066276 },
        pubKeyHash: 60,
        scriptHash: 122,
        wif: 128
      };
      exports.ravencoinTestnet = {
        assetMarker: "rvn",
        messagePrefix: "\\x16Raven Signed Message:\\n",
        bech32: "",
        bip32: { public: 70617039, private: 70615956 },
        pubKeyHash: 111,
        scriptHash: 196,
        wif: 239
      };
      exports.ravencoinRegtest = {
        assetMarker: "rvn",
        messagePrefix: "\\x16Raven Signed Message:\\n",
        bech32: "",
        bip32: { public: 70617039, private: 70615956 },
        pubKeyHash: 111,
        scriptHash: 196,
        wif: 239
      };
'''
i = src.index('      exports.evrmoreRegtest = {')
j = src.index('      };\n', i) + len('      };\n')
src = src[:j] + rvn + src[j:]

# 2. The marker, from the network
helper = '''  // RvnLight: the transfer payload head for a network, "<marker>t" (see tools/patch-lib.py)
  var __assetHead = (net) => {
    const n = net || {};
    const m = Buffer.from((n.assetMarker || "evr") + "t", "utf8");
    return n.assetMarker && !n.assetPad ? m : Buffer.concat([Buffer.from([19]), m]);
  };
'''
k = src.index('  // node_modules/evrmorejs-lib/src/networks.js')
src = src[:k] + helper + src[k:]
pat = re.compile(r'( *)Buffer\.from\(\[19\]\),\n *Buffer\.from\("65767274", "hex"\),')
sites = [m.start() for m in pat.finditer(src)]
assert len(sites) == 7, len(sites)
# The last one is Transaction.createAssetScript, which has no network (and EvrLight doesn't call it)
out, last = [], 0
for idx, m in enumerate(pat.finditer(src)):
    out.append(src[last:m.start()])
    net = 'undefined' if idx == 6 else 'o.network'
    out.append(f'{m.group(1)}__assetHead({net}),')
    last = m.end()
out.append(src[last:])
src = ''.join(out)
# p2pkh input with an asset: the marker as single bytes
sub('''              Buffer.from([19]),
              Buffer.from([101]),
              Buffer.from([118]),
              Buffer.from([114]),
              Buffer.from([116]),''', '''              ...Array.from(__assetHead(o.network)).map((b) => Buffer.from([b])),''')

# 3. toOutputScript keeps the network
sub('return payments.p2pkh({ hash: decodeBase58.hash, asset }).output;', 'return payments.p2pkh({ hash: decodeBase58.hash, asset, network }).output;')
sub('return payments.p2sh({ hash: decodeBase58.hash, asset }).output;', 'return payments.p2sh({ hash: decodeBase58.hash, asset, network }).output;')

hdr = '/* RvnLight build of evrmorejs-lib (MIT), from EvrLight_buyer/evrmorejs-lib.js by tools/patch-lib.py: Ravencoin networks,\n   asset marker from the network. Node: require() it; browser: the global evrmorejs. */\n'
src = hdr + src + '\nif (typeof module !== "undefined" && module.exports) module.exports = evrmorejs;\n'
open(sys.argv[2], 'w').write(src)
print('ok')
