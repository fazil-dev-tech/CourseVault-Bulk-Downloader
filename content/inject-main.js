/**
 * CourseVault Bulk Downloader - MAIN World Injection Script
 *
 * Runs in the webpage's MAIN execution context at document_start.
 *
 * CRITICAL STABILITY PRINCIPLES:
 * 1. ZERO prototype tampering: NEVER touch HTMLMediaElement.prototype.src, window.fetch, or XMLHttpRequest.
 *    Tampering with native Web IDL descriptors causes "Illegal invocation" errors in modern
 *    players (Vimeo, YouTube, Hls.js, Dash.js, Shaka, Video.js), which causes players to freeze!
 * 2. All media network sniffing is performed safely in background/service-worker.js via
 *    Chrome's native C++ chrome.webRequest API (100% isolated from webpage JavaScript).
 * 3. Passive DRM Detection: ONLY observe navigator.requestMediaKeySystemAccess calls cleanly
 *    using native Reflect.apply, preserving native toString/name, and never blocking or altering responses.
 * 4. ClearKey is NOT DRM (it is unencrypted W3C sample standard) - only detect proprietary DRM (Widevine/PlayReady/FairPlay).
 */

(function() {
  'use strict';

  if (window.__coursevault_injected) return;
  window.__coursevault_injected = true;
  window.__coursevault_active = true;

  // Listen for ON/OFF toggle from isolated world
  window.addEventListener('CourseVault:Set_Active_State', (e) => {
    if (e.detail && typeof e.detail.active === 'boolean') {
      window.__coursevault_active = e.detail.active;
    }
  });

  // Direct In-Page Player Play Trigger (Unmutes & plays Video.js, JWPlayer, Hls.js, or HTML5 video)
  window.addEventListener('CourseVault:Trigger_Main_Play', () => {
    try {
      // 1. Video.js
      if (typeof window.videojs === 'function' && typeof window.videojs.getAllPlayers === 'function') {
        const players = window.videojs.getAllPlayers();
        players.forEach(p => {
          try {
            if (typeof p.muted === 'function') p.muted(true);
            if (typeof p.play === 'function') p.play();
          } catch (e) {}
        });
      }

      // 2. JWPlayer
      if (typeof window.jwplayer === 'function') {
        try {
          const jw = window.jwplayer();
          if (jw && typeof jw.setMute === 'function') jw.setMute(true);
          if (jw && typeof jw.play === 'function') jw.play();
        } catch (e) {}
      }

      // 3. Direct HTML5 Media tags in main page context
      const videos = document.querySelectorAll('video, audio');
      videos.forEach(v => {
        try {
          v.muted = true;
          v.defaultMuted = true;
          v.volume = 0;
          v.setAttribute('muted', '');
          v.playsInline = true;
          v.setAttribute('playsinline', '');
          if (v.paused) {
            const p = v.play();
            if (p && typeof p.catch === 'function') p.catch(() => {});
          }
        } catch (e) {}
      });
    } catch (e) {}
  });

  // Passive DRM Detection Hook on Navigator.prototype.requestMediaKeySystemAccess
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.requestMediaKeySystemAccess === 'function') {
      const origRequestMediaKeySystemAccess = navigator.requestMediaKeySystemAccess;

      const wrappedRequestMediaKeySystemAccess = function(keySystem, supportedConfigurations) {
        if (window.__coursevault_active) {
          try {
            const ks = String(keySystem).toLowerCase();
            // Only report if an actual proprietary hardware/software DRM system is requested (NEVER ClearKey)
            if (ks.includes('widevine') || ks.includes('playready') || ks.includes('fairplay')) {
              setTimeout(() => {
                window.dispatchEvent(new CustomEvent('CourseVault:DRM_Detected', {
                  detail: { keySystem: String(keySystem), url: window.location.href, timestamp: Date.now() }
                }));
              }, 0);
            }
          } catch (err) {}
        }

        const targetThis = (this && this !== window) ? this : navigator;
        return Reflect.apply(origRequestMediaKeySystemAccess, targetThis, arguments);
      };

      // Preserve native signature for anti-tamper checks in modern video players
      try {
        wrappedRequestMediaKeySystemAccess.toString = function() {
          return 'function requestMediaKeySystemAccess() { [native code] }';
        };
      } catch (e) {}

      navigator.requestMediaKeySystemAccess = wrappedRequestMediaKeySystemAccess;
    }
  } catch (e) {
    // Fail silently - never disrupt host webpage
  }
})();
