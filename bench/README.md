# media tools

Two scripts used to produce the README and gallery media. They are not part of the plugin
runtime.

## demo-video.mjs

Records a completed DSH Web session with Playwright: opens the session, scrolls the
transcript, opens the trajectory and the LangGraph panel, and saves a `.webm` plus a
screenshot. It needs a running DSH Web URL with its token, and Playwright resolved from a
DSH checkout.

```sh
DEMO_URL='http://localhost:3085/?token=…' \
DSH_HARNESS=/path/to/deepseek-harness \
node bench/demo-video.mjs
```

Outputs `media/dsh-langgraph-demo.webm` and `gallery/assets/session.png`.

## make-gif.mjs

Turns the recording into the looping GIF used at the top of the README. Frames are decoded
in Chrome — the host has no ffmpeg delegate — and assembled with ImageMagick.

```sh
node bench/make-gif.mjs --start 24 --end 33 --fps 8 --width 800
```

Outputs `media/dsh-langgraph-demo.gif`.
