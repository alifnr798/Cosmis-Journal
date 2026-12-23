// Dipanggil oleh match_eval.py
const fs = require("fs"), path = require("path");
const M = require(path.join(__dirname, "../src/match.js"));
const { P, test, db } = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const eng = M.create(P), J = db.journals.filter((j) => P.j[j.id]);
const re = Object.entries(db.taxonomy).map(([id, t]) => [id, new RegExp("(^|[^a-z0-9])(" + t.terms.map((x) => x.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")(?=[^a-z0-9]|$)", "i")]);
const tagsOf = (q) => re.filter(([, r]) => r.test(" " + q.toLowerCase() + " ")).map(([id]) => id);
const tagRel = (j, t) => { const m = j.tags.filter((x) => t.includes(x)).length; return t.length ? 0.8 * m / t.length + 0.2 * Math.min(1, m / j.tags.length * 3) : 0; };
const methods = {
  "lama (kata kunci)": (q, t) => (j) => 0.8 * tagRel(j, t) + (tagRel(j, t) && j.maritime ? 0.2 : 0),
  "baru (judul artikel saja)": (q) => { const R = eng.rank(q); return (j) => R.cos[j.id] || 0; },
  "baru (gabungan, dipakai aplikasi)": (q, t) => { const R = eng.rank(q), m = Math.max(1e-9, ...Object.values(R.cos)); return (j) => 0.9 * (t.length ? 0.65 * (R.cos[j.id] || 0) / m + 0.35 * tagRel(j, t) : (R.cos[j.id] || 0) / m) + (j.maritime ? 0.1 : 0); },
};
console.log(`${test.length} judul uji dari ${J.length} jurnal`);
for (const [name, f] of Object.entries(methods)) {
  const hit = { 5: 0, 10: 0, 20: 0 };
  for (const [k, q] of test) {
    const g = f(q, tagsOf(q)), s = J.map((j) => [g(j), j.id]), me = s.find((x) => x[1] === k)[0];
    // seri dihitung di posisi tengah supaya adil
    const rank = s.filter((x) => x[0] > me).length + (s.filter((x) => x[0] === me).length - 1) / 2;
    for (const n of [5, 10, 20]) if (rank < n) hit[n]++;
  }
  console.log(name.padEnd(36), Object.entries(hit).map(([n, h]) => `top-${n}: ${(100 * h / test.length).toFixed(1)}%`).join("  "));
}
