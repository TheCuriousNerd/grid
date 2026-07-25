// Page full screen for in-Grid browser panels, contained to the panel itself.
//
// A page's full screen must fill the 2D Grid window the panel lives in. Nothing
// in Chromium can do that, and this is measured rather than assumed — on
// Electron 43 / Chromium 150, with the guest loaded in a panel:
//
//   * A guest's HTML full screen promotes Electron's internal <iframe> (the
//     guest's frame owner, inside the <webview>'s own shadow root) into the
//     embedder document's TOP LAYER at exactly the viewport box: measured
//     {0,0,1200,768} while the panel's own box stayed {133,222,694,427}.
//   * The top layer cannot be contained. Measured on the embedder document with
//     transform, will-change, contain:layout, contain:layout paint,
//     contain:strict, filter, perspective and backdrop-filter on the ancestor:
//     all eleven variants escaped to the viewport. Author `!important` cannot
//     reach it either — the UA rule that sets `position:fixed; inset:0;
//     width/height:100%` is itself `!important`, and UA `!important` outranks
//     author `!important`.
//   * The embedder cannot opt out while the guest stays in. Measured:
//     `document.exitFullscreen()` in the embedder ends the GUEST's full screen
//     too (its `document.fullscreenElement` went null and its viewport returned
//     to the panel box), because full screen is one state for the whole frame
//     tree.
//
// So the page's own full screen is never used. This module installs a
// document-start, main-world script in the guest that answers the Fullscreen
// API itself, sizing the target to the guest's viewport — which IS the panel.
// The panel then hides its chrome so the page covers the whole 2D window, and
// Grid draws the way out, because a page that has covered its own panel must
// never also own the only affordance for leaving.
//
// Injection is `Page.addScriptToEvaluateOnNewDocument` over the guest's own
// debugger, chosen against `session.registerPreloadScript({type:'frame'})`
// because it was measured to reach EVERY frame — the top document, a
// same-origin subframe and an `about:blank` subframe all ran it once — while
// the frame preload reached only the top document unless
// `nodeIntegrationInSubFrames` is turned on for browsed content. Video players
// live in subframes, so that difference decides it. Measured too:
// `debugger.attach()` succeeds while `--remote-debugging-port` is in use, so a
// developer's remote debugging does not disable this.
//
// Two paths reach real full screen anyway, and both are handled by converting:
//
//   * Blink's own media controls call into full screen from C++, so a bare
//     `<video controls>` fullscreen button cannot be intercepted in JavaScript
//     at all.
//   * Any escape from the shim below (an exotic realm, a future API).
//
// The script therefore also listens for a real `fullscreenchange` it did not
// cause, leaves that full screen and re-applies its own. Measured end to end
// with the native controls button, located by piercing Blink's UA shadow DOM:
// real full screen entered, was left again 2ms later, and the video settled at
// the panel's box. The embedder window's `fullscreenable` flag stays cleared
// (see containWindowFullscreen) so nothing reaches the display inside that gap.

// The page's main world can call this; a page can therefore lie about being in
// full screen. That is deliberate and bounded: the signal only drives panel
// chrome, never a capability, and Grid's own exit affordance and Escape are
// always live. It cannot be otherwise — any channel out of an untrusted page is
// forgeable by that page.
export const FULLSCREEN_BINDING_NAME = '__gridPanelFullscreenSignal';

// Non-configurable and non-writable in the page, so a page can call it but
// cannot replace it. Grid's exit path must not be shadowable: a page that
// redefined `document.exitFullscreen` used to be able to make Escape do
// nothing while covering the panel.
export const FULLSCREEN_EXIT_HOOK = '__gridPanelExitFullscreen';

/**
 * Parse a full-screen signal from the guest's main world. Hostile input by
 * construction, so nothing is trusted: unknown shapes become null and the
 * caller ignores them.
 */
export function parseFullscreenSignal(payload) {
    if (typeof payload !== 'string' || payload.length > 512) return null;
    let parsed;
    try {
        parsed = JSON.parse(payload);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.active !== 'boolean') return null;
    return { active: parsed.active };
}

// The injected script. Kept in one string so it can be asserted in tests and
// read as a unit; it runs before any page script, in every frame.
export const PANEL_FULLSCREEN_SHIM_SOURCE = `(() => {
  if (window.${FULLSCREEN_EXIT_HOOK}) return;

  var nativeExit = Document.prototype.exitFullscreen;
  var elementDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'fullscreenElement');
  var nativeElement = elementDescriptor && elementDescriptor.get;
  var isTop = (function () { try { return window.top === window; } catch (e) { return false; } })();

  // The emulated full-screen element stack, mirroring the spec's own stack so a
  // player that fullscreens a wrapper and then a child unwinds correctly.
  var stack = [];
  var saved = new WeakMap();
  var docOverflow = null;
  var watcher = null;

  var signal = function () {
    if (!isTop || typeof window.${FULLSCREEN_BINDING_NAME} !== 'function') return;
    try { window.${FULLSCREEN_BINDING_NAME}(JSON.stringify({ active: stack.length > 0 })); } catch (e) {}
  };

  var fire = function (element, name) {
    try {
      element.dispatchEvent(new Event(name, { bubbles: true, composed: true }));
    } catch (e) {}
  };

  var announce = function (element) {
    fire(element, 'fullscreenchange');
    fire(element, 'webkitfullscreenchange');
  };

  // Full screen in a subframe must fill the PANEL, not the subframe's box, so it
  // propagates to the owner element in each ancestor document exactly as the
  // real API does. The message carries no data beyond the request itself.
  var tellParent = function (kind) {
    if (isTop) return;
    try { window.parent.postMessage({ __gridPanelFullscreen: kind }, '*'); } catch (e) {}
  };

  var apply = function (element) {
    if (!saved.has(element)) saved.set(element, element.getAttribute('style'));
    var style = element.style;
    style.setProperty('position', 'fixed', 'important');
    style.setProperty('left', '0', 'important');
    style.setProperty('top', '0', 'important');
    style.setProperty('right', '0', 'important');
    style.setProperty('bottom', '0', 'important');
    style.setProperty('width', '100%', 'important');
    style.setProperty('height', '100%', 'important');
    style.setProperty('max-width', 'none', 'important');
    style.setProperty('max-height', 'none', 'important');
    style.setProperty('min-width', '0', 'important');
    style.setProperty('min-height', '0', 'important');
    style.setProperty('margin', '0', 'important');
    style.setProperty('transform', 'none', 'important');
    style.setProperty('z-index', '2147483647', 'important');
    // Stands in for ::backdrop, which only a real full screen paints.
    if (!element.matches('video, img, iframe, embed, object')) {
      style.setProperty('background-color', '#000', 'important');
    }
    element.setAttribute('data-grid-panel-fullscreen', '');
  };

  var restore = function (element) {
    var previous = saved.get(element);
    saved.delete(element);
    if (previous === null || previous === undefined) element.removeAttribute('style');
    else element.setAttribute('style', previous);
    element.removeAttribute('data-grid-panel-fullscreen');
  };

  var watch = function () {
    if (watcher || typeof MutationObserver !== 'function') return;
    // A page that removes its own full-screen element must not leave the panel's
    // chrome hidden with nothing on screen to dismiss.
    watcher = new MutationObserver(function () {
      for (var i = stack.length - 1; i >= 0; i--) {
        if (!stack[i].isConnected) { exit(); return; }
      }
    });
    try { watcher.observe(document, { childList: true, subtree: true }); } catch (e) {}
  };

  var unwatch = function () {
    if (!watcher) return;
    try { watcher.disconnect(); } catch (e) {}
    watcher = null;
  };

  var enter = function (element, options) {
    if (!element || element.nodeType !== 1 || !element.isConnected) return false;
    if (stack.indexOf(element) === -1) stack.push(element);
    if (docOverflow === null) {
      docOverflow = {
        html: document.documentElement ? document.documentElement.getAttribute('style') : null,
        body: document.body ? document.body.getAttribute('style') : null
      };
      if (document.documentElement) {
        document.documentElement.style.setProperty('overflow', 'hidden', 'important');
      }
      if (document.body) document.body.style.setProperty('overflow', 'hidden', 'important');
    }
    apply(element);
    watch();
    announce(element);
    tellParent('enter');
    signal();
    return true;
  };

  var exit = function () {
    if (!stack.length) return false;
    var element = stack.pop();
    restore(element);
    if (!stack.length) {
      unwatch();
      if (docOverflow) {
        if (document.documentElement) {
          if (docOverflow.html === null) document.documentElement.removeAttribute('style');
          else document.documentElement.setAttribute('style', docOverflow.html);
        }
        if (document.body) {
          if (docOverflow.body === null) document.body.removeAttribute('style');
          else document.body.setAttribute('style', docOverflow.body);
        }
        docOverflow = null;
      }
      tellParent('exit');
    } else {
      apply(stack[stack.length - 1]);
    }
    announce(element);
    signal();
    return true;
  };

  var current = function () { return stack.length ? stack[stack.length - 1] : null; };

  // Grid's own way out, protected from the page: callable but not replaceable.
  Object.defineProperty(window, '${FULLSCREEN_EXIT_HOOK}', {
    value: function () { var left = false; while (exit()) left = true; return left; },
    writable: false,
    configurable: false,
    enumerable: false
  });

  window.addEventListener('message', function (event) {
    var data = event && event.data;
    if (!data || typeof data !== 'object' || !data.__gridPanelFullscreen) return;
    var frames = document.getElementsByTagName('iframe');
    for (var i = 0; i < frames.length; i++) {
      var frame = frames[i];
      var same = false;
      try { same = frame.contentWindow === event.source; } catch (e) { same = false; }
      if (!same) continue;
      if (data.__gridPanelFullscreen === 'enter') enter(frame);
      else if (stack.indexOf(frame) !== -1) exit();
      return;
    }
  }, true);

  var reject = function (message) {
    return Promise.reject(new TypeError(message));
  };

  var request = function (element) {
    // The real API needs transient activation; without this check a page could
    // cover its own panel — and hide the panel's address bar — unprompted.
    var activation = navigator.userActivation;
    if (activation && activation.isActive === false) {
      fire(element, 'fullscreenerror');
      return reject('Failed to execute requestFullscreen: API can only be initiated by a user gesture.');
    }
    if (!enter(element)) {
      fire(element, 'fullscreenerror');
      return reject('Failed to execute requestFullscreen: element is not connected.');
    }
    return Promise.resolve();
  };

  var requestNames = ['requestFullscreen', 'webkitRequestFullscreen', 'webkitRequestFullScreen',
    'mozRequestFullScreen', 'msRequestFullscreen'];
  for (var r = 0; r < requestNames.length; r++) {
    (function (name) {
      try {
        Object.defineProperty(Element.prototype, name, {
          value: function () { return request(this); },
          writable: true,
          configurable: true
        });
      } catch (e) {}
    })(requestNames[r]);
  }

  var exitNames = ['exitFullscreen', 'webkitExitFullscreen', 'webkitCancelFullScreen',
    'mozCancelFullScreen', 'msExitFullscreen'];
  for (var x = 0; x < exitNames.length; x++) {
    (function (name) {
      try {
        Object.defineProperty(Document.prototype, name, {
          value: function () { exit(); return Promise.resolve(); },
          writable: true,
          configurable: true
        });
      } catch (e) {}
    })(exitNames[x]);
  }

  var elementNames = ['fullscreenElement', 'webkitFullscreenElement',
    'webkitCurrentFullScreenElement', 'mozFullScreenElement', 'msFullscreenElement'];
  for (var e2 = 0; e2 < elementNames.length; e2++) {
    (function (name) {
      try {
        Object.defineProperty(Document.prototype, name, {
          get: function () {
            var emulated = current();
            if (emulated) return emulated;
            return nativeElement ? nativeElement.call(this) : null;
          },
          configurable: true
        });
      } catch (e) {}
    })(elementNames[e2]);
  }

  var enabledNames = ['fullscreenEnabled', 'webkitFullscreenEnabled', 'mozFullScreenEnabled',
    'msFullscreenEnabled'];
  for (var n = 0; n < enabledNames.length; n++) {
    (function (name) {
      try {
        Object.defineProperty(Document.prototype, name, {
          get: function () { return true; },
          configurable: true
        });
      } catch (e) {}
    })(enabledNames[n]);
  }

  // The conversion path. Blink's media controls enter full screen from C++, so
  // this is the only way to catch a bare <video controls> button — and it also
  // catches anything that gets past the shims above.
  document.addEventListener('fullscreenchange', function () {
    var real = nativeElement ? nativeElement.call(document) : null;
    if (!real) return;
    var target = real;
    try {
      nativeExit.call(document).then(function () { enter(target); }, function () {});
    } catch (e) {}
  }, true);
})();`;

/**
 * Install the shim on a guest. Best effort by design: if the debugger cannot
 * attach — a devtools client already holds it, or a future Electron refuses —
 * the panel keeps the older behaviour, where a page's full screen is contained
 * to the Grid window by the embedder's cleared `fullscreenable` flag. Degraded,
 * never broken.
 *
 * @returns {Promise<{installed: boolean, reason?: string}>}
 */
export async function installGuestFullscreenShim(guest, { onSignal } = {}) {
    if (!guest || guest.isDestroyed?.()) return { installed: false, reason: 'guest is gone' };
    const debug = guest.debugger;
    if (!debug) return { installed: false, reason: 'no debugger on this webContents' };
    try {
        if (!debug.isAttached()) debug.attach('1.3');
    } catch (error) {
        return { installed: false, reason: error?.message || 'attach failed' };
    }
    try {
        if (typeof onSignal === 'function') {
            debug.on('message', (_event, method, params) => {
                if (method !== 'Runtime.bindingCalled') return;
                if (params?.name !== FULLSCREEN_BINDING_NAME) return;
                const signal = parseFullscreenSignal(params?.payload);
                if (signal) onSignal(signal);
            });
        }
        await debug.sendCommand('Page.enable');
        await debug.sendCommand('Runtime.enable');
        await debug.sendCommand('Runtime.addBinding', { name: FULLSCREEN_BINDING_NAME });
        await debug.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
            source: PANEL_FULLSCREEN_SHIM_SOURCE,
            // So the already-loading document gets it too, not just the next one.
            runImmediately: true
        });
        // The document that was already committed when this ran never gets the
        // document-start script, so seed it directly. Harmless when it did: the
        // script's first line makes it idempotent.
        await debug.sendCommand('Runtime.evaluate', {
            expression: PANEL_FULLSCREEN_SHIM_SOURCE,
            includeCommandLineAPI: false
        }).catch(() => { /* nothing loaded yet */ });
        return { installed: true };
    } catch (error) {
        try { if (debug.isAttached()) debug.detach(); } catch { /* already gone */ }
        return { installed: false, reason: error?.message || 'shim install failed' };
    }
}

/**
 * Leave an emulated full screen. Uses the page's protected hook, so a page that
 * redefines `document.exitFullscreen` cannot make Grid's Escape a no-op, and
 * falls back to the real API for a guest with no shim.
 */
export function requestGuestFullscreenExit(guest) {
    if (!guest || guest.isDestroyed?.()) return false;
    try {
        guest.executeJavaScript(
            `(() => { const hook = window.${FULLSCREEN_EXIT_HOOK};
                if (typeof hook === 'function' && hook()) return true;
                return document.exitFullscreen?.(), true; })()`
        ).catch(() => { /* the page or the guest went away */ });
        return true;
    } catch {
        return false;
    }
}
