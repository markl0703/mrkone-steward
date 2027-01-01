// Autopilot: directs the broadcast on its own. Follows the most interesting fight on a calm rhythm, picks the
// camera by the moment (helicam at the start, TV 1 / TV 2 in lap 1, after that now and then onboard, bonnet,
// cockpit or the pit lane), replays contacts, single-car crashes and overtakes once no fight is on screen,
// and shows the starting grid, head to head and results at the right moments. A click by the operator pauses it.
'use strict';

const PHASE = { FORMATION: 3, PRE_SESSION: 4, SESSION: 5, OVER: 6, POST: 7, RESULTS: 8 };
const RACE = 10;

const MIN_CAR_SHOT = 22000; // stay on a car (or fight) at least this long
const MAX_CAR_SHOT = 75000; // then something else, unless the fight is still very close
const ANGLE_EVERY = [11000, 17000]; // another camera on the same car after this long
const EXOTIC_MAX = 9000; // onboard, bonnet, cockpit, rear: short, then back to TV
const START_HELI = 30000; // helicam after the green flag
const REPLAY_GAP = 45000; // at least this long between two replays
const REPLAY_MAX_AGE = 150000; // older moments are no longer replayed (ACC's replay buffer)
const MANUAL_PAUSE = 25000; // after a click in the cockpit
const COVER_IN = 380; // the replay command goes this long after the logo wipe starts closing (0.5.0: was 450)
const REPLAY_SHOWN = 250; // ACC's replay must run this long behind the closed wipe before it opens (0.5.0: was 700)
const COVER_EARLY = 1300; // the wipe starts closing this long before the replay ends, so its last frame never shows live
const LIVE_SHOWN = 900; // and the next live shot this long after the replay
const HOLD_MIN = 12000; // never cut away from a shot (unless forced) within this time (0.5.0: was 9 s)
const MOMENT_HOLD = 10000; // nor within this long after a contact or overtake of the car on screen (0.5.0: was 7 s)
const BREAKUP = 5000; // a fight counts as over when it was gone this long

const TV = (n) => ({ set: n === 1 ? 'set1' : 'set2' });

function progressOf(c) { let p = c.laps + c.spline; if (c.laps === 0 && c.spline > 0.9) p = c.spline - 1; return p; }
const rnd = (a, b) => a + Math.random() * (b - a);

class Director {
  /**
   * @param acc AccClient
   * @param getCars () => cars as in the snapshot (host bot filtered), with rt fields and entry
   * @param settings () => settings object (autopilot block and show flags are changed here)
   * @param save () => void, saves the settings
   * @param transition () => void, plays the logo wipe in the overlay
   */
  /** `cover(true|false)`: closes or opens the logo wipe in the overlay. */
  constructor(acc, getCars, settings, save, log = () => {}, cover = () => {}) {
    this.acc = acc; this.getCars = getCars; this.settings = settings; this.save = save; this.log = log; this.cover = cover;
    this.rp = null; // replay on air: { stage: 'in' | 'on' | 'out' | 'back', at, seconds, onAt }
    this.momentAt = {}; // carIndex -> last contact or overtake
    this.resultsOn = false; this.allDoneAt = 0;
    this.shot = null; // { key, carIndex, focusIndex, since, camSince, nextAngle, reason, battle, cam }
    this.history = []; // { key, at }
    this.pausedUntil = 0;
    this.lastReplay = 0;
    this.replayBusyUntil = 0;
    this.pending = []; // replays waiting { at, from, seconds, carIndex, set, cam, reason, prio, queuedAt }
    this.lastPos = {}; this.ahead = {};
    this.gapHist = {};
    this.speeds = {}; // carIndex -> [{ t, kmh, loc }]
    this.crashAt = {}; // carIndex -> last crash replay queued
    this.lastLoc = {}; // carIndex -> location
    this.pitWatch = {}; // carIndex -> until (pit stop worth showing)
    this.lastTv = 2;
    this.status = 'off';
    this.greenAt = 0; this.lastPhase = 0; this.overLaps = null; this.finishedAt = 0;
    this.h2h = { on: false, since: 0, offAt: 0 };
    this.timers = [];
    acc.on('event', (ev) => this.onEvent(ev));
    this.timer = setInterval(() => { try { this.tick(); } catch (e) { this.log('Autopilot error: ' + e.message); } }, 500);
  }

  get cfg() { return this.settings().autopilot; }
  stop() { clearInterval(this.timer); this.timers.forEach(clearTimeout); }
  manual() { if (this.cfg.enabled) this.pausedUntil = Date.now() + MANUAL_PAUSE; }
  later(ms, fn) { const t = setTimeout(() => { this.timers = this.timers.filter((x) => x !== t); fn(); }, ms); this.timers.push(t); }

  info() {
    const b = this.shot && this.shot.battle;
    return { enabled: !!this.cfg.enabled, status: this.status, pausedFor: Math.max(0, Math.round((this.pausedUntil - Date.now()) / 1000)), queue: this.pending.length,
      // The fight on screen, so head to head shows these two whichever of them has the camera.
      battle: b ? { ahead: b.ahead.carIndex, chaser: b.chaser.carIndex } : null };
  }

  // ---------- cameras ----------
  has(set, cam) {
    const sets = this.acc.track && this.acc.track.cameraSets; if (!sets || !sets[set]) return false;
    return cam ? sets[set].includes(cam) : sets[set].length > 0;
  }
  pitSet() { const sets = (this.acc.track && this.acc.track.cameraSets) || {}; return Object.keys(sets).find((k) => /pit/i.test(k) && sets[k].length); }
  tv() { this.lastTv = this.lastTv === 1 ? 2 : 1; return TV(this.lastTv); }
  isExotic(cam) { return !!cam && !['set1', 'set2', 'Helicam'].includes(cam.set); }

  /** Camera for a shot. `stage`: 'start' | 'lap1' | 'normal'. */
  cameraFor(t, stage) {
    if (t.camera) return t.camera;
    if (t.key === 'lastlap') return this.tv();
    if (stage === 'start') return { set: 'Helicam' };
    if (stage === 'lap1' || !this.cfg.onboard) return this.tv();
    const b = t.battle; const r = Math.random();
    // Now and then a view from the car: only in a close fight, so there is something to see.
    if (b && b.gap < 0.8) {
      if (r < 0.12 && this.has('Onboard', 'Onboard0')) return { set: 'Onboard', cam: 'Onboard0' };
      if (r < 0.19 && this.has('Drivable', 'Cockpit')) return { set: 'Drivable', cam: 'Cockpit' };
      if (r < 0.25 && this.has('Drivable', 'Bonnet')) return { set: 'Drivable', cam: 'Bonnet' };
      // Rear view of the car ahead, only when the chaser is right behind it.
      if (b.gap < 0.45 && r < 0.31 && this.has('Onboard', 'Onboard3')) return { set: 'Onboard', cam: 'Onboard3', car: b.ahead.carIndex };
    } else if (r < 0.06 && this.has('Drivable', 'Bonnet')) return { set: 'Drivable', cam: 'Bonnet' };
    return this.tv();
  }

  // ---------- events: contacts become replays ----------
  onEvent(ev) {
    if (!this.cfg.enabled || !this.cfg.replays) return;
    const s = this.acc.session; if (!s || ev.sessionTime == null) return;
    if (ev.type === 4 && ev.carIndex >= 0) {
      this.momentAt[ev.carIndex] = Date.now();
      this.queueReplay({ delay: 4000, from: ev.sessionTime - 7000, seconds: 12, carIndex: ev.carIndex, set: 'set1', reason: 'Replay: contact', prio: 2 });
    }
  }

  queueReplay(r) {
    if (this.pending.some((p) => p.carIndex === r.carIndex && Math.abs(p.from - r.from) < 15000)) return;
    this.pending.push({ ...r, at: Date.now() + (r.delay || 0), queuedAt: Date.now() });
    this.pending.sort((a, b) => b.prio - a.prio || a.at - b.at);
    if (this.pending.length > 4) this.pending.length = 4;
  }

  /**
   * A replay behind the closed logo wipe (also used for the cockpit's replay buttons). The wipe stays closed until
   * ACC really shows the replay, closes again just before it ends, and opens once the next live shot is on screen,
   * so the car of the replay is never seen live for a moment before or after it (Mark 2026-12-11).
   */
  playReplay(seconds, carIndex, set, cam, from) {
    const s = this.acc.session || {};
    const busy = !!s.replay;
    this.cover(true);
    this.rp = { stage: 'in', at: Date.now(), seconds, onAt: 0, set, cam, carIndex, from, camFix: 0, camTries: 0 };
    this.replayBusyUntil = Date.now() + 60000; // the state machine below decides when it is over
    if (!busy) { this.later(COVER_IN, () => this.acc.replay(seconds, carIndex, set, cam, from)); return; }
    // A replay is still running (Mark 2026-12-11: a new review must stop it and switch at once):
    // ask for the new one straight away, then check that ACC really jumped; if not, end the old one and ask again.
    const r = this.rp;
    r.onAt = 0; r.switching = true;
    this.acc.replay(seconds, carIndex, set, cam, from);
    this.log('Replay: new replay asked while one was running');
    const jumped = () => { const t = this.acc.session || {}; return t.replay && from !== undefined && Math.abs((t.replayTime || 0) - from) < 6000; };
    this.later(800, () => {
      if (this.rp !== r) return;
      if (jumped()) { this.log('Replay: ACC switched to the new replay'); r.switching = false; return; }
      this.log('Replay: ACC kept the old replay, ending it and asking again');
      const t = this.acc.session || {};
      this.acc.replay(0.1, carIndex, set, cam, Math.max(0, (t.sessionTime || 0) - 100));
      this.later(900, () => {
        if (this.rp !== r) return;
        this.acc.replay(seconds, carIndex, set, cam, from);
        this.later(1500, () => { if (this.rp === r) { r.switching = false; this.log(jumped() ? 'Replay: switched on the second try' : 'Replay: ACC still shows the old replay'); } });
      });
    });
  }

  /** ACC picks its own TV or helicopter camera for a replay: put the asked camera back while it plays (Mark 2026-12-11). */
  replayCamera(r, s, now) {
    if (!r.set || !s.replay || r.camTries >= 8 || now - r.camFix < 1200) return;
    if (s.cameraSet === r.set && (!r.cam || s.camera === r.cam)) return;
    r.camFix = now; r.camTries++;
    const car = r.carIndex !== undefined && r.carIndex !== null ? r.carIndex : s.focusedCarIndex;
    this.acc.focus(car, r.set, r.cam);
  }

  /** Moves the replay on; true while the screen belongs to it. */
  replayTick(s, now) {
    const r = this.rp; if (!r) return false;
    if (r.stage !== 'out' && r.stage !== 'back') this.replayCamera(r, s, now);
    if (r.stage === 'in') {
      if (r.switching) return true;
      if (s.replay && !r.onAt) r.onAt = now;
      if ((r.onAt && now - r.onAt > REPLAY_SHOWN) || now - r.at > 4000) { this.cover(false); r.stage = 'on'; if (!r.onAt) r.onAt = now; r.startAt = Math.min(r.onAt, r.at + COVER_IN + 150); }
      return true;
    }
    if (r.stage === 'on') {
      // ACC's own remaining replay time, when it reports one (in ms), else the requested length from when it was asked.
      if (s.replay && s.replayRemaining > 0) r.maxRemaining = Math.max(r.maxRemaining || 0, s.replayRemaining);
      const msLeft = r.maxRemaining > 2000 && s.replay ? s.replayRemaining : r.startAt + r.seconds * 1000 - now;
      if (!s.replay || msLeft < COVER_EARLY) { this.cover(true); r.stage = 'out'; r.outAt = now; }
      return true;
    }
    if (r.stage === 'out') {
      if (now - r.outAt < COVER_IN) return true;
      if (s.replay && now - r.outAt < 3500) return true;
      // ACC is live again behind the closed wipe: the next shot goes on now, the wipe opens a moment later.
      r.stage = 'back'; r.backAt = now; this.shot = null; this.replayBusyUntil = 0;
      return false;
    }
    if (now - r.backAt > LIVE_SHOWN) { this.cover(false); this.rp = null; }
    return false;
  }

  // ---------- main loop ----------
  tick() {
    const cfg = this.cfg;
    const s = this.acc.session;
    if (!this.acc.connected || !s) { this.status = cfg.enabled ? 'waiting for ACC' : 'off'; return; }
    const cars = this.getCars().filter((c) => c.position > 0).sort((a, b) => a.position - b.position);
    if (!cars.length) { this.status = cfg.enabled ? 'waiting for cars' : 'off'; return; }
    const now = Date.now();
    const isRace = s.sessionType === RACE;
    const refLap = (s.bestLap && s.bestLap.ms) || (cars[0].bestLap && cars[0].bestLap.ms) || 120000;

    // Race phases: green flag, clock out, leader over the line.
    if (s.phase === PHASE.SESSION && this.lastPhase && this.lastPhase < PHASE.SESSION) this.greenAt = now;
    if (s.phase < PHASE.SESSION) this.greenAt = 0;
    if (s.phase >= PHASE.OVER) { if (this.overLaps === null) this.overLaps = cars[0].laps; if (!this.finishedAt && (cars[0].laps > this.overLaps || s.phase >= PHASE.POST)) this.finishedAt = now; }
    else { this.overLaps = null; this.finishedAt = 0; }
    this.lastPhase = s.phase;

    const replayOnAir = this.replayTick(s, now);
    if (!cfg.enabled) { this.status = 'off'; this.shot = null; return; }

    const inLap1 = isRace && s.phase === PHASE.SESSION && cars[0].laps < 1;
    const startShot = isRace && s.phase === PHASE.SESSION && this.greenAt && now - this.greenAt < START_HELI;
    const stage = startShot ? 'start' : inLap1 ? 'lap1' : 'normal';

    const battles = this.findBattles(cars, refLap, isRace);
    this.detectOvertakes(cars, battles, isRace, s);
    this.detectCrashes(cars, s, isRace, now);
    this.detectPitStops(cars, s, isRace, now);
    if (cfg.overlays) this.autoOverlays(s, isRace, battles, cars, now);

    if (now < this.pausedUntil) { this.status = 'paused (you are directing)'; return; }
    if (replayOnAir || (!this.rp && s.replay) || now < this.replayBusyUntil) { this.status = 'replay on air'; return; }

    // From the end of the clock on, the finish is live: no replays any more.
    if (s.phase >= PHASE.OVER) this.pending = [];
    this.pending = this.pending.filter((p) => now - p.queuedAt < REPLAY_MAX_AGE && s.sessionTime - p.from < REPLAY_MAX_AGE);
    const due = this.pending.find((p) => p.at <= now);
    const gapNow = this.shot && this.shot.battle ? this.currentGap(battles) : Infinity;
    const fightOnScreen = gapNow < 1.2 && !(due && now - due.at > 75000 && gapNow >= 0.8);
    // 0.5.0: no replay while the car on screen (or the one it fights) had a contact or overtake just now, whoever the replay is of.
    const shown = this.shot ? [this.shot.carIndex, this.shot.battle && this.shot.battle.ahead.carIndex, this.shot.battle && this.shot.battle.chaser.carIndex] : [];
    const momentOnScreen = shown.some((i) => i != null && now - (this.momentAt[i] || 0) < MOMENT_HOLD) && !(due && due.carIndex === (this.shot && this.shot.carIndex) && now - due.at > 20000);
    if (due && !this.rp && cfg.replays && now - this.lastReplay > REPLAY_GAP && stage === 'normal' && s.phase === PHASE.SESSION && !fightOnScreen && !momentOnScreen) {
      this.pending = this.pending.filter((p) => p !== due);
      this.playReplay(due.seconds, due.carIndex, due.set, due.cam, Math.max(0, due.from));
      this.lastReplay = now; this.status = due.reason; this.shot = null;
      this.log('Autopilot: ' + due.reason);
      return;
    }

    const best = this.pickTarget(cars, battles, s, isRace, now);
    const cur = this.shot;
    const age = cur ? now - cur.since : Infinity;
    const focusLost = cur && s.focusedCarIndex !== cur.focusIndex && now - cur.camSince > 3000;
    let change = !cur || focusLost;
    if (cur && !change) {
      if (best.all.has(cur.key)) cur.seenAt = now;
      const curScore = best.all.get(cur.key) || 0;
      const gap = this.currentGap(battles);
      // Something is happening on screen: a close fight, or a contact or overtake of this car just now (Mark 2026-12-11).
      // A contact or overtake just now: no other car and no other angle (the close fight itself may change angle, so both cars are seen).
      const moment = now - (this.momentAt[cur.carIndex] || 0) < 6000 || !!(cur.battle && (now - (this.momentAt[cur.battle.ahead.carIndex] || 0) < 6000 || now - (this.momentAt[cur.battle.chaser.carIndex] || 0) < 6000));
      const busy = gap < 0.6 || moment || now - (this.momentAt[cur.carIndex] || 0) < MOMENT_HOLD;
      cur.busy = moment;
      const shotCar = cars.find((c) => c.carIndex === cur.carIndex);
      const offTrack = shotCar && !cur.key.startsWith('pit:') && !cur.key.startsWith('finish:') && cur.key !== 'formation' && (shotCar.location !== 1 || (s.phase === PHASE.SESSION && shotCar.kmh < 20));
      if (offTrack) cur.offSince = cur.offSince || now; else cur.offSince = 0;
      if (best.forced && best.key !== cur.key && !(best.key.startsWith('pit:') && busy)) change = true; // start, last lap, finish, pit stop
      else if (age < HOLD_MIN || busy) change = false;
      else if (cur.offSince && now - cur.offSince > 4000 && best.key !== cur.key) change = true; // the car went into the pits or stopped
      else if (age > MIN_CAR_SHOT && best.key !== cur.key && best.score > curScore * 1.6 + 20) change = true;
      else if (age > MAX_CAR_SHOT && !(cur.battle && gap < 0.4) && best.key !== cur.key) change = true;
      else if (cur.battle && !best.all.has(cur.key) && now - (cur.seenAt || cur.since) > BREAKUP) change = true; // the fight broke up
    }
    if (change) this.cut(best, now, stage);
    else if (cur && stage !== 'start') {
      // Same car: a new angle now and then, and never long in a view from the car.
      const camAge = now - cur.camSince;
      if (this.isExotic(cur.cam) && camAge > EXOTIC_MAX) this.angle(cur, stage, now, battles, true);
      else if (camAge > cur.nextAngle && !cur.busy) this.angle(cur, stage, now, battles);
    }
    this.status = this.shot ? this.shot.reason : 'watching';
  }

  currentGap(battles) {
    if (!this.shot || !this.shot.battle) return Infinity;
    const b = battles.find((x) => x.key === this.shot.battle.key);
    return b ? b.gap : Infinity;
  }

  /** Pairs of cars close together, with the pack around them. */
  findBattles(cars, refLap, isRace) {
    const out = [];
    if (isRace) {
      for (let i = 1; i < cars.length; i++) {
        const a = cars[i - 1], b = cars[i];
        if (a.location !== 1 || b.location !== 1) continue; // in the pits
        const gap = (progressOf(a) - progressOf(b)) * refLap / 1000;
        if (!(gap >= 0) || gap > 1.6) continue;
        // The same key whichever of the two is ahead, so an overtake does not end the shot of the fight (Mark 2026-12-11).
        const key = Math.min(a.carIndex, b.carIndex) + '-' + Math.max(a.carIndex, b.carIndex);
        const hist = (this.gapHist[key] = (this.gapHist[key] || []).concat(gap).slice(-20));
        const closing = hist.length > 6 ? hist[0] - gap : 0; // seconds gained in ~10 s
        let pack = 2;
        for (let j = i + 1; j < cars.length && j < i + 5; j++) { const g = (progressOf(cars[j - 1]) - progressOf(cars[j])) * refLap / 1000; if (g < 1.2 && cars[j].location === 1) pack++; else break; }
        out.push({ key, ahead: a, chaser: b, gap, closing, pack, pos: a.position });
      }
    } else {
      // Qualifying/practice: cars close on track, whatever their position.
      const onTrack = cars.filter((c) => c.location === 1 && c.kmh > 60).sort((x, y) => x.spline - y.spline);
      for (let i = 1; i < onTrack.length; i++) {
        const a = onTrack[i], b = onTrack[i - 1];
        const gap = (a.spline - b.spline) * refLap / 1000;
        if (gap > 1.5) continue;
        out.push({ key: Math.min(a.carIndex, b.carIndex) + '-' + Math.max(a.carIndex, b.carIndex), ahead: a, chaser: b, gap, closing: 0, pack: 2, pos: Math.min(a.position, b.position) });
      }
    }
    return out;
  }

  /** An overtake in a fight we were watching (or in the top 10) becomes a replay. */
  detectOvertakes(cars, battles, isRace, s) {
    if (!isRace) { this.lastPos = {}; return; }
    for (const c of cars) {
      const before = this.lastPos[c.carIndex];
      const prevAhead = this.ahead[c.carIndex];
      if (before && c.position < before && prevAhead && prevAhead.gap < 1.0 && c.location === 1) {
        const passed = cars.find((x) => x.carIndex === prevAhead.carIndex);
        if (passed && passed.position > c.position && passed.location === 1) { this.momentAt[c.carIndex] = Date.now(); this.momentAt[passed.carIndex] = Date.now(); }
        if (passed && passed.position > c.position && passed.location === 1 && c.laps >= 1 && (c.position <= 10 || this.shot && this.shot.carIndex === c.carIndex)) {
          this.queueReplay({ delay: 3000, from: s.sessionTime - 9000, seconds: 10, carIndex: c.carIndex, set: 'set2', reason: `Replay: overtake for P${c.position}`, prio: c.position <= 3 ? 2 : 1 });
        }
      }
    }
    this.lastPos = {}; this.ahead = {};
    for (const c of cars) this.lastPos[c.carIndex] = c.position;
    for (const b of battles) this.ahead[b.chaser.carIndex] = { carIndex: b.ahead.carIndex, gap: b.gap };
  }

  /** A car on track that drops from speed to almost standing still crashed or spun: replay it. */
  detectCrashes(cars, s, isRace, now) {
    const live = s.phase === PHASE.SESSION && !(isRace && (!this.greenAt || now - this.greenAt < 40000));
    for (const c of cars) {
      const h = (this.speeds[c.carIndex] = (this.speeds[c.carIndex] || []).filter((x) => now - x.t < 4000));
      h.push({ t: now, kmh: c.kmh, loc: c.location });
      if (!live || !this.cfg.replays || c.location !== 1 || c.kmh > 25) continue;
      const fast = h.some((x) => x.kmh >= 90 && x.loc === 1);
      if (!fast || now - (this.crashAt[c.carIndex] || 0) < 60000) continue;
      this.crashAt[c.carIndex] = now;
      this.queueReplay({ delay: 4000, from: s.sessionTime - 9000, seconds: 12, carIndex: c.carIndex, set: 'set1', reason: `Replay: incident #${c.entry.raceNumber}`, prio: c.position <= 10 ? 2 : 1 });
    }
  }

  /** Now and then a pit stop from the pit lane camera: a car near the front entering the pits. */
  detectPitStops(cars, s, isRace, now) {
    for (const c of cars) {
      const before = this.lastLoc[c.carIndex]; this.lastLoc[c.carIndex] = c.location;
      if (!isRace || s.phase !== PHASE.SESSION || c.laps < 1 || before !== 1 || c.location === 1) continue;
      if (!this.pitSet() || c.position > 12 || Math.random() > 0.5) continue;
      this.pitWatch[c.carIndex] = now + 25000;
    }
    for (const k of Object.keys(this.pitWatch)) if (this.pitWatch[k] < now) delete this.pitWatch[k];
  }

  /** Scores every candidate shot and returns the best. */
  pickTarget(cars, battles, s, isRace, now) {
    const n = cars.length;
    const all = new Map();
    let best = null;
    const recent = (key) => this.history.filter((h) => h.key === key && now - h.at < 120000).length;
    const consider = (t) => {
      if (!t.forced) t.score *= Math.pow(0.75, recent(t.key));
      if (this.shot && this.shot.key === t.key) t.score *= 1.3;
      all.set(t.key, t.score);
      if (!best || t.score > best.score) best = t;
    };
    const done = () => { best.all = all; return best; };
    // Before the start: the leader.
    if (isRace && s.phase < PHASE.SESSION) { consider({ key: 'formation', carIndex: cars[0].carIndex, score: 1000, forced: true, reason: 'Formation lap', camera: TV(1) }); return done(); }
    // The start: the front of the field from the helicam.
    if (isRace && s.phase === PHASE.SESSION && this.greenAt && now - this.greenAt < START_HELI) {
      consider({ key: 'start', carIndex: cars[Math.min(2, n - 1)].carIndex, score: 1000, forced: true, reason: 'Race start', camera: { set: 'Helicam' } }); return done();
    }
    // Clock at 00:00: only the leader, until the flag.
    if (isRace && s.phase >= PHASE.OVER && !this.finishedAt) {
      consider({ key: 'lastlap', carIndex: cars[0].carIndex, score: 1000, forced: true, reason: 'Leader on the last lap' }); return done();
    }
    // After the winner: every car taking the flag.
    if (isRace && this.finishedAt) {
      const cur = this.shot && this.shot.key.startsWith('finish:') && now - this.shot.since < 8000 && this.shot.carIndex;
      const coming = cars.filter((c) => c.location === 1 && c.kmh > 30).sort((a, b) => b.spline - a.spline);
      const next = cars.find((c) => c.carIndex === cur) || coming[0] || cars[0];
      consider({ key: 'finish:' + next.carIndex, carIndex: next.carIndex, score: 1000, forced: true, reason: `Finish: P${next.position}`, camera: TV(1) }); return done();
    }
    // A pit stop worth showing, unless a close fight is on screen.
    const pitCar = Object.keys(this.pitWatch).map(Number).map((i) => cars.find((c) => c.carIndex === i)).find((c) => c && c.location !== 1);
    if (pitCar && !(this.shot && this.shot.battle && this.currentGap(battles) < 0.6)) {
      consider({ key: 'pit:' + pitCar.carIndex, carIndex: pitCar.carIndex, score: 1000, forced: true, reason: `Pit stop #${pitCar.entry.raceNumber}`, camera: { set: this.pitSet() } });
      return done();
    }
    for (const b of battles) {
      const posW = 1 + (n - b.pos) / Math.max(n, 1); // P1 up to 2x
      let score = (1.6 - b.gap) / 1.6 * 100 * posW;
      score += Math.max(0, b.closing) * 40;
      score += (b.pack - 2) * 18;
      consider({ key: 'b:' + b.key, carIndex: b.chaser.carIndex, score, battle: b, reason: b.pack > 2 ? `Pack of ${b.pack} for P${b.pos}` : `Fight for P${b.pos} (${b.gap.toFixed(1)} s)` });
    }
    // Only cars driving on track from here (Mark 2026-12-11: in qualifying it showed cars standing in the pits).
    const driving = (c) => c.location === 1 && c.kmh > 30;
    // The leader, more often when nothing happens.
    const leader = cars[0];
    const sinceLeader = now - (this.history.filter((h) => h.key === 'lead').map((h) => h.at).pop() || 0);
    if (driving(leader)) consider({ key: 'lead', carIndex: leader.carIndex, score: 22 + Math.min(40, sinceLeader / 6000), reason: `Leader #${leader.entry.raceNumber}` });
    // Qualifying and practice: a car on a fast lap.
    if (!isRace) {
      const flying = cars.filter((c) => c.location === 1 && c.currentLap && c.currentLap.ms && !c.currentLap.invalid && c.bestLap && c.bestLap.ms && c.delta < 0);
      for (const c of flying) consider({ key: 'fly:' + c.carIndex, carIndex: c.carIndex, score: 60 + Math.min(40, -c.delta / 50) + (n - c.position), reason: `Fast lap #${c.entry.raceNumber}` });
    }
    // Any other car now and then, so everyone is seen.
    const moving = cars.filter(driving);
    if (moving.length) {
      const pick = moving[Math.floor((now / 60000) % moving.length)];
      consider({ key: 'car:' + pick.carIndex, carIndex: pick.carIndex, score: 15, reason: `#${pick.entry.raceNumber} on track` });
    }
    // Nobody on track (everyone in the pits): stay with the leader.
    if (!best) consider({ key: 'lead', carIndex: leader.carIndex, score: 1, reason: 'Nobody on track' });
    return done();
  }

  cut(t, now, stage) {
    const cam = this.cameraFor(t, stage);
    const focusIndex = cam.car !== undefined ? cam.car : t.carIndex;
    this.acc.focus(focusIndex, cam.set, cam.cam);
    this.shot = { key: t.key, carIndex: t.carIndex, focusIndex, since: now, camSince: now, nextAngle: rnd(...ANGLE_EVERY), reason: t.reason, battle: t.battle || null, cam };
    this.history.push({ key: t.key, at: now });
    this.history = this.history.filter((h) => now - h.at < 300000);
  }

  angle(cur, stage, now, battles = [], keepCar = false) {
    if (cur.key.startsWith('pit:') || cur.key === 'formation' || cur.key.startsWith('finish:')) { cur.camSince = now; return; }
    // In a fight the camera goes back and forth between the two cars (Mark 2026-12-11: a fight for P3 showed only P4).
    const fresh = cur.battle && battles.find((b) => b.key === cur.battle.key);
    if (fresh && keepCar) cur.battle = fresh;
    else if (fresh) {
      cur.battle = fresh;
      cur.carIndex = cur.carIndex === fresh.chaser.carIndex ? fresh.ahead.carIndex : fresh.chaser.carIndex;
    }
    const cam = this.isExotic(cur.cam) ? this.tv() : this.cameraFor({ key: cur.key, battle: cur.battle && cur.carIndex === cur.battle.chaser.carIndex ? cur.battle : null }, stage);
    const focusIndex = cam.car !== undefined ? cam.car : cur.carIndex;
    this.acc.focus(focusIndex, cam.set, cam.cam);
    Object.assign(cur, { cam, focusIndex, camSince: now, nextAngle: rnd(...ANGLE_EVERY) });
  }

  /** Grid while the cars stand still, head to head now and then in a close fight, results after the flag. */
  autoOverlays(s, isRace, battles, cars, now) {
    const show = this.settings().show; const before = JSON.stringify(show);
    const moving = cars.some((c) => c.kmh > 15);
    show.grid = isRace && s.phase >= 1 && s.phase < PHASE.SESSION && !moving;
    // Results once nobody is racing any more (Mark 2026-12-11: they came while cars were still driving): every car
    // took the flag, is in the pits or stands still, for 5 s; at the latest 5 minutes after the winner.
    if (s.phase < PHASE.OVER) { this.resultsOn = false; this.allDoneAt = 0; }
    else if (!this.resultsOn) {
      const racing = cars.some((c) => !c.finished && c.location === 1 && c.kmh > 20);
      const over = isRace ? !!this.finishedAt : s.phase >= PHASE.POST;
      if (!over || racing) this.allDoneAt = 0; else if (!this.allDoneAt) this.allDoneAt = now;
      if ((this.allDoneAt && now - this.allDoneAt > 5000) || (this.finishedAt && now - this.finishedAt > 300000)) this.resultsOn = true;
    }
    show.results = this.resultsOn;
    // ACC shows its own end-of-session screen on the stream PC until the operator presses ESC and Drive: our break
    // screen covers it from the results on, until the operator switches it off (cockpit or Ctrl+Alt+L).
    if (this.resultsOn && s.phase >= PHASE.POST && !show.intermission && !this.breakShown) { show.intermission = true; this.breakShown = true; }
    if (s.phase < PHASE.OVER) this.breakShown = false;
    // GAP: only in the race, only in a fight under 0.6 s on screen for a while, 10 s at most, then a minute off.
    const want = isRace && s.phase === PHASE.SESSION && !s.replay && this.currentGap(battles) < 0.6 && this.shot && now - this.shot.since > 6000;
    if (this.h2h.on && (!want || now - this.h2h.since > 10000)) this.h2h = { on: false, since: 0, offAt: now };
    else if (!this.h2h.on && want && now - this.h2h.offAt > 60000) this.h2h = { on: true, since: now, offAt: 0 };
    show.h2h = this.h2h.on && !show.grid && !show.results;
    if (JSON.stringify(show) !== before) this.save();
  }
}

module.exports = { Director };
