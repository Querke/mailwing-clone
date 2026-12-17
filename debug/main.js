'use strict';

const net = require('net');
const electron = require('electron');

const pipeName = electron.app.commandLine.getSwitchValue('control-pipe');
const events = [];
const note = text => events.push(`${new Date().toTimeString().slice(0, 8)} ${text}`);

const showNotification = electron.Notification.prototype.show;
electron.Notification.prototype.show = function () {
  this.on('show', () => note(`notification shown by Windows: ${this.title} | ${this.body}`));
  this.on('failed', (_e, error) => note(`notification failed: ${error}`));
  note(`notification sent: ${this.title} | ${this.body}`);
  return showNotification.call(this);
};

const relaunch = electron.app.relaunch;
electron.app.relaunch = (options = {}) => relaunch.call(electron.app, {
  ...options,
  args: [...(options.args || []), ...process.argv.filter(arg => /^--(control-pipe|user-data-dir)=/.test(arg))],
});

electron.app.on('browser-window-created', (_e, win) => {
  ['show', 'hide', 'minimize', 'restore', 'focus', 'blur'].forEach(ev => win.on(ev, () => note(`window ${ev}`)));
});

const scope = {
  electron,
  events,
  accounts: require('../src/main/accounts'),
  viewManager: require('../src/main/viewManager'),
  providers: require('../src/shared/providers').PROVIDERS,
};
const AsyncFunction = (async () => {}).constructor;

if (pipeName) {
  net.createServer((socket) => {
    let code = '';
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      code += chunk;
      if (!code.endsWith('\0')) return;
      new AsyncFunction(...Object.keys(scope), code.slice(0, -1))(...Object.values(scope))
        .then(result => ({ result }), error => ({ error: String((error && error.stack) || error) }))
        .then(reply => socket.end(JSON.stringify(reply)));
    });
  }).listen(`\\\\.\\pipe\\${pipeName}`);
}

note(`app start ${process.argv.slice(1).filter(arg => !arg.includes('control-pipe')).join(' ')}`);
require('../src/main/index.js');
