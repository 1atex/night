# Rendering work and engine performance

## Measured shell change, 2026-11-14

The sidebar previously traversed all tabs for each folder and rewrote unchanged text and attributes on every render. It now builds a parent/children layout once, preserves DOM nodes and updates only affected rows for tab attribute events. Structural changes still reconcile the tree. This reduces browser-main-thread work while pages are loading and keeps focus and row identity stable.

The local Linux headless test uses the same pinned Gecko 160 runtime, 100 restored tabs (99 sleeping), 20 folders, seven rounds of 20 full renders, and a burst of 100 identical tab-attribute notifications. Raw [before](performance/2026-11-14/before.json) and [after](performance/2026-11-14/after.json) reports are included.

| Measurement | Before | After |
| --- | ---: | ---: |
| Median full sidebar render | 3.17 ms | 0.48 ms |
| DOM mutations across 140 unchanged renders | 123,340 | 0 |
| DOM mutations for the single-tab event burst | 881 | 0 |
| Unrelated row text node preserved | No | Yes |
| Synthetic page JS median | 33 ms | 28 ms |
| Synthetic style/layout median | 63.5 ms | 59.5 ms |

The deterministic result is removal of unnecessary DOM work. Timings vary: an earlier baseline render median was 1.82 ms, and the event burst's frame-wait latency did not improve. The content timings do **not** establish faster JavaScript or CSS: Gecko/SpiderMonkey binaries are unchanged, runs are sequential on a shared machine, and this is not a real-site, GPU or Windows-user measurement. No engine speedup is claimed.

## Reproduce and guard regressions

```sh
python tests/native/rendering.py --binary /path/to/NightBrowser.exe --app-ini /path/to/browser/application.ini --output test-artifacts --optimized
```

Omit `--optimized` for an old build. The test also loads 1,200 local HTML cards, records navigation phases, sorts JS objects and alternates CSS followed by layout reads. Its assertions guard DOM churn and node preservation rather than a noisy milliseconds budget. The Windows preview workflow publishes `rendering.json` for every build.

## Engine optimization work

Page-level improvements require a reproducible slow path and a separately compiled engine candidate. Changing the branding or memory reserve does not change the parser or JIT. The next comparison should use matched Windows profiles/extensions and pinned workloads for Gmail, YouTube and ChatGPT alongside Speedometer, with warm/cold runs separated.

Capture profiles through the Gecko profiler (`about:profiling`) and separate main-thread script, GC/CC, style recalculation, layout, painting/compositing and network wait. Compare responsiveness and time to usable page along with process-tree memory; unloading a tab can reduce memory while adding a reload delay. Keep Fission, the sandbox and hardware acceleration enabled during baseline measurements.

Only then change the identified engine path, compile both variants with comparable optimization/PGO settings, and run correctness plus representative regressions. This release adds the baseline and removes shell overhead; it does not ship an unmeasured SpiderMonkey/HTML/CSS parser patch.

## Request retention and home lifecycle — 2026-11-15

`tests/native/shell_memory.py` compares the unchanged 0.10 baseline (`be5e373`) with the 0.11 implementation on the same pinned Gecko 160 Linux runtime. It allocates 50 distinct 64 KiB request bodies, measures five rounds after collection and compares ten 1 MiB responses per round. Forced collection is confined to this measurement fixture; product code never forces GC or trims process working sets.

| Metric | Before | After |
| --- | ---: | ---: |
| Median additional parent heap allocated while retaining history | 13,114,864 bytes | 798,720 bytes |
| Retained request count in this large-body fixture | 50 | 3 |
| Retained text budget (conservative two bytes per character) | 6,557,860 bytes | 393,474 bytes |
| Median comparison time per response | 15.01 ms | 3.90 ms |

Raw rounds: [before](measurements/2026-11-15-shell-before.json), [after](measurements/2026-11-15-shell-after.json). This is a deliberately heavy request-history workload, not a claim that Gmail, YouTube or the entire Windows browser now consumes 94% less RAM. The heap delta includes allocator/runtime activity and is not Task Manager's process-group total.

History now has both a 50-entry limit and a 512 KiB conservative retained-text budget. Oldest records are evicted first. Up to eight actively intercepted requests remain protected separately so reducing history cannot lose a suspended channel; the current editor/previous response are also separate. The limit is stated in the workbench UI. Completed held requests no longer keep evicted records in the channel lookup map.

Response comparison scans the common prefix without creating per-line arrays. Replays decode incoming UTF-8 incrementally instead of retaining chunks and allocating another full response byte buffer. The request selector reuses existing DOM options, and its stylesheet is attached only while the tool is open. Closed tab rows and the workspace's last-tab references are released immediately rather than waiting for a rendering frame. Home widgets unsubscribe when hidden; the clock stops when hidden or disabled; completed suggestion contexts are released.

Gecko's JIT, site isolation, sandbox and GPU rendering have not been weakened. Changing CSS colours or minifying source is not presented as a web-engine memory optimisation. The existing real Windows minimized-memory and rendering workloads remain in CI to catch regressions outside this synthetic measurement.

## YouTube memory investigation — 2026-11-15

The user screenshots show **1471.8 MB for the entire Zen group**, with **288.0 MB** in the process labelled with the video's title, and **990.0 MB for the Night group**, with **277.9 MB** in the YouTube-labelled process. Those are different workloads/profile states, not a controlled benchmark. Anonymous child processes cannot be classified from these screenshots. The labelled process is also not the full cost of playback: decoding, audio and graphics can live in other processes.

YouTube retains application objects, DOM, thumbnail images, comments and recommendations, compressed media segments and decoded frames. One 1920×1080 8-bit YUV420 frame is about 3 MiB; a 3840×2160 frame is about 12 MiB before implementation-dependent alignment/copies. Several reference/queued frames can coexist. These arithmetic examples do not identify how much of this user's measured memory belongs to frames.

The pinned Gecko source initializes Media Source eviction thresholds to **150 MiB for video and 20 MiB for audio** in [`TrackBuffersManager.cpp`](https://hg.mozilla.org/releases/mozilla-release/file/d84e7a6936554efe26097d9d9b24a0e11330e630/dom/media/mediasource/TrackBuffersManager.cpp). These are eviction thresholds, not upfront reservations, whole-tab limits, or guaranteed savings. Lower values can evict useful media and affect seeking/buffering; no global reduction is shipped without a playback regression test. `media.memory_cache_max_size` controls a different media-cache path and is not a reliable YouTube MSE memory knob.

A fresh-profile Linux headless attempt to open a public YouTube video failed with `proxyConnectFailure`, before any video element or playback existed. It provides **no valid YouTube memory measurement** and cannot establish savings on the user's Windows/GPU setup. No site CSS injection, periodic forced GC, process working-set trimming or disabling the GPU/Fission/JIT was introduced.

Useful existing controls:

- Night's default YouTube domain exceptions keep even paused background pages loaded. Removing `youtube.com` and `youtu.be` under Memory → Keep loaded permits ordinary idle unloading. Active, playing, PiP and explicitly protected tabs remain protected. A discarded page reloads on return; playback position is not guaranteed by this setting.
- YouTube's Ambient mode adds a background visual effect; it can be turned off in the player. This targets graphics work, with no guaranteed RAM reduction. See [YouTube's instructions](https://support.google.com/youtube/answer/12827017?co=GENIE.Platform%3DDesktop&hl=en).
- Lower video resolution reduces the dimensions of decoded frames and usually the bitrate, at a visible quality cost. Disable feed previews if they are not useful.
- Compare extensions separately with the same video, account, quality, viewport and playback position. Keep hardware acceleration enabled for the baseline; [Mozilla documents](https://support.mozilla.org/en-US/kb/firefox-uses-too-much-memory-or-cpu-resources) that it can reduce CPU and memory use.

The next valid experiment needs a real Windows playback baseline: identify all process roles in `about:processes`; collect `about:memory` and a Gecko profile; record codec, resolution, frame drops and buffered seconds; compare short and sustained playback plus seeking, including a slower network. Judge private working set and commit alongside smoothness. A flat stable allocation is different from growth after repeated videos. Do not infer a leak or an engine fix from a single Task Manager total.

## Windows process baseline — 2026-11-20

The Windows comparison uses Firefox 160.0 and Night on the same runner with fresh
Russian profiles, identical `xul.dll` hashes and no user extensions. It takes five
samples in each phase. All seven fixture tabs stay loaded. The video is a local
320×180 test clip.

| Private working set, MiB | Firefox | Night |
| --- | ---: | ---: |
| Idle | 417.80 | 401.06 |
| Playing video | 425.49 | 411.26 |
| Seven tabs, active | 660.09 | 598.24 |
| Seven tabs, minimized | 629.71 | 563.52 |
| Web content processes, seven tabs active | 280.04 | 280.11 |
| GPU process, playing video | 23.48 | 42.77 |

Both browsers decoded 61 frames and dropped zero during the playback sample.
The GPU row measures private CPU-addressable memory of the GPU process.
Dedicated video memory requires a separate measurement. The active web content
result is effectively equal on this fixture. Differences in reserve processes,
the home page and browser UI contribute to the total. One CI run and the local
clip cannot establish a result for YouTube, Gmail or a user's installed add-ons.

The [run report](https://github.com/1atex/night/actions/runs/44659136806) contains
`process-memory.json` in the `gecko-windows-baseline` artifact. It has per-PID
samples, Gecko process roles, private commit and CPU time. To repeat it locally,
install `tests/native/requirements.txt` and run:

```powershell
python tests/native/memory.py --stock C:/Firefox/firefox.exe --night C:/Night/runtime/NightBrowser.exe --app-ini C:/Night/runtime/browser/application.ini --output test-artifacts --diagnostic
```

Add `--profile-rendering` to record Gecko Profiler captures of playback and the
HTML/JS/CSS workload after the memory samples. The diagnostic records viewport
size and anonymized Gecko graphics memory reports during playback. Open the
profile JSON in Firefox Profiler to inspect individual threads. These captures
use local fixtures and fresh profiles. The [second Windows run](https://github.com/1atex/night/actions/runs/44659889366)
recorded software WebRender in both browsers and reproduced the GPU process
difference. The [graphics report](https://github.com/1atex/night/actions/runs/44660394942)
showed 82.97 vs 91.97 MiB in the SWGL heap and 32 vs 36 MiB in render targets
for Firefox and Night respectively. The reports describe different layers of
the allocation and should be read individually. Both runners reported zero
dedicated GPU memory for this workload.

## Gecko built from source

The [Gecko source candidate workflow](../../.github/workflows/gecko-source.yml)
checks the Firefox source archive against the pinned SHA-256, builds with
MozillaBuild and `mach build`, then runs `mach package`. The Night packager
checks the Gecko version and Mozilla revision. The workflow checks browser
startup and compares Night to the Firefox it just built. The portable candidate
is an Actions artifact. The candidate and Mozilla's release have different compiler
configurations. Comparisons of engine changes need two source builds with the
same configuration.

### WebRender shared depth texture

The Night source candidate applies `scripts/gecko/patches/swgl-depth-tile.patch`.
In the software compositor, several surfaces can share a single depth texture.
Upstream reserves the widest and tallest tile dimensions independently. With
a 1024×512 page tile and a 32×1024 scrollbar tile it can reserve 1024×1024.
Night requests the dimensions of the surface being drawn. SWGL retains the
largest byte capacity and uses the current valid rectangle for the stride.

The [native regression run on Windows and Linux](https://github.com/1atex/night/actions/runs/44666885698)
compiled both versions from the same verified Gecko archive. Each pass bound
and cleared the tiles, checked the output pixels, and checked that destruction
released the texture. Peak allocated bytes include allocator rounding.

| Platform | Tiles | Upstream | Night |
| --- | --- | ---: | ---: |
| Windows x64 | Page | 2,097,168 | 2,097,168 |
| Windows x64 | Page and both scrollbars | 4,194,320 | 2,097,168 |
| Linux x64 | Page | 2,101,232 | 2,101,232 |
| Linux x64 | Page and both scrollbars | 4,198,384 | 2,101,232 |

These figures measure one compositor texture. Whole-browser working set, GPU
driver memory and playback speed require separate measurements. The renderer
job in `gecko-source.yml` runs the regression on the pinned standalone WebRender
workspace. The Windows source job accepts `engine=night` and `engine=upstream`
to package both versions using the same compiler configuration.

### Software WebRender texture atlases

The Night source build also applies `swgl-atlas.patch`. Software WebRender
allocates smaller pages for linear color images, color glyphs and grayscale
glyphs. The limit is two 512-pixel regions across so each column can still
hold a full region. Smaller window configurations keep their existing limits.
Hardware rendering keeps its original atlas sizes.

The renderer job exercises WebRender's allocator and feeds the resulting
allocation commands to SWGL. It checks empty caches, sparse use, growth across
pages, full pages and cleanup. Smaller pages can require more texture binds
and split draw batches. A full cache can consume as much storage as before.
Use matched source builds for browser memory and frame-time comparisons.
The ordinary Windows preview ships Mozilla's prebuilt renderer.

## Whole-browser memory during navigation — 2026-11-20

Night now uses up to two ordinary content processes per site by default. Seven
loaded tabs across three distinct sites can use five content processes in the
test below. Separate sites retain separate processes through Fission. The
control in Settings → Memory changes the limit for subsequent page loads.
One process per site saves more memory when tabs revisit the same sites, but
long-running page scripts on the same site can then contend for one main
thread. Four restores the previous limit.

Night also skips 19 Activity Stream feeds whose widgets and sponsored content
its own home page never displays. A fresh Windows profile went from 28 active
feeds to nine. The two home-page runs measured 395–423 MiB with the feeds and
390–393 MiB without them. The spread is too large to assign a fixed number of
MiB to those feeds. [Home-page comparison](https://github.com/1atex/night/actions/runs/44669532012)

The browsing workload uses a mail listing, a video catalogue and an article on
three separate local sites. It opens seven tabs, performs two navigations in
each, minimizes the window, then goes back in every tab. Automatic tab unloading
is off. The workload verifies the tab count, process separation and whether each
Back navigation restored the page from the history cache. Each memory sample is
the sum of private resident memory across the browser process tree, including
extensions and GPU processes. Each stage reports the median of five samples.

The Windows run below repeats each configuration twice on a fresh profile, in
forward and reverse order. The numbers are the mean of the two stage medians
in MiB. The previous profile explicitly restores four processes and the old
home feeds on the same packaged Night and Gecko binaries.

| Stage | Previous defaults | New defaults | New defaults, one process per site |
| --- | ---: | ---: | ---: |
| Night home | 442.5 | 401.0 | 399.8 |
| Two separate sites | 402.1 | 417.1 | 415.1 |
| Seven loaded tabs | 450.0 | 418.9 | 394.8 |
| Same tabs after 14 navigations | 484.9 | 450.0 | 426.5 |
| Same tabs, 3–8 seconds after minimize | 497.3 | 392.7 | 367.4 |

The seven tabs used seven, five and three site processes respectively. Every
configuration restored seven of seven pages from the history cache. The
two-site results varied by run, and this workload shows no reliable saving
with two separate sites in the foreground. In the two-site foreground samples the parent process held 255–265 MiB,
the GPU process held about 50 MiB, and both site processes together held about
31 MiB. The immediate minimized results also include transient parent-process
memory. These are local fixtures on a Windows
runner with a fresh profile. Live sites, installed extensions and GPU drivers
can materially change the result. [Run and raw per-process data](https://github.com/1atex/night/actions/runs/44669772215)

In a further run each profile remained minimized for a full minute with two
sites open, resumed browsing, then remained minimized again with seven tabs.
The previous and new configurations ran in A–B–B–A order.

| Private resident MiB after 60 seconds | Previous, first / second run | New defaults, first / second run |
| --- | ---: | ---: |
| Two different sites | 357.0 / 391.5 | 359.8 / 357.0 |
| Seven tabs on three sites | 372.1 / 401.8 | 369.2 / 357.6 |

For seven tabs the mean fell from 387.0 to 363.4 MiB at one minute. The
roughly 105 MiB difference immediately after minimizing in the earlier run
did not persist. The ranges for two sites overlap. Every tab was still loaded
and all seven Back navigations used the history cache in each run.
[One-minute background comparison](https://github.com/1atex/night/actions/runs/44670378846)

To repeat the navigation and background comparisons with the same local
fixtures, use the packaged executable and its application.ini:

```powershell
python tests/native/browsing_memory.py --binary C:/Night/runtime/NightBrowser.exe --app-ini C:/Night/runtime/browser/application.ini --output browse-results
python tests/native/browsing_memory.py --binary C:/Night/runtime/NightBrowser.exe --app-ini C:/Night/runtime/browser/application.ini --output background-results --background
```

A separate experiment capped the history cache at three viewers. Only two of
seven Back navigations restored a cached page, compared with seven of seven at
the normal limit. Night keeps the normal limit. Shortening the SpiderMonkey
idle collection delay from five minutes to 30 seconds also produced overlapping
results with two minimized tabs on Windows, so Night keeps the default delay.
[History cache comparison](https://github.com/1atex/night/actions/runs/44668375044) ·
[Idle collection comparison](https://github.com/1atex/night/actions/runs/44669123643)
