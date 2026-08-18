// プロトコルv2の検証:
//  - マニフェスト build <-> parse のオフセット整合と検証ロジック
//  - データフレーム（パディング保持・末尾トリム）での欠落→再送→復元
//  - ファウンテン符号（LT符号）の生成→peeling復号（損失シミュレーション込み）
//  - deflate-raw 圧縮転送の往復
//  - 不正フレームの無視
// アプリ (_app.html) と同一のアルゴリズム実装を写して検証する。
const crypto = require('crypto');
const zlib = require('zlib');

const MAGIC0 = 0x51, MAGIC1 = 0x55; // 'Q','U' (v2)
const TYPE_MANIFEST = 0, TYPE_DATA = 1, TYPE_FOUNTAIN = 2;
const MANIFEST_FIXED_LENGTH = 49;
const DATA_HEADER_LENGTH = 9;
const FOUNTAIN_HEADER_LENGTH = 13;
const MAX_CHUNKS = 20000;
const MAX_FILE_SIZE = 32 * 1024 * 1024;
const MAX_FILE_NAME_BYTES = 255;
const MAX_CHUNK_SIZE = 4096;
const FLAG_DEFLATE = 1;

const u16 = n => [(n >>> 8) & 0xff, n & 0xff];
const u32 = n => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const rd16 = (a, o) => (a[o] << 8) | a[o + 1];
const rd32 = (a, o) => ((a[o] << 24) | (a[o + 1] << 16) | (a[o + 2] << 8) | a[o + 3]) >>> 0;
const hexToBytes = h => {
  const a = new Uint8Array(h.length / 2);
  for (let i = 0; i < a.length; i++) a[i] = parseInt(h.substr(i * 2, 2), 16);
  return a;
};
const sha256hex = buf => crypto.createHash('sha256').update(Buffer.from(buf)).digest('hex');
const xorInto = (dst, src) => { for (let i = 0; i < src.length; i++) dst[i] ^= src[i]; };

//---------------- fountain code（アプリと同一実装） ----------------
function mulberry32(a) {
  a = a >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t = (t + Math.imul(t ^ (t >>> 7), t | 61)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function buildDegreeCDF(K) {
  const c = 0.03, delta = 0.5;
  const R = Math.max(1, c * Math.log(K / delta) * Math.sqrt(K));
  const pivot = Math.max(2, Math.min(K, Math.floor(K / R)));
  const w = new Float64Array(K + 1);
  for (let d = 1; d <= K; d++) {
    const rho = (d === 1) ? 1 / K : 1 / (d * (d - 1));
    let tau = 0;
    if (d < pivot) tau = R / (d * K);
    else if (d === pivot) tau = R * Math.log(R / delta) / K;
    w[d] = rho + tau;
  }
  let sum = 0;
  for (let d = 1; d <= K; d++) sum += w[d];
  const cdf = new Float64Array(K + 1);
  let acc = 0;
  for (let d = 1; d <= K; d++) { acc += w[d] / sum; cdf[d] = acc; }
  cdf[K] = 1;
  return cdf;
}
function sampleDegree(r, cdf) {
  let d = 1;
  while (d < cdf.length - 1 && cdf[d] < r) d++;
  return d;
}
function fountainIndices(seed, degree, K) {
  const rnd = mulberry32(seed);
  const idxs = new Set();
  const d = Math.min(degree, K);
  while (idxs.size < d) idxs.add(Math.floor(rnd() * K));
  return idxs;
}

//---------------- sender（アプリと同一のフレーム構築） ----------------
function buildManifest(fileId, total, chunkSize, flags, size, hashHex, name) {
  const nameBytes = Buffer.from(name, 'utf8').subarray(0, MAX_FILE_NAME_BYTES);
  return Uint8Array.from([
    MAGIC0, MAGIC1, TYPE_MANIFEST,
    ...u32(fileId), ...u16(total), ...u16(chunkSize), flags,
    ...u32(size), ...hexToBytes(hashHex), nameBytes.length, ...nameBytes
  ]);
}
function buildDataFrames(fileId, sendBytes, chunkSize, total) {
  const frames = [];
  for (let i = 0; i < total; i++) {
    const slice = sendBytes.subarray(i * chunkSize, (i + 1) * chunkSize);
    const head = [MAGIC0, MAGIC1, TYPE_DATA, ...u32(fileId), ...u16(i)];
    const fr = new Uint8Array(head.length + slice.length);
    fr.set(head, 0);
    fr.set(slice, head.length);
    frames.push(fr);
  }
  return frames;
}
function buildFountainFrame(fileId, sendBytes, chunkSize, total, cdf, seed) {
  const degRnd = mulberry32((seed ^ 0x9E3779B9) >>> 0);
  const degree = sampleDegree(degRnd(), cdf);
  const idxs = fountainIndices(seed, degree, total);
  const payload = new Uint8Array(chunkSize);
  for (const i of idxs) xorInto(payload, sendBytes.subarray(i * chunkSize, (i + 1) * chunkSize));
  const head = [MAGIC0, MAGIC1, TYPE_FOUNTAIN, ...u32(fileId), ...u32(seed), ...u16(degree)];
  const fr = new Uint8Array(head.length + chunkSize);
  fr.set(head, 0);
  fr.set(payload, head.length);
  return fr;
}

//---------------- receiver（アプリと同一の解析・復号） ----------------
function parseManifest(bytes) {
  if (bytes.length < MANIFEST_FIXED_LENGTH) throw new Error('short');
  const fileId = rd32(bytes, 3);
  const total = rd16(bytes, 7);
  const chunkSize = rd16(bytes, 9);
  const flags = bytes[11];
  const size = rd32(bytes, 12);
  const nameLength = bytes[48];
  if (total < 1 || total > MAX_CHUNKS) throw new Error('total');
  if (chunkSize < 1 || chunkSize > MAX_CHUNK_SIZE) throw new Error('chunkSize');
  if (size > MAX_FILE_SIZE) throw new Error('size');
  if (total !== Math.max(1, Math.ceil(size / chunkSize))) throw new Error('total/size mismatch');
  if (nameLength > MAX_FILE_NAME_BYTES || bytes.length !== MANIFEST_FIXED_LENGTH + nameLength) throw new Error('name');
  const hashHex = [...bytes.slice(16, 48)].map(b => b.toString(16).padStart(2, '0')).join('');
  const name = Buffer.from(bytes.slice(49, 49 + nameLength)).toString('utf8');
  return { fileId, total, chunkSize, flags, size, hashHex, name };
}

function newReceiver() {
  return { rcv: null };
}
function setupRcv(state, m) {
  state.rcv = {
    ...m,
    chunks: new Array(m.total),
    got: new Set(),
    pendingCount: 0,
    byIdx: new Map(),
    seenSeeds: new Set(),
    done: false
  };
}
function resolveChunk(rcv, idx, data) {
  if (rcv.got.has(idx)) return;
  rcv.chunks[idx] = data; rcv.got.add(idx);
  const stack = [idx];
  while (stack.length) {
    const j = stack.pop();
    const list = rcv.byIdx.get(j);
    if (!list) continue;
    rcv.byIdx.delete(j);
    for (const fr of list) {
      if (!fr.idxs.has(j)) continue;
      xorInto(fr.data, rcv.chunks[j]);
      fr.idxs.delete(j);
      if (fr.idxs.size === 1) {
        const k = fr.idxs.values().next().value;
        fr.idxs.clear();
        rcv.pendingCount--;
        if (!rcv.got.has(k)) {
          rcv.chunks[k] = fr.data; rcv.got.add(k);
          stack.push(k);
        }
      }
    }
  }
}
function addFountainFrame(rcv, seed, degree, payload) {
  const fr = { idxs: fountainIndices(seed, degree, rcv.total), data: Uint8Array.from(payload) };
  for (const i of [...fr.idxs]) {
    if (rcv.got.has(i)) { xorInto(fr.data, rcv.chunks[i]); fr.idxs.delete(i); }
  }
  if (fr.idxs.size === 0) return 'duplicate';
  if (fr.idxs.size === 1) {
    resolveChunk(rcv, fr.idxs.values().next().value, fr.data);
    return 'newChunk';
  }
  if (rcv.pendingCount >= 2000) return 'ignored';
  rcv.pendingCount++;
  for (const i of fr.idxs) {
    let list = rcv.byIdx.get(i);
    if (!list) { list = []; rcv.byIdx.set(i, list); }
    list.push(fr);
  }
  return 'coded';
}
function handleFrame(state, bytes) {
  if (bytes.length < 3 || bytes[0] !== MAGIC0 || bytes[1] !== MAGIC1) return { type: 'ignored' };
  const type = bytes[2];
  if (type === TYPE_MANIFEST) {
    let parsed;
    try { parsed = parseManifest(bytes); } catch (e) { return { type: 'ignored', reason: e.message }; }
    if (!state.rcv || state.rcv.fileId !== parsed.fileId) setupRcv(state, parsed);
    return { type: 'manifest' };
  }
  const rcv = state.rcv;
  if (!rcv || rcv.done) return { type: 'ignored' };
  if (type === TYPE_DATA) {
    if (bytes.length < DATA_HEADER_LENGTH) return { type: 'ignored' };
    if (rd32(bytes, 3) !== rcv.fileId) return { type: 'ignored' };
    const idx = rd16(bytes, 7);
    if (idx >= rcv.total) return { type: 'ignored' };
    const expected = idx === rcv.total - 1 ? rcv.size - (rcv.total - 1) * rcv.chunkSize : rcv.chunkSize;
    const payload = bytes.subarray(DATA_HEADER_LENGTH);
    if (payload.length !== expected) return { type: 'ignored' };
    if (rcv.got.has(idx)) return { type: 'duplicate', idx };
    const padded = new Uint8Array(rcv.chunkSize);
    padded.set(payload);
    resolveChunk(rcv, idx, padded);
    return { type: 'newChunk', idx };
  }
  if (type === TYPE_FOUNTAIN) {
    if (bytes.length !== FOUNTAIN_HEADER_LENGTH + rcv.chunkSize) return { type: 'ignored' };
    if (rd32(bytes, 3) !== rcv.fileId) return { type: 'ignored' };
    const seed = rd32(bytes, 7);
    const degree = rd16(bytes, 11);
    if (degree < 1 || degree > rcv.total) return { type: 'ignored' };
    if (rcv.seenSeeds.has(seed)) return { type: 'duplicate' };
    rcv.seenSeeds.add(seed);
    const before = rcv.got.size;
    const res = addFountainFrame(rcv, seed, degree, bytes.subarray(FOUNTAIN_HEADER_LENGTH));
    if (rcv.got.size > before) return { type: 'newChunk' };
    return { type: res };
  }
  return { type: 'ignored' };
}
function finalizeBytes(rcv) {
  const raw = new Uint8Array(rcv.total * rcv.chunkSize);
  for (let i = 0; i < rcv.total; i++) raw.set(rcv.chunks[i], i * rcv.chunkSize);
  let body = raw.subarray(0, rcv.size);
  if (rcv.flags & FLAG_DEFLATE) body = new Uint8Array(zlib.inflateRawSync(Buffer.from(body)));
  return body;
}

//---------------- test data ----------------
const fileBytes = new Uint8Array(2600);
for (let i = 0; i < fileBytes.length; i++) fileBytes[i] = (i * 131 + 7) & 0xff;
const fileName = 'レポート_2026.bin';
const fileHashHex = sha256hex(fileBytes);
let failures = [];
function check(name, cond) {
  console.log((cond ? 'OK  ' : 'FAIL') + ' ' + name);
  if (!cond) failures.push(name);
}

//---------------- 1. manifest roundtrip ----------------
{
  const man = buildManifest(0xABCD1234, 4, 800, 0, fileBytes.length, fileHashHex, fileName);
  check('manifest length', man.length === MANIFEST_FIXED_LENGTH + Buffer.byteLength(fileName, 'utf8'));
  const p = parseManifest(man);
  check('manifest fields',
    p.fileId === 0xABCD1234 && p.total === 4 && p.chunkSize === 800 && p.flags === 0 &&
    p.size === fileBytes.length && p.hashHex === fileHashHex && p.name === fileName);
  // 矛盾したチャンク数は拒否される
  const bad = buildManifest(1, 5, 800, 0, fileBytes.length, fileHashHex, fileName);
  let rejected = false;
  try { parseManifest(bad); } catch (e) { rejected = true; }
  check('inconsistent total rejected', rejected);
}

//---------------- 2. data frames: 欠落→再送→復元（パディング/トリム） ----------------
{
  const fileId = 0xABCD1234, chunkSize = 800;
  const total = Math.ceil(fileBytes.length / chunkSize); // 4（最終チャンク200B）
  const man = buildManifest(fileId, total, chunkSize, 0, fileBytes.length, fileHashHex, fileName);
  const frames = buildDataFrames(fileId, fileBytes, chunkSize, total);
  const state = newReceiver();
  handleFrame(state, man);
  // チャンク1,3を取りこぼした1周目
  const r1 = [0, 2].map(i => handleFrame(state, frames[i]));
  check('pass1 partial', state.rcv.got.size === 2 && r1.every(r => r.type === 'newChunk'));
  const dup = handleFrame(state, frames[0]);
  check('duplicate detected', dup.type === 'duplicate');
  [frames[1], frames[3]].forEach(f => handleFrame(state, f));
  check('all chunks after resend', state.rcv.got.size === total);
  const out = finalizeBytes(state.rcv);
  check('data path bytes match', Buffer.compare(Buffer.from(out), Buffer.from(fileBytes)) === 0);
  check('data path sha match', sha256hex(out) === state.rcv.hashHex);
  // 不正フレーム: 間違ったマジック / 間違った長さ / 範囲外idx
  check('bad magic ignored', handleFrame(state, Uint8Array.from([0x51, 0x54, 1, 0, 0, 0, 0, 0, 0])).type === 'ignored');
  const wrongLen = Uint8Array.from([MAGIC0, MAGIC1, TYPE_DATA, ...u32(fileId), ...u16(0), 1, 2, 3]);
  const state2 = newReceiver();
  handleFrame(state2, man);
  check('wrong payload length ignored', handleFrame(state2, wrongLen).type === 'ignored');
}

//---------------- 3. fountain: 損失込みで復元できること ----------------
{
  const fileId = 0x11223344, chunkSize = 400;
  const total = Math.ceil(fileBytes.length / chunkSize); // 7
  const man = buildManifest(fileId, total, chunkSize, 0, fileBytes.length, fileHashHex, fileName);
  const cdf = buildDegreeCDF(total);
  // 送信側は末尾チャンクを0パディングした形でXOR合成する
  const state = newReceiver();
  handleFrame(state, man);
  const seedBase = 0xDEADBEEF;
  let sent = 0, used = 0;
  while (state.rcv.got.size < total && sent < 10000) {
    const fr = buildFountainFrame(fileId, fileBytes, chunkSize, total, cdf, (seedBase + sent) >>> 0);
    sent++;
    if (sent % 3 === 0) continue; // 33%損失をシミュレート
    used++;
    handleFrame(state, fr);
  }
  check('fountain completes', state.rcv.got.size === total);
  console.log(`     (fountain: K=${total}, 読取 ${used} 枚で完了, 総送出 ${sent} 枚)`);
  const out = finalizeBytes(state.rcv);
  check('fountain bytes match', Buffer.compare(Buffer.from(out), Buffer.from(fileBytes)) === 0);
  // 同一シードの再受信は duplicate
  const fr0 = buildFountainFrame(fileId, fileBytes, chunkSize, total, cdf, seedBase >>> 0);
  const state3 = newReceiver();
  handleFrame(state3, man);
  handleFrame(state3, fr0);
  check('same seed duplicate', handleFrame(state3, fr0).type === 'duplicate');
}

//---------------- 4. fountain 大きめK: オーバーヘッド計測 ----------------
{
  const big = new Uint8Array(40000);
  for (let i = 0; i < big.length; i++) big[i] = (i * 37 + 11) & 0xff;
  const fileId = 0x55667788, chunkSize = 200;
  const total = Math.ceil(big.length / chunkSize); // 200
  const man = buildManifest(fileId, total, chunkSize, 0, big.length, sha256hex(big), 'big.bin');
  const cdf = buildDegreeCDF(total);
  const state = newReceiver();
  handleFrame(state, man);
  let sent = 0;
  while (state.rcv.got.size < total && sent < 20000) {
    handleFrame(state, buildFountainFrame(fileId, big, chunkSize, total, cdf, (1000 + sent) >>> 0));
    sent++;
  }
  check('fountain K=200 completes', state.rcv.got.size === total);
  console.log(`     (fountain: K=${total}, ${sent} 枚で完了 = +${((sent / total - 1) * 100).toFixed(1)}% オーバーヘッド)`);
  const out = finalizeBytes(state.rcv);
  check('fountain K=200 bytes match', Buffer.compare(Buffer.from(out), Buffer.from(big)) === 0);
}

//---------------- 4b. システマティック方式（自動モードの実挙動）: 素の一巡+ファウンテン補完 ----------------
{
  const big = new Uint8Array(40000);
  for (let i = 0; i < big.length; i++) big[i] = (i * 91 + 3) & 0xff;
  const fileId = 0x0F1E2D3C, chunkSize = 200;
  const total = Math.ceil(big.length / chunkSize); // 200
  const man = buildManifest(fileId, total, chunkSize, 0, big.length, sha256hex(big), 'sys.bin');
  const cdf = buildDegreeCDF(total);
  const frames = buildDataFrames(fileId, big, chunkSize, total);
  const state = newReceiver();
  handleFrame(state, man);
  // 一巡目: 素のチャンクを25%損失で受信
  let sent = 0;
  for (let i = 0; i < total; i++) {
    sent++;
    if (i % 4 === 0) continue;
    handleFrame(state, frames[i]);
  }
  const afterPass1 = state.rcv.got.size;
  // 以降: コード化フレームで補完（同じく25%損失）
  let repair = 0;
  while (state.rcv.got.size < total && repair < 20000) {
    const fr = buildFountainFrame(fileId, big, chunkSize, total, cdf, (5000 + repair) >>> 0);
    repair++;
    if (repair % 4 === 0) continue;
    handleFrame(state, fr);
  }
  check('systematic completes', state.rcv.got.size === total);
  console.log(`     (systematic: K=${total}, 一巡後 ${afterPass1} 受信, 補完 ${repair} 枚で完了)`);
  const out = finalizeBytes(state.rcv);
  check('systematic bytes match', Buffer.compare(Buffer.from(out), Buffer.from(big)) === 0);
}

//---------------- 5. deflate 圧縮転送 ----------------
{
  // 圧縮が効くデータ（テキスト風）
  const text = Buffer.from('QR転送のテスト。'.repeat(500), 'utf8');
  const orig = new Uint8Array(text);
  const comp = new Uint8Array(zlib.deflateRawSync(text));
  check('compression shrinks', comp.length < orig.length);
  const fileId = 0x99AABBCC, chunkSize = 400;
  const total = Math.max(1, Math.ceil(comp.length / chunkSize));
  const man = buildManifest(fileId, total, chunkSize, FLAG_DEFLATE, comp.length, sha256hex(orig), 'text.txt');
  const frames = buildDataFrames(fileId, comp, chunkSize, total);
  const state = newReceiver();
  handleFrame(state, man);
  frames.forEach(f => handleFrame(state, f));
  check('compressed transfer completes', state.rcv.got.size === total);
  const out = finalizeBytes(state.rcv);
  check('decompressed sha match', sha256hex(out) === state.rcv.hashHex);
  check('decompressed bytes match', Buffer.compare(Buffer.from(out), Buffer.from(orig)) === 0);
}

//---------------- 6. 空ファイル ----------------
{
  const empty = new Uint8Array(0);
  const fileId = 0x01020304, chunkSize = 400;
  const total = 1;
  const man = buildManifest(fileId, total, chunkSize, 0, 0, sha256hex(empty), 'empty.bin');
  const frames = buildDataFrames(fileId, empty, chunkSize, total);
  const state = newReceiver();
  handleFrame(state, man);
  const r = handleFrame(state, frames[0]);
  check('empty file completes', r.type === 'newChunk' && state.rcv.got.size === 1);
  const out = finalizeBytes(state.rcv);
  check('empty file bytes', out.length === 0 && sha256hex(out) === state.rcv.hashHex);
}

console.log(failures.length ? `\nFAIL: ${failures.join(', ')}` : '\nALL PASS');
process.exit(failures.length ? 1 : 0);
