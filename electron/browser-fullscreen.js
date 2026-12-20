// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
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

// How Grid learns that a page went full screen, and why it is shaped this way.
//
// The obvious channel — a binding the shim calls from the page's own world — is
// forgeable: any script can call it and claim to be full screen, and what that
// buys is the panel hiding its address bar, which is a spoofing surface. So the
// binding is exposed ONLY in an isolated world (`executionContextName`), where a
// small watcher script reports on the page's behalf. Measured: with the binding
// scoped this way the page cannot see it at all (`typeof window[name]` is
// undefined in the main world), an event dispatched in the main world still
// reaches a listener registered from the isolated world, and the isolated world
// reads the same DOM.
//
// The watcher also reads `navigator.userActivation` there, and that reading is
// trustworthy in a way the page's own cannot be — measured with a page that
// redefined `navigator.userActivation` to claim an active gesture: the isolated
// world still reported false. So Grid requires a real gesture before it will let
// a page hide the panel's chrome, which is the same bar the real Fullscreen API
// sets, enforced on the side the page cannot reach.
export const FULLSCREEN_BINDING_NAME = '__gridPanelFullscreenSignal';
// The isolated world the watcher and the binding live in.
export const FULLSCREEN_WATCH_WORLD = 'grid-panel-fullscreen';
// What the shim marks its full-screen element with, and how it tells the watcher
// to look. Both are page-visible and page-forgeable; the gesture reading is what
// makes forging them pointless.
export const FULLSCREEN_MARKER_ATTRIBUTE = 'data-grid-panel-fullscreen';
export const FULLSCREEN_CHANGE_EVENT = '__gridPanelFullscreenChanged';

// Non-configurable and non-writable in the page, so a page can call it but
// cannot replace it. Grid's exit path must not be shadowable: a page that
// redefined `document.exitFullscreen` used to be able to make Escape do
// nothing while covering the panel.
export const FULLSCREEN_EXIT_HOOK = '__gridPanelExitFullscreen';

/**
 * Parse a full-screen signal from the guest's watcher. Still treated as hostile
 * input — the watcher reads a DOM marker the page can write — so unknown shapes
 * become null and the caller ignores them.
 *
 * `gesture` is the isolated world's `navigator.userActivation` reading, which is
 * the part the page cannot fake. Entering is only honoured with it; leaving is
 * honoured always, because getting out is never a capability worth gating.
 */
export function parseFullscreenSignal(payload) {
    const signal = parseGuestSignal(payload);
    return signal?.kind === 'fullscreen' ? { active: signal.active, gesture: signal.gesture } : null;
}

/**
 * Parse anything the watcher reports. Two kinds today: whether the page has taken
 * over its panel, and where it is scrolled to.
 *
 * The scroll reading exists because a browsing session cannot survive its element
 * moving in the DOM — measured on Chromium 150 with both `appendChild` and the
 * state-preserving `moveBefore`: a fresh guest attaches and the document is new,
 * so placing a panel in the world or bringing it back reloads the page. Nothing
 * can prevent that, but coming back to where you were reading is most of what is
 * actually lost, and this is the only reading available before the guest dies.
 */
export function parseGuestSignal(payload) {
    if (typeof payload !== 'string' || payload.length > 512) return null;
    let parsed;
    try {
        parsed = JSON.parse(payload);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.kind === 'scroll') {
        // Numbers only. Coercing would take null and '' for zero, which is not a
        // reading at all.
        if (typeof parsed.x !== 'number' || typeof parsed.y !== 'number') return null;
        const { x, y } = parsed;
        if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
        // Clamped rather than rejected: a hostile value must not become a huge
        // number Grid stores and later feeds back to a page.
        const clamp = (value) => Math.min(2_000_000, Math.max(0, Math.round(value)));
        return { kind: 'scroll', x: clamp(x), y: clamp(y) };
    }
    if (typeof parsed.active !== 'boolean') return null;
    return { kind: 'fullscreen', active: parsed.active, gesture: parsed.gesture === true };
}

// Runs in the isolated world, so nothing here is reachable from the page. It
// reports what the DOM says and what the frame's real activation state is, and
// lets the main process decide.
export const PANEL_FULLSCREEN_WATCHER_SOURCE = `(() => {
  if (window.__gridPanelWatcher) return;
  window.__gridPanelWatcher = true;
  var send = function (payload) {
    try { window.${FULLSCREEN_BINDING_NAME}(JSON.stringify(payload)); } catch (e) {}
  };
  var report = function () {
    var active = false;
    try { active = !!document.querySelector('[${FULLSCREEN_MARKER_ATTRIBUTE}]'); } catch (e) {}
    var gesture = false;
    try {
      gesture = !!(navigator.userActivation && navigator.userActivation.isActive);
    } catch (e) {}
    send({ kind: 'fullscreen', active: active, gesture: gesture });
  };
  document.addEventListener('${FULLSCREEN_CHANGE_EVENT}', report, true);

  // Where the page is scrolled to, so it can come back there after the reload a
  // re-parent forces. Throttled, passive and capturing, so it costs a scrolling
  // page almost nothing and catches scrolling inside a subframe too.
  var pending = null;
  var reportScroll = function () {
    pending = null;
    var x = 0;
    var y = 0;
    try { x = window.scrollX || 0; y = window.scrollY || 0; } catch (e) {}
    send({ kind: 'scroll', x: x, y: y });
  };
  document.addEventListener('scroll', function () {
    if (pending) return;
    pending = setTimeout(reportScroll, 250);
  }, { capture: true, passive: true });
})();`;

// Put a reloaded page back where it was. Called after a re-attach, in the guest's
// own world — a page that shadows scrollTo only spoils its own restoration.
export function restoreGuestScroll(guest, { x = 0, y = 0 } = {}) {
    if (!guest || guest.isDestroyed?.() || (x === 0 && y === 0)) return false;
    try {
        guest.executeJavaScript(
            `window.scrollTo(${Number(x) || 0}, ${Number(y) || 0})`
        ).catch(() => { /* the page or the guest went away */ });
        return true;
    } catch {
        return false;
    }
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

  // Deliberately not a call into Grid: the main world has no channel out. It
  // dispatches an event that the watcher in the isolated world answers, which is
  // what keeps a page from claiming to be full screen on its own say-so.
  //
  // Every frame reports, not just the top one. A video player usually lives in a
  // subframe, and user activation is per-frame — so when full screen propagates up
  // from the frame that was clicked, only THAT frame can say a gesture happened.
  // Reporting from the top frame alone made an embedded player's full screen look
  // gesture-less, and the panel kept its toolbar over a page that had already gone
  // full screen inside it.
  var signal = function () {
    try { document.dispatchEvent(new Event('${FULLSCREEN_CHANGE_EVENT}')); } catch (e) {}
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
    element.setAttribute('${FULLSCREEN_MARKER_ATTRIBUTE}', '');
  };

  var restore = function (element) {
    var previous = saved.get(element);
    saved.delete(element);
    if (previous === null || previous === undefined) element.removeAttribute('style');
    else element.setAttribute('style', previous);
    element.removeAttribute('${FULLSCREEN_MARKER_ATTRIBUTE}');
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

  // Leaving covers both kinds. A real full screen can still be on — the
  // converter takes one back within milliseconds, but if that ever fails this is
  // the only route out, and an override that only knew about the emulated stack
  // would strand the page.
  var leaveAll = function () {
    var left = false;
    while (exit()) left = true;
    if (nativeElement && nativeElement.call(document)) {
      left = true;
      try { nativeExit.call(document).catch(function () {}); } catch (e) {}
    }
    return left;
  };

  var exitNames = ['exitFullscreen', 'webkitExitFullscreen', 'webkitCancelFullScreen',
    'mozCancelFullScreen', 'msExitFullscreen'];
  for (var x = 0; x < exitNames.length; x++) {
    (function (name) {
      try {
        Object.defineProperty(Document.prototype, name, {
          value: function () { leaveAll(); return Promise.resolve(); },
          writable: true,
          configurable: true
        });
      } catch (e) {}
    })(exitNames[x]);
  }

  // Grid's own way out, protected from the page: callable but not replaceable.
  Object.defineProperty(window, '${FULLSCREEN_EXIT_HOOK}', {
    value: function () { return leaveAll(); },
    writable: false,
    configurable: false,
    enumerable: false
  });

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
export async function installGuestFullscreenShim(guest, { onSignal, onScroll } = {}) {
    if (!guest || guest.isDestroyed?.()) return { installed: false, reason: 'guest is gone' };
    const debug = guest.debugger;
    if (!debug) return { installed: false, reason: 'no debugger on this webContents' };
    try {
        if (!debug.isAttached()) debug.attach('1.3');
    } catch (error) {
        return { installed: false, reason: error?.message || 'attach failed' };
    }
    try {
        debug.on('message', (_event, method, params) => {
            if (method !== 'Runtime.bindingCalled') return;
            if (params?.name !== FULLSCREEN_BINDING_NAME) return;
            const signal = parseGuestSignal(params?.payload);
            if (!signal) return;
            if (signal.kind === 'scroll') onScroll?.(signal);
            else onSignal?.(signal);
        });
        await debug.sendCommand('Page.enable');
        await debug.sendCommand('Runtime.enable');
        // Scoped to the isolated world, so the page cannot call it.
        await debug.sendCommand('Runtime.addBinding', {
            name: FULLSCREEN_BINDING_NAME,
            executionContextName: FULLSCREEN_WATCH_WORLD
        });
        for (const [source, worldName] of [
            [PANEL_FULLSCREEN_SHIM_SOURCE, undefined],
            [PANEL_FULLSCREEN_WATCHER_SOURCE, FULLSCREEN_WATCH_WORLD]
        ]) {
            await debug.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
                source,
                ...(worldName ? { worldName } : {}),
                // So the already-loading document gets it too, not just the next one.
                runImmediately: true
            });
        }
        // A document that had already committed when this ran never gets the
        // document-start scripts, so seed it directly. Harmless when it did: both
        // scripts start by checking whether they have run.
        await seedCommittedDocument(debug);
        return { installed: true };
    } catch (error) {
        try { if (debug.isAttached()) debug.detach(); } catch { /* already gone */ }
        return { installed: false, reason: error?.message || 'shim install failed' };
    }
}

// The main world can be evaluated into directly; the isolated one has to be
// created for the frame first, which is what Page.createIsolatedWorld does.
async function seedCommittedDocument(debug) {
    try {
        await debug.sendCommand('Runtime.evaluate', {
            expression: PANEL_FULLSCREEN_SHIM_SOURCE,
            includeCommandLineAPI: false
        });
        const { frameTree } = await debug.sendCommand('Page.getFrameTree');
        const frameId = frameTree?.frame?.id;
        if (!frameId) return;
        const { executionContextId } = await debug.sendCommand('Page.createIsolatedWorld', {
            frameId,
            worldName: FULLSCREEN_WATCH_WORLD,
            grantUniveralAccess: false
        });
        await debug.sendCommand('Runtime.evaluate', {
            expression: PANEL_FULLSCREEN_WATCHER_SOURCE,
            contextId: executionContextId,
            includeCommandLineAPI: false
        });
    } catch {
        // Nothing has loaded yet, so the document-start scripts will do it.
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
                // The hook leaves an emulated AND a real full screen. Without it
                // there is no shim in this guest, so the real API is all there is.
                if (typeof hook === 'function') return hook();
                return document.exitFullscreen?.(), true; })()`
        ).catch(() => { /* the page or the guest went away */ });
        return true;
    } catch {
        return false;
    }
}
