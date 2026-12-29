#!/usr/bin/env python3
"""Versi aplikasi baru harus terpasang sendiri saat aplikasi dibuka lagi.  python tests/sw_update.py"""
import functools, http.server, os, shutil, sys, tempfile, threading
from pathlib import Path
from playwright.sync_api import sync_playwright

tmp = Path(tempfile.mkdtemp()) / "app"
shutil.copytree(Path(__file__).resolve().parents[1] / "docs", tmp)


class H(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(H, directory=str(tmp)))
threading.Thread(target=srv.serve_forever, daemon=True).start()
with sync_playwright() as p:
    b = p.chromium.launch(executable_path=os.environ.get("CHROME") or None)
    cx = b.new_context()
    pg = cx.new_page(); url = f"http://127.0.0.1:{srv.server_port}/"
    pg.goto(url); pg.wait_for_function("navigator.serviceWorker.controller"); pg.wait_for_selector(".card")
    pg.fill("#q", "hambatan kapal ikan dengan CFD"); pg.wait_for_timeout(600)
    pg.close()
    f = tmp / "index.html"; f.write_text(f.read_text(encoding="utf-8").replace("<title>", "<title>BARU "), encoding="utf-8")
    s = tmp / "sw.js"; s.write_text(s.read_text(encoding="utf-8").replace("kjp-shell-v", "kjp-shell-uji-v"), encoding="utf-8")
    pg = cx.new_page(); pg.goto(url)
    try:
        pg.wait_for_function("document.title.startsWith('BARU')", timeout=10000); new = True
    except Exception:
        new = False
    kept = new and pg.input_value("#q") == "hambatan kapal ikan dengan CFD"
    b.close()
srv.shutdown()
print("LULUS" if new else "GAGAL", "versi baru terpasang sendiri dalam satu kali buka")
print("LULUS" if kept else "GAGAL", "naskah yang sudah diketik tidak hilang")
sys.exit(0 if new and kept else 1)
