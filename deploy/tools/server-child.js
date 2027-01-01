'use strict';
/** Runs the cafe server; ends together with the host, never on its own. */
const path = require('node:path');

process.on('disconnect', () => process.exit(0));
require(path.join(process.argv[2], 'dist', 'main.js'));
