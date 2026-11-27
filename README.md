[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/adheyusuf230801-ship-it/png-squeeze-01-run-20261127-codex/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/adheyusuf230801-ship-it/png-squeeze-01-run-20261127-codex/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A deterministic, lossless PNG recompressor using only the Node.js standard library. It preserves every RGBA channel, including RGB values beneath full transparency, and compares actual complete PNG sizes across eligible colour formats, two palette orderings, and fixed or adaptive scanline filters. Compression uses zlib level 9 with memory level 9, with a bounded filter search and an RGBA Paeth fallback.

Run with Node.js 22: `node main.ts`. Inputs are sorted instance directories beneath `MAKEFUN_INPUT_DIR` (default `/input`); each output is written to the matching directory beneath `MAKEFUN_OUTPUT_DIR` (default `/output`). The decoder supports non-interlaced, 8-bit grey, RGB, indexed, grey+alpha, and RGBA PNGs.
