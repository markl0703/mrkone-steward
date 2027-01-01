// Fake ACC: plays a simulated race over the broadcasting protocol, so MRKOne TV can be tested without the game.
// It answers registration, entry list and track data, sends realtime updates and events, and follows the
// focus, instant replay and HUD commands like ACC does.
//
// Use: node tools/fake-acc.js [--port 9000] [--cars 20] [--speed 3] [--session race|qualy] [--minutes 25]
// A race runs formation (30 s), the race, overtime until every car took the flag, then post session.
'use strict';
const dgram = require('dgram');
const { Writer, OUT } = require('../src/acc');

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i >= 0 ? process.argv[i + 1] : d; };
const PORT = +arg('port', 9000);
const N = +arg('cars', 20);
const SPEED = +arg('speed', 3);
const TYPE = arg('session', 'race') === 'qualy' ? 4 : 10;

const BINS = 600;
const shape = [];
for (let i = 0; i < BINS; i++) {
  const t = (i / BINS) * Math.PI * 2;
  const r = 1 + 0.28 * Math.sin(3 * t + 0.4) + 0.12 * Math.sin(5 * t + 1.3) + 0.06 * Math.cos(7 * t);
  shape.push([Math.cos(t) * r * 900 * 1.25, Math.sin(t) * r * 600]);
}
const at = (s) => { s = ((s % 1) + 1) % 1; const f = s * BINS, i = Math.floor(f) % BINS, j = (i + 1) % BINS, k = f - Math.floor(f); return [shape[i][0] + (shape[j][0] - shape[i][0]) * k, shape[i][1] + (shape[j][1] - shape[i][1]) * k]; };

const NAMES = [['luberto', 'Bull', 'MRKOne Motorsport', 3, 30], ['Daan', 'Verhoef', 'Apex Hunters', 21, 30], ['Jens', 'Bakker', 'Lowland Racing', 12, 25], ['Luca', 'Moretti', 'Scuderia Nord', 88, 32],
  ['Tom', 'de Vries', 'Kerbstone GP', 5, 22], ['Niels', 'Jansen', 'Team Slipstream', 44, 31], ['Rick', 'Visser', 'Night Owls SR', 17, 33], ['Sven', 'Mulder', 'Polder Motorsport', 33, 36],
  ['Bas', 'Smit', 'Late Brakers', 69, 24], ['Kevin', 'Hendriks', 'Team Torque', 11, 20], ['Joris', 'van Dijk', 'Redline Club', 23, 34], ['Ruben', 'Kok', 'Apex Hunters', 9, 25],
  ['Thijs', 'Brouwer', 'Lowland Racing', 31, 30], ['Milan', 'Peters', 'Scuderia Nord', 77, 32], ['Lars', 'Vermeulen', 'Kerbstone GP', 14, 22], ['Stijn', 'Boer', 'Team Slipstream', 58, 31],
  ['Wout', 'Dekker', 'Polder Motorsport', 27, 33], ['Gijs', 'Meijer', 'Night Owls SR', 66, 36], ['Jesse', 'Bos', 'Late Brakers', 19, 24], ['Koen', 'Willems', 'Team Torque', 99, 20]];
const cars = [];
for (let i = 0; i < N; i++) {
  const n = NAMES[i % NAMES.length];
  cars.push({ idx: i, first: n[0], last: n[1], team: n[2], num: n[3] + (i >= NAMES.length ? 100 : 0), model: n[4], base: 107 + i * 0.08 + Math.random() * 0.6, prog: -(i * 0.008), best: null, lastLap: null, cur: 0, pit: 0 });
}
// The event host bot (hidden by MRKOne TV).
cars.push({ idx: N, first: 'MRKOne', last: 'Host', team: '', num: 999, model: 35, base: 140, prog: -0.5, best: null, lastLap: null, cur: 0, pit: 9999 });

const SETS = { Drivable: ['Chase', 'FarChase', 'Bonnet', 'DashPro', 'Cockpit', 'Dash', 'Helmet'], Onboard: ['Onboard0', 'Onboard1', 'Onboard2', 'Onboard3'], Helicam: ['Helicam'], set1: ['CameraTV1_1', 'CameraTV1_2'], set2: ['CameraTV2_1', 'CameraTV2_2'], pitlane: ['CameraPit1'] };
const HUD = ['Blank', 'Basic HUD', 'Help', 'TimeTable', 'Broadcasting', 'TrackMap'];

let client = null; // { address, port }
const connId = 7;
let sessionTime = 0; const sessionEnd = +arg('minutes', 25) * 60 * 1000;
const FORMATION = TYPE === 10 ? 30000 : 0;
let phase = FORMATION ? 2 : 5; let leaderDone = false;
let focus = 0, camSet = 'set1', cam = 'CameraTV1_1', hud = 'Broadcasting';
let replayUntil = 0; let sawPost = false; let replayFrom = 0, replayStart = 0;
// Like ACC: a replay starts on a TV camera of its own; --sticky-replay ignores a new replay while one runs.
const STICKY = process.argv.includes('--sticky-replay');
let bestAll = null;

const sock = dgram.createSocket('udp4');
const send = (buf) => { if (client) sock.send(buf, client.port, client.address); };

function lap(w, ms, idx) { w.i32(ms == null ? 2147483647 : ms).u16(idx).u16(0).u8(3).i32(2147483647).i32(2147483647).i32(2147483647).u8(0).u8(1).u8(0).u8(0); }

function sendEntryList() {
  const w = new Writer().u8(4).i32(connId).u16(cars.length); cars.forEach((c) => w.u16(c.idx)); send(w.done());
  for (const c of cars) {
    const e = new Writer().u8(6).u16(c.idx).u8(c.model).str(c.team).i32(c.num).u8(0).u8(0).u16(0).u8(1);
    e.str(c.first).str(c.last).str(c.last.slice(0, 3).toUpperCase()).u8(1).u16(0);
    send(e.done());
  }
}
function sendTrack() {
  const w = new Writer().u8(5).i32(connId).str('Silverstone').i32(13).i32(5891).u8(Object.keys(SETS).length);
  for (const [k, v] of Object.entries(SETS)) { w.str(k).u8(v.length); v.forEach((c) => w.str(c)); }
  w.u8(HUD.length); HUD.forEach((h) => w.str(h));
  send(w.done());
}
function event(type, msg, idx) { send(new Writer().u8(7).u8(type).str(msg).i32(Math.round(sessionTime)).i32(idx).done()); }

sock.on('message', (msg, rinfo) => {
  const type = msg.readUInt8(0);
  if (type === OUT.REGISTER) {
    client = { address: rinfo.address, port: rinfo.port };
    console.log('client registered from', rinfo.address + ':' + rinfo.port);
    send(new Writer().u8(1).i32(connId).u8(1).u8(1).str('').done());
    return;
  }
  if (type === OUT.ENTRY_LIST) return sendEntryList();
  if (type === OUT.TRACK_DATA) return sendTrack();
  if (type === OUT.UNREGISTER) { console.log('client left'); client = null; return; }
  let o = 5; // after type + connectionId
  const str = () => { const l = msg.readUInt16LE(o); o += 2; const s = msg.toString('utf8', o, o + l); o += l; return s; };
  if (type === OUT.FOCUS) {
    if (msg.readUInt8(o++)) { focus = msg.readUInt16LE(o); o += 2; }
    if (msg.readUInt8(o++)) { camSet = str(); cam = str(); }
    console.log(`focus -> car ${focus} camera ${camSet}/${cam}`);
  } else if (type === OUT.INSTANT_REPLAY) {
    const from = msg.readFloatLE(o); const dur = msg.readFloatLE(o + 4); const car = msg.readInt32LE(o + 8); o += 12;
    const set = str(), c = str();
    if (STICKY && Date.now() < replayUntil && dur > 500) { console.log('replay ignored (one is running)'); return; }
    replayUntil = Date.now() + dur / SPEED; replayFrom = from; replayStart = Date.now(); if (car >= 0) focus = car; camSet = 'set2'; cam = 'CameraTV1';
    console.log(`replay from ${Math.round(from / 1000)} s for ${dur / 1000} s on car ${car} ${set}/${c}`);
  } else if (type === OUT.HUD_PAGE) { hud = str(); console.log('hud ->', hud); }
});

const TICK = 250;
setInterval(() => {
  const dt = (TICK / 1000) * SPEED;
  sessionTime += TICK * SPEED;
  if (phase === 2 && sessionTime >= 12000) { phase = 3; console.log('formation lap'); }
  if (phase === 3 && sessionTime >= FORMATION) { phase = 5; sessionTime = FORMATION; event(1, 'Green flag', -1); console.log('green flag'); }
  if (phase === 5 && sessionTime >= sessionEnd + FORMATION) { phase = 6; console.log('overtime'); }
  if (phase === 6 && cars.slice(0, N).every((c) => c.done)) { phase = 7; event(2, 'Session over', -1); console.log('post session'); }
  for (const c of cars) {
    if (c.done) continue;
    if (phase === 2) continue;
    if (phase === 3) { c.prog += dt / (c.base * 3); continue; }
    if (c.crash > 0) { c.crash -= dt; continue; }
    if (c.pit > 0) { c.pit -= dt; c.prog += dt / (c.base * 3); continue; }
    const before = Math.floor(c.prog);
    c.prog += dt / (c.base * (1 + 0.012 * Math.sin(sessionTime / 7000 + c.idx)));
    if (Math.floor(c.prog) > before && c.prog > 0.5) {
      if (phase === 6 && c.idx < N && (leaderDone || c.pos === 1)) { leaderDone = true; c.done = true; c.doneAt = sessionTime; c.prog = Math.floor(c.prog) + 0.001; }
      const l = Math.round((c.base + (Math.random() - 0.4) * 0.9) * 1000); c.lastLap = l;
      if (!c.best || l < c.best) { c.best = l; event(7, `${c.first} ${c.last}`, c.idx); }
      if (!bestAll || l < bestAll) { bestAll = l; event(6, `${c.first} ${c.last}`, c.idx); }
      if (Math.random() < 0.04) c.pit = 8;
    }
  }
  if (phase === 5 && sessionTime > FORMATION + 60000 && Math.random() < 0.004 * SPEED) { const a = cars[Math.floor(Math.random() * N)]; if (!a.pit && !a.crash) { a.crash = 6; console.log('crash #' + a.num); } }
  if (phase === 7 && hud !== 'Help' && !sawPost) { sawPost = true; hud = 'Help'; console.log('hud changed by ACC -> Help'); }
  // A pile-up into the first corner: 30 contacts among the first 6 cars within 3 s (like Monza T1).
  if (phase === 5 && !global.pileDone) { global.pileDone = true; const order = cars.slice().sort((x, y) => x.idx - y.idx).slice(0, 6); for (let k = 0; k < 30; k++) setTimeout(() => { const a = order[k % 6]; event(4, `Contact #${a.num}`, a.idx); }, 1500 + k * 100); }
  if (phase === 5 && Math.random() < 0.01 * SPEED) { const a = cars[Math.floor(Math.random() * N)]; event(4, `Contact #${a.num}`, a.idx); }
  if (phase === 5 && Math.random() < 0.002 * SPEED) { const a = cars[Math.floor(Math.random() * N)]; const m = ['Drive Through - Cutting', 'Stop&Go 30s - Collision', '5s time penalty - Cutting'][Math.floor(Math.random() * 3)]; event(3, m, a.idx); if (/Drive|Stop/.test(m)) setTimeout(() => { a.pit = 8; }, 20000 / SPEED); }
  const order = cars.slice(0, N).sort((a, b) => (b.done ? 1e9 - b.doneAt : 0) - (a.done ? 1e9 - a.doneAt : 0) || b.prog - a.prog);
  order.forEach((c, i) => { c.pos = i + 1; });
  cars[N].pos = N + 1;
  if (!client) return;
  const replay = Date.now() < replayUntil;
  const w = new Writer().u8(2).u16(0).u16(TYPE === 10 ? 2 : 1).u8(TYPE).u8(phase).f32(sessionTime).f32(Math.max(0, sessionEnd + FORMATION - sessionTime)).i32(focus).str(camSet).str(cam).str(hud).u8(replay ? 1 : 0);
  if (replay) w.f32(replayFrom + (Date.now() - replayStart) * SPEED).f32(replayUntil - Date.now());
  w.f32(14 * 3600).u8(18).u8(26).u8(2).u8(0).u8(0);
  lap(w, bestAll, 0);
  send(w.done());
  for (const c of cars) {
    const s = ((c.prog % 1) + 1) % 1; const [x, y] = at(s);
    const cw = new Writer().u8(3).u16(c.idx).u16(0).u8(1).u8(6).f32(x).f32(y).f32(0).u8(c.pit > 0 || c.done ? 2 : 1).u16(c.done || phase === 2 ? 0 : c.crash > 0 ? 8 : c.pit > 0 ? 60 : phase === 3 ? 80 : 180).u16(c.pos).u16(c.pos).u16(c.pos).f32(s).u16(Math.max(0, Math.floor(c.prog))).i32(0);
    lap(cw, c.best, c.idx); lap(cw, c.lastLap, c.idx); lap(cw, null, c.idx);
    send(cw.done());
  }
}, TICK);

sock.bind(PORT, '127.0.0.1', () => console.log(`Fake ACC on udp 127.0.0.1:${PORT}, ${N} cars, speed x${SPEED}`));
