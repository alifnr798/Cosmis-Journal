#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Perbarui kuartil Scopus dan riwayatnya dari data SCImago Journal Rank semua tahun.

Sumber: paket terbuka sjrdata (github.com/ikashnitsky/sjrdata) yang menghimpun unduhan resmi scimagojr.com.
Dicocokkan lewat ISSN. Butuh pyarrow.  python scripts/update_sjr.py [--parquet berkas.parquet]
"""
import argparse
import re
import sys
import tempfile
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from dbtools import WIB, bump, diff_journals, finalize_files, load_db  # noqa: E402

URL = "https://raw.githubusercontent.com/ikashnitsky/sjrdata/main/data-raw/sjr-journal/sjr_journals-{}.parquet"
YEARS = 8
STOP_NOTE = "PERINGATAN Scopus: Scopus berhenti mengindeks jurnal ini (cakupan terakhir {}). Artikel baru tidak dihitung sebagai publikasi Scopus."


def norm(issn):
    return re.sub(r"[^0-9X]", "", str(issn).upper())


def download():
    now = datetime.now(WIB).year
    for y in (now + 1, now, now - 1):
        dst = Path(tempfile.gettempdir()) / f"sjr-{y}.parquet"
        try:
            urllib.request.urlretrieve(URL.format(y), dst)
            return dst
        except urllib.error.HTTPError as e:
            if e.code != 404:
                raise
    sys.exit("Berkas sjrdata tidak ditemukan; kuartil tidak diubah.")


def read(path):
    """-> {issn: [baris per tahun]}, tahun terbaru"""
    import pyarrow.compute as pc
    import pyarrow.parquet as pq
    cols = ["year", "title", "issn", "sjr", "sjr_best_quartile", "total_docs_year", "coverage"]
    t = pq.read_table(path, columns=cols)
    last = int(float(pc.max(pc.cast(t["year"], "double")).as_py()))
    t = t.filter(pc.greater(pc.cast(t["year"], "double"), last - YEARS))
    by = {}
    for r in t.to_pylist():
        r["year"] = int(float(r["year"]))
        for i in str(r["issn"]).split(","):
            by.setdefault(norm(i), []).append(r)
    return by, last


def apply(db, by, last):
    review = []
    for j in db["journals"]:
        if j["tier"] == "PROC":
            continue
        rows = next((by[norm(i)] for i in j.get("issn") or [] if norm(i) in by), None)
        if not rows:
            if j["tier"] in ("Q1", "Q2", "Q3", "Q4"):
                review.append(f'{j["name"]}: ISSN {j.get("issn")} tidak ada di SJR {last}')
            continue
        rows = sorted({r["year"]: r for r in rows}.values(), key=lambda r: r["year"])
        now = rows[-1]
        q = now["sjr_best_quartile"] if now["sjr_best_quartile"] in ("Q1", "Q2", "Q3", "Q4") else None
        j["sjr_hist"] = [[r["year"], r["sjr_best_quartile"], round(r["sjr"], 3)] for r in rows
                         if r["sjr_best_quartile"] in ("Q1", "Q2", "Q3", "Q4") and r["sjr"]]
        if "(discontinued)" in now["title"].lower():
            j["scopus_stop"] = str(now["coverage"])[-4:]
        elif now["year"] < last and not j.get("scopus_stop"):
            j["scopus_stop"] = str(now["coverage"])[-4:]
        if j.get("scopus_stop"):
            j["quartile"] = None
            j["quartile_src"] = f"Tidak lagi terindeks Scopus (cakupan terakhir {j['scopus_stop']})"
            if not j["tier"].startswith("S"):
                j["tier"] = "X"
            j["index"] = re.sub(r"(?<!dulu )Scopus", "dulu Scopus", j.get("index") or "Scopus")
            db.get("picks", {}).pop(j["id"], None)
            if "PERINGATAN" not in (j.get("note") or ""):
                j["note"] = " ".join(filter(None, [j.get("note"), STOP_NOTE.format(j["scopus_stop"])]))
        elif q:
            j["quartile"], j["quartile_src"] = q, f"SJR {last} (Scimago)"
            if not j["tier"].startswith("S"):
                j["tier"] = q
            if "scopus" not in (j.get("index") or "").lower():
                j["index"] = ", ".join(filter(None, ["Scopus", j.get("index")]))
    return review


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", default="docs/data/journals.json")
    ap.add_argument("--parquet")
    ap.add_argument("--no-write", action="store_true")
    a = ap.parse_args()
    before, db = load_db(a.db), load_db(a.db)
    by, last = read(a.parquet or download())
    review = apply(db, by, last)
    items = diff_journals(before, db)
    print(f"SJR {last}: {sum('sjr_hist' in j for j in db['journals'])} jurnal cocok, {len(items)} perubahan")
    print("\n".join("- tinjau: " + r for r in review))
    if a.no_write or db["journals"] == before["journals"]:
        return
    bump(db, items, f"Kuartil Scopus dan riwayatnya disamakan dengan SJR {last} (Scimago).", sources=["Scimago Journal Rank via sjrdata"])
    finalize_files(Path(a.db).parent, db)


if __name__ == "__main__":
    main()
