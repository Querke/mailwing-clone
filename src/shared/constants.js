'use strict';

const SIDEBAR_WIDTH = 72;
const START_IN_TRAY_ARG = '--start-in-tray';

const IPC = {
  // renderer → main (invoke = async request/response)
  GET_ACCOUNTS:      'get-accounts',
  GET_PROVIDERS:     'get-providers',
  GET_DARK_MODE:     'get-dark-mode',
  GET_NOTES:         'get-notes',
  ADD_NOTE:          'add-note',
  TOGGLE_NOTE:       'toggle-note',
  REMOVE_NOTE:       'remove-note',
  UPDATE_NOTE:       'update-note',

  // renderer → main (send = fire and forget)
  SWITCH_VIEW:       'switch-view',
  ADD_ACCOUNT:       'add-account',
  REMOVE_ACCOUNT:    'remove-account',
  RELOAD_VIEW:       'reload-view',
  SHOW_ADD_MENU:       'show-add-account-menu',
  SHOW_ACCOUNT_MENU:   'show-account-context-menu',
  REORDER_ACCOUNTS:    'reorder-accounts',
  OPEN_EXTERNAL:       'open-external',
  OVERLAY_MODE:        'overlay-mode',
  BANNER_VISIBLE:      'banner-visible',
  DISMISS_UPDATE:      'dismiss-update',
  OPEN_RELEASE_PAGE:   'open-release-page',

  // renderer → main (invoke = async request/response)
  GET_SYSTEM_INFO:   'get-system-info',

  // main → renderer (push)
  ACCOUNTS_UPDATED:  'accounts-updated',
  ACTIVE_VIEW_CHANGED: 'active-view-changed',
  UNREAD_UPDATED:    'unread-updated',
  DARK_MODE_CHANGED: 'dark-mode-changed',
  SHOW_BUG_REPORT:   'show-bug-report',
  NOTES_UPDATED:     'notes-updated',
  UPDATE_AVAILABLE:  'update-available',
};

function urlMatchesDomains(url, domains) {
  try {
    const { hostname } = new URL(url);
    return domains.some(d => hostname === d || hostname.endsWith('.' + d));
  } catch {
    return false;
  }
}

function isSafeExternalUrl(url) {
  try {
    return ['http:', 'https:', 'mailto:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

module.exports = { SIDEBAR_WIDTH, START_IN_TRAY_ARG, IPC, urlMatchesDomains, isSafeExternalUrl };
