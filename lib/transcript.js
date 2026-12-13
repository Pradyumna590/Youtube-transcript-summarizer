/**
 * YouTube Transcript Parser & Utilities
 * Dual-compatible: Browser global (globalThis.YTS_Transcript) & CommonJS (Node tests).
 */
(function (root) {
  'use strict';

  function formatTimestamp(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    if (hrs > 0) {
      return `${hrs}:${pad(mins)}:${pad(secs)}`;
    }
    return `${mins}:${pad(secs)}`;
  }

  function parseTimestampToSeconds(ts) {
    if (!ts) return 0;
    const parts = String(ts)
      .trim()
      .split(':')
      .map((p) => parseInt(p, 10));
    if (parts.some((n) => Number.isNaN(n))) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return parts[0] || 0;
  }

  function decodeHtmlEntities(str) {
    if (!str) return '';
    return String(str)
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&apos;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
      .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }

  function cleanTranscriptText(text) {
    if (!text) return '';
    return decodeHtmlEntities(text)
      .replace(/\r?\n+/g, ' ')
      .replace(/\[(music|applause|laughter|cheering|silence|inaudible)\]/gi, '')
      .replace(/♪+/g, '')
      .replace(/\b(uh+|um+|erm+|hmm+)\b[,.]?/gi, '')
      .replace(/\s+([,.;!?])/g, '$1')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  /**
   * Parses YouTube timedtext JSON3 format (`fmt=json3`).
   */
  function parseJson3Transcript(jsonData) {
    if (!jsonData || !Array.isArray(jsonData.events)) {
      return [];
    }
    const segments = [];
    for (const ev of jsonData.events) {
      if (!Array.isArray(ev.segs)) continue;
      const raw = ev.segs.map((s) => s.utf8 || '').join('');
      const text = cleanTranscriptText(raw);
      if (!text) continue;
      const start = (Number(ev.tStartMs) || 0) / 1000;
      const duration = (Number(ev.dDurationMs) || 0) / 1000;
      segments.push({ start, duration, text });
    }
    return deduplicateSegments(segments);
  }

  /**
   * Parses YouTube timedtext XML format (`<text start="..." dur="...">` or `<p t="..." d="...">`).
   */
  function parseXmlTranscript(xmlString) {
    if (!xmlString || typeof xmlString !== 'string') {
      return [];
    }
    const segments = [];

    // Standard <text start="1.23" dur="2.34">...</text>
    const textRegex = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    let match;
    while ((match = textRegex.exec(xmlString)) !== null) {
      const attrs = match[1];
      const body = match[2];
      const startMatch = attrs.match(/start="([\d.]+)"/i);
      const durMatch = attrs.match(/dur="([\d.]+)"/i);
      const text = cleanTranscriptText(body.replace(/<[^>]+>/g, ' '));
      if (!text) continue;
      segments.push({
        start: startMatch ? parseFloat(startMatch[1]) : 0,
        duration: durMatch ? parseFloat(durMatch[1]) : 0,
        text
      });
    }

    if (segments.length > 0) {
      return deduplicateSegments(segments);
    }

    // Newer srv3 XML <p t="1230" d="2340"><s>...</s></p>
    const pRegex = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    while ((match = pRegex.exec(xmlString)) !== null) {
      const attrs = match[1];
      const body = match[2];
      const tMatch = attrs.match(/\bt="(\d+)"/i);
      const dMatch = attrs.match(/\bd="(\d+)"/i);
      const text = cleanTranscriptText(body.replace(/<[^>]+>/g, ' '));
      if (!text) continue;
      segments.push({
        start: tMatch ? parseInt(tMatch[1], 10) / 1000 : 0,
        duration: dMatch ? parseInt(dMatch[1], 10) / 1000 : 0,
        text
      });
    }

    return deduplicateSegments(segments);
  }

  /**
   * Removes exact consecutive duplicate lines that sometimes appear in ASR captions.
   */
  function deduplicateSegments(segments) {
    const out = [];
    for (const seg of segments) {
      if (out.length > 0 && out[out.length - 1].text.toLowerCase() === seg.text.toLowerCase()) {
        continue;
      }
      out.push(seg);
    }
    return out;
  }

  /**
   * Groups short caption snippets into readable timestamped paragraphs.
   */
  function mergeSegmentsIntoParagraphs(segments, maxGapSec = 4, maxWords = 65) {
    if (!Array.isArray(segments) || segments.length === 0) return [];
    const paragraphs = [];
    let current = null;

    for (const seg of segments) {
      const segWords = seg.text.split(/\s+/).filter(Boolean).length;
      if (!current) {
        current = {
          start: seg.start,
          timestamp: formatTimestamp(seg.start),
          text: seg.text,
          wordCount: segWords,
          lastEnd: seg.start + (seg.duration || 2)
        };
        continue;
      }

      const gap = seg.start - current.lastEnd;
      const endsSentence = /[.!?]$/.test(current.text);
      const shouldBreak =
        gap > maxGapSec ||
        current.wordCount + segWords > maxWords ||
        (endsSentence && current.wordCount >= 35);

      if (shouldBreak) {
        paragraphs.push({
          start: current.start,
          timestamp: current.timestamp,
          text: current.text
        });
        current = {
          start: seg.start,
          timestamp: formatTimestamp(seg.start),
          text: seg.text,
          wordCount: segWords,
          lastEnd: seg.start + (seg.duration || 2)
        };
      } else {
        current.text += ' ' + seg.text;
        current.wordCount += segWords;
        current.lastEnd = Math.max(current.lastEnd, seg.start + (seg.duration || 2));
      }
    }

    if (current) {
      paragraphs.push({
        start: current.start,
        timestamp: current.timestamp,
        text: current.text
      });
    }
    return paragraphs;
  }

  function buildFullText(segments) {
    if (!Array.isArray(segments) || segments.length === 0) return '';
    return segments.map((s) => s.text).join(' ').replace(/\s{2,}/g, ' ').trim();
  }

  /**
   * Selects the best caption track from YouTube's captionTracks list.
   * Prefers manual captions in the preferred language, then auto-generated in preferred language,
   * then English, then first available.
   */
  function pickBestCaptionTrack(tracks, preferredLang = 'en') {
    if (!Array.isArray(tracks) || tracks.length === 0) return null;
    const pref = (preferredLang || 'en').toLowerCase();

    const isManual = (t) => t.kind !== 'asr';
    const matchesLang = (t, lang) => {
      const code = (t.languageCode || '').toLowerCase();
      return code === lang || code.startsWith(lang + '-');
    };

    return (
      tracks.find((t) => matchesLang(t, pref) && isManual(t)) ||
      tracks.find((t) => matchesLang(t, pref)) ||
      tracks.find((t) => matchesLang(t, 'en') && isManual(t)) ||
      tracks.find((t) => matchesLang(t, 'en')) ||
      tracks.find((t) => isManual(t)) ||
      tracks[0]
    );
  }

  function estimateReadingMinutes(wordCount) {
    const words = Math.max(0, Number(wordCount) || 0);
    return Math.max(1, Math.round(words / 220));
  }

  function extractVideoId(url) {
    if (!url) return null;
    try {
      const u = new URL(url);
      if (u.hostname.includes('youtu.be')) {
        return u.pathname.replace(/^\//, '').split('/')[0] || null;
      }
      if (u.searchParams.has('v')) {
        return u.searchParams.get('v');
      }
      const shortsMatch = u.pathname.match(/\/shorts\/([a-zA-Z0-9_-]{11})/);
      if (shortsMatch) return shortsMatch[1];
      const embedMatch = u.pathname.match(/\/embed\/([a-zA-Z0-9_-]{11})/);
      if (embedMatch) return embedMatch[1];
    } catch {
      return null;
    }
    return null;
  }

  const api = {
    formatTimestamp,
    parseTimestampToSeconds,
    decodeHtmlEntities,
    cleanTranscriptText,
    parseJson3Transcript,
    parseXmlTranscript,
    mergeSegmentsIntoParagraphs,
    buildFullText,
    pickBestCaptionTrack,
    estimateReadingMinutes,
    extractVideoId
  };

  root.YTS_Transcript = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
