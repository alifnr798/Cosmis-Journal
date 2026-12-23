#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Samakan level SINTA dengan portal resmi sinta.kemdiktisaintek.go.id, dicocokkan lewat ISSN.

  python scripts/update_sinta.py               periksa dan tulis perubahan
  python scripts/update_sinta.py --dry-run     hanya laporkan

Portal menolak server GitHub Actions (HTTP 403), jadi skrip ini dijalankan dari komputer sendiri.
"""
import argparse
import datetime as dt
import html
import re
import sys
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from dbtools import WIB, bump, diff_journals, finalize_files, load_db  # noqa: E402

PORTAL = "https://sinta.kemdiktisaintek.go.id/journals"
TIER = {"S1": "S12", "S2": "S12", "S3": "S34", "S4": "S34", "S5": "S56", "S6": "S56"}
UA = "CosmisJournal/1.0 (+https://github.com/alifnr798/Cosmis-Journal)"


def norm(issn):
    return re.sub(r"[^0-9X]", "", str(issn or "").upper())


def parse(page):
    """Hasil pencarian portal -> [{id, name, issn: {..}, level}]"""
    out = []
    for block in page.split('class="affil-name')[1:]:
        head = re.search(r'journals/profile/(\d+)">\s*(.*?)\s*<', block, re.S)
        level = re.search(r'num-stat accredited">.*?</i>\s*(S[1-6])\b', block, re.S)
        issn = {norm(x) for x in re.findall(r"[PE]-ISSN : ([0-9Xx-]+)", block)} - {"", "0"}
        if head:
            out.append({"id": head[1], "name": html.unescape(head[2]), "issn": issn, "level": level and level[1]})
    return out


def valid_until(page):
    """Halaman profil -> tahun terakhir di tabel History Accreditation (batas berlaku), atau None"""
    table = page.partition("History Accreditation")[2].partition("</table>")[0]
    years = [int(y) for y in re.findall(r"<small>\s*(20\d\d)\s*</small>", table)]
    return max(years, default=None)


def fetch(path):
    req = urllib.request.Request(PORTAL + path, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=40) as r:
        return r.read().decode("utf-8", "ignore")


def apply_level(j, level, until, today):
    """Satu-satunya tempat level SINTA ditulis, supaya tier, level, masa berlaku, dan sumbernya selalu selaras.
    Kedaluwarsa tidak ditulis di sini: aplikasi menghitungnya dari sinta_until dan tahun berjalan."""
    j["sinta"], j["sinta_until"], j["tier"] = level, until, TIER[level]
    j["sinta_status"] = f"Portal SINTA, {today}"
    rest = [x.strip() for x in (j.get("index") or "").split(",") if x.strip() and "sinta" not in x.lower()]
    j["index"] = ", ".join([f"SINTA {level[1:]} (berlaku s.d. {until})"] + rest)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", default="docs/data/journals.json")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    before, db = load_db(a.db), load_db(a.db)
    today = dt.datetime.now(WIB).date().isoformat()
    seen, failed, missing = 0, [], []
    for j in db["journals"]:
        if not j["tier"].startswith("S") or not j.get("issn"):
            continue
        hit, until = None, None
        for issn in j["issn"]:
            try:
                hit = next((r for r in parse(fetch(f"?q={norm(issn)}")) if norm(issn) in r["issn"] and r["level"]), None)
                if hit:
                    until = valid_until(fetch(f'/profile/{hit["id"]}'))
            except Exception as e:  # portal sering lambat: lewati, jangan ubah data
                failed.append(f'{j["name"]}: {e}')
                break
            time.sleep(1)
            if hit:
                break
        if hit and until:
            seen += 1
            if (hit["level"], until) != (j.get("sinta"), j.get("sinta_until")):
                apply_level(j, hit["level"], until, today)
        elif not failed or not failed[-1].startswith(j["name"]):
            missing.append(j["name"])
    print(f"Portal SINTA: {seen} jurnal ditemukan, {len(failed)} gagal diakses")
    print("\n".join("- " + f for f in failed[:20]))
    print("Tidak ditemukan: " + ("; ".join(missing) or "tidak ada"))
    items = diff_journals(before, db)
    print("\n".join(f'- {i["journal"]}: {i.get("field")} {i.get("old")} -> {i.get("new")}' for i in items))
    if items and not a.dry_run:
        bump(db, items, "Level SINTA disamakan dengan portal SINTA resmi.", sources=[PORTAL])
        finalize_files(Path(a.db).parent, db)


if __name__ == "__main__":
    main()
