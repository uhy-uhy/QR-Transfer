// Validate frame build (sender) <-> parse/reassemble (receiver) offsets & SHA-256.
// Also verifies repeated display state and duplicate chunk handling.
const crypto = require('crypto');

const MAGIC0 = 0x51, MAGIC1 = 0x54, TYPE_MANIFEST = 0, TYPE_DATA = 1;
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

function buildPlaylist(manifest, frames, every = 12) {
  const playlist = [{ m: true, payload: manifest }];
  for (let i = 0; i < frames.length; i++) {
    playlist.push({ m: false, idx: i, payload: frames[i] });
    if ((i + 1) % every === 0) playlist.push({ m: true, payload: manifest });
  }
  return playlist;
}

function advanceState(state, playlistLength, repeat) {
  state.repeatPos++;
  if (state.repeatPos >= repeat) {
    state.repeatPos = 0;
    state.p++;
    if (state.p >= playlistLength) {
      state.p = 0;
      state.pass++;
    }
  }
}

function captureOrder(playlistLength, repeat, ticks) {
  const state = { p: 0, pass: 0, repeatPos: 0 };
  const order = [];
  for (let i = 0; i < ticks; i++) {
    order.push(state.p);
    advanceState(state, playlistLength, repeat);
  }
  return { order, state };
}

// ---- sender side ----
const fileBytes = new Uint8Array(2600);
for (let i = 0; i < fileBytes.length; i++) fileBytes[i] = (i * 131 + 7) & 0xff;
const fileName = 'レポート_2026.bin';
const fileHashHex = sha256hex(fileBytes);
const fileId = 0xABCD1234;
const chunkSize = 800;
const total = Math.ceil(fileBytes.length / chunkSize);

const nameBytes = Buffer.from(fileName, 'utf8').subarray(0, 255);
const man = [
  MAGIC0, MAGIC1, TYPE_MANIFEST,
  ...u32(fileId), ...u16(total), ...u32(fileBytes.length),
  ...hexToBytes(fileHashHex), nameBytes.length, ...nameBytes
];
const manifest = Uint8Array.from(man);
const frames = [];
for (let i = 0; i < total; i++) {
  const slice = fileBytes.subarray(i * chunkSize, (i + 1) * chunkSize);
  const head = [MAGIC0, MAGIC1, TYPE_DATA, ...u32(fileId), ...u16(i)];
  const fr = new Uint8Array(head.length + slice.length);
  fr.set(head, 0);
  fr.set(slice, head.length);
  frames.push(fr);
}
const playlist = buildPlaylist(manifest, frames);

// ---- repeated display state ----
const repeat1 = captureOrder(playlist.length, 1, playlist.length);
const repeat3 = captureOrder(playlist.length, 3, 9);
const okRepeat1 = repeat1.order.every((p, i) => p === i);
const okRepeat3 = repeat3.order.join(',') === '0,0,0,1,1,1,2,2,2';
console.log({ okRepeat1, okRepeat3, repeat3Order: repeat3.order });

// ---- receiver side ----
let rcv = null;
function utf8Decode(b) { return Buffer.from(b).toString('utf8'); }
function handle(bytes) {
  if (bytes[0] !== MAGIC0 || bytes[1] !== MAGIC1) return { type: 'ignored' };
  if (bytes[2] === TYPE_MANIFEST) {
    const fid = rd32(bytes, 3), tot = rd16(bytes, 7), size = rd32(bytes, 9);
    const hashHex = [...bytes.slice(13, 45)].map(b => b.toString(16).padStart(2, '0')).join('');
    const nlen = bytes[45];
    const name = utf8Decode(bytes.slice(46, 46 + nlen));
    if (!rcv || rcv.fileId !== fid) rcv = { fileId: fid, total: tot, size, hashHex, name, chunks: new Array(tot), got: new Set() };
    return { type: 'manifest' };
  }
  if (bytes[2] === TYPE_DATA) {
    if (!rcv) return { type: 'ignored' };
    const fid = rd32(bytes, 3);
    if (fid !== rcv.fileId) return { type: 'ignored' };
    const idx = rd16(bytes, 7);
    if (idx >= rcv.total) return { type: 'ignored' };
    if (rcv.got.has(idx)) return { type: 'duplicate', idx };
    rcv.chunks[idx] = bytes.slice(9);
    rcv.got.add(idx);
    return { type: 'newChunk', idx };
  }
  return { type: 'ignored' };
}

// simulate out-of-order arrival with drops then re-loop (fountain-by-loop)
const order = [...frames.keys()];
const firstPass = [manifest, ...order.filter(i => i !== 1 && i !== 3).map(i => frames[i])];
const firstResults = firstPass.map(handle);
console.log('after pass1: got', rcv.got.size, '/', rcv.total, firstResults.map(r => r.type).join(','));

const duplicate = handle(frames[0]);
console.log('duplicate result:', duplicate);

[frames[1], frames[3]].forEach(handle);
console.log('after pass2: got', rcv.got.size, '/', rcv.total);

// finalize
let totalLen = 0;
rcv.chunks.forEach(c => totalLen += c.length);
const out = new Uint8Array(totalLen);
let off = 0;
for (let i = 0; i < rcv.total; i++) {
  out.set(rcv.chunks[i], off);
  off += rcv.chunks[i].length;
}
const okHash = sha256hex(out) === rcv.hashHex;
const okSize = out.length === rcv.size;
const okName = rcv.name === fileName;
const okBytes = Buffer.compare(Buffer.from(out), Buffer.from(fileBytes)) === 0;
const okDuplicate = duplicate.type === 'duplicate' && rcv.got.size === rcv.total;
console.log({ total, okName, okSize, okHash, okBytes, okDuplicate, name: rcv.name });
process.exit((okRepeat1 && okRepeat3 && okHash && okSize && okName && okBytes && okDuplicate) ? 0 : 1);
