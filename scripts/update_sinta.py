#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Samakan level SINTA dengan portal resmi sinta.kemdiktisaintek.go.id, dicocokkan lewat sinta_id (dari ISSN).

  python scripts/update_sinta.py               periksa dan tulis perubahan
  python scripts/update_sinta.py --dry-run     hanya laporkan
  python scripts/update_sinta.py --todo        daftar halaman profil yang perlu dilihat lagi
  python scripts/update_sinta.py --pages '/x/*.json'   pakai halaman yang sudah diunduh lewat Firecrawl

Portal menolak server GitHub Actions (HTTP 403), jadi skrip ini dijalankan dari komputer sendiri.
"""
import argparse
import datetime as dt
import re
import sys
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from dbtools import WIB, bump, diff_journals, finalize_files, load_db, load_pages  # noqa: E402

PORTAL = "https://sinta.kemdiktisaintek.go.id/journals"
TIER = {"S1": "S12", "S2": "S12", "S3": "S34", "S4": "S34", "S5": "S56", "S6": "S56"}
UA = "CosmisJournal/1.0 (+https://github.com/alifnr798/Cosmis-Journal)"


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


def parse_profile(page):
    """Halaman profil (HTML atau markdown Firecrawl) -> (level, tahun terakhir berlaku)"""
    level = re.search(r"Sinta (\d)(?:<[^>]+>|\s)*Current Acreditation", page)
    table = page.partition("History Accreditation")[2]
    if "</table>" in table:
        return level and "S" + level[1], valid_until(page)
    row = re.search(r"^\|(?: *20\d\d *\|)+", table, re.M)
    return level and "S" + level[1], max(map(int, re.findall(r"20\d\d", row[0])), default=None) if row else None


def due(j, today):
    """Perlu dilihat lagi: akreditasi habis atau berakhir tahun ini, atau terakhir dicek hampir setahun lalu."""
    seen = re.search(r"\d{4}-\d\d-\d\d", str(j.get("sinta_status")))
    return j["sinta_until"] <= today.year or not seen or (today - dt.date.fromisoformat(seen[0])).days > 330


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", default="docs/data/journals.json")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--todo", action="store_true")
    ap.add_argument("--pages")
    a = ap.parse_args()
    before, db = load_db(a.db), load_db(a.db)
    today = dt.datetime.now(WIB).date()
    js = [j for j in db["journals"] if j.get("sinta_id")]
    if a.todo:
        print("\n".join(f'{j["id"]}\t{PORTAL}/profile/{j["sinta_id"]}' for j in js if due(j, today)))
        return
    saved = load_pages(a.pages) if a.pages else None
    seen, failed = 0, []
    for j in js:
        path = f'/profile/{j["sinta_id"]}'
        if saved is not None and PORTAL + path not in saved:
            continue
        try:
            level, until = parse_profile(saved[PORTAL + path] if saved is not None else fetch(path))
            if not level or not until:
                raise ValueError("level atau masa berlaku tidak terbaca")
        except Exception as e:  # portal sering lambat: lewati, jangan ubah data
            failed.append(f'{j["name"]}: {e}')
            continue
        finally:
            if saved is None:
                time.sleep(1)
        seen += 1
        apply_level(j, level, until, today.isoformat())
    print(f"Portal SINTA: {seen} jurnal terbaca, {len(failed)} gagal")
    print("\n".join("- " + f for f in failed))
    items = diff_journals(before, db)
    print("\n".join(f'- {i["journal"]}: {i.get("field")} {i.get("old")} -> {i.get("new")}' for i in items))
    if seen and not a.dry_run:
        bump(db, items, f"Level dan masa berlaku SINTA {seen} jurnal dicek ulang di portal resmi.", sources=[PORTAL])
        finalize_files(Path(a.db).parent, db)


if __name__ == "__main__":
    main()
