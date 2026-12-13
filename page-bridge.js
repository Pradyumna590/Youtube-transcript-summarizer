/**
 * MAIN-world bridge script on youtube.com.
 * Safely reads YouTube's live player response without inline script injection (CSP/TrustedTypes safe).
 */
(function () {
  'use strict';
  if (window.__YTS_BRIDGE_LOADED__) return;
  window.__YTS_BRIDGE_LOADED__ = true;

  function getPlayerResponse(expectedVideoId) {
    // 1. Live movie_player (always accurate after SPA navigation)
    try {
      const player = document.getElementById('movie_player');
      if (player && typeof player.getPlayerResponse === 'function') {
        const resp = player.getPlayerResponse();
        if (resp && (!expectedVideoId || resp.videoDetails?.videoId === expectedVideoId)) {
          return resp;
        }
      }
    } catch {
      // Ignore player access errors
    }

    // 2. ytd-watch-flexy playerData
    try {
      const watchFlexy = document.querySelector('ytd-watch-flexy');
      const resp = watchFlexy?.playerData;
      if (resp && (!expectedVideoId || resp.videoDetails?.videoId === expectedVideoId)) {
        return resp;
      }
    } catch {
      // Ignore
    }

    // 3. Initial page load response
    try {
      const resp = window.ytInitialPlayerResponse;
      if (resp && (!expectedVideoId || resp.videoDetails?.videoId === expectedVideoId)) {
        return resp;
      }
    } catch {
      // Ignore
    }

    return null;
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.type !== 'YTS_GET_PLAYER_DATA') {
      return;
    }

    const { requestId, videoId } = event.data;
    const resp = getPlayerResponse(videoId);

    if (!resp) {
      window.postMessage({ type: 'YTS_PLAYER_DATA_RESPONSE', requestId, data: null }, '*');
      return;
    }

    const details = resp.videoDetails || {};
    const tracks =
      resp.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];

    const safeTracks = tracks.map((t) => ({
      baseUrl: t.baseUrl,
      languageCode: t.languageCode,
      kind: t.kind || '',
      name: t.name?.simpleText || t.name?.runs?.map((r) => r.text).join('') || t.languageCode
    }));

    window.postMessage(
      {
        type: 'YTS_PLAYER_DATA_RESPONSE',
        requestId,
        data: {
          videoId: details.videoId || videoId,
          title: details.title || document.title.replace(/\s*-\s*YouTube$/, ''),
          author: details.author || '',
          durationSec: Number(details.lengthSeconds) || 0,
          captionTracks: safeTracks
        }
      },
      '*'
    );
  });
})();
