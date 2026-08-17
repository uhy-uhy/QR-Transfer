// End-to-end binary round-trip: qrcode-generator -> pixels -> jsQR
const path = require('path');
const qrcode = require(path.join(__dirname, 'lib', 'qrcode.js'));
const jsQR = require(path.join(__dirname, 'lib', 'jsQR.js'));

function bytesToLatin1(bytes){ let s=""; for(let i=0;i<bytes.length;i++) s+=String.fromCharCode(bytes[i]); return s; }

function encodeToPixels(byteArray, ecl, scale, margin){
  const qr = qrcode(0, ecl);
  qr.addData(bytesToLatin1(byteArray), 'Byte');
  qr.make();
  const count = qr.getModuleCount();
  const size = (count + margin*2) * scale;
  const data = new Uint8ClampedArray(size*size*4);
  // white background
  for(let i=0;i<data.length;i+=4){ data[i]=255;data[i+1]=255;data[i+2]=255;data[i+3]=255; }
  for(let r=0;r<count;r++) for(let c=0;c<count;c++){
    if(qr.isDark(r,c)){
      const x0=(c+margin)*scale, y0=(r+margin)*scale;
      for(let y=0;y<scale;y++) for(let x=0;x<scale;x++){
        const idx=((y0+y)*size+(x0+x))*4;
        data[idx]=0;data[idx+1]=0;data[idx+2]=0;data[idx+3]=255;
      }
    }
  }
  return {data, size, count};
}

function roundtrip(bytes, ecl){
  const {data, size, count} = encodeToPixels(bytes, ecl, 4, 4);
  const code = jsQR(data, size, size, {inversionAttempts:'dontInvert'});
  if(!code) return {ok:false, reason:'decode failed', count};
  const got = Uint8Array.from(code.binaryData);
  if(got.length !== bytes.length) return {ok:false, reason:`len ${got.length} != ${bytes.length}`, count};
  for(let i=0;i<bytes.length;i++) if(got[i]!==bytes[i]) return {ok:false, reason:`byte ${i}: ${got[i]} != ${bytes[i]}`, count};
  return {ok:true, count};
}

let pass=0, fail=0;
// test a range of payload sizes including full-byte values 0..255
for(const len of [13, 50, 200, 500, 800, 1200, 1500]){
  const bytes = new Uint8Array(len);
  for(let i=0;i<len;i++) bytes[i] = (i*7+13) & 0xff;  // varied bytes incl 0x00/0xff
  bytes[0]=0x51; bytes[1]=0x55; bytes[2]=1;            // mimic our frame magic+type (v2)
  const r = roundtrip(bytes, 'M');
  console.log(`len=${len} ecl=M qrModules=${r.count} -> ${r.ok?'OK':'FAIL ('+r.reason+')'}`);
  r.ok ? pass++ : fail++;
}
// edge: all zeros and all 0xff
for(const fill of [0x00, 0xff]){
  const bytes=new Uint8Array(300).fill(fill);
  const r=roundtrip(bytes,'M');
  console.log(`fill=0x${fill.toString(16)} -> ${r.ok?'OK':'FAIL ('+r.reason+')'}`);
  r.ok?pass++:fail++;
}
console.log(`\nPASS=${pass} FAIL=${fail}`);
process.exit(fail?1:0);
