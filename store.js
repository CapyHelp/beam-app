// Saves received files piece by piece in the browser's private storage (runs beside the page).
let dir, open = new Map(), chain = Promise.resolve();
const ops = {
  async start() {
    const root = await navigator.storage.getDirectory();
    dir = await root.getDirectoryHandle('beam-received', { create: true });
    const old = []; for await (const n of dir.keys()) old.push(n);
    for (const n of old) await dir.removeEntry(n).catch(() => {}); // left over from an earlier visit; a file still in use stays
    const h = await (await dir.getFileHandle('test', { create: true })).createSyncAccessHandle(); h.close(); // old iPhones can't do this
  },
  async write({ key, off, buf }) {
    let h = open.get(key);
    if (!h) open.set(key, h = await (await dir.getFileHandle(key, { create: true })).createSyncAccessHandle());
    const u = new Uint8Array(buf);
    for (let n = 0; n < u.length;) { const k = h.write(u.subarray(n), { at: off + n }); if (!k) throw new Error('full'); n += k; }
  },
  async close({ key }) { const h = open.get(key); if (h) { h.flush(); h.close(); open.delete(key); } },
};
onmessage = ({ data }) => { chain = chain.then(() => ops[data.op](data)).then(() => postMessage({ id: data.id }), (e) => postMessage({ id: data.id, err: e.message || 'storage' })); };
