// Phone layer: runs after app.html's own script and adapts it. The PC version never loads this.
(() => {
  const native = window.BeamApp;
  document.querySelector('.hero-drop h2').textContent = 'Send photos, videos or any file';
  document.querySelector('[data-view="new"]').lastChild.textContent = 'Send';
  document.querySelector('[data-view="links"]').childNodes.forEach((n) => { if (n.nodeType === 3 && n.textContent.trim()) n.textContent = 'Active'; });
  document.querySelectorAll('.hero-drop [data-act="text"]').forEach((b) => (b.textContent = 'Text'));
  $('#v-links').appendChild($('#net'));
  $('#codeIn').setAttribute('autocapitalize', 'none');
  $('#create').textContent = 'Create code';

  // copying and the phone's own Share menu
  if (native) window.copyText = (t, msg = 'Link copied') => { native.copy(t); toast(msg); };
  const send = (code, url) => {
    const t = isPublic() ? `${url}\nBeam code: ${code}` : `Beam code: ${code}`;
    if (native) native.share(t); else copyText(t, 'Copied');
  };

  // finished screen: the code comes first, because it works from anywhere
  const link = document.querySelector('#s-done .bigl'), or = document.querySelector('#s-done .orline'), code = $('#doneCode');
  link.before(code); link.before(or);
  or.firstElementChild.textContent = 'or use the link';
  const sh = document.createElement('button');
  sh.className = 'btn primary lg'; sh.style.cssText = 'width:100%;margin:8px 0 4px'; sh.textContent = 'Send the code';
  sh.onclick = () => send(code.textContent, $('#doneLink').value);
  code.after(sh);
  $('#doneCopy').classList.remove('primary');
  window.showDone = (s) => {
    st.lastId = s.id;
    const url = shareUrl(s.id);
    $('#doneLink').value = url; $('#doneOpen').href = url; code.textContent = s.code;
    $('#doneTitle').textContent = `“${s.name}” is ready`;
    $('#doneSub').textContent = `${s.files} file${s.files === 1 ? '' : 's'} · ${fmtBytes(s.size)} · ${s.expiresAt ? 'expires in ' + fmtDur(s.expiresAt - Date.now()) : 'stays up until you stop it'}. Keep Beam running until your friend has it.`;
    updateDoneHint(); stage('done');
    copyText(s.code, 'Code copied');
  };
  // without Wi-Fi there is no link anyone could open, only the code
  const lan = () => document.documentElement.classList.toggle('nolan', !isPublic() && !st.server?.lan?.length);
  setInterval(lan, 1000);

  // files shared to Beam from another app: the phone copies them itself, the page only watches
  const seen = new Set();
  window.beamInbox = async () => {
    const { items } = await api('GET', '/api/inbox');
    const fresh = items.filter((i) => !seen.has(i.id));
    if (!fresh.length) return;
    if (st.up) { toast('Wait for the current one to finish'); setTimeout(beamInbox, 3000); return; }
    fresh.forEach((i) => seen.add(i.id));
    const taken = new Set(st.items.map((i) => i.path));
    addItems(fresh.map((i) => {
      let path = i.name, n = 2;
      while (taken.has(path)) path = i.name.replace(/(\.[^.]+)?$/, (e) => ` (${n++})${e}`);
      taken.add(path);
      return { file: { size: i.size }, inbox: i.id, path, text: i.text };
    }));
  };
  const put = window.putFile;
  window.putFile = async (id, item, order, onProgress) => {
    if (!item.inbox) return put(id, item, order, onProgress);
    const t = setInterval(async () => {
      const r = await api('GET', '/api/inbox').catch(() => null);
      const i = r?.items.find((x) => x.id === item.inbox); if (i) onProgress(i.copied);
    }, 400);
    const x = { abort: () => { if (st.up?.id) api('DELETE', `/api/shares/${st.up.id}`).catch(() => {}); } };
    st.up.xhrs.add(x);
    const up = st.up;
    try { await api('POST', `/api/shares/${id}/native?${new URLSearchParams({ inbox: item.inbox, path: item.path, order, text: item.text ? '1' : '0' })}`); }
    catch (e) { throw up.cancelled ? new Error('cancelled') : e; }
    finally { clearInterval(t); up.xhrs.delete(x); }
  };
  beamInbox().catch(() => {});

  // the phone's Back button
  window.beamBack = () => {
    if ($('#textModal').classList.contains('show')) { closeText(); return true; }
    if (!$('#v-new').classList.contains('on')) { go('new'); return true; }
    if (!$('#s-done').hidden) { stage('empty'); return true; }
    return false;
  };
  // hide the tabs while typing
  const field = (e) => e.target.matches('input:not([readonly]):not([type=file]),textarea');
  document.addEventListener('focusin', (e) => { if (field(e)) document.body.classList.add('kb'); });
  document.addEventListener('focusout', () => document.body.classList.remove('kb'));

  if (typeof AbortSignal.timeout !== 'function' || typeof DecompressionStream !== 'function') toast('Update “Android System WebView” in the Play Store, or codes won’t work', 10000);
})();
