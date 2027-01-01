// ACC broadcasting client (Kunos' UDP broadcasting protocol, version 4).
// Started from the MRKOne overlay bridge (bridge.js); adds camera sets, HUD pages and the commands
// to put a car and camera on screen and to start an instant replay.
'use strict';
const dgram = require('dgram');
const { EventEmitter } = require('events');

const OUT = { REGISTER: 1, UNREGISTER: 9, ENTRY_LIST: 10, TRACK_DATA: 11, HUD_PAGE: 49, FOCUS: 50, INSTANT_REPLAY: 51 };
const IN = { REGISTRATION: 1, REALTIME: 2, CAR: 3, ENTRY_LIST: 4, TRACK: 5, ENTRY_CAR: 6, EVENT: 7 };
const EVENT_NAMES = { 1: 'Green flag', 2: 'Session over', 3: 'Penalty', 4: 'Contact', 5: 'Lap completed', 6: 'Fastest lap', 7: 'Personal best' };

class Reader {
  constructor(buf) { this.b = buf; this.o = 0; }
  u8() { return this.b.readUInt8(this.o++); }
  u16() { const v = this.b.readUInt16LE(this.o); this.o += 2; return v; }
  i32() { const v = this.b.readInt32LE(this.o); this.o += 4; return v; }
  f32() { const v = this.b.readFloatLE(this.o); this.o += 4; return v; }
  str() { const len = this.u16(); const s = this.b.toString('utf8', this.o, this.o + len); this.o += len; return s; }
  lap() {
    const lap = { ms: this.i32(), carIndex: this.u16(), driverIndex: this.u16(), splits: [] };
    const n = this.u8();
    for (let i = 0; i < n; i++) lap.splits.push(this.i32());
    lap.invalid = this.u8() > 0; lap.validForBest = this.u8() > 0;
    lap.outlap = this.u8() > 0; lap.inlap = this.u8() > 0;
    if (lap.ms === 2147483647) lap.ms = null;
    lap.splits = lap.splits.map((s) => (s === 2147483647 ? null : s));
    return lap;
  }
}

class Writer {
  constructor() { this.parts = []; }
  u8(v) { const b = Buffer.alloc(1); b.writeUInt8(v); this.parts.push(b); return this; }
  u16(v) { const b = Buffer.alloc(2); b.writeUInt16LE(v); this.parts.push(b); return this; }
  i32(v) { const b = Buffer.alloc(4); b.writeInt32LE(v); this.parts.push(b); return this; }
  f32(v) { const b = Buffer.alloc(4); b.writeFloatLE(v); this.parts.push(b); return this; }
  str(s) { const b = Buffer.from(s, 'utf8'); this.u16(b.length); this.parts.push(b); return this; }
  done() { return Buffer.concat(this.parts); }
}

/** Track map: 600 bins along the spline, filled from every car on track. */
const BINS = 600;

class AccClient extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.opts = { host: '127.0.0.1', port: 9000, password: 'asd', commandPassword: '', intervalMs: 250, name: 'MRKOne TV', ...opts };
    this.connectionId = -1;
    this.connected = false;
    this.lastPacket = 0;
    this.readOnly = false;
    this.session = null;
    this.track = null; // { name, id, meters, cameraSets: { set: [cams] }, hudPages: [] }
    this.cars = {}; // carIndex -> { entry, rt }
    this.events = []; // newest last, at most 100
    this.map = null;
    this.lastEntryRequest = 0;
    this.sock = null;
    this.timer = null;
    // ACC sometimes keeps sending data but ignores every command (Mark 2026-12-11: from the second race on a server, until
    // he left and joined again). A focus command that ACC does not follow within 3 s counts as ignored; 3 in a row = stuck.
    this.wantFocus = null; // { carIndex, at }
    this.ignored = 0;
    this.stuck = false;
    this.lastReRegister = 0;
    this.silentSince = 0; // registering without an answer since
  }

  start() {
    this.sock = dgram.createSocket('udp4');
    this.sock.on('message', (msg) => this.onMessage(msg));
    this.sock.on('error', (e) => this.emit('log', 'UDP error: ' + e.message));
    this.sock.bind(0, () => this.register());
    this.timer = setInterval(() => this.watchdog(), 3000);
  }

  stop() {
    clearInterval(this.timer);
    if (this.connectionId >= 0) this.send(new Writer().u8(OUT.UNREGISTER).i32(this.connectionId).done());
    setTimeout(() => { try { this.sock.close(); } catch { /* closed */ } }, 100);
  }

  setTarget({ host, port, password, commandPassword }) {
    if (host) this.opts.host = host;
    if (port) this.opts.port = +port;
    if (password !== undefined) this.opts.password = password;
    if (commandPassword !== undefined) this.opts.commandPassword = commandPassword;
    this.connected = false; this.connectionId = -1; this.register();
  }

  send(buf) { if (this.sock) this.sock.send(buf, this.opts.port, this.opts.host); }

  register() {
    this.send(new Writer().u8(OUT.REGISTER).u8(4).str(this.opts.name).str(this.opts.password).i32(this.opts.intervalMs).str(this.opts.commandPassword).done());
  }

  request(type) { if (this.connectionId >= 0) this.send(new Writer().u8(type).i32(this.connectionId).done()); }

  watchdog() {
    const w = this.wantFocus;
    if (w && Date.now() - w.at > 3000) {
      this.wantFocus = null; this.ignored++;
      if (this.ignored >= 3 && !this.stuck) {
        this.stuck = true;
        this.emit('log', 'ACC ignores the camera commands. In ACC: leave the server (ESC, Exit) and join it again as spectator.');
      }
      // Once a minute: register again, in case ACC only lost our connection.
      if (this.stuck && Date.now() - this.lastReRegister > 60000) {
        this.lastReRegister = Date.now();
        if (this.connectionId >= 0) this.send(new Writer().u8(OUT.UNREGISTER).i32(this.connectionId).done());
        this.connectionId = -1; setTimeout(() => this.register(), 300);
      }
    }
    if (Date.now() - this.lastPacket > 5000) {
      if (!this.silentSince) this.silentSince = Date.now();
      if (Date.now() - this.silentSince > 20000 && !this.silentWarned) { this.silentWarned = true; this.emit('log', 'ACC does not answer. Is ACC on a server as spectator, with broadcasting on? If it was there before: leave the server in ACC and join again.'); }
      if (this.connected) this.emit('log', 'No data from ACC, reconnecting…');
      this.connected = false; this.connectionId = -1; this.register();
    } else if (this.connectionId >= 0 && !this.track) this.request(OUT.TRACK_DATA);
  }

  // ---------- commands ----------
  /** Put a car on screen, optionally with a camera ("set1" = TV 1, "set2" = TV 2, "Helicam", "Onboard"/"Onboard1"…). */
  focus(carIndex, cameraSet, camera) {
    if (this.connectionId < 0) return false;
    const w = new Writer().u8(OUT.FOCUS).i32(this.connectionId);
    if (carIndex === null || carIndex === undefined) w.u8(0); else w.u8(1).u16(carIndex);
    if (cameraSet) {
      const cam = camera || this.firstCamera(cameraSet);
      w.u8(1).str(cameraSet).str(cam || '');
    } else w.u8(0);
    this.send(w.done());
    if (carIndex !== null && carIndex !== undefined && (!this.session || this.session.focusedCarIndex !== carIndex)) this.wantFocus = { carIndex, at: Date.now() };
    return true;
  }

  firstCamera(set) { const cams = this.track && this.track.cameraSets[set]; return cams && cams.length ? cams[0] : ''; }

  /** Instant replay of the last `seconds` (or from `fromSessionMs`), on a car and camera of choice. */
  replay(seconds, carIndex, cameraSet, camera, fromSessionMs) {
    if (this.connectionId < 0 || !this.session) return false;
    const start = fromSessionMs !== undefined ? fromSessionMs : this.session.sessionTime - seconds * 1000;
    const focusCar = carIndex === undefined || carIndex === null ? this.session.focusedCarIndex : carIndex;
    const set = cameraSet || this.session.cameraSet || '';
    const cam = camera || (cameraSet ? this.firstCamera(cameraSet) : this.session.camera) || '';
    this.send(new Writer().u8(OUT.INSTANT_REPLAY).i32(this.connectionId).f32(Math.max(0, start)).f32(seconds * 1000).i32(focusCar).str(set).str(cam).done());
    return true;
  }

  hudPage(page) {
    if (this.connectionId < 0) return false;
    this.send(new Writer().u8(OUT.HUD_PAGE).i32(this.connectionId).str(page).done());
    return true;
  }

  // ---------- incoming ----------
  onMessage(msg) {
    this.lastPacket = Date.now(); this.silentSince = 0; this.silentWarned = false;
    const r = new Reader(msg);
    try {
      switch (r.u8()) {
        case IN.REGISTRATION: {
          this.connectionId = r.i32();
          const ok = r.u8() > 0; this.readOnly = r.u8() === 0; const err = r.str();
          if (ok) {
            this.connected = true;
            this.emit('log', 'Connected to ACC (connection ' + this.connectionId + ')' + (this.readOnly ? ', read-only: check commandPassword' : ''));
            this.request(OUT.ENTRY_LIST); this.request(OUT.TRACK_DATA);
          } else this.emit('log', 'ACC refused the connection: ' + err + ' (check connectionPassword in broadcasting.json)');
          break;
        }
        case IN.REALTIME: {
          const s = { eventIndex: r.u16(), sessionIndex: r.u16(), sessionType: r.u8(), phase: r.u8(), sessionTime: r.f32(), sessionEndTime: r.f32(), focusedCarIndex: r.i32(), cameraSet: r.str(), camera: r.str(), hudPage: r.str() };
          s.replay = r.u8() > 0;
          if (s.replay) { s.replayTime = r.f32(); s.replayRemaining = r.f32(); }
          s.timeOfDay = r.f32(); s.ambientTemp = r.u8(); s.trackTemp = r.u8(); s.clouds = r.u8() / 10; s.rain = r.u8() / 10; s.wetness = r.u8() / 10;
          s.bestLap = r.lap();
          if (this.session && (this.session.eventIndex !== s.eventIndex || this.session.sessionIndex !== s.sessionIndex)) {
            this.request(OUT.TRACK_DATA); this.request(OUT.ENTRY_LIST); this.emit('session-change', s);
          }
          this.session = s;
          if (this.wantFocus && s.focusedCarIndex === this.wantFocus.carIndex) {
            this.wantFocus = null; this.ignored = 0;
            if (this.stuck) { this.stuck = false; this.emit('log', 'ACC follows the camera commands again.'); }
          }
          break;
        }
        case IN.CAR: {
          const c = { carIndex: r.u16(), driverIndex: r.u16(), driverCount: r.u8(), gear: r.u8() - 2, x: r.f32(), y: r.f32(), yaw: r.f32(), location: r.u8(), kmh: r.u16(), position: r.u16(), cupPosition: r.u16(), trackPosition: r.u16(), spline: r.f32(), laps: r.u16(), delta: r.i32() };
          c.bestLap = r.lap(); c.lastLap = r.lap(); c.currentLap = r.lap();
          c.t = Date.now();
          if (!this.cars[c.carIndex]) {
            this.cars[c.carIndex] = { entry: null, rt: c };
            if (Date.now() - this.lastEntryRequest > 1000) { this.lastEntryRequest = Date.now(); this.request(OUT.ENTRY_LIST); }
          } else this.cars[c.carIndex].rt = c;
          if (this.map && c.location === 1 && c.kmh > 30) {
            const bin = Math.min(BINS - 1, Math.floor(c.spline * BINS));
            if (!this.map[bin]) { this.map[bin] = [Math.round(c.x * 10) / 10, Math.round(c.y * 10) / 10]; this.emit('map-dirty'); }
          }
          break;
        }
        case IN.ENTRY_LIST: {
          r.i32(); const n = r.u16(); const ids = new Set();
          for (let i = 0; i < n; i++) ids.add(r.u16());
          for (const k of Object.keys(this.cars)) if (!ids.has(+k)) delete this.cars[k];
          break;
        }
        case IN.TRACK: {
          r.i32();
          const t = { name: r.str(), id: r.i32(), meters: r.i32(), cameraSets: {}, hudPages: [] };
          const sets = r.u8();
          for (let i = 0; i < sets; i++) { const name = r.str(); const n = r.u8(); const cams = []; for (let j = 0; j < n; j++) cams.push(r.str()); t.cameraSets[name] = cams; }
          const pages = r.u8();
          for (let i = 0; i < pages; i++) t.hudPages.push(r.str());
          const changed = !this.track || this.track.name !== t.name;
          this.track = t;
          if (changed) this.emit('track', t);
          break;
        }
        case IN.ENTRY_CAR: {
          const e = { carIndex: r.u16(), model: r.u8(), team: r.str(), raceNumber: r.i32(), cup: r.u8(), currentDriver: r.u8(), nationality: r.u16(), drivers: [] };
          const dc = r.u8();
          for (let i = 0; i < dc; i++) e.drivers.push({ first: r.str(), last: r.str(), short: r.str(), category: r.u8(), nationality: r.u16() });
          if (!this.cars[e.carIndex]) this.cars[e.carIndex] = { entry: e, rt: null }; else this.cars[e.carIndex].entry = e;
          this.emit('entry', e);
          break;
        }
        case IN.EVENT: {
          const ev = { type: r.u8(), msg: r.str(), timeMs: r.i32(), carIndex: r.i32(), at: Date.now() };
          ev.name = EVENT_NAMES[ev.type] || 'Event';
          ev.sessionTime = this.session ? this.session.sessionTime : null;
          this.events.push(ev); if (this.events.length > 100) this.events.shift();
          this.emit('event', ev);
          break;
        }
        default: break;
      }
    } catch { /* half a packet: ignore */ }
  }
}

module.exports = { AccClient, Reader, Writer, BINS, OUT, IN, EVENT_NAMES };
