# YouTube Transcript Summarizer (Chrome Extension)

A Manifest V3 Chrome Extension that extracts or live-transcribes YouTube video audio and generates structured summaries with clickable timestamps — helping you understand any video in seconds without watching the full length.

## Features

- **Instant Zero-Config Summaries (Local NLP)**: Works right out of the box with **no API key required** using TF-IDF + position/cue/title weighting + MMR diversity scoring.
- **Optional AI Mode (Gemini & OpenAI)**: Plug in a Google Gemini (`gemini-2.0-flash`) or OpenAI (`gpt-4o-mini`) API key in Settings for abstractive AI summaries and deep Q&A.
- **Multi-Tier Transcript Extraction**: Reads YouTube's manual and auto-generated captions (`json3` / XML) across initial loads, Shorts, and SPA video navigation, with caption language switching.
- **Live Audio Transcription Fallback**: If a video has no captions, use **Live Audio Transcribe** (browser Speech Recognition synced to the video player's clock) to transcribe spoken audio and summarize it on the spot.
- **In-Page YouTube Sidebar Card**: Collapsible summary card injected directly into YouTube's sidebar with one-click summarization and clickable timestamps that jump the player to that exact moment.
- **Popup Workspace**:
  - **Summary Tab**: Brief / Standard / Detailed lengths, Time Saved badge, TL;DR, Key Takeaways with timestamps, topic tags, Copy & Export `.md`.
  - **Transcript Tab**: Merged readable paragraphs, instant keyword search with highlights, Copy & Export `.txt`.
  - **Ask Video Tab**: Ask questions about the video (local keyword matching or AI-powered Q&A).
  - **Settings Tab**: Choose summarization engine, API key, default length, preferred language, and sidebar widget toggle.

## Project Structure

```
├── manifest.json         # Chrome Extension Manifest V3 configuration
├── background.js         # Service worker (settings storage, Gemini/OpenAI API calls)
├── page-bridge.js        # MAIN-world helper to safely read live YouTube player data
├── content.js            # Content script (transcript extraction, live audio, sidebar widget)
├── content.css           # In-page YouTube sidebar widget styles
├── popup.html            # Extension popup UI
├── popup.css             # Popup dark-mode styles
├── popup.js              # Popup controller
├── lib/
│   ├── transcript.js     # JSON3/XML transcript parser, cleaner, paragraph merger
│   └── summarizer.js     # Local NLP summarizer & AI prompt/response helpers
├── icons/                # Extension icons (16px, 48px, 128px)
└── tests/
    └── core.test.mjs     # Node.js unit test suite
```

## How to Install in Chrome

1. Open Chrome and go to `chrome://extensions/`.
2. Enable **Developer mode** (toggle in the top-right corner).
3. Click **Load unpacked**.
4. Select this project folder (`c:\Users\Hp\Downloads\youtube tran`).
5. Open any YouTube video and either:
   - Click **✨ Summarize Video** in the sidebar card on the YouTube page, or
   - Click the **YouTube Transcript Summarizer** icon in your Chrome toolbar.

## Running Tests

Requires Node.js 18+:

```bash
node --test tests/core.test.mjs
```
