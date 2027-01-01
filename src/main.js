// MRKOne Steward: the Electron app for stewards. Runs the local server (ACC broadcast client + steward page) and shows it.
// Split off MRKOne TV on 2027-01-01 (Mark): stream app and steward app are two programs.
'use strict';
const { app, BrowserWindow, Menu, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { createServer } = require('./server');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

// Not 8090, so MRKOne TV and MRKOne Steward can run on the same PC.
const PORT = 8091;
let win = null;
let server = null;
const logLines = [];
// The log also goes to mrkone-steward.log in the app's data folder (menu: Open log file).
let logFile = null;
const log = (m) => {
  const line = new Date().toLocaleTimeString() + '  ' + m; logLines.push(line); if (logLines.length > 200) logLines.shift(); console.log(line);
  try {
    if (!logFile) logFile = path.join(app.getPath('userData'), 'mrkone-steward.log');
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 2e6) fs.renameSync(logFile, logFile + '.old');
    fs.appendFileSync(logFile, new Date().toISOString().slice(0, 10) + ' ' + line + '\n');
  } catch { /* no log file */ }
};

/** First start: take over the track maps and the steward settings MRKOne TV already has on this PC. */
function importFromTv(dataDir) {
  const tv = path.join(app.getPath('appData'), 'MRKOne TV');
  try {
    const from = path.join(tv, 'trackmaps'), to = path.join(dataDir, 'trackmaps');
    if (fs.existsSync(from)) {
      fs.mkdirSync(to, { recursive: true });
      for (const f of fs.readdirSync(from)) if (f.endsWith('.json') && !fs.existsSync(path.join(to, f))) fs.copyFileSync(path.join(from, f), path.join(to, f));
    }
    const mine = path.join(dataDir, 'settings.json'), theirs = path.join(tv, 'settings.json');
    if (!fs.existsSync(mine) && fs.existsSync(theirs)) {
      const s = JSON.parse(fs.readFileSync(theirs, 'utf8'));
      fs.writeFileSync(mine, JSON.stringify({ acc: s.acc, map: s.map, steward: s.steward }, null, 2));
      log('Steward settings taken over from MRKOne TV');
    }
  } catch (e) { log('Could not take over from MRKOne TV: ' + e.message); }
}

app.whenReady().then(async () => {
  const dataDir = app.getPath('userData');
  importFromTv(dataDir);
  server = createServer({ broadcastingJson: path.join(app.getPath('documents'), 'Assetto Corsa Competizione', 'Config', 'broadcasting.json'), dataDir, publicDir: path.join(__dirname, '..', 'public'), port: PORT, log });
  try { await server.start(); }
  catch (e) {
    dialog.showErrorBox('MRKOne Steward', `Port ${PORT} is already in use. Is MRKOne Steward already running?\n\n${e.message}`);
    app.quit(); return;
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'MRKOne Steward', submenu: [
      { label: 'Open data folder', click: () => shell.openPath(dataDir) },
      { label: 'Open log file', click: () => shell.openPath(path.join(dataDir, 'mrkone-steward.log')) },
      { label: 'Show log', click: () => dialog.showMessageBox(win, { title: 'Log', message: logLines.slice(-40).join('\n') || 'Empty' }) },
      { type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'quit' },
    ] },
  ]));
  win = new BrowserWindow({ width: 1500, height: 900, backgroundColor: '#060a10', title: 'MRKOne Steward', webPreferences: { contextIsolation: true } });
  win.loadURL(`http://localhost:${PORT}/`);
});

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => { if (server) server.stop(); });
