/**
 * Manifest V3 Background Service Worker
 * Handles settings storage and cross-origin AI API calls (Gemini / OpenAI).
 */

const DEFAULT_SETTINGS = {
  provider: 'local', // 'local' | 'gemini' | 'openai'
  apiKey: '',
  summaryLength: 'standard', // 'brief' | 'standard' | 'detailed'
  preferredLang: 'en',
  showSidebarWidget: true
};

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

async function saveSettings(partial) {
  const current = await getSettings();
  const next = { ...current, ...partial };
  await chrome.storage.local.set(next);
  return next;
}

async function callGemini(apiKey, prompt, expectJson = false) {
  const models = ['gemini-2.5-flash', 'gemini-2.0-flash'];
  const body = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.3,
      ...(expectJson ? { responseMimeType: 'application/json' } : {})
    }
  };

  let lastError = null;
  for (const model of models) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(
      apiKey
    )}`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });

    if (res.status === 404) {
      lastError = new Error(`Model ${model} unavailable (404)`);
      continue;
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gemini API error (${res.status}): ${errText.slice(0, 200)}`);
    }

    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) {
      throw new Error('Gemini API returned an empty response.');
    }
    return text;
  }

  throw lastError || new Error('Gemini API request failed.');
}

async function callOpenAI(apiKey, prompt, expectJson = false) {
  const body = {
    model: 'gpt-4o-mini',
    temperature: 0.3,
    messages: [
      { role: 'system', content: 'You are a concise, accurate YouTube video summarizer.' },
      { role: 'user', content: prompt }
    ],
    ...(expectJson ? { response_format: { type: 'json_object' } } : {})
  };

  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`OpenAI API error (${res.status}): ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content;
  if (!text) {
    throw new Error('OpenAI API returned an empty response.');
  }
  return text;
}

async function runAiRequest(prompt, expectJson) {
  const settings = await getSettings();
  const apiKey = (settings.apiKey || '').trim();
  if (!apiKey) {
    throw new Error('No API key configured. Open Settings to add your API key or switch to Local mode.');
  }
  if (settings.provider === 'gemini') {
    return callGemini(apiKey, prompt, expectJson);
  }
  if (settings.provider === 'openai') {
    return callOpenAI(apiKey, prompt, expectJson);
  }
  throw new Error(`Unsupported AI provider: ${settings.provider}`);
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === 'YTS_GET_SETTINGS') {
    getSettings()
      .then((settings) => sendResponse({ ok: true, settings }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === 'YTS_SAVE_SETTINGS') {
    saveSettings(message.settings || {})
      .then((settings) => sendResponse({ ok: true, settings }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === 'YTS_AI_GENERATE') {
    runAiRequest(message.prompt, Boolean(message.expectJson))
      .then((rawText) => sendResponse({ ok: true, rawText }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  return false;
});
