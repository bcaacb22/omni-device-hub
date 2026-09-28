// RealOmni Clerk sign-in gate.
//
// Loads the auth config from the hub. When Clerk is enabled it mounts a
// full-page sign-in overlay until a session exists, then attaches a fresh
// session JWT (Authorization: Bearer) to every same-origin API request and
// a `token` query parameter to same-origin WebSocket upgrades (browsers
// cannot set headers on WebSocket handshakes). When Clerk is not configured
// the app behaves exactly as before: the gateway's Basic auth prompt gates
// everything and this file stays inert.
(() => {
  'use strict';

  const API_CONFIG = '/api/auth-config';
  const state = { clerk: null, overlay: null, ready: false };

  // Token accessor used by the fetch wrapper and device-view.js. Returns a
  // short-lived Clerk session JWT or '' when Clerk is not active.
  // getToken() is authoritative but can hang in a degraded clerk-js state;
  // the __session cookie holds the same JWT (non-httpOnly by Clerk design,
  // SameSite=Lax), so fall back to it after 5s instead of spinning forever.
  window.omniClerkToken = async () => {
    if (!state.clerk) return '';
    const cookieToken = () => {
      const m = document.cookie.match(/(?:^|;\s*)__session=([^;]+)/);
      return m ? decodeURIComponent(m[1]) : '';
    };
    if (!window.Clerk || !window.Clerk.session) return cookieToken();
    try {
      return await Promise.race([
        window.Clerk.session.getToken(),
        new Promise(resolve => setTimeout(() => resolve(cookieToken()), 5000)),
      ]) || cookieToken();
    }
    catch { return cookieToken(); }
  };

  const sameOrigin = url => {
    try { return new URL(url, location.origin).origin === location.origin; }
    catch { return false; }
  };

  // Until the session exists, hold API calls instead of letting them 401.
  let readyWaiters = [];
  window.omniClerkReady = () => new Promise(resolve => {
    if (state.ready) return resolve(true);
    readyWaiters.push(resolve);
    setTimeout(() => resolve(false), 60000); // cap: fall through, show errors
  });
  const markReady = () => { state.ready = true; readyWaiters.forEach(r => r(true)); readyWaiters = []; };

  // Wrap fetch once so every existing api()/fetch() call site carries the
  // session token without edits. On 401 refresh the token once and retry —
  // Clerk session JWTs are short-lived by design.
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    if (!state.clerk) return nativeFetch(input, init);
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const method = (init.method || (input && input.method) || 'GET').toUpperCase();
    if (!sameOrigin(url) || url.includes(API_CONFIG)) return nativeFetch(input, init);
    if (method === 'GET' && !url.includes('/api/')) return nativeFetch(input, init);
    await window.omniClerkReady();
    const token = await window.omniClerkToken();
    if (!token) return nativeFetch(input, init);
    const headers = new Headers(init.headers || (typeof input !== 'string' ? input.headers : undefined) || {});
    headers.set('Authorization', `Bearer ${token}`);
    const response = await nativeFetch(input, { ...init, headers });
    if (response.status === 401 && window.Clerk && window.Clerk.session) {
      try {
        // Bounded refresh: a degraded clerk-js getToken() must never wedge a fetch.
        const fresh = await Promise.race([
          window.Clerk.session.getToken({ skipCache: true }),
          new Promise(resolve => setTimeout(() => resolve(null), 8000)),
        ]);
        if (fresh) {
          headers.set('Authorization', `Bearer ${fresh}`);
          return nativeFetch(input, { ...init, headers });
        }
      } catch { /* fall through with the original 401 */ }
    }
    return response;
  };

  function showOverlay(message) {
    let overlay = document.getElementById('clerkAuthOverlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'clerkAuthOverlay';
      overlay.innerHTML =
        '<div class="clerkAuthCard"><div class="brand"><span class="brandMark" aria-hidden="true">R</span>' +
        '<div><strong>RealOmni</strong><span>Operations console</span></div></div>' +
        '<p class="clerkAuthStatus" id="clerkAuthStatus"></p>' +
        '<div id="clerkSignInMount"></div>' +
        '<p class="clerkAuthFallback"><a href="#" id="clerkBasicFallback">Use the shared operator login instead</a></p></div>';
      document.body.appendChild(overlay);
      document.body.classList.add('clerk-gated');
      state.overlay = overlay;
      const fallback = document.getElementById('clerkBasicFallback');
      if (fallback) fallback.onclick = event => {
        event.preventDefault();
        // The gateway no longer sends WWW-Authenticate (no native Basic
        // dialog). The Owner Room has its own login form at /owner/.
        location.href = '/owner/';
      };
    }
    overlay.hidden = false;
    const status = document.getElementById('clerkAuthStatus');
    if (status && message) status.textContent = message;
    return overlay;
  }

  function hideOverlay() {
    if (state.overlay) { state.overlay.hidden = true; }
    document.body.classList.remove('clerk-gated');
  }

  function renderUserChip() {
    const foot = document.querySelector('.sidebarFoot');
    if (!foot || document.getElementById('clerkUserChip')) return;
    const user = window.Clerk && window.Clerk.user;
    if (!user) return;
    const label = user.primaryEmailAddress && user.primaryEmailAddress.emailAddress || user.username || user.id;
    const chip = document.createElement('div');
    chip.id = 'clerkUserChip';
    chip.className = 'clerkUserChip';
    chip.innerHTML = `<span class="clerkUserEmail"></span><button type="button" class="ghost clerkSignOut">Sign out</button>`;
    chip.querySelector('.clerkUserEmail').textContent = label;
    chip.querySelector('.clerkSignOut').onclick = () => window.Clerk.signOut().then(() => location.reload());
    foot.prepend(chip);
  }

  function mountSignIn() {
    const overlay = showOverlay('Sign in to continue');
    const mount = overlay.querySelector('#clerkSignInMount');
    if (mount && window.Clerk && window.Clerk.mountSignIn) {
      mount.innerHTML = '';
      window.Clerk.mountSignIn(mount, {
        fallbackRedirectUrl: '/',
        forceRedirectUrl: '/',
        appearance: { variables: { colorPrimary: '#22c55e' } },
      });
      overlay.querySelector('.clerkAuthStatus').textContent = 'Sign in to continue';
    }
  }

  function loadClerkScript(frontendApi, publishableKey) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.async = true;
      script.src = `${frontendApi}/npm/@clerk/clerk-js@5/dist/clerk.browser.js`;
      script.dataset.clerkPublishableKey = publishableKey;
      script.onload = resolve;
      script.onerror = () => reject(new Error('clerk-js failed to load'));
      document.head.appendChild(script);
    });
  }

  async function boot() {
    let config;
    try {
      const response = await nativeFetch(API_CONFIG, { credentials: 'include' });
      config = response.ok ? await response.json() : null;
    } catch { config = null; }
    if (!config || !config.clerk || !config.clerk.publishableKey || !config.clerk.frontendApi) {
      state.ready = true; // Clerk not configured: legacy Basic-auth behavior.
      return;
    }
    state.clerk = config.clerk;
    showOverlay('Loading sign-in…');
    try {
      await loadClerkScript(config.clerk.frontendApi, config.clerk.publishableKey);
      await window.Clerk.load();
    } catch (error) {
      showOverlay(`Clerk unavailable: ${error.message}`);
      return;
    }
    if (window.Clerk.session) {
      hideOverlay();
      renderUserChip();
      markReady();
      window.dispatchEvent(new CustomEvent('realomni:clerk-ready'));
    } else {
      mountSignIn();
      // Clerk drives the redirect back after sign-in; also poll for a session
      // created in this tab (modal flows).
      window.Clerk.addListener(({ session }) => {
        if (session) {
          hideOverlay();
          renderUserChip();
          if (!state.ready) {
            markReady();
            window.dispatchEvent(new CustomEvent('realomni:clerk-ready'));
            setTimeout(() => location.reload(), 50);
          }
        }
      });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
