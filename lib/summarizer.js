/**
 * YouTube Transcript Summarizer Engine
 * - Local extractive NLP summarizer (TF-IDF + cue/position/title weighting + MMR diversity)
 * - Prompt builders & parsers for optional Gemini / OpenAI abstractive summarization & Q&A
 * Dual-compatible: Browser global (globalThis.YTS_Summarizer) & CommonJS (Node tests).
 */
(function (root) {
  'use strict';

  const STOPWORDS = new Set([
    'a', 'about', 'above', 'after', 'again', 'against', 'all', 'also', 'am', 'an', 'and', 'any',
    'are', 'as', 'at', 'be', 'because', 'been', 'before', 'being', 'below', 'between', 'both',
    'but', 'by', 'can', 'could', 'did', 'do', 'does', 'doing', 'down', 'during', 'each', 'few',
    'for', 'from', 'further', 'get', 'got', 'had', 'has', 'have', 'having', 'he', 'her', 'here',
    'hers', 'herself', 'him', 'himself', 'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its',
    'itself', 'just', 'know', 'like', 'make', 'me', 'more', 'most', 'my', 'myself', 'no', 'nor',
    'not', 'now', 'of', 'off', 'on', 'once', 'one', 'only', 'or', 'other', 'our', 'ours', 'out',
    'over', 'own', 'really', 'right', 'said', 'same', 'say', 'see', 'she', 'should', 'so', 'some',
    'such', 'than', 'that', 'the', 'their', 'theirs', 'them', 'themselves', 'then', 'there',
    'these', 'they', 'thing', 'things', 'think', 'this', 'those', 'through', 'to', 'too', 'uh',
    'um', 'under', 'until', 'up', 'very', 'want', 'was', 'way', 'we', 'well', 'were', 'what',
    'when', 'where', 'which', 'while', 'who', 'whom', 'why', 'will', 'with', 'would', 'yeah',
    'yes', 'you', 'your', 'yours', 'yourself', 'going', 'gonna', 'actually', 'basically',
    'literally', 'okay', 'ok', 'guys', 'hey', 'welcome', 'back', 'channel', 'video', 'subscribe',
    'dont', "don't", 'cant', "can't", 'wont', "won't", 'thats', "that's", 'theres', "there's",
    'youre', "you're", 'were', 'ive', "i've", 'im', "i'm", 'its', "it's", 'lets', "let's",
    'many', 'much', 'along', 'around', 'across', 'toward', 'towards', 'within', 'without',
    'every', 'another', 'still', 'even', 'also', 'already', 'always', 'never', 'often',
    'today', 'here', 'there', 'first', 'second', 'third', 'next', 'last', 'part', 'time'
  ]);

  const CUE_PHRASES = [
    'in summary', 'to summarize', 'the key', 'most important', 'main point', 'takeaway',
    'in conclusion', 'finally', 'first', 'second', 'third', 'the reason', 'how to',
    'the best', 'remember', 'important to', 'essentially', 'the goal', 'result is',
    'this means', 'for example', 'step one', 'tip is', 'secret is', 'biggest mistake',
    'what matters', 'bottom line'
  ];

  function formatTs(seconds) {
    if (root.YTS_Transcript && root.YTS_Transcript.formatTimestamp) {
      return root.YTS_Transcript.formatTimestamp(seconds);
    }
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    return `${mins}:${String(secs).padStart(2, '0')}`;
  }

  function tokenize(text) {
    return String(text || '')
      .toLowerCase()
      .replace(/['’]s\b/g, '')
      .replace(/[^\p{L}\p{N}'\s-]/gu, ' ')
      .split(/\s+/)
      .map((w) => w.replace(/^['-]+|['-]+$/g, ''))
      .filter((w) => w.length > 2 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
  }

  /**
   * Converts timestamped transcript segments into clean sentence-like units with timestamps.
   * Handles both well-punctuated manual captions and unpunctuated auto-generated captions.
   */
  function buildTimestampedSentences(segments) {
    if (!Array.isArray(segments) || segments.length === 0) return [];

    // First concatenate with marker tracking so each word maps back to a start time
    const timedWords = [];
    for (const seg of segments) {
      const words = String(seg.text || '').trim().split(/\s+/).filter(Boolean);
      for (const w of words) {
        timedWords.push({ word: w, start: Number(seg.start) || 0 });
      }
    }
    if (timedWords.length === 0) return [];

    const sentences = [];
    let buf = [];
    let bufStart = timedWords[0].start;

    const flush = () => {
      if (buf.length === 0) return;
      let text = buf.join(' ').trim();
      if (text.length < 18) {
        buf = [];
        return;
      }
      // Capitalize first letter and ensure clean ending punctuation
      text = text.charAt(0).toUpperCase() + text.slice(1);
      if (!/[.!?]$/.test(text)) {
        text += '.';
      }
      sentences.push({
        index: sentences.length,
        start: bufStart,
        timestamp: formatTs(bufStart),
        text
      });
      buf = [];
    };

    for (let i = 0; i < timedWords.length; i++) {
      const item = timedWords[i];
      if (buf.length === 0) {
        bufStart = item.start;
      }
      buf.push(item.word);

      const endsPunct = /[.!?]["']?$/.test(item.word);
      const nextGap = i + 1 < timedWords.length ? timedWords[i + 1].start - item.start : 0;

      // Break on sentence punctuation, large pause, or long unpunctuated run (ASR captions)
      if ((endsPunct && buf.length >= 6) || (nextGap >= 4.5 && buf.length >= 8) || buf.length >= 26) {
        flush();
      }
    }
    flush();

    // Fallback for very short videos / Shorts where total text is under 18 chars
    if (sentences.length === 0 && timedWords.length > 0) {
      let text = timedWords.map((w) => w.word).join(' ').trim();
      text = text.charAt(0).toUpperCase() + text.slice(1);
      if (!/[.!?]$/.test(text)) text += '.';
      sentences.push({
        index: 0,
        start: timedWords[0].start,
        timestamp: formatTs(timedWords[0].start),
        text
      });
    }

    return sentences;
  }

  function jaccardSimilarity(setA, setB) {
    if (setA.size === 0 || setB.size === 0) return 0;
    let intersection = 0;
    for (const item of setA) {
      if (setB.has(item)) intersection++;
    }
    const union = setA.size + setB.size - intersection;
    return union === 0 ? 0 : intersection / union;
  }

  /**
   * Local extractive summarizer (runs 100% locally with zero API keys).
   */
  function summarizeLocal(segments, metadata = {}, options = {}) {
    const length = options.length || 'standard'; // 'brief' | 'standard' | 'detailed'
    const takeawayCountMap = { brief: 4, standard: 6, detailed: 8 };
    const paragraphSentMap = { brief: 4, standard: 6, detailed: 8 };
    const targetTakeaways = takeawayCountMap[length] || 6;
    const targetParagraphSents = paragraphSentMap[length] || 6;

    const sentences = buildTimestampedSentences(segments);
    const fullText = segments.map((s) => s.text || '').join(' ').trim();
    const wordCount = fullText ? fullText.split(/\s+/).filter(Boolean).length : 0;
    const videoDurationSec =
      Number(metadata.durationSec) ||
      (segments.length > 0
        ? Math.ceil((segments[segments.length - 1].start || 0) + (segments[segments.length - 1].duration || 5))
        : 0);

    if (sentences.length === 0) {
      return {
        mode: 'local',
        tldr: 'No transcript text was available to summarize.',
        takeaways: [],
        keywords: [],
        stats: {
          wordCount: 0,
          videoDurationSec,
          readingTimeMin: 0,
          timeSavedMin: 0
        }
      };
    }

    // Tokenize sentences & build TF + DF
    const docFreq = new Map();
    const totalFreq = new Map();
    const sentTokens = sentences.map((s) => {
      const tokens = tokenize(s.text);
      const unique = new Set(tokens);
      for (const t of unique) {
        docFreq.set(t, (docFreq.get(t) || 0) + 1);
      }
      for (const t of tokens) {
        totalFreq.set(t, (totalFreq.get(t) || 0) + 1);
      }
      return { tokens, unique };
    });

    const N = sentences.length;
    const titleTokens = new Set(tokenize(metadata.title || ''));

    // Score each sentence using TF-IDF + position + cue phrases + title overlap
    const scored = sentences.map((s, idx) => {
      const { tokens, unique } = sentTokens[idx];
      if (tokens.length === 0) {
        return { ...s, score: 0, unique };
      }

      let tfidfSum = 0;
      for (const t of tokens) {
        const tf = 1 + Math.log(totalFreq.get(t) || 1);
        const idf = Math.log((N + 1) / ((docFreq.get(t) || 0) + 1)) + 1;
        tfidfSum += tf * idf;
      }
      // Normalize gently by length so medium-length informative sentences win
      let score = tfidfSum / Math.pow(tokens.length, 0.65);

      // Position weighting: intro and conclusion often state thesis/summary
      const relPos = idx / Math.max(1, N - 1);
      if (relPos < 0.12) score *= 1.22;
      else if (relPos > 0.88) score *= 1.15;

      // Title overlap boost
      if (titleTokens.size > 0) {
        let overlap = 0;
        for (const t of unique) {
          if (titleTokens.has(t)) overlap++;
        }
        score *= 1 + Math.min(0.45, overlap * 0.15);
      }

      // Cue phrase boost
      const lower = s.text.toLowerCase();
      for (const cue of CUE_PHRASES) {
        if (lower.includes(cue)) {
          score *= 1.18;
          break;
        }
      }

      // Penalize sponsor/CTA boilerplate
      if (/\b(sponsor|patreon|merch|bell icon|hit subscribe|like and subscribe|promo code|discount code)\b/i.test(lower)) {
        score *= 0.35;
      }

      return { ...s, score, unique };
    });

    // Maximal Marginal Relevance (MMR) selection covering the whole video
    const selected = [];
    const candidates = [...scored].sort((a, b) => b.score - a.score);
    const maxScore = candidates[0]?.score || 1;
    const desiredTotal = Math.min(sentences.length, targetParagraphSents + targetTakeaways);

    while (selected.length < desiredTotal && candidates.length > 0) {
      let bestIdx = 0;
      let bestMmr = -Infinity;

      for (let i = 0; i < candidates.length; i++) {
        const cand = candidates[i];
        const relevance = cand.score / maxScore;
        let maxSim = 0;
        for (const sel of selected) {
          const sim = jaccardSimilarity(cand.unique, sel.unique);
          if (sim > maxSim) maxSim = sim;
        }
        // Encourage temporal spread across the video
        let tooClosePenalty = 0;
        for (const sel of selected) {
          if (Math.abs(cand.index - sel.index) <= 1) {
            tooClosePenalty = 0.15;
            break;
          }
        }
        const mmr = 0.72 * relevance - 0.28 * maxSim - tooClosePenalty;
        if (mmr > bestMmr) {
          bestMmr = mmr;
          bestIdx = i;
        }
      }

      selected.push(candidates.splice(bestIdx, 1)[0]);
    }

    // Build a cohesive full-video summary paragraph from evenly-spread top sentences across the video
    const summaryPool = [...selected]
      .slice(0, Math.min(targetParagraphSents, selected.length))
      .sort((a, b) => a.start - b.start);

    const tldr = summaryPool.map((s) => s.text).join(' ');

    // Build Key Takeaways from remaining distinct highlights (falling back to summaryPool on very short videos)
    const remaining = selected.slice(summaryPool.length);
    const takeawaySource =
      remaining.length >= Math.min(3, targetTakeaways)
        ? remaining.slice(0, targetTakeaways)
        : selected.slice(0, Math.min(targetTakeaways, selected.length));
    const chronological = [...takeawaySource].sort((a, b) => a.start - b.start);

    // Extract top keywords by TF * IDF
    const keywordScores = [];
    for (const [term, freq] of totalFreq.entries()) {
      if (freq < 2 && N > 8) continue;
      const df = docFreq.get(term) || 1;
      const score = freq * (Math.log((N + 1) / (df + 1)) + 1) * (titleTokens.has(term) ? 1.6 : 1);
      keywordScores.push({ term, score });
    }
    keywordScores.sort((a, b) => b.score - a.score);
    const keywords = keywordScores.slice(0, 7).map((k) => k.term);

    const summaryWords = (tldr + ' ' + chronological.map((t) => t.text).join(' '))
      .split(/\s+/)
      .filter(Boolean).length;
    const readingTimeMin = Math.max(1, Math.round(summaryWords / 200));
    const videoMin = Math.round(videoDurationSec / 60);
    const timeSavedMin = Math.max(0, videoMin - readingTimeMin);
    const sections = buildSections(segments, metadata);

    return {
      mode: 'local',
      tldr,
      takeaways: chronological.map((s) => ({
        time: Math.floor(s.start),
        timestamp: s.timestamp,
        text: s.text
      })),
      sections,
      keywords,
      stats: {
        wordCount,
        videoDurationSec,
        readingTimeMin,
        timeSavedMin
      }
    };
  }

  /**
   * Splits a video transcript into chronological sections, each with a generated title,
   * time range, concise summary, and full section text.
   */
  function buildSections(segments, metadata = {}) {
    if (!Array.isArray(segments) || segments.length === 0) return [];

    const totalStart = Number(segments[0].start) || 0;
    const lastSeg = segments[segments.length - 1];
    const totalEnd = Math.max(
      Number(metadata.durationSec) || 0,
      (Number(lastSeg.start) || 0) + (Number(lastSeg.duration) || 5)
    );
    const totalDuration = Math.max(1, totalEnd - totalStart);

    // Choose 3 to 6 sections depending on video length
    let numSections = 4;
    if (totalDuration < 120) numSections = 2;
    else if (totalDuration < 360) numSections = 3;
    else if (totalDuration < 900) numSections = 4;
    else if (totalDuration < 1800) numSections = 5;
    else numSections = 6;

    if (segments.length < numSections) {
      numSections = Math.max(1, segments.length);
    }

    const bucketSize = totalDuration / numSections;
    const buckets = Array.from({ length: numSections }, () => []);

    for (const seg of segments) {
      const rel = Math.max(0, (Number(seg.start) || 0) - totalStart);
      const idx = Math.min(numSections - 1, Math.floor(rel / bucketSize));
      buckets[idx].push(seg);
    }

    const nonEmptyBuckets = buckets.filter((b) => b.length > 0);
    const globalFreq = new Map();
    for (const seg of segments) {
      for (const t of tokenize(seg.text)) {
        globalFreq.set(t, (globalFreq.get(t) || 0) + 1);
      }
    }

    const capitalize = (w) => (w ? w.charAt(0).toUpperCase() + w.slice(1) : '');

    return nonEmptyBuckets.map((bucket, idx) => {
      const start = Math.floor(Number(bucket[0].start) || 0);
      const bucketLast = bucket[bucket.length - 1];
      const end = Math.floor((Number(bucketLast.start) || start) + (Number(bucketLast.duration) || 3));
      const fullText = bucket.map((s) => s.text).join(' ').replace(/\s{2,}/g, ' ').trim();

      // Compute distinctive terms for this section's title
      const localFreq = new Map();
      for (const seg of bucket) {
        for (const t of tokenize(seg.text)) {
          localFreq.set(t, (localFreq.get(t) || 0) + 1);
        }
      }
      const rankedTerms = Array.from(localFreq.entries())
        .map(([term, lf]) => ({
          term,
          score: lf * (1 + lf / Math.max(1, globalFreq.get(term) || 1))
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 3)
        .map((x) => capitalize(x.term));

      const title =
        rankedTerms.length >= 2
          ? `${rankedTerms[0]} & ${rankedTerms[1]}`
          : rankedTerms[0] || `Part ${idx + 1}`;

      // Pick the 1-2 most informative sentences in this section for its summary
      const sents = buildTimestampedSentences(bucket);
      let summary = '';
      if (sents.length <= 2) {
        summary = sents.map((s) => s.text).join(' ');
      } else {
        const scoredSents = sents.map((s, si) => {
          const toks = tokenize(s.text);
          let sc = 0;
          for (const t of toks) sc += localFreq.get(t) || 0;
          sc = toks.length ? sc / Math.pow(toks.length, 0.6) : 0;
          if (si === 0) sc *= 1.15;
          if (/\b(sponsor|patreon|merch|subscribe|promo code)\b/i.test(s.text)) sc *= 0.3;
          return { ...s, sc };
        });
        const best = scoredSents
          .sort((a, b) => b.sc - a.sc)
          .slice(0, 2)
          .sort((a, b) => a.index - b.index);
        summary = best.map((s) => s.text).join(' ');
      }

      return {
        index: idx + 1,
        start,
        end,
        startTimestamp: formatTs(start),
        endTimestamp: formatTs(end),
        rangeLabel: `${formatTs(start)} – ${formatTs(end)}`,
        title,
        summary: summary || fullText.slice(0, 220),
        fullText
      };
    });
  }

  /**
   * Formats a compact timestamped transcript string for LLM prompts (capped to avoid token overflow).
   */
  function formatTranscriptForPrompt(segments, maxChars = 28000) {
    if (!Array.isArray(segments) || segments.length === 0) return '';
    const lines = [];
    let total = 0;
    // Group every ~4 segments to keep timestamps readable and compact
    for (let i = 0; i < segments.length; i += 4) {
      const chunk = segments.slice(i, i + 4);
      const ts = formatTs(chunk[0].start);
      const text = chunk.map((c) => c.text).join(' ');
      const line = `[${ts}] ${text}`;
      if (total + line.length > maxChars) {
        lines.push('...[transcript truncated for length]');
        break;
      }
      lines.push(line);
      total += line.length + 1;
    }
    return lines.join('\n');
  }

  function buildAiPrompt(segments, metadata = {}, options = {}) {
    const length = options.length || 'standard';
    const bulletGuide =
      length === 'brief'
        ? '3 to 4 concise takeaways'
        : length === 'detailed'
        ? '7 to 10 detailed takeaways'
        : '5 to 6 clear takeaways';

    const transcriptText = formatTranscriptForPrompt(segments);
    return `You are an expert YouTube video summarizer. Summarize the following video transcript clearly and accurately so the viewer understands the core content without watching the full video.

Video Title: ${metadata.title || 'Unknown'}
Channel: ${metadata.author || 'Unknown'}

Return ONLY valid JSON (no markdown fences, no extra prose) matching this exact schema:
{
  "tldr": "A crisp 2-3 sentence executive summary of the entire video.",
  "takeaways": [
    { "time": 42, "timestamp": "0:42", "text": "Concise key point from this part of the video." }
  ],
  "keywords": ["topic1", "topic2", "topic3", "topic4", "topic5"]
}

Guidelines:
- Include ${bulletGuide} ordered chronologically.
- "time" must be an integer number of seconds matching the timestamp where that point appears in the transcript.
- Ignore sponsor reads, subscribe reminders, and filler chatter.

Transcript:
${transcriptText}`;
  }

  function buildQaPrompt(segments, metadata = {}, question = '') {
    const transcriptText = formatTranscriptForPrompt(segments, 24000);
    return `You are a helpful assistant answering a user's question based ONLY on the following YouTube video transcript. Cite timestamps like [1:23] when relevant. Be concise and direct.

Video Title: ${metadata.title || 'Unknown'}
Question: ${question}

Transcript:
${transcriptText}`;
  }

  function parseAiSummaryResponse(rawText, metadata = {}, wordCount = 0) {
    const videoDurationSec = Number(metadata.durationSec) || 0;
    let parsed = null;

    try {
      const cleaned = String(rawText || '')
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, '');
      parsed = JSON.parse(cleaned);
    } catch {
      // Fallback: try extracting first JSON object
      const match = String(rawText || '').match(/\{[\s\S]*\}/);
      if (match) {
        try {
          parsed = JSON.parse(match[0]);
        } catch {
          parsed = null;
        }
      }
    }

    if (!parsed || typeof parsed !== 'object') {
      return {
        mode: 'ai',
        tldr: String(rawText || 'Summary generated.').trim(),
        takeaways: [],
        keywords: [],
        stats: {
          wordCount,
          videoDurationSec,
          readingTimeMin: 1,
          timeSavedMin: Math.max(0, Math.round(videoDurationSec / 60) - 1)
        }
      };
    }

    const takeaways = Array.isArray(parsed.takeaways)
      ? parsed.takeaways
          .filter((t) => t && t.text)
          .map((t) => {
            const time = Math.max(0, Math.floor(Number(t.time) || 0));
            return {
              time,
              timestamp: t.timestamp || formatTs(time),
              text: String(t.text).trim()
            };
          })
      : [];

    const keywords = Array.isArray(parsed.keywords)
      ? parsed.keywords.map((k) => String(k).trim()).filter(Boolean).slice(0, 8)
      : [];

    const tldr = String(parsed.tldr || '').trim();
    const summaryWords = (tldr + ' ' + takeaways.map((t) => t.text).join(' '))
      .split(/\s+/)
      .filter(Boolean).length;
    const readingTimeMin = Math.max(1, Math.round(summaryWords / 200));
    const timeSavedMin = Math.max(0, Math.round(videoDurationSec / 60) - readingTimeMin);

    return {
      mode: 'ai',
      tldr,
      takeaways,
      keywords,
      stats: {
        wordCount,
        videoDurationSec,
        readingTimeMin,
        timeSavedMin
      }
    };
  }

  const api = {
    summarizeLocal,
    buildSections,
    buildTimestampedSentences,
    buildAiPrompt,
    buildQaPrompt,
    parseAiSummaryResponse
  };

  root.YTS_Summarizer = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
