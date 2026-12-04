/* Fallback route for linked screens. When two devices can't reach each other directly
 * (common on home Wi-Fi), their messages go through free public MQTT brokers instead.
 * Everything is encrypted (AES-GCM) with a key made from the link code, and the topic
 * name comes from the same key, so the brokers and anyone listening see only noise.
 * Contains a tiny MQTT 3.1.1 client over WebSocket (QoS 0 only). */
(function () {
  'use strict';
  const OP = window.OP;
  // Several brokers at once: the devices meet on whichever both can reach. shiftr.io
  // uses the normal HTTPS port (443), which gets through networks that block the others.
  const BROKERS = [
    { url: 'wss://public.cloud.shiftr.io/mqtt', user: 'public', pass: 'public' },
    { url: 'wss://broker.emqx.io:8084/mqtt' },
    { url: 'wss://broker.hivemq.com:8884/mqtt' },
    { url: 'wss://test.mosquitto.org:8081/mqtt' },
  ];
  const enc = new TextEncoder(), dec = new TextDecoder();

  /* ---------- MQTT packets ---------- */
  const u16 = (n) => new Uint8Array([n >> 8, n & 255]);
  function mstr(s) { const e = enc.encode(s); const o = new Uint8Array(e.length + 2); o.set(u16(e.length)); o.set(e, 2); return o; }
  function packet(type, chunks) {
    const len = chunks.reduce((n, c) => n + c.length, 0);
    const head = [type];
    let n = len;
    do { let d = n % 128; n = Math.floor(n / 128); if (n) d |= 128; head.push(d); } while (n);
    const out = new Uint8Array(head.length + len);
    out.set(head, 0);
    let o = head.length;
    chunks.forEach((c) => { out.set(c, o); o += c.length; });
    return out;
  }
  function concat(a, b) { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; }
  const randHex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) => x.toString(16).padStart(2, '0')).join('');

  /** One broker connection subscribed to topic; reconnects by itself until closed. */
  function connectPacket(cfg) {
    const flags = 2 | (cfg.user ? 0x80 : 0) | (cfg.pass ? 0x40 : 0); // clean session, login
    const parts = [mstr('MQTT'), new Uint8Array([4, flags, 0, 60]), mstr('openpiano-' + randHex(6))];
    if (cfg.user) parts.push(mstr(cfg.user));
    if (cfg.pass) parts.push(mstr(cfg.pass));
    return packet(0x10, parts);
  }

  function broker(cfg, topic, onPayload, onChange) {
    const url = cfg.url;
    const b = { url, host: new URL(url).hostname, ready: false, closed: false };
    let ws = null, buf = new Uint8Array(0), ping = 0, again = 0;
    function connect() {
      if (b.closed) return;
      try { ws = new WebSocket(url, 'mqtt'); } catch (e) { return later(); }
      const me = ws;
      ws.binaryType = 'arraybuffer';
      buf = new Uint8Array(0);
      ws.onopen = () => me.send(connectPacket(cfg));
      ws.onmessage = (e) => { if (ws === me) { buf = concat(buf, new Uint8Array(e.data)); parse(); } };
      ws.onclose = ws.onerror = () => {
        if (ws !== me) return;
        ws = null;
        clearInterval(ping);
        if (b.ready) { b.ready = false; onChange(); }
        later();
      };
    }
    function later() { clearTimeout(again); if (!b.closed) again = setTimeout(connect, 5000); }
    function parse() {
      while (buf.length >= 2) {
        let mul = 1, len = 0, i = 1, d;
        do { if (i >= buf.length) return; d = buf[i++]; len += (d & 127) * mul; mul *= 128; } while (d & 128);
        if (buf.length < i + len) return;
        const type = buf[0] & 0xf0, body = buf.slice(i, i + len);
        buf = buf.slice(i + len);
        if (type === 0x20) { // CONNACK
          if (body[1] !== 0) { ws.close(); return; }
          ws.send(packet(0x82, [u16(1), mstr(topic), new Uint8Array([0])])); // SUBSCRIBE, QoS 0
        } else if (type === 0x90) { // SUBACK
          b.ready = true;
          clearInterval(ping);
          ping = setInterval(() => { if (ws && ws.readyState === 1) ws.send(new Uint8Array([0xc0, 0])); }, 25000);
          onChange();
        } else if (type === 0x30) { // PUBLISH (QoS 0: no packet id)
          const tl = (body[0] << 8) | body[1];
          onPayload(body.subarray(2 + tl), b);
        }
      }
    }
    b.publish = (bytes) => { if (b.ready && ws && ws.readyState === 1) ws.send(packet(0x30, [mstr(topic), bytes])); };
    b.close = () => {
      b.closed = true;
      clearTimeout(again);
      clearInterval(ping);
      if (ws) { try { ws.send(new Uint8Array([0xe0, 0])); ws.close(); } catch (e) { /* ignore */ } }
      ws = null;
      b.ready = false;
    };
    connect();
    return b;
  }

  /* ---------- encryption ---------- */
  async function derive(code) {
    const base = await crypto.subtle.importKey('raw', enc.encode('openpiano-link:' + code), 'PBKDF2', false, ['deriveBits']);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: enc.encode('openpiano-relay-v1'), iterations: 150000, hash: 'SHA-256' }, base, 384));
    const key = await crypto.subtle.importKey('raw', bits.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']);
    const topic = 'openpiano/v1/' + Array.from(bits.slice(32, 48), (x) => x.toString(16).padStart(2, '0')).join('');
    return { key, topic };
  }

  /**
   * Open the room for a link code on every broker. onMessage(msg, broker) gets each
   * decrypted message in order; onChange() when a broker connects or drops.
   * Returns { send(msg, broker?), ready(), whenReady(ms), brokers, close() }.
   */
  async function room(code, onMessage, onChange) {
    const { key, topic } = await derive(code);
    let inQ = Promise.resolve(), outQ = Promise.resolve(), closed = false;
    const open = (payload, b) => {
      inQ = inQ.then(async () => {
        if (closed || payload.length < 13) return;
        try {
          const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: payload.subarray(0, 12) }, key, payload.subarray(12));
          onMessage(JSON.parse(dec.decode(plain)), b);
        } catch (e) { /* not ours, or damaged */ }
      });
    };
    const brokers = BROKERS.map((cfg) => broker(cfg, topic, open, () => onChange && onChange()));
    const R = {
      brokers,
      ready: () => brokers.some((b) => b.ready),
      /** Encrypt and send to one broker, or to every connected one. Keeps the order. */
      send(msg, b) {
        outQ = outQ.then(async () => {
          if (closed) return;
          const iv = crypto.getRandomValues(new Uint8Array(12));
          const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(msg))));
          const bytes = concat(iv, ct);
          (b ? [b] : brokers).forEach((x) => x.publish(bytes));
        }).catch(() => {});
      },
      whenReady(ms) {
        if (R.ready()) return Promise.resolve(true);
        return new Promise((ok) => {
          const t0 = Date.now();
          const iv = setInterval(() => { if (R.ready() || closed || Date.now() - t0 > ms) { clearInterval(iv); ok(R.ready()); } }, 100);
        });
      },
      close() { closed = true; brokers.forEach((b) => b.close()); },
    };
    return R;
  }

  /** Can this network reach each broker? Resolves [{ host, ok, ms }]. */
  function probe(ms) {
    return Promise.all(BROKERS.map((cfg) => new Promise((ok) => {
      const host = new URL(cfg.url).hostname, t0 = performance.now();
      let ws, done = false;
      const end = (good) => { if (done) return; done = true; try { ws && ws.close(); } catch (e) { /* ignore */ } ok({ host, ok: good, ms: Math.round(performance.now() - t0) }); };
      try { ws = new WebSocket(cfg.url, 'mqtt'); } catch (e) { return end(false); }
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => ws.send(connectPacket(cfg));
      ws.onmessage = (e) => { const d = new Uint8Array(e.data); end(d[0] === 0x20 && d[3] === 0); };
      ws.onerror = ws.onclose = () => end(false);
      setTimeout(() => end(false), ms || 6000);
    })));
  }

  OP.relay = { room, randHex, probe };
})();
