# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/fynix39/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/fynix39/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Lossless PNG re-encoder for the [png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty: it reads 8 screenshots (1280×720 RGBA) from `/input/<id>/image.png` and writes each one back as the smallest PNG it can, in `/output/<id>/image.png`, deterministically and inside the 60-second wall.

## How it works

- **Decode** — parses PNG chunks (verifying CRCs), inflates the IDAT stream with Node's zlib, and un-filters rows back to exact RGBA, including the colour of fully transparent pixels.
- **Colour-type reduction** — per image it picks the cheapest exact form: a palette (≤256 colours, ordered by frequency or by luminance) with a short tRNS, grey (type 0) when R=G=B, grey+alpha (type 4), RGB (type 2), or RGBA (type 6); a single transparent colour is keyed with tRNS instead of keeping an alpha channel.
- **Filter choice** — for each candidate form it tries fixed None, fixed Paeth, and a per-row fewest-distinct-pairs choice, screening each with zlib at level 6 and keeping the smallest.
- **Deflate** — a from-scratch optimal-parse compressor ("zopfli-lite"): it finds the longest match at every position with a smallest-distance frontier (for each match length, the closest distance that achieves it), then runs a shortest-path parse against iterative Huffman costs, emitting dynamic Huffman blocks (fixed Huffman when that is smaller). Block boundaries are chosen by an adaptive split: the greedy token stream is grouped into ~32 KiB units and the boundaries minimising estimated total bits (data bits from merged frequencies plus a per-block header estimate) are selected. The parse tries only the critical lengths (frontier lengths and length-symbol bases, both run endpoints) — the cost is piecewise-constant in length, so this keeps the parse near-optimal at a fraction of the time. No clock, no randomness, no environment input — the same input always produces the same bytes.

## Run it

```sh
node main.ts
```

With custom directories (as the local grader does):

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Requires Node 22 (TypeScript types are stripped natively; the file uses erasable syntax only) and nothing else — Node's standard library only, no network, no dependencies.

## Results (practice set)

| instance | theme | bytes | scale bytes | points |
|----------|-------|------:|------------:|-------:|
| i001 | flat | 11,063 | 13,547 | 789 |
| i002 | rich | 46,668 | 55,063 | 768 |
| i003 | alpha | 96,253 | 107,892 | 739 |
| i004 | grey | 100,555 | 110,521 | 727 |
| i005 | flat | 14,682 | 18,669 | 809 |
| i006 | rich | 166,498 | 185,295 | 734 |
| i007 | alpha | 55,360 | 64,285 | 759 |
| i008 | grey | 22,346 | 26,807 | 778 |

Practice score **762,837** (house baseline fixed-paeth: 420,399), all 8 instances exact, byte-identical across repeated runs, ~38 s on a single CPU. A fresh set drawn from the kit generator with a different seed scores 777,788, so the techniques generalise rather than overfitting the practice set.

---

<sub>Entered on [make.fun](https://make.fun/?ref=jvcw07av&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
