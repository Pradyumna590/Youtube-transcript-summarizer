/**
 * Popup UI Controller for YouTube Transcript Summarizer
 */
(function () {
  'use strict';

  const T = window.YTS_Transcript;
  const S = window.YTS_Summarizer;

  let activeTabId = null;
  let currentLength = 'standard';
  let currentState = {
    videoId: null,
    metadata: null,
    segments: [],
    summary: null,
    availableTracks: [],
    activeTrackLang: null,
    isTranscribing: false
  };

  // DOM Elements
  const videoTitleEl = document.getElementById('videoTitle');
  const notYoutubeView = document.getElementById('notYoutubeView');
  const mainView = document.getElementById('mainView');
  const openYoutubeBtn = document.getElementById('openYoutubeBtn');
  const refreshBtn = document.getElementById('refreshBtn');

  const lengthPills = document.getElementById('lengthPills');
  const trackSelect = document.getElementById('trackSelect');
  const summaryLoading = document.getElementById('summaryLoading');
  const loadingText = document.getElementById('loadingText');
  const summaryError = document.getElementById('summaryError');
  const errorText = document.getElementById('errorText');
  const errorLiveBtn = document.getElementById('errorLiveBtn');
  const liveBanner = document.getElementById('liveBanner');
  const liveCountText = document.getElementById('liveCountText');
  const stopLiveBtn = document.getElementById('stopLiveBtn');
  const summaryEmpty = document.getElementById('summaryEmpty');
  const summarizeBtn = document.getElementById('summarizeBtn');
  const liveTranscribeBtn = document.getElementById('liveTranscribeBtn');
  const summaryContent = document.getElementById('summaryContent');

  const statsRow = document.getElementById('statsRow');
  const tldrText = document.getElementById('tldrText');
  const takeawaysList = document.getElementById('takeawaysList');
  const keywordsRow = document.getElementById('keywordsRow');
  const copySummaryBtn = document.getElementById('copySummaryBtn');
  const downloadSummaryBtn = document.getElementById('downloadSummaryBtn');

  const sectionsList = document.getElementById('sectionsList');
  const transcriptSearch = document.getElementById('transcriptSearch');
  const transcriptList = document.getElementById('transcriptList');
  const copyTranscriptBtn = document.getElementById('copyTranscriptBtn');
  const downloadTranscriptBtn = document.getElementById('downloadTranscriptBtn');

  const askForm = document.getElementById('askForm');
  const askInput = document.getElementById('askInput');
  const askResult = document.getElementById('askResult');

  const settingsForm = document.getElementById('settingsForm');
  const providerSelect = document.getElementById('providerSelect');
  const apiKeyField = document.getElementById('apiKeyField');
  const apiKeyInput = document.getElementById('apiKeyInput');
  const defaultLengthSelect = document.getElementById('defaultLengthSelect');
  const preferredLangInput = document.getElementById('preferredLangInput');
  const showWidgetCheckbox = document.getElementById('showWidgetCheckbox');
  const settingsSavedMsg = document.getElementById('settingsSavedMsg');

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function ensureContentScriptInjected(tabId) {
    await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] });
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      files: ['page-bridge.js']
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['lib/transcript.js', 'lib/summarizer.js', 'content.js']
    });
  }

  function rawSendToTab(tabId, message) {
    return new Promise((resolve, reject) => {
      chrome.tabs.sendMessage(tabId, message, (resp) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(resp);
      });
    });
  }

  async function sendToTab(message) {
    if (!activeTabId) {
      throw new Error('No active YouTube tab found.');
    }
    try {
      return await rawSendToTab(activeTabId, message);
    } catch {
      // Tab was likely already open before extension install/reload — auto-inject seamlessly
      try {
        await ensureContentScriptInjected(activeTabId);
        return await rawSendToTab(activeTabId, message);
      } catch {
        throw new Error(
          'Could not connect to the YouTube tab. Refresh the YouTube page and try again.'
        );
      }
    }
  }

  function linkifyTimestamps(text) {
    const safe = escapeHtml(text);
    return safe.replace(/\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g, (_, ts) => {
      const secs = T.parseTimestampToSeconds(ts);
      return `<button class="ts-btn" data-seek="${secs}" title="Jump to ${ts}">${ts}</button>`;
    });
  }

  function sendToBg(message) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(message, (resp) => resolve(resp));
    });
  }

  function setLengthPill(length) {
    currentLength = length || 'standard';
    lengthPills.querySelectorAll('.pill').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.length === currentLength);
    });
  }

  function showLoading(msg) {
    loadingText.textContent = msg || 'Extracting transcript & summarizing…';
    summaryLoading.classList.remove('hidden');
    summaryError.classList.add('hidden');
    summaryEmpty.classList.add('hidden');
  }

  function hideLoading() {
    summaryLoading.classList.add('hidden');
  }

  function showError(msg) {
    hideLoading();
    errorText.textContent = msg;
    summaryError.classList.remove('hidden');
    if (String(msg).includes('NO_CAPTIONS')) {
      errorLiveBtn.classList.remove('hidden');
    } else {
      errorLiveBtn.classList.add('hidden');
    }
  }

  function renderTrackSelector() {
    const tracks = currentState.availableTracks || [];
    if (tracks.length <= 1) {
      trackSelect.classList.add('hidden');
      return;
    }
    trackSelect.innerHTML = tracks
      .map(
        (t) =>
          `<option value="${escapeHtml(t.languageCode)}" ${
            t.languageCode === currentState.activeTrackLang ? 'selected' : ''
          }>${escapeHtml(t.name || t.languageCode)}</option>`
      )
      .join('');
    trackSelect.classList.remove('hidden');
  }

  function renderSummary() {
    hideLoading();
    summaryError.classList.add('hidden');

    if (currentState.isTranscribing) {
      liveBanner.classList.remove('hidden');
      const count = currentState.segments?.length || 0;
      liveCountText.textContent = `Listening to audio… (${count} segment${count === 1 ? '' : 's'})`;
    } else {
      liveBanner.classList.add('hidden');
    }

    renderTrackSelector();

    const s = currentState.summary;
    if (!s) {
      summaryContent.classList.add('hidden');
      summaryEmpty.classList.remove('hidden');
      return;
    }

    summaryEmpty.classList.add('hidden');
    summaryContent.classList.remove('hidden');

    // Stats badges
    const badges = [];
    if (s.stats?.timeSavedMin > 0) {
      badges.push(`<span class="stat-badge accent">⚡ Saved ~${s.stats.timeSavedMin} min</span>`);
    }
    if (s.stats?.videoDurationSec > 0) {
      badges.push(`<span class="stat-badge">⏱ ${T.formatTimestamp(s.stats.videoDurationSec)}</span>`);
    }
    if (s.stats?.wordCount > 0) {
      badges.push(`<span class="stat-badge">📝 ${s.stats.wordCount.toLocaleString()} words</span>`);
    }
    badges.push(
      s.mode === 'ai'
        ? `<span class="stat-badge ai">✨ ${escapeHtml((s.provider || 'AI').toUpperCase())}</span>`
        : `<span class="stat-badge">⚡ Local NLP</span>`
    );
    statsRow.innerHTML = badges.join('');

    tldrText.textContent = s.tldr || '';

    takeawaysList.innerHTML = (s.takeaways || [])
      .map(
        (item) => `
        <li class="takeaway-item">
          <button class="ts-btn" data-seek="${item.time}" title="Jump to ${escapeHtml(
          item.timestamp
        )}">${escapeHtml(item.timestamp)}</button>
          <span>${escapeHtml(item.text)}</span>
        </li>`
      )
      .join('');

    keywordsRow.innerHTML = (s.keywords || [])
      .map((k) => `<span class="keyword-tag">#${escapeHtml(k)}</span>`)
      .join('');

    renderSections();
  }

  function renderSections() {
    const sections =
      currentState.summary?.sections ||
      (currentState.segments?.length ? S.buildSections(currentState.segments, currentState.metadata) : []);
    if (!sections || sections.length === 0) {
      sectionsList.innerHTML =
        '<div class="muted-center">Summarize the video first to view its section-by-section breakdown.</div>';
      return;
    }
    sectionsList.innerHTML = sections
      .map(
        (sec) => `
        <div class="section-card">
          <div class="section-head">
            <span class="section-title">Section ${sec.index}: ${escapeHtml(sec.title)}</span>
            <button class="ts-btn" data-seek="${sec.start}" title="Jump to ${escapeHtml(
          sec.startTimestamp
        )}">${escapeHtml(sec.rangeLabel)}</button>
          </div>
          <p class="section-summary">${escapeHtml(sec.summary)}</p>
          <details class="section-details">
            <summary>Read full section text</summary>
            <p class="section-full">${escapeHtml(sec.fullText)}</p>
          </details>
        </div>`
      )
      .join('');
  }

  function renderTranscript(query = '') {
    const segs = currentState.segments || [];
    if (segs.length === 0) {
      transcriptList.innerHTML = `
        <div class="muted-center">
          <p style="margin-bottom:10px;">Load the video's second-by-second transcript, sections, and summary.</p>
          <button class="btn btn-primary btn-sm" id="quickLoadBtn">✨ Load & Summarize</button>
        </div>`;
      const qBtn = document.getElementById('quickLoadBtn');
      if (qBtn) qBtn.addEventListener('click', () => runSummarize());
      return;
    }

    const q = query.trim().toLowerCase();
    const filtered = q ? segs.filter((s) => s.text.toLowerCase().includes(q)) : segs;

    if (filtered.length === 0) {
      transcriptList.innerHTML = '<div class="muted-center">No matching transcript lines found.</div>';
      return;
    }

    const highlight = (text) => {
      const safe = escapeHtml(text);
      if (!q) return safe;
      const re = new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
      return safe.replace(re, '<mark>$1</mark>');
    };

    transcriptList.innerHTML = filtered
      .map(
        (seg) => `
        <div class="transcript-para">
          <button class="ts-btn" data-seek="${Math.floor(seg.start)}">${escapeHtml(
          T.formatTimestamp(seg.start)
        )}</button>
          <div>${highlight(seg.text)}</div>
        </div>`
      )
      .join('');
  }

  function buildMarkdownSummary() {
    const s = currentState.summary;
    if (!s) return '';
    const title = currentState.metadata?.title || 'YouTube Video Summary';
    const lines = [`# ${title}`, ''];
    lines.push('## TL;DR', s.tldr || '', '');
    if (s.takeaways?.length) {
      lines.push('## Key Takeaways');
      for (const item of s.takeaways) {
        lines.push(`- **[${item.timestamp}]** ${item.text}`);
      }
      lines.push('');
    }
    if (s.keywords?.length) {
      lines.push(`**Topics:** ${s.keywords.map((k) => `#${k}`).join(' ')}`);
    }
    return lines.join('\n');
  }

  function downloadFile(filename, content, mime = 'text/plain') {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function runSummarize(options = {}) {
    summarizeBtn.disabled = true;
    refreshBtn.disabled = true;
    showLoading('Extracting transcript & generating summary…');
    try {
      const resp = await sendToTab({
        type: 'YTS_FETCH_AND_SUMMARIZE',
        options: { length: currentLength, ...options }
      });
      if (!resp || !resp.ok) {
        showError(resp?.error || 'Failed to summarize video.');
        return;
      }
      currentState.summary = resp.summary;
      currentState.metadata = resp.metadata;
      currentState.segments = resp.segments || [];
      currentState.availableTracks = resp.availableTracks || [];
      currentState.activeTrackLang = resp.activeTrackLang;
      if (resp.metadata?.title) {
        videoTitleEl.textContent = resp.metadata.title;
      }
      renderSummary();
      renderTranscript(transcriptSearch.value);
    } catch (err) {
      showError(err.message);
    } finally {
      summarizeBtn.disabled = false;
      refreshBtn.disabled = false;
    }
  }

  async function startLiveAudio() {
    try {
      const resp = await sendToTab({ type: 'YTS_START_LIVE_TRANSCRIBE' });
      if (!resp?.ok) {
        showError(resp?.error || 'Could not start live audio transcription.');
        return;
      }
      currentState.isTranscribing = true;
      summaryError.classList.add('hidden');
      renderSummary();
    } catch (err) {
      showError(err.message);
    }
  }

  // --- Event Listeners ---

  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
      document
        .querySelectorAll('.tab-panel')
        .forEach((p) => p.classList.toggle('active', p.id === `tab-${target}`));
    });
  });

  // Timestamp click delegation
  document.body.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-seek]');
    if (!btn) return;
    const seconds = Number(btn.getAttribute('data-seek'));
    sendToTab({ type: 'YTS_SEEK_TO', seconds }).catch(() => {});
  });

  lengthPills.addEventListener('click', (e) => {
    const pill = e.target.closest('.pill');
    if (!pill) return;
    setLengthPill(pill.dataset.length);
    if (currentState.segments.length > 0) {
      runSummarize({ length: currentLength });
    }
  });

  trackSelect.addEventListener('change', () => {
    runSummarize({ lang: trackSelect.value, forceRefresh: true });
  });

  summarizeBtn.addEventListener('click', () => runSummarize());
  refreshBtn.addEventListener('click', () => runSummarize({ forceRefresh: true }));
  liveTranscribeBtn.addEventListener('click', startLiveAudio);
  errorLiveBtn.addEventListener('click', startLiveAudio);

  stopLiveBtn.addEventListener('click', async () => {
    try {
      const resp = await sendToTab({ type: 'YTS_STOP_LIVE_TRANSCRIBE' });
      currentState.isTranscribing = false;
      currentState.segments = resp?.segments || currentState.segments;
      if (currentState.segments.length === 0) {
        showError('No speech was captured. Make sure the video is playing with audible speech.');
        return;
      }
      await runSummarize();
    } catch (err) {
      showError(err.message);
    }
  });

  copySummaryBtn.addEventListener('click', () => {
    const text = buildMarkdownSummary();
    navigator.clipboard.writeText(text).then(() => {
      copySummaryBtn.textContent = '✓ Copied!';
      setTimeout(() => (copySummaryBtn.textContent = '📋 Copy Summary'), 1400);
    });
  });

  downloadSummaryBtn.addEventListener('click', () => {
    const slug = (currentState.metadata?.title || 'youtube-summary')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 45);
    downloadFile(`${slug}-summary.md`, buildMarkdownSummary(), 'text/markdown');
  });

  transcriptSearch.addEventListener('input', () => {
    renderTranscript(transcriptSearch.value);
  });

  copyTranscriptBtn.addEventListener('click', () => {
    const text = T.mergeSegmentsIntoParagraphs(currentState.segments)
      .map((p) => `[${p.timestamp}] ${p.text}`)
      .join('\n\n');
    if (!text) return;
    navigator.clipboard.writeText(text).then(() => {
      copyTranscriptBtn.textContent = '✓';
      setTimeout(() => (copyTranscriptBtn.textContent = 'Copy'), 1200);
    });
  });

  downloadTranscriptBtn.addEventListener('click', () => {
    const text = T.mergeSegmentsIntoParagraphs(currentState.segments)
      .map((p) => `[${p.timestamp}] ${p.text}`)
      .join('\n\n');
    if (!text) return;
    downloadFile('youtube-transcript.txt', text, 'text/plain');
  });

  askForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = askInput.value.trim();
    if (!q) return;

    askResult.classList.remove('hidden');
    askResult.textContent = 'Searching video transcript…';

    try {
      const resp = await sendToTab({ type: 'YTS_ASK_QUESTION', question: q });
      if (!resp?.ok) {
        askResult.textContent = resp?.error || 'Could not answer question.';
        return;
      }
      const { answer, matches } = resp.result;
      if (matches && matches.length > 0) {
        askResult.innerHTML = `
          <div>${escapeHtml(answer)}</div>
          <div class="ask-matches">
            ${matches
              .map(
                (m) => `
              <div class="takeaway-item">
                <button class="ts-btn" data-seek="${m.time}">${escapeHtml(m.timestamp)}</button>
                <span>${escapeHtml(m.text)}</span>
              </div>`
              )
              .join('')}
          </div>`;
      } else {
        askResult.innerHTML = linkifyTimestamps(answer);
      }
    } catch (err) {
      askResult.textContent = err.message;
    }
  });

  providerSelect.addEventListener('change', () => {
    apiKeyField.classList.toggle('hidden', providerSelect.value === 'local');
  });

  settingsForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const settings = {
      provider: providerSelect.value,
      apiKey: apiKeyInput.value.trim(),
      summaryLength: defaultLengthSelect.value,
      preferredLang: preferredLangInput.value.trim() || 'en',
      showSidebarWidget: showWidgetCheckbox.checked
    };
    await sendToBg({ type: 'YTS_SAVE_SETTINGS', settings });
    setLengthPill(settings.summaryLength);
    sendToTab({ type: 'YTS_SETTINGS_UPDATED' }).catch(() => {});
    settingsSavedMsg.classList.remove('hidden');
    setTimeout(() => settingsSavedMsg.classList.add('hidden'), 1800);
  });

  openYoutubeBtn.addEventListener('click', () => {
    chrome.tabs.create({ url: 'https://www.youtube.com' });
  });

  // Live audio progress updates from content script
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'YTS_LIVE_PROGRESS' && currentState.isTranscribing) {
      if (msg.lastSegment) {
        currentState.segments.push(msg.lastSegment);
        renderTranscript(transcriptSearch.value);
      }
      liveCountText.textContent = `Listening to audio… (${msg.count} segment${
        msg.count === 1 ? '' : 's'
      })`;
    }
  });

  // --- Initialization ---

  async function init() {
    // Load settings
    const settingsResp = await sendToBg({ type: 'YTS_GET_SETTINGS' });
    if (settingsResp?.ok && settingsResp.settings) {
      const st = settingsResp.settings;
      providerSelect.value = st.provider || 'local';
      apiKeyInput.value = st.apiKey || '';
      defaultLengthSelect.value = st.summaryLength || 'standard';
      preferredLangInput.value = st.preferredLang || 'en';
      showWidgetCheckbox.checked = st.showSidebarWidget !== false;
      apiKeyField.classList.toggle('hidden', providerSelect.value === 'local');
      setLengthPill(st.summaryLength || 'standard');
    }

    // Check active tab
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const videoId = tab?.url ? T.extractVideoId(tab.url) : null;

    if (!tab || !videoId) {
      videoTitleEl.textContent = 'Not on a YouTube video';
      notYoutubeView.classList.remove('hidden');
      mainView.classList.add('hidden');
      return;
    }

    activeTabId = tab.id;
    notYoutubeView.classList.add('hidden');
    mainView.classList.remove('hidden');
    videoTitleEl.textContent = (tab.title || 'YouTube Video').replace(/\s*-\s*YouTube$/, '');

    try {
      const stateResp = await sendToTab({ type: 'YTS_GET_STATE' });
      if (stateResp?.ok && stateResp.state) {
        currentState = stateResp.state;
        if (currentState.metadata?.title) {
          videoTitleEl.textContent = currentState.metadata.title;
        }
        renderSummary();
        renderTranscript();
      }
    } catch (err) {
      showError(err.message);
    }
  }

  init();
})();
