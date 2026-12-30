# Subwasm

Subwasm adds **selectable subtitle and audio tracks** to a video in your browser. It keeps the existing tracks and adds each file as a separate track you can choose in your player. Your files stay on your device, and the original video and audio are copied without re-encoding.

## Why I built Subwasm

Why upload gigabytes of video just to add a few kilobytes of subtitles?

That’s what I started wondering when I learned that WebAssembly could run FFmpeg right in a browser. If both files were already on my computer, I wanted to put them together there. I could skip the wait for an upload and keep private videos to myself.

The tricky part was figuring out how to read a large movie a little at a time while keeping the page responsive. I explored the browser’s [Origin Private File System (OPFS)](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system) for local storage and [JavaScript Promise Integration (JSPI)](https://v8.dev/blog/jspi) as a way for WebAssembly to pause while it waits for data.

Today, Subwasm runs FFmpeg in a background worker without JSPI. `WORKERFS` lets FFmpeg read the movie you chose from disk in chunks, and OPFS receives the finished video as it is written. [Neither has to fit in memory](#large-files).

## Run it

```bash
npm ci
npm run dev
```

Open the local Vite URL in a Chromium-based browser. Play the eight-second preview or select **Try a sample** to load its video and three English captions into the editor. You can also add your own files directly.

1. Add a video, then `.srt` subtitles, audio files, or both, using the pickers or drag and drop. Adding more files appends tracks instead of replacing earlier ones.
2. Select each added track, choose its language, give it a label, and adjust its timing independently. Search the full caption track, select a line to seek, and toggle preview subtitles on or off. Selecting a track for preview does not remove any other tracks from export.
   For audio, choose whether it plays by default, and listen to it with the video to check the timing.
3. Choose an output container and select **Export video**. The first export loads FFmpeg and inspects the source’s existing tracks. You can cancel while the engine loads or the video is packaged.
4. Download the completed video. Use your player’s audio and subtitle menus to choose tracks. The page continues showing the source preview; it does not claim to play the finished file or preview every existing embedded track.

**MKV is the default.** It retains existing supported subtitle codecs (including ASS and image-based tracks), attached fonts, chapters, track metadata, and subtitle defaults. MP4 timed text is converted to SubRip when exporting to MKV because Matroska cannot store `mov_text` directly. Choose a player with Matroska subtitle support, such as VLC.

**MP4 is available for text subtitles.** Existing and new text tracks are converted to `mov_text`. Image-based tracks require MKV; they are never silently removed. The original video and audio codecs must be compatible with the selected container. If a container cannot preserve a source stream, export fails rather than deliberately dropping that stream. Container conversion can lose subtitle-specific styling; MKV preserves existing ASS styling, while newly added SRT captions use player-controlled appearance.

**Added audio** is copied into MKV unchanged. For MP4, AAC, MP3, AC-3, E-AC-3, and ALAC are copied; other codecs are converted to AAC, which takes a couple of minutes for a full-length movie. The original audio stays the default unless you choose an added track. A sync offset shifts a whole track, so it cannot correct audio made for a different cut or frame rate.

New subtitle tracks are requested as non-default so they do not override an existing default language. MKV preserves existing default and forced flags, including an all-off default. FFmpeg’s MP4 muxer enables the first subtitle if none is marked default, so MP4 cannot guarantee the same all-off default as MKV. All tracks remain selectable and can be turned off in a compatible player. The player ultimately controls which tracks it displays.

The finished file remains available until you change a video, add/remove/edit a track, change output format, or start over. Changing the preview language or preview visibility does not discard the export. **Start over** clears all files and settings and releases the FFmpeg worker. The sample becomes available again after you clear your files.

## Check it

```bash
npm test
npm run build
npm audit
```

The dependency-free Node tests cover SubRip validation, encoding, formatting normalization, independent timing, timestamps, caption search, track mapping, language metadata, container compatibility, audio placement, disk output, and storage cleanup. When native `ffmpeg` and `ffprobe` are installed, integration tests create MKV and MP4 sources with existing subtitles and verify exports to both containers, including unchanged video/audio packet hashes, all subtitle languages, default/forced flags, captions and timing, chapters, and MKV font attachments. Media integration tests are explicitly skipped when those binaries are unavailable. GitHub Actions runs these tests before deploying.

## How processing works

- FFmpeg reads the chosen file in place through `WORKERFS`. The source is never copied to browser storage or loaded whole into memory.
- The finished video is written to the Origin Private File System (OPFS) as FFmpeg produces it. Each tab has its own directory, held by a [Web Lock](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API). Changing tracks, starting over, or closing the tab removes the file. The next visit removes directories left by a crash once they are 10 minutes old; the delay protects a download that is still being copied.
- If OPFS cannot be written, exports are held in memory and sources are limited to 512 MiB.
- Each added `.srt` must be nonempty and at most 5 MiB. UTF-8 and BOM-marked UTF-16 are supported. Newly added captions are normalized to plain text and held in browser memory. Each track has its own language, label, and sync offset. Invalid timing or an adjustment that removes every caption blocks export, including when that track is not currently selected.
- Added audio is also read in place. Only the first audio stream of each file is used. Moving a track earlier drops the packets that would fall before the video starts, which is accurate to one audio packet.
- To preview added audio, the page plays the file next to the muted video and corrects drift. Browsers cannot play every format that can be exported.
- FFprobe inspects the source before export so new track metadata is indexed after the existing subtitles. Original video, audio, and supported subtitle streams are explicitly mapped; MKV also maps attachments. Source metadata and chapters are copied. Newly added tracks have separate subtitle streams, never a video filter.
- The source preview shows one added language at a time. Its styling is illustrative; the downloaded file’s player controls subtitle appearance. Browser support for input containers and embedded subtitles varies.
- FFmpeg downloads on the first export from jsDelivr. The multi-thread core is selected only when cross-origin isolation is available and its startup check passes, with a single-thread fallback for initialization failures. The sample and preview font are served with the app.
- Progress is monotonic, with the final portion reserved for checking the completed video. Cancelling terminates the worker; sources and subtitle settings remain available for another export.

## Large files

`src/engine-worker.js` replaces the packaged FFmpeg worker. It backs the output file with a synchronous OPFS handle (`src/disk-output.js`), so the finished video goes to disk without a custom FFmpeg build. Holding the output in memory used to stop exports above about 2 GB, because browsers cannot pass a buffer that large from a worker to the page.

An export needs free browser storage of about the size of the source, plus room for the downloaded copy. Browsers set their own storage limits.

Select **Files stay on your device** below the editor for browser and storage details. JSPI is only reported in these details; the shipped core uses its worker API. Some input containers can be processed by FFmpeg even when the browser cannot play them in the preview.

## Repeat visits and offline use

A service worker (`src/service-worker.js`) keeps the app's pages, scripts, styles, interface fonts, icons, and sample poster in a cache, about 0.3 MB. Later visits open from it without waiting for the network. `vite.config.js` writes `dist/sw.js` with the list of files and their hashes, so new pages and assets are included automatically. `npm run dev` never registers it; `npm run preview` does.

- **Updates.** Each visit shows the installed version and checks for a new one in the background. The first page load after a deploy therefore shows the previous version, and the next one shows the new version once it has finished downloading. A version is installed only if every file matches its hash; otherwise the current one stays and the next visit tries again. The page is never reloaded for an update.
- **Open tabs.** A tab opened before a deploy still finds its own files, because older versions are removed only when a visit starts with no other Subwasm tab open.
- **Not cached.** Your files, the sample video, the Noto Sans caption font, and anything from another site go through the browser as before.
- **Offline.** The pages open, and you can add files and preview them. Exporting works offline only if FFmpeg is still in the browser's HTTP cache from an earlier export. The sample needs a connection, and captions in the preview may use a fallback font.
- **Removing it.** Set `RETIRE_WORKER` to `true` in `vite.config.js` and deploy. Returning browsers then delete the cache and the worker. Keep that deployed: removing `sw.js` instead leaves the old version running.

## Privacy

The [privacy policy](privacy.html) is published with the site. Update it, including its date, whenever a change affects what is stored in the browser or which services the page contacts.

## Search and sharing

Every page has a canonical URL and social preview tags that point to `https://l-velazquez.com/subwasm/`. When you add a page, list it in `vite.config.js` and `public/sitemap.xml`; the tests check that they match. If the site moves, update the address in the HTML pages and the sitemap.

The text below the workspace and the [MKV guide](add-srt-to-mkv.html) describe formats and limits. Update them when those change.

## Deploy to GitHub Pages

The workflow at `.github/workflows/deploy.yml` builds and tests the app, then publishes `dist` with `VITE_BASE_PATH=/subwasm/`.

1. Push to `main`.
2. In **Settings → Pages**, choose **GitHub Actions** as the source.
3. Push a commit or manually run **Deploy Subwasm to GitHub Pages**.

If the site is moved to the domain root, change the workflow base path to `/`. To check deployment asset paths locally:

```bash
VITE_BASE_PATH=/subwasm/ npm run build
VITE_BASE_PATH=/subwasm/ npm run preview
```

Open `/subwasm/` on the preview server. The Vite dev and preview servers add cross-origin isolation headers. GitHub Pages does not add these headers, so it uses the single-thread core.

## Assets

The [sample video](public/demo/sunset.mp4) and its [poster](public/demo/sunset.jpg) use an original illustration created with the built-in image generator. The sample includes a synthesized soundtrack and [English subtitles](src/sunset.en.srt). DM Sans is served locally through Fontsource. Noto Sans Regular is distributed under the SIL Open Font License; see `public/fonts/LICENSE` and the [Noto font repository](https://github.com/notofonts/noto-fonts).

<details>
<summary>Sample illustration prompt</summary>

Create a gorgeous ultra-wide 16:9 cinematic landscape artwork, an original hand-painted 2D animated film background still, full bleed without any text. A lone small traveler in a bright vermilion red jacket, with a small dark hiking backpack, seen from behind on a rocky grassy mountain overlook, windswept short dark hair, looking over a vast sea of clouds and layered indigo blue alpine mountains towards the last light of sunset. Traveler centered at 37% across the frame, head at 39% down the image, feet at 66%, on the left overlooking the vista on the right. Dramatic beautiful towering billowy cumulus clouds, coral pink and apricot on their edges, rich soft periwinkle purple and blue shadow planes. Luminous pale yellow setting sun just above the horizon at 69% across and 50% down, streaks of warm golden light catching the hill. A few distant birds. Rich deep navy shadows in the lower foreground, dark silhouetted alpine grasses and dainty tiny wildflowers, detailed brushwork. The composition should feel open, atmospheric and awe-inspiring. Subtly textured, intricate Japanese anime landscape background painting, sophisticated naturally saturated colors, high production value. A single widescreen image, no panel, no interface or borders, no lettering or captions, no logo, no watermark.

</details>
