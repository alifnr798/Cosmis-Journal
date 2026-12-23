#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Cari link jurnal yang mati. Hanya melaporkan yang pasti rusak. Situs yang menolak bot (403/429) atau tak terjangkau dari server GitHub
(banyak kampus Indonesia, mis. its.ac.id) tidak dihitung."""
import argparse
import concurrent.futures as cf
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from dbtools import load_db  # noqa: E402

UA = "Mozilla/5.0 (compatible; CosmisJournalLinkCheck/1.0; +https://github.com/alifnr798/Cosmis-Journal)"
# halaman "tidak ditemukan" yang tetap menjawab 200
SOFT_404 = re.compile(r"<(title|h1)[^>]*>[^<]{0,80}(404|not found|tidak ditemukan)|page you requested does not exist", re.I)

# situs jurnal yang diretas lalu diisi iklan judi (contoh: JUMAMA dan Polimesin, Des 2026)
GAMBLING = re.compile(r"slot (?:gacor|online)|situs (?:slot|judi)|judi online|\btogel\b|\bmaxwin\b", re.I)


def hacked(body):
    """-> judi (judul halamannya sendiri situs judi) | disisipi (halaman normal dengan tautan judi tersembunyi) | None"""
    if any(GAMBLING.search(t) for t in re.findall(r"(?is)<(?:title|h1)[^>]*>(.*?)</", body)):
        return "judi"
    return "disisipi" if GAMBLING.search(body) else None


def probe(url, tries=2):
    """-> (status, keterangan); status: ok | judi | disisipi | mati | blokir | gagal"""
    err = ""
    for _ in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "text/html,*/*"})
            with urllib.request.urlopen(req, timeout=30) as r:
                body = r.read(60000).decode("utf-8", "ignore")
                if hacked(body):
                    return hacked(body), r.geturl()[:80]
                return ("mati", "halaman 'tidak ditemukan'") if SOFT_404.search(body) else ("ok", r.geturl())
        except urllib.error.HTTPError as e:
            if e.code in (404, 410):
                return "mati", f"HTTP {e.code}"
            if e.code < 500:
                return "blokir", f"HTTP {e.code}"
            err = f"HTTP {e.code}"
        except urllib.error.URLError as e:
            err = str(e.reason)[:80]
        except Exception as e:
            err = type(e).__name__
    return "gagal", err


def check(db, workers=12):
    js = db["journals"]
    with cf.ThreadPoolExecutor(workers) as ex:
        res = list(ex.map(lambda j: probe(j["url"]), js))
    return [(j, s, d) for j, (s, d) in zip(js, res)]


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default="docs/data/journals.json")
    for j, s, d in check(load_db(ap.parse_args().db)):
        if s != "ok":
            print(f'{s}\t{j["id"]}\t{j["url"]}\t{d}')
