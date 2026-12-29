# -*- coding: utf-8 -*-
"""Uji alur lengkap di browser: rekomendasi, filter, offline (service worker), pembaruan, ekspor/impor, laporan.
Jalankan: python tests/ui_flow.py <folder-screenshot>
"""
import functools, http.server, json, os, shutil, socketserver, sys, tempfile, threading, time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from dbtools import bump, finalize_files  # noqa: E402

OUT = Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)
SITE = Path(tempfile.mkdtemp()) / "site"
shutil.copytree(ROOT / "docs", SITE)


class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


srv = socketserver.TCPServer(("127.0.0.1", 0), functools.partial(Q, directory=str(SITE)))
threading.Thread(target=srv.serve_forever, daemon=True).start()
BASE = f"http://127.0.0.1:{srv.server_address[1]}/"
results = []


def ok(c, m):
    results.append((bool(c), m))
    print(("LULUS " if c else "GAGAL ") + m)


with sync_playwright() as p:
    b = p.chromium.launch(executable_path=os.environ.get("CHROME") or None)
    ctx = b.new_context(viewport={"width": 1366, "height": 900}, accept_downloads=True)
    pg = ctx.new_page()
    errs = []
    pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto(BASE)
    pg.wait_for_selector(".card")

    # --- rekomendasi kendali & IoT
    pg.wait_for_function("window.__KJP_PROFILES__")
    pg.fill("#q", "Sistem kendali autopilot USV berbasis IoT dengan sensor GPS untuk monitoring kapal")
    time.sleep(0.6)
    chips = pg.locator("#detected .chip").all_inner_texts()
    ok(any("Autopilot" in c for c in chips) and any("IoT" in c for c in chips) and any("otonom" in c.lower() for c in chips),
       "kata kunci Indonesia terdeteksi: " + "; ".join(c.replace("×", "").strip() for c in chips))
    top = pg.locator(".card h3").all_inner_texts()[:5]
    print("   5 teratas:", top)
    ok(any("Oceanic" in t or "Ocean Engineering" == t or "Navigation" in t or "JMSE" in t for t in top), "jurnal kendali maritim muncul di 5 teratas")

    # --- filter gratis + waktu tunggu 4 bulan
    pg.click("label:has(input[name=cost][value=diamond])"); time.sleep(0.4)
    subs = pg.locator("#list .card .stat:nth-child(1)").all_inner_texts()
    ok(subs and all("Gratis" in x and "langganan" not in x for x in subs), f"filter gratis bukan langganan: {len(subs)} kartu, tidak ada jalur langganan")
    ok("per tahun" in pg.locator("#list .card .stats").first.inner_text() or "Terus-menerus" in pg.locator("#list .card .stats").first.inner_text(), "jumlah edisi per tahun tampil di kartu")
    pg.click("label:has(input[name=cost][value=free])")
    pg.click("label:has(input[name=wait][value='4'])")
    time.sleep(0.4)
    fees = pg.locator(".card .stat:nth-child(1) .v").all_inner_texts()
    ok(fees and all(f.startswith("Gratis") for f in fees), f"filter gratis: {len(fees)} kartu semuanya gratis")
    waits = pg.locator(".card .stat:nth-child(2) .v").all_inner_texts()
    ok(all(sum(float(x.replace(",", ".")) for x in w.replace(" bln", "").split("-")) / 2 <= 4 for w in waits), "filter waktu tunggu <= 4 bulan dihormati")
    pg.click("#btn-reset")
    time.sleep(0.3)

    # --- detail & laporan
    pg.click(".card >> nth=0 >> [data-act=detail]")
    ok(pg.locator(".card >> nth=0 >> .details dl").is_visible(), "detail jurnal terbuka")
    pg.click(".card >> nth=0 >> [data-act=report]")
    prev = pg.inner_text("#rp-preview")
    ok("Jurnal:" in prev and "Versi database" in prev, "formulir laporan terisi otomatis")
    ok("github.com/" in (pg.get_attribute("#rp-github", "href") or ""), "tombol laporan mengarah ke GitHub")
    pg.click("#dlg-report [data-close]")

    # --- pencocokan dengan artikel terbitan
    pg.fill("#q", "Fatigue crack growth in welded joints of ship hull steel")
    time.sleep(0.5)
    ok(pg.locator(".why .ev").count() > 0, "alasan 'sering terbit di sini' muncul: " + pg.locator(".why .ev").first.inner_text())
    seen = []
    pg.route("https://api.crossref.org/**", lambda r: (seen.append(r.request.url), r.fulfill(
        status=200, content_type="application/json", headers={"access-control-allow-origin": "*"},
        body=json.dumps({"message": {"items": [{"title": ["Judul <i>uji</i>"], "DOI": "10.1/x", "published": {"date-parts": [[2026]]}}]}}))))
    top1 = pg.locator("#list .card", has=pg.locator(".ev")).first
    if not top1.locator(".details").is_visible():
        top1.locator("[data-act=detail]").click()
    ok(top1.locator(".bar").count() == 4, "detail menampilkan asal skor")
    top1.locator("[data-act=similar]").click()
    top1.locator(".similar li").wait_for()
    ok("Judul uji" in top1.locator(".similar").inner_text() and "joints of ship" not in seen[0].replace("+", " "),
       "artikel serupa tampil, naskah lengkap tidak dikirim ke Crossref")

    # --- cari nama jurnal mengabaikan filter
    pg.click("label:has(input[name=cost][value=free])")
    pg.fill("#find", "ijmeir"); time.sleep(0.4)
    ok(pg.locator("#list .card").count() == 1 and "Marine Engineering Innovation" in pg.locator("#list .card h3").inner_text(), "cari nama IJMEIR ketemu walau berbayar")
    ok(not pg.locator("#list .card .stat .v").first.inner_text().startswith("Gratis"), "IJMEIR tidak ditampilkan gratis")
    pg.fill("#find", ""); pg.click("#btn-reset"); time.sleep(0.4)

    # --- label peringkat perkiraan dan penyaringnya
    pg.evaluate("document.querySelectorAll('[name=tier]').forEach((c) => { c.checked = true; })"); pg.locator("#q").dispatch_event("input"); pg.fill("#q", ""); time.sleep(0.4)
    pg.evaluate("while (!document.querySelector('#btn-more').hidden) document.querySelector('#btn-more').click()")
    est = pg.evaluate("[...document.querySelectorAll('#list .tier.est')].map((x) => x.textContent)")
    ok(not any("Scopus Q" in x for x in est), "semua kuartil Scopus kini bersumber")
    pg.check("#rank-ok"); time.sleep(0.3)
    ok(pg.locator("#list .card").count() > 0 and pg.locator("#list .tier.est").count() == 0, "filter peringkat bersumber dihormati")
    pg.click("#btn-reset"); time.sleep(0.3)

    # --- tren
    pg.click("[data-view=trend]")
    ok(pg.locator("#trend-list .card").count() > 5 and pg.locator("#trend-list .qchart").count() > 5, "tab Tren menampilkan jurnal naik dengan grafik kuartil")
    ok(pg.locator("#trend-list .down, #trend-list .stop").count() == 0, "daftar 'sedang naik' tidak memuat jurnal yang turun")
    pg.select_option("#trend-mode", "down")
    ok("TELKOMNIKA" in pg.inner_text("#trend-list"), "jurnal yang keluar dari Scopus ditampilkan sebagai peringatan")
    pg.click("[data-view=books]")
    n = pg.locator("#book-list .card").count()
    ok(n >= 15 and pg.locator("#book-list .stat").count() == 4 * n, f"tab Penerbit buku: {n} penerbit, masing-masing 4 data")
    pg.select_option("#book-fee", "free"); pg.select_option("#book-origin", "nasional")
    fees = pg.locator("#book-list .stat:nth-child(2) .v").all_inner_texts()
    ok(fees and all(x.startswith("Gratis") for x in fees), f"filter penerbit nasional gratis: {len(fees)}")
    pg.click("[data-view=rec]")
    pg.fill("#find", "Kapal: Jurnal"); time.sleep(0.4)
    ok("Rp750.000" in pg.locator("#list .card .stat .v").first.inner_text(), "Kapal (Undip) tertulis Rp750.000, bukan gratis")
    # --- SINTA: kedaluwarsa dan masa berlaku disebut jelas, tidak ada lagi tanda tanya
    pg.fill("#find", "journal of hydrodynamics"); time.sleep(0.4)
    card = pg.locator("#list .card").first; card.locator("[data-act=detail]").click()
    ok("asal pilih Subscription" in card.inner_text() and "Arti gratis jalur langganan" in card.inner_text(), "syarat gratis jalur langganan dijelaskan")
    card.locator("[data-act=detail]").click()
    pg.fill("#find", "iptek"); time.sleep(0.4)
    tiers = pg.locator("#list .card .tier").all_inner_texts()
    ok(sorted(tiers) == ["SINTA 2, habis 2024", "SINTA 3"], f"kedua IPTEK punya status jelas: {tiers}")
    pg.locator("#list .card", has_text="Journal of Engineering").locator("[data-act=detail]").click()
    ok(pg.locator("#list .audit li").count() == 4 and "berlaku sampai 2028" in pg.locator("#list .audit").inner_text(), "Detail memuat hasil pemeriksaan data")
    pg.fill("#find", ""); time.sleep(0.3)

    # --- daftar saya & pembanding
    for i in range(2):
        pg.locator("#list .card").nth(i).locator("[data-act=save]").click()
    pg.click("[data-view=saved]")
    pg.locator("#saved-list select").first.select_option("Disubmit")
    ok(pg.locator("#saved-list [data-f=date]").first.input_value() != "" and "Hari ke-0" in pg.locator("#saved-list .wait").first.inner_text(), "status submit tercatat dan dihitung harinya")
    pg.click("#btn-compare")
    ok(pg.locator("#compare-table thead th").count() == 2, "pembanding menampilkan 2 jurnal")
    pg.click("#dlg-compare [data-close]")
    pg.reload(); pg.wait_for_selector("#list .card")
    ok(pg.inner_text("#saved-count") == "2", "daftar saya bertahan setelah dimuat ulang")

    # --- service worker & offline
    pg.evaluate("navigator.serviceWorker.ready.then(() => true)")
    pg.reload(); pg.wait_for_selector(".card")
    ok(pg.evaluate("!!navigator.serviceWorker.controller"), "service worker aktif (mode offline siap)")
    ctx.set_offline(True)
    pg.reload(); pg.wait_for_selector(".card", timeout=8000)
    ok(pg.inner_text("#net-label") == "Offline" and pg.locator(".card").count() > 0, "aplikasi tetap jalan saat offline")
    ctx.set_offline(False)

    # --- terbitkan database baru di server (simulasi pembaruan mingguan)
    dbp = SITE / "data" / "journals.json"
    db = json.loads(dbp.read_text(encoding="utf-8"))
    j = next(x for x in db["journals"] if x["name"] == "Indonesian Journal of Maritime Technology (ISMATECH)")
    old_sinta = j["sinta"]; j["sinta"] = "S2"; j["tier"] = "S12"; j["index"] = "SINTA 2"
    bump(db, [{"type": "changed", "journal": j["name"], "field": "SINTA", "old": old_sinta, "new": "S2", "source": "uji"}],
         "Uji pembaruan: ISMATECH naik ke SINTA 2.")
    finalize_files(SITE / "data", db)
    new_ver = db["version"]

    pg.evaluate("localStorage.setItem('kjp-pref:autoUpdate', 'false')")
    pg.reload(); pg.wait_for_selector(".card")
    pg.wait_for_selector("#update-banner:not([hidden])", timeout=8000)
    ok(True, "banner muncul bila pembaruan otomatis dimatikan")
    pg.screenshot(path=str(OUT / "update-banner.png"))
    pg.click("#btn-apply-update")
    pg.wait_for_function(f"document.querySelector('#db-label').textContent.includes('{new_ver}')", timeout=8000)
    ok(True, f"setelah klik Perbarui, aplikasi memakai v{new_ver}")
    pg.click("#btn-changes")
    ok("ISMATECH naik ke SINTA 2" in pg.inner_text("#changes-log"), "dialog 'Apa yang berubah' menampilkan perubahan baru")
    pg.screenshot(path=str(OUT / "changes.png"))
    pg.click("#dlg-changes [data-close]")

    ctx.set_offline(True)
    pg.reload(); pg.wait_for_selector(".card", timeout=8000)
    ok(new_ver in pg.inner_text("#db-label"), "setelah ditutup & dibuka offline, data terbaru tetap dipakai")
    ctx.set_offline(False)

    # --- pembaruan otomatis (bawaan: aktif)
    pg.evaluate("localStorage.removeItem('kjp-pref:autoUpdate')")
    bump(db, [], "Uji pembaruan otomatis."); finalize_files(SITE / "data", db)
    new_ver = db["version"]
    pg.reload()
    pg.wait_for_function(f"document.querySelector('#db-label').textContent.includes('{new_ver}')", timeout=8000)
    ok(True, "database diperbarui sendiri tanpa menekan tombol")
    pg.evaluate("localStorage.setItem('kjp-pref:autoUpdate', 'false')")

    # --- ekspor / impor / CSV
    pg.click("#btn-data")
    with pg.expect_download() as d:
        pg.click("#btn-export")
    path = OUT / "export.json"
    d.value.save_as(str(path))
    ok(json.loads(path.read_text(encoding="utf-8"))["version"] == new_ver, "ekspor database menghasilkan file versi terbaru")
    pg.set_input_files("#import-file", str(ROOT / "docs" / "data" / "journals.json"))
    pg.wait_for_selector("#import-confirm:not([hidden])")
    ok("lebih lama" in pg.inner_text("#import-confirm"), "impor versi lama memberi peringatan")
    pg.click("#imp-yes")
    time.sleep(0.4)
    ok("v" + json.loads((ROOT / "docs/data/version.json").read_text())["version"] + " " in pg.inner_text("#db-label"), "impor file database berhasil dipakai")
    with pg.expect_download() as d2:
        pg.click("#btn-csv")
    csvp = OUT / "hasil.csv"; d2.value.save_as(str(csvp))
    ok(csvp.read_text(encoding="utf-8-sig").startswith('"Peringkat","Jurnal"'), "unduh hasil CSV berfungsi")
    ok(not errs, "tidak ada error JavaScript: " + "; ".join(errs[:3]))

    # --- tampilan HP gelap dengan filter terbuka
    m = b.new_context(viewport={"width": 390, "height": 844}, color_scheme="dark")
    mp = m.new_page(); mp.goto(BASE); mp.wait_for_selector(".card")
    mp.click("#adv summary"); time.sleep(0.2)
    mp.locator("#adv").screenshot(path=str(OUT / "phone-filters.png"))
    mp.locator(".card >> nth=0").screenshot(path=str(OUT / "phone-card.png"))
    top = mp.evaluate("document.querySelector('[data-view=books]').getBoundingClientRect().bottom")
    mp.mouse.wheel(0, 1500); time.sleep(0.3)
    stay = mp.evaluate("document.querySelector('[data-view=books]').getBoundingClientRect().bottom")
    ok(0 < stay < 120 and top < 844, f"tab tetap terlihat di HP walau filter terbuka dan digulir (posisi {round(stay)})")
    mp.click("[data-view=books]")
    ok(mp.locator("#filters").is_hidden() and mp.locator("#book-list .card >> nth=0").bounding_box()["y"] < 844, "tab Buku langsung menampilkan penerbit tanpa filter naskah")
    ok(not mp.evaluate("document.documentElement.scrollWidth > document.documentElement.clientWidth"), "tidak ada scroll horizontal di HP")
    b.close()

srv.shutdown()
print(f"{sum(r for r, _ in results)}/{len(results)} lulus")
