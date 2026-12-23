# -*- coding: utf-8 -*-
"""Ukur mutu pencocokan naskah. 10% judul tiap jurnal disembunyikan, profil dibangun dari sisanya, lalu tiap judul
tersembunyi diuji: apakah jurnal aslinya muncul di 5/10/20 teratas? Dibandingkan dengan metode lama (kata kunci bidang).
Jalankan: python scripts/build_profiles.py --save-corpus corpus.json --out /tmp/p.js && python tests/match_eval.py corpus.json
"""
import json, subprocess, sys, tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import build_profiles as bp  # noqa: E402

corpus = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
train, test = {}, []
for k, c in corpus.items():
    if len(c["titles"]) < bp.MIN_TITLES * 2:
        continue
    train[k] = {**c, "titles": [t for i, t in enumerate(c["titles"]) if i % 10]}
    test += [[k, t] for i, t in enumerate(c["titles"]) if i % 10 == 0][:15]
tmp = Path(tempfile.mkdtemp())
(tmp / "in.json").write_text(json.dumps({"P": bp.build(train), "test": test, "db": json.loads((ROOT / "docs/data/journals.json").read_text(encoding="utf-8"))}))
subprocess.run(["node", str(ROOT / "tests/match_eval.js"), str(tmp / "in.json")], check=True)
