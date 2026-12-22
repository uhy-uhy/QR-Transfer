// カメラ無しE2E回帰テスト:
// _app.html（または qr-transfer.html）のアプリ実コードを DOM スタブ付きの vm サンドボックスで実行し、
//   1. 実コードでファイル選択（読込→SHA-256→圧縮判定）
//   2. 実コードの makeQRModel/drawQRModel でQRをピクセルに描画
//   3. 実物の jsQR でデコード
//   4. デコードしたバイト列を実コードの processDecoded/handleFrame に投入
//   5. マニフェスト受理→受信セッション作成→全チャンク→SHA-256検証→保存Blob生成
// までを検証する。test_protocol.cjs と異なり、アルゴリズムのコピーではなく実コードを実行する。
//
// 使い方:
//   node test_e2e.cjs                       # _app.html を全テスト
//   node test_e2e.cjs qr-transfer.html      # ビルド済みファイルを全テスト
//   node test_e2e.cjs <path> --core         # 転送コアのみ（旧リビジョン調査用。レース/キャッシュ検証を省略）
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const qrcode = require(path.join(__dirname, 'lib', 'qrcode.js'));
const jsQR = require(path.join(__dirname, 'lib', 'jsQR.js'));

const appPath = (process.argv[2] && !process.argv[2].startsWith('--')) ? process.argv[2] : path.join(__dirname, '_app.html');
const coreOnly = process.argv.includes('--core');

//---------------- アプリ本体スクリプトの抽出 ----------------
// アプリ本体は文書中の最後の <script>（属性なし）ブロック
const html = fs.readFileSync(appPath, 'utf8');
const scriptOpen = html.lastIndexOf('<script>');
if (scriptOpen < 0) { console.error('app script not found'); process.exit(1); }
const scriptStart = scriptOpen + '<script>'.length;
const scriptEnd = html.indexOf('</script>', scriptStart);
const appScript = html.slice(scriptStart, scriptEnd);
if (!appScript.includes('"use strict"')) { console.error('extracted block does not look like the app script'); process.exit(1); }

//---------------- DOM スタブ ----------------
function makeClassList() {
  const set = new Set();
  return {
    add: (...c) => c.forEach(x => set.add(x)),
    remove: (...c) => c.forEach(x => set.delete(x)),
    toggle: (c, force) => { const on = force === undefined ? !set.has(c) : !!force; if (on) set.add(c); else set.delete(c); return on; },
    contains: c => set.has(c)
  };
}
function makeElement(tag) {
  const el = {
    tagName: (tag || 'div').toUpperCase(),
    children: [], style: {}, options: [],
    value: '', textContent: '', id: '', className: '', title: '', type: '', href: '', download: '',
    disabled: false, parentElement: undefined,
    clientWidth: 800, clientHeight: 600,
    classList: makeClassList(),
    appendChild(c) { el.children.push(c); return c; },
    append(...c) { el.children.push(...c); },
    replaceChildren(...c) { el.children = c; },
    querySelectorAll() { return []; },
    addEventListener() {}, removeEventListener() {},
    setAttribute() {}, getAttribute() { return null; },
    click() { if (el.onclick) el.onclick({ stopPropagation() {} }); },
    focus() {}, blur() {}
  };
  return el;
}
// 実ピクセルバッファを持つ canvas スタブ（fillRect のみ・QR描画に十分）
function makeCanvas() {
  const el = makeElement('canvas');
  let w = 0, h = 0, buf = new Uint8ClampedArray(0);
  const alloc = () => { buf = new Uint8ClampedArray(Math.max(0, w * h * 4)); };
  Object.defineProperty(el, 'width', { get: () => w, set: v => { w = v | 0; alloc(); } });
  Object.defineProperty(el, 'height', { get: () => h, set: v => { h = v | 0; alloc(); } });
  const ctx = {
    fillStyle: '#fff',
    fillRect(x, y, fw, fh) {
      const v = ctx.fillStyle === '#000' ? 0 : 255;
      const x1 = Math.min(w, x + fw), y1 = Math.min(h, y + fh);
      for (let yy = y; yy < y1; yy++) {
        for (let xx = x; xx < x1; xx++) {
          const i = (yy * w + xx) * 4;
          buf[i] = v; buf[i + 1] = v; buf[i + 2] = v; buf[i + 3] = 255;
        }
      }
    },
    // 映像スタブ（__frame を持つ要素）からは実ピクセルをコピーする。受信ループの検証用
    drawImage(src) {
      if (src && typeof src.__frame === 'function') {
        const f = src.__frame();
        if (f.width === w && f.height === h) buf.set(f.data);
      }
    },
    getImageData(x, y, gw, gh) { return { data: buf, width: gw, height: gh }; }
  };
  el.getContext = () => ctx;
  el.__pixels = () => ({ data: buf, width: w, height: h });
  return el;
}

const byId = {};
function elemFor(id, tag) { if (!byId[id]) byId[id] = tag === 'canvas' ? makeCanvas() : makeElement(tag); byId[id].id = id; return byId[id]; }
// HTML 上の初期値を再現
elemFor('qrCanvas', 'canvas');
elemFor('fileInput', 'input').files = [];
elemFor('chunkRange', 'input').value = '400';
elemFor('intvRange', 'input').value = '500';
elemFor('repeatRange', 'input').value = '2';
elemFor('eclSel', 'select').value = 'Q';
elemFor('presetSel', 'select').value = 'standard';
elemFor('sendModeSel', 'select').value = 'manual';
elemFor('scanSizeSel', 'select').value = 'native';
elemFor('capResSel', 'select').value = '720';
elemFor('camSel', 'select').value = '';
elemFor('startBtn', 'button').disabled = true;
elemFor('pvFsBtn', 'button').disabled = true;
['tabSend', 'tabRecv', 'stopBtn', 'prevFrameBtn', 'nextFrameBtn', 'manifestBtn', 'fsBtn', 'fsExit', 'camStart', 'camStop'].forEach(id => elemFor(id, 'button'));
elemFor('jsqrlib', 'script').textContent = '';

const documentStub = {
  getElementById: id => elemFor(id),
  createElement: t => (t === 'canvas' ? makeCanvas() : makeElement(t)),
  createTextNode: t => ({ textContent: String(t) }),
  addEventListener() {},
  fullscreenElement: null,
  visibilityState: 'visible'
};
const captured = { blob: null };
const windowStub = { innerWidth: 1200, innerHeight: 900, isSecureContext: true, addEventListener() {} };

const sandbox = {
  window: windowStub, document: documentStub,
  navigator: {}, location: { protocol: 'file:', hostname: '' },
  console, setTimeout, clearTimeout, setInterval, clearInterval,
  requestAnimationFrame: () => 1, cancelAnimationFrame() {},
  performance, crypto: globalThis.crypto,
  TextEncoder, TextDecoder,
  Blob, Response,
  CompressionStream: globalThis.CompressionStream, DecompressionStream: globalThis.DecompressionStream,
  URL: { createObjectURL(blob) { captured.blob = blob; return 'blob:e2e'; }, revokeObjectURL() {} },
  qrcode,
  __host: {}
};
const context = vm.createContext(sandbox);
vm.runInContext(appScript, context, { filename: 'app.js' });

//---------------- テスト基盤 ----------------
const H = sandbox.__host;
function E(code) { return vm.runInContext(code, context, { filename: 'probe.js' }); }
const failures = [];
function check(name, cond) {
  console.log((cond ? 'OK  ' : 'FAIL') + ' ' + name);
  if (!cond) failures.push(name);
}
async function waitFor(fn, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < (ms || 3000)) {
    if (fn()) return true;
    await new Promise(r => setTimeout(r, 10));
  }
  return false;
}
function makeFile(name, bytes) {
  const copy = Uint8Array.from(bytes);
  return { name, size: copy.length, arrayBuffer: async () => copy.buffer.slice(0) };
}
async function selectFile(name, bytes) {
  H.file = makeFile(name, bytes);
  E('fileInput.files=[__host.file]; __host.p=fileInput.onchange();');
  await H.p;
}
function decodeCurrentQR() {
  const px = byId.qrCanvas.__pixels();
  const code = jsQR(px.data, px.width, px.height, { inversionAttempts: 'dontInvert' });
  if (!code || !code.binaryData || !code.binaryData.length) return null;
  return Uint8Array.from(code.binaryData);
}
function feed(bin) {
  H.bin = bin;
  E('processDecoded(new Uint8Array(__host.bin));');
}
function beginReceive() {
  captured.blob = null;
  E('resetReceive(); scanning=true;');
}
async function receivedBytes() {
  const ok = await waitFor(() => captured.blob !== null);
  if (!ok) return null;
  return new Uint8Array(await captured.blob.arrayBuffer());
}
function eq(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
// 非圧縮性を保証するため本物の乱数を使う（LCG下位バイトはdeflateで縮んでしまう）
function randomBytes(n) {
  return new Uint8Array(require('crypto').randomBytes(n));
}

//---------------- シナリオ ----------------
async function manualTransfer(name, bytes, opts) {
  opts = opts || {};
  await selectFile(name, bytes);
  if (E('startBtn.disabled')) return { error: 'startBtn disabled after load' };
  E('sendModeSel.value="manual"; sendModeSel.onchange();');
  beginReceive();
  E('startBtn.onclick();'); // 手動: まずマニフェスト表示
  const man = decodeCurrentQR();
  if (!man) return { error: 'manifest QR decode failed' };
  feed(man);
  const sessionOk = E('!!rcv') && E('rcv.name') === name;
  const total = E('sendSession.total');
  for (let i = 0; i < total; i++) {
    E('manualStep(1);');
    const bin = decodeCurrentQR();
    if (!bin) return { error: 'chunk QR decode failed at ' + i };
    feed(bin);
  }
  const out = await receivedBytes();
  E('stopSend();');
  return { manifestType: man[2], sessionOk, total, out, flags: E('sendFlags'), rcvName: E('rcv ? rcv.name : null') };
}

async function run() {
  console.log('=== E2E: ' + path.basename(appPath) + (coreOnly ? ' (--core) ===' : ' ==='));

  //---- 1. 手動モード転送（圧縮されないランダムデータ） ----
  {
    const data = randomBytes(1000, 7);
    const r = await manualTransfer('manual.bin', data);
    check('manual: no error', !r.error);
    if (r.error) console.log('     ' + r.error);
    check('manual: manifest accepted, session created', !!r.sessionOk);
    check('manual: not compressed (random data)', r.flags === 0);
    check('manual: file restored byte-identical', eq(r.out, data));
    check('manual: receiver saw file name', r.rcvName === 'manual.bin');
  }

  //---- 2. 圧縮あり転送 ----
  {
    const data = new TextEncoder().encode('QR転送圧縮テスト。'.repeat(200));
    const r = await manualTransfer('comp.txt', data);
    check('compressed: transfer flag set', r.flags === 1);
    check('compressed: restored to original bytes', eq(r.out, data));
  }

  //---- 3. 空ファイル ----
  {
    const r = await manualTransfer('empty.bin', new Uint8Array(0));
    check('empty: transfer completes', !r.error && r.total === 1);
    check('empty: zero-byte output', r.out && r.out.length === 0);
  }

  //---- 4. 自動モード: マニフェスト → 最初のデータチャンク → ファウンテン補完 ----
  {
    const data = randomBytes(1200, 99); // chunk 400B x 3
    await selectFile('auto.bin', data);
    E('sendModeSel.value="auto"; sendModeSel.onchange();');
    beginReceive();
    E('startBtn.onclick();');
    E('if(sendTimer){clearTimeout(sendTimer); sendTimer=null;}'); // タイマーではなくテスト側で駆動する
    const seenTypes = new Set();
    let skippedFirstData = false;
    let frames = 0;
    while (frames < 200 && !E('!!(rcv && rcv.done)')) {
      const bin = decodeCurrentQR();
      if (!bin) { check('auto: QR decode failed at frame ' + frames, false); break; }
      seenTypes.add(bin[2]);
      if (bin[2] === 1 && !skippedFirstData) {
        skippedFirstData = true; // 最初のデータチャンクの取りこぼしをシミュレート → ファウンテンで回収されるはず
      } else {
        feed(bin);
      }
      E('nextAutoFrame(); renderSendCurrent();');
      frames++;
    }
    const out = await receivedBytes();
    E('stopSend();');
    check('auto: manifest frame decoded (type 0)', seenTypes.has(0));
    check('auto: data chunk frame decoded (type 1)', seenTypes.has(1));
    check('auto: fountain frame decoded (type 2)', seenTypes.has(2));
    check('auto: completes with a dropped chunk (fountain repair)', eq(out, data));
    console.log('     (auto: ' + frames + ' フレームで完了)');
  }

  //---- 5. 自動→手動切替後も正しいQRが表示される ----
  {
    const data = randomBytes(1600, 5); // 4 chunks
    await selectFile('switch.bin', data);
    E('sendModeSel.value="auto"; sendModeSel.onchange();');
    E('startBtn.onclick();');
    E('if(sendTimer){clearTimeout(sendTimer); sendTimer=null;}');
    E('nextAutoFrame(); renderSendCurrent();'); // 適当に進める
    E('manualStep(1);'); // 手動へ切替
    check('switch: mode is manual after manualStep', E('sendSession.mode') === 'manual');
    const bin = decodeCurrentQR();
    H.tmp = bin;
    const match = E('(function(){ var exp=sendSession.p===0?sendSession.manifest:sendSession.frames[sendSession.p-1]; var got=__host.tmp; if(got.length!==exp.length) return false; for(var i=0;i<exp.length;i++) if(got[i]!==exp[i]) return false; return true; })()');
    check('switch: rendered QR matches current manual frame', match === true);
    E('stopSend();');
  }

  if (!coreOnly) {
    //---- 5b. 再開始: 同じ設定なら受信済みを保って継続、チャンクサイズを変えたら新しい転送として受け直す ----
    {
      const data = randomBytes(1600); // 400B x 4
      await selectFile('rechunk.bin', data);
      E('sendModeSel.value="manual"; sendModeSel.onchange();');
      beginReceive();
      E('startBtn.onclick();');
      feed(decodeCurrentQR());                       // マニフェスト
      E('manualStep(1);'); feed(decodeCurrentQR());  // チャンク1
      const id400 = E('sendSession.fileId');
      E('stopSend(); startBtn.onclick();');          // 同じ設定のまま再開始
      feed(decodeCurrentQR());
      check('restart: same settings keep the file ID', E('sendSession.fileId') === id400);
      check('restart: receiver keeps received chunks', E('scanning') === true && E('rcv.got.size') === 1);
      E('stopSend();');
      E('chunkRange.value="200"; chunkRange.oninput(); startBtn.onclick();'); // 200B x 8 で再開始
      check('rechunk: new chunk size gets a new file ID', E('sendSession.fileId') !== id400);
      feed(decodeCurrentQR());
      check('rechunk: receiver is not aborted', E('scanning') === true && !String(E('recvStat.textContent')).includes('異常'));
      check('rechunk: receiver restarted with the new manifest', E('rcv.total') === 8 && E('rcv.got.size') === 0);
      for (let i = 0; i < 8; i++) { E('manualStep(1);'); feed(decodeCurrentQR()); }
      check('rechunk: file restored after restart', eq(await receivedBytes(), data));
      E('stopSend();');
      E('chunkRange.value="400"; chunkRange.oninput();');
    }

    //---- 5c. 自動送出中に手動操作が入っても、表示モードを自動に戻せば続きから再開できる ----
    {
      const data = randomBytes(4000); // 400B x 10
      await selectFile('resume.bin', data);
      E('sendModeSel.value="auto"; sendModeSel.onchange(); startBtn.onclick();');
      E('if(sendTimer){clearTimeout(sendTimer); sendTimer=null;}');
      for (let i = 0; i < 4; i++) E('nextAutoFrame(); renderSendCurrent();');
      const pos = E('sendSession.dataPassPos'), count = E('sendSession.autoFrameCount');
      check('resume: mode select stays enabled while sending', E('sendModeSel.disabled') !== true);
      E('manualStep(1);'); // 誤操作を想定 → 手動へ切り替わる
      check('resume: manual operation switches to manual', E('sendSession.mode') === 'manual' && E('sendModeSel.value') === 'manual');
      E('sendModeSel.value="auto"; sendModeSel.onchange();');
      check('resume: auto sending is rescheduled', E('sendSession.mode') === 'auto' && E('sendTimer') !== null);
      E('if(sendTimer){clearTimeout(sendTimer); sendTimer=null;}');
      check('resume: continues from the interrupted position', E('sendSession.dataPassPos') === pos && E('sendSession.autoFrameCount') === count);
      H.tmp = decodeCurrentQR();
      check('resume: interrupted auto frame is shown again', E('(function(){ var exp=sendSession.currentAuto.payload, got=__host.tmp; if(!got || got.length!==exp.length) return false; for(var i=0;i<exp.length;i++) if(got[i]!==exp[i]) return false; return true; })()') === true);
      E('stopSend();');
      E('sendModeSel.value="manual"; sendModeSel.onchange();');
    }

    //---- 6. ファイル選択レース: Aの読込中にBを選択 → Bだけが送信対象 ----
    {
      let resolveA;
      const aPending = new Promise(r => { resolveA = r; });
      H.fileA = { name: 'A.bin', size: 100, arrayBuffer: () => aPending };
      E('fileInput.files=[__host.fileA]; __host.pa=fileInput.onchange();');
      await new Promise(r => setTimeout(r, 20));
      check('race: previous file unusable while loading', E('fileBytes') === null && E('sendBytes') === null);
      check('race: startBtn disabled while loading', E('startBtn.disabled') === true);
      E('startBtn.onclick();');
      check('race: start is a no-op while loading', E('sendSession') === null);
      const bData = randomBytes(300, 42);
      await selectFile('B.bin', bData);
      check('race: B ready after load', E('fileName') === 'B.bin' && E('startBtn.disabled') === false);
      // Aの非同期読込が後から完了しても、Bの状態を上書きしない
      resolveA(Uint8Array.from(randomBytes(100, 1)).buffer);
      await H.pa;
      check('race: stale A does not overwrite B', E('fileName') === 'B.bin' && E('fileBytes.length') === 300);
      // 実際にBが送信されることをマニフェスト経由で確認
      beginReceive();
      E('sendModeSel.value="manual"; sendModeSel.onchange(); startBtn.onclick();');
      const man = decodeCurrentQR();
      feed(man);
      check('race: transmitted manifest is B', E('rcv && rcv.name') === 'B.bin' && E('rcv.size') === 300);
      E('stopSend();');
    }

    //---- 7. 読込失敗 → 安全な状態、その後の選択は成功する ----
    {
      H.badFile = { name: 'bad.bin', size: 10, arrayBuffer: async () => { throw new Error('read error'); } };
      E('fileInput.files=[__host.badFile]; __host.p=fileInput.onchange();');
      await H.p;
      check('error: startBtn stays disabled on failure', E('startBtn.disabled') === true);
      check('error: state cleared on failure', E('fileBytes') === null && E('sendBytes') === null);
      check('error: message shown', String(E('fileMeta.textContent')).includes('失敗'));
      const data = randomBytes(500, 8);
      const r = await manualTransfer('after-error.bin', data);
      check('error: next selection transfers fine', eq(r.out, data));
    }

    //---- 8. QRモデルキャッシュ ----
    {
      // makeQRModel 呼び出し回数を計測できるよう実関数をラップ
      E('var __mq=0; var __mqOrig=makeQRModel; makeQRModel=function(b,e){__mq++; return __mqOrig(b,e);};');
      const limit = E('typeof MANUAL_QR_CACHE_LIMIT==="number" ? MANUAL_QR_CACHE_LIMIT : -1');
      check('cache: MANUAL_QR_CACHE_LIMIT defined', limit > 0);

      // 手動: 60チャンクを一巡してもキャッシュは上限以内
      const data = randomBytes(12000, 3);
      await selectFile('cache.bin', data);
      E('chunkRange.value="200"; chunkRange.oninput();');
      E('sendModeSel.value="manual"; sendModeSel.onchange(); startBtn.onclick();');
      const total = E('sendSession.total');
      for (let i = 0; i < total; i++) E('manualStep(1);');
      check('cache: manual total is 60', total === 60);
      check('cache: manual cache bounded (' + E('sendSession.models.size') + ' <= ' + limit + ')', E('sendSession.models.size') <= limit);
      // 直前に表示したQRは再表示しても再生成されない
      E('__mq=0; renderSendCurrent(); renderSendCurrent();');
      check('cache: manual re-render does not regenerate', E('__mq') === 0);
      E('stopSend();');

      // 自動: システマティック一巡してもセッションキャッシュは増えない
      E('sendModeSel.value="auto"; sendModeSel.onchange(); startBtn.onclick();');
      E('if(sendTimer){clearTimeout(sendTimer); sendTimer=null;}');
      for (let i = 0; i < total + 10; i++) E('nextAutoFrame(); renderSendCurrent();');
      check('cache: auto pass does not grow session cache (' + E('sendSession.models.size') + ')', E('sendSession.models.size') === 0);
      // 連続表示（同一フレームの再レンダー）で再生成しない
      E('__mq=0; renderSendCurrent(); renderSendCurrent(); renderSendCurrent();');
      check('cache: auto repeat render does not regenerate', E('__mq') === 0);
      E('stopSend();');
      E('makeQRModel=__mqOrig;');
      E('chunkRange.value="400"; chunkRange.oninput();');
    }

    //---- 9. キャプチャプリセット: 設定一式＋自動モードへの切替 ----
    {
      E('presetSel.value="capture"; presetSel.onchange();');
      check('preset capture: chunk 1800', E('chunkRange.value') === '1800' || E('chunkRange.value') === 1800);
      check('preset capture: interval 120', String(E('intvRange.value')) === '120');
      check('preset capture: ecl L', E('eclSel.value') === 'L');
      check('preset capture: repeat 1', String(E('repeatRange.value')) === '1');
      check('preset capture: switches to auto mode', E('sendModeSel.value') === 'auto');
      // 最大チャンク（2900B・ECL L）でもQR生成→デコードが通ること
      E('chunkRange.value="2900"; chunkRange.oninput();');
      const data = randomBytes(2900);
      await selectFile('big-chunk.bin', data);
      E('sendModeSel.value="manual"; sendModeSel.onchange();');
      beginReceive();
      E('startBtn.onclick();');
      const man = decodeCurrentQR();
      check('capture: manifest decodes at max chunk', !!man);
      if (man) feed(man);
      E('manualStep(1);');
      const bin = decodeCurrentQR();
      check('capture: 2900B chunk QR decodes', !!bin);
      if (bin) feed(bin);
      const out = await receivedBytes();
      check('capture: 2900B single-chunk file restored', eq(out, data));
      E('stopSend();');
      E('presetSel.value="standard"; presetSel.onchange();');
      E('sendModeSel.value="manual"; sendModeSel.onchange();');
    }

    //---- 10/11. タブが裏にある状態（requestAnimationFrame が一切発火しない）でも受信が進む ----
    // このサンドボックスの requestAnimationFrame はコールバックを呼ばないため、裏タブと同じ条件になる。
    // 「カメラ映像」は送信側QRキャンバスのピクセルをそのまま返すスタブで代用する。
    {
      const v = byId.video;
      v.HAVE_ENOUGH_DATA = 4; v.readyState = 4;
      v.__frame = () => byId.qrCanvas.__pixels();
      Object.defineProperty(v, 'videoWidth', { get: () => byId.qrCanvas.width, configurable: true });
      Object.defineProperty(v, 'videoHeight', { get: () => byId.qrCanvas.height, configurable: true });
      E('scanSizeSel.value="native";');
      check('bg: scan drivers defined', E('typeof startScanDrivers==="function" && typeof scanTick==="function"'));

      // 受信ループ（実コードの scanTick→デコード→processDecoded）だけで転送を完了させる
      async function scanLoopTransfer(name, data) {
        await selectFile(name, data);
        E('sendModeSel.value="manual"; sendModeSel.onchange();');
        captured.blob = null;
        E('startBtn.onclick();'); // マニフェスト表示
        E('resetReceive(); scanning=true; lastScanAt=0; startScanDrivers();');
        if (!await waitFor(() => E('!!rcv'))) return { error: 'manifest not received by scan loop' };
        const total = E('sendSession.total');
        for (let i = 0; i < total; i++) {
          E('manualStep(1);');
          if (!await waitFor(() => E('rcv.got.size') >= i + 1)) return { error: 'chunk ' + i + ' not received by scan loop' };
        }
        const out = await receivedBytes();
        E('stopSend();');
        return { out, total };
      }

      // 10. Worker 無し（メインスレッド・フォールバック）: 予備タイマーで駆動
      {
        H.jsQR = jsQR;
        E('decodeWorker=null; decodeBusy=false; decodeSync=true; jsQRfn=__host.jsQR;');
        const data = randomBytes(1000);
        const r = await scanLoopTransfer('bg-sync.bin', data);
        if (r.error) console.log('     ' + r.error);
        check('bg(sync): completes without requestAnimationFrame', eq(r.out, data));
        check('bg(sync): fallback timer cleared after completion', E('bgTimer') === null);
        check('bg: tab title shows completion', String(documentStub.title).includes('受信完了'));
        check('bg: fullscreen progress bar reaches 100%', byId.pvBarFill.style.width === '100.0%');
      }

      // 11. Worker 有り: Worker からの tick 通知で駆動（Worker は同等プロトコルの疑似実装）
      {
        const ticks = [];
        class FakeWorker {
          constructor() { this.onmessage = null; this.timer = null; }
          postMessage(msg) {
            if (msg.tick !== undefined) {
              ticks.push(msg.tick);
              if (this.timer) { clearInterval(this.timer); this.timer = null; }
              if (msg.tick > 0) this.timer = setInterval(() => this.onmessage({ data: { tick: 1 } }), msg.tick);
              return;
            }
            const px = new Uint8ClampedArray(msg.buf.slice(0)); // 転送時点の画素を確定
            setTimeout(() => {
              const code = jsQR(px, msg.w, msg.h, { inversionAttempts: 'dontInvert' });
              this.onmessage({ data: { bin: code && code.binaryData && code.binaryData.length ? Uint8Array.from(code.binaryData) : null } });
            }, 0);
          }
          terminate() { if (this.timer) clearInterval(this.timer); }
        }
        sandbox.Worker = FakeWorker;
        E('decodeWorker=null; decodeBusy=false; decodeSync=false; jsQRfn=null; ensureDecoder();');
        check('bg(worker): worker decoder active', E('!!decodeWorker && !decodeSync'));
        const data = randomBytes(1000);
        const r = await scanLoopTransfer('bg-worker.bin', data);
        if (r.error) console.log('     ' + r.error);
        check('bg(worker): completes without requestAnimationFrame', eq(r.out, data));
        check('bg(worker): tick started at scan interval', ticks[0] === 0 && ticks.includes(E('SCAN_INTERVAL_MS')));
        check('bg(worker): tick stopped after completion', ticks[ticks.length - 1] === 0);
        check('bg(worker): no fallback timer when worker drives', E('bgTimer') === null);
        E('decodeWorker.terminate(); decodeWorker=null; decodeBusy=false;');
        delete sandbox.Worker;
      }

      // 停止すると タイトルは元に戻る
      E('resetReceive();');
      check('bg: tab title reset', documentStub.title === 'QR Transfer');
    }

    //---- 12. プレビュー拡大: 受信タブ表示中のみレイアウトを広げる ----
    {
      E('tabRecv.onclick();');
      check('preview: not enlarged by default', E('mainEl.classList.contains("pv-big")') === false);
      E('pvBigBtn.onclick();');
      check('preview: enlarged on receive tab', E('mainEl.classList.contains("pv-big")') === true);
      E('tabSend.onclick();');
      check('preview: send tab keeps normal width', E('mainEl.classList.contains("pv-big")') === false);
      E('tabRecv.onclick();');
      check('preview: enlargement restored on receive tab', E('mainEl.classList.contains("pv-big")') === true);
      check('preview: fullscreen button disabled without camera', E('pvFsBtn.disabled') === true);
      E('pvBigBtn.onclick(); tabSend.onclick();');
    }
  }

  console.log(failures.length ? '\nFAIL: ' + failures.join(' | ') : '\nALL PASS');
  process.exit(failures.length ? 1 : 0);
}

run().catch(e => { console.error(e); process.exit(1); });
