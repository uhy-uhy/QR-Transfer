#!/usr/bin/env python3
"""Inline vendored JS libs into a single self-contained qr-transfer.html."""
import pathlib, sys

here = pathlib.Path(__file__).parent
app = (here / "_app.html").read_text(encoding="utf-8")
qrcode = (here / "lib" / "qrcode.js").read_text(encoding="utf-8")
jsqr = (here / "lib" / "jsQR.js").read_text(encoding="utf-8")

# Guard against accidental closing-tag breakage inside library source
for name, src in (("qrcode", qrcode), ("jsQR", jsqr)):
    if "</script" in src.lower():
        src = src.replace("</script", "<\\/script")
    app = app.replace("/*INLINE:%s*/" % name, src)

for marker in ("/*INLINE:qrcode*/", "/*INLINE:jsQR*/"):
    if marker in app:
        sys.exit("ERROR: marker not replaced: " + marker)

out = here / "qr-transfer.html"
out.write_text(app, encoding="utf-8")
print("wrote", out, out.stat().st_size, "bytes")

# GitHub Pages のルートURLでも開けるよう同一内容の index.html も出力
index = here / "index.html"
index.write_text(app, encoding="utf-8")
print("wrote", index, index.stat().st_size, "bytes")
