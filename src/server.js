// MRKOne Steward server: the steward page (live view, replays, incidents, in-game steward commands) for the
// stewards' own PC. Split off MRKOne TV on 2027-01-01 (Mark): the stream app and the steward app are apart.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { AccClient, BINS } = require('./acc');
const { Director } = require('./director');

const SITE = 'https://mrkonemotorsport.com';
const VERSION = require('../package.json').version;
/** Host bots never show on screen (the event server's MRKOne Host). */
const HIDDEN_NAMES = new Set(['mrkone host']);

function createServer({ broadcastingJson, dataDir, publicDir = path.join(__dirname, '..', 'public'), port = 8091, log = console.log } = {}) {
  dataDir = dataDir || path.join(__dirname, '..', 'data');
  fs.mkdirSync(path.join(dataDir, 'trackmaps'), { recursive: true });

  // ---------- settings ----------
  const settingsFile = path.join(dataDir, 'settings.json');
  const defaults = {
    acc: { host: '127.0.0.1', port: 9000, password: 'asd', commandPassword: '' },
    map: { flipx: false, flipy: false, rotate: 0 },
    autopilot: { enabled: false, overlays: false, replays: false, onboard: false }, // the replay logic of the director is used, never the autopilot
    steward: { code: '', chatKey: 28 }, // steward tab: own steward code (never in the snapshot) and the key that opens ACC's chat (scan code)
  };
  let settings = defaults;
  try { const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8')); settings = { ...defaults, ...s, acc: { ...defaults.acc, ...s.acc }, map: { ...defaults.map, ...s.map }, autopilot: defaults.autopilot, steward: { ...defaults.steward, ...s.steward } }; } catch { /* first start */ }
  const saveSettings = () => fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));

  // ACC on this PC: its own broadcasting.json (UTF-16) decides port and passwords, so camera commands are allowed
  // (a wrong commandPassword makes ACC answer read-only).
  const local = ['127.0.0.1', 'localhost'].includes(settings.acc.host);
  if (local && broadcastingJson) {
    try {
      let raw = fs.readFileSync(broadcastingJson);
      let txt = raw[0] === 0xff && raw[1] === 0xfe ? raw.toString('utf16le', 2) : raw.includes(0) ? raw.toString('utf16le') : raw.toString('utf8');
      const b = JSON.parse(txt.replace(/^﻿/, ''));
      settings.acc = { ...settings.acc, port: +b.updListenerPort || settings.acc.port, password: b.connectionPassword ?? settings.acc.password, commandPassword: b.commandPassword ?? '' };
      log('Using ACC broadcasting.json: port ' + settings.acc.port);
    } catch (e) { log('No ACC broadcasting.json read (' + e.message + '), using the saved settings'); }
  }

  // ---------- ACC ----------
  const acc = new AccClient({ ...settings.acc });
  acc.on('log', (m) => log(m));
  const mapFile = (name) => path.join(dataDir, 'trackmaps', name.replace(/[^a-z0-9_-]/gi, '_') + '.json');
  let mapDirty = false;
  acc.on('track', (t) => {
    try { acc.map = JSON.parse(fs.readFileSync(mapFile(t.name), 'utf8')); log('Track map loaded: ' + t.name); }
    catch { acc.map = new Array(BINS).fill(null); log('New track map, it builds itself during the first lap: ' + t.name); }
  });
  acc.on('map-dirty', () => { mapDirty = true; });
  const mapTimer = setInterval(() => {
    if (mapDirty && acc.track && acc.map) { fs.writeFileSync(mapFile(acc.track.name), JSON.stringify(acc.map)); mapDirty = false; }
  }, 10000);

  // ---------- MRKOne ratings (ELO, rank, Safety, class) by driver name ----------
  const ratings = {}; // name -> row
  const asked = new Set();
  let ratingsTimer = null;
  acc.on('entry', () => { clearTimeout(ratingsTimer); ratingsTimer = setTimeout(fetchRatings, 1500); });
  async function fetchRatings() {
    const names = [];
    for (const c of Object.values(acc.cars)) for (const d of (c.entry && c.entry.drivers) || []) {
      const n = `${d.first} ${d.last}`.trim();
      if (n && !asked.has(n)) { asked.add(n); names.push(n); }
    }
    for (let i = 0; i < names.length; i += 60) {
      try {
        const res = await fetch(SITE + '/api/tv/drivers?names=' + encodeURIComponent(names.slice(i, i + 60).join('|')));
        const j = await res.json();
        Object.assign(ratings, j.drivers || {});
      } catch (e) { log('Ratings unavailable: ' + e.message); names.slice(i, i + 60).forEach((n) => asked.delete(n)); }
    }
  }

  // ---------- snapshot ----------
  const nameOf = (d) => `${d.first || ''} ${d.last || ''}`.trim();
  const progressOf = (c) => { let p = c.laps + c.spline; if (c.laps === 0 && c.spline > 0.9) p = c.spline - 1; return p; };
  function visibleCars() {
    const s = acc.session;
    const cars = Object.values(acc.cars)
      .filter((c) => c.rt && c.entry && !(c.entry.drivers || []).some((d) => HIDDEN_NAMES.has(nameOf(d).toLowerCase())))
      .map((c) => {
        const d = c.entry.drivers[c.entry.currentDriver] || c.entry.drivers[0] || {};
        const i = c.rt.carIndex;
        // When the car last crossed the line: the finishing order after the flag. A crossing once the clock ran
        // out (phase 6 on) is the chequered flag for that car (0.4.0).
        const x = cross[i];
        if (!x || c.rt.laps < x.laps) cross[i] = { laps: c.rt.laps, at: 0, finished: false };
        else if (c.rt.laps > x.laps) cross[i] = { laps: c.rt.laps, at: s ? s.sessionTime : 0, finished: x.finished || !!(s && s.sessionType === 10 && s.phase >= 6 && c.rt.laps > 0) };
        // Qualifying: every car's best lap, by race number, for the starting grid of the race after it.
        if (s && s.sessionType === 4 && c.rt.bestLap && c.rt.bestLap.ms) {
          const n = c.entry.raceNumber; if (!quali[n] || c.rt.bestLap.ms < quali[n]) quali[n] = c.rt.bestLap.ms;
        }
        pitWatch(i, c.rt.location);
        return { ...c.rt, entry: c.entry, rating: ratings[nameOf(d)] || null, crossAt: cross[i].at, finished: cross[i].finished,
          quali: s && s.sessionType === 10 ? quali[c.entry.raceNumber] || null : null, penalty: penalties[i] ? penalties[i].label : null };
      });
    // Before anyone completed a lap of the race, ACC's positions can be a jumble (Mark 2026-12-11, on accd): then the
    // order on track counts, and on the grid the qualifying order.
    if (s && s.sessionType === 10 && s.phase <= 5 && cars.length && cars.every((c) => c.laps < 1)) {
      const q = (c) => c.quali || Infinity;
      const moving = cars.some((c) => c.kmh > 15);
      cars.sort((a, b) => (moving ? progressOf(b) - progressOf(a) : 0) || q(a) - q(b) || a.position - b.position).forEach((c, i) => { c.position = i + 1; });
    }
    return cars;
  }
  const cross = {};
  const quali = {}; // race number -> best qualifying lap (kept until the next qualifying)
  // Penalties from ACC's penalty messages (event 3); a drive-through or stop-and-go is gone once the car came out of the pits.
  const penalties = {}; // carIndex -> { label, serve, inPit }
  function penaltyLabel(msg) {
    const m = String(msg || '');
    let r;
    if (/disqualif|\bdsq\b|\bdq\b/i.test(m)) return { label: 'DSQ', serve: false };
    if ((r = m.match(/stop\s*(?:&|and|n|\+)?\s*go\D{0,12}(\d+)/i))) return { label: 'SG' + r[1], serve: true };
    if (/stop\s*(?:&|and|n|\+)?\s*go/i.test(m)) return { label: 'SG', serve: true };
    if (/drive\s*-?\s*through|\bdt\b/i.test(m)) return { label: 'DT', serve: true };
    if ((r = m.match(/(\d+)\s*(?:s|sec|seconds?)\b/i))) return { label: '+' + r[1], serve: false };
    return { label: 'PEN', serve: false };
  }
  function addPenalty(carIndex, p, reason) {
    if (p.label === 'CLEAR') { delete penalties[carIndex]; return; }
    const old = penalties[carIndex];
    // A time penalty adds up; a penalty to serve replaces what was there.
    const label = old && !p.serve && !old.serve && old.label.startsWith('+') && p.label.startsWith('+') ? '+' + (+old.label.slice(1) + +p.label.slice(1)) : p.label;
    penalties[carIndex] = { label, serve: p.serve, inPit: false };
    const car = acc.cars[carIndex]; const e = car && car.entry; const d = e && (e.drivers[e.currentDriver] || e.drivers[0]);
    log(`Penalty: #${e ? e.raceNumber : '?'} ${p.label}${reason ? ' (' + reason + ')' : ''}`);
  }
  acc.on('event', (ev) => {
    if (ev.type !== 3 || ev.carIndex < 0) return;
    log('Penalty message from ACC: "' + ev.msg + '"');
    if (/served|cleared|removed/i.test(ev.msg)) { delete penalties[ev.carIndex]; return; }
    addPenalty(ev.carIndex, penaltyLabel(ev.msg), (String(ev.msg).split(/ - /)[1] || '').trim());
  });
  // ACC does not pass penalties to a spectator on our servers: the site has them from the server logs (about 5-10 s
  // late). Only those whose race number and driver name match a car on this server count.
  const seenPen = new Set(); let penPolled = false;
  const norm = (x) => String(x || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();
  async function pollPenalties() {
    try {
      const res = await fetch(SITE + '/api/tv/penalties');
      if (!res.ok) return;
      const { penalties: list = [] } = await res.json();
      for (const p of list) {
        const k = p.at + '|' + p.number + '|' + p.label + '|' + p.name;
        if (seenPen.has(k)) continue;
        seenPen.add(k);
        if (!penPolled) continue; // the ones from before MRKOne Steward started are history
        const car = Object.values(acc.cars).find((c) => c.entry && c.entry.raceNumber === p.number && c.entry.drivers.some((d) => { const a = norm(nameOf(d)), b = norm(p.name); return a && b && (a === b || a.includes(b) || b.includes(a)); }));
        if (!car) continue;
        const serve = /^(DT|SG)/.test(p.label);
        addPenalty(car.entry.carIndex, { label: p.label, serve }, p.reason);
      }
      penPolled = true;
      if (seenPen.size > 2000) seenPen.clear();
    } catch { /* offline: try again */ }
  }
  const penTimer = setInterval(pollPenalties, 4000); pollPenalties();
  function pitWatch(i, location) {
    const p = penalties[i]; if (!p || !p.serve) return;
    if (location !== 1) p.inPit = true; else if (p.inPit) delete penalties[i];
  }
  acc.on('session-change', (s) => {
    for (const k of Object.keys(cross)) delete cross[k];
    for (const k of Object.keys(penalties)) delete penalties[k];
    if (s.sessionType === 4) for (const k of Object.keys(quali)) delete quali[k];
  });
  // Only the director's replay handling (cover is a no-op: there is no overlay here).
  const director = new Director(acc, visibleCars, () => settings, () => saveSettings(), log, () => {});
  // ---------- steward commands (Mark 2026-12-11) ----------
  // ACC's broadcast API cannot send chat, but a spectator can type commands in the in-game chat: chatkeys.ps1 brings
  // ACC to the front and types the line (only while ACC's own window is in front), then puts MRKOne Steward back in front.
  // Every command waits until the steward pressed Log in (which types /steward <code>).
  const steward = { loggedIn: false, busy: false, log: [] };
  let keys = null, keysWaiting = [];
  function keyHelper() {
    if (keys) return keys;
    const script = path.join(__dirname, 'chatkeys.ps1').replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);
    keys = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let buf = '';
    keys.stdout.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line || line === 'ready') continue;
        const done = keysWaiting.shift(); if (done) done(line);
      }
    });
    keys.stderr.on('data', (d) => log('Chat helper: ' + String(d).trim().slice(0, 200)));
    keys.on('exit', () => { keys = null; for (const w of keysWaiting.splice(0)) w('error: chat helper stopped'); });
    return keys;
  }
  function typeInAcc(text) {
    return new Promise((resolve) => {
      if (process.platform !== 'win32') return resolve('error: Windows only');
      keysWaiting.push(resolve);
      keyHelper().stdin.write(JSON.stringify({ process: 'AC2-Win64-Shipping', open: +settings.steward.chatKey || 28, text, back: true }) + '\n');
      setTimeout(() => { const i = keysWaiting.indexOf(resolve); if (i >= 0) { keysWaiting.splice(i, 1); resolve('error: no answer from the chat helper'); } }, 8000);
    });
  }
  const STEWARD_CMD = /^\/(warn|srp|tempban|kick|tp5c?|tp15c?|dtc?|sg10|sg20|sg30|dq|clear|cleartp|say)(\s|$)/;
  async function stewardSend(text, label) {
    if (steward.busy) return false;
    steward.busy = true;
    const result = await typeInAcc(text);
    steward.busy = false;
    steward.log.unshift({ at: Date.now(), text: label || text, ok: result === 'ok', result: result === 'ok' ? '' : result.replace(/^error: /, '') });
    steward.log.length = Math.min(steward.log.length, 30);
    log('Steward: ' + (label || text) + ' -> ' + result);
    push();
    return result === 'ok';
  }
  // Contacts ACC reports (event 4), for the steward's incident list; kept per session. Contacts close together in time
  // and place are one incident (Mark 2026-12-11: Monza T1 at the start gave 30 lines, one car several times).
  const contacts = []; // incidents, newest first: { at, last, sessionTime, endTime, spline, lap, count, cars: [{ carIndex, number, name, count }] }
  const splineGap = (a, b) => { const x = Math.abs(a - b); return Math.min(x, 1 - x); };
  acc.on('event', (ev) => {
    if (ev.type !== 4 || ev.carIndex < 0) return;
    const c = acc.cars[ev.carIndex]; const e = c && c.entry; const d = e && (e.drivers[e.currentDriver] || e.drivers[0]);
    const now = Date.now(); const spline = c && c.rt ? c.rt.spline : null;
    let inc = contacts.find((x) => now - x.last < 6000 && (spline === null || x.spline === null || splineGap(spline, x.spline) < 0.05));
    if (!inc) {
      inc = { at: now, last: now, sessionTime: ev.sessionTime, endTime: ev.sessionTime, spline, lap: c && c.rt ? c.rt.laps + 1 : null, count: 0, cars: [] };
      contacts.unshift(inc); if (contacts.length > 40) contacts.length = 40;
    }
    // The incident moves with the cars (a pile-up rolls on through the corner).
    inc.last = now; inc.endTime = ev.sessionTime; inc.count++; if (spline !== null) inc.spline = spline;
    const car = inc.cars.find((x) => x.carIndex === ev.carIndex);
    if (car) car.count++; else inc.cars.push({ carIndex: ev.carIndex, number: e ? e.raceNumber : null, name: d ? nameOf(d) : '', count: 1 });
  });
  acc.on('session-change', () => { contacts.length = 0; });

  function snapshot() {
    const cars = visibleCars();
    return {
      connected: acc.connected && Date.now() - acc.lastPacket < 5000,
      readOnly: acc.readOnly,
      stuck: acc.stuck,
      session: acc.session,
      track: acc.track && { name: acc.track.name, id: acc.track.id, meters: acc.track.meters, cameraSets: acc.track.cameraSets, hudPages: acc.track.hudPages },
      cars,
      events: acc.events.slice(-40),
      map: acc.map,
      settings: { ...settings, steward: { chatKey: settings.steward.chatKey, hasCode: !!settings.steward.code } },
      steward: { loggedIn: steward.loggedIn, busy: steward.busy, log: steward.log.slice(0, 12), contacts: contacts.slice(0, 30) },
      version: VERSION,
    };
  }

  // ---------- HTTP ----------
  const clients = new Set();
  function push() {
    if (!clients.size) return;
    const d = 'data: ' + JSON.stringify(snapshot()) + '\n\n';
    for (const c of clients) c.write(d);
  }
  const pushTimer = setInterval(push, 200);

  function command(body) {
    switch (body.cmd) {
      case 'focus': director.manual(); return acc.focus(body.carIndex, body.set, body.camera);
      case 'replay': director.manual(); director.playReplay(Math.min(300, +body.seconds || 10), body.carIndex, body.set, body.camera, body.from); return true;
      case 'settings': {
        const s = body.settings || {};
        if (s.map) for (const k of Object.keys(defaults.map)) if (s.map[k] !== undefined) settings.map[k] = k === 'rotate' ? +s.map[k] || 0 : !!s.map[k];
        if (s.acc) { const x = {}; for (const k of ['host', 'port', 'password', 'commandPassword']) if (s.acc[k] !== undefined) x[k] = String(s.acc[k]); settings.acc = { ...settings.acc, ...x, port: +x.port || settings.acc.port }; acc.setTarget(settings.acc); }
        saveSettings();
        return true;
      }
      case 'steward-settings': {
        if (body.code !== undefined) { const code = String(body.code).replace(/\D/g, '').slice(0, 6); settings.steward.code = code; steward.loggedIn = false; }
        if ([28, 20, 21, 41].includes(+body.chatKey)) settings.steward.chatKey = +body.chatKey;
        saveSettings(); return true;
      }
      case 'steward-login':
        if (!/^\d{6}$/.test(settings.steward.code)) return false;
        stewardSend('/steward ' + settings.steward.code, '/steward ******').then((ok) => { steward.loggedIn = ok; push(); });
        return true;
      case 'steward-logout': steward.loggedIn = false; return true;
      case 'steward-cmd': {
        const text = String(body.text || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
        if (!steward.loggedIn || !STEWARD_CMD.test(text)) return false;
        stewardSend(text);
        return true;
      }
      case 'reset-map': acc.map = new Array(BINS).fill(null); mapDirty = true; return true;
      default: return false;
    }
  }

  const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.js': 'text/javascript', '.json': 'application/json', '.woff2': 'font/woff2' };
  const PAGES = { '/': 'index.html', '/steward': 'index.html' };
  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write('retry: 2000\n\n'); clients.add(res); req.on('close', () => clients.delete(res)); return;
    }
    if (url === '/api/cmd' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => { raw += c; if (raw.length > 1e5) req.destroy(); });
      req.on('end', () => {
        let ok = false;
        try { ok = command(JSON.parse(raw)); } catch { ok = false; }
        res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok }));
      });
      return;
    }
    if (url === '/reset-map') { command({ cmd: 'reset-map' }); res.end('Track map reset'); return; }
    const rel = PAGES[url] || path.normalize(decodeURIComponent(url)).replace(/^([\\/])+/, '');
    const file = path.join(publicDir, rel);
    if (!file.startsWith(publicDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });

  return {
    acc, settings: () => settings, command,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        // Only this PC.
        server.listen(port, '127.0.0.1', () => { acc.start(); log('MRKOne Steward on http://localhost:' + port + '/'); resolve(); });
      });
    },
    stop() {
      clearInterval(pushTimer); clearInterval(mapTimer); clearInterval(penTimer); director.stop(); if (keys) keys.kill();
      if (mapDirty && acc.track && acc.map) fs.writeFileSync(mapFile(acc.track.name), JSON.stringify(acc.map));
      acc.stop(); for (const c of clients) c.end(); server.close();
    },
  };
}

module.exports = { createServer };

if (require.main === module) {
  const s = createServer(process.env.PORT ? { port: +process.env.PORT } : undefined);
  s.start().catch((e) => { console.error(e.message); process.exit(1); });
  process.on('SIGINT', () => { s.stop(); setTimeout(() => process.exit(0), 300); });
}
