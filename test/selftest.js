// 開発用の自動テスト（npm start -- --selftest で実行。配布版には入りません）。
// 画面を実際に操作して、部屋の作成→ダウンロード→起動→ロック→解錠 を確かめ、スクリーンショットを保存します。
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

module.exports = async function selftest({ getMain, appWindows, DATA }) {
  const out = process.env.SELFTEST_OUT || path.join(__dirname, 'out');
  fs.mkdirSync(out, { recursive: true });
  const ids = (process.env.SELFTEST_APPS || 'ryakugo-da').split(',');
  const log = (...a) => console.log('[selftest]', ...a);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const win = getMain();
  const js = code => win.webContents.executeJavaScript(code, true);
  const shot = async (name, w = win) => {
    const img = await w.webContents.capturePage();
    fs.writeFileSync(path.join(out, name + '.png'), img.toPNG());
    log('screenshot', name);
  };
  const waitFor = async (code, ms = 120000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await js(code)) return true; await sleep(250); }
    throw new Error('timeout: ' + code);
  };
  let failed = false;
  try {
    await new Promise(r => win.webContents.once('did-finish-load', r));
    await sleep(500);
    if (process.env.SELFTEST_MODE === 'quick') {
      // ショートカット起動（--open=<id>）：パスコード→ゲームだけが開き、ランチャーは隠れる→閉じたら終了
      await shot('20-quick-lock');
      const title = await js(`document.querySelector('#unlockForm h1').textContent`);
      log('quick lock title:', title);
      await js(`document.querySelector('#pass').value='1234'; document.querySelector('#unlockForm').requestSubmit(); true`);
      const end = Date.now() + 20000;
      while (!appWindows.size && Date.now() < end) await sleep(200);
      const [id, w] = [...appWindows.entries()][0] || [];
      if (!w) throw new Error('quick: app window did not open');
      if (w.webContents.isLoading()) await new Promise(r => w.webContents.once('did-stop-loading', r));
      await sleep(1500);
      log('quick opened', id, 'launcher visible =', win.isVisible());
      if (win.isVisible()) throw new Error('quick: launcher should be hidden');
      await shot('21-quick-app', w);
      log('PASS quick (closing the game should quit the app)');
      w.close();
      setTimeout(() => { log('FAIL quick: app did not quit'); app.exit(1); }, 5000);
      return;
    }
    if (process.env.SELFTEST_MODE === 'update') {
      // 既にある部屋に入り、アップデート表示→すべてアップデート を確かめる
      await js(`document.querySelector('#pass').value='1234'; document.querySelector('#unlockForm').requestSubmit(); true`);
      await waitFor(`!document.querySelector('#room').hidden`);
      await waitFor(`!!document.querySelector('#updAll')`, 60000);
      await shot('10-update-banner');
      await js(`document.querySelector('#updAll').click(); true`);
      await waitFor(`!document.querySelector('#updAll') && !document.querySelector('.bar')`, 300000);
      await shot('11-updated');
      log('PASS update');
      setTimeout(() => app.exit(0), 300);
      return;
    }
    await shot('01-create');
    // 部屋をつくる
    await js(`document.querySelector('#cName').value='テスト'; document.querySelector('#cPass').value='1234'; document.querySelector('#cPass2').value='1234'; document.querySelector('#createForm').requestSubmit(); true`);
    await waitFor(`!document.querySelector('#room').hidden`);
    await waitFor(`!document.querySelector('#checkBtn')?.disabled`);
    await shot('02-home-empty');
    for (const id of ids) {
      await js(`document.querySelector('[data-view=all]').click(); true`);
      await waitFor(`!!document.querySelector('[data-open="${id}"]')`);
      await js(`document.querySelector('[data-open="${id}"]').click(); true`);
      await js(`document.querySelector('[data-act=install]').click(); true`);
      await sleep(400);
      await shot(`03-downloading-${id}`);
      await waitFor(`!!document.querySelector('[data-act=play]') || [...document.querySelectorAll('.toast.err')].length > 0`, 600000);
      const err = await js(`[...document.querySelectorAll('.toast.err')].map(t=>t.textContent).join(' | ')`);
      if (err) throw new Error('install error: ' + err);
      await sleep(800);
      await shot(`04-detail-${id}`);
      if (process.env.LAUNCHER_SHORTCUT_DIR) {
        const lnk = fs.readdirSync(path.join(process.env.LAUNCHER_SHORTCUT_DIR, 'Desktop'));
        const ico = fs.existsSync(path.join(DATA, 'apps', id, 'icon.ico'));
        log('shortcuts on desktop:', lnk.join(', '), '| icon.ico:', ico);
        if (!ico || !lnk.length) throw new Error('shortcut/icon missing for ' + id);
      }
      await js(`document.querySelector('[data-act=play]').click(); true`);
      const end = Date.now() + 20000;
      while (!appWindows.get(id) && Date.now() < end) await sleep(200);
      const w = appWindows.get(id);
      if (!w) throw new Error('app window did not open: ' + id);
      if (w.webContents.isLoading()) await new Promise(r => w.webContents.once('did-stop-loading', r));
      await sleep(3000);
      const info = await w.webContents.executeJavaScript(`({ url: location.href, title: document.title, text: document.body ? document.body.innerText.slice(0, 200) : '', ls: (()=>{ try { localStorage.setItem('t','1'); return localStorage.getItem('t'); } catch(e) { return 'ERR ' + e.message } })() })`);
      log('app', id, JSON.stringify(info));
      await shot(`05-app-${id}`, w);
      w.close();
      await sleep(500);
    }
    await js(`document.querySelector('[data-view=home]').click(); true`);
    await sleep(300);
    await shot('06-home');
    // ロック → 間違い → 解錠
    await js(`document.querySelector('#lockBtn').click(); true`);
    await waitFor(`!!document.querySelector('#unlockForm')`);
    await js(`document.querySelector('#pass').value='0000'; document.querySelector('#unlockForm').requestSubmit(); true`);
    await sleep(600);
    await shot('07-lock-wrong');
    const wrongMsg = await js(`document.querySelector('#err').textContent`);
    log('wrong pass message:', wrongMsg);
    await js(`document.querySelector('#pass').value='1234'; document.querySelector('#unlockForm').requestSubmit(); true`);
    await waitFor(`!document.querySelector('#room').hidden`);
    log('unlock ok');
    await js(`document.querySelector('[data-view=settings]').click(); true`);
    await sleep(300);
    await shot('08-settings');
    log('PASS');
  } catch (e) {
    failed = true;
    log('FAIL', e && e.stack || e);
    try { await shot('99-fail'); } catch { /* */ }
  }
  setTimeout(() => app.exit(failed ? 1 : 0), 300);
};
