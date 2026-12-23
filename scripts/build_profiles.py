#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Bangun profil topik tiap jurnal dari judul artikel yang benar-benar terbit (Crossref).

Hasil: docs/data/profiles.js, dipakai aplikasi untuk mencocokkan naskah pengguna secara offline.
  python scripts/build_profiles.py                      tarik dari Crossref lalu tulis profil
  python scripts/build_profiles.py --save-corpus c.json simpan juga judul mentah (untuk evaluasi)
  python scripts/build_profiles.py --corpus c.json      pakai judul yang sudah ditarik
"""
import argparse
import datetime as dt
import html
import json
import math
import os
import re
import sys
import unicodedata
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from dbtools import WIB, load_db  # noqa: E402

TODAY = dt.datetime.now(WIB).date()
TOP_TERMS = 150
MIN_TITLES = 25
ROWS = 400
SKIP_TITLE = re.compile(r"^(editorial|front ?matter|back ?matter|erratum|corrigendum|correction|retract|table of contents|"
                        r"cover|index|preface|masthead|guest editorial|issue information|daftar isi|kata pengantar)", re.I)
# Kata umum judul ilmiah (Inggris + Indonesia); tidak membedakan topik. Harus sama dengan yang dipakai app.js (ikut diekspor).
STOP = set("""a an and are as at based be between by can during for from has have in into is it its new of on or over s
study the their this to toward towards under using use used via was were what when which with within without
analysis approach effect effects evaluation investigation method methods model models novel paper research results review
different case application applications some two three performance
analisis pengaruh dan di dari dengan untuk pada yang terhadap menggunakan berbasis studi kasus metode dalam sebagai
penerapan penggunaan oleh ke atau secara hasil penelitian kajian serta antara melalui tentang""".split())


INDO = {"dan", "di", "dengan", "untuk", "pada", "yang", "terhadap", "menggunakan", "dari", "dalam", "sebagai", "pengaruh"}


def tokens(text):
    s = unicodedata.normalize("NFKD", html.unescape(re.sub(r"<[^>]+>", " ", text or ""))).encode("ascii", "ignore").decode().lower()
    out = []
    for w in re.findall(r"[a-z][a-z0-9]+", s):
        # bentuk jamak sederhana: waves->wave, ships->ship (bukan stress, analysis)
        if len(w) > 4 and w.endswith("s") and not w.endswith(("ss", "us", "is")):
            w = w[:-1]
        out.append(w)
    return out


def terms(text):
    """Unigram + bigram tanpa kata umum."""
    t = tokens(text)
    uni = [w for w in t if w not in STOP]
    bi = [f"{a} {b}" for a, b in zip(t, t[1:]) if a not in STOP and b not in STOP]
    return uni + bi


def mostly_indonesian(titles):
    return sum(bool(INDO & set(tokens(t))) for t in titles) > 0.3 * len(titles)


def fetch(db, http, save=None):
    """400 judul terbaru + jumlah artikel 12 bulan terakhir + bulan terbit terakhir per jurnal. Crossref lambat: total sekitar 1 jam."""
    corpus = {}
    until = f"until-pub-date:{TODAY.isoformat()}"
    ago = (TODAY - dt.timedelta(days=365)).isoformat()
    mail = {"mailto": http.email} if http.email else {}
    for j in db["journals"]:
        best = None
        for issn in j.get("issn") or []:
            url = f"https://api.crossref.org/journals/{issn}/works"
            data = http.get_json(url, {"rows": ROWS, "sort": "published", "order": "desc", "select": "title,published", "filter": until, **mail})
            items = ((data or {}).get("message") or {}).get("items") or []
            titles, dates = [], []
            for it in items:
                parts = ((it.get("published") or {}).get("date-parts") or [[]])[0]
                dates.append("-".join(f"{p:02d}" for p in parts))
                t = (it.get("title") or [""])[0].strip()
                if t and not SKIP_TITLE.match(t):
                    titles.append(t)
            got = {"titles": titles, "last": max(dates, default="")[:7], "year": sum(d >= ago for d in dates), "issn": issn}
            if titles and (not best or (got["year"] > 0, len(titles)) > (best["year"] > 0, len(best["titles"]))):
                best = got
            if best and best["year"] and len(best["titles"]) >= 200:
                break
        if not best:
            continue
        if best["year"] == ROWS:  # lebih dari satu halaman: minta jumlah pastinya
            cnt = http.get_json(f'https://api.crossref.org/journals/{best["issn"]}/works', {"rows": 0, "filter": f"from-pub-date:{ago},{until}", **mail})
            best["year"] = ((cnt or {}).get("message") or {}).get("total-results") or ROWS
        corpus[j["id"]] = best
        print(f'{j["id"]}: {len(best["titles"])} judul, {best["year"]} artikel/thn, terakhir {best["last"]}', flush=True)
        if save:
            Path(save).write_text(json.dumps(corpus, ensure_ascii=False), encoding="utf-8")
    return corpus


def build(corpus):
    """Rerata vektor TF-IDF (ternormalisasi) semua judul per jurnal, dipangkas ke istilah terkuat."""
    docs = {k: [Counter(terms(t)) for t in c["titles"]] for k, c in corpus.items() if len(c["titles"]) >= MIN_TITLES}
    df = Counter(w for ds in docs.values() for d in ds for w in d)
    # bobot sama untuk tiap jurnal: istilah yang tersebar di banyak jurnal kurang membedakan
    jf = Counter(w for ds in docs.values() for w in {w for d in ds for w in d})
    n = len(docs)
    keep = {w for w, c in df.items() if c >= 4}
    idf = {w: math.log(1 + n / jf[w]) for w in keep}
    prof = {}
    for k, ds in docs.items():
        cen = Counter()
        for d in ds:
            v = {w: (1 + math.log(c)) * idf[w] for w, c in d.items() if w in keep}
            norm = math.sqrt(sum(x * x for x in v.values())) or 1
            for w, x in v.items():
                cen[w] += x / norm
        top = cen.most_common(TOP_TERMS)
        norm = math.sqrt(sum(x * x for _, x in top)) or 1
        prof[k] = [(w, x / norm) for w, x in top]
    vocab = sorted({w for p in prof.values() for w, _ in p})
    ix = {w: i for i, w in enumerate(vocab)}
    return {
        "generated": TODAY.isoformat(), "source": "Crossref", "stop": sorted(STOP),
        "vocab": vocab, "idf": [round(idf[w], 2) for w in vocab],
        "j": {k: {"i": [ix[w] for w, _ in p], "w": [round(x * 1000) for _, x in p], "n": len(corpus[k]["titles"])} for k, p in prof.items()},
        "id": [k for k in prof if mostly_indonesian(corpus[k]["titles"])],  # jurnal berjudul bahasa Indonesia
        "act": {k: c["year"] for k, c in corpus.items() if c["year"]},
    }


def write(path, prof):
    Path(path).write_text("/* Profil topik jurnal - dibuat otomatis oleh scripts/build_profiles.py. */\n"
                          "window.__KJP_PROFILES__ = " + json.dumps(prof, ensure_ascii=False, separators=(",", ":")) + ";\n", encoding="utf-8")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", default="docs/data/journals.json")
    ap.add_argument("--out", default="docs/data/profiles.js")
    ap.add_argument("--corpus")
    ap.add_argument("--save-corpus")
    a = ap.parse_args(argv)
    if a.corpus:
        corpus = json.loads(Path(a.corpus).read_text(encoding="utf-8"))
    else:
        from update_db import Http
        http = Http(email=os.environ.get("CONTACT_EMAIL", ""))
        corpus = fetch(load_db(a.db), http, a.save_corpus)
        print("galat:", http.errors[:20])
        if len(corpus) < 100:  # Crossref sedang bermasalah: jangan timpa profil lama yang baik
            sys.exit(f"Hanya {len(corpus)} jurnal terambil; profil lama dipertahankan.")
    prof = build(corpus)
    write(a.out, prof)
    print(f'{len(prof["j"])} profil, {len(prof["vocab"])} istilah, {Path(a.out).stat().st_size // 1024} KB')


if __name__ == "__main__":
    main()
