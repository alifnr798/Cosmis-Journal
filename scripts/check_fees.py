#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Buka ulang halaman biaya tiap jurnal dan cocokkan dengan nominal di database.

Nominal masih tertulis -> tanggal cek (fee_checked) diperbarui.
Berbeda                -> dilaporkan untuk dilihat manusia. Biaya TIDAK pernah diubah otomatis.

  python scripts/check_fees.py [--dry-run] [--report laporan.md]
  python scripts/check_fees.py --todo                daftar halaman yang belum dicek 25 hari terakhir
  python scripts/check_fees.py --pages '/x/*.json'   pakai halaman yang sudah diunduh lewat Firecrawl, tanpa internet
"""
import argparse
import concurrent.futures as cf
import datetime as dt
import html
import re
import sys
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from check_links import hacked  # noqa: E402
from dbtools import WIB, bump, finalize_files, load_db, load_pages  # noqa: E402

UA = "CosmisJournal/1.0 (+https://github.com/alifnr798/Cosmis-Journal)"
CUR = r"(?:IDR|Rp\.?|USD|US\$|\$|EUR|€|euros?|CHF|MYR|RM)"
NUM = r"\d+[.,]\d(?=\s?(?:juta|jt)\b)|\d{1,3}(?:[.,\s]\d{3})+(?:[.,]\d{2})?(?!\d)|\d+(?:[.,]\d{2})?(?!\d)"
MONEY = re.compile(rf"{CUR}\W{{0,4}}((?:{NUM})(?:\s?(?:K|ribu|rb|juta|jt)\b)?)|({NUM})\W{{0,3}}{CUR}(?![a-z])", re.I)
FEE = re.compile(r"charge|\bfees?\b|\bAPC\b|biaya", re.I)
FREE = re.compile(
    r"(?:not|n't) (?:charge|require|impose)[^.]{0,60}(?:fee|author|submission|publication|processing)|not charge any fee"
    r"|\bno (?!additional|extra|further)(?:\w+ ){0,4}(?:fees?|charges?|APCs?)\b"
    r"|free of (?:any )?(?:publication fee|costs? for (?:the )?authors)|without any publication fee"
    r"|free of charge for (?:submi|author|publi)|publication in this journal is free|free of article processing"
    r"|(?:publication|publishing|submission|processing)[^.]{0,40}free of charge"
    r"|authors?[^.]{0,20} (?:do(?:es)? not have to pay|are not subject to) any[^.]{0,30}(?:fee|charge)|charges\)? are fully sponsored"
    r"|tidak (?:mengenakan|memungut|dikenakan|membebankan|ada)[^.]{0,40}biaya|tanpa biaya|bebas biaya"
    r"|APC\)? is covered by|platinum open.access|diamond open.access", re.I)


def value(s):
    unit = re.search(r"(k|ribu|rb|juta|jt)$", s.strip(), re.I)
    if unit:  # "500K", "1,5 juta"
        return round(float(re.sub(r"[^\d.]", "", s.replace(",", "."))) * (1e6 if unit[1].lower() in ("juta", "jt") else 1e3))
    s = re.sub(r"(?<=\d)[.,]\d{2}$", "", s.strip())
    return int(re.sub(r"\D", "", s))


def text(page):
    page = re.sub(r"(?is)<(script|style)\b.*?</\1>", " ", page)
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", page)).replace("*", ""))


def verdict(j, page):
    """-> (cocok | beda | tidak terbaca, nominal baru yang tertulis, semua nominal di dekat kata biaya)
    Pengumuman kenaikan tarif biasanya menambah angka baru di samping angka lama, jadi angka yang belum ada
    pada pengecekan sebelumnya (fee_seen) ikut dianggap beda."""
    t = text(page)
    known = {value(x) for x in re.findall(NUM, j["fee_text"])}
    found = [(value(m[1] or m[2]), m) for m in MONEY.finditer(t)]
    near = {v: m[0].strip() for v, m in found if v >= 5 and FEE.search(t[max(0, m.start() - 150):m.end() + 100])}
    same = False
    if j["fee_amount"]:
        want = {int(j["fee_amount"])} if j["fee_amount"] in known or not known else known | {int(j["fee_amount"])}
        if want & {v for v, _ in found if v >= 20}:
            same = True
    elif FREE.search(t) and not set(near) - known:
        same = True
    seen = j.get("fee_seen")
    new = [s for v, s in near.items() if v not in known and not (same and (seen is None or v in seen))]
    return ("beda", ", ".join(new[:4]), None) if new else ("cocok" if same else "tidak terbaca", "", sorted(near))


def pages(j):
    out = [p.strip() for p in (j.get("sources") or "").split(";")]
    out = ["https://" + p if "://" not in p else p for p in out if re.match(r"\S+\.\S+$", p) and "..." not in p and not re.search(r"sinta\.|doaj|jope\.|researcher\.life|\.pdf$", p)]
    return list(dict.fromkeys(out + ([] if out else [j["url"].rstrip("/") + "/about/submissions", j["url"]])))


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "text/html,*/*"})
    with urllib.request.urlopen(req, timeout=40) as r:
        return r.read(2_000_000).decode("utf-8", "ignore")


def check(j):
    """-> (status, keterangan, alamat halaman, nominal terlihat)"""
    best = ("tidak terbaca", "", pages(j)[-1], None)
    for u in pages(j):
        try:
            body = get(u)
            if hacked(body) == "judi":
                return "judi", "", u, None
            s, info, near = verdict(j, body)
            if s == "beda" and u == j["url"]:  # beranda memuat judul artikel dan iklan, bukan halaman biaya
                s = "tidak terbaca"
        except Exception as e:
            s, info, near = "tidak terbuka", str(e)[:80], None
        if s == "cocok":
            return s, info, u, near
        if s == "beda" or best[0] != "beda" and s == "tidak terbuka" and u == pages(j)[-1]:
            best = (s, info, u, None)
    return best


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", default="docs/data/journals.json")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--report")
    ap.add_argument("--todo", action="store_true")
    ap.add_argument("--pages")
    a = ap.parse_args()
    db = load_db(a.db)
    js = [j for j in db["journals"] if j["fee_status"].startswith("Terverifikasi (situs") and j["fee_amount"] is not None]
    now = dt.datetime.now(WIB).date()
    if a.todo:
        limit = (now - dt.timedelta(days=25)).isoformat()
        print("\n".join(f'{j["id"]}\t{pages(j)[0]}' for j in js if (j.get("fee_checked") or "") < limit))
        return
    if a.pages:
        global get
        saved = load_pages(a.pages)
        get = lambda u: saved[u.rstrip("/")]  # noqa: E731
        js = [j for j in js if any(u.rstrip("/") in saved for u in pages(j))]
    with cf.ThreadPoolExecutor(8) as ex:
        res = list(zip(js, ex.map(check, js)))
    today = now.isoformat()
    by = lambda s: [(j, i, u) for j, (st, i, u, _) in res if st == s]  # noqa: E731
    for j, (s, _, u, near) in res:
        if s != "cocok":
            continue
        j["fee_checked"], j["fee_seen"] = today, near
        j["sources"] = j.get("sources") or u
    n = len(by("cocok"))
    old = lambda j: f'terakhir dicek {j["fee_checked"]}' if j.get("fee_checked") else "belum punya tanggal cek"  # noqa: E731
    out = [f"### Biaya: {n} dari {len(js)} halaman masih sama dengan database", ""]
    if by("judi"):
        out += ["**Menampilkan situs judi, kemungkinan diretas:**", ""] + [f'- {j["name"]}: `{u}`' for j, _, u in by("judi")] + [""]
    out += ["**Mungkin berubah, tolong dibuka:**", ""] + [f'- [{j["name"]}]({u}): database "{j["fee_text"][:90]}", halaman menyebut {i}' for j, i, u in by("beda")] + [""]
    out += ["**Tidak bisa dicek otomatis** (situs menolak, mati, atau nominalnya tidak terbaca):", ""]
    out += [f'- [{j["name"]}]({u}): {i or s}; {old(j)}' for s in ("tidak terbuka", "tidak terbaca") for j, i, u in by(s)]
    print("\n".join(out))
    if a.report:
        Path(a.report).write_text("\n".join(out) + "\n", encoding="utf-8")
    if n and not a.dry_run:
        bump(db, [], f"Pengecekan biaya: halaman {n} jurnal dibuka ulang dan masih sesuai.")
        finalize_files(Path(a.db).parent, db)


if __name__ == "__main__":
    main()
