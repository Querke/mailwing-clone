'use strict';

const fs = require('fs');
const net = require('net');

const [pipeName, file] = process.argv.slice(2);
const socket = net.connect(`\\\\.\\pipe\\${pipeName}`);
let reply = '';
socket.setEncoding('utf8');
socket.on('error', error => { console.error(error.message); process.exit(1); });
socket.on('data', (chunk) => { reply += chunk; });
socket.on('end', () => {
  const { result, error } = JSON.parse(reply);
  console.log(error || JSON.stringify(result, null, 2));
  process.exit(error ? 1 : 0);
});
socket.write(fs.readFileSync(file, 'utf8') + '\0');
