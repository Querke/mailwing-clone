# Debugging Mailwing

How to test the app from the inside on Windows. A script can read the badges, send a test mail, restart the app in the tray or cut the internet, so nobody has to click through it by hand.

The debug app is the normal app with `debug/main.js` in front of it. That file does two things:

- It keeps a list of events: app start, window shown or hidden, notification sent, shown or failed.
- It opens a named pipe. A script sent through the pipe runs in the app's main process.

The normal build contains none of this.

## Rules

- **Send test mail only between accounts in the app.** Start the subject with "Mailwing test", so the mails are easy to find and delete.
- **Quit the debug app when you are done.** While it runs, any program you run can connect to the pipe and read the mail through it.
- **Leave "Start in tray with Windows" alone in the debug app.** Both apps share that Windows setting, so Windows would start the debug app instead of Mailwing.
- **Keep your scripts outside the repo.** `send.js` has your addresses in it.

## 1. Build

```powershell
npm install
npm run debug:build
```

The app lands in `dist\debug\win-unpacked`. When the build is done, move it to a folder where self-built apps may run, for example `C:\dev`:

```powershell
if (Test-Path C:\dev\Mailwing-debug) { Remove-Item C:\dev\Mailwing-debug -Recurse -Force }
[IO.Directory]::Move("$PWD\dist\debug\win-unpacked", "C:\dev\Mailwing-debug")
```

Build again after every change in `src/` or `debug/`.

## 2. Start

To test with your real accounts, quit Mailwing first: right-click the tray icon → Quit. The X only hides it. Both apps use the same profile, and only one of them can run on it.

```powershell
$pipe = "mailwing-debug-$(New-Guid)"
& C:\dev\Mailwing-debug\Mailwing.exe "--control-pipe=$pipe"
```

You can add these to the second line:

- `--start-in-tray` starts it hidden, the way Windows starts Mailwing.
- `"--user-data-dir=C:\dev\Mailwing-debug-profile"` gives it its own profile, so Mailwing can stay open. The profile starts without accounts. Accounts you add there exist only in the debug app.

## 3. Run a script

In the same PowerShell window, from the repo folder:

```powershell
node debug/run.js $pipe C:\path\to\state.js
```

A script is the body of an async function: `await` works, and the value you `return` is printed as JSON. It can use these names:

| Name | What it is |
|---|---|
| `electron` | Electron's main process module |
| `events` | Everything recorded since the app started, with the time |
| `accounts` | `src/main/accounts.js`, for example `accounts.getAccounts()` |
| `viewManager` | `src/main/viewManager.js`, for example `viewManager.getView(account.id, 'mail')` |
| `providers` | The provider list in `src/shared/providers.js` |

## Scripts for common checks

A Gmail page is only open while you use it. `links.js` and `offline.js` need the page of the first account, so start the app without `--start-in-tray` for those.

### What is the app doing? (`state.js`)

```js
return {
  version: electron.app.getVersion(),
  profile: electron.app.getPath('userData'),
  windows: electron.BrowserWindow.getAllWindows().map(w => ({ visible: w.isVisible(), minimized: w.isMinimized(), focused: w.isFocused() })),
  accounts: accounts.getAccounts().map((account) => {
    const view = viewManager.getView(account.id, 'mail');
    return { email: account.email, page: view ? view.webContents.getURL() : 'closed' };
  }),
  events,
};
```

### Does the badge match Gmail? (`badges.js`)

```js
const sidebar = electron.BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('renderer/index.html'));
const badges = await sidebar.webContents.executeJavaScript(`Object.fromEntries(
  [...document.querySelectorAll('.account-btn')].map(b => [b.dataset.accountId, b.querySelector('.unread-badge').textContent])
)`);
const result = [];
for (const { id, email } of accounts.getAccounts().filter(a => a.provider === 'google')) {
  const page = viewManager.getView(id, 'mail')?.webContents;
  const feed = await (await electron.session.fromPartition('persist:mailwing-' + id).fetch(providers.google.unreadFeedUrl)).text();
  result.push({
    email,
    badge: badges[id],
    feed: feed.match(/<fullcount>(\d+)</)?.[1],
    gmailMenu: page ? await page.executeJavaScript(`document.querySelector('a[href$="#inbox"][aria-label]')?.getAttribute('aria-label')`) : 'page closed',
  });
}
return result;
```

`badge` and `feed` must be the same, and so must the number in `gmailMenu` if the page is open.

### Do unseen pages close? (`pages.js`)

```js
const open = () => accounts.getAccounts().filter(a => viewManager.getView(a.id, 'mail')).map(a => a.email);
const result = { before: open() };
const { now } = Date;
Date.now = () => now() + 6 * 60_000;
await new Promise(resolve => setTimeout(resolve, 12_000));
Date.now = now;
result.after = open();
return result;
```

This moves the app's clock 6 minutes ahead for 12 seconds. With only Gmail accounts, `after` must list just the account you see in the window, or nothing when the window is in the tray.

### Send a test mail (`send.js`)

```js
const FROM = 'a@example.com';
const TO = 'b@example.com';
const SUBJECT = 'Mailwing test 1';

const own = accounts.getAccounts();
const from = own.find(a => a.email === FROM);
if (!from || !own.some(a => a.email === TO)) throw new Error('Both addresses must be accounts in the app');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const compose = new electron.BrowserWindow({
  show: false,
  width: 1000,
  height: 800,
  webPreferences: { partition: 'persist:mailwing-' + from.id, backgroundThrottling: false },
});
const page = code => compose.webContents.executeJavaScript(code).catch(() => null);

try {
  await compose.loadURL(`https://mail.google.com/mail/u/0/?view=cm&fs=1&tf=1&to=${encodeURIComponent(TO)}&su=${encodeURIComponent(SUBJECT)}&body=Test`);
  for (let i = 0; i < 120 && !(await page(`!!document.querySelector('.aoO') && !!document.querySelector('input[name="subjectbox"]')`)); i++) await wait(250);

  const draft = await page(`({
    subject: document.querySelector('input[name="subjectbox"]').value,
    to: [...new Set([...document.querySelectorAll('[role="dialog"] [data-hovercard-id], form [data-hovercard-id], [name="to"]')]
      .map(e => e.getAttribute('data-hovercard-id') || e.value).filter(Boolean))],
  })`);
  if (!draft || draft.subject !== SUBJECT || draft.to.length !== 1 || !draft.to[0].includes(TO)) return { sent: false, draft };

  await wait(5_000);
  const button = await page(`(() => {
    const r = document.querySelector('.aoO').getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  const { debugger: devtools } = compose.webContents;
  devtools.attach('1.3');
  await devtools.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  await devtools.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...button });
  await devtools.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...button, button: 'left', clickCount: 1 });
  await devtools.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...button, button: 'left', clickCount: 1 });

  for (let i = 0; i < 75 && !compose.isDestroyed(); i++) await wait(200);
  return { sent: compose.isDestroyed(), draft };
} finally {
  if (!compose.isDestroyed()) compose.destroy();
}
```

Gmail closes the compose window when the mail is sent, so `"sent": true` means it went out.

### Does a notification show?

1. Start the debug app, with `--start-in-tray` to test the tray. Wait 15 seconds: the first read of the inbox never notifies.
2. Run `send.js`.
3. Wait 15 seconds and run `state.js`. `events` must end with `notification sent` and `notification shown by Windows`, both with the sender, the subject and the address it was sent to.

### Does it start in the tray? (`restart.js`)

```js
const edit = electron.Menu.getApplicationMenu().items.find(i => i.label === 'Edit');
const item = edit.submenu.items.find(i => i.label.startsWith('Restart in Tray'));
setTimeout(() => item.click(), 300);
return item.label;
```

This clicks Edit → "Restart in Tray (like Windows start)". The pipe closes and comes back under the same name, usually within 15 seconds, but up to 1.5 minutes on a busy PC. Then `state.js` must show `"visible": false`, and the first event must be `app start --start-in-tray`.

### Where does a link open? (`links.js`)

```js
const { webContents } = viewManager.getView(accounts.getAccounts()[0].id, 'mail');
const { openExternal } = electron.shell;
const result = {};
let url;
const onAppWindow = (_event, win) => { result[url] = 'app window'; setImmediate(() => win.destroy()); };
electron.shell.openExternal = async () => { result[url] = 'browser'; };
electron.app.on('browser-window-created', onAppWindow);
try {
  for (url of ['https://example.com', 'https://www.google.com/url?q=https://example.com', 'https://docs.google.com']) {
    await webContents.executeJavaScript(`void window.open(${JSON.stringify(url)})`, true);
    await new Promise(resolve => setTimeout(resolve, 500));
  }
} finally {
  electron.shell.openExternal = openExternal;
  electron.app.off('browser-window-created', onAppWindow);
}
return result;
```

The first two must say `browser`, the last one `app window`. Nothing opens in the browser during this test.

### What happens without internet? (`offline.js`)

```js
const { webContents } = viewManager.getView(accounts.getAccounts()[0].id, 'mail');
const { session } = webContents;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const pageWorks = () => webContents.executeJavaScript(`!location.href.startsWith('chrome-error:')`);
const result = { before: await pageWorks() };
try {
  await session.setProxy({ proxyRules: 'http://127.0.0.1:9' });
  await session.closeAllConnections();
  webContents.reload();
  await wait(5_000);
  result.offline = await pageWorks();
} finally {
  await session.setProxy({ mode: 'system' });
  await session.closeAllConnections();
}
await wait(20_000);
result.backOnline = await pageWorks();
return result;
```

It must say `true`, `false`, `true`.

### Quit (`quit.js`)

```js
setTimeout(() => electron.app.quit(), 300);
return 'quitting';
```

## How the app decides

- **Open pages:** a page opens when the window shows it, and closes once it has been out of sight for 5 minutes. It stays open while a mail is being written, sound is playing, one of the account's popup windows is open, or the page reports unsaved work. The mail pages of the other providers never close, because their unread count is read from the page.
- **Gmail login:** if the feed gives no count three times in a row, the app opens the account's page in the background, because loading it renews the login. The page stays open until the feed works again.
- **Gmail badge:** `<fullcount>` in Gmail's Atom feed for the whole inbox, read every 10 seconds, with or without an open page, and right after the page title changes. The feed for only the Primary category is not enough: Gmail keeps sorting mail into categories such as Updates, even with the category tabs turned off.
- **Gmail notification:** a mail in the feed with a newer `<modified>` time than the newest one seen so far. The first read after a start only sets that time, so mail that came while the app was closed does not notify. The sender and subject come from the same feed. In a thread, `<author>` is the last person who wrote. Mails that arrive between two reads share one notification with one line per mail. Windows shows four lines, so with five or more mails it lists the newest three and how many more there are.
- **Notification for the other providers:** the unread count went up. They only give a count, so there is no sender or subject. Each account gets at most one notification every 5 seconds, and none in the first minute after a start.
- **Links:** `opensInApp` in `src/main/viewManager.js`. Sign-in pages, the page's own site and the provider's services stay in the app. The rest goes to the default browser.
- **No internet:** a page that fails to load is loaded again after 5 seconds, until it works.

## Problems you can run into

- **`run.js` says `connect ENOENT`:** no app is listening on that pipe name. It is not running, still restarting, or was started with another name.
- **The debug app closes at once and Mailwing comes to the front:** Mailwing is still running on the same profile.
- **A mail link opens the debug app:** both apps register for `mailto:` links when they start, and the last one started wins. Restart Mailwing to switch it back.
- **Mailwing is in the process list after you quit it:** Windows can keep an ended process listed for up to 90 seconds. This lists only the running ones:
  ```powershell
  Get-Process Mailwing -ErrorAction SilentlyContinue | Where-Object { -not $_.HasExited }
  ```
- **Gmail ignores scripted clicks:** `element.click()` does nothing on the Send button, and neither do real mouse events in the first seconds after the page loads. That is why `send.js` waits 5 seconds and clicks through `webContents.debugger`.
- **`session.enableNetworkEmulation` does not take Gmail offline.** A proxy address that nothing listens on does.
- **Seen once, not explained:** after a start in the tray while the PC was busy building, both Gmail pages stayed frozen. Hiding the window and opening it again fixed it.

## Put the fix into Mailwing

```powershell
npx electron-builder --win dir --publish never
```

Quit Mailwing and the debug app, then swap the folders. The old one stays as `Mailwing-previous` until the next swap:

```powershell
if (Test-Path C:\dev\Mailwing-previous) { Remove-Item C:\dev\Mailwing-previous -Recurse -Force }
[IO.Directory]::Move("C:\dev\Mailwing", "C:\dev\Mailwing-previous")
[IO.Directory]::Move("$PWD\dist\win-unpacked", "C:\dev\Mailwing")
```
