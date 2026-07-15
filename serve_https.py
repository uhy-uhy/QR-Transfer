#!/usr/bin/env python3
"""qr-transfer.html をHTTPSで配信する（スマホ対応用）。

getUserMedia（カメラ）は secure context（https:// または localhost）でしか動作しない。
スマホから http://PCのIP:8000 で開くと insecure context となりカメラが使えないため、
自己署名証明書を自動生成してHTTPSで配信する。初回アクセス時に表示される
証明書警告は「詳細設定」から手動で承認すること。
"""
import functools
import http.server
import pathlib
import socket
import ssl
import subprocess
import sys

HERE = pathlib.Path(__file__).parent
CERT = HERE / "cert.pem"
KEY = HERE / "key.pem"
PORT = 8443


def lan_ips():
    """このPCのLAN側IPアドレス候補を列挙する（オフライン環境でも動作）。"""
    ips = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            # UDPのconnectはパケットを送らず、経路のインタフェースIPを得るだけ
            s.connect(("192.0.2.1", 80))
            ips.add(s.getsockname()[0])
        finally:
            s.close()
    except OSError:
        pass
    try:
        for ip in socket.gethostbyname_ex(socket.gethostname())[2]:
            ips.add(ip)
    except OSError:
        pass
    return sorted(ip for ip in ips if not ip.startswith("127."))


def make_cert_cryptography():
    """cryptography ライブラリで自己署名証明書を生成（インストール済みの場合のみ）。"""
    try:
        from cryptography import x509
        from cryptography.x509.oid import NameOID
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import rsa
    except ImportError:
        return False
    import datetime
    import ipaddress

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "qr-transfer")])
    san = [x509.DNSName("localhost")]
    for ip in lan_ips():
        try:
            san.append(x509.IPAddress(ipaddress.ip_address(ip)))
        except ValueError:
            pass
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=3650))
        .add_extension(x509.SubjectAlternativeName(san), critical=False)
        .sign(key, hashes.SHA256())
    )
    KEY.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.TraditionalOpenSSL,
            serialization.NoEncryption(),
        )
    )
    CERT.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    return True


def find_openssl():
    """openssl 実行ファイルを探す（PATH → Git for Windows 同梱の順）。"""
    import os
    import shutil

    path = shutil.which("openssl")
    if path:
        return path
    for base in (os.environ.get("ProgramFiles"), os.environ.get("ProgramFiles(x86)"),
                 os.environ.get("LocalAppData")):
        if not base:
            continue
        for sub in (r"Git\usr\bin\openssl.exe", r"Git\mingw64\bin\openssl.exe",
                    r"Programs\Git\usr\bin\openssl.exe", r"Programs\Git\mingw64\bin\openssl.exe"):
            candidate = pathlib.Path(base) / sub
            if candidate.exists():
                return str(candidate)
    return None


def make_cert_openssl():
    """openssl コマンドで自己署名証明書を生成（見つかった場合のみ）。"""
    openssl = find_openssl()
    if not openssl:
        return False
    try:
        subprocess.run(
            [
                openssl, "req", "-x509", "-newkey", "rsa:2048",
                "-keyout", str(KEY), "-out", str(CERT),
                "-days", "3650", "-nodes", "-subj", "/CN=qr-transfer",
            ],
            check=True,
            capture_output=True,
        )
        return True
    except (OSError, subprocess.CalledProcessError):
        return False


def ensure_cert():
    if CERT.exists() and KEY.exists():
        return
    print("自己署名証明書を生成しています…")
    if make_cert_cryptography() or make_cert_openssl():
        print("生成しました:", CERT.name, "/", KEY.name)
        return
    sys.exit(
        "証明書を生成できませんでした。以下のいずれかを行ってから再実行してください:\n"
        "  1) pip install cryptography\n"
        "  2) openssl コマンドを PATH に追加（Git for Windows 同梱の openssl でも可）"
    )


def main():
    ensure_cert()
    handler = functools.partial(
        http.server.SimpleHTTPRequestHandler, directory=str(HERE)
    )
    httpd = http.server.ThreadingHTTPServer(("0.0.0.0", PORT), handler)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(CERT, KEY)
    httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)

    print()
    print("HTTPS配信を開始しました。スマホのブラウザで以下のURLを開いてください:")
    for ip in lan_ips():
        print(f"  https://{ip}:{PORT}/qr-transfer.html")
    print(f"  https://localhost:{PORT}/qr-transfer.html  (このPC自身)")
    print()
    print("※ PCとスマホを同じWi-Fi / LANに接続してください。")
    print("※ 初回は「この接続ではプライバシーが保護されません」等の警告が出ます。")
    print("   「詳細設定」→「…にアクセスする（安全ではありません）」で続行してください。")
    print("※ Windowsファイアウォールの許可ダイアログが出たら「アクセスを許可」してください。")
    print()
    print("停止するには Ctrl+C を押してください。")
    sys.stdout.flush()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n停止しました。")


if __name__ == "__main__":
    main()
