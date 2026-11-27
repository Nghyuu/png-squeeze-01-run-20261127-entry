# PNG Squeeze — smallest lossless PNGs

[![bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Nghyuu/png-squeeze-01-run-20261127-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Nghyuu/png-squeeze-01-run-20261127-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG re-compressor for 1280x720 RGBA screenshots. `main.ts` (Node 22,
builtins only, fully deterministic) decodes each screenshot with its own PNG
decoder, picks the cheapest exact representation per image — palette (by count
or by luminance), grey, grey+alpha, RGB or RGBA, with a tRNS key when a single
transparent value covers all non-opaque pixels — then screens several
whole-image filter choices (fixed filters, per-row minimum-sum, per-row
minimum-entropy, per-row fewest-distinct-pairs, and per-row brute force by
deflate) with zlib level 9 (memLevel 8 and 9, plus a Z_FILTERED retry on the
best streams) and keeps the smallest file.

Practice score: **705,659** (house baseline 420,399), all 8 instances answered,
~22 s for the set — well inside the 60 s wall.
