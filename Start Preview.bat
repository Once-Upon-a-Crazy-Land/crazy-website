@echo off
setlocal
cd /d "%~dp0"
title Crazyland - local preview
set "runtime="
for %%N in (node.exe) do set "runtime=%%~$PATH:N"
if not defined runtime for /f "delims=" %%N in ('powershell.exe -NoProfile -Command "Get-AppxPackage OpenAI.CodexPrimaryRuntime* | ForEach-Object { Join-Path $_.InstallLocation 'dependencies\node\bin\node.exe' } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1"') do set "runtime=%%N"
if not defined runtime (
  echo Please install Node.js 18 or newer from https://nodejs.org and try again.
  pause
  exit /b 1
)
"%runtime%" -e "const src=require('node:fs').readFileSync(process.argv[1],'utf8');eval(src.slice(src.lastIndexOf('// PREVIEW SERVER')+17))" "%~f0" "%~1"
if errorlevel 1 (
  echo Preview failed. Check the message above.
  pause
  exit /b 1
)
exit /b 0

// PREVIEW SERVER
const express = require('express');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const app = express();
const images = new Map();
let data = { revision: randomUUID(), book: null };
let origin;

// Only serve the demo assets and in-memory state on the local loopback port.
app.use((req, res, next) => {
  if ('http://' + req.headers.host !== origin ||
      (req.headers.origin && req.headers.origin !== origin)) return res.sendStatus(403);
  res.set('Cache-Control', 'no-store');
  next();
});
app.use('/book-assets', express.static('book/assets'));
app.get('/', (req, res) => res.sendFile('book/book-turn.html', { root: process.cwd() }));
app.get('/admin', (req, res) => res.sendFile('book/admin.html', { root: process.cwd() }));
app.get('/admin/book-editor.js', (req, res) => {
  res.type('js').send(fs.readFileSync('book/admin.js', 'utf8')
    .replace('Changes save for all visitors.', 'Local preview. Changes disappear when the server closes.')
    .replace('Saved for all visitors.', 'Saved in this preview only.'));
});
app.get(['/api/book', '/api/admin/book'], (req, res) => res.json(data));
app.put('/api/admin/book', express.json({ limit: '16mb' }), (req, res) => {
  if (req.body?.revision !== data.revision) return res.sendStatus(409);
  data = { revision: req.body.updateId, book: req.body.book };
  res.json({ revision: data.revision });
});
app.put('/api/admin/book/images/:id', express.raw({ type: 'image/*', limit: '32mb' }), (req, res) => {
  const type = req.get('content-type');
  if (!/^image\/(png|jpeg|webp|gif|avif)$/.test(type)) return res.sendStatus(415);
  images.set(req.params.id, { type, bytes: req.body });
  res.sendStatus(200);
});
app.get(['/api/admin/book/images/:id', '/api/book/images/:id'], (req, res) => {
  const image = images.get(req.params.id);
  if (!image) return res.sendStatus(404);
  res.type(image.type).send(image.bytes);
});

const server = app.listen(0, '127.0.0.1', () => {
  origin = 'http://127.0.0.1:' + server.address().port;
  console.log('Admin: ' + origin + '/admin');
  console.log('Reader: ' + origin + '/');
  console.log('Keep this window open. Closing it clears your preview changes.');
  if (process.argv[2] !== '--test') {
    for (const path of ['/admin', '/']) {
      execFile('rundll32.exe', ['url.dll,FileProtocolHandler', origin + path], error => {
        if (error) console.log('Open ' + origin + path + ' in your browser.');
      });
    }
  }
});
if (process.argv[2] === '--test') process.stdin.on('data', () => server.close());

