'use strict';

// Writes the rendered chat page HTML to test/page.html for the shared M7 page
// behavior test suite (test/chat-page.test.js). test/page.html is git-ignored.

const fs = require('fs');
const path = require('path');
const { render } = require('../src/web/chat-page');

const outPath = path.join(__dirname, 'page.html');
fs.writeFileSync(outPath, render('/agent'), 'utf8');
