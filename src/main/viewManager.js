'use strict';

const { BrowserView, BrowserWindow, net } = require('electron');
const { PROVIDERS }        = require('../shared/providers');
const { SIDEBAR_WIDTH, IPC, urlMatchesDomains, isSafeExternalUrl } = require('../shared/constants');
const sessionManager       = require('./sessionManager');
const notifications        = require('./notifications');

let accounts   = null; // set via init()
let mainWin    = null; // set via init()
let trayModule = null; // set via setTray() after tray is initialised

// Map from "accountId:serviceId" → BrowserView
const views = new Map();
const lastUrls = new Map();
const feedChecks = new Map();

// Unread counts per account (mail view only)
const unreadCounts = new Map();
const notifyAfter = new Map();
const newestMessageSeen = new Map();

// Currently visible view key
let activeKey = null;

// Update-banner state — when the renderer is showing the update banner, the
// BrowserView must shift down to leave the banner visible (BrowserViews are a
// native overlay drawn ABOVE the host window's HTML, so they would otherwise
// occlude the banner everywhere except the sidebar strip).
const UPDATE_BANNER_HEIGHT = 36; // matches #update-banner height in styles.css
let bannerVisible = false;

// Subdomain patterns used by every provider's sign-in / auth flow. The
// post-popup-close handler reloads the parent BrowserView only when a popup
// has touched one of these — so calendar-invite RSVP popups, "compose in new
// window", and passkey ceremonies that don't redirect through an auth host
// don't unnecessarily reload the user's mailbox.
//   accounts.google.com / accounts.zoho.com — Google, Zoho
//   account.proton.me                       — Proton (singular, hence accounts?)
//   login.microsoftonline.com / login.live.com / login.yahoo.com
//   signin.* / auth.* / oauth.* — generic fallbacks for less-common providers
const AUTH_HOST_PATTERN = /^(accounts?|login|signin|auth|oauth)\./i;

const CLOSE_UNSEEN_AFTER = 5 * 60_000;

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

// ─── Init ────────────────────────────────────────────────────────────────────

function init({ win, accountsModule }) {
  mainWin  = win;
  accounts = accountsModule;
  ['show', 'restore', 'maximize', 'focus'].forEach(event => win.on(event, openActiveView));
}

function isWindowOpen() {
  return mainWin.isVisible() && !mainWin.isMinimized();
}

function setTray(t) {
  trayModule = t;
}

// ─── Bounds ──────────────────────────────────────────────────────────────────

function getBannerOffset() {
  return bannerVisible ? UPDATE_BANNER_HEIGHT : 0;
}

function getViewBounds() {
  const { width, height } = mainWin.getContentBounds();
  const offset = getBannerOffset();
  return {
    x:      SIDEBAR_WIDTH,
    y:      offset,
    width:  Math.max(1, width  - SIDEBAR_WIDTH),
    height: Math.max(1, height - offset),
  };
}

/** Toggle whether the update banner is taking up its row at the top of the window. */
function setBannerVisible(visible) {
  bannerVisible = !!visible;
  relayout();
}

/** Off-screen position with real dimensions so responsive layouts render fully. */
function getOffscreenBounds() {
  const { width, height } = mainWin.getContentBounds();
  return {
    x:      -9999,
    y:      0,
    width:  Math.max(1, width  - SIDEBAR_WIDTH),
    height: Math.max(1, height),
  };
}

// ─── View lifecycle ──────────────────────────────────────────────────────────

function createView(accountId, serviceId) {
  const accountList = accounts.getAccounts();
  const account     = accountList.find(a => a.id === accountId);
  if (!account) throw new Error('viewManager: account not found: ' + accountId);

  const provider = PROVIDERS[account.provider];
  if (!provider) throw new Error('viewManager: unknown provider: ' + account.provider);

  const service = provider.services.find(s => s.id === serviceId);
  if (!service) throw new Error('viewManager: unknown service: ' + serviceId);

  const key  = viewKey(accountId, serviceId);
  const sess = sessionManager.getOrCreateSession(accountId, provider);

  const view = new BrowserView({
    webPreferences: {
      session:                sess,
      contextIsolation:       true,
      nodeIntegration:        false,
      spellcheck:             true,
      backgroundThrottling:   false, // keep timers/animations running when unfocused
    },
  });

  // Place off-screen but with the real window dimensions.
  // A 1×1 viewport causes responsive SPAs (e.g. Zoho Mail) to collapse their
  // sidebar and never render the folder tree — unread counts become inaccessible.
  mainWin.addBrowserView(view);
  view.setBounds(key === activeKey ? getViewBounds() : getOffscreenBounds());

  view.webContents.loadURL(lastUrls.get(key) || service.url);

  view.webContents.once('destroyed', () => {
    if (views.get(key) !== view) return;
    views.delete(key);
    if (mainWin.isDestroyed()) return;
    mainWin.removeBrowserView(view);
    openActiveView();
  });

  // Gracefully recover from renderer crashes — reload to the service's home URL
  // rather than leaving a dead, blank view that can corrupt main-process state.
  view.webContents.on('render-process-gone', (_event, _details) => {
    if (view.webContents.isDestroyed()) return;
    try { view.webContents.loadURL(service.url); } catch { /* already destroyed */ }
  });

  view.webContents.on('did-fail-load', (_event, errorCode, _description, _url, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    setTimeout(() => {
      if (view.webContents && !view.webContents.isDestroyed()) view.webContents.reload();
    }, 5_000);
  });

  // Open popups/new windows in the system browser, except for auth-origin
  // popups which must stay in-app to share the account's session cookies.
  // Passkey challenges and OAuth flows open child windows that need access
  // to the same cookies/auth state as the parent page.
  const routeNewWindows = (contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      if (!opensInApp(url, view.webContents.getURL(), provider)) {
        if (isSafeExternalUrl(url)) require('electron').shell.openExternal(url);
        return { action: 'deny' };
      }

      // Allow in-app with the same isolated session so auth state is shared.
      // Use the partition string rather than a session instance — Electron's
      // setWindowOpenHandler propagates `partition` more reliably through
      // overrideBrowserWindowOptions than a `session` reference, which fixes
      // calendar-invite RSVP popups re-prompting for login.
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          webPreferences: {
            partition:        'persist:mailwing-' + accountId,
            contextIsolation: true,
            nodeIntegration:  false,
          },
        },
      };
    });
    contents.on('did-create-window', childWin => routeNewWindows(childWin.webContents));
  };
  routeNewWindows(view.webContents);

  // After an auth popup closes (post-login, post-passkey), the parent view is
  // often still on the signed-out landing page. Reload it so the inbox appears
  // without requiring an app restart. Only fire when the popup actually visited
  // an auth host — otherwise routine popups (calendar-invite RSVP, compose in
  // new window) would trigger spurious mailbox reloads on close.
  let reloadingFromPopup = false;
  view.webContents.on('did-create-window', (childWin, details) => {
    let sawAuthHost = false;
    const checkHost = (rawUrl) => {
      try {
        const h = new URL(rawUrl).hostname;
        if (AUTH_HOST_PATTERN.test(h)) sawAuthHost = true;
      } catch {}
    };
    if (details && details.url) checkHost(details.url);
    const trackUrl = (_e, url) => { if (url) checkHost(url); };
    childWin.webContents.on('did-navigate',            trackUrl);
    childWin.webContents.on('did-redirect-navigation', trackUrl);
    childWin.on('closed', () => {
      if (reloadingFromPopup) return;
      if (!sawAuthHost) return;
      if (!view || !view.webContents || view.webContents.isDestroyed()) return;
      reloadingFromPopup = true;
      try { view.webContents.reload(); } catch {}
      setTimeout(() => { reloadingFromPopup = false; }, 5000);
    });
  });

  // Mail views: track unread count, extract avatar, and inject provider CSS overrides
  if (serviceId === 'mail') {
    notifyAfter.set(accountId, Date.now() + 60_000);
    if (provider.unreadFeedUrl) startFeedCheck(accountId, provider);
    attachTitleWatcher(view, accountId, provider);
    attachUnreadPoller(view, accountId, provider);
    attachAvatarExtractor(view, accountId, provider, sess);
    if (provider.mailCSS) {
      view.webContents.on('did-finish-load', () => {
        view.webContents.insertCSS(provider.mailCSS).catch(() => {});
      });
    }
  }

  attachUnseenCloser(view, accountId, service, provider);
  views.set(key, view);
  return view;
}

function attachUnseenCloser(view, accountId, service, provider) {
  const key             = viewKey(accountId, service.id);
  const { webContents } = view;
  const { session }     = webContents;
  let lastSeen = Date.now();

  const timer = setInterval(async () => {
    if (key === activeKey && isWindowOpen()) lastSeen = Date.now();
    if (Date.now() - lastSeen < CLOSE_UNSEEN_AFTER) return;
    if (service.id === 'mail' && !feedChecks.get(accountId)?.works) return;
    if (webContents.isCurrentlyAudible() || BrowserWindow.getAllWindows().some(w => w.webContents.session === session)) return;
    if (provider.sendButtonSelector) {
      const writing = await webContents.executeJavaScript(`!!document.querySelector('${provider.sendButtonSelector}')`).catch(() => false);
      if (writing || webContents.isDestroyed()) return;
    }

    const url = webContents.getURL();
    if (urlMatchesDomains(url, [new URL(service.url).hostname]) && !url.includes('mailto')) lastUrls.set(key, url);
    else lastUrls.delete(key);
    webContents.close({ waitForBeforeUnload: true });
  }, 10_000);

  webContents.once('destroyed', () => clearInterval(timer));
}

function attachTitleWatcher(view, accountId, provider) {
  const applyTitle = (title) => {
    if (!title) return;

    // ── Unread count ─────────────────────────────────────────────────────
    const match = provider.unreadTitleRegex && provider.unreadTitleRegex.exec(title);
    // Only update the count when the title actually contains unread info.
    // Skipping non-matching titles (e.g. individual email subject lines in SPAs)
    // prevents SPA navigations from incorrectly zeroing out the live count.
    if (match) {
      // regex may have alternation groups — pick the first defined capture group
      const raw = match[1] ?? match[2];
      setUnreadCount(accountId, raw != null ? parseInt(raw, 10) : 0);
    }

    // ── Email extraction ─────────────────────────────────────────────────
    // Only discover the account email once (when it is not yet set). After
    // that, stop updating from titles so that a compose-window title like
    // "Re: Hi - recipient@example.com" never overwrites the account email
    // with the recipient's address.
    const stored = accounts.getAccounts().find(a => a.id === accountId);
    if (stored && !stored.email) {
      const emailMatch = title.match(/\b([\w.+%-]+@[\w.-]+\.[a-z]{2,})\b/i);
      if (emailMatch) {
        accounts.updateAccount(accountId, { email: emailMatch[1] });
        if (mainWin && !mainWin.isDestroyed()) {
          mainWin.webContents.send(IPC.ACCOUNTS_UPDATED, accounts.getAccounts());
        }
      }
    }
  };

  // Fire on explicit title changes AND on SPA navigations (hash-based routing)
  view.webContents.on('page-title-updated', (_e, title) => applyTitle(title));
  view.webContents.on('did-finish-load',    ()          => applyTitle(view.webContents.getTitle()));
  view.webContents.on('did-navigate-in-page', ()        => applyTitle(view.webContents.getTitle()));
}

function startFeedCheck(accountId, provider) {
  if (feedChecks.has(accountId)) return;
  const sess  = sessionManager.getOrCreateSession(accountId, provider);
  const check = { works: false };
  let startedChecks = 0;
  let appliedCheck  = 0;
  let misses        = 0;

  check.run = async () => {
    const checkId = ++startedChecks;
    try {
      const res  = await sess.fetch(provider.unreadFeedUrl);
      const feed = parseUnreadFeed(await res.text());
      if (checkId < appliedCheck || feedChecks.get(accountId) !== check) return;
      appliedCheck = checkId;
      misses = feed ? 0 : misses + 1;
      check.works = !!feed || (check.works && misses < 3);
      if (feed) applyUnreadFeed(accountId, feed);
      else if (misses >= 3 && !views.has(viewKey(accountId, 'mail'))) createView(accountId, 'mail');
    } catch { /* offline — next tick will retry */ }
  };

  check.timer = setInterval(check.run, 10_000);
  feedChecks.set(accountId, check);
  check.run();
}

/**
 * Keeps the unread count fresh while the mail page is open. Providers without a
 * feed run provider.unreadScript inside the page every 15 s.
 */
function attachUnreadPoller(view, accountId, provider) {
  if (!provider.unreadScript && !provider.unreadFeedUrl) return;

  const readPage = async () => {
    if (!view || !view.webContents || view.webContents.isDestroyed()) return;
    try {
      const count = await view.webContents.executeJavaScript(provider.unreadScript);
      if (typeof count === 'number' && count >= 0) setUnreadCount(accountId, count);
    } catch { /* page not ready yet — next tick will retry */ }
  };
  const poll = provider.unreadFeedUrl ? feedChecks.get(accountId).run : readPage;

  // Poll once after initial load, then on every subsequent load + on a timer
  view.webContents.on('did-finish-load', poll);
  view.webContents.on('page-title-updated', () => [0, 2_000, 6_000].forEach(delay => setTimeout(poll, delay)));
  if (!provider.unreadFeedUrl) {
    const timer = setInterval(poll, 15_000);
    view.webContents.once('destroyed', () => clearInterval(timer));
  }

  // ── Diagnostic (Zoho-only): drill into the nav pane to find the unread count element ──
  if (provider.id === 'zoho') {
    let diagnosed = false;
    const runDiag = async () => {
      if (diagnosed || !view || !view.webContents || view.webContents.isDestroyed()) return;
      // Only run once the title shows the user is logged in (contains '@')
      const title = view.webContents.getTitle();
      if (!title.includes('@')) return;
      diagnosed = true;
      try {
        const info = await view.webContents.executeJavaScript(`(function(){
          var out = { title: document.title, navTitles: [], numericEls: [], countEls: [] };
          // All elements inside the left nav with a title attribute
          var nav = document.querySelector('[aria-label="Left navigation pane"]') || document.body;
          nav.querySelectorAll('[title]').forEach(function(el) {
            var t = el.getAttribute('title');
            if (t) out.navTitles.push({ tag: el.tagName, cls: el.className.substring(0,60), title: t, text: el.textContent.trim().substring(0,30) });
          });
          // All spans/divs whose entire text is a positive integer (could be unread count)
          document.querySelectorAll('span, div, li, td').forEach(function(el) {
            var t = el.textContent.trim();
            if (/^\\d{1,4}$/.test(t)) {
              out.numericEls.push({ tag: el.tagName, id: el.id, cls: el.className.substring(0,60), text: t,
                parentCls: el.parentElement ? el.parentElement.className.substring(0,60) : '' });
            }
          });
          // Elements whose id/class contains count/unread/badge
          document.querySelectorAll('[id*="count" i],[id*="unread" i],[id*="badge" i],[class*="count"],[class*="unread"],[class*="badge"]').forEach(function(el) {
            out.countEls.push({ tag: el.tagName, id: el.id, cls: el.className.substring(0,60), text: el.textContent.trim().substring(0,20) });
          });
          return out;
        })()`);
        console.log('[Mailwing diag-zoho]');
        console.log('  title:', info.title);
        console.log('  nav title-attrs:', JSON.stringify(info.navTitles.slice(0, 20), null, 2));
        console.log('  numeric elements:', JSON.stringify(info.numericEls.slice(0, 20), null, 2));
        console.log('  count/unread/badge elements:', JSON.stringify(info.countEls.slice(0, 20), null, 2));
      } catch (e) {
        console.log('[Mailwing diag-zoho] error:', e.message);
      }
    };
    view.webContents.on('did-finish-load',     () => setTimeout(runDiag, 15000));
    view.webContents.on('did-navigate-in-page', () => setTimeout(runDiag, 3000));
    view.webContents.on('page-title-updated',   () => setTimeout(runDiag, 5000));
  }

  // ── Diagnostic (Outlook-only): discover folder-tree unread counter selectors and
  //    profile-button avatar location for the post-2024 Outlook Web layout.
  //    Remove this block once concrete selectors are encoded in providers.js.
  if (provider.id === 'outlook') {
    let diagnosed = false;
    const runDiag = async () => {
      if (diagnosed || !view || !view.webContents || view.webContents.isDestroyed()) return;
      const title = view.webContents.getTitle();
      // Outlook titles include "@" once the user is signed in
      if (!title.includes('@')) return;
      diagnosed = true;
      try {
        const info = await view.webContents.executeJavaScript(`(function(){
          var out = { title: document.title, ariaLabels: [], buttons: [], dataAttrs: [], treeitems: [] };
          // aria-labels matching inbox/unread/profile/account/me
          document.querySelectorAll('[aria-label]').forEach(function(el) {
            var lab = el.getAttribute('aria-label') || '';
            if (!/inbox|unread|profile|account|\\bme\\b/i.test(lab)) return;
            var img = el.querySelector ? el.querySelector('img') : null;
            out.ariaLabels.push({
              tag: el.tagName,
              label: lab.substring(0, 80),
              text: (el.textContent || '').trim().substring(0, 40),
              imgSrc: img ? (img.getAttribute('src') || '').substring(0, 120) : ''
            });
          });
          // buttons with their aria-label and any nested img.src
          document.querySelectorAll('button').forEach(function(b) {
            var lab = b.getAttribute('aria-label') || '';
            if (!lab) return;
            var img = b.querySelector('img');
            out.buttons.push({
              label: lab.substring(0, 80),
              imgSrc: img ? (img.getAttribute('src') || '').substring(0, 120) : '',
              dataApp: b.getAttribute('data-app-section') || '',
              dataTestId: b.getAttribute('data-testid') || ''
            });
          });
          // data-testid / data-app-section matching profile|persona|me|inbox|folder|count
          document.querySelectorAll('[data-testid], [data-app-section]').forEach(function(el) {
            var t = el.getAttribute('data-testid') || '';
            var a = el.getAttribute('data-app-section') || '';
            var combined = t + ' ' + a;
            if (!/profile|persona|me|inbox|folder|count/i.test(combined)) return;
            out.dataAttrs.push({
              tag: el.tagName,
              testId: t,
              appSection: a,
              text: (el.textContent || '').trim().substring(0, 30)
            });
          });
          // treeitems (folder tree nodes)
          document.querySelectorAll('[role="treeitem"], li[role="treeitem"]').forEach(function(el) {
            var lab = el.getAttribute('aria-label') || '';
            if (!/inbox/i.test(lab) && !/inbox/i.test(el.textContent || '')) return;
            var spans = [];
            el.querySelectorAll('span').forEach(function(s) {
              var st = (s.textContent || '').trim();
              if (st && st.length < 20) spans.push(st);
            });
            out.treeitems.push({
              label: lab.substring(0, 80),
              text: (el.textContent || '').trim().substring(0, 80),
              spans: spans.slice(0, 8)
            });
          });
          return out;
        })()`);
        console.log('[Mailwing diag-outlook]');
        console.log('  title:', info.title);
        console.log('  aria-labels (top 20):', JSON.stringify(info.ariaLabels.slice(0, 20), null, 2));
        console.log('  buttons (top 20):',     JSON.stringify(info.buttons.slice(0, 20), null, 2));
        console.log('  data-attrs (top 20):',  JSON.stringify(info.dataAttrs.slice(0, 20), null, 2));
        console.log('  treeitems (inbox):',    JSON.stringify(info.treeitems.slice(0, 10), null, 2));
      } catch (e) {
        console.log('[Mailwing diag-outlook] error:', e.message);
      }
    };
    view.webContents.on('did-finish-load',      () => setTimeout(runDiag, 15000));
    view.webContents.on('did-navigate-in-page', () => setTimeout(runDiag, 3000));
    view.webContents.on('page-title-updated',   () => setTimeout(runDiag, 5000));
  }
}

function attachAvatarExtractor(view, accountId, provider, sess) {
  let extracted = false;

  const tryExtract = async () => {
    // The view may be destroyed (account removed, render crash, app quitting)
    // before this timer fires — webContents becomes undefined in that case.
    if (extracted || !view || !view.webContents || view.webContents.isDestroyed()) return;

    try {
      // Try canvas-based extraction first — works for blob URLs (Outlook MSAL) and
      // same-origin images without needing auth headers. Falls back to returning the
      // raw HTTP src for main-process net.fetch (Gmail / Zoho cookie-based URLs).
      const result = await view.webContents.executeJavaScript(
        `(async function(){
           var sels = ${JSON.stringify(provider.avatarSelector)}.split(',');
           for (var i = 0; i < sels.length; i++) {
             var el = document.querySelector(sels[i].trim());
             if (!el) continue;
             var img = (el.tagName === 'IMG') ? el : el.querySelector('img');
             if (!img) continue;
             if (img.complete && img.naturalWidth > 0) {
               try {
                 var sz = Math.min(Math.max(img.naturalWidth, img.naturalHeight, 32), 128);
                 var canvas = document.createElement('canvas');
                 canvas.width = sz; canvas.height = sz;
                 canvas.getContext('2d').drawImage(img, 0, 0, sz, sz);
                 return canvas.toDataURL('image/jpeg', 0.85);
               } catch(e) {
                 // CORS taint — fall through to src URL for net.fetch
               }
             }
             // Image in DOM but not rendered yet (or CORS-tainted) — return the src
             // URL so the main process can fetch it via session cookies.
             var src = img.getAttribute('src') || img.src || (img.dataset && img.dataset.src) || img.getAttribute('data-original') || '';
             if (src.startsWith('http')) return src;
           }
           // background-image fallback (Zoho, CSS-based avatars)
           for (var j = 0; j < sels.length; j++) {
             var el2 = document.querySelector(sels[j].trim());
             if (!el2) continue;
             var bg = (window.getComputedStyle(el2).backgroundImage || '');
             var m = bg.match(/url\\(["']?(https?:[^"')]+)["']?\\)/);
             if (m) return m[1];
           }
           return '';
         })()`
      );

      if (!result) return;

      if (result.startsWith('data:')) {
        // Canvas succeeded (blob URLs or same-origin images)
        extracted = true;
        accounts.updateAccount(accountId, { avatarDataURL: result });
        if (mainWin && !mainWin.isDestroyed()) {
          mainWin.webContents.send(IPC.ACCOUNTS_UPDATED, accounts.getAccounts());
        }
        return;
      }

      if (!result.startsWith('http')) return;

      // HTTP URL — fetch via session cookies (works for Gmail / Zoho)
      const res = await net.fetch(result, { session: sess });
      if (!res.ok) return;

      const buf     = Buffer.from(await res.arrayBuffer());
      const mime    = res.headers.get('content-type') || 'image/jpeg';
      const dataURL = `data:${mime};base64,` + buf.toString('base64');

      extracted = true;
      accounts.updateAccount(accountId, { avatarDataURL: dataURL });

      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send(IPC.ACCOUNTS_UPDATED, accounts.getAccounts());
      }
    } catch {
      // Avatar extraction is best-effort; silence all errors
    }
  };

  // Schedule multiple retry attempts after load — Zoho Mail's profile image
  // only appears in the DOM at ~15–30 s (SPA renders asynchronously).
  // Also retry 3 s after each in-page navigation (Zoho fires these as it routes).
  view.webContents.on('did-finish-load', () => {
    // Outlook's MeControl avatar can render as late as ~60 s on slow networks; extra retry at 75 s
    [8000, 15000, 25000, 45000, 75000].forEach(d => setTimeout(tryExtract, d));
  });
  view.webContents.on('did-navigate-in-page', () => setTimeout(tryExtract, 3000));
}

// ─── Show / hide ─────────────────────────────────────────────────────────────

function showView(accountId, serviceId) {
  activeKey = viewKey(accountId, serviceId);

  // Move every other view off-screen (keeps them loaded, avoids reload flicker).
  // Keep real dimensions so responsive SPAs don't collapse their layout.
  for (const [key, view] of views) {
    view.setBounds(key === activeKey ? getViewBounds() : getOffscreenBounds());
  }

  if (views.has(activeKey)) mainWin.setTopBrowserView(views.get(activeKey));
  else openActiveView();
  mainWin.webContents.send(IPC.ACTIVE_VIEW_CHANGED, { accountId, serviceId });
}

function openActiveView() {
  if (activeKey && !views.has(activeKey) && isWindowOpen()) createView(...activeKey.split(':'));
}

function reloadView(accountId, serviceId) {
  const view = views.get(viewKey(accountId, serviceId));
  if (view && !view.webContents.isDestroyed()) {
    view.webContents.reload();
  }
}

/** Remove all views from all accounts and clear state (called on window close). */
function destroyAllViews() {
  for (const view of views.values()) {
    try {
      if (mainWin && !mainWin.isDestroyed()) mainWin.removeBrowserView(view);
      if (view.webContents && !view.webContents.isDestroyed()) view.webContents.destroy();
    } catch { /* ignore */ }
  }
  views.clear();
  activeKey = null;
  for (const { timer } of feedChecks.values()) clearInterval(timer);
  feedChecks.clear();
}

/** Remove all views for an account and clean up. */
function destroyAccountViews(accountId) {
  if (activeKey && activeKey.startsWith(accountId + ':')) {
    activeKey = null;
  }

  for (const [key, view] of views) {
    if (!key.startsWith(accountId + ':')) continue;
    try {
      mainWin.removeBrowserView(view);
      view.webContents.destroy();
    } catch { /* ignore */ }
    views.delete(key);
  }

  unreadCounts.delete(accountId);
  notifyAfter.delete(accountId);
  newestMessageSeen.delete(accountId);
  clearInterval(feedChecks.get(accountId)?.timer);
  feedChecks.delete(accountId);

  broadcastUnread();
  sessionManager.destroySession(accountId);
}

// ─── Mail checks ──────────────────────────────────────────────────────────────

/**
 * Start checking every account for new mail: through the feed if the provider
 * has one, otherwise through its mail page, loaded off-screen.
 * Call once at startup after showing the first account.
 */
function startMailChecks() {
  for (const account of accounts.getAccounts()) {
    const provider = PROVIDERS[account.provider];
    if (!provider) continue;
    if (provider.unreadFeedUrl) startFeedCheck(account.id, provider);
    else if (!views.has(viewKey(account.id, 'mail'))) createView(account.id, 'mail');
  }
}

// ─── Relayout ─────────────────────────────────────────────────────────────────

/** Called on window resize — updates the active view's bounds. */
function relayout() {
  if (!activeKey) return;
  const view = views.get(activeKey);
  if (view && !view.webContents.isDestroyed()) {
    view.setBounds(getViewBounds());
  }
}

/**
 * Temporarily move the active BrowserView off-screen so HTML overlays
 * (e.g. the bug report modal) can render over the full window.
 */
function hideActiveView() {
  if (!activeKey) return;
  const view = views.get(activeKey);
  if (view && !view.webContents.isDestroyed()) {
    view.setBounds(getOffscreenBounds());
  }
}

/** Restore the active BrowserView to its normal on-screen position. */
function revealActiveView() {
  if (!activeKey) return;
  const view = views.get(activeKey);
  if (view && !view.webContents.isDestroyed()) {
    view.setBounds(getViewBounds());
    mainWin.setTopBrowserView(view);
  }
}

// ─── Accessors ───────────────────────────────────────────────────────────────

function getView(accountId, serviceId) {
  return views.get(viewKey(accountId, serviceId));
}

function getActiveAccountId() {
  if (!activeKey) return null;
  return activeKey.split(':')[0];
}

// ─── Internal helpers ────────────────────────────────────────────────────────

function viewKey(accountId, serviceId) {
  return `${accountId}:${serviceId}`;
}

function opensInApp(url, pageUrl, provider) {
  if (!urlMatchesDomains(url, provider.safeDomains)) return false;
  const appHosts = [pageUrl, ...provider.services.map(s => s.url)].map(u => new URL(u).hostname);
  return AUTH_HOST_PATTERN.test(new URL(url).hostname) || urlMatchesDomains(url, appHosts);
}

function decodeXml(text) {
  return text.replace(/&(?:#(\d+)|#x([\da-fA-F]+)|(amp|lt|gt|quot|apos));/g, (_match, decimal, hex, name) =>
    name ? XML_ENTITIES[name] : String.fromCodePoint(decimal || parseInt(hex, 16)));
}

function parseUnreadFeed(xml) {
  const count = xml.match(/<fullcount>(\d+)<\/fullcount>/);
  if (!count) return null;
  const messages = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, entry]) => {
    const text = pattern => decodeXml(entry.match(pattern)?.[1] || '');
    return {
      time:    Date.parse(text(/<modified>([^<]+)/)),
      from:    text(/<author>\s*<name>([^<]+)/) || text(/<email>([^<]+)/),
      subject: text(/<title>([^<]+)/) || '(no subject)',
    };
  }).filter(message => !Number.isNaN(message.time));
  return { count: +count[1], messages };
}

function applyUnreadFeed(accountId, feed) {
  const seen = newestMessageSeen.get(accountId);
  const fresh = feed.messages.filter(message => message.time > seen);
  newestMessageSeen.set(accountId, Math.max(seen || 0, ...feed.messages.map(message => message.time)));
  unreadCounts.set(accountId, feed.count);
  if (fresh.length) notifications.fireNewEmailNotification(accountId, fresh.length, fresh);
  broadcastUnread();
}

function setUnreadCount(accountId, count) {
  const prev = unreadCounts.get(accountId) || 0;
  unreadCounts.set(accountId, count);
  if (count > prev && Date.now() > notifyAfter.get(accountId)) {
    notifyAfter.set(accountId, Date.now() + 5_000);
    notifications.fireNewEmailNotification(accountId, count - prev);
  }
  broadcastUnread();
}

function broadcastUnread() {
  if (!mainWin || mainWin.isDestroyed()) return;
  const counts = Object.fromEntries(unreadCounts);
  mainWin.webContents.send(IPC.UNREAD_UPDATED, counts);
  // Keep dock badge + menu bar title in sync
  const total = Array.from(unreadCounts.values()).reduce((s, n) => s + n, 0);
  if (trayModule) trayModule.updateBadge(total);
}

module.exports = {
  init,
  setTray,
  showView,
  reloadView,
  getView,
  destroyAllViews,
  destroyAccountViews,
  getActiveAccountId,
  relayout,
  startMailChecks,
  hideActiveView,
  revealActiveView,
  setBannerVisible,
};
