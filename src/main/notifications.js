'use strict';

const path = require('path');
const { Notification, app } = require('electron');

let accountsModule   = null;
let viewManagerModule = null;
let mainWin          = null;

function init({ accountsModule: am, viewManagerModule: vm, win }) {
  accountsModule    = am;
  viewManagerModule = vm;
  mainWin           = win;
}

/**
 * Fire a desktop notification for new mail in a given account.
 * Uses Electron-native Notification (not Web Notifications API) so that
 * click handling is reliable and works even when the app window is hidden.
 *
 * @param {string} accountId
 * @param {number} newCount   Number of new messages since last check
 */
function fireNewEmailNotification(accountId, newCount, messages = []) {
  if (!Notification.isSupported()) return;

  const account = accountsModule ? accountsModule.getAccounts().find(a => a.id === accountId) : null;
  const label   = account?.email || (account?.provider ? `${account.provider} account` : 'your account');
  const lines   = messages.map(m => `${m.from} - ${m.subject}`.replace(/^(.{39}).{2,}/su, '$1…'));

  const iconPath = path.join(__dirname, '../../build/icon.png');

  const n = new Notification({
    title: `${newCount > 1 ? `${newCount} new messages` : 'New message'} in ${label}`,
    body:  messages.length === 1
      ? `${messages[0].from}\n${messages[0].subject}`
      : (lines.length > 4 ? [...lines.slice(0, 3), `+ ${lines.length - 3} more`] : lines).join('\n'),
    icon:  iconPath,
    silent: false,
  });

  n.on('click', () => {
    if (!mainWin || mainWin.isDestroyed()) return;

    // Switch to this account's mail view
    if (viewManagerModule) {
      viewManagerModule.showView(accountId, 'mail');
    }

    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show();
    mainWin.focus();
    app.focus({ steal: true });
  });

  n.show();
}

module.exports = { init, fireNewEmailNotification };
