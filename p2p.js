// Beam Direct — send files PC-to-PC with a code.
//
// How it works:
//  1. Both apps turn the code into a secret key and a meeting-room name.
//  2. They swap a tiny "here is how to reach me" note through a public message relays (ntfy servers).
//     The note is encrypted with the code, so the relays can't read or fake it.
//  3. Fast lane first: the two Beam apps connect straight to each other over TCP (encrypted
//     with a one-time key from the note) at full line speed. If that can't get through,
//     WebRTC punches a direct connection instead (tops out around 25 MB/s).
//     Either way, file data goes straight PC-to-PC, never through the relay.
//  4. The iPhone version is a website, and websites can't open the fast lane's raw connection. With a PC or
//     Android phone on the other side it gets the "web fast lane": the other Beam's Cloudflare link carries
//     pieces of the file, encrypted here with a one-time key from the note, so Cloudflare can't read them.
//     The direct connection sends a file from the front while the web fast lane works from the back.
window.P2P = (() => {
  const WEB = !!window.BeamWeb;      // true on the iPhone website
  const LANE_MIN = 8 * 1024 * 1024;  // smaller transfers don't need a second lane
  const LANE_PIECE = 4 * 1024 * 1024;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Independent public relays, all used at once: a code works as long as both PCs can reach one of them.
  // (Not ntfy.sh: it refuses messages sent from web pages, which is what Beam's window is.)
  const RELAYS = ['https://ntfy.envs.net', 'https://ntfy.adminforge.de', 'https://ntfy.hostux.net'];
  const ICE = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];
  const BATCH = 8 * 1024 * 1024;   // receiver writes to disk in 8 MB batches
  const WINDOW = 64 * 1024 * 1024; // sender stays at most 64 MB ahead of what's saved
  const enc = new TextEncoder(), dec = new TextDecoder();

  const normalize = (code) => String(code).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

  async function room(code) {
    code = normalize(code);
    const topic = 'beam-' + hex(await crypto.subtle.digest('SHA-256', enc.encode('beam-topic:' + code))).slice(0, 40);
    const base = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: enc.encode('beam-direct-v1'), iterations: 150000, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    return { topic, key };
  }
  const squeeze = async (u8, out) => new Uint8Array(await new Response(new Blob([u8]).stream()
    .pipeThrough(out ? new CompressionStream('deflate-raw') : new DecompressionStream('deflate-raw'))).arrayBuffer());
  const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

  async function seal(r, obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, r.key, await squeeze(enc.encode(JSON.stringify(obj)), true)));
    const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
    return 'b1:' + b64(out);
  }
  async function unseal(r, text) {
    try {
      if (!text || !text.startsWith('b1:')) return null;
      const u = unb64(text.slice(3));
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: u.slice(0, 12) }, r.key, u.slice(12));
      return JSON.parse(dec.decode(await squeeze(new Uint8Array(pt), false)));
    } catch { return null; } // wrong code / not for us
  }
  async function post(r, obj) {
    const body = await seal(r, obj);
    try {
      await Promise.any(RELAYS.map(async (relay) => {
        const res = await fetch(`${relay}/${r.topic}`, { method: 'POST', body, signal: AbortSignal.timeout(10000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      }));
    } catch { throw new Error('Could not reach the connection service. Check your internet.'); }
  }
  function listen(r, onMsg) {
    const seen = new Set(); // the same note arrives once per relay
    const open = new Map(); // relay -> EventSource
    let closed = false;
    const join = (relay) => {
      if (closed) return;
      const es = new EventSource(`${relay}/${r.topic}/sse?since=10s`);
      open.set(relay, es);
      es.onmessage = async (e) => {
        let j; try { j = JSON.parse(e.data); } catch { return; }
        if (j.event !== 'message' || seen.has(j.message)) return;
        seen.add(j.message);
        const m = await unseal(r, j.message);
        if (m && !closed) onMsg(m);
      };
      // short drops reconnect by themselves; after a refusal the browser gives up, so try again later
      es.onerror = () => { if (es.readyState === EventSource.CLOSED) setTimeout(() => join(relay), 15000); };
    };
    RELAYS.forEach(join);
    return { close() { closed = true; for (const es of open.values()) es.close(); } };
  }
  const gathered = (pc, ms = 5000) => new Promise((ok) => {
    if (pc.iceGatheringState === 'complete') return ok();
    const t = setTimeout(ok, ms);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); ok(); } });
  });
  const offerOf = (pc) => ({ type: pc.localDescription.type, sdp: pc.localDescription.sdp });

  // ======================= SENDER =======================
  const hosts = new Map(); // shareId -> { es, peers }
  const mine = new Set();  // our own outgoing connection ids (never answer ourselves)

  function host(share) {
    if (hosts.has(share.id) || !share.code) return;
    const h = { peers: new Set(), es: null, r: null, closed: false, fast: null, from: new Set() };
    hosts.set(share.id, h);
    // get the fast-lane key + addresses ready now (may open a router port), so answers go out quickly
    h.fast = WEB ? Promise.resolve(null) : fetch(`/api/fast/share/${share.id}`, { method: 'POST' }).then((r) => r.json()).then((f) => (f && f.addrs && f.addrs.length ? f : null)).catch(() => null);
    room(share.code).then((r) => {
      if (h.closed) return;
      h.r = r;
      h.es = listen(r, (m) => {
        if (m.t === 'offer' && m.from && !mine.has(m.from)) accept(share, h, m).catch((e) => console.warn('direct:', e));
        else if (WEB && m.t === 'lane-in' && h.from.has(m.from)) pushTo(share, h, m.lane).catch((e) => console.warn('web lane:', e));
      });
    });
  }
  function unhost(id) {
    const h = hosts.get(id); if (!h) return;
    h.closed = true; h.es?.close();
    for (const pc of h.peers) pc.close();
    hosts.delete(id);
  }
  const hosted = () => [...hosts.keys()];
  const peerCount = (id) => hosts.get(id)?.peers.size || 0;

  async function accept(share, h, m) {
    const pc = new RTCPeerConnection({ iceServers: ICE });
    h.peers.add(pc); h.from.add(m.from);
    const lane = m.web && !WEB && await canLane();
    const drop = () => { h.peers.delete(pc); pc.close(); };
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed' || pc.connectionState === 'closed') drop(); };
    pc.ondatachannel = (e) => { if (e.channel.label === 'ctl') serve(share, pc, e.channel, drop); };
    await pc.setRemoteDescription(m.sdp);
    await pc.setLocalDescription(await pc.createAnswer());
    await gathered(pc);
    const fast = await Promise.race([h.fast, new Promise((r) => setTimeout(() => r(null), 8000))]);
    await post(h.r, { t: 'answer', to: m.from, sdp: offerOf(pc), fast, web: WEB || undefined, lane: lane || undefined });
    if (lane) (async () => { // for big shares right away, otherwise only if the direct connection doesn't work
      if (share.size < LANE_MIN) for (let n = 0; n < 16 && pc.connectionState !== 'failed'; n++) { if (pc.connectionState === 'connected') return; await sleep(500); }
      const l = await openLane({ share: share.id });
      if (l && !h.closed) await post(h.r, { t: 'lane', to: m.from, lane: l });
    })().catch((e) => console.warn('web lane:', e));
    setTimeout(() => { if (pc.connectionState !== 'connected') drop(); }, 60000);
  }

  function serve(share, pc, ctl, drop) {
    const acked = {}, wake = {};
    ctl.onclose = drop;
    ctl.onmessage = async (e) => {
      const m = JSON.parse(e.data);
      if (m.t === 'hello') {
        const r = await fetch(`/s/${share.id}/info`);
        if (!r.ok) { ctl.send(JSON.stringify({ t: 'gone' })); return; }
        const info = await r.json();
        ctl.send(JSON.stringify({ t: 'manifest', name: info.name, files: info.files, size: info.size, expiresAt: info.expiresAt }));
      } else if (m.t === 'get') {
        sendFile(m.i, String(m.x)).catch((err) => console.warn('direct send:', err));
      } else if (m.t === 'ack') {
        acked[m.x] = m.n; wake[m.x]?.();
      }
    };
    async function sendFile(i, x) {
      const dc = pc.createDataChannel('f:' + x, { ordered: true });
      dc.binaryType = 'arraybuffer';
      await new Promise((ok, bad) => { dc.onopen = ok; dc.onerror = bad; });
      const max = Math.min(pc.sctp?.maxMessageSize || 65536, 256 * 1024);
      dc.bufferedAmountLowThreshold = 2 * 1024 * 1024;
      // read from our own Beam server, so it counts in the live stats and stops if the share is stopped
      const res = await fetch(`/s/${share.id}/f/${i}`);
      if (!res.ok) { ctl.send(JSON.stringify({ t: 'err', x, msg: 'File is no longer shared' })); dc.close(); return; }
      const reader = res.body.getReader();
      let sent = 0; acked[x] = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          for (let o = 0; o < value.length; o += max) {
            if (dc.bufferedAmount > 8 * 1024 * 1024) await new Promise((r) => { dc.onbufferedamountlow = r; });
            while (sent - acked[x] > WINDOW && dc.readyState === 'open') await new Promise((r) => { wake[x] = r; setTimeout(r, 1000); });
            if (dc.readyState !== 'open') throw new Error('closed');
            const part = value.subarray(o, o + max);
            dc.send(part); sent += part.length;
          }
        }
      } catch { reader.cancel().catch(() => {}); }
    }
  }

  // ======================= WEB FAST LANE =======================
  // PC / Android side: is there a Cloudflare link to use? Then open a lane on it.
  const canLane = () => fetch('/api/state').then((r) => r.json()).then((s) => !!s.tunnel?.lanes).catch(() => false);
  async function openLane(body) {
    try {
      const r = await fetch('/api/web/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!r.ok) return null;
      let l = await r.json(); const { id, k } = l;
      for (let n = 0; n < 150; n++) {
        if (l.url) return { u: l.url, id, k };
        if (l.state !== 'starting') return null;
        await sleep(2000);
        l = await (await fetch('/api/web/lane/' + id)).json();
      }
    } catch {}
    return null;
  }
  // iPhone side of a lane
  class Lane {
    constructor(l) {
      if (!/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(l.u) && !window.BeamAnyLane) throw new Error('bad lane');
      this.base = `${l.u}/w/${l.id}/`;
      this.key = crypto.subtle.importKey('raw', Uint8Array.from(l.k.match(/../g), (x) => parseInt(x, 16)), 'AES-GCM', false, ['encrypt', 'decrypt']);
    }
    async seal(data, aad) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, await this.key, data);
      const out = new Uint8Array(12 + ct.byteLength); out.set(iv); out.set(new Uint8Array(ct), 12);
      return out;
    }
    async open(buf, aad) {
      return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(buf, 0, 12), additionalData: enc.encode(aad) }, await this.key, new Uint8Array(buf, 12)));
    }
    async call(path, body, signal) {
      const r = await fetch(this.base + path, { method: body === undefined ? 'GET' : 'POST', body, signal, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.gone = r.status === 410; throw e; }
      return r;
    }
  }
  // iPhone sends: ask the other Beam which piece it wants next, and upload it
  async function pushTo(share, h, l) {
    const L = new Lane(l);
    const info = await (await fetch(`/s/${share.id}/info`)).json();
    let bad = 0;
    for (;;) {
      try { await L.call('info', await L.seal(enc.encode(JSON.stringify(info)), 'info')); break; }
      catch (e) { if (e.gone || h.closed || ++bad > 20) return; await sleep(1500); }
    }
    bad = 0;
    const worker = async () => {
      while (!h.closed && bad < 60) {
        try {
          const c = await (await L.call('next', '')).json();
          if (c.wait) { bad = 0; continue; }
          const data = await window.BeamWeb.piece(share.id, c.i, c.start, c.len);
          await L.call(`p/${c.g}/${c.start}`, await L.seal(data, `up|${c.g}|${c.i}|${c.start}`));
          bad = 0;
        } catch (e) { if (e.gone) return; bad++; await sleep(Math.min(5000, 500 * bad)); }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  }
  // iPhone receives: fetch pieces from the end of the file towards the front
  function pullTail(L, { i, size, sink, front }) {
    const ac = new AbortController(), t = { low: size, out: 0, bytes: 0, error: null, stop() { ac.abort(); } };
    const worker = async () => {
      while (!ac.signal.aborted && !t.error) {
        const end = t.low, start = Math.max(front(), end - LANE_PIECE);
        if (start >= end) { await sleep(150); continue; }
        t.low = start; t.out++;
        for (let n = 1; ; n++) {
          let data;
          try { data = await L.open(await (await L.call(`f/${i}/${start}/${end - start}`, undefined, ac.signal)).arrayBuffer(), `down|${i}|${start}`); }
          catch (e) {
            if (ac.signal.aborted) return;
            if (e.gone) { t.error = new Error('Your friend stopped sharing this.'); return; }
            await sleep(Math.min(8000, 700 * n)); continue;
          }
          try { await sink([data], start); } catch (e) { t.error = e; return; }
          break;
        }
        t.bytes += end - start; t.out--;
      }
    };
    for (let n = 0; n < 6; n++) worker();
    return t;
  }
  // PC / Android receives from an iPhone: our own Beam hands out the pieces and saves them; the page just watches
  function pushTail(l, { i, size, front, where }) {
    const t = { low: size, out: 0, bytes: 0, error: null, stop() { stopped = true; call('pull', { stop: true }).catch(() => {}); } };
    let stopped = false;
    const call = async (what, body) => {
      const r = await fetch(`/api/web/lane/${l.id}/${what}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const j = await r.json(); if (!r.ok) throw new Error(j.error); return j;
    };
    (async () => {
      try {
        await call('pull', { i, size, job: where.job, path: where.path });
        while (!stopped) { const s = await call('floor', { n: front() }); if (!stopped) Object.assign(t, s); await sleep(200); }
      } catch (e) { if (!stopped) t.error = e; }
    })();
    return t;
  }

  // ======================= RECEIVER =======================
  async function connect(code, onStatus = () => {}) {
    if (normalize(code).split('-').length < 3) throw new Error('That doesn’t look like a Beam code.');
    onStatus('Looking for your friend…');
    const r = await room(code);
    const from = crypto.randomUUID();
    mine.add(from);
    const pc = new RTCPeerConnection({ iceServers: ICE });
    const ctl = pc.createDataChannel('ctl', { ordered: true });
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    const BLOCKED = 'Couldn’t connect directly. One of your networks blocks direct connections — ask your friend for the link instead.';
    return new Promise((ok, bad) => {
      let es, timer, settled = false, fastP = null, lanes = null, sess = null, rtcDead = false;
      const fail = (msg) => { if (settled) return; settled = true; clearTimeout(timer); es?.close(); pc.close(); lanes?.close(); bad(new Error(msg)); };
      // whichever way works first wins; the fast lane is preferred when both do
      const win = (won) => {
        if (settled) { won.close(); return; }
        settled = true; clearTimeout(timer); if (!lanes) es?.close();
        if (won instanceof FastSession) pc.close();
        sess = won; ok(won);
      };
      const rtcFailed = async () => {
        if (settled || rtcDead) return;
        if (fastP && await fastP) return;
        if (!lanes) return fail(BLOCKED);
        rtcDead = true; lanes.start();
        onStatus('No direct connection — using the web fast lane. This can take a minute…');
        const l = await lanes.ready;
        if (!l) return fail(BLOCKED);
        try { const info = await lanes.info(); pc.close(); win(new Session(null, null, lanes, info)); } catch { fail(BLOCKED); }
      };
      const arm = (ms, msg) => { clearTimeout(timer); timer = setTimeout(() => fail(msg), ms); };
      arm(20000, 'No one answered. Check the code, and make sure your friend has Beam open.');
      let answered = false;
      es = listen(r, async (m) => {
        if (m.t === 'lane' && m.to === from && lanes?.give) { const g = lanes.give; lanes.give = null; es.close(); return g(m.lane); }
        if (m.t !== 'answer' || m.to !== from || answered) return;
        answered = true; // take the first answer only
        if (WEB && m.lane) lanes = webLanes(() => es.close());
        else if (!WEB && m.web && await canLane()) lanes = appLanes((lane) => post(r, { t: 'lane-in', from, lane }));
        if (!(WEB && lanes)) es.close();
        onStatus('Found them — connecting directly…');
        if (lanes) { arm(330000, BLOCKED); setTimeout(rtcFailed, 8000); } else arm(25000, BLOCKED);
        fastP = m.fast ? fastProbe(m.fast) : Promise.resolve(null);
        fastP.then((f) => { if (f) win(f); });
        try { await pc.setRemoteDescription(m.sdp); } catch { rtcFailed(); }
      });
      post(r, { t: 'offer', from, sdp: offerOf(pc), web: WEB || undefined }).catch((e) => fail(e.message));
      pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') rtcFailed(); };
      ctl.onopen = async () => { if (!(fastP && await fastP) && !rtcDead) win(new Session(pc, ctl, lanes)); };
    });
  }

  // Where the web fast lane comes from, seen from the receiving side.
  // ready: the lane, or null if there is none; tail(): start fetching one file from its end
  function webLanes(done) {
    const o = { start() {}, lane: null, close() { done(); o.give?.(null); } };
    o.ready = new Promise((ok) => { o.give = ok; setTimeout(() => { if (o.give) { o.give = null; done(); ok(null); } }, 320000); })
      .then((l) => { try { return l && (o.lane = new Lane(l)); } catch { return null; } });
    o.info = async () => { for (let n = 0; ; n++) try { return JSON.parse(dec.decode(await o.lane.open(await (await o.lane.call('info')).arrayBuffer(), 'info'))); } catch (e) { if (e.gone || n > 15) throw e; await sleep(1500); } };
    o.tail = (a) => pullTail(o.lane, a);
    return o;
  }
  function appLanes(send) {
    let go, closed = false;
    const o = { lane: null, start: () => go(true), close() { closed = true; go(false); if (o.lane) fetch('/api/web/lane/' + o.lane.id, { method: 'DELETE' }).catch(() => {}); } };
    const peer = async () => (await (await fetch('/api/web/lane/' + o.lane.id)).json()).info;
    o.ready = new Promise((ok) => { go = ok; }).then(async (yes) => {
      if (!yes || !(o.lane = await openLane({})) || closed) return null;
      await send(o.lane);
      for (let n = 0; n < 90 && !closed; n++) { if (await peer()) return o.lane; await sleep(700); } // until the iPhone shows up on it
      return null;
    }).catch(() => null);
    o.info = peer;
    o.tail = (a) => pushTail(o.lane, a);
    return o;
  }

  class Session {
    constructor(pc, ctl, lanes = null, info = null) {
      this.pc = pc; this.ctl = ctl; this.x = 0; this.waiting = {}; this.errs = {};
      this.closed = false; this.lanes = lanes; this.fast = !!info; this.gone = !pc;
      lanes?.ready.then((l) => { if (l) { this.fast = true; this.onlane?.(); } else { this.lanes = null; if (this.gone) closed(); } });
      const closed = () => { this.gone = true; if (!this.closed && !this.lanes) { this.closed = true; this.onclose?.(); } };
      if (!pc) { this.manifest = Promise.resolve(info); return; }
      ctl.onclose = closed;
      pc.onconnectionstatechange = () => { if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) closed(); };
      this.manifest = new Promise((ok, bad) => {
        ctl.onmessage = (e) => {
          const m = JSON.parse(e.data);
          if (m.t === 'manifest') { if (m.size >= LANE_MIN) lanes?.start(); ok(m); }
          else if (m.t === 'gone') bad(new Error('Your friend stopped sharing this.'));
          else if (m.t === 'err') this.errs[m.x]?.(new Error(m.msg));
        };
      });
      pc.ondatachannel = (e) => { const x = e.channel.label.slice(2); this.waiting[x] ? this.waiting[x](e.channel) : e.channel.close(); };
      ctl.send(JSON.stringify({ t: 'hello' }));
    }
    // Download file i. sink(parts, offset) saves a batch; onProgress(bytesReceived).
    // With a web fast lane, the two ways work towards each other until they meet.
    receive(i, size, sink, onProgress, where) {
      if (!this.lanes || size < LANE_MIN && !this.gone || size === 0) return this.direct(i, size, sink, onProgress);
      const f = { got: 0, saved: 0, live: !this.gone };
      let tail = null, none = false, over = false, last = -1, since = Date.now();
      return new Promise((ok, bad) => {
        const end = (e) => { if (over) return; over = true; clearInterval(timer); tail?.stop(); f.stop?.(); e ? bad(e) : ok(); };
        this.cancel = () => end(new Error('cancelled'));
        const front = () => (f.live ? f.got : f.saved);
        if (f.live) this.direct(i, size, sink, (n) => { f.got = n; }, f).then(() => end(), (e) => { if (e.disk) end(e); f.live = false; });
        this.lanes.ready.then((l) => { if (!l) none = true; else if (!over) tail = this.lanes.tail({ i, size, sink, front, where }); });
        const timer = setInterval(() => {
          const n = Math.min(size, front() + (tail?.bytes || 0));
          onProgress?.(n);
          if (tail && f.live && f.got >= tail.low) f.flush?.();
          if (tail && f.saved >= tail.low && !tail.out) return end();
          if (tail?.error && !f.live) return end(new Error(tail.error.message || tail.error));
          if (n !== last || !tail && !none) { last = n; since = Date.now(); }
          else if (Date.now() - since > (none ? 3000 : 150000) && !(f.live && none)) end(new Error('Connection lost'));
        }, 200);
      });
    }
    // f (optional) lets receive() above see how far this got, and stop it early
    direct(i, size, sink, onProgress, f) {
      if (size === 0) return sink([], 0);
      const x = String(++this.x);
      return new Promise((ok, bad) => {
        let done = false;
        const finish = (err) => { if (done) return; done = true; delete this.waiting[x]; delete this.errs[x]; err ? bad(err) : ok(); };
        this.errs[x] = finish;
        if (f) f.stop = () => finish(new Error('stopped'));
        this.waiting[x] = (dc) => {
          dc.binaryType = 'arraybuffer';
          this.cancel = () => { dc.close(); finish(new Error('cancelled')); };
          let got = 0, queued = 0, saved = 0, parts = [], partsLen = 0, chain = Promise.resolve();
          const flush = () => {
            const batch = parts, len = partsLen, off = queued;
            parts = []; partsLen = 0; queued += len;
            chain = chain.then(() => sink(batch, off)).then(() => {
              saved += len; if (f) f.saved = saved;
              if (this.ctl.readyState === 'open') this.ctl.send(JSON.stringify({ t: 'ack', x, n: saved }));
            });
            chain.catch((err) => { err.disk = true; dc.close(); finish(err); });
          };
          if (f) { f.flush = () => { if (partsLen) flush(); }; f.stop = () => { finish(new Error('stopped')); dc.close(); }; }
          dc.onmessage = (e) => {
            if (done) return;
            const c = new Uint8Array(e.data);
            got += c.length; parts.push(c); partsLen += c.length;
            onProgress?.(got);
            if (partsLen >= BATCH || got >= size) flush();
            if (got >= size) chain.then(() => { dc.close(); finish(); }, () => {});
          };
          dc.onclose = () => { if (got < size) finish(new Error('Connection lost')); };
        };
        this.ctl.send(JSON.stringify({ t: 'get', i, x }));
      });
    }
    close() { this.closed = true; this.pc?.close(); this.lanes?.close(); }
  }

  // ---- fast lane (receiver): our own Beam downloads straight to disk; the page just watches ----
  async function fastProbe(fast) {
    try {
      const r = await fetch('/api/fast/probe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fast) });
      if (!r.ok) return null;
      const j = await r.json();
      return new FastSession(j.link, j.manifest);
    } catch { return null; }
  }
  class FastSession {
    constructor(link, info) {
      this.link = link; this.fast = true; this.closed = false;
      this.manifest = Promise.resolve({ t: 'manifest', name: info.name, files: info.files, size: info.size, expiresAt: info.expiresAt });
    }
    // where = { job, path }: the receive folder job and file path; Beam writes the file itself
    async receive(i, size, sink, onProgress, where) {
      const r = await fetch('/api/fast/get', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ link: this.link, i, job: where.job }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Download failed');
      this.cancel = () => fetch(`/api/fast/dl/${j.dl}`, { method: 'DELETE' });
      for (;;) {
        await new Promise((ok) => setTimeout(ok, 200));
        const st = await (await fetch(`/api/fast/dl/${j.dl}`)).json();
        onProgress?.(st.got);
        if (st.error) {
          if (/connection/i.test(st.error) && !this.closed) { this.closed = true; this.onclose?.(); }
          throw new Error(st.error);
        }
        if (st.done) return;
      }
    }
    close() { this.closed = true; fetch(`/api/fast/close/${this.link}`, { method: 'POST' }).catch(() => {}); }
  }

  return { host, unhost, hosted, peerCount, connect, normalize };
})();
