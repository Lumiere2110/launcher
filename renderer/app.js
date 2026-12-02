// Lumiere Launcher の画面の処理
const L = window.launcher;
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  roomName: '',
  version: '',
  catalog: { categories: [], apps: [] },
  installed: {},   // id -> meta
  latest: {},      // id -> { sha, date, commits } | { error }
  running: new Set(),
  progress: {},    // id -> { phase, received, total, done }
  view: 'home',
  cat: '',
  query: '',
  detail: null,
  checking: false,
  shortcuts: {},   // id -> { desktop, start }
};
const AUTO_KEY = 'autoUpdate';
const SC_DESKTOP_KEY = 'autoShortcutDesktop'; // ダウンロードしたらデスクトップにショートカット
const SC_START_KEY = 'autoShortcutStart';     // ダウンロードしたらスタートメニューに追加
const flag = (key, def = true) => (localStorage.getItem(key) ?? (def ? '1' : '0')) === '1';

// ---------------- ゲームごとのアイコン（Windows のショートカット・タスクバー用） ----------------
function shade(hex, f) {
  const n = parseInt(String(hex).replace('#', ''), 16) || 0x666666;
  const c = [n >> 16, (n >> 8) & 255, n & 255].map(v => Math.max(0, Math.min(255, Math.round(v * f))));
  return `rgb(${c.join(',')})`;
}
function iconPngs(a) {
  return [16, 24, 32, 48, 64, 256].map(s => {
    const cv = document.createElement('canvas');
    cv.width = cv.height = s;
    const g = cv.getContext('2d');
    const r = s * 0.22;
    g.beginPath();
    g.moveTo(r, 0); g.arcTo(s, 0, s, s, r); g.arcTo(s, s, 0, s, r); g.arcTo(0, s, 0, 0, r); g.arcTo(0, 0, s, 0, r);
    g.closePath();
    const grad = g.createLinearGradient(0, 0, s, s);
    grad.addColorStop(0, shade(a.color, 1.15));
    grad.addColorStop(1, shade(a.color, 0.6));
    g.fillStyle = grad;
    g.fill();
    // 左上を少し光らせる
    const shine = g.createRadialGradient(s * 0.25, s * 0.2, 0, s * 0.25, s * 0.2, s * 0.7);
    shine.addColorStop(0, 'rgba(255,255,255,.35)');
    shine.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = shine;
    g.fill();
    g.font = `${Math.round(s * 0.6)}px "Segoe UI Emoji", "Segoe UI Symbol", sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(a.icon || '★', s / 2, s * 0.54);
    return cv.toDataURL('image/png');
  });
}
async function syncIcons(ids) {
  for (const id of ids) {
    const a = appById(id);
    if (a) await L.setIcon(id, iconPngs(a)).catch(() => {});
  }
}
async function loadShortcuts() {
  state.shortcuts = await L.shortcuts(Object.keys(state.installed)).catch(() => ({}));
}
async function setShortcut(id, where, on, quiet = false) {
  try {
    state.shortcuts[id] = await L.setShortcut(id, where, on);
    if (!quiet) toast(`${appById(id).name} を${where === 'desktop' ? 'デスクトップ' : 'スタートメニュー'}${on ? 'に追加しました' : 'から外しました'}`, 'ok');
  } catch (e) { toast(errText(e), 'err'); }
}

// ショートカットから起動されたとき：部屋に入ったらそのゲームを開く
async function afterUnlock() {
  const r = await L.openPending();
  if (r.error) toast(`${r.id}：${r.error}`, 'err');
  enterRoom();
}

// ---------------- 共通 ----------------
function toast(msg, kind = '') {
  const t = document.createElement('div');
  t.className = 'toast ' + kind;
  t.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), 4200);
}
function confirmBox(title, body, okLabel = 'OK', danger = false) {
  return new Promise(res => {
    const m = $('#modal');
    m.innerHTML = `<div class="modal"><h3>${esc(title)}</h3><p>${body}</p>
      <div class="row"><button class="btn ghost" data-a="no">やめる</button>
      <button class="btn ${danger ? 'danger' : 'primary'}" data-a="yes">${esc(okLabel)}</button></div></div>`;
    m.hidden = false;
    const done = v => { m.hidden = true; m.innerHTML = ''; res(v); };
    m.onclick = e => {
      const a = e.target.closest('[data-a]');
      if (a) done(a.dataset.a === 'yes');
      else if (e.target === m) done(false);
    };
  });
}
function errText(e) {
  return String(e && e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}
function fmtSize(n) {
  if (!n) return '—';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}
function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function appById(id) { return state.catalog.apps.find(a => a.id === id); }
function hasUpdate(id) {
  const m = state.installed[id], l = state.latest[id];
  return !!(m && l && l.sha && l.sha !== m.sha);
}
function updatableIds() { return Object.keys(state.installed).filter(hasUpdate).filter(id => appById(id)); }

// ---------------- 入口（パスコード） ----------------
async function showLock() {
  const st = await L.room.status();
  state.version = st.version;
  $('#room').hidden = true;
  const box = $('#lock');
  box.hidden = false;
  if (!st.exists) {
    box.innerHTML = `
      <form class="door" id="createForm">
        <div class="emoji">🏡</div>
        <h1>あなたの部屋をつくろう</h1>
        <p>はじめにパスコードを決めます。<br>次からはこのパスコードで部屋に入ります。</p>
        <label>部屋の名前</label>
        <input class="field" id="cName" maxlength="30" placeholder="例：Lumiere" autofocus>
        <label>パスコード（4〜32文字）</label>
        <input class="field pass" id="cPass" type="password" maxlength="32" autocomplete="new-password">
        <label>もう一度</label>
        <input class="field pass" id="cPass2" type="password" maxlength="32" autocomplete="new-password">
        <button class="btn primary" type="submit">部屋をつくる</button>
        <div class="err" id="err"></div>
      </form>`;
    $('#createForm').onsubmit = async e => {
      e.preventDefault();
      const name = $('#cName').value.trim(), p1 = $('#cPass').value, p2 = $('#cPass2').value;
      const err = $('#err');
      if (p1.length < 4) { err.textContent = 'パスコードは4文字以上にしてください'; return; }
      if (p1 !== p2) { err.textContent = 'パスコードが一致しません'; return; }
      try { await L.room.create(name, p1); afterUnlock(); }
      catch (ex) { err.textContent = errText(ex); }
    };
    setTimeout(() => $('#cName').focus(), 50);
    return;
  }
  const pend = st.pending;
  box.innerHTML = `
    <form class="door" id="unlockForm">
      ${pend
        ? `<div class="pend-icon" style="--c:${esc(pend.color)}">${esc(pend.icon)}</div>
           <h1>${esc(pend.name)}</h1>
           <p>${esc(st.name)} の部屋のパスコードを入れると開きます</p>`
        : `<div class="emoji">🚪</div>
           <h1>${esc(st.name)} の部屋</h1>
           <p>パスコードを入力してください</p>`}
      <input class="field pass" id="pass" type="password" maxlength="32" autocomplete="current-password" autofocus>
      <button class="btn primary" type="submit">入る</button>
      <div class="err" id="err"></div>
      <button class="link" type="button" id="forgot">パスコードを忘れた</button>
    </form>`;
  const err = $('#err');
  let timer = null;
  const wait = ms => {
    const until = Date.now() + ms;
    clearInterval(timer);
    const tick = () => {
      const left = Math.ceil((until - Date.now()) / 1000);
      if (left <= 0) { clearInterval(timer); err.textContent = ''; return; }
      err.textContent = `間違いが続いたため、あと ${left} 秒待ってください`;
    };
    tick(); timer = setInterval(tick, 500);
  };
  if (st.waitMs) wait(st.waitMs);
  $('#unlockForm').onsubmit = async e => {
    e.preventDefault();
    const inp = $('#pass');
    const r = await L.room.unlock(inp.value);
    if (r.ok) { clearInterval(timer); afterUnlock(); return; }
    inp.value = '';
    const form = $('#unlockForm');
    form.classList.remove('shake'); void form.offsetWidth; form.classList.add('shake');
    if (r.waitMs) wait(r.waitMs); else err.textContent = 'パスコードが違います';
  };
  $('#forgot').onclick = async () => {
    const ok = await confirmBox('部屋を作り直しますか？',
      'パスコードは元に戻せません。<br>部屋を作り直すと、<b>ダウンロードしたアプリとその保存データ（メモやスコアなど）がすべて消えます</b>。',
      'すべて消して作り直す', true);
    if (!ok) return;
    try { await L.room.reset(); toast('部屋をリセットしました'); showLock(); }
    catch (ex) { toast(errText(ex), 'err'); }
  };
  setTimeout(() => $('#pass').focus(), 50);
}

// ---------------- 部屋の中 ----------------
async function enterRoom() {
  const st = await L.room.status();
  state.roomName = st.name;
  state.version = st.version;
  $('#lock').hidden = true;
  $('#room').hidden = false;
  $('#roomName').textContent = st.name;
  $('#avatar').textContent = [...st.name][0] || '?';
  $('#ver').textContent = 'v' + st.version;
  state.view = 'home'; state.detail = null;
  const [cat, inst, run] = await Promise.all([L.catalog(), L.installed(), L.running()]);
  state.catalog = cat.catalog;
  state.installed = inst;
  state.running = new Set(run);
  if (cat.source !== 'online') toast('オフラインのため、保存してある一覧を表示しています');
  await loadShortcuts();
  render();
  syncIcons(Object.keys(state.installed));
  checkUpdates(true);
}

async function checkUpdates(auto = false) {
  if (state.checking) return;
  state.checking = true; render();
  try {
    const ids = state.catalog.apps.map(a => a.id);
    state.latest = await L.check(ids);
    const n = updatableIds().length;
    if (!auto) toast(n ? `${n}件のアップデートがあります` : 'すべて最新です', n ? '' : 'ok');
    if (auto && n && localStorage.getItem(AUTO_KEY) === '1') updateAll();
  } catch (e) {
    if (!auto) toast('更新の確認に失敗しました：' + errText(e), 'err');
  } finally {
    state.checking = false; render();
  }
}

async function installApp(id) {
  const a = appById(id);
  const wasInstalled = !!state.installed[id];
  state.progress[id] = { phase: 'check' }; render();
  try {
    const meta = await L.install(id);
    state.installed[id] = meta;
    state.latest[id] = { sha: meta.sha, date: meta.commitDate, commits: meta.commits };
    await syncIcons([id]);
    if (!wasInstalled) {
      // 設定に合わせて、デスクトップ・スタートメニューにショートカットを置く
      if (flag(SC_DESKTOP_KEY)) await setShortcut(id, 'desktop', true, true);
      if (flag(SC_START_KEY)) await setShortcut(id, 'start', true, true);
    }
    toast(`${a.name} を${wasInstalled ? 'アップデート' : 'ダウンロード'}しました`, 'ok');
  } catch (e) {
    toast(`${a.name}：${errText(e)}`, 'err');
  } finally {
    delete state.progress[id]; render();
  }
}
async function updateAll() {
  const ids = updatableIds();
  for (const id of ids) await installApp(id);
}
async function uninstallApp(id) {
  const a = appById(id);
  const m = $('#modal');
  m.innerHTML = `<div class="modal"><h3>${esc(a.name)} を削除しますか？</h3>
    <p>ダウンロードしたファイルを削除します。</p>
    <label class="check"><input type="checkbox" id="clearData"> 保存データ（メモ・スコア・設定など）も消す</label>
    <div class="row"><button class="btn ghost" data-a="no">やめる</button><button class="btn danger" data-a="yes">削除</button></div></div>`;
  m.hidden = false;
  const yes = await new Promise(res => {
    m.onclick = e => {
      const b = e.target.closest('[data-a]');
      if (b) res(b.dataset.a === 'yes'); else if (e.target === m) res(false);
    };
  });
  const clear = $('#clearData').checked;
  m.hidden = true; m.innerHTML = '';
  if (!yes) return;
  try {
    await L.uninstall(id, clear);
    delete state.installed[id];
    delete state.shortcuts[id];
    toast(`${a.name} を削除しました`);
  } catch (e) { toast(errText(e), 'err'); }
  render();
}
async function play(id) {
  try { await L.play(id); } catch (e) { toast(errText(e), 'err'); }
}

// ---------------- 表示 ----------------
function progressHTML(id) {
  const p = state.progress[id];
  if (!p) return '';
  let pct = 0, text = '準備中…', indet = true;
  if (p.phase === 'download') {
    if (p.total) { pct = Math.round(p.received / p.total * 100); indet = false; text = `ダウンロード中… ${fmtSize(p.received)} / ${fmtSize(p.total)}`; }
    else text = `ダウンロード中… ${fmtSize(p.received)}`;
  } else if (p.phase === 'extract') {
    pct = p.total ? Math.round(p.done / p.total * 100) : 0; indet = !p.total || p.total <= 1; text = '展開中…';
  } else if (p.phase === 'check') text = '最新版を確認中…';
  return `<div class="bar ${indet ? 'indet' : ''}"><i style="width:${pct}%"></i></div><div class="ptext">${esc(text)}</div>`;
}

function tileHTML(a) {
  const inst = state.installed[a.id];
  let tag = '';
  if (state.running.has(a.id)) tag = '<span class="tag run">起動中</span>';
  else if (hasUpdate(a.id)) tag = '<span class="tag upd">アップデート</span>';
  else if (inst) tag = '<span class="tag ok">✓ 入手済み</span>';
  return `<button class="tile" data-open="${esc(a.id)}" style="--c:${esc(a.color)}">
    ${tag}
    <div class="art">${esc(a.icon)}</div>
    <div class="body"><div class="name">${esc(a.name)}</div><div class="sub">${esc(a.sub || '')}</div>${progressHTML(a.id)}</div>
  </button>`;
}

function renderHome() {
  const mine = state.catalog.apps.filter(a => state.installed[a.id]);
  const upd = updatableIds();
  const hour = new Date().getHours();
  const hello = hour < 5 ? 'こんばんは' : hour < 11 ? 'おはよう' : hour < 18 ? 'こんにちは' : 'こんばんは';
  let html = `<h2>${hello}、${esc(state.roomName)}</h2><p class="lead">ここはあなただけの部屋です。ダウンロードしたアプリがここに並びます。</p>`;
  if (upd.length) {
    html += `<div class="banner"><span style="font-size:22px">⬆️</span><div class="grow"><b>${upd.length}件のアップデートがあります</b><div class="ptext">${upd.map(id => esc(appById(id).name)).join('、')}</div></div>
      <button class="btn update small" id="updAll">すべてアップデート</button></div>`;
  }
  html += `<div class="section-title">マイライブラリ（${mine.length}）<span class="grow"></span>
    <button class="btn ghost small" id="checkBtn" ${state.checking ? 'disabled' : ''}>${state.checking ? '確認中…' : '🔄 更新を確認'}</button></div>`;
  if (mine.length) html += `<div class="grid">${mine.map(tileHTML).join('')}</div>`;
  else html += `<div class="empty"><div class="emoji">📦</div><p>まだ何もありません。</p><button class="btn primary" data-view="all">アプリをさがす</button></div>`;
  const notYet = state.catalog.apps.filter(a => !state.installed[a.id]);
  if (mine.length && notYet.length) {
    html += `<div class="section-title">まだ入れていないアプリ<span class="grow"></span></div><div class="grid">${notYet.slice(0, 4).map(tileHTML).join('')}</div>`;
  }
  return html;
}

function renderAll() {
  const q = state.query.trim().toLowerCase();
  const apps = state.catalog.apps.filter(a =>
    (!state.cat || a.category === state.cat) &&
    (!q || [a.name, a.sub, a.description, a.repo].join(' ').toLowerCase().includes(q)));
  const cat = state.catalog.categories.find(c => c.id === state.cat);
  let html = `<h2>${cat ? esc(cat.icon + ' ' + cat.name) : 'すべてのアプリ'}</h2><p class="lead">今までに作ったサイトを、ダウンロードしてオフラインでも使えます。</p>
    <div class="toolbar"><input class="field" id="search" placeholder="🔍 さがす" value="${esc(state.query)}"></div>`;
  html += apps.length ? `<div class="grid">${apps.map(tileHTML).join('')}</div>` : `<div class="empty">見つかりませんでした</div>`;
  return html;
}

function renderDetail(id) {
  const a = appById(id);
  if (!a) { state.detail = null; return renderHome(); }
  const inst = state.installed[id];
  const lat = state.latest[id];
  const busy = !!state.progress[id];
  const upd = hasUpdate(id);
  const sc = state.shortcuts[id] || {};
  let actions = '';
  if (busy) actions = `<div class="progress">${progressHTML(id)}</div>`;
  else if (!inst) actions = `<button class="btn primary" data-act="install">⬇ ダウンロード</button>`;
  else {
    actions = `<button class="btn play" data-act="play">▶ ${state.running.has(id) ? '表示する' : 'プレイ'}</button>`;
    if (upd) actions += `<button class="btn update" data-act="install">⬆ アップデート</button>`;
    actions += `<button class="btn ghost small" data-act="reinstall" title="最新版を入れ直します">再ダウンロード</button>
      <button class="btn ghost small" data-act="folder">📁 フォルダ</button>
      <button class="btn danger small" data-act="uninstall">削除</button>`;
  }
  // 更新内容（GitHub のコミット）
  const commits = (lat && lat.commits) || (inst && inst.commits) || [];
  const installedIdx = inst ? commits.findIndex(c => c.sha === inst.sha) : -1;
  const list = commits.length
    ? `<ul class="commits">${commits.map((c, i) => `<li>${esc(c.title)}${inst && (installedIdx === -1 ? upd : i < installedIdx) ? '<span class="new">NEW</span>' : ''}<div class="d">${fmtDate(c.date)}${inst && c.sha === inst.sha ? '・いま入っている版' : ''}</div></li>`).join('')}</ul>`
    : `<p class="note">${lat && lat.error ? '更新情報を取得できませんでした（オフライン？）' : '読み込み中…'}</p>`;
  const catName = (state.catalog.categories.find(c => c.id === a.category) || {}).name || '';
  return `<button class="back" data-back>← もどる</button>
    <div class="hero" style="--c:${esc(a.color)}"><div class="big">${esc(a.icon)}</div>
      <div><h1>${esc(a.name)}</h1><div class="sub">${esc(a.sub || '')}</div></div></div>
    <div class="actions">${actions}</div>
    <div class="cols">
      <div>
        <div class="card"><h3>このアプリについて</h3><div class="desc">${esc(a.description || '')}</div></div>
        <div class="card" style="margin-top:16px"><h3>アップデート内容</h3>${list}</div>
      </div>
      <div class="card"><h3>情報</h3><dl class="info">
        <dt>状態</dt><dd>${inst ? (upd ? '⬆ アップデートあり' : '✓ 最新') : '未ダウンロード'}</dd>
        <dt>カテゴリ</dt><dd>${esc(catName)}</dd>
        <dt>入っている版</dt><dd>${inst ? fmtDate(inst.commitDate) : '—'}</dd>
        <dt>最新版</dt><dd>${lat && lat.date ? fmtDate(lat.date) : '—'}</dd>
        <dt>サイズ</dt><dd>${inst ? fmtSize(inst.size) : '—'}</dd>
        <dt>入手日</dt><dd>${inst ? fmtDate(inst.installedAt) : '—'}</dd>
        <dt>ソース</dt><dd><button class="linkbtn" data-act="repo">${esc(a.repo)}</button></dd>
      </dl>
      <h3 style="margin-top:22px">Windows に表示</h3>
      ${inst ? `
        <label class="check"><input type="checkbox" data-sc="desktop" ${sc.desktop ? 'checked' : ''}> デスクトップにアイコン</label>
        <label class="check" style="margin-top:8px"><input type="checkbox" data-sc="start" ${sc.start ? 'checked' : ''}> スタートメニューに追加</label>
        <p class="note">アイコンから、このアプリだけをウィンドウで開けます。開いている間はタスクバーにも並ぶので、右クリック →「タスクバーにピン留めする」もできます。</p>`
        : `<p class="note" style="margin-top:0">ダウンロードすると、デスクトップやスタートメニューにアイコンを置けます。</p>`}
      </div>
    </div>`;
}

function renderSettings() {
  const auto = localStorage.getItem(AUTO_KEY) === '1';
  return `<h2>設定</h2><p class="lead">部屋とランチャーの設定です。</p>
  <div class="settings">
    <div class="card"><h3>部屋の名前</h3>
      <div class="row"><input class="field" id="newName" maxlength="30" value="${esc(state.roomName)}"><button class="btn primary small" id="saveName">変更</button></div></div>
    <div class="card"><h3>パスコードの変更</h3>
      <div class="row"><input class="field" id="oldPass" type="password" placeholder="今のパスコード"></div>
      <div class="row" style="margin-top:8px"><input class="field" id="newPass" type="password" placeholder="新しいパスコード（4〜32文字）"></div>
      <div class="row" style="margin-top:8px"><input class="field" id="newPass2" type="password" placeholder="もう一度"><button class="btn primary small" id="savePass">変更</button></div></div>
    <div class="card"><h3>アップデート</h3>
      <label class="check"><input type="checkbox" id="autoUpd" ${auto ? 'checked' : ''}> 起動したときに、アプリを自動でアップデートする</label>
      <div class="row" style="margin-top:14px"><button class="btn ghost small" id="selfCheck">ランチャー本体の更新を確認</button><span class="note" style="margin:0">いまのバージョン：v${esc(state.version)}</span></div></div>
    <div class="card"><h3>Windows に表示</h3>
      <label class="check"><input type="checkbox" id="autoScDesktop" ${flag(SC_DESKTOP_KEY) ? 'checked' : ''}> ダウンロードしたら、デスクトップにアイコンを置く</label>
      <label class="check" style="margin-top:8px"><input type="checkbox" id="autoScStart" ${flag(SC_START_KEY) ? 'checked' : ''}> ダウンロードしたら、スタートメニューに追加する</label>
      <p class="note">アイコンをダブルクリックすると、そのアプリだけがウィンドウで開きます（部屋がロックされていればパスコードを聞きます）。</p>
      <div class="row" style="margin-top:12px"><button class="btn ghost small" id="scAll">入っているアプリ全部のアイコンを作る</button>
        <button class="btn ghost small" id="scNone">全部のアイコンを外す</button></div></div>
    <div class="card"><h3>データ</h3>
      <p class="note" style="margin-top:0">アプリと保存データは、このPCの中だけに保存されます（%APPDATA%\\Lumiere Launcher）。</p>
      <div class="row" style="margin-top:10px"><button class="btn ghost small" id="openData">📁 データフォルダを開く</button></div></div>
    <div class="card"><h3>部屋のリセット</h3>
      <p class="note" style="margin-top:0">ダウンロードしたアプリと保存データ、パスコードをすべて消して、最初からやり直します。</p>
      <div class="row" style="margin-top:10px"><button class="btn danger small" id="resetRoom">部屋をリセット</button></div></div>
  </div>`;
}

function render() {
  // サイドバー
  document.querySelectorAll('.side > .nav[data-view], .side-bottom .nav[data-view]').forEach(b => {
    b.classList.toggle('on', !state.detail && b.dataset.view === state.view && !(state.view === 'all' && state.cat));
  });
  const n = updatableIds().length;
  $('#updCount').hidden = !n; $('#updCount').textContent = n;
  $('#cats').innerHTML = state.catalog.categories.map(c =>
    `<button class="nav ${!state.detail && state.view === 'all' && state.cat === c.id ? 'on' : ''}" data-cat="${esc(c.id)}"><span>${esc(c.icon)}</span>${esc(c.name)}</button>`).join('');
  // 本体
  const main = $('#main');
  const keepSearch = document.activeElement && document.activeElement.id === 'search';
  const pos = keepSearch ? document.activeElement.selectionStart : 0;
  const scroll = main.scrollTop;
  main.innerHTML = state.detail ? renderDetail(state.detail)
    : state.view === 'all' ? renderAll()
    : state.view === 'settings' ? renderSettings()
    : renderHome();
  main.scrollTop = scroll;
  if (keepSearch) { const s = $('#search'); s.focus(); s.setSelectionRange(pos, pos); }
}

// 進行状況だけを軽く更新（全部描き直すとちらつくため）
function renderProgress(id) {
  if (state.detail === id) { render(); return; }
  document.querySelectorAll(`[data-open="${id}"] .body`).forEach(body => {
    body.querySelectorAll('.bar, .ptext').forEach(x => x.remove());
    body.insertAdjacentHTML('beforeend', progressHTML(id));
  });
}

// ---------------- 操作 ----------------
document.addEventListener('click', async e => {
  const t = e.target;
  const view = t.closest('[data-view]');
  if (view) { state.view = view.dataset.view; state.cat = ''; state.detail = null; $('#main').scrollTop = 0; render(); return; }
  const cat = t.closest('[data-cat]');
  if (cat) { state.view = 'all'; state.cat = cat.dataset.cat; state.detail = null; render(); return; }
  const open = t.closest('[data-open]');
  if (open) { state.detail = open.dataset.open; $('#main').scrollTop = 0; render(); return; }
  if (t.closest('[data-back]')) { state.detail = null; render(); return; }
  const act = t.closest('[data-act]');
  if (act && state.detail) {
    const id = state.detail;
    switch (act.dataset.act) {
      case 'install': case 'reinstall': installApp(id); break;
      case 'play': play(id); break;
      case 'uninstall': uninstallApp(id); break;
      case 'folder': L.openFolder(id); break;
      case 'repo': L.openRepo(id); break;
    }
    return;
  }
  switch (t.id) {
    case 'lockBtn': case '': break;
    case 'checkBtn': checkUpdates(); break;
    case 'updAll': updateAll(); break;
    case 'saveName': {
      try { state.roomName = await L.room.rename($('#newName').value); $('#roomName').textContent = state.roomName; $('#avatar').textContent = [...state.roomName][0]; toast('部屋の名前を変更しました', 'ok'); }
      catch (ex) { toast(errText(ex), 'err'); }
      break;
    }
    case 'savePass': {
      const o = $('#oldPass').value, p1 = $('#newPass').value, p2 = $('#newPass2').value;
      if (p1 !== p2) { toast('新しいパスコードが一致しません', 'err'); break; }
      try { await L.room.changePass(o, p1); toast('パスコードを変更しました', 'ok'); render(); }
      catch (ex) { toast(errText(ex), 'err'); }
      break;
    }
    case 'selfCheck': {
      const r = await L.selfUpdate.check();
      toast(r.state === 'dev' ? '開発版のため確認できません' : r.state === 'latest' ? 'ランチャーは最新です' : r.state === 'error' ? '確認に失敗しました：' + r.message : '新しいバージョンをダウンロードしています…', r.state === 'error' ? 'err' : '');
      break;
    }
    case 'openData': L.openData(); break;
    case 'scAll': case 'scNone': {
      const on = t.id === 'scAll';
      const ids = Object.keys(state.installed);
      if (on && !flag(SC_DESKTOP_KEY) && !flag(SC_START_KEY)) { toast('上の「デスクトップ」か「スタートメニュー」にチェックを入れてください', 'err'); break; }
      for (const id of ids) {
        if (!on || flag(SC_DESKTOP_KEY)) await setShortcut(id, 'desktop', on, true);
        if (!on || flag(SC_START_KEY)) await setShortcut(id, 'start', on, true);
      }
      toast(on ? `${ids.length}個のアプリのアイコンを作りました` : 'アイコンを外しました', 'ok');
      break;
    }
    case 'resetRoom': {
      const ok = await confirmBox('部屋をリセットしますか？', '<b>ダウンロードしたアプリ・保存データ・パスコードがすべて消えます。</b>元には戻せません。', 'リセットする', true);
      if (!ok) break;
      try { await L.room.reset(); toast('部屋をリセットしました'); showLock(); } catch (ex) { toast(errText(ex), 'err'); }
      break;
    }
  }
  if (t.closest('#lockBtn')) { await L.room.lock(); showLock(); }
});
document.addEventListener('input', e => {
  if (e.target.id === 'search') { state.query = e.target.value; render(); }
});
document.addEventListener('change', e => {
  if (e.target.id === 'autoUpd') localStorage.setItem(AUTO_KEY, e.target.checked ? '1' : '0');
  if (e.target.id === 'autoScDesktop') localStorage.setItem(SC_DESKTOP_KEY, e.target.checked ? '1' : '0');
  if (e.target.id === 'autoScStart') localStorage.setItem(SC_START_KEY, e.target.checked ? '1' : '0');
  if (e.target.dataset.sc && state.detail) setShortcut(state.detail, e.target.dataset.sc, e.target.checked);
});
L.onToast(t => toast(t.message, t.kind));
L.onPendingChanged(() => { if (!$('#lock').hidden) showLock(); });

L.onProgress(p => {
  if (p.phase === 'done' || p.phase === 'error') return;
  state.progress[p.id] = p;
  renderProgress(p.id);
});
L.onRunning(ids => { state.running = new Set(ids); if (!$('#room').hidden) render(); });
L.onSelfUpdate(u => {
  const el = $('#selfUpdate');
  if (u.state === 'downloading') { el.hidden = false; el.textContent = `ランチャーの新しいバージョンを準備中…${u.percent != null ? ' ' + u.percent + '%' : ''}`; el.onclick = null; }
  else if (u.state === 'ready') {
    el.hidden = false; el.textContent = `v${u.version} に更新する（再起動）`; el.style.cursor = 'pointer';
    el.onclick = () => L.selfUpdate.install();
  } else if (u.state === 'error') { el.hidden = true; }
});

showLock();
