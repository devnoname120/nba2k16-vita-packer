# NBA 2K16 PS Vita Data Packer

A web page that turns your own NBA 2K16 iOS IPA into the `nba2k16.psarc` file the PS Vita port
reads. Everything runs in your browser:
nothing is uploaded, and this repository contains no game files.

You need NBA 2K16 **v1.06** (`com.2ksports.nba2k16`, build 1.0.64923), decrypted and unmodified. Other files are
rejected with a reason. It works in current Chrome, Edge, Firefox and Safari and takes about ten seconds.

Copy the result to `ux0:data/nba2k16/nba2k16.psarc`.

Use version 02.00 or later of the port. The page also explains how to install mods, and converts rosters made for the
Android version (`roster.js`). Early builds can't run the game from an archive, whatever its name.

The console also needs:

- [`kubridge.skprx`](https://github.com/bythos14/kubridge/releases/tag/v0.3.1_hotfix),
  [`ttbr_remap.skprx`](https://github.com/devnoname120/ttbr_remap/releases/latest) and
  [`CapUnlocker.skprx`](https://github.com/GrapheneCt/CapUnlocker/releases/tag/v1.4) in `ur0:tai/`, each listed once under `*KERNEL` in `ur0:tai/config.txt`
- the shader compiler, `ur0:data/libshacccg.suprx`

## What it changes

| | Before | After |
|---|---|---|
| `Assets.car` (game data) | 3,422 MB | 1,650 MB |
| `NBA 2K16` (executable) | 62 MB | 20 MB |
| Icons, launch images, signature | 3.4 MB | removed |
| **Total** | **3,488 MB** | **1,670 MB** |

- **Game data:** `Assets.car` holds the whole game data twice, first for 32-bit devices, then for 64-bit ones. The
  32-bit game looks for the first package marked 32-bit and only reads inside it, so the file is cut right after it.
- **Executable:** only the ARMv7 code is kept, unmodified, because the port patches it by exact offset.
- **Other files:** the game and the loader never opened them in the port's recorded console runs.

The remaining data is kept as is. Compressing it would only save about 5% more and make the Vita unpack data while
playing. The archive is a PSARC 1.4 with uncompressed 64 KiB blocks.

## Development

There is no build step: `index.html` and `app.js` are the page, `worker.js` runs the job, `packer.js` does the
work, and `roster.js` converts Android rosters. The IPA is read in slices and the archive is written front to back, so memory use stays low.

```sh
npm start                                        # http://127.0.0.1:8016
npm test                                         # made-up IPAs, no game files needed
```

With a real IPA:

```sh
npm run build -- GAME.ipa nba2k16.psarc          # the same code from the command line
npm run test:port -- GAME.ipa ../mach-o-vita     # same bytes as the port's own tools, readable by its loader
npm install && npx playwright install
npm run test:browser -- GAME.ipa                 # the page in Chromium, Firefox and WebKit
```
