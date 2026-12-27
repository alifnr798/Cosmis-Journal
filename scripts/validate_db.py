#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Pemeriksaan wajib database. Dijalankan di tiap Pull Request; gagal = tidak boleh digabung.

Semua jurnal : format benar, ISSN sah, peringkat punya sumber yang cocok, nominal biaya masuk akal.
Jurnal baru  : ISSN ada, terindeks (SJR atau portal SINTA), dan biaya sudah dibaca di situs jurnalnya.

  python scripts/validate_db.py [--base journals.json versi lama]
"""
import argparse
import datetime as dt
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from dbtools import load_db  # noqa: E402
from update_sinta import TIER  # noqa: E402

TIERS = {"Q1", "Q2", "Q3", "Q4", "Q?", "S12", "S34", "S56", "S?", "X", "PROC"}
SITE = re.compile(r"^Terverifikasi \((situs|daftar)", re.I)


def issn_ok(issn):
    s = re.sub(r"[^0-9X]", "", str(issn).upper())
    return len(s) == 8 and "X" not in s[:7] and sum((8 - i) * (10 if c == "X" else int(c)) for i, c in enumerate(s)) % 11 == 0


def check(j, fx):
    """-> daftar kesalahan yang berlaku untuk semua jurnal"""
    e = []
    if j["tier"] not in TIERS:
        e.append(f'tier tidak dikenal: {j["tier"]}')
    if not re.match(r"https?://[^\s/]+\.[^\s/]+", j.get("url") or ""):
        e.append("link tidak sah")
    e += [f"ISSN tidak sah: {i}" for i in j.get("issn") or [] if not issn_ok(i)]
    if j["tier"] in ("Q1", "Q2", "Q3", "Q4"):
        if not str(j.get("quartile_src")).startswith("SJR ") or not j.get("sjr_hist"):
            e.append("kuartil tanpa sumber SJR")
        elif j["sjr_hist"][-1][1] != j["tier"] or j.get("quartile") != j["tier"]:
            e.append(f'kuartil {j["tier"]} tidak sama dengan SJR {j["sjr_hist"][-1][1]}')
        if j.get("scopus_stop"):
            e.append("sudah keluar dari Scopus tetapi masih berkuartil")
    if j["tier"] in ("S12", "S34", "S56"):
        if TIER.get(j.get("sinta")) != j["tier"]:
            e.append(f'tier {j["tier"]} tidak cocok dengan level {j.get("sinta")}')
        if not str(j.get("sinta_status")).startswith("Portal SINTA"):
            e.append("level SINTA tidak bersumber dari portal SINTA")
        if not isinstance(j.get("sinta_until"), int):
            e.append("masa berlaku akreditasi SINTA (sinta_until) kosong")
        if not j.get("sinta_id"):
            e.append("sinta_id kosong (angka di alamat profil jurnal di portal SINTA)")
    if j["tier"] == "S?" and not str(j.get("sinta_status")).startswith("Tidak ditemukan di portal SINTA"):
        e.append("tier S? hanya untuk jurnal yang sudah dicari dan tidak ada di portal SINTA")
    a, cur = j.get("fee_amount"), j.get("fee_currency")
    if a is not None and a > 0:
        if cur not in fx:
            e.append(f"kurs {cur} tidak ada")
        elif not 2.5 <= a / fx[cur] <= 15000:
            e.append(f"nominal biaya janggal: {a} {cur}")
    if a == 0 and not re.search(r"gratis|tanpa|tidak ada|free", j.get("fee_text") or "", re.I):
        e.append("nominal 0 tetapi keterangan biaya tidak menyebut gratis")
    m = j.get("accept_months") or []
    if len(m) != 2 or m[0] > m[1]:
        e.append("waktu review tidak sah")
    return e


def check_new(j):
    """-> syarat tambahan untuk jurnal yang baru dimasukkan"""
    e = []
    if not j.get("issn"):
        e.append("ISSN wajib diisi")
    if j["tier"] in ("Q?", "S?", "X"):
        e.append("belum terbukti terindeks Scopus maupun SINTA")
    if not SITE.match(j.get("fee_status") or ""):
        e.append("biaya belum dibaca di situs jurnal")
    if not j.get("sources"):
        e.append("kolom sources wajib berisi alamat halaman yang dibaca")
    if j["tier"] != "PROC" and not isinstance(j.get("issues_per_year"), int):
        e.append("jumlah edisi per tahun (issues_per_year) belum diisi")
    return e


def check_publisher(p):
    """-> kesalahan pada satu penerbit buku"""
    e = [f"{k} kosong" for k in ("name", "org", "fit", "rating", "rating_src", "fee_text", "fee_src", "time", "freq", "needs", "checked") if not p.get(k)]
    if p.get("origin") not in ("nasional", "internasional"):
        e.append("origin harus nasional atau internasional")
    if not p.get("sources") or not all(re.match(r"https?://", u) for u in [p.get("url") or "", *(p.get("sources") or [])]):
        e.append("url dan sources wajib berupa alamat web")
    if (p.get("fee_amount") == 0) != p.get("fee_text", "").startswith("Gratis"):
        e.append("nominal 0 dan tulisan Gratis harus sejalan")
    if p.get("fee_amount") is not None and not p.get("fee_ok") and not p.get("fee_src", "").startswith("disimpulkan"):
        e.append("nominal biaya diisi padahal belum dibaca di sumbernya")
    return e


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default="docs/data/journals.json")
    ap.add_argument("--base")
    a = ap.parse_args()
    db = load_db(a.db)
    js = db["journals"]
    old = {j["id"] for j in load_db(a.base)["journals"]} if a.base else {j["id"] for j in js}
    bad = [(j["name"], m) for j in js for m in check(j, db["fx_per_usd"]) + ([] if j["id"] in old else check_new(j))]
    bad += [(p.get("name") or p.get("id"), m) for p in db.get("publishers", []) for m in check_publisher(p)]
    if len({j["id"] for j in js}) != len(js):
        bad.append(("database", "id ganda"))
    fee = sum(bool(SITE.match(j.get("fee_status") or "")) for j in js)
    print(f"{len(js)} jurnal, {sum(j['id'] not in old for j in js)} baru. Biaya sudah dibaca di situs: {fee}. Kesalahan: {len(bad)}")
    print("\n".join(f"- {n}: {m}" for n, m in bad))
    due = [j["name"] for j in js if (j.get("sinta_until") or 9999) <= dt.date.today().year]
    print(f"Cek ulang di portal SINTA (akreditasi habis atau berakhir tahun ini): {len(due)}. " + "; ".join(due))
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
