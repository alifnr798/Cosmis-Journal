# -*- coding: utf-8 -*-
"""Uji logika pembaruan dengan respons tiruan (tanpa internet). Jalankan: python tests/test_update.py"""
import json, shutil, sys, tempfile, urllib.parse
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import update_db  # noqa: E402
import check_fees  # noqa: E402
import finalize_db  # noqa: E402
import update_sinta  # noqa: E402
import validate_db  # noqa: E402


JAREE = "JAREE (Journal on Advanced Research in Electrical Engineering)"
JAREE_ISSN = next(j for j in json.loads((ROOT / "docs/data/journals.json").read_text(encoding="utf-8"))["journals"]
                  if j["name"] == JAREE)["issn"][0]


class FakeHttp:
    email = ""

    def __init__(self):
        self.errors = []
        self.calls = []

    def get_json(self, url, params=None):
        self.calls.append((url, params))
        p = params or {}
        if url.startswith("https://api.openalex.org/sources"):
            if "filter" in p and p["filter"].startswith("issn:"):
                return {"results": [
                    {"id": "S1", "display_name": "Ocean Engineering", "issn": ["0029-8018", "1873-5258"], "apc_usd": 4030},
                    {"id": "S2", "display_name": "Polish Maritime Research", "issn": ["1233-2585", "2083-7429"]},
                    {"id": "S3", "display_name": "Totally Different Journal", "issn": ["1001-6058"]},
                    {"id": "S4", "display_name": "Journal of Ocean Engineering and Science", "issn": ["2468-0133"],
                     "apc_prices": [{"price": 1990, "currency": "USD"}]},
                    {"id": "S5", "display_name": "Journal of Marine Science and Technology", "issn": ["0948-4280", "1437-8213"]},
                ]}
            if "search" in p:
                if p["search"] == "ocean engineering":
                    return {"results": [{"id": "S9", "display_name": "Marine Robotics Letters", "issn": ["1234-5679"],
                                         "issn_l": "1234-5679", "works_count": 120, "is_oa": True, "apc_usd": 900,
                                         "host_organization_name": "Contoh Press"}]}
                return {"results": []}
        if url.startswith("https://doaj.org/api/search/journals/"):
            q = urllib.parse.unquote(url.rsplit("/", 1)[1])
            table = {
                "issn:1233-2585": {"apc": {"has_apc": True, "max": [{"price": 600, "currency": "EUR"}]}},
                "issn:2468-0133": {"apc": {"has_apc": True, "max": [{"price": 2000, "currency": "USD"}]}},
                "issn:1848-3305": {"apc": {"has_apc": False}},
                "issn:1829-8370": {"apc": {"has_apc": False}},
                f"issn:{JAREE_ISSN}": {"apc": {"has_apc": False}},
            }
            if q in table:
                return {"results": [{"bibjson": table[q]}]}
            return {"results": []}
        if url.startswith("https://api.crossref.org/journals/0948-4280/works"):
            items = []
            for k in range(30):
                rec = 150 + k * 4
                items.append({"DOI": f"10.1/x{k}", "assertion": [
                    {"name": "received", "value": "1 January 2025"},
                    {"name": "accepted", "value": (__import__("datetime").date(2025, 1, 1) + __import__("datetime").timedelta(days=rec)).strftime("%d %B %Y")}]})
            return {"message": {"items": items}}
        if url.startswith("https://api.crossref.org/"):
            return {"message": {"items": []}}
        return None


def by_name(db, name):
    return next(j for j in db["journals"] if j["name"] == name)


def main():
    tmp = Path(tempfile.mkdtemp())
    shutil.copytree(ROOT / "docs" / "data", tmp / "data")
    dbp = tmp / "data" / "journals.json"
    sc = tmp / "scimago.csv"
    sc.write_text("Rank;Sourceid;Title;Type;Issn;SJR;SJR Best Quartile\n"
                  "1;1;Ocean Engineering;journal;00298018, 18735258;1,2;Q1\n"
                  "2;2;Ships and Offshore Structures;journal;17445302, 1754212X;0,6;Q1\n"
                  "3;3;Marine Hull Dynamics Review;journal;99999999;0,4;Q2\n", encoding="utf-8")
    before = json.loads(dbp.read_text(encoding="utf-8"))
    # uji pengaman teks "berbayar" secara terpisah dari pengaman "sudah dicek manual"
    by_name(before, JAREE)["fee_status"] = "Perlu cek"
    by_name(before, "Journal of Ocean Engineering and Science")["fee_status"] = "Perlu cek"
    dbp.write_text(json.dumps(before, ensure_ascii=False, indent=1), encoding="utf-8")
    up = update_db.main(["--db", str(dbp), "--report", str(tmp / "r.md"), "--scimago", str(sc), "--scimago-year", "2025"],
                        http=FakeHttp())
    after = json.loads(dbp.read_text(encoding="utf-8"))
    ver = json.loads((tmp / "data" / "version.json").read_text(encoding="utf-8"))
    js = (tmp / "data" / "journals.js").read_text(encoding="utf-8")
    report = (tmp / "r.md").read_text(encoding="utf-8")

    checks = []
    def ok(cond, msg):
        checks.append((bool(cond), msg))

    ok(after["seq"] == before["seq"] + 1, "nomor urut versi naik satu")
    ok(ver["seq"] == after["seq"] and ver["hash"] == after["hash"], "version.json ikut diperbarui")
    ok(f'"seq":{after["seq"]}' in js, "journals.js (database bawaan) ikut diperbarui")
    ok(after["changelog"][-1]["items"], "catatan 'Apa yang berubah' terisi")
    joes = by_name(after, "Journal of Ocean Engineering and Science")
    ok(joes["fee_amount"] == 2000 and joes["fee_currency"] == "USD" and "DOAJ" in joes["fee_status"], "APC dari DOAJ diterapkan untuk jurnal OA yang biayanya belum pasti")
    toms = by_name(after, "Transactions on Maritime Science (ToMS)")
    ok(toms["fee_amount"] == 0, "DOAJ 'tanpa APC' diterapkan")
    pmr = by_name(after, "Polish Maritime Research")
    ok(pmr["fee_amount"] == 500 and pmr["fee_currency"] == "EUR", "biaya hasil cek manual situs TIDAK ditimpa DOAJ")
    ok(any("Polish Maritime Research" in r for r in up.review), "konflik biaya masuk daftar tinjauan")
    ok(any("Journal of Hydrodynamics" in r and "ISSN tidak cocok" in r for r in up.review), "ISSN yang namanya tidak cocok ditandai")
    hyd = by_name(after, "Journal of Hydrodynamics")
    ok(hyd == by_name(before, "Journal of Hydrodynamics"), "jurnal dengan ISSN tidak cocok tidak diperbarui")
    ok(by_name(after, JAREE)["fee_amount"] is None and any("DOAJ bilang gratis" in r and "JAREE" in r for r in up.review),
       "jurnal yang diketahui berbayar TIDAK diubah menjadi gratis oleh DOAJ")
    ok("rahasia" not in update_db.Http.safe("https://x/?api_key=rahasia&mailto=a@b.c") and "a@b.c" not in update_db.Http.safe("https://x/?mailto=a@b.c"),
       "email dan kunci API tidak bocor ke laporan")
    jst = by_name(after, "Journal of Marine Science and Technology (JASNAOE)")
    ok("Crossref" in jst["review_status"] and 5.5 <= jst["accept_months"][0] <= 6.5, f"waktu review dihitung dari Crossref ({jst['accept_months']})")
    sos = by_name(after, "Ships and Offshore Structures")
    ok(sos["tier"] == "Q1" and sos["quartile"] == "Q1" and "2025" in sos["quartile_src"], "kuartil Scimago diterapkan")
    ok(any(c["name"] == "Marine Hull Dynamics Review" for c in up.candidates), "jurnal baru dari Scimago diusulkan sebagai kandidat")
    ok(any(c["name"] == "Marine Robotics Letters" for c in up.candidates), "jurnal baru dari OpenAlex diusulkan sebagai kandidat")
    ok(not any(j["name"] == "Marine Robotics Letters" for j in after["journals"]), "kandidat tidak langsung ditambahkan")
    ok(by_name(after, "Ocean Engineering")["issn_status"].startswith("Resurchify"), "status ISSN yang sudah bersumber tidak diubah")
    ok("## Perubahan yang diterapkan" in report and "## Perlu ditinjau manual" in report and "## Kandidat jurnal baru" in report, "laporan PR lengkap")

    # edit manual -> finalize
    prev = tmp / "prev.json"
    shutil.copy(dbp, prev)
    d = json.loads(dbp.read_text(encoding="utf-8"))
    by_name(d, "Jurnal Teknik Perkapalan (Undip)")["sinta"] = "S4"
    by_name(d, "Jurnal Teknik Perkapalan (Undip)")["tier"] = "S34"
    dbp.write_text(json.dumps(d, ensure_ascii=False, indent=1), encoding="utf-8")
    finalize_db.main(["--db", str(dbp), "--prev", str(prev), "--summary", "Uji edit manual"])
    d2 = json.loads(dbp.read_text(encoding="utf-8"))
    last = d2["changelog"][-1]
    ok(d2["seq"] == after["seq"] + 1 and any(i.get("field") == "SINTA" and i.get("new") == "S4" for i in last["items"]), "edit manual tercatat otomatis di changelog")
    ok(finalize_db.main(["--db", str(dbp)]) is False, "finalize kedua tanpa perubahan tidak menaikkan versi")
    # validasi menangkap salah ketik
    bad = json.loads(dbp.read_text(encoding="utf-8"))
    bad["journals"][0]["tier"] = "Q5"
    ok(any("tier 'Q5'" in e for e in finalize_db.validate(bad)), "validasi menangkap tier yang salah")

    # portal SINTA dan gerbang data (potongan HTML asli portal)
    ok(update_sinta.parse_profile('<div class="stat-num">Sinta 2</div> <div class="stat-text">Current Acreditation</div> <small>History Accreditation</small>'
                                  '<table><td><small> 2023</small></td><td><small> 2024</small></td></table><small> 2031</small>') == ("S2", 2024)
       and update_sinta.parse_profile("Sinta 1\n\nCurrent Acreditation\n\nHistory Accreditation\n\n|  |  |\n| --- | --- |\n| 2025 | 2026 |\n|  |  |") == ("S1", 2026),
       "level dan masa berlaku terbaca dari HTML portal maupun markdown Firecrawl")
    ok(update_sinta.valid_until("<small> 2030</small> History Accreditation <table><small> 2023</small><small> 2024</small></table><small> 2031</small>") == 2024,
       "batas akreditasi dibaca dari tabel riwayat saja")
    real = json.loads((ROOT / "docs/data/journals.json").read_text(encoding="utf-8"))
    fx, good = real["fx_per_usd"], by_name(real, "Zona Laut: Journal of Ocean Science and Technology Innovation")
    good = {**good, "issues_per_year": 2}
    ok(validate_db.check(good, fx) == [] and validate_db.check_new(good) == [], "jurnal bersumber lengkap lolos gerbang")
    for change, why in [({"sinta_status": "Perlu konfirmasi"}, "portal SINTA"), ({"sinta_until": None}, "masa berlaku"), ({"issn": ["2549-1327"]}, "ISSN tidak sah"),
                        ({"fee_amount": 6000}, "janggal"), ({"tier": "S12"}, "tidak cocok")]:
        ok(any(why in e for e in validate_db.check({**good, **change}, fx)), f"gerbang menolak data salah: {why}")
    ok(any("biaya belum dibaca" in e for e in validate_db.check_new({**good, "fee_status": "Terverifikasi otomatis (DOAJ, 2026-12-01)"})),
       "jurnal baru yang biayanya hanya dari DOAJ ditolak")
    ok(any("sources" in e for e in validate_db.check_new({**good, "sources": None})), "jurnal baru tanpa alamat sumber ditolak")
    pub = json.loads((ROOT / "docs/data/journals.json").read_text(encoding="utf-8"))["publishers"]
    ok(not any(validate_db.check_publisher(p) for p in pub) and validate_db.check_publisher({**pub[0], "fee_amount": 100}) and validate_db.check_publisher({**pub[0], "sources": []}),
       "penerbit buku: data sah, 'Gratis' dengan nominal dan tanpa sumber ditolak")
    ok(any("edisi" in e for e in validate_db.check_new({**good, "issues_per_year": None})), "jurnal baru tanpa jumlah edisi per tahun ditolak")

    # pengecekan biaya bulanan, dengan kalimat dari situs aslinya
    fee = lambda amount, txt, page, **k: check_fees.verdict({"fee_amount": amount, "fee_text": txt, **k}, page)[0]  # noqa: E731
    resti = "<p>The current Article Processing Charge (APC): IDR 5,000,000-. New policy: <b>IDR 8,500,000</b> for domestic authors</p>"
    ok(fee(200, "APC USD 200", resti) == "beda", "RESTI: nominal lama USD 200 ketahuan sudah berubah")
    ok(fee(8500000, "APC Rp8.500.000", resti) == "cocok", "RESTI: nominal yang benar dianggap cocok")
    ok(fee(5000000, "APC Rp5.000.000", resti, fee_seen=[5000000]) == "beda", "pengumuman kenaikan ketahuan walau tarif lama masih tertulis")
    ok(fee(0, "Gratis", "Biaya publikasi (APC) sebesar IDR 750,000 per artikel") == "beda", "jurnal gratis yang jadi berbayar ketahuan")
    ok(fee(0, "Gratis", "Content is freely available without charge to the user or institution.") == "tidak terbaca",
       "gratis untuk pembaca tidak dianggap gratis untuk penulis")
    ok(fee(500000, "Rp500.000", "<b>Article Processing Charge:</b> IDR 500K") == "cocok" and fee(2500000, "Rp2,5 juta", "Biaya publikasi Rp 2,5 juta") == "cocok", "500K dan 2,5 juta terbaca")
    ok(not check_fees.FREE.search("figures will appear in color at no additional charge") and check_fees.FREE.search("there are no article processing charges"),
       "'tanpa biaya tambahan' untuk gambar warna tidak dibaca sebagai jurnal gratis")
    ok(check_fees.hacked("<title>NATSU88 : Situs Slot Gacor Resmi</title>") == "judi" and check_fees.hacked("<title>CFD Letters</title><a>slot maxwin</a>") == "disisipi"
       and check_fees.hacked("<title>Slotted propeller, time slot allocation</title>") is None, "situs judi dikenali tanpa salah tuduh istilah teknik")
    ok(all(fee(0, "Gratis", t) == "cocok" for t in ("Publishing of papers is free of any costs for the authors.", "in world databases, free of publication fee, open access",
       "Authors do not have to pay any open access publication fee permanently.", "The authors are not subject to any publication fees.",
       "The open access fees (article-processing charges) are fully sponsored by Tsinghua University, China.")),
       "pernyataan gratis dari Technische Mechanik, KeAi, dan lainnya dikenali")
    ok(fee(0, "Gratis", "Jurnal ini tidak mengenakan biaya pemrosesan dan publikasi") == "cocok", "pernyataan gratis untuk penulis dikenali")

    for passed, msg in checks:
        print(("LULUS " if passed else "GAGAL ") + msg)
    print(f"{sum(p for p, _ in checks)}/{len(checks)} lulus")
    print("--- cuplikan laporan ---")
    print(report[:1800])
    return all(p for p, _ in checks)


if __name__ == "__main__":
    sys.exit(0 if main() else 1)
