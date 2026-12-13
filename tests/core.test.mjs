import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const Transcript = require(path.join(rootDir, 'lib', 'transcript.js'));
const Summarizer = require(path.join(rootDir, 'lib', 'summarizer.js'));

test('manifest.json is valid Manifest V3 and all referenced assets exist', () => {
  const manifestPath = path.join(rootDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.name);
  assert.ok(fs.existsSync(path.join(rootDir, manifest.action.default_popup)));
  assert.ok(fs.existsSync(path.join(rootDir, manifest.background.service_worker)));

  for (const iconPath of Object.values(manifest.icons)) {
    assert.ok(fs.existsSync(path.join(rootDir, iconPath)), `Missing icon: ${iconPath}`);
  }

  for (const cs of manifest.content_scripts) {
    for (const jsFile of cs.js || []) {
      assert.ok(fs.existsSync(path.join(rootDir, jsFile)), `Missing content script: ${jsFile}`);
    }
    for (const cssFile of cs.css || []) {
      assert.ok(fs.existsSync(path.join(rootDir, cssFile)), `Missing content CSS: ${cssFile}`);
    }
  }
});

test('extractVideoId handles watch, shorts, embed, and youtu.be URLs', () => {
  assert.equal(Transcript.extractVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(Transcript.extractVideoId('https://www.youtube.com/shorts/abcdefghijk'), 'abcdefghijk');
  assert.equal(Transcript.extractVideoId('https://youtu.be/dQw4w9WgXcQ?t=42'), 'dQw4w9WgXcQ');
  assert.equal(Transcript.extractVideoId('https://www.youtube.com/embed/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(Transcript.extractVideoId('https://www.youtube.com/'), null);
});

test('formatTimestamp and parseTimestampToSeconds round-trip accurately', () => {
  assert.equal(Transcript.formatTimestamp(0), '0:00');
  assert.equal(Transcript.formatTimestamp(65), '1:05');
  assert.equal(Transcript.formatTimestamp(3661), '1:01:01');
  assert.equal(Transcript.parseTimestampToSeconds('0:00'), 0);
  assert.equal(Transcript.parseTimestampToSeconds('1:05'), 65);
  assert.equal(Transcript.parseTimestampToSeconds('1:01:01'), 3661);
});

test('parseJson3Transcript parses events, cleans tags, and deduplicates', () => {
  const sample = {
    events: [
      { tStartMs: 1000, dDurationMs: 2500, segs: [{ utf8: '[Music] Hello ' }, { utf8: 'world &amp; friends' }] },
      { tStartMs: 3500, dDurationMs: 2000, segs: [{ utf8: 'Hello world &amp; friends' }] },
      { tStartMs: 6000, dDurationMs: 3000, segs: [{ utf8: 'Today we build a Chrome extension.' }] }
    ]
  };
  const segments = Transcript.parseJson3Transcript(sample);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].text, 'Hello world & friends');
  assert.equal(segments[0].start, 1);
  assert.equal(segments[1].text, 'Today we build a Chrome extension.');
});

test('parseXmlTranscript handles standard <text> and srv3 <p> formats', () => {
  const xml1 = `<transcript><text start="2.5" dur="3.0">First &amp; second &#39;point&#39;</text><text start="6.0" dur="2.0">[Applause]</text></transcript>`;
  const segs1 = Transcript.parseXmlTranscript(xml1);
  assert.equal(segs1.length, 1);
  assert.equal(segs1[0].text, "First & second 'point'");
  assert.equal(segs1[0].start, 2.5);

  const xml2 = `<timedtext><body><p t="4000" d="2500"><s>Srv3 caption line</s></p></body></timedtext>`;
  const segs2 = Transcript.parseXmlTranscript(xml2);
  assert.equal(segs2.length, 1);
  assert.equal(segs2[0].start, 4);
  assert.equal(segs2[0].text, 'Srv3 caption line');
});

test('pickBestCaptionTrack prefers manual track in preferred language', () => {
  const tracks = [
    { languageCode: 'es', kind: '', baseUrl: 'u1' },
    { languageCode: 'en', kind: 'asr', baseUrl: 'u2' },
    { languageCode: 'en', kind: '', baseUrl: 'u3' }
  ];
  assert.equal(Transcript.pickBestCaptionTrack(tracks, 'en').baseUrl, 'u3');
  assert.equal(Transcript.pickBestCaptionTrack(tracks, 'es').baseUrl, 'u1');
  assert.equal(Transcript.pickBestCaptionTrack(tracks, 'fr').baseUrl, 'u3');
});

test('summarizeLocal generates TL;DR, chronological takeaways, keywords, and stats', () => {
  const segments = [
    { start: 0, duration: 5, text: 'Welcome back everyone, today we are learning how neural networks optimize gradients during training.' },
    { start: 10, duration: 5, text: 'First, the key concept to understand is backpropagation, which computes partial derivatives layer by layer.' },
    { start: 25, duration: 5, text: 'Dont forget to hit subscribe and use our sponsor promo code for a discount.' },
    { start: 40, duration: 5, text: 'Second, choosing the right learning rate is critical because a large learning rate causes divergence.' },
    { start: 65, duration: 5, text: 'For example, adaptive optimizers like Adam adjust the learning rate automatically for every parameter.' },
    { start: 95, duration: 5, text: 'Third, regularization techniques such as dropout prevent overfitting on small training datasets.' },
    { start: 130, duration: 5, text: 'In summary, combining backpropagation, Adam optimization, and dropout yields fast and reliable neural network training.' }
  ];

  const summary = Summarizer.summarizeLocal(
    segments,
    { title: 'How Neural Networks Train with Backpropagation and Adam', durationSec: 600 },
    { length: 'brief' }
  );

  assert.equal(summary.mode, 'local');
  assert.ok(summary.tldr.length > 30);
  assert.ok(summary.takeaways.length >= 3 && summary.takeaways.length <= 4);
  // Chronological order check
  for (let i = 1; i < summary.takeaways.length; i++) {
    assert.ok(summary.takeaways[i].time >= summary.takeaways[i - 1].time);
  }
  assert.ok(summary.keywords.length > 0);
  assert.ok(summary.stats.timeSavedMin > 0);
});

test('parseAiSummaryResponse parses fenced JSON cleanly', () => {
  const raw = '```json\n{"tldr":"Short overview.","takeaways":[{"time":30,"timestamp":"0:30","text":"Main point."}],"keywords":["ai","chrome"]}\n```';
  const parsed = Summarizer.parseAiSummaryResponse(raw, { durationSec: 300 }, 500);
  assert.equal(parsed.mode, 'ai');
  assert.equal(parsed.tldr, 'Short overview.');
  assert.equal(parsed.takeaways.length, 1);
  assert.equal(parsed.takeaways[0].time, 30);
  assert.deepEqual(parsed.keywords, ['ai', 'chrome']);
});

test('summarizeLocal handles non-English Unicode transcripts properly', () => {
  const segments = [
    { start: 0, duration: 5, text: 'La programación moderna requiere arquitectura limpia y pruebas automatizadas.' },
    { start: 15, duration: 5, text: 'Primero, el diseño modular mejora la mantenibilidad del código en equipos grandes.' },
    { start: 35, duration: 5, text: 'Finalmente, las pruebas automatizadas reducen errores críticos en producción.' }
  ];
  const summary = Summarizer.summarizeLocal(segments, { title: 'Programación moderna', durationSec: 240 });
  assert.ok(summary.tldr.length > 20);
  assert.ok(summary.takeaways.length >= 2);
  assert.ok(summary.keywords.length > 0);
});

test('summarizeLocal handles very short YouTube Shorts without returning empty', () => {
  const segments = [{ start: 1, duration: 3, text: 'Quick tip here' }];
  const summary = Summarizer.summarizeLocal(segments, { title: 'Short Tip', durationSec: 10 });
  assert.equal(summary.tldr, 'Quick tip here.');
  assert.equal(summary.takeaways.length, 1);
  assert.equal(summary.sections.length, 1);
});

test('cleanTranscriptText strips spoken fillers and buildSections creates time-ranged sections', () => {
  assert.equal(Transcript.cleanTranscriptText('So uh we are going to um test this bike.'), 'So we are going to test this bike.');

  const segments = [
    { start: 0, duration: 10, text: 'Starting our test ride on the Himalayan motorcycle today.' },
    { start: 120, duration: 10, text: 'The suspension absorbs every bump and speed breaker comfortably.' },
    { start: 260, duration: 10, text: 'Engine torque in third and fourth gear feels very smooth on highways.' },
    { start: 420, duration: 10, text: 'Final verdict: this is an excellent touring machine for long rides.' }
  ];
  const sections = Summarizer.buildSections(segments, { durationSec: 480 });
  assert.ok(sections.length >= 3);
  assert.ok(sections[0].title.length > 0);
  assert.ok(sections[0].rangeLabel.includes('–'));
  assert.ok(sections[0].summary.length > 10);
  assert.ok(sections[0].fullText.length > 10);
});
