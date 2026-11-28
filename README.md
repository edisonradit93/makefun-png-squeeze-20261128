# makefun-png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/edisonradit93/makefun-png-squeeze-20261128/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/edisonradit93/makefun-png-squeeze-20261128/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Deterministic, zero-dependency, lossless PNG optimizer for Node 22+ built for `png-squeeze-01-run-20261127`.

## Approach

- **Exact colour-type reduction:** Automatically selects the tightest lossless PNG representation (Type 0 Grayscale, Type 4 Grayscale+Alpha, Type 3 Indexed Palette up to 256 RGBA colours with frequency and luminance orderings + trimmed `tRNS`, Type 2 RGB with optional single-colour `tRNS`, or Type 6 RGBA), preserving exact `(R, G, B, A)` values including RGB of fully transparent pixels.
- **Multi-strategy scanline filtering:** Evaluates fixed filters (`None`, `Sub`, `Up`, `Avg`, `Paeth`) alongside adaptive per-row heuristics (`minsum`, Shannon `entropy`, and distinct `bigrams`).
- **Deterministic two-stage zlib search:** Screens candidates at `level: 5` across `Z_DEFAULT_STRATEGY` and `Z_RLE`, then refines the top candidates at `level: 9, memLevel: 9` across `Z_DEFAULT_STRATEGY`, `Z_FILTERED`, and `Z_RLE`, emitting a single `IDAT` chunk with zero ancillary chunks.

## Usage

```bash
node main.ts
```

Reads `/input/<id>/image.png` (or `MAKEFUN_INPUT_DIR`) and writes `/output/<id>/image.png` (or `MAKEFUN_OUTPUT_DIR`).
