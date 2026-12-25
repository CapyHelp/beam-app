// Beam as a website (the iPhone version). Loaded before Beam's own scripts.
// On the PC and Android a small server does the work behind /api and /s. Here this file answers those calls inside
// the page instead, so the same screens and transfer code run unchanged. Nothing is ever sent to the website.
(() => {
  const WORDS = 'apple arrow atlas autumn bacon badge bamboo banjo basil beach beacon berry bison blaze bloom bolt bonus brave breeze brick bridge bronze bubble cabin cactus camel candy canyon cargo carpet castle cedar chalk cherry chess chili cider cloud clover cobalt coconut comet coral cosmic cotton crane crater crisp crown crystal cubic dagger daisy delta desert diesel dingo dolphin donut dragon dream drift eagle echo ember emerald falcon fern fiesta flame flint forest fossil fox frost galaxy garden gecko ginger glacier glow goblin golden granite grape gravity harbor hazel hero honey hornet husky igloo indigo iron island ivory jade jaguar jazz jelly jungle kayak kettle kiwi koala lagoon lantern laser lava lemon lime lion lotus lunar magic mango maple marble meadow meteor mint mocha moose mosaic nebula neon ninja noble nova oak oasis ocean olive omega onyx orbit otter panda panther papaya parrot peach pearl pepper pilot pine pixel planet plasma plum polar poppy prism puma quartz quest radar rain raven reef rhino river robin rocket ruby saber saga salmon sapphire saturn shadow shark silver sky slate snow solar sonic spark sphinx spice spruce squid star storm sugar summit sunny tango thunder tiger timber titan topaz tornado tulip tundra turbo turtle umber unicorn valley velvet venom viking violet volcano walnut wave whale willow wizard wolf yeti zebra zen zephyr'.split(' ');
  const shares = new Map(), jobs = new Map(); // id -> share, id -> { name, files: Map(path -> sink) }
  const rnd = (n) => { const u = new Uint32Array(1), top = Math.floor(2 ** 32 / n) * n; do crypto.getRandomValues(u); while (u[0] >= top); return u[0] % n; };
  const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const word = () => WORDS[rnd(WORDS.length)];
  const clean = (p) => String(p || '').split(/[\\/]+/).filter((x) => x && x !== '.' && x !== '..').join('/') || 'file';
  const info = (s) => ({ name: s.name, now: Date.now(), expiresAt: s.expiresAt, zip: false, size: s.files.reduce((a, f) => a + f.size, 0), files: s.files.map((f) => ({ path: f.path, size: f.size, text: f.text })) });
  const summary = (s) => ({ id: s.id, code: s.code, name: s.name, status: s.status, createdAt: s.createdAt, expiresAt: s.expiresAt, files: s.files.length, size: info(s).size, downloads: s.downloads, bytesServed: s.served, active: s.active });
  const live = (id) => { const s = shares.get(id); return s && s.status === 'ready' && !(s.expiresAt && Date.now() >= s.expiresAt) ? s : null; };
  setInterval(() => { for (const s of shares.values()) if (s.status === 'ready' && !live(s.id)) shares.delete(s.id); }, 3000);

  // ---------- received files ----------
  // Written to the browser's private storage, so big files don't have to fit in memory; memory is the fallback.
  let worker = null, calls = new Map(), callId = 0, ready = null;
  const ask = (msg, move) => new Promise((ok, bad) => { const id = ++callId; calls.set(id, { ok, bad }); worker.postMessage({ ...msg, id }, move || []); });
  const storage = () => ready ||= (async () => {
    try {
      worker = new Worker('./store.js');
      worker.onmessage = ({ data }) => { const c = calls.get(data.id); calls.delete(data.id); data.err ? c.bad(new Error(data.err)) : c.ok(); };
      worker.onerror = () => { for (const c of calls.values()) c.bad(new Error('storage')); calls.clear(); };
      await Promise.race([ask({ op: 'start' }), new Promise((_, bad) => setTimeout(() => bad(new Error('slow')), 5000))]);
      return true;
    } catch { worker?.terminate(); worker = null; return false; }
  })();
  const TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', pdf: 'application/pdf', txt: 'text/plain', zip: 'application/zip' };
  async function write(job, path, off, blob) {
    let f = job.files.get(path);
    if (!f) job.files.set(path, f = { key: hex(8), parts: [] }); // at once: pieces arrive several at a time
    f.disk = await storage();
    if (!f.disk) { if (blob.size) f.parts.push({ off, blob }); return; }
    const buf = await blob.arrayBuffer();
    await ask({ op: 'write', key: f.key, off, buf }, [buf]);
  }
  async function file(jobId, path) {
    path = clean(path);
    const f = jobs.get(jobId)?.files.get(path); if (!f) throw new Error('Not received yet');
    const name = path.split('/').pop(), type = TYPES[name.split('.').pop().toLowerCase()] || 'application/octet-stream';
    if (f.file) return f.file;
    if (f.disk) {
      await ask({ op: 'close', key: f.key });
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('beam-received');
      return (f.file = new File([await (await dir.getFileHandle(f.key)).getFile()], name, { type }));
    }
    let at = 0; const out = []; // the two lanes may overlap a little where they met
    for (const p of f.parts.sort((a, b) => a.off - b.off)) { const end = p.off + p.blob.size; if (end > at) { out.push(p.blob.slice(at - p.off)); at = end; } }
    return (f.file = new File(out, name, { type }));
  }

  // ---------- the calls ----------
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
  const no = (msg, status = 404) => json({ error: msg }, status);
  async function answer(url, o) {
    const u = new URL(url, 'http://x'), p = u.pathname.split('/').slice(1), m = o.method || 'GET', q = u.searchParams;
    const body = () => (o.body ? JSON.parse(o.body) : {});
    if (p[0] === 's') {
      const s = live(p[1]); if (!s) return no('gone');
      if (p[2] === 'info') return json(info(s));
      const f = p[2] === 'f' && s.files[Number(p[3])]; return f ? new Response(stream(s, f)) : no('File not found');
    }
    if (p[1] === 'state') return json({ now: Date.now(), port: 0, shares: [...shares.values()].filter((s) => s.status === 'ready').sort((a, b) => b.createdAt - a.createdAt).map(summary), lan: [],
      tunnel: { state: 'off', url: null, error: null, installed: false, lanes: false, platformAuto: false, install: { state: 'idle', got: 0, total: 0, error: null } } });
    if (p[1] === 'inbox') return json({ items: [] });
    if (p[1] === 'shares' && m === 'POST' && !p[2]) {
      const b = body(), id = hex(9);
      shares.set(id, { id, code: `${word()}-${word()}-${word()}-${10 + rnd(90)}`, name: String(b.name || '').trim().slice(0, 120) || 'Shared files', status: 'uploading', ttl: Number(b.ttl) || 0, createdAt: Date.now(), expiresAt: null, files: [], downloads: 0, served: 0, active: 0 });
      return json({ id });
    }
    if (p[1] === 'shares') {
      const s = shares.get(p[2]); if (!s) return no('Share not found');
      if (m === 'DELETE') { shares.delete(s.id); return json({ ok: true }); }
      if (p[3] === 'finalize') {
        s.files.sort((a, b) => a.order - b.order); s.status = 'ready'; s.createdAt = Date.now(); s.expiresAt = s.ttl > 0 ? s.createdAt + s.ttl * 1000 : null;
        return json(summary(s));
      }
      if (p[3] === 'extend') { const b = body(); if (b.forever) s.expiresAt = null; else if (b.add > 0) s.expiresAt = (s.expiresAt ?? Date.now()) + b.add * 1000; return json(summary(s)); }
    }
    if (p[1] === 'recv' && m === 'POST' && !p[2]) { const id = hex(8); jobs.set(id, { files: new Map() }); return json({ job: id, dir: 'this iPhone' }); }
    if (p[1] === 'recv' && m === 'PUT') {
      const j = jobs.get(p[2]); if (!j) return no('Unknown transfer');
      try { await write(j, clean(q.get('path')), Number(q.get('offset')) || 0, o.body); return json({ ok: true }); } catch { return no('Could not save file', 500); }
    }
    return no('Not found');
  }
  // read a picked file bit by bit, counting what goes out
  function stream(s, f) {
    let at = 0; s.active++; if (f.size === 0) s.downloads++;
    const end = () => { if (s) { s.active--; s = null; } };
    return new ReadableStream({
      async pull(c) {
        if (at >= f.size) { end(); return c.close(); }
        if (!s || !live(s.id)) { end(); return c.error(new Error('stopped')); }
        const b = new Uint8Array(await f.file.slice(at, at + 1048576).arrayBuffer());
        if (at === 0 && s) s.downloads++;
        at += b.length; if (s) s.served += b.length; c.enqueue(b);
      },
      cancel: end,
    }, { highWaterMark: 1 });
  }
  const real = window.fetch.bind(window);
  window.fetch = (url, o = {}) => (typeof url === 'string' && /^\/(api|s)\//.test(url) ? answer(url, o) : real(url, o));

  window.BeamWeb = {
    file,
    add(id, item, order) { const s = shares.get(id); if (!s) throw new Error('cancelled'); s.files.push({ path: clean(item.path), size: item.file.size, text: !!item.text, order, file: item.file }); },
    async piece(id, i, start, len) { // for the web fast lane
      const s = live(id), f = s?.files[i]; if (!f) throw new Error('stopped');
      const b = await f.file.slice(start, start + len).arrayBuffer(); s.served += b.byteLength; if (start === 0) s.downloads++; return b;
    },
    waiting: () => shares.size > 0,
  };
})();
