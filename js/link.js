/* Link devices: a second screen (a tablet on the piano, a phone, a computer) shows the
 * same thing as this one. One device shares and gets a 4-letter code; the other joins
 * with it. The devices find each other through the free PeerJS server and talk
 * directly (WebRTC); when the network doesn't allow that, through an encrypted relay
 * on public MQTT brokers (js/relay.js). Keys played on either device, taps on buttons, sliders and
 * switches are mirrored, and both draw the same random numbers, so the games ask the
 * same questions. PeerJS (js/vendor) is loaded only when linking is used. */
(function () {
  'use strict';
  const OP = window.OP;
  const $ = (s) => document.querySelector(s);
  const t = (k, v) => OP.t(k, v);

  const PREFIX = 'openpiano-';
  const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O (they look like 1 and 0)
  // Settings that belong to each device and stay as they are; the rest (speed, wait
  // mode, metronome, parts...) is copied from the sharing device when linking.
  const OWN = ['lang', 'noteNames', 'labels', 'instrument', 'midiSound', 'volume', 'size', 'midiOut', 'midiGranted', 'theme'];
  // Not mirrored: device settings, the computer's own MIDI files, downloads.
  const SKIP = '[data-nolink], dialog, #splash, #keyboard, #midiGrid';
  const VERSION = '2026-12-04e'; // shown in the connection check, to compare two devices
  const PING = 2000, TIMEOUT = 12000, RETRY = 4000, CONNECT = 8000; // ms
  const RELAY_READY = 15000, KNOCK = 12000; // ms; slow networks take a few seconds per broker

  const L = { role: null, code: '', peer: null, room: null, conns: [], state: 'off', note: '', detail: '', busy: 0, knocking: null, me: '' };
  let applying = 0; // > 0 while doing what the other device did (so it is not sent back)
  let retryTimer = 0, pingTimer = 0;
  const S = OP.settings;
  // This device's name on the relay; kept, so after a reload the sharing device knows it is the same screen.
  const randHex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) => x.toString(16).padStart(2, '0')).join('');
  if (!/^[0-9a-f]{12}$/.test(S.linkMe || '')) OP.store.set('linkMe', randHex(6));
  L.me = S.linkMe;

  /* ---------- connection ---------- */
  // Two routes: direct (WebRTC, found through the PeerJS server) and, when that can't get
  // through, the encrypted relay (js/relay.js). The sharing device listens on both.
  let libLoading = null;
  function loadLib() {
    if (window.Peer) return Promise.resolve();
    return (libLoading = libLoading || new Promise((ok, fail) => {
      const s = document.createElement('script');
      s.src = 'js/vendor/peerjs.min.js';
      s.onload = ok;
      s.onerror = () => { libLoading = null; fail(new Error('peerjs')); };
      document.head.appendChild(s);
    }));
  }

  const newCode = () => Array.from({ length: 4 }, () => LETTERS[(crypto.getRandomValues(new Uint8Array(1))[0]) % LETTERS.length]).join('');
  const cleanCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);

  function dropPeer() {
    if (L.peer) { const p = L.peer; L.peer = null; try { p.destroy(); } catch (e) { /* ignore */ } }
  }
  /** Close every connection (the relay room stays open while the code is the same). */
  function teardown() {
    clearTimeout(retryTimer);
    clearTimeout(knockTimer);
    L.knocking = null;
    L.conns.slice().forEach((c) => { try { c.close(); } catch (e) { /* already closed */ } });
    L.conns = [];
    dropPeer();
  }
  function closeRoom() {
    if (L.room) { L.room.close(); L.room = null; }
    roomFor = '';
    roomOpening = null;
  }

  function retry(fn, note) {
    clearTimeout(retryTimer);
    if (!L.conns.length) setState('wait', note);
    retryTimer = setTimeout(() => { if (L.role) fn(); }, RETRY);
  }

  /* The relay room for the current code. */
  let roomFor = '', roomOpening = null, knockTimer = 0;
  function openRoom(code) {
    if (!OP.relay) return Promise.resolve(null);
    if (roomFor === code && roomOpening) return roomOpening;
    closeRoom();
    roomFor = code;
    const p = OP.relay.room(code, onRelay, () => render()).then((r) => {
      if (roomFor !== code) { r.close(); return null; }
      L.room = r;
      return r;
    }).catch((e) => { console.warn('relay', e); return null; });
    roomOpening = p;
    return p;
  }

  /** A connection over the relay, looking like a PeerJS DataConnection. */
  function relayConn(dev, broker) {
    const handlers = { data: [], close: [], error: [] };
    const c = {
      relay: true, dev, broker, open: true,
      on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); },
      send(d) { if (c.open && L.room) L.room.send({ f: L.me, to: dev, d }, broker); },
      close() {
        if (!c.open) return;
        c.open = false;
        if (L.room) L.room.send({ f: L.me, to: dev, k: 'bye' }, broker);
        setTimeout(() => handlers.close.forEach((fn) => fn()), 0);
      },
      _in(d) { handlers.data.forEach((fn) => fn(d)); },
      _gone() { if (c.open) { c.open = false; handlers.close.forEach((fn) => fn()); } },
    };
    return c;
  }
  const knocks = new Map(); // device -> last knock answered (the same knock arrives on every broker)

  function onRelay(m, broker) {
    if (!m || m.f === L.me || (m.to && m.to !== L.me)) return;
    if (!L.room) return;
    if (m.k === 'knock' && L.role === 'host') {
      if (knocks.get(m.f) === m.n) return;
      knocks.set(m.f, m.n);
      L.conns.filter((c) => c.relay && c.dev === m.f).forEach((c) => c._gone()); // it started over
      const c = relayConn(m.f, broker);
      L.room.send({ f: L.me, to: m.f, k: 'welcome', n: m.n }, broker);
      addConn(c);
    } else if (m.k === 'welcome' && L.role === 'guest' && m.n && m.n === L.knocking) {
      L.knocking = null;
      clearTimeout(knockTimer);
      addConn(relayConn(m.f, broker));
    } else {
      const c = L.conns.find((x) => x.relay && x.dev === m.f);
      if (!c) return;
      if (m.k === 'bye') c._gone();
      else if ('d' in m) c._in(m.d);
    }
  }

  /* Sharing: listen on both routes. */
  function share() {
    teardown();
    L.role = 'host';
    L.code = cleanCode(S.linkCode).length === 4 ? cleanCode(S.linkCode) : newCode();
    L.busy = 0;
    OP.store.set('linkCode', L.code);
    OP.store.set('linkRole', 'host');
    setState('wait', 'linkWaiting');
    openRoom(L.code);
    shareDirect();
  }
  async function shareDirect() {
    dropPeer();
    try { await loadLib(); } catch (e) { return retry(shareDirect, 'linkWaiting'); }
    if (L.role !== 'host' || L.peer) return;
    const peer = new window.Peer(PREFIX + L.code, { debug: 0 });
    L.peer = peer;
    peer.on('open', () => { if (L.peer === peer) { L.busy = 0; detail('pairing ok'); if (!L.conns.length) setState('wait', 'linkWaiting'); } });
    peer.on('connection', (c) => {
      c.on('open', () => { if (L.peer === peer) addConn(c); });
      if (!L.conns.length) setState('wait', 'linkIncoming');
      // If it can't get through, the other screen comes back over the relay by itself.
      watch(c, 'linkIncoming', () => {});
    });
    peer.on('disconnected', () => { setTimeout(() => { if (L.peer === peer && !peer.destroyed) peer.reconnect(); }, 2000); });
    peer.on('error', (e) => {
      if (L.peer !== peer || e.type === 'peer-unavailable') return;
      dropPeer();
      // 'unavailable-id': the code is still held, usually by this same device a moment
      // ago (a reload, the app switched away); the server lets go within a minute.
      if (e.type === 'unavailable-id') L.busy++;
      detail(e.type === 'unavailable-id' ? 'code busy' : 'pairing: ' + e.type);
      retry(shareDirect, L.busy > 3 ? 'linkCodeBusy' : 'linkWaiting');
    });
  }

  /* Joining: try the direct route, then the relay. */
  function join(code) {
    code = cleanCode(code);
    if (code.length !== 4) return;
    teardown();
    L.role = 'guest';
    L.code = code;
    OP.store.set('linkRole', 'guest');
    OP.store.set('linkJoin', code);
    setState('wait', 'linkLooking');
    openRoom(code);
    // Last time only the relay got through (this network blocks the direct route): start there.
    if (S.linkViaRelay) joinRelay(code); else joinDirect(code);
  }
  async function joinDirect(code) {
    if (L.role !== 'guest' || L.code !== code || L.conns.length) return;
    dropPeer();
    try { await loadLib(); } catch (e) { return joinRelay(code); }
    if (L.role !== 'guest' || L.code !== code || L.peer) return;
    const peer = new window.Peer({ debug: 0 });
    L.peer = peer;
    peer.on('open', () => {
      if (L.peer !== peer) return;
      detail('pairing ok');
      const c = peer.connect(PREFIX + code, { reliable: true, serialization: 'json' });
      c.on('open', () => { if (L.peer === peer) addConn(c); });
      watch(c, 'linkConnecting', () => { if (L.peer === peer) joinRelay(code); });
    });
    peer.on('error', (e) => {
      if (L.peer !== peer) return;
      detail('pairing: ' + e.type);
      joinRelay(code, e.type === 'peer-unavailable');
    });
  }
  async function joinRelay(code, notShared) {
    dropPeer();
    if (L.role !== 'guest' || L.code !== code || L.conns.length) return;
    setState('wait', 'linkRelayTrying');
    const room = await openRoom(code);
    if (L.role !== 'guest' || L.code !== code || L.conns.length) return;
    if (!room || !(await room.whenReady(RELAY_READY))) {
      detail(L.detail + ' · relay: unreachable');
      return retry(() => joinDirect(code), 'linkOffline');
    }
    const n = randHex(6);
    L.knocking = n;
    detail(L.detail.replace(/ · relay:.*/, '') + ' · relay: knocking');
    room.send({ f: L.me, k: 'knock', n });
    const again = setInterval(() => { if (L.knocking === n) room.send({ f: L.me, k: 'knock', n }); else clearInterval(again); }, 3000);
    setTimeout(() => clearInterval(again), KNOCK);
    clearTimeout(knockTimer);
    knockTimer = setTimeout(() => {
      if (L.knocking !== n) return;
      L.knocking = null;
      detail(L.detail.replace(/ · relay:.*/, '') + ' · relay: no answer');
      retry(() => joinDirect(code), notShared ? 'linkNotFound' : 'linkNoDirect');
    }, KNOCK);
  }

  /** Follow a direct connection being set up; give up after CONNECT ms or when the
   * route fails (then onFail). Shows which step it is on. */
  function watch(c, noteBusy, onFail) {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (c.open || !L.peer) return clearInterval(iv);
      const pc = c.peerConnection;
      const ice = pc ? pc.iceConnectionState : 'new';
      detail('pairing ok · direct: ' + ice);
      if (ice === 'checking' && !L.conns.length) setState('wait', noteBusy);
      if (ice === 'failed' || ice === 'closed' || Date.now() - t0 > CONNECT) {
        clearInterval(iv);
        detail('pairing ok · direct: ' + (ice === 'checking' || ice === 'new' ? 'timed out' : ice));
        try { c.close(); } catch (e) { /* ignore */ }
        onFail();
      }
    }, 500);
  }
  function detail(s) { L.detail = s; render(); }

  function stop() {
    teardown();
    closeRoom();
    L.role = null;
    OP.store.set('linkRole', '');
    setState('off');
  }

  function addConn(c) {
    c._seen = Date.now();
    if (L.role === 'guest') { // one route to the sharing device is enough
      L.conns.slice().forEach((x) => { L.conns.splice(L.conns.indexOf(x), 1); try { x.close(); } catch (e) { /* ignore */ } });
      clearTimeout(retryTimer);
      clearTimeout(knockTimer);
      L.knocking = null;
    }
    L.conns.push(c);
    c.on('data', (d) => receive(d, c));
    c.on('close', () => dropConn(c));
    c.on('error', () => dropConn(c));
    setState('on');
    if (L.role === 'guest') {
      OP.store.set('linkViaRelay', !!c.relay);
      c.send({ t: 'hi', progress: OP.store.progress() });
    }
  }

  function dropConn(c) {
    const i = L.conns.indexOf(c);
    if (i < 0) return;
    L.conns.splice(i, 1);
    try { c.close(); } catch (e) { /* ignore */ }
    OP.app.toast(t('linkLost'));
    if (L.conns.length) return setState('on');
    if (L.role === 'guest') { dropPeer(); retry(() => joinDirect(L.code), 'linkLooking'); } else setState('wait', 'linkWaiting');
  }

  // Keep-alive: notice a device that went away (closed tab, Wi-Fi gone) within seconds.
  pingTimer = setInterval(() => {
    const now = Date.now();
    L.conns.slice().forEach((c) => {
      if (now - c._seen > TIMEOUT) dropConn(c);
      else if (c.open) try { c.send({ t: 'ping' }); } catch (e) { /* ignore */ }
    });
  }, PING);

  function send(msg, except) {
    L.conns.forEach((c) => { if (c !== except && c.open) try { c.send(msg); } catch (e) { /* ignore */ } });
  }
  const out = (msg) => { if (!applying && L.conns.length) send(msg); };

  /* ---------- the same random numbers on every linked device ---------- */
  const nativeRandom = Math.random;
  function seed(n) {
    let a = n >>> 0;
    Math.random = function () { // mulberry32
      a = (a + 0x6d2b79f5) >>> 0;
      let x = a;
      x = Math.imul(x ^ (x >>> 15), x | 1);
      x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
      return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* ---------- what gets mirrored ---------- */
  /** Where an element is: the nearest ancestor with an id, then child positions. */
  function pathOf(el) {
    const p = [];
    while (el && el !== document.body && el !== document.documentElement) {
      if (el.id) { p.unshift('#' + el.id); return p; }
      const parent = el.parentElement;
      if (!parent) return null;
      p.unshift(Array.prototype.indexOf.call(parent.children, el));
      el = parent;
    }
    return null;
  }
  function find(p) {
    if (!Array.isArray(p) || typeof p[0] !== 'string') return null;
    let el = document.getElementById(p[0].slice(1));
    for (let i = 1; el && i < p.length; i++) el = el.children[p[i]];
    return el || null;
  }
  const skipped = (el) => !(el instanceof Element) || !!el.closest(SKIP);
  const isToggle = (el) => el && el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio');

  document.addEventListener('click', (e) => {
    if (!e.isTrusted || applying || !L.conns.length || skipped(e.target)) return;
    const el = e.target;
    if (el.closest('input, select, textarea')) return; // their value is sent instead
    const label = el.closest('label');
    if (label && label.control && isToggle(label.control)) return; // the switch sends 'change'
    const p = pathOf(el);
    if (p) out({ t: 'click', p });
  }, true);

  ['input', 'change'].forEach((type) => document.addEventListener(type, (e) => {
    const el = e.target;
    if (!e.isTrusted || applying || !L.conns.length || skipped(el) || el.type === 'file') return;
    const p = pathOf(el);
    if (!p) return;
    if (isToggle(el)) { if (type === 'change') out({ t: 'val', e: type, p, c: el.checked }); }
    else out({ t: 'val', e: type, p, v: el.value });
  }, true));

  window.addEventListener('keydown', (e) => {
    if (!e.isTrusted || e.repeat || e.code !== 'Space' || !L.conns.length) return;
    const tg = e.target;
    if (tg && (tg.tagName === 'INPUT' || tg.tagName === 'TEXTAREA' || tg.tagName === 'SELECT')) return;
    out({ t: 'key', code: 'Space', key: ' ' });
  }, true);

  OP.on('note', (m, v) => out({ t: 'n', m, v }));
  OP.on('sustain', (d) => out({ t: 's', d: !!d }));
  OP.on('song-open', (m) => {
    if (applying || !L.conns.length) return;
    const json = JSON.stringify(m);
    if (json.length < 200000) out({ t: 'song', model: JSON.parse(json) });
  });

  /* ---------- receiving ---------- */
  function receive(d, from) {
    from._seen = Date.now();
    if (!d || typeof d !== 'object' || d.t === 'ping') return;
    if (L.role === 'host' && d.t !== 'hi') send(d, from); // pass it on to the other screens
    applying++;
    try { apply(d); } catch (e) { console.warn('link', e); } finally { applying--; }
  }

  function apply(d) {
    if (d.t === 'n') OP.app.remoteNote(d.m | 0, d.v | 0);
    else if (d.t === 's') OP.audio.setSustain(!!d.d);
    else if (d.t === 'click') {
      const el = find(d.p);
      if (!el || skipped(el)) return;
      if (typeof el.click === 'function') el.click();
      else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window })); // SVG
    } else if (d.t === 'val') {
      const el = find(d.p);
      if (!el || skipped(el) || !('value' in el)) return;
      if (isToggle(el)) el.checked = !!d.c;
      else el.value = d.v;
      if (isToggle(el)) el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event(d.e === 'input' ? 'input' : 'change', { bubbles: true }));
    } else if (d.t === 'key') window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true }));
    else if (d.t === 'song' && d.model && Array.isArray(d.model.parts)) OP.openSong(d.model);
    else if (d.t === 'hi' && L.role === 'host') { OP.store.merge(d.progress); syncAll(); }
    else if (d.t === 'sync') applySync(d);
  }

  /** Someone joined: every device starts from the same screen, settings and random numbers. */
  function syncAll() {
    const settings = {};
    Object.keys(S).forEach((k) => { if (!OWN.includes(k) && !/^link/.test(k)) settings[k] = S[k]; });
    const msg = { t: 'sync', seed: (nativeRandom() * 4294967296) >>> 0, mode: OP.app.mode() || 'free', settings, progress: OP.store.progress() };
    send(msg);
    applySync(msg);
  }

  function applySync(d) {
    OP.store.merge(d.progress);
    if (L.role === 'guest' && d.settings) Object.entries(d.settings).forEach(([k, v]) => { if (!OWN.includes(k) && !/^link/.test(k)) OP.store.set(k, v); });
    OP.audio.allOff();
    seed(d.seed);
    OP.app.resetModes(String(d.mode));
    OP.emit('progress');
    OP.app.toast(t('linkSynced'));
  }

  /* ---------- sound ---------- */
  // By default only the device that shares makes sound, so the piano is not doubled.
  const soundKey = () => (L.role === 'guest' ? 'linkSoundGuest' : 'linkSoundHost');
  const soundOn = () => (S[soundKey()] == null ? L.role !== 'guest' : !!S[soundKey()]);
  const applySound = () => OP.audio.setMuted(L.state === 'on' && !soundOn());

  /* ---------- screen ---------- */
  function setState(state, note) {
    L.state = state;
    if (note !== undefined) L.note = note || '';
    if (state === 'off') Math.random = nativeRandom;
    applySound();
    render();
  }

  function render() {
    const btn = $('#linkBtn');
    if (!btn) return;
    btn.dataset.state = L.state;
    btn.title = L.state === 'on' ? t('linkOn', { code: L.code }) : t('linkTitle');
    const dlg = $('#linkDlg');
    $('#linkIdle').hidden = !!L.role;
    $('#linkActive').hidden = !L.role;
    if (!L.role) return;
    const host = L.role === 'host';
    $('#linkCodeShow').textContent = L.code;
    $('#linkCodeLabel').textContent = t(host ? 'linkYourCode' : 'linkJoined');
    const url = location.origin + location.pathname + '?join=' + L.code;
    $('#linkUrl').textContent = url;
    $('#linkUrlRow').hidden = !host;
    $('#linkHowTo').hidden = !host;
    $('#linkNewCode').hidden = !host;
    const n = L.conns.length;
    $('#linkStatus').textContent = L.state === 'on' ? (host ? t(n === 1 ? 'linkLinked1' : 'linkLinkedN', { n }) : t('linkLinked')) : t(L.note || 'linkWaiting', { code: L.code });
    $('#linkStatus').dataset.state = L.state;
    const viaRelay = L.conns.filter((c) => c.relay);
    $('#linkDetail').textContent = L.state === 'on'
      ? (viaRelay.length ? 'relay: ' + viaRelay.map((c) => c.broker.host).join(', ') : 'direct')
      : L.detail;
    $('#linkSound').checked = soundOn();
    if (dlg.open) dlg.querySelector('#linkCodeShow').setAttribute('aria-label', L.code.split('').join(' '));
  }

  /* ---------- connection check: what can this network reach? ---------- */
  async function check() {
    const out = $('#linkCheckOut'), btn = $('#linkCheckBtn');
    btn.disabled = true;
    out.innerHTML = '<li>' + t('linkChecking') + '</li>';
    const line = (ok, label, extra) => '<li class="' + (ok ? 'ok' : 'bad') + '"><span aria-hidden="true">' + (ok ? '✓' : '✗') + '</span> ' + label + (extra ? ' <small>' + extra + '</small>' : '') + '</li>';
    const pairing = (async () => {
      const t0 = performance.now();
      try {
        const ctl = new AbortController();
        setTimeout(() => ctl.abort(), 6000);
        const r = await fetch('https://0.peerjs.com/peerjs/id?ts=' + Date.now(), { signal: ctl.signal, cache: 'no-store' });
        return line(r.ok, t('linkCheckPair'), r.ok ? Math.round(performance.now() - t0) + ' ms' : 'HTTP ' + r.status);
      } catch (e) { return line(false, t('linkCheckPair'), e.name === 'AbortError' ? 'timeout' : 'blocked'); }
    })();
    const stun = new Promise((ok) => {
      let pc, found = '';
      try { pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] }); } catch (e) { return ok(line(false, t('linkCheckStun'), 'no WebRTC')); }
      pc.createDataChannel('x');
      pc.onicecandidate = (e) => { if (e.candidate && / typ srflx /.test(e.candidate.candidate)) found = 'srflx'; };
      pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => {});
      setTimeout(() => { try { pc.close(); } catch (e) { /* ignore */ } ok(line(!!found, t('linkCheckStun'), found ? '' : 'blocked')); }, 4000);
    });
    const relays = OP.relay.probe(6000).then((rs) => rs.map((r) => line(r.ok, t('linkCheckRelay', { host: r.host }), r.ok ? r.ms + ' ms' : 'blocked')).join(''));
    const res = await Promise.all([pairing, stun, relays]);
    const live = L.room ? L.room.brokers.filter((b) => b.ready).map((b) => b.host).join(', ') : '';
    out.innerHTML = res.join('') + '<li class="meta"><small>' + t('linkVersion') + ' ' + VERSION + (L.role ? ' · ' + L.role + ' ' + L.code : '') + (live ? ' · ' + live : '') + '</small></li>';
    btn.disabled = false;
  }

  function wire() {
    const dlg = $('#linkDlg');
    $('#linkBtn').addEventListener('click', () => { render(); dlg.showModal(); });
    $('#linkShareBtn').addEventListener('click', share);
    const input = $('#linkCodeInput');
    input.addEventListener('input', () => { input.value = cleanCode(input.value); });
    $('#linkJoinForm').addEventListener('submit', (e) => { e.preventDefault(); if (cleanCode(input.value).length === 4) join(input.value); else input.focus(); });
    $('#linkStopBtn').addEventListener('click', stop);
    $('#linkCheckBtn').addEventListener('click', check);
    $('#linkSound').addEventListener('change', (e) => { OP.store.set(soundKey(), e.target.checked); applySound(); });
    $('#linkNewCode').addEventListener('click', () => { OP.store.set('linkCode', newCode()); share(); });
    OP.on('texts', render);
  }

  wire();
  OP.link = { share, join, stop, get state() { return L.state; }, get role() { return L.role; }, get code() { return L.code; } };

  // ?join=ABCD opens straight into a link; otherwise pick up where the last visit left off.
  const q = new URLSearchParams(location.search).get('join');
  if (q && cleanCode(q).length === 4) {
    history.replaceState(null, '', location.pathname + location.hash);
    join(q);
  } else if (S.linkRole === 'host') share();
  else if (S.linkRole === 'guest' && S.linkJoin) join(S.linkJoin);
  render();
})();
