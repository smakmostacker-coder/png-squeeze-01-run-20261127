# PNG squeeze — Squeeze screenshots into the smallest PNG

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/smakmostacker-coder/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/smakmostacker-coder/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Entry for the [make.fun bounty **png-squeeze-01-run-20261127**](https://make.fun/bounty/png-squeeze-01-run-20261127):
one program (`main.ts`, Node 22, standard library only) that rewrites each
1280×720 RGBA screenshot as the smallest lossless PNG it can.

## How it works

- **Decode** the stored input PNG (colour type 6, unfiltered rows) to RGBA.
- **Pick the colour form** per image: palette (≤ 256 colours, transparent
  entries first, short tRNS) when it fits, grey / grey+alpha when every
  pixel is grey, otherwise RGB / RGBA — including the single-transparent-key
  tRNS form when the image is opaque except for one fully transparent value.
- **Pick the filters** per image: fixed None, minimum-sum-of-absolute-values
  and fewest-distinct-byte-pairs per-row choices, each weighed by a real
  deflate run, smallest wins.
- **Compress** the filtered stream with a purpose-built optimal-parsing
  DEFLATE encoder (hash-chain longest matches, shortest-path parse, dynamic
  Huffman with block splitting) — the same class of compressor as zopfli,
  written here from scratch in plain JavaScript, deterministic, and fast
  enough to stay inside the 60-second wall for the whole set of 8.
- **Verify** locally with the kit: `node <kit>/cli/makefun.mjs grade-local
  --kit <kit> --bot . --driver process`.

Local run on the practice set:

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
