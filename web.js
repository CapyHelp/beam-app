// Runs last: what is different when Beam is a website on an iPhone.
(() => {
  const home = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  document.title = 'Beam';

  // picked files are read straight from the iPhone while sending; nothing is copied first
  window.putFile = async (id, item, order, onProgress) => { BeamWeb.add(id, item, order); onProgress(item.file.size); };
  window.copyText = async (text, msg = 'Copied') => { try { await navigator.clipboard.writeText(text); toast(msg); } catch {} };
  window.updateDoneHint = () => { const h = $('#doneHint'); h.hidden = false; h.querySelector('span').textContent = 'Keep Beam open on the screen until your friend has it. If you close it, sharing stops.'; };
  const label = [...$('#v-new').querySelectorAll('.lbl')]; label[0].textContent = 'Name'; label[1].textContent = 'Code lasts for';
  $('#v-links h1').textContent = 'Active'; $('#lempty h3').textContent = 'Nothing shared right now'; $('#lempty p').textContent = 'Codes you create show up here.';
  $('#another').nextElementSibling.textContent = 'View active';
  $('#another').parentElement.previousElementSibling.onclick = async () => {
    const t = `Beam code: ${$('#doneCode').textContent}`;
    try { await navigator.share({ text: t }); } catch (e) { if (e.name !== 'AbortError') copyText($('#doneCode').textContent, 'Code copied'); }
  };

  // ---------- picking files ----------
  // Safari converts videos picked from Photos before the page gets them, and shows little while it does.
  if (ios) {
    const pick = $('#fileIn'), notes = ['#s-empty', '#s-compose'].map((q) => { const n = document.createElement('div'); n.className = 'tip pick'; $(q).querySelector('.vh').after(n); return n; });
    const how = 'Sending videos? After the blue tick, <b>wait</b>: the iPhone prepares them first. Quicker: in Photos tap Share, “Save to Files”, then pick them here with <b>Choose Files</b>.';
    const show = (html, cls = '') => notes.forEach((n) => { n.innerHTML = `<span>${html}</span>`; n.className = 'tip pick ' + cls; });
    show(how);
    pick.addEventListener('click', () => show(`<b>Waiting for your iPhone to hand over the files…</b><br>${how}`, 'busy'));
    pick.addEventListener('change', () => { show(how); notes[1].hidden = true; });
    pick.addEventListener('cancel', () => { notes[1].hidden = false; show(`<b>No files were added.</b> If you did pick some, the iPhone couldn’t prepare them. It may be low on storage, or they’re still in iCloud.<br><br>${how}`, 'bad'); });
    notes[1].hidden = true;
  }

  // ---------- saving received files ----------
  // An iPhone only lets a website save after a tap, through the Share menu ("Save to Files", "Save Image")
  const saveBtn = $('#rOpen'); saveBtn.lastChild.textContent = 'Save to iPhone'; saveBtn.classList.add('primary');
  let got = null; // { key, files } prepared before the tap, because the Share menu won't open after a long wait
  const have = () => (rx.man ? rx.man.files.map((_, i) => i).filter((i) => rx.got[i]) : []);
  const prepare = async (list) => Promise.all(list.map((i) => BeamWeb.file(rx.job, rx.man.files[i].path)));
  setInterval(async () => {
    const list = have(), key = `${rx.job}:${list}`;
    if (rx.busy || !list.length || got?.key === key) return;
    got = { key, files: null }; const mine = got;
    try { mine.files = await prepare(list); mine.index = list; } catch { if (got === mine) got = null; }
  }, 300);
  async function save(files) {
    if (navigator.canShare?.({ files })) {
      try { await navigator.share({ files }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    for (const f of files) { // no Share menu: ordinary download
      const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  saveBtn.onclick = () => (got?.files ? save(got.files) : toast('One moment…'));
  $('#rList').addEventListener('click', (e) => {
    const row = e.target.closest('.rf'), i = row && Number(row.id.slice(2)), n = got?.files && got.index.indexOf(i);
    if (row && rx.got[i] && n >= 0) save([got.files[n]]);
  });
  new MutationObserver(() => {
    if (!$('#rSave').textContent.startsWith('Saved to')) return;
    $('#rSave').textContent = have().length > 1 ? 'Now tap Save to iPhone, or tap one file to save just that one.' : 'Now tap Save to iPhone.';
    document.querySelectorAll('.rf .rfs span').forEach((s) => { if (s.textContent === 'Saved') s.textContent = 'Received'; });
  }).observe($('#rSave'), { childList: true });
  const close = $('#rClose').onclick;
  $('#rClose').onclick = () => { got = null; rx.got = {}; close(); };

  // ---------- stay awake, and come back after a pause ----------
  let lock = null;
  setInterval(async () => {
    const want = document.visibilityState === 'visible' && (BeamWeb.waiting() || rx.busy || rx.sess);
    if (want && !lock) { try { lock = await navigator.wakeLock.request('screen'); lock.onrelease = () => { lock = null; }; } catch {} }
    else if (!want && lock) lock.release();
  }, 2000);
  let left = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { left = Date.now(); return; }
    if (left && Date.now() - left > 5000) { P2P.hosted().forEach((i) => { if (!P2P.peerCount(i)) P2P.unhost(i); }); refresh(); } // the iPhone cut the connection: rejoin
  });

  // ---------- how to install ----------
  if (ios && !home) {
    const b = document.createElement('div'); b.className = 'tip';
    b.innerHTML = `<b>Put Beam on your home screen</b><span>Tap Share <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V3M8 7l4-4 4 4"/><path d="M7 11H5v10h14V11h-2"/></svg> then “Add to Home Screen”.</span>`;
    $('#s-empty').appendChild(b);
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
})();
