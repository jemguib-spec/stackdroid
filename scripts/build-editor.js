#!/usr/bin/env node
'use strict';
// Regroupe l'éditeur de code (CodeMirror 6 + langages + vérification) dans public/vendor/editor.js.
// À relancer après une mise à jour des paquets @codemirror/* : npm run build:editor
const path = require('path');
const esbuild = require('esbuild');

esbuild.build({
  entryPoints: [path.join(__dirname, 'editor', 'entry.js')],
  outfile: path.join(__dirname, '..', 'public', 'vendor', 'editor.js'),
  bundle: true, minify: true, format: 'iife', target: ['chrome80'], legalComments: 'eof',
}).then(() => console.log('public/vendor/editor.js prêt')).catch((e) => { console.error(e.message); process.exit(1); });
