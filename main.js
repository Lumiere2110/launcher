// Lumiere Launcher のメイン処理（Electron のメインプロセス）。
// ・部屋（パスコード）の作成・解錠
// ・カタログ（遊べるサイトの一覧）の取得
// ・サイトのダウンロード／アップデート／削除
// ・ダウンロードしたサイトを lumi://<id>/ で開く
// ・ランチャー本体の自動アップデート
const { app, BrowserWindow, ipcMain, protocol, net, shell, session, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const crypto = require('crypto');
const AdmZip = require('adm-zip');

// lumi:// をふつうの Web サイトと同じように扱えるようにする（fetch・IndexedDB・localStorage など）
protocol.registerSchemesAsPrivileged([
  { scheme: 'lumi', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true } },
]);

// 開発中のテストでは LAUNCHER_DATA で別のフォルダを使う（インストール版と同時に動かせるように）
if (!app.isPackaged && process.env.LAUNCHER_DATA) app.setPath('userData', process.env.LAUNCHER_DATA);
const DATA = app.getPath('userData');            // %APPDATA%\Lumiere Launcher
const APPS_DIR = path.join(DATA, 'apps');         // ダウンロードしたサイトの置き場所
const ROOM_FILE = path.join(DATA, 'room.json');   // 部屋の名前とパスコード（ハッシュ）
const CATALOG_CACHE = path.join(DATA, 'catalog-cache.json');
const CATALOG_URL = 'https://raw.githubusercontent.com/Lumiere2110/launcher/main/catalog.json';
const PARTITION = 'persist:apps';                 // サイトの保存データはこの中に入る
const UA = 'LumiereLauncher/' + app.getVersion();

let mainWin = null;
let unlocked = false;
let catalog = null;
const appWindows = new Map(); // id -> BrowserWindow
const busy = new Set();       // ダウンロード中の id

// ---------- 部屋（パスコード） ----------
function readRoom() {
  try { return JSON.parse(fs.readFileSync(ROOM_FILE, 'utf8')); } catch { return null; }
}
function writeRoom(room) {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(ROOM_FILE, JSON.stringify(room, null, 2));
}
function hashPass(pass, salt) {
  return crypto.scryptSync(String(pass), Buffer.from(salt, 'hex'), 64).toString('hex');
}
function checkPass(room, pass) {
  const a = Buffer.from(hashPass(pass, room.salt), 'hex');
  const b = Buffer.from(room.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function validPass(pass) {
  return typeof pass === 'string' && pass.length >= 4 && pass.length <= 32;
}

// 間違いが続いたら少し待たせる
let fails = 0;
let lockedUntil = 0;

function requireUnlocked() {
  if (!unlocked) throw new Error('部屋がロックされています');
}

// ---------- カタログ ----------
function bundledCatalog() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'catalog.json'), 'utf8'));
}
function validCatalog(c) {
  return c && Array.isArray(c.apps) && c.apps.every(a => a && /^[a-z0-9-]+$/.test(a.id) && /^[\w.-]+\/[\w.-]+$/.test(a.repo));
}
async function fetchWithTimeout(url, ms = 15000, opts = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    return await net.fetch(url, { ...opts, signal: ctl.signal, headers: { 'User-Agent': UA, ...(opts.headers || {}) } });
  } finally { clearTimeout(t); }
}
async function loadCatalog() {
  try {
    const r = await fetchWithTimeout(CATALOG_URL + '?t=' + Date.now(), 8000);
    if (r.ok) {
      const c = await r.json();
      if (validCatalog(c)) {
        fs.mkdirSync(DATA, { recursive: true });
        fs.writeFileSync(CATALOG_CACHE, JSON.stringify(c));
        catalog = c;
        return { catalog: c, source: 'online' };
      }
    }
  } catch { /* オフラインなど */ }
  try {
    const c = JSON.parse(fs.readFileSync(CATALOG_CACHE, 'utf8'));
    if (validCatalog(c)) { catalog = c; return { catalog: c, source: 'cache' }; }
  } catch { /* なし */ }
  catalog = bundledCatalog();
  return { catalog, source: 'bundled' };
}
function currentCatalog() {
  if (catalog) return catalog;
  try { const c = JSON.parse(fs.readFileSync(CATALOG_CACHE, 'utf8')); if (validCatalog(c)) return c; } catch { /* なし */ }
  return bundledCatalog();
}
function findApp(id) {
  const a = currentCatalog().apps.find(x => x.id === id);
  if (!a) throw new Error('アプリが見つかりません: ' + id);
  return a;
}

// ---------- インストール状態 ----------
function appDir(id) { return path.join(APPS_DIR, id); }
function readMeta(id) {
  try { return JSON.parse(fs.readFileSync(path.join(appDir(id), 'meta.json'), 'utf8')); } catch { return null; }
}
function installedState() {
  const out = {};
  if (!fs.existsSync(APPS_DIR)) return out;
  for (const id of fs.readdirSync(APPS_DIR)) {
    const m = readMeta(id);
    if (m && fs.existsSync(path.join(appDir(id), 'site'))) out[id] = m;
  }
  return out;
}

// ---------- 最新版のチェック（GitHub のコミットフィード） ----------
function decodeEntities(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}
async function latestOf(repo, branch) {
  const r = await fetchWithTimeout(`https://github.com/${repo}/commits/${encodeURIComponent(branch)}.atom`, 15000);
  if (!r.ok) throw new Error(`更新情報を取得できませんでした (${r.status})`);
  const xml = await r.text();
  const commits = [];
  const re = /<entry>[\s\S]*?Grit::Commit\/([0-9a-f]{40})<\/id>[\s\S]*?<title>\s*([\s\S]*?)\s*<\/title>[\s\S]*?<updated>([^<]+)<\/updated>[\s\S]*?<\/entry>/g;
  let m;
  while ((m = re.exec(xml)) && commits.length < 8) {
    commits.push({ sha: m[1], title: decodeEntities(m[2]).trim(), date: m[3] });
  }
  if (!commits.length) throw new Error('更新情報が空でした');
  return { sha: commits[0].sha, date: commits[0].date, commits };
}

async function checkUpdates(ids) {
  const apps = ids.map(findApp);
  const result = {};
  await Promise.all(apps.map(async a => {
    try { result[a.id] = await latestOf(a.repo, a.branch || 'main'); }
    catch (e) { result[a.id] = { error: e.message }; }
  }));
  return result;
}

// ---------- ダウンロードと展開 ----------
function sendProgress(p) {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('progress', p);
}

async function install(id) {
  requireUnlocked();
  if (busy.has(id)) throw new Error('すでにダウンロード中です');
  const a = findApp(id);
  busy.add(id);
  const dir = appDir(id);
  const tmpZip = path.join(dir, 'download.zip');
  const newSite = path.join(dir, 'site.new');
  const oldSite = path.join(dir, 'site.old');
  try {
    sendProgress({ id, phase: 'check' });
    const latest = await latestOf(a.repo, a.branch || 'main');
    await fsp.mkdir(dir, { recursive: true });

    // 1. zip をダウンロード（指定したコミットのファイル一式）
    const url = `https://codeload.github.com/${a.repo}/zip/${latest.sha}`;
    const r = await net.fetch(url, { headers: { 'User-Agent': UA } });
    if (!r.ok || !r.body) throw new Error(`ダウンロードに失敗しました (${r.status})`);
    const total = Number(r.headers.get('content-length')) || 0;
    const out = fs.createWriteStream(tmpZip);
    let received = 0;
    let last = 0;
    const reader = r.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      if (!out.write(Buffer.from(value))) await new Promise(res => out.once('drain', res));
      const now = Date.now();
      if (now - last > 120) { last = now; sendProgress({ id, phase: 'download', received, total }); }
    }
    await new Promise((res, rej) => out.end(err => (err ? rej(err) : res())));
    sendProgress({ id, phase: 'download', received, total: total || received });

    // 2. 展開（必要なフォルダだけ取り出す）
    sendProgress({ id, phase: 'extract', done: 0, total: 1 });
    await fsp.rm(newSite, { recursive: true, force: true });
    await fsp.mkdir(newSite, { recursive: true });
    const zip = new AdmZip(tmpZip);
    const entries = zip.getEntries();
    if (!entries.length) throw new Error('zip が空でした');
    const top = entries[0].entryName.split('/')[0] + '/';
    const sub = a.path ? top + a.path.replace(/^\/+|\/+$/g, '') + '/' : top;
    const files = entries.filter(e => !e.isDirectory && e.entryName.startsWith(sub));
    if (!files.length) throw new Error('サイトのファイルが見つかりませんでした');
    const root = path.resolve(newSite) + path.sep;
    let n = 0;
    let size = 0;
    for (const e of files) {
      const rel = e.entryName.slice(sub.length);
      const dest = path.resolve(newSite, rel);
      if (!dest.startsWith(root)) continue; // フォルダの外には書かない
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      const buf = e.getData();
      size += buf.length;
      await fsp.writeFile(dest, buf);
      n++;
      if (n % 40 === 0) sendProgress({ id, phase: 'extract', done: n, total: files.length });
    }

    // 3. 入れ替え（失敗しても古い版が残るように）
    await fsp.rm(oldSite, { recursive: true, force: true });
    const site = path.join(dir, 'site');
    if (fs.existsSync(site)) await fsp.rename(site, oldSite);
    await fsp.rename(newSite, site);
    await fsp.rm(oldSite, { recursive: true, force: true });

    const prev = readMeta(id);
    const meta = {
      id, repo: a.repo, branch: a.branch || 'main', path: a.path || '',
      sha: latest.sha, commitDate: latest.date, commits: latest.commits,
      size, files: n,
      installedAt: prev ? prev.installedAt : new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
    sendProgress({ id, phase: 'done' });
    // 開いていたら新しい版で開き直す
    const w = appWindows.get(id);
    if (w && !w.isDestroyed()) w.webContents.reloadIgnoringCache();
    return meta;
  } catch (e) {
    sendProgress({ id, phase: 'error', message: e.message });
    await fsp.rm(newSite, { recursive: true, force: true }).catch(() => {});
    throw e;
  } finally {
    await fsp.rm(tmpZip, { force: true }).catch(() => {});
    busy.delete(id);
  }
}

// ---------- Windows のショートカット・アイコン ----------
// デスクトップやスタートメニューに、ゲームごとのショートカットを置く。
// ショートカットは「ランチャー --open=<id>」を起動し、そのゲームだけのウィンドウを開く。
const SHORTCUT_TEST_DIR = (!app.isPackaged && process.env.LAUNCHER_SHORTCUT_DIR) || null; // テスト用
function desktopDir() {
  return SHORTCUT_TEST_DIR ? path.join(SHORTCUT_TEST_DIR, 'Desktop') : app.getPath('desktop');
}
function startMenuDir() {
  return SHORTCUT_TEST_DIR ? path.join(SHORTCUT_TEST_DIR, 'StartMenu')
    : path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Lumiere Launcher アプリ');
}
function safeFileName(n) { return String(n).replace(/[\\/:*?"<>|]/g, '').trim() || 'app'; }
function shortcutPaths(a) {
  const file = safeFileName(a.name) + '.lnk';
  return { desktop: path.join(desktopDir(), file), start: path.join(startMenuDir(), file) };
}
function launchCommand(id) {
  // 配布版：Lumiere Launcher.exe --open=<id> ／ 開発中：electron.exe "<アプリのフォルダ>" --open=<id>
  return app.isPackaged
    ? { target: process.execPath, args: `--open=${id}` }
    : { target: process.execPath, args: `"${app.getAppPath()}" --open=${id}` };
}
function appUserModelId(id) { return 'io.github.lumiere2110.launcher.' + id; }
function iconPath(id) { return path.join(appDir(id), 'icon.ico'); }
function shortcutRecord(id) { return path.join(appDir(id), 'shortcuts.json'); }

// PNG を何枚かまとめて .ico にする（Windows Vista 以降は PNG 入りの ico を読める）
function makeIco(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(pngs.length, 4);
  const entries = [];
  let offset = 6 + 16 * pngs.length;
  for (const png of pngs) {
    const w = png.readUInt32BE(16), h = png.readUInt32BE(20);
    const e = Buffer.alloc(16);
    e.writeUInt8(w >= 256 ? 0 : w, 0); e.writeUInt8(h >= 256 ? 0 : h, 1);
    e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6);
    e.writeUInt32LE(png.length, 8); e.writeUInt32LE(offset, 12);
    offset += png.length;
    entries.push(e);
  }
  return Buffer.concat([header, ...entries, ...pngs]);
}
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function setIcon(id, dataUrls) {
  requireUnlocked();
  if (!readMeta(id) || !Array.isArray(dataUrls) || !dataUrls.length || dataUrls.length > 8) return false;
  const pngs = dataUrls.map(u => Buffer.from(String(u).replace(/^data:image\/png;base64,/, ''), 'base64'));
  if (pngs.some(p => p.length < 24 || p.length > 2 * 1024 * 1024 || !p.subarray(0, 8).equals(PNG_SIG))) throw new Error('アイコンが不正です');
  const ico = makeIco(pngs);
  const file = iconPath(id);
  try { if (fs.readFileSync(file).equals(ico)) return true; } catch { /* まだない */ }
  fs.writeFileSync(file, ico);
  // 既にあるショートカットのアイコンも新しくする
  for (const p of Object.values(readShortcutRecord(id))) if (fs.existsSync(p)) writeShortcut(id, p);
  return true;
}
function readShortcutRecord(id) {
  try { return JSON.parse(fs.readFileSync(shortcutRecord(id), 'utf8')); } catch { return {}; }
}
function writeShortcut(id, p) {
  const a = findApp(id);
  const { target, args } = launchCommand(id);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const ok = shell.writeShortcutLink(p, fs.existsSync(p) ? 'replace' : 'create', {
    target, args, cwd: path.dirname(process.execPath),
    description: a.description || a.name,
    icon: fs.existsSync(iconPath(id)) ? iconPath(id) : process.execPath, iconIndex: 0,
    appUserModelId: appUserModelId(id),
  });
  if (!ok) throw new Error('ショートカットを作れませんでした');
}
function setShortcut(id, where, on) {
  requireUnlocked();
  if (where !== 'desktop' && where !== 'start') throw new Error('bad place');
  const a = findApp(id);
  const rec = readShortcutRecord(id);
  if (rec[where] && rec[where] !== shortcutPaths(a)[where]) fs.rmSync(rec[where], { force: true }); // 名前が変わったとき
  const p = shortcutPaths(a)[where];
  if (on) {
    if (!readMeta(id)) throw new Error('まだダウンロードされていません');
    writeShortcut(id, p);
    rec[where] = p;
  } else {
    fs.rmSync(p, { force: true });
    delete rec[where];
  }
  fs.writeFileSync(shortcutRecord(id), JSON.stringify(rec));
  return shortcutState(id);
}
function shortcutState(id) {
  const rec = readShortcutRecord(id);
  return { desktop: !!(rec.desktop && fs.existsSync(rec.desktop)), start: !!(rec.start && fs.existsSync(rec.start)) };
}
function removeShortcuts(id) {
  for (const p of Object.values(readShortcutRecord(id))) fs.rmSync(p, { force: true });
}
function removeAllShortcuts() {
  if (fs.existsSync(APPS_DIR)) for (const id of fs.readdirSync(APPS_DIR)) removeShortcuts(id);
  try { if (!fs.readdirSync(startMenuDir()).length) fs.rmdirSync(startMenuDir()); } catch { /* なし */ }
}

async function uninstall(id, clearData) {
  requireUnlocked();
  if (busy.has(id)) throw new Error('ダウンロード中は削除できません');
  const w = appWindows.get(id);
  if (w && !w.isDestroyed()) w.close();
  removeShortcuts(id);
  try { if (!fs.readdirSync(startMenuDir()).length) fs.rmdirSync(startMenuDir()); } catch { /* なし */ }
  await fsp.rm(appDir(id), { recursive: true, force: true });
  if (clearData) {
    await session.fromPartition(PARTITION).clearStorageData({ origin: `lumi://${id}` });
  }
  return true;
}

// ---------- lumi://<id>/ でサイトを配信 ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.avif': 'image/avif', '.bmp': 'image/bmp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.wasm': 'application/wasm', '.pck': 'application/octet-stream', '.zip': 'application/zip',
  '.jar': 'application/java-archive', '.pdf': 'application/pdf', '.webmanifest': 'application/manifest+json',
};

async function serveApp(request) {
  if (!unlocked) return new Response('locked', { status: 403 });
  const u = new URL(request.url);
  const id = u.hostname;
  if (!/^[a-z0-9-]+$/.test(id)) return new Response('bad id', { status: 400 });
  const root = path.resolve(appDir(id), 'site');
  let rel;
  try { rel = decodeURIComponent(u.pathname); } catch { return new Response('bad path', { status: 400 }); }
  let file = path.resolve(root, '.' + rel);
  if (file !== root && !file.startsWith(root + path.sep)) return new Response('forbidden', { status: 403 });
  try {
    let st = await fsp.stat(file);
    if (st.isDirectory()) {
      if (!u.pathname.endsWith('/')) {
        return new Response(null, { status: 301, headers: { Location: u.origin + u.pathname + '/' + u.search } });
      }
      file = path.join(file, 'index.html');
      st = await fsp.stat(file);
    }
    const data = await fsp.readFile(file);
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    return new Response(data, { headers: { 'Content-Type': type, 'Cache-Control': 'no-cache' } });
  } catch {
    return new Response('<h1>404</h1><p>ファイルが見つかりません。</p>', { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
}

// GitHub Pages のリンク（https://lumiere2110.github.io/<repo>/...）は、入っていればランチャー内で開く
function openLink(url) {
  const m = /^https:\/\/lumiere2110\.github\.io\/([^/?#]+)\/?([^#]*)/i.exec(url);
  if (m && unlocked && catalog) {
    const a = catalog.apps.find(x => x.repo.split('/')[1].toLowerCase() === m[1].toLowerCase());
    if (a && readMeta(a.id)) { openApp(a.id, m[2] || ''); return; }
  }
  if (/^(https?|mailto):/i.test(url)) shell.openExternal(url);
}

function guardContents(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('lumi://')) {
      return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, backgroundColor: '#ffffff' } };
    }
    openLink(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (e, url) => {
    if (!url.startsWith('lumi://')) { e.preventDefault(); openLink(url); }
  });
}

function openApp(id, subpath = '') {
  requireUnlocked();
  const a = findApp(id);
  if (!readMeta(id)) throw new Error('まだダウンロードされていません');
  const target = `lumi://${id}/${subpath.replace(/^\/+/, '')}`;
  const existing = appWindows.get(id);
  if (existing && !existing.isDestroyed()) {
    if (subpath) existing.loadURL(target);
    if (existing.isMinimized()) existing.restore();
    existing.focus();
    return true;
  }
  const w = new BrowserWindow({
    width: 1280, height: 800, minWidth: 480, minHeight: 360,
    title: a.name, autoHideMenuBar: true, backgroundColor: '#ffffff',
    icon: fs.existsSync(iconPath(id)) ? nativeImage.createFromPath(iconPath(id)) : path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { partition: PARTITION, contextIsolation: true, sandbox: true },
  });
  // タスクバーでゲームごとに別のアプリとして並べる（ピン留めするとそのゲームが直接起動する）
  if (process.platform === 'win32') {
    const { target, args } = launchCommand(id);
    w.setAppDetails({
      appId: appUserModelId(id),
      appIconPath: fs.existsSync(iconPath(id)) ? iconPath(id) : process.execPath, appIconIndex: 0,
      relaunchCommand: `"${target}" ${args}`, relaunchDisplayName: a.name,
    });
  }
  guardContents(w.webContents);
  w.webContents.on('page-title-updated', (e, title) => { e.preventDefault(); w.setTitle(`${a.name} — ${title}`); });
  w.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r')) { w.webContents.reload(); e.preventDefault(); }
    if (input.key === 'F11') { w.setFullScreen(!w.isFullScreen()); e.preventDefault(); }
    if (input.key === 'F12') { w.webContents.toggleDevTools(); e.preventDefault(); }
  });
  appWindows.set(id, w);
  w.on('closed', () => {
    appWindows.delete(id);
    sendRunning();
    // ショートカットから開いてランチャーを隠しているときは、ゲームを全部閉じたら終了
    if (appWindows.size === 0 && mainWin && !mainWin.isDestroyed() && !mainWin.isVisible()) app.quit();
  });
  w.loadURL(target);
  sendRunning();
  return true;
}
function sendRunning() {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('running', [...appWindows.keys()]);
}
function closeAllApps() {
  for (const w of appWindows.values()) if (!w.isDestroyed()) w.close();
}

// ---------- ランチャー本体の自動アップデート ----------
let updater = null;
function setupSelfUpdate() {
  if (!app.isPackaged) return;
  try {
    updater = require('electron-updater').autoUpdater;
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = true;
    const send = (state, extra = {}) => mainWin && !mainWin.isDestroyed() && mainWin.webContents.send('self-update', { state, ...extra });
    updater.on('update-available', i => send('downloading', { version: i.version }));
    updater.on('download-progress', p => send('downloading', { percent: Math.round(p.percent) }));
    updater.on('update-downloaded', i => send('ready', { version: i.version }));
    updater.on('error', e => send('error', { message: String(e && e.message || e) }));
    updater.checkForUpdates().catch(() => {});
  } catch { updater = null; }
}

// ---------- IPC ----------
function handle(name, fn) {
  ipcMain.handle(name, async (e, ...args) => {
    if (!mainWin || e.sender !== mainWin.webContents) throw new Error('not allowed');
    return fn(...args);
  });
}

// ショートカットから「--open=<id>」で起動されたとき、パスコードを入れた後に開くゲーム
function parseOpenArg(argv) {
  const a = (argv || []).find(x => typeof x === 'string' && x.startsWith('--open='));
  if (!a) return null;
  const id = a.slice(7).replace(/"/g, '').trim();
  return /^[a-z0-9-]+$/.test(id) ? id : null;
}
let pendingOpen = parseOpenArg(process.argv);
let hideAfterOpen = !!pendingOpen; // ショートカットから起動したときは、ランチャーを隠してゲームだけ出す
function pendingInfo() {
  if (!pendingOpen) return null;
  try { const a = findApp(pendingOpen); return { id: a.id, name: a.name, icon: a.icon, color: a.color }; } catch { return null; }
}
function openPending() {
  if (!pendingOpen) return { opened: false };
  const id = pendingOpen;
  pendingOpen = null;
  try {
    openApp(id);
    if (hideAfterOpen && mainWin && !mainWin.isDestroyed()) mainWin.hide();
    hideAfterOpen = false;
    return { opened: true, id };
  } catch (e) {
    hideAfterOpen = false;
    if (mainWin && !mainWin.isDestroyed()) mainWin.show();
    return { opened: false, id, error: e.message };
  }
}

handle('room:status', () => {
  const room = readRoom();
  return { exists: !!room, name: room ? room.name : '', unlocked, version: app.getVersion(), waitMs: Math.max(0, lockedUntil - Date.now()), pending: pendingInfo() };
});
handle('launch:pending', () => { requireUnlocked(); return openPending(); });
handle('apps:setIcon', (id, pngs) => setIcon(id, pngs));
handle('apps:shortcuts', ids => {
  requireUnlocked();
  const out = {};
  for (const id of ids) if (readMeta(id)) out[id] = shortcutState(id);
  return out;
});
handle('apps:setShortcut', (id, where, on) => setShortcut(id, where, !!on));
handle('room:create', (name, pass) => {
  if (readRoom()) throw new Error('部屋はもうあります');
  if (!validPass(pass)) throw new Error('パスコードは4〜32文字にしてください');
  const salt = crypto.randomBytes(16).toString('hex');
  writeRoom({ name: String(name || '').trim().slice(0, 30) || 'わたし', salt, hash: hashPass(pass, salt), createdAt: new Date().toISOString() });
  unlocked = true;
  return true;
});
handle('room:unlock', pass => {
  const room = readRoom();
  if (!room) throw new Error('部屋がありません');
  const now = Date.now();
  if (now < lockedUntil) return { ok: false, waitMs: lockedUntil - now };
  if (typeof pass === 'string' && checkPass(room, pass)) { fails = 0; unlocked = true; return { ok: true }; }
  fails++;
  if (fails >= 5) { lockedUntil = now + 30000 * Math.min(fails - 4, 10); }
  return { ok: false, fails, waitMs: Math.max(0, lockedUntil - now) };
});
handle('room:lock', () => { unlocked = false; closeAllApps(); return true; });
handle('room:rename', name => {
  requireUnlocked();
  const room = readRoom();
  room.name = String(name || '').trim().slice(0, 30) || room.name;
  writeRoom(room);
  return room.name;
});
handle('room:changePass', (oldPass, newPass) => {
  requireUnlocked();
  const room = readRoom();
  if (!checkPass(room, oldPass)) throw new Error('今のパスコードが違います');
  if (!validPass(newPass)) throw new Error('パスコードは4〜32文字にしてください');
  room.salt = crypto.randomBytes(16).toString('hex');
  room.hash = hashPass(newPass, room.salt);
  writeRoom(room);
  return true;
});
// パスコードを忘れたとき：部屋の中身をすべて消して作り直す
handle('room:reset', async () => {
  if (busy.size) throw new Error('ダウンロード中はリセットできません');
  closeAllApps();
  unlocked = false;
  removeAllShortcuts();
  await fsp.rm(APPS_DIR, { recursive: true, force: true });
  await session.fromPartition(PARTITION).clearStorageData();
  await fsp.rm(ROOM_FILE, { force: true });
  fails = 0; lockedUntil = 0;
  return true;
});

handle('catalog:load', async () => { requireUnlocked(); return loadCatalog(); });
handle('apps:installed', () => { requireUnlocked(); return installedState(); });
handle('apps:check', ids => { requireUnlocked(); return checkUpdates(ids); });
handle('apps:install', id => install(id));
handle('apps:uninstall', (id, clearData) => uninstall(id, !!clearData));
handle('apps:play', id => openApp(id));
handle('apps:running', () => [...appWindows.keys()]);
handle('apps:openFolder', id => { requireUnlocked(); return shell.openPath(appDir(id)); });
handle('apps:openRepo', id => shell.openExternal(`https://github.com/${findApp(id).repo}`));
handle('launcher:installUpdate', () => { if (updater) { setImmediate(() => updater.quitAndInstall()); } return !!updater; });
handle('launcher:checkUpdate', async () => {
  if (!updater) return { state: 'dev' };
  const r = await updater.checkForUpdates().catch(e => ({ error: e.message }));
  if (r && r.error) return { state: 'error', message: r.error };
  return { state: r && r.isUpdateAvailable ? 'downloading' : 'latest' };
});
handle('launcher:openData', () => shell.openPath(DATA));

// ---------- 起動 ----------
function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 1240, height: 780, minWidth: 900, minHeight: 600,
    title: 'Lumiere Launcher',
    backgroundColor: '#0e1020',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0e1020', symbolColor: '#c9cbe8', height: 40 },
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
  });
  mainWin.webContents.setWindowOpenHandler(({ url }) => { openLink(url); return { action: 'deny' }; });
  mainWin.webContents.on('will-navigate', e => e.preventDefault());
  mainWin.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWin.on('closed', () => { mainWin = null; });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const id = parseOpenArg(argv);
    if (id && unlocked) {
      // 部屋に入っていれば、そのままゲームを開く
      pendingOpen = id;
      const r = openPending();
      if (!r.error) return;
      if (mainWin) mainWin.webContents.send('toast', { message: r.error, kind: 'err' });
    } else if (id) {
      // ロック中なら、パスコードを入れた後に開く
      pendingOpen = id;
      if (mainWin) mainWin.webContents.send('pending-changed');
    }
    if (mainWin) { mainWin.show(); if (mainWin.isMinimized()) mainWin.restore(); mainWin.focus(); }
  });
  app.whenReady().then(() => {
    session.fromPartition(PARTITION).protocol.handle('lumi', serveApp);
    createMainWindow();
    setupSelfUpdate();
    if (!app.isPackaged && process.argv.includes('--selftest')) require('./test/selftest')({ getMain: () => mainWin, appWindows, DATA });
  });
  // ランチャーを閉じたら、開いているサイトも全部閉じて終了
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => closeAllApps());
}
