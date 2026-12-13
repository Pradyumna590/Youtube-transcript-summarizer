/**
 * YouTube Content Script (ISOLATED world)
 * - Extracts timestamped video transcripts (multi-tier caption extraction + live audio transcription)
 * - Generates summaries (local extractive NLP or Gemini/OpenAI via background service worker)
 * - Injects a sleek collapsible summarizer card into YouTube's sidebar
 * - Handles popup requests and timestamp seeking
 */
(function () {
  'use strict';
  if (window.__YTS_CONTENT_LOADED__) return;
  window.__YTS_CONTENT_LOADED__ = true;

  const T = window.YTS_Transcript;
  const S = window.YTS_Summarizer;

  const state = {
    videoId: null,
    metadata: null,
    availableTracks: [],
    activeTrackLang: null,
    segments: [],
    summary: null,
    source: null, // 'captions' | 'live-audio'
    isTranscribing: false,
    isSummarizing: false,
    recognition: null,
    widgetCollapsed: false,
    widgetTab: 'transcript', // 'transcript' (Every Sec) | 'sections' | 'summary'
    widgetSearch: ''
  };

  // --- Helpers ---

  function getSettings() {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'YTS_GET_SETTINGS' }, (resp) => {
        if (chrome.runtime.lastError || !resp?.ok) {
          resolve({
            provider: 'local',
            apiKey: '',
            summaryLength: 'standard',
            preferredLang: 'en',
            showSidebarWidget: true
          });
        } else {
          resolve(resp.settings);
        }
      });
    });
  }

  function requestPlayerDataFromBridge(videoId, timeoutMs = 1200) {
    return new Promise((resolve) => {
      const requestId = `yts_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          window.removeEventListener('message', onMsg);
          resolve(null);
        }
      }, timeoutMs);

      function onMsg(event) {
        if (
          event.source !== window ||
          !event.data ||
          event.data.type !== 'YTS_PLAYER_DATA_RESPONSE' ||
          event.data.requestId !== requestId
        ) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        window.removeEventListener('message', onMsg);
        resolve(event.data.data || null);
      }

      window.addEventListener('message', onMsg);
      window.postMessage({ type: 'YTS_GET_PLAYER_DATA', requestId, videoId }, '*');
    });
  }

  /**
   * Fallback: fetches the watch page HTML (same-origin) and extracts captionTracks + metadata.
   */
  async function fetchPlayerDataFromHtml(videoId) {
    try {
      const res = await fetch(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`, {
        credentials: 'same-origin'
      });
      if (!res.ok) return null;
      const html = await res.text();

      const tracksMatch = html.match(/"captionTracks":(\[[\s\S]*?\])(?:,"audioTracks"|,"translationLanguages"|\})/);
      let captionTracks = [];
      if (tracksMatch) {
        try {
          const parsed = JSON.parse(tracksMatch[1]);
          captionTracks = parsed.map((t) => ({
            baseUrl: t.baseUrl,
            languageCode: t.languageCode,
            kind: t.kind || '',
            name: t.name?.simpleText || t.name?.runs?.map((r) => r.text).join('') || t.languageCode
          }));
        } catch {
          captionTracks = [];
        }
      }

      const lenMatch = html.match(/"lengthSeconds":"(\d+)"/);
      const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
      const authorMatch = html.match(/"author":"([^"]+)"/);

      return {
        videoId,
        title: titleMatch
          ? T.decodeHtmlEntities(titleMatch[1]).replace(/\s*-\s*YouTube$/, '').trim()
          : document.title.replace(/\s*-\s*YouTube$/, '').trim(),
        author: authorMatch ? authorMatch[1] : '',
        durationSec: lenMatch ? parseInt(lenMatch[1], 10) : getVideoElementDuration(),
        captionTracks
      };
    } catch {
      return null;
    }
  }

  function getVideoElementDuration() {
    const video = document.querySelector('video');
    return video && Number.isFinite(video.duration) ? Math.floor(video.duration) : 0;
  }

  function getDomMetadata(videoId) {
    const titleEl =
      document.querySelector('h1.ytd-watch-metadata yt-formatted-string') ||
      document.querySelector('h1.title');
    const authorEl =
      document.querySelector('ytd-channel-name a') ||
      document.querySelector('#owner-name a');
    return {
      videoId,
      title: (titleEl?.textContent || document.title.replace(/\s*-\s*YouTube$/, '')).trim(),
      author: (authorEl?.textContent || '').trim(),
      durationSec: getVideoElementDuration()
    };
  }

  async function fetchCaptionTrackSegments(track) {
    if (!track || !track.baseUrl) return [];

    // Try JSON3 first (richest timing data)
    try {
      const jsonUrl = track.baseUrl.includes('fmt=')
        ? track.baseUrl
        : `${track.baseUrl}&fmt=json3`;
      const res = await fetch(jsonUrl);
      if (res.ok) {
        const text = await res.text();
        if (text.trim().startsWith('{')) {
          const parsed = T.parseJson3Transcript(JSON.parse(text));
          if (parsed.length > 0) return parsed;
        } else if (text.trim().startsWith('<')) {
          const parsed = T.parseXmlTranscript(text);
          if (parsed.length > 0) return parsed;
        }
      }
    } catch {
      // Fall through to XML
    }

    // Fallback: XML timedtext
    try {
      const res = await fetch(track.baseUrl);
      if (res.ok) {
        const xml = await res.text();
        return T.parseXmlTranscript(xml);
      }
    } catch {
      // Ignore
    }

    return [];
  }

  /**
   * Tier 3 Fallback: Reads YouTube's built-in Transcript Panel DOM.
   * Works even when direct timedtext URLs return empty due to YouTube POT restrictions.
   */
  async function extractTranscriptFromDomPanel() {
    const readRenderedSegments = () => {
      const segs = [];
      // Classic YouTube transcript renderer
      const classicNodes = document.querySelectorAll('ytd-transcript-segment-renderer');
      if (classicNodes.length > 0) {
        for (const node of classicNodes) {
          const tsEl = node.querySelector('.segment-timestamp');
          const txtEl = node.querySelector('.segment-text');
          const text = T.cleanTranscriptText(txtEl?.textContent || '');
          if (!text) continue;
          const start = T.parseTimestampToSeconds(tsEl?.textContent || '0:00');
          segs.push({ start, duration: 3, text });
        }
        return segs;
      }

      // Newer YouTube transcript-segment-view-model layout
      const modernNodes = document.querySelectorAll('transcript-segment-view-model');
      if (modernNodes.length > 0) {
        for (const node of modernNodes) {
          const tsEl = node.querySelector('[class*="Timestamp"], .ytwTranscriptSegmentViewModelTimestamp');
          const txtEl = node.querySelector('[role="text"], span.yt-core-attributed-string');
          const text = T.cleanTranscriptText(txtEl?.textContent || '');
          if (!text) continue;
          const start = T.parseTimestampToSeconds(tsEl?.textContent || '0:00');
          segs.push({ start, duration: 3, text });
        }
      }
      return segs;
    };

    // Already open?
    let segs = readRenderedSegments();
    if (segs.length > 0) return segs;

    // Expand description if needed so the "Show transcript" button is mounted
    const expandBtn = document.querySelector('#expand, tp-yt-paper-button#expand');
    if (expandBtn && expandBtn.offsetParent !== null) {
      expandBtn.click();
      await new Promise((r) => setTimeout(r, 350));
    }

    const transcriptBtn =
      document.querySelector('ytd-video-description-transcript-section-renderer button') ||
      Array.from(document.querySelectorAll('button')).find((b) =>
        /show transcript/i.test(b.textContent || b.getAttribute('aria-label') || '')
      );

    if (!transcriptBtn) return [];

    transcriptBtn.click();

    // Poll up to 3.5s for transcript segments to populate
    for (let i = 0; i < 14; i++) {
      await new Promise((r) => setTimeout(r, 250));
      segs = readRenderedSegments();
      if (segs.length > 0) {
        // Close YouTube's native transcript panel cleanly so it never clutters the sidebar below
        const panels = Array.from(
          document.querySelectorAll('ytd-engagement-panel-section-list-renderer')
        );
        const transcriptPanel =
          panels.find(
            (p) =>
              p.getAttribute('target-id') === 'engagement-panel-searchable-transcript' ||
              p.querySelector('ytd-transcript-renderer, ytd-transcript-segment-renderer, transcript-segment-view-model')
          ) ||
          document.querySelector(
            'ytd-engagement-panel-section-list-renderer[visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"]'
          );

        if (transcriptPanel) {
          const closeBtn =
            transcriptPanel.querySelector(
              '#visibility-button button, button[aria-label*="Close" i], yt-button-shape button[aria-label*="Close" i]'
            ) || document.querySelector('button[aria-label="Close transcript"]');
          if (closeBtn) {
            closeBtn.click();
          }
          // Guarantee it collapses even if YouTube changed its close button markup
          setTimeout(() => {
            if (transcriptPanel.getAttribute('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED') {
              transcriptPanel.setAttribute('visibility', 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN');
            }
          }, 150);
        }
        return segs;
      }
    }

    return [];
  }

  async function loadTranscript(options = {}) {
    const videoId = T.extractVideoId(window.location.href);
    if (!videoId) {
      throw new Error('Open a YouTube video page to summarize.');
    }

    const settings = await getSettings();
    const preferredLang = options.lang || settings.preferredLang || 'en';

    // Reset cache if switched to a new video
    if (state.videoId !== videoId) {
      stopLiveTranscription();
      state.videoId = videoId;
      state.metadata = null;
      state.availableTracks = [];
      state.activeTrackLang = null;
      state.segments = [];
      state.summary = null;
      state.source = null;
    }

    if (
      !options.forceRefresh &&
      state.segments.length > 0 &&
      (!options.lang || state.activeTrackLang === options.lang)
    ) {
      return {
        videoId: state.videoId,
        metadata: state.metadata,
        segments: state.segments,
        availableTracks: state.availableTracks,
        activeTrackLang: state.activeTrackLang,
        source: state.source
      };
    }

    // Tier 1: Bridge (MAIN world)
    let playerData = await requestPlayerDataFromBridge(videoId);
    // Tier 2: Watch HTML fetch if bridge had no tracks or mismatched videoId
    if (!playerData || !playerData.captionTracks || playerData.captionTracks.length === 0) {
      const htmlData = await fetchPlayerDataFromHtml(videoId);
      if (htmlData && htmlData.captionTracks && htmlData.captionTracks.length > 0) {
        playerData = htmlData;
      } else if (!playerData && htmlData) {
        playerData = htmlData;
      }
    }

    const domMeta = getDomMetadata(videoId);
    state.metadata = {
      videoId,
      title: playerData?.title || domMeta.title,
      author: playerData?.author || domMeta.author,
      durationSec: playerData?.durationSec || domMeta.durationSec
    };

    const tracks = playerData?.captionTracks || [];
    state.availableTracks = tracks.map((t) => ({
      languageCode: t.languageCode,
      name: t.name,
      kind: t.kind
    }));

    const chosen = T.pickBestCaptionTrack(tracks, preferredLang);
    let segments = chosen ? await fetchCaptionTrackSegments(chosen) : [];

    // Tier 3: YouTube DOM Transcript Panel fallback (bypasses empty timedtext responses)
    if (segments.length === 0) {
      segments = await extractTranscriptFromDomPanel();
    }

    if (segments.length === 0) {
      throw new Error(
        'NO_CAPTIONS: This video has no accessible YouTube captions. Use "Live Audio Transcribe" to transcribe as it plays.'
      );
    }

    state.segments = segments;
    state.activeTrackLang = chosen ? chosen.languageCode : preferredLang;
    state.source = 'captions';

    return {
      videoId: state.videoId,
      metadata: state.metadata,
      segments: state.segments,
      availableTracks: state.availableTracks,
      activeTrackLang: state.activeTrackLang,
      source: state.source
    };
  }

  async function generateSummary(options = {}) {
    if (state.isSummarizing) {
      throw new Error('Summarization is already in progress…');
    }
    state.isSummarizing = true;
    try {
      if (state.segments.length === 0 || options.forceRefresh || options.lang) {
        await loadTranscript(options);
      }

      const settings = await getSettings();
      const length = options.length || settings.summaryLength || 'standard';
      const fullText = T.buildFullText(state.segments);
      const wordCount = fullText ? fullText.split(/\s+/).filter(Boolean).length : 0;

      if (settings.provider !== 'local' && settings.apiKey && settings.apiKey.trim()) {
        const prompt = S.buildAiPrompt(state.segments, state.metadata, { length });
        const aiResp = await new Promise((resolve) => {
          chrome.runtime.sendMessage(
            { type: 'YTS_AI_GENERATE', prompt, expectJson: true },
            (resp) => resolve(resp)
          );
        });
        if (aiResp && aiResp.ok) {
          state.summary = S.parseAiSummaryResponse(aiResp.rawText, state.metadata, wordCount);
          state.summary.provider = settings.provider;
          state.summary.sections = S.buildSections(state.segments, state.metadata);
          renderWidgetBody();
          return state.summary;
        }
        // If AI failed, surface the error clearly rather than silently hiding it
        throw new Error(aiResp?.error || 'AI summarization failed. Check your API key in Settings.');
      }

      state.summary = S.summarizeLocal(state.segments, state.metadata, { length });
      state.summary.provider = 'local';
      renderWidgetBody();
      return state.summary;
    } finally {
      state.isSummarizing = false;
    }
  }

  async function answerQuestion(question) {
    if (!question || !question.trim()) {
      throw new Error('Please enter a question.');
    }
    if (state.segments.length === 0) {
      await loadTranscript();
    }

    const settings = await getSettings();
    if (settings.provider !== 'local' && settings.apiKey && settings.apiKey.trim()) {
      const prompt = S.buildQaPrompt(state.segments, state.metadata, question.trim());
      const aiResp = await new Promise((resolve) => {
        chrome.runtime.sendMessage(
          { type: 'YTS_AI_GENERATE', prompt, expectJson: false },
          (resp) => resolve(resp)
        );
      });
      if (aiResp && aiResp.ok) {
        return { mode: 'ai', answer: aiResp.rawText.trim(), matches: [] };
      }
      throw new Error(aiResp?.error || 'AI Q&A request failed.');
    }

    // Local keyword-based transcript Q&A search
    const sentences = S.buildTimestampedSentences(state.segments);
    const qWords = question
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2);

    if (qWords.length === 0) {
      return { mode: 'local', answer: 'Try asking with more specific keywords from the video.', matches: [] };
    }

    const scored = sentences
      .map((s) => {
        const lower = s.text.toLowerCase();
        let hits = 0;
        for (const w of qWords) {
          if (lower.includes(w)) hits++;
        }
        return { ...s, hits };
      })
      .filter((s) => s.hits > 0)
      .sort((a, b) => b.hits - a.hits)
      .slice(0, 3);

    if (scored.length === 0) {
      return {
        mode: 'local',
        answer: 'No exact mentions found in the transcript for those keywords. Try different words or enable Gemini/OpenAI in Settings for deeper Q&A.',
        matches: []
      };
    }

    return {
      mode: 'local',
      answer: `Found ${scored.length} relevant moment${scored.length > 1 ? 's' : ''} in the transcript:`,
      matches: scored.map((m) => ({
        time: Math.floor(m.start),
        timestamp: m.timestamp,
        text: m.text
      }))
    };
  }

  // --- Live Audio Transcription (Web Speech API synced to video time) ---

  async function startLiveTranscription() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      throw new Error('Live Speech Recognition is not supported in this browser.');
    }

    const videoId = T.extractVideoId(window.location.href);
    if (!videoId) {
      throw new Error('Open a YouTube video first.');
    }

    const settings = await getSettings();

    if (state.videoId !== videoId) {
      state.videoId = videoId;
      state.segments = [];
      state.summary = null;
    }
    state.metadata = state.metadata || getDomMetadata(videoId);
    state.source = 'live-audio';

    const video = document.querySelector('video');
    if (video && video.paused) {
      video.play().catch(() => {});
    }

    const rec = new SpeechRec();
    rec.continuous = true;
    rec.interimResults = false;
    rec.lang = settings.preferredLang && settings.preferredLang.includes('-')
      ? settings.preferredLang
      : `${settings.preferredLang || 'en'}-US`;

    rec.onresult = (event) => {
      const currentVideo = document.querySelector('video');
      const currentTime = currentVideo ? currentVideo.currentTime : 0;
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) {
          const text = T.cleanTranscriptText(event.results[i][0].transcript);
          if (text) {
            state.segments.push({
              start: Math.max(0, currentTime - 3),
              duration: 3,
              text
            });
            renderWidgetBody();
            chrome.runtime.sendMessage(
              {
                type: 'YTS_LIVE_PROGRESS',
                count: state.segments.length,
                lastSegment: state.segments[state.segments.length - 1]
              },
              () => {
                void chrome.runtime.lastError;
              }
            );
          }
        }
      }
    };

    rec.onerror = (event) => {
      state.isTranscribing = false;
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        renderWidgetBody(
          'Microphone permission was denied on youtube.com. Click the site-info icon in the address bar to allow microphone access for Live Audio Transcribe.',
          true
        );
      } else if (event.error !== 'no-speech' && event.error !== 'aborted') {
        renderWidgetBody(`Live transcription stopped (${event.error}).`, true);
      } else {
        renderWidgetBody();
      }
    };

    rec.onend = () => {
      if (state.isTranscribing) {
        try {
          rec.start();
        } catch {
          state.isTranscribing = false;
          renderWidgetBody();
        }
      }
    };

    state.recognition = rec;
    state.isTranscribing = true;
    rec.start();
    renderWidgetBody();
  }

  function stopLiveTranscription() {
    state.isTranscribing = false;
    if (state.recognition) {
      try {
        state.recognition.onend = null;
        state.recognition.stop();
      } catch {
        // Ignore
      }
      state.recognition = null;
    }
    renderWidgetBody();
  }

  function seekVideo(seconds) {
    const video = document.querySelector('video');
    if (!video) return false;
    video.currentTime = Math.max(0, Number(seconds) || 0);
    if (video.paused) {
      video.play().catch(() => {});
    }
    return true;
  }

  // --- In-Page YouTube Sidebar Widget ---

  const WIDGET_ID = 'yts-sidebar-widget';
  let isInjectingWidget = false;

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function buildCopyText(summary, metadata) {
    if (!summary) return '';
    const lines = [];
    if (metadata?.title) lines.push(`# ${metadata.title}`);
    lines.push(`\n## TL;DR\n${summary.tldr}`);
    if (summary.takeaways?.length) {
      lines.push('\n## Key Takeaways');
      for (const item of summary.takeaways) {
        lines.push(`- [${item.timestamp}] ${item.text}`);
      }
    }
    if (summary.keywords?.length) {
      lines.push(`\n**Topics:** ${summary.keywords.join(', ')}`);
    }
    return lines.join('\n');
  }

  function renderWidgetBody(statusMsg = null, isError = false) {
    const body = document.querySelector(`#${WIDGET_ID} .yts-w-body`);
    if (!body) return;

    if (state.widgetCollapsed) {
      body.style.display = 'none';
      return;
    }
    body.style.display = 'block';

    if (statusMsg) {
      body.innerHTML = `<div class="yts-w-status ${isError ? 'yts-w-error' : ''}">${escapeHtml(
        statusMsg
      )}</div>${
        isError && String(statusMsg).includes('NO_CAPTIONS')
          ? `<button class="yts-w-btn yts-w-btn-secondary" data-action="live-transcribe">🎙️ Start Live Audio Transcribe</button>`
          : ''
      }`;
      return;
    }

    if (state.isTranscribing) {
      const count = state.segments.length;
      const preview = state.segments
        .slice(-3)
        .map((s) => `[${T.formatTimestamp(s.start)}] ${s.text}`)
        .join(' ');
      body.innerHTML = `
        <div class="yts-w-live">
          <span class="yts-w-dot"></span> Listening to video audio… (${count} segment${count === 1 ? '' : 's'})
        </div>
        ${preview ? `<p class="yts-w-preview">${escapeHtml(preview)}</p>` : ''}
        <div class="yts-w-actions">
          <button class="yts-w-btn" data-action="stop-and-summarize">Stop & Summarize</button>
        </div>
      `;
      return;
    }

    if (!state.summary) {
      body.innerHTML = `
        <p class="yts-w-intro">Get a quick summary & key timestamps without watching the whole video.</p>
        <div class="yts-w-actions">
          <button class="yts-w-btn" data-action="summarize">✨ Summarize Video</button>
          <button class="yts-w-btn yts-w-btn-secondary" data-action="live-transcribe" title="Transcribe live audio if captions are missing">🎙️ Live Audio</button>
        </div>
      `;
      return;
    }

    const s = state.summary;
    const savedBadge =
      s.stats?.timeSavedMin > 0
        ? `<span class="yts-w-badge">⚡ Saved ~${s.stats.timeSavedMin} min</span>`
        : `<span class="yts-w-badge">📖 ${s.stats?.readingTimeMin || 1} min read</span>`;
    const modeBadge =
      s.mode === 'ai'
        ? `<span class="yts-w-badge yts-w-badge-ai">AI (${escapeHtml(s.provider || 'AI')})</span>`
        : `<span class="yts-w-badge">Instant Local</span>`;

    const takeawaysHtml = (s.takeaways || [])
      .map(
        (item) => `
        <li class="yts-w-item">
          <button class="yts-w-ts" data-seek="${item.time}" title="Jump to ${escapeHtml(
          item.timestamp
        )}">${escapeHtml(item.timestamp)}</button>
          <span>${escapeHtml(item.text)}</span>
        </li>`
      )
      .join('');

    const tagsHtml = (s.keywords || [])
      .map((k) => `<span class="yts-w-tag">#${escapeHtml(k)}</span>`)
      .join('');

    const sections = s.sections || S.buildSections(state.segments, state.metadata);
    const sectionsHtml = sections
      .map(
        (sec) => `
        <div class="yts-w-sec-card">
          <div class="yts-w-sec-head">
            <span class="yts-w-sec-title">Section ${sec.index}: ${escapeHtml(sec.title)}</span>
            <button class="yts-w-ts" data-seek="${sec.start}" title="Jump to ${escapeHtml(
          sec.startTimestamp
        )}">${escapeHtml(sec.rangeLabel)}</button>
          </div>
          <p class="yts-w-sec-summary">${escapeHtml(sec.summary)}</p>
          <details class="yts-w-sec-details">
            <summary>Read full section text</summary>
            <p class="yts-w-sec-full">${escapeHtml(sec.fullText)}</p>
          </details>
        </div>`
      )
      .join('');

    const q = (state.widgetSearch || '').trim().toLowerCase();
    const filteredSegs = q
      ? state.segments.filter((seg) => seg.text.toLowerCase().includes(q))
      : state.segments;
    const videoEl = document.querySelector('video');
    const nowSec = videoEl ? videoEl.currentTime : -1;
    const transcriptHtml =
      filteredSegs.length > 0
        ? filteredSegs
            .map((seg, i) => {
              const nextStart =
                i + 1 < filteredSegs.length ? filteredSegs[i + 1].start : seg.start + (seg.duration || 5);
              const isActive = nowSec >= seg.start && nowSec < nextStart;
              return `
          <div class="yts-w-item yts-w-line ${isActive ? 'yts-w-active-line' : ''}" data-seg-start="${seg.start}">
            <button class="yts-w-ts" data-seek="${Math.floor(seg.start)}">${escapeHtml(
                T.formatTimestamp(seg.start)
              )}</button>
            <span>${escapeHtml(seg.text)}</span>
          </div>`;
            })
            .join('')
        : '<div class="yts-w-intro">No matching lines found.</div>';

    let tabContentHtml = '';
    if (state.widgetTab === 'sections') {
      tabContentHtml = `
        <div class="yts-w-sections-list">
          ${sectionsHtml || '<div class="yts-w-intro">No sections available.</div>'}
        </div>`;
    } else if (state.widgetTab === 'transcript') {
      tabContentHtml = `
        <input type="text" class="yts-w-search" data-action="search" placeholder="Search full transcript…" value="${escapeHtml(
          state.widgetSearch || ''
        )}" />
        <div class="yts-w-list">${transcriptHtml}</div>`;
    } else {
      tabContentHtml = `
        <div class="yts-w-section">
          <div class="yts-w-label">Video Summary</div>
          <p class="yts-w-tldr">${escapeHtml(s.tldr)}</p>
        </div>
        ${
          takeawaysHtml
            ? `<div class="yts-w-section">
                 <div class="yts-w-label">Key Highlights</div>
                 <ul class="yts-w-list">${takeawaysHtml}</ul>
               </div>`
            : ''
        }
        ${tagsHtml ? `<div class="yts-w-tags">${tagsHtml}</div>` : ''}`;
    }

    body.innerHTML = `
      <div class="yts-w-meta">${savedBadge}${modeBadge}</div>
      <div class="yts-w-tabs">
        <button class="yts-w-tab ${state.widgetTab === 'transcript' ? 'active' : ''}" data-wtab="transcript">Every Sec</button>
        <button class="yts-w-tab ${state.widgetTab === 'sections' ? 'active' : ''}" data-wtab="sections">Sections (${sections.length})</button>
        <button class="yts-w-tab ${state.widgetTab === 'summary' ? 'active' : ''}" data-wtab="summary">Summary</button>
      </div>
      ${tabContentHtml}
      <div class="yts-w-footer">
        <button class="yts-w-link" data-action="copy">📋 Copy Summary</button>
        <button class="yts-w-link" data-action="refresh">↻ Refresh</button>
      </div>
    `;
  }

  async function injectSidebarWidget() {
    if (isInjectingWidget) return;
    isInjectingWidget = true;
    try {
      const videoId = T.extractVideoId(window.location.href);
      const allExisting = document.querySelectorAll(`#${WIDGET_ID}`);

      // Clean up any accidental duplicates
      if (allExisting.length > 1) {
        for (let i = 1; i < allExisting.length; i++) {
          allExisting[i].remove();
        }
      }
      const existing = document.getElementById(WIDGET_ID);

      if (!videoId || !window.location.pathname.startsWith('/watch')) {
        if (existing) existing.remove();
        return;
      }

      const settings = await getSettings();
      if (!settings.showSidebarWidget) {
        document.querySelectorAll(`#${WIDGET_ID}`).forEach((el) => el.remove());
        return;
      }

      if (state.videoId && state.videoId !== videoId) {
        stopLiveTranscription();
        state.videoId = videoId;
        state.metadata = null;
        state.segments = [];
        state.summary = null;
        state.availableTracks = [];
        state.activeTrackLang = null;
      }

      // Re-check after async await so two calls can never prepend two cards
      if (document.getElementById(WIDGET_ID)) {
        renderWidgetBody();
        return;
      }

      const container =
        document.querySelector('#secondary-inner') ||
        document.querySelector('#secondary');
      if (!container) return;

      const widget = document.createElement('div');
      widget.id = WIDGET_ID;
      widget.innerHTML = `
      <div class="yts-w-header">
        <div class="yts-w-title">
          <span class="yts-w-logo">▶</span>
          <span>Transcript Summarizer</span>
        </div>
        <button class="yts-w-toggle" data-action="toggle" title="Collapse/Expand">−</button>
      </div>
      <div class="yts-w-body"></div>
    `;

      widget.addEventListener('click', async (e) => {
        const seekBtn = e.target.closest('[data-seek]');
        if (seekBtn) {
          seekVideo(Number(seekBtn.getAttribute('data-seek')));
          return;
        }

        const tabBtn = e.target.closest('[data-wtab]');
        if (tabBtn) {
          state.widgetTab = tabBtn.getAttribute('data-wtab');
          renderWidgetBody();
          return;
        }

        const actionBtn = e.target.closest('[data-action]');
        if (!actionBtn) return;
        const action = actionBtn.getAttribute('data-action');

        if (action === 'toggle') {
          state.widgetCollapsed = !state.widgetCollapsed;
          actionBtn.textContent = state.widgetCollapsed ? '+' : '−';
          renderWidgetBody();
        } else if (action === 'summarize' || action === 'refresh') {
          renderWidgetBody('Extracting transcript & generating summary…');
          try {
            await generateSummary({ forceRefresh: action === 'refresh' });
          } catch (err) {
            renderWidgetBody(err.message, true);
          }
        } else if (action === 'live-transcribe') {
          try {
            await startLiveTranscription();
          } catch (err) {
            renderWidgetBody(err.message, true);
          }
        } else if (action === 'stop-and-summarize') {
          stopLiveTranscription();
          if (state.segments.length === 0) {
            renderWidgetBody('No speech captured yet. Play the video with audio on and try again.', true);
            return;
          }
          renderWidgetBody('Summarizing captured transcript…');
          try {
            await generateSummary();
          } catch (err) {
            renderWidgetBody(err.message, true);
          }
        } else if (action === 'copy') {
          const text = buildCopyText(state.summary, state.metadata);
          navigator.clipboard?.writeText(text).then(() => {
            actionBtn.textContent = '✓ Copied!';
            setTimeout(() => {
              actionBtn.textContent = '📋 Copy Summary';
            }, 1500);
          });
        }
      });

      widget.addEventListener('input', (e) => {
        if (e.target && e.target.matches('.yts-w-search')) {
          state.widgetSearch = e.target.value;
          const listEl = widget.querySelector('.yts-w-list');
          if (listEl) {
            const q = state.widgetSearch.trim().toLowerCase();
            const filtered = q
              ? state.segments.filter((seg) => seg.text.toLowerCase().includes(q))
              : state.segments;
            listEl.innerHTML =
              filtered.length > 0
                ? filtered
                    .map(
                      (seg) => `
              <div class="yts-w-item yts-w-line" data-seg-start="${seg.start}">
                <button class="yts-w-ts" data-seek="${Math.floor(seg.start)}">${escapeHtml(
                        T.formatTimestamp(seg.start)
                      )}</button>
                <span>${escapeHtml(seg.text)}</span>
              </div>`
                    )
                    .join('')
                : '<div class="yts-w-intro">No matching lines found.</div>';
          }
        }
      });

      container.prepend(widget);
      renderWidgetBody();
    } finally {
      isInjectingWidget = false;
    }
  }

  // Watch for YouTube SPA navigation & delayed sidebar rendering
  let lastUrl = window.location.href;
  function checkNavigation() {
    if (window.location.href !== lastUrl) {
      lastUrl = window.location.href;
      setTimeout(injectSidebarWidget, 600);
    } else if (!document.getElementById(WIDGET_ID) && window.location.pathname.startsWith('/watch')) {
      injectSidebarWidget();
    }
  }

  window.addEventListener('yt-navigate-finish', () => setTimeout(injectSidebarWidget, 500));
  setInterval(checkNavigation, 1500);
  setTimeout(injectSidebarWidget, 900);

  // Sync active second-by-second line highlight with video playback
  setInterval(() => {
    if (state.widgetTab !== 'transcript' || state.widgetCollapsed || state.segments.length === 0) {
      return;
    }
    const video = document.querySelector('video');
    const widget = document.getElementById(WIDGET_ID);
    if (!video || !widget) return;
    const now = video.currentTime;
    const lines = widget.querySelectorAll('.yts-w-line');
    let activeEl = null;
    for (let i = 0; i < lines.length; i++) {
      const start = parseFloat(lines[i].getAttribute('data-seg-start')) || 0;
      const nextStart =
        i + 1 < lines.length
          ? parseFloat(lines[i + 1].getAttribute('data-seg-start')) || Infinity
          : Infinity;
      const isMatch = now >= start && now < nextStart;
      lines[i].classList.toggle('yts-w-active-line', isMatch);
      if (isMatch) activeEl = lines[i];
    }
    if (activeEl && !video.paused) {
      const list = widget.querySelector('.yts-w-list');
      if (list) {
        const top = activeEl.offsetTop - list.offsetTop;
        if (top < list.scrollTop || top > list.scrollTop + list.clientHeight - 40) {
          list.scrollTo({ top: Math.max(0, top - 40), behavior: 'smooth' });
        }
      }
    }
  }, 800);

  // --- Chrome Runtime Messaging (for Popup) ---

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return false;

    if (msg.type === 'YTS_GET_STATE') {
      const currentVideoId = T.extractVideoId(window.location.href);
      if (currentVideoId && state.videoId !== currentVideoId) {
        stopLiveTranscription();
        state.videoId = currentVideoId;
        state.metadata = getDomMetadata(currentVideoId);
        state.segments = [];
        state.summary = null;
        state.availableTracks = [];
        state.activeTrackLang = null;
      }
      sendResponse({
        ok: true,
        state: {
          videoId: currentVideoId,
          metadata: state.metadata || (currentVideoId ? getDomMetadata(currentVideoId) : null),
          segments: state.segments,
          summary: state.summary,
          availableTracks: state.availableTracks,
          activeTrackLang: state.activeTrackLang,
          source: state.source,
          isTranscribing: state.isTranscribing
        }
      });
      return false;
    }

    if (msg.type === 'YTS_FETCH_AND_SUMMARIZE') {
      generateSummary(msg.options || {})
        .then((summary) => {
          sendResponse({
            ok: true,
            summary,
            metadata: state.metadata,
            segments: state.segments,
            availableTracks: state.availableTracks,
            activeTrackLang: state.activeTrackLang,
            source: state.source
          });
        })
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'YTS_ASK_QUESTION') {
      answerQuestion(msg.question)
        .then((result) => sendResponse({ ok: true, result }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'YTS_START_LIVE_TRANSCRIBE') {
      startLiveTranscription()
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'YTS_STOP_LIVE_TRANSCRIBE') {
      stopLiveTranscription();
      sendResponse({ ok: true, segments: state.segments });
      return false;
    }

    if (msg.type === 'YTS_SEEK_TO') {
      const ok = seekVideo(msg.seconds);
      sendResponse({ ok });
      return false;
    }

    if (msg.type === 'YTS_SETTINGS_UPDATED') {
      injectSidebarWidget();
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });
})();
