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

  // Helper to invoke React 17/18 internal component event handlers directly
  function invokeReactFiber(domNode) {
    let curr = domNode;
    let depth = 0;
    while (curr && depth < 6) {
      const keys = Object.keys(curr);
      for (const k of keys) {
        if (k.startsWith('__reactProps$') || k.startsWith('__reactEventHandlers$')) {
          const props = curr[k];
          if (props) {
            if (typeof props.onClick === 'function') {
              try { props.onClick({ preventDefault: () => {}, stopPropagation: () => {}, target: curr, currentTarget: curr }); } catch(err) {}
            }
            if (typeof props.onSelect === 'function') {
              try { props.onSelect({ target: curr }); } catch(err) {}
            }
            if (typeof props.onPlay === 'function') {
              try { props.onPlay({ target: curr }); } catch(err) {}
            }
          }
        }
        if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) {
          const fiber = curr[k];
          if (fiber && fiber.memoizedProps) {
            if (typeof fiber.memoizedProps.onClick === 'function') {
              try { fiber.memoizedProps.onClick({ preventDefault: () => {}, stopPropagation: () => {}, target: curr, currentTarget: curr }); } catch(err) {}
            }
            if (typeof fiber.memoizedProps.onPlay === 'function') {
              try { fiber.memoizedProps.onPlay({ target: curr }); } catch(err) {}
            }
          }
        }
      }
      curr = curr.parentElement;
      depth++;
    }
  }

  // Helper to dispatch clean, comprehensive event sequence
  function clickNode(node) {
    if (!node) return;
    try { node.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch(err) {}
    const rect = node.getBoundingClientRect ? node.getBoundingClientRect() : { left: 0, top: 0, width: 20, height: 20 };
    const cx = Math.max(1, Math.round(rect.left + (rect.width > 0 ? rect.width / 2 : 10)));
    const cy = Math.max(1, Math.round(rect.top + (rect.height > 0 ? rect.height / 2 : 10)));
    const opts = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy };

    try { node.dispatchEvent(new PointerEvent('pointerover', opts)); } catch(err) {}
    try { node.dispatchEvent(new MouseEvent('mouseover', opts)); } catch(err) {}
    try { node.dispatchEvent(new PointerEvent('pointerenter', opts)); } catch(err) {}
    try { node.dispatchEvent(new MouseEvent('mouseenter', opts)); } catch(err) {}
    try { node.dispatchEvent(new PointerEvent('pointerdown', { ...opts, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1 })); } catch(err) {}
    try { node.dispatchEvent(new MouseEvent('mousedown', { ...opts, buttons: 1 })); } catch(err) {}
    try { if (typeof node.focus === 'function') node.focus(); } catch(err) {}
    try { node.dispatchEvent(new PointerEvent('pointerup', { ...opts, pointerId: 1, pointerType: 'mouse', isPrimary: true })); } catch(err) {}
    try { node.dispatchEvent(new MouseEvent('mouseup', opts)); } catch(err) {}
    try { node.dispatchEvent(new MouseEvent('click', { ...opts, detail: 1 })); } catch(err) {}
    try { if (typeof node.click === 'function') node.click(); } catch(err) {}
    invokeReactFiber(node);
  }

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

      // 4. Click all visible play buttons / overlays, bottom control bars, and SVG play icons
      const playSelectors = [
        '.vjs-big-play-button', '.vjs-play-control',
        '.plyr__control--overlaid', '[data-plyr="play"]',
        '.jw-display-icon-container', '.jw-icon-playback',
        'button[aria-label*="play" i]', 'button[title*="play" i]',
        '[data-action="play"]', '[data-purpose*="play"]',
        '.play-btn', '.player-play', '.video-play', '.play-button',
        'button.play', '[role="button"][aria-label*="play" i]',
        // Universal bottom player bar play controls and SVG play triangles
        '[class*="bottom" i] [class*="play" i]',
        '[class*="footer" i] [class*="play" i]',
        '[class*="player" i] [class*="play" i]',
        '[class*="playback" i] [class*="play" i]',
        '[class*="control" i] [class*="play" i]',
        'button svg polygon', 'button svg path',
        '[role="button"] svg polygon', '[role="button"] svg path',
        'svg[class*="play" i]', 'div[class*="play" i] svg', 'span[class*="play" i] svg'
      ];

      playSelectors.forEach(sel => {
        try {
          document.querySelectorAll(sel).forEach(el => {
            const btn = el.closest('button, [role="button"], a, div[class*="play" i], span[class*="play" i]') || el;
            clickNode(btn);
          });
        } catch (e) {}
      });
    } catch (e) {}
  });

  // Direct In-Page Lecture Row Activation (invokes React 17/18 Fiber props and dispatches events in MAIN world)
  window.addEventListener('CourseVault:Execute_Play_Row', (e) => {
    if (!e.detail) return;
    try {
      const targetOrder = e.detail.order;
      const targetTitle = (e.detail.title || '').replace(/^\d+[\s.\-–:]+/, '').trim().toLowerCase();
      const orderRegex = new RegExp(`^\\s*#?\\s*0*${targetOrder}\\b`, 'i');
      const titleWords = targetTitle.split(/\s+/).filter(w => w.length > 2);

      // Search for candidate row
      let targetRow = document.querySelector(`[data-cv-order="${targetOrder}"]`);
      if (!targetRow) {
        const candidates = document.querySelectorAll('li, a, div[class*="item" i], div[class*="lecture" i], div[class*="lesson" i], div[class*="row" i], [role="listitem"]');
        let bestScore = -1;
        for (const el of candidates) {
          if (el.closest('nav, header, footer, script, style')) continue;
          const text = (el.textContent || '').trim().replace(/\s+/g, ' ');
          if (text.length < 3) continue;
          let score = 0;
          if (orderRegex.test(text)) score += 60;
          if (titleWords.length > 0) {
            const lower = text.toLowerCase();
            let matched = 0;
            for (const w of titleWords) { if (lower.includes(w)) matched++; }
            if (matched === titleWords.length) score += 80;
            else if (matched > 0) score += matched * 25;
          }
          if (score > bestScore) {
            bestScore = score;
            targetRow = el;
          }
        }
      }

      if (targetRow) {
        // Expand parent details/accordion if collapsed
        const parentAccordion = targetRow.closest('details:not([open]), [aria-expanded="false"], [class*="accordion" i]:not([class*="open" i]):not([class*="active" i])');
        if (parentAccordion) {
          if (parentAccordion.tagName === 'DETAILS') parentAccordion.open = true;
          else clickNode(parentAccordion);
        }

        // Click row and any inner clickable anchor/button
        clickNode(targetRow);
        const innerClickable = targetRow.querySelector('a, button, [role="button"]');
        if (innerClickable && innerClickable !== targetRow) {
          clickNode(innerClickable);
        }

        // Multi-stage play trigger to accommodate Single Page Application component mount delays
        setTimeout(() => window.dispatchEvent(new CustomEvent('CourseVault:Trigger_Main_Play')), 250);
        setTimeout(() => window.dispatchEvent(new CustomEvent('CourseVault:Trigger_Main_Play')), 800);
        setTimeout(() => window.dispatchEvent(new CustomEvent('CourseVault:Trigger_Main_Play')), 1600);
      }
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
