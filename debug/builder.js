'use strict';

const { build } = require('../package.json');

module.exports = {
  ...build,
  files: [...build.files, 'debug/main.js'],
  directories: { output: 'dist/debug' },
  extraMetadata: { main: 'debug/main.js' },
};
