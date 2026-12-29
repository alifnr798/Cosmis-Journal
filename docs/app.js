/* Cosmis Journal - aplikasi rekomendasi jurnal (offline + pembaruan online).
 * Tanpa library eksternal. Data: data/journals.js (bawaan) + database tersimpan di browser.
 */
(function () {
  "use strict";

  const CFG = Object.assign({ updateBase: "data/", repo: "", issueTemplate: "laporan-perubahan.yml" }, window.KJP_CONFIG || {});
  const $ = (s, el) => (el || document).querySelector(s);
  const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));
  const PAGE = 40;

  // ------------------------------------------------------------------ penyimpanan (IndexedDB -> localStorage -> memori)
  const store = (function () {
    const mem = {};
    let idbp = null;
    function idb() {
      if (idbp) return idbp;
      idbp = new Promise((res, rej) => {
        try {
          const rq = indexedDB.open("kompas-jurnal", 1);
          rq.onupgradeneeded = () => rq.result.createObjectStore("kv");
          rq.onsuccess = () => res(rq.result);
          rq.onerror = () => rej(rq.error);
        } catch (e) { rej(e); }
      });
      return idbp;
    }
    async function get(k) {
      try {
        const db = await idb();
        return await new Promise((res, rej) => {
          const rq = db.transaction("kv").objectStore("kv").get(k);
          rq.onsuccess = () => res(rq.result);
          rq.onerror = () => rej(rq.error);
        });
      } catch (e) {
        try { const v = localStorage.getItem("kjp:" + k); return v ? JSON.parse(v) : undefined; } catch (e2) { return mem[k]; }
      }
    }
    async function set(k, v) {
      try {
        const db = await idb();
        await new Promise((res, rej) => {
          const tx = db.transaction("kv", "readwrite");
          tx.objectStore("kv").put(v, k);
          tx.oncomplete = res; tx.onerror = () => rej(tx.error);
        });
        return true;
      } catch (e) {
        try { localStorage.setItem("kjp:" + k, JSON.stringify(v)); return true; } catch (e2) { mem[k] = v; return false; }
      }
    }
    async function del(k) {
      try {
        const db = await idb();
        await new Promise((res) => { const tx = db.transaction("kv", "readwrite"); tx.objectStore("kv").delete(k); tx.oncomplete = res; tx.onerror = res; });
      } catch (e) { try { localStorage.removeItem("kjp:" + k); } catch (e2) { delete mem[k]; } }
    }
    return { get, set, del };
  })();
  const prefs = {
    get(k, d) { try { const v = localStorage.getItem("kjp-pref:" + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem("kjp-pref:" + k, JSON.stringify(v)); } catch (e) { /* abaikan */ } },
  };

  // ------------------------------------------------------------------ state
  const S = {
    db: null, source: "bawaan", remote: null, shown: PAGE, excluded: new Set(), results: [], hiddenCount: 0,
    regex: [], persisted: null, match: null, act: {}, find: "", view: "rec",
  };

  // ------------------------------------------------------------------ utilitas tampilan
  const nf0 = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 0 });
  const nf1 = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 1 });
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  function toast(msg, action) {
    const t = $("#toast"); $("#toast-text").textContent = msg;
    const b = $("#toast-btn");
    if (action) { b.hidden = false; b.textContent = action.label; b.onclick = () => { t.hidden = true; action.run(); }; } else { b.hidden = true; }
    t.hidden = false; clearTimeout(toast._t);
    toast._t = setTimeout(() => { t.hidden = true; }, action ? 12000 : 4200);
  }
  function fmtDate(iso) {
    try { return new Date(iso).toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" }); } catch (e) { return iso; }
  }
  function money(amount, cur) {
    if (cur === "IDR") return "Rp" + nf0.format(amount);
    return cur + " " + nf0.format(amount);
  }

  // ------------------------------------------------------------------ data jurnal
  function feeUSD(j) {
    if (j.fee_amount == null || !j.fee_currency) return null;
    const r = (S.db.fx_per_usd || {})[j.fee_currency];
    return r ? j.fee_amount / r : null;
  }
  function mid(j) { return (j.accept_months[0] + j.accept_months[1]) / 2; }
  function tierLabel(j) {
    switch (j.tier) {
      case "Q1": case "Q2": case "Q3": case "Q4": return "Scopus " + j.tier;
      case "X": return j.scopus_stop ? "Keluar dari Scopus" : "Belum terindeks";
      case "Q?": return "Scopus";
      case "PROC": return "Prosiding Scopus";
      case "S?": return j.sinta ? `SINTA ${j.sinta.slice(1)}, habis ${j.sinta_until}` : "Belum ada di SINTA";
      default: return j.sinta ? "SINTA " + j.sinta.slice(1) : (j.tier === "S12" ? "SINTA 1-2" : j.tier === "S34" ? "SINTA 3-4" : "SINTA 5-6");
    }
  }
  /** Peringkat punya sumber resmi? Kuartil dari SJR, level SINTA dari portal SINTA. */
  function rankOk(j) {
    if (/^Q[1-4]$/.test(j.tier)) return !!j.quartile_src && !/^perkiraan/i.test(j.quartile_src);
    if (j.tier.startsWith("S")) return j.tier !== "S?" && /^Portal SINTA/.test(j.sinta_status || "");
    return j.tier === "PROC";
  }
  /** Akreditasi SINTA punya batas tahun. Lewat batas = levelnya tidak dihitung lagi. */
  function useDb(d) {
    const year = new Date().getFullYear();
    d.journals.forEach((j) => { if (j.tier.startsWith("S") && j.sinta_until && j.sinta_until < year) j.tier = "S?"; });
    return d;
  }
  const hasRank = (j) => j.tier !== "Q?" && j.tier !== "S?" && j.tier !== "X";
  function tierBadge(j) {
    const est = hasRank(j) && !rankOk(j);
    const extra = j.quartile && !j.tier.startsWith("Q") ? `<span class="tier ${j.quartile.toLowerCase()}">Scopus ${j.quartile}</span>` : "";
    const ends = j.tier !== "S?" && j.tier.startsWith("S") && j.sinta_until === new Date().getFullYear() ? `<span class="est-note">akreditasi habis akhir ${j.sinta_until}</span>` : "";
    return `<span class="${tierClass(j)}${est ? " est" : ""}">${esc(tierLabel(j))}</span>${est ? '<span class="est-note">peringkat perkiraan, cek dulu</span>' : ""}${ends}${extra}`;
  }
  /** Riwayat kuartil: membandingkan data terbaru dengan 3 tahun sebelumnya. */
  function trend(j) {
    const h = j.sjr_hist || [];
    if (j.scopus_stop) return { k: "stop", h, step: 0, grow: 0 };
    if (!h.length) return null;
    const now = h[h.length - 1], prev = h[h.length - 2], n = (x) => +x[1][1];
    const ref = h.find((x) => x[0] >= now[0] - 3);
    if (ref === now) return { k: "new", h, ref, now, step: 0, grow: 0 };
    const step = n(ref) - n(now), grow = now[2] / ref[2] - 1;
    let k = "flat";
    if (step > 0 && n(now) <= n(prev)) k = "up";
    else if (step < 0) k = "down";
    else if (grow >= 0.3 && now[2] >= prev[2]) k = "up";
    return { k, h, ref, now, step, grow };
  }
  function trendText(t) {
    if (t.k === "new") return `Baru masuk Scopus (${t.now[0]})`;
    if (t.step > 0) return `Naik ${t.ref[1]} ke ${t.now[1]} (${t.ref[0]}-${t.now[0]})`;
    if (t.step < 0) return `Turun ${t.ref[1]} ke ${t.now[1]} (${t.ref[0]}-${t.now[0]})`;
    return `Tetap ${t.now[1]}, skor SJR ${t.grow >= 0 ? "+" : ""}${Math.round(t.grow * 100)}%`;
  }
  /** Grafik tangga kuartil per tahun. Q1 di atas. */
  function quartileChart(h) {
    if (!h || h.length < 2) return "";
    const W = 200, x = (i) => 24 + i * (W - 34) / (h.length - 1), y = (q) => 8 + (+q[1] - 1) * 13;
    const d = h.map((p, i) => (i ? `H${(x(i - 1) + x(i)) / 2}V${y(p[1])}H${x(i)}` : `M${x(0)} ${y(p[1])}`)).join("");
    return `<svg class="qchart" viewBox="0 0 ${W} 66" role="img" aria-label="Kuartil per tahun: ${esc(h.map((p) => p[0] + " " + p[1]).join(", "))}">
      ${["Q1", "Q2", "Q3", "Q4"].map((q) => `<line x1="24" x2="${W - 10}" y1="${y(q)}" y2="${y(q)}"/><text x="2" y="${y(q) + 3}">${q}</text>`).join("")}
      <path d="${d}"/><circle cx="${x(h.length - 1)}" cy="${y(h[h.length - 1][1])}" r="3.5"/>
      <text x="${x(0)}" y="64">${h[0][0]}</text><text x="${x(h.length - 1)}" y="64" text-anchor="end">${h[h.length - 1][0]}</text></svg>`;
  }
  function tierClass(j) {
    if (j.tier === "Q1") return "tier q1";
    if (j.tier === "Q2") return "tier q2";
    if (j.tier === "S?") return "tier est";
    if (j.tier.startsWith("S")) return "tier sinta";
    return "tier";
  }
  /** Jurnal langganan: gratis hanya kalau penulis tidak memilih Open Access. */
  const isHybrid = (j) => /hybrid|langganan/i.test(j.access);
  function feeLabel(j, cur) {
    if (j.tier === "PROC") return { v: "Ikut biaya konferensi", s: "" };
    if (j.fee_amount == null) return { v: SAYS_PAID.test(j.fee_text || "") ? "Berbayar, nominal belum pasti" : "Belum pasti", s: "" };
    if (j.fee_amount === 0) {
      const hyb = isHybrid(j);
      const cap = /sampai \d+ halaman/.exec(j.fee_text || "");
      return { v: hyb ? "Gratis (jalur langganan)" : cap ? "Gratis " + cap[0] : "Gratis", s: hyb ? "asal pilih Subscription, bukan Open Access" + (j.oa_optional_usd ? ` (USD ${nf0.format(j.oa_optional_usd)})` : "") : "" };
    }
    const usd = feeUSD(j);
    const orig = money(j.fee_amount, j.fee_currency);
    let conv = "";
    if (usd != null) {
      if (cur === "IDR" && j.fee_currency !== "IDR") conv = "≈ Rp" + nf0.format(Math.round(usd * (S.db.fx_per_usd.IDR || 16500) / 5e4) * 5e4);
      if (cur === "USD" && j.fee_currency !== "USD") conv = "≈ USD " + nf0.format(usd);
    }
    return { v: orig, s: conv };
  }
  const verified = (s) => /^Terverifikasi/i.test(s || "");
  /** Biaya hanya dipercaya bila dibaca di situs jurnal; DOAJ sering ketinggalan (contoh: Kapal Undip, JAREE, RESTI). */
  const feeOk = (j) => verified(j.fee_status) && !/DOAJ/.test(j.fee_status);
  const SAYS_PAID = /tidak gratis|author pays|apc berlaku|\bada\b.{0,20}biaya|berbayar/i;
  const monthOf = (d) => new Date(d + "T00:00:00").toLocaleDateString("id-ID", { month: "short", year: "numeric" });
  /** Alamat halaman biaya di situs jurnal, kalau tercatat. */
  function feePage(j) {
    const p = (j.sources || "").split(";")[0].trim();
    return feeOk(j) && !/PERINGATAN/.test(j.note || "") && /^\S+\.\S+\/\S+$/.test(p) && !/sinta\./.test(p) ? (/^https?:/.test(p) ? p : "https://" + p) : "";
  }
  function feeSource(j) {
    if (j.tier === "PROC") return "";
    if (/DOAJ/.test(j.fee_status || "")) return "kata DOAJ, belum dicek di situs jurnal";
    if (feeOk(j)) return "✓ dicek di situs jurnal" + (j.fee_checked ? " " + monthOf(j.fee_checked) : "");
    if (j.fee_amount == null) return "cek situs jurnal";
    return /^indikatif/i.test(j.fee_status || "") ? "indikatif, cek situs jurnal" : "belum dicek di situs jurnal";
  }
  function reviewInfo(j) {
    if (/^belum diverifikasi/i.test(j.review_status || "")) return { v: "Tidak diketahui", s: "", ok: false };
    const m = j.accept_months, v = `${nf1.format(m[0])}-${nf1.format(m[1])} bln`;
    const c = /Crossref: median (\d+) hari.*?n=(\d+)/.exec(j.review_status || "");
    if (c) return { v, s: `✓ dihitung dari ${c[2]} artikel`, ok: true };
    return verified(j.review_status) ? { v, s: "✓ data jurnal", ok: true } : { v, s: "perkiraan kasar", ok: false };
  }
  /** Berapa kali terbit setahun. */
  function issueInfo(j) {
    const n = j.issues_per_year;
    if (n == null) return { v: "Belum diketahui", s: "cek situs jurnal", ok: false };
    return { v: n === 0 ? "Terus-menerus" : `${n} edisi per tahun`, s: "✓ " + (/situs/.test(j.issues_src || "") ? "tertulis di situs jurnal" : "dihitung dari terbitan 2025"), ok: true };
  }
  function acceptInfo(j) {
    const a = j.acceptance;
    if (a[0] === a[1]) return { v: a[0] + "%", s: "✓ data jurnal", ok: true };
    if (a[1] - a[0] >= 90) return { v: "Tidak diketahui", s: "", ok: false };
    const c = (a[0] + a[1]) / 2;
    return { v: c <= 23 ? "Sangat ketat" : c <= 35 ? "Ketat" : c <= 45 ? "Sedang" : "Longgar", s: `kira-kira ${a[0]}-${a[1]}%, tebakan per kelas jurnal`, ok: false };
  }
  // ------------------------------------------------------------------ kata kunci
  function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
  function buildRegex() {
    S.regex = Object.entries(S.db.taxonomy).map(([id, t]) => ({
      id, label: t.label, field: t.field,
      re: new RegExp("(^|[^a-z0-9])(" + t.terms.map((x) => escRe(x.toLowerCase())).join("|") + ")(?=[^a-z0-9]|$)", "i"),
    }));
  }
  function detect(text) {
    const s = " " + text.toLowerCase().replace(/[‐-―]/g, "-") + " ";
    return S.regex.filter((r) => r.re.test(s)).map((r) => r.id);
  }

  // ------------------------------------------------------------------ filter & skor
  const WEIGHTS = {
    balanced: { rel: 0.5, rep: 0.3, cost: 0.1, speed: 0.1 },
    rep: { rel: 0.4, rep: 0.45, cost: 0.05, speed: 0.1 },
    cheap: { rel: 0.4, rep: 0.2, cost: 0.3, speed: 0.1 },
    fast: { rel: 0.4, rep: 0.2, cost: 0.1, speed: 0.3 },
  };
  const REP = { Q1: 1, Q2: 0.8, Q3: 0.55, Q4: 0.35, "Q?": 0.5, PROC: 0.25, "X": 0.15 };
  function repScore(j) {
    if (j.tier === "S?") return 0.1;
    if (REP[j.tier] != null && !j.tier.startsWith("S")) return REP[j.tier];
    const lv = { S1: 0.55, S2: 0.5, S3: 0.38, S4: 0.3, S5: 0.22, S6: 0.15 }[j.sinta];
    if (lv) return Math.max(lv, REP[j.quartile] || 0);
    return { S12: 0.5, S34: 0.34, S56: 0.18 }[j.tier] || 0.25;
  }
  function costScore(j) {
    if (j.tier === "PROC") return 0.4;
    const u = feeUSD(j);
    if (j.fee_amount === 0) return 1;
    if (u == null) return 0.45;
    if (u <= 100) return 0.9;
    if (u <= 300) return 0.78;
    if (u <= 1000) return 0.55;
    if (u <= 2000) return 0.3;
    return 0.1;
  }
  function speedScore(j) {
    const m = mid(j);
    if (m <= 1.5) return 1; if (m <= 3) return 0.8; if (m <= 4.5) return 0.6; if (m <= 6) return 0.45; if (m <= 8) return 0.3;
    return 0.15;
  }

  function readForm() {
    const f = $("#filters");
    const fd = new FormData(f);
    return {
      q: $("#q").value,
      fields: $$("#field-chips .chip").filter((c) => c.getAttribute("aria-pressed") === "true").map((c) => c.dataset.field),
      tiers: fd.getAll("tier"),
      cost: fd.get("cost"), costMax: Number($("#cost-max").value), incUnknown: $("#inc-unknown").checked,
      wait: Number(fd.get("wait")), prio: fd.get("prio"), langId: $("#lang-id").checked, verified: $("#verified").checked,
      rankOk: $("#rank-ok").checked, cur: fd.get("cur"),
    };
  }

  /** Kecocokan 0..1: 80% kemiripan dengan judul artikel terbitan jurnal, 20% kata kunci bidang. */
  function relevance(j, tags, matched, R) {
    const tagRel = tags.length ? (0.8 * matched.length / tags.length + 0.2 * Math.min(1, matched.length / j.tags.length * 3)) : 0;
    const text = R && R.rel[j.id] != null ? R.rel[j.id] : null;
    const base = text == null ? (R && R.any ? 0.6 * tagRel : tagRel) : tags.length ? 0.8 * text + 0.2 * tagRel : text;
    return { text, rel: 0.9 * base + (j.maritime ? 0.1 : 0) };
  }

  function compute() {
    const F = readForm();
    const detected = detect(F.q);
    const tags = detected.filter((t) => !S.excluded.has(t));
    renderDetected(detected);
    const W = WEIGHTS[F.prio] || WEIGHTS.balanced;
    const tier = new Set(F.tiers);
    const R = S.match && F.q.trim() ? S.match.rank(F.q) : null;
    if (R) R.any = Object.keys(R.rel).length > 0;
    const topical = tags.length > 0 || !!(R && R.any);
    const find = S.find.trim().toLowerCase();
    const out = [];
    let hidden = 0;
    for (const j of S.db.journals) {
      if (find) {
        if (![j.name, j.publisher].concat(j.issn || []).some((x) => String(x || "").toLowerCase().includes(find))) continue;
      } else {
        if (!tier.has(j.tier) && !(j.quartile && tier.has(j.quartile))) continue;
        if (F.fields.length && !j.fields.some((x) => F.fields.includes(x))) continue;
        const u = feeUSD(j);
        if ((F.cost === "free" || F.cost === "diamond") && j.fee_amount !== 0) continue;
        if (F.cost === "diamond" && isHybrid(j)) continue;
        if (F.cost === "max") {
          if (j.fee_amount == null || j.tier === "PROC") { if (!F.incUnknown) continue; } else if (u > F.costMax) continue;
        }
        if (F.cost === "all" && !F.incUnknown && (j.fee_amount == null)) continue;
        if (F.verified && !feeOk(j)) continue;
        if (F.rankOk && !(hasRank(j) && rankOk(j))) continue;
        if (F.wait && mid(j) > F.wait) continue;
        if (F.langId && !j.lang_id) continue;
      }
      const matched = j.tags.filter((t) => tags.includes(t));
      let rel = j.maritime ? 0.75 : 0.5, text = null;
      if (topical) {
        ({ rel, text } = relevance(j, tags, matched, R));
        if (!find && !matched.length && !(text >= 0.3)) { hidden++; continue; }
      }
      // data perkiraan ditarik ke nilai tengah supaya tidak mengungguli data yang benar-benar terukur
      const sp = speedScore(j);
      const parts = {
        rel, rep: repScore(j) * (hasRank(j) && !rankOk(j) ? 0.9 : 1), cost: costScore(j),
        speed: reviewInfo(j).ok ? sp : 0.5 + (sp - 0.5) * 0.5,
      };
      const score = Math.round(100 * (W.rel * parts.rel + W.rep * parts.rep + W.cost * parts.cost + W.speed * parts.speed));
      out.push({ j, score, matched, parts, terms: (R && text >= 0.3 && R.terms[j.id]) || [] });
    }
    out.sort((a, b) => b.score - a.score || b.parts.rep - a.parts.rep || a.j.name.localeCompare(b.j.name));
    S.results = out; S.hiddenCount = hidden; S.form = F; S.tags = tags; S.weights = W; S.topical = topical;
    renderAdvSummary(F);
    savePrefs(F);
    renderResults();
  }

  function loadProfiles() {
    if (!window.KJPMatch) return;
    const el = document.createElement("script");
    el.src = "data/profiles.js";
    el.onload = () => {
      const P = window.__KJP_PROFILES__;
      if (!P || !P.j) return;
      S.match = window.KJPMatch.create(P); S.act = P.act || {}; S.profiles = P;
      compute(); renderSaved();
    };
    document.head.appendChild(el); // gagal dimuat = tetap memakai kata kunci bidang
  }

  // ------------------------------------------------------------------ render
  function renderAdvSummary(F) {
    const names = { H: "Hidrodinamika", D: "Desain", S: "Struktur", K: "Kendali & IoT" };
    const bits = [];
    bits.push(F.fields.length ? F.fields.map((f) => names[f]).join(", ") : "semua bidang");
    bits.push(F.tiers.length === 11 ? "semua indeksasi" : F.tiers.length + " tingkat indeksasi");
    bits.push(F.cost === "free" ? "gratis saja" : F.cost === "diamond" ? "gratis penuh" : F.cost === "max" ? "biaya maks USD " + nf0.format(F.costMax) : "semua biaya");
    if (F.wait) bits.push("tunggu maks " + F.wait + " bln");
    bits.push({ balanced: "seimbang", rep: "utamakan reputasi", cheap: "utamakan hemat", fast: "utamakan cepat" }[F.prio]);
    $("#adv-sum").textContent = bits.join(" · ");
  }
  function renderDetected(all) {
    const box = $("#detected");
    if (!all.length) { box.innerHTML = '<span class="hint">Belum ada kata kunci yang dikenali.</span>'; return; }
    box.innerHTML = all.map((id) => {
      const t = S.db.taxonomy[id]; const off = S.excluded.has(id);
      return `<button type="button" class="chip${off ? " off" : ""}" data-tag="${id}" aria-pressed="${!off}" title="${off ? "Pakai lagi" : "Abaikan"}"><span class="fcode">${t.field}</span>${esc(t.label)}<span class="x" aria-hidden="true">${off ? "+" : "×"}</span></button>`;
    }).join("");
  }

  function reasons(r) {
    const j = r.j, out = [];
    if (r.terms.length) out.push(`<span class="ev">Sering terbit di sini: ${esc(r.terms.slice(0, 4).join(", "))}</span>`);
    else r.matched.slice(0, 4).forEach((t) => out.push(`<span>${esc(S.db.taxonomy[t].label)}</span>`));
    const t = trend(j);
    if (t && (t.k === "up" || t.k === "down")) out.unshift(`<span class="tr ${t.k}">${esc(trendText(t))}</span>`);
    if (j.maritime) out.push("<span>Khusus maritim</span>");
    if (j.lang_id) out.push("<span>Terima bahasa Indonesia</span>");
    (S.db.picks[j.id] || []).slice(0, 1).forEach((p) => out.push(`<span class="pick">Pilihan kurasi: ${esc(p)}</span>`));
    return out.join("");
  }
  function warnings(j) {
    const m = /PERINGATAN[^:]*:\s*(.+)/.exec(j.note || "");
    return m ? `<p class="warn-line">${esc(m[1].charAt(0).toUpperCase() + m[1].slice(1))}</p>` : "";
  }
  const stat = (k, v, s, ok) => `<div class="stat"><div class="k">${k}</div><div class="v">${esc(v)}</div><div class="s${ok ? " ok" : ""}">${esc(s)}</div></div>`;
  function saveBtn(j) {
    const on = !!S.saved[j.id];
    return `<button class="btn small${on ? " on" : ""}" type="button" data-act="save" aria-pressed="${on}">${on ? "★ Tersimpan" : "☆ Simpan"}</button>`;
  }

  function card(r, i) {
    const j = r.j;
    const fee = feeLabel(j, S.form.cur), rv = reviewInfo(j), ac = acceptInfo(j), is = issueInfo(j);
    return `<article class="card" data-id="${esc(j.id)}">
      <div class="rank">${i + 1}</div>
      <div class="card-main">
        <h3>${esc(j.name)}</h3>
        <div class="meta">${tierBadge(j)}<span>${esc(j.publisher)}</span>
          <span class="fields" title="Bidang">${["H", "D", "S", "K"].map((f) => `<span class="${j.fields.includes(f) ? "on" : ""}">${f}</span>`).join("")}</span></div>
        ${warnings(j)}
        <div class="stats">
          ${stat("Biaya penulis", fee.v, [fee.s, feeSource(j)].filter(Boolean).join(" · "), feeOk(j))}
          ${stat("Submit sampai diterima", rv.v, rv.s, rv.ok)}
          ${j.tier === "PROC" ? "" : stat("Terbit", is.v, is.s, is.ok)}
          ${stat("Seleksi", ac.v, ac.s, ac.ok)}
        </div>
        <div class="why">${reasons(r)}</div>
        <div class="card-actions">
          ${saveBtn(j)}
          <a class="btn small" href="${esc(safeUrl(j.url))}" target="_blank" rel="noopener">Buka situs ↗</a>
          <button class="btn small" type="button" data-act="detail" aria-expanded="false">Detail</button>
        </div>
      </div>
      <div class="score" title="Skor rekomendasi (0-100)"><b>${r.score}</b><div class="meter"><i style="width:${r.score}%"></i></div><small>skor</small></div>
      <div class="details" hidden></div>
    </article>`;
  }
  const safeUrl = (u) => (/^https?:\/\//i.test(u || "") ? u : "#");

  /** Tautan untuk mengecek sendiri di sumber resmi. */
  function checkLinks(j) {
    const issn = (j.issn || [])[0], L = [];
    if (issn && (j.tier.startsWith("Q") || j.tier === "X")) L.push(["Kuartil di Scimago", "https://www.scimagojr.com/journalsearch.php?q=" + issn.replace("-", "")]);
    if (j.tier.startsWith("S") || j.sinta) L.push(["Peringkat di SINTA", "https://sinta.kemdiktisaintek.go.id/journals?q=" + encodeURIComponent(issn ? issn.replace("-", "") : j.name.replace(/\(.*?\)/g, "").trim())]);
    if (feePage(j)) L.unshift(["Halaman biaya jurnal", feePage(j)]);
    if (issn && /OA|open/i.test(j.access || "")) L.push(["Biaya di DOAJ", "https://doaj.org/toc/" + issn]);
    if (issn) L.push(["Identitas di ISSN Portal", "https://portal.issn.org/resource/ISSN/" + issn]);
    return L.map(([t, u]) => `<a class="btn small" href="${esc(u)}" target="_blank" rel="noopener">${t} ↗</a>`).join("");
  }

  /** Empat hal yang harus punya sumber. Yang belum, disebut terang-terangan. */
  function audit(j) {
    const rv = reviewInfo(j), rank = hasRank(j) && rankOk(j);
    return [
      ["Identitas", !!(j.issn && j.issn.length), "ISSN " + (j.issn || []).join(", "), "ISSN belum tercatat"],
      ["Peringkat", rank, j.tier === "PROC" ? "prosiding terindeks Scopus" : j.tier.startsWith("S") ? `${tierLabel(j)}, berlaku sampai ${j.sinta_until}` : `${tierLabel(j)}, ${j.quartile_src}`, tierLabel(j)],
      ["Biaya", feeOk(j), "dibaca di situs jurnal" + (j.fee_checked ? ", " + fmtDate(j.fee_checked) : ", tanggal cek belum tercatat"), "belum dibaca di situs jurnal"],
      ["Waktu review", rv.ok, rv.s.replace("✓ ", ""), rv.s || "tidak diketahui"],
    ].map(([k, ok, yes, no]) => `<li class="${ok ? "ok" : ""}"><b>${k}</b> <span>${ok ? "✓ " + esc(yes) : esc(no)}</span></li>`).join("");
  }

  function detailHTML(r) {
    const j = r.j;
    const bars = [["Kecocokan naskah", "rel"], ["Peringkat", "rep"], ["Biaya", "cost"], ["Kecepatan", "speed"]].map(([t, k]) =>
      `<div class="bar"><span>${t}</span><span class="meter"><i style="width:${Math.round(r.parts[k] * 100)}%"></i></span><span class="mono">${Math.round(r.parts[k] * 100)}</span><small>bobot ${Math.round(S.weights[k] * 100)}%</small></div>`).join("");
    const rows = [
      ["Indeksasi", j.index], ["Kuartil Scopus", j.quartile ? `${j.quartile} (${j.quartile_src || "sumber belum dicatat"})` : null],
      ["Sumber level SINTA", j.sinta_status], ["Negara", j.country], ["Bahasa naskah", j.lang],
      ["Model akses", j.access], ["Biaya", j.fee_text], ["Sumber data biaya", j.fee_status],
      ["Keputusan awal", j.first_decision], ["Sumber data review", j.review_status], ["Terbit setahun terakhir", S.act[j.id] ? `${nf0.format(S.act[j.id])} artikel (Crossref)` : null],
      ["ISSN", j.issn && j.issn.length ? j.issn.join(", ") : null],
      ["Kata kunci", j.tags.map((t) => S.db.taxonomy[t] ? S.db.taxonomy[t].label : t).join(", ")],
      ["Sumber verifikasi", j.sources], ["Catatan", j.note],
    ].filter((x) => x[1]);
    return `<h4>Asal skor ${r.score}</h4><div class="bars">${bars}</div>
      ${r.terms.length && j.issn && j.issn.length ? `<h4>Artikel serupa di jurnal ini</h4><div class="similar"><button class="btn small" type="button" data-act="similar">Cari artikel serupa</button><p class="hint">Butuh internet. Yang dikirim ke Crossref hanya istilah kunci, bukan naskah Anda.</p></div>` : ""}
      ${(j.sjr_hist || []).length > 1 ? `<h4>Riwayat kuartil Scopus</h4>${quartileChart(j.sjr_hist)}` : ""}
      ${feeLabel(j, "USD").v === "Gratis (jalur langganan)" ? `<h4>Arti gratis jalur langganan</h4><p class="hint">Setelah naskah diterima, penerbit menanyakan cara terbit. Pilih Subscription (Traditional): penulis tidak membayar, dan pembaca atau kampusnya yang berlangganan. Jangan pilih Open Access, karena itu berbayar. Biaya lain seperti halaman tambahan atau gambar berwarna di versi cetak tetap mungkin ada.</p>` : ""}
      <h4>Hasil pemeriksaan data</h4><ul class="audit">${audit(j)}</ul>
      <h4>Cek sendiri di sumber resmi</h4><div class="row">${checkLinks(j)}</div>
      <h4>Data lengkap</h4><dl>${rows.map((x) => `<dt>${esc(x[0])}</dt><dd>${esc(x[1])}</dd>`).join("")}</dl>
      <button class="btn small" type="button" data-act="report">Laporkan data yang salah</button>`;
  }

  async function findSimilar(r, box) {
    box.innerHTML = '<p class="hint">Mencari di Crossref…</p>';
    try {
      const u = new URL(`https://api.crossref.org/journals/${r.j.issn[0]}/works`);
      u.search = new URLSearchParams({ "query.bibliographic": r.terms.join(" "), rows: "5", select: "title,DOI,published" });
      const res = await fetch(u); if (!res.ok) throw new Error("HTTP " + res.status);
      const items = (await res.json()).message.items.filter((x) => x.title && x.title[0]);
      const plain = (t) => new DOMParser().parseFromString(t, "text/html").body.textContent;
      box.innerHTML = items.length ? `<ol>${items.map((x) => `<li><a href="https://doi.org/${esc(x.DOI)}" target="_blank" rel="noopener">${esc(plain(x.title[0]))}</a> <span class="hint">${esc((((x.published || {})["date-parts"] || [[]])[0] || [])[0] || "")}</span></li>`).join("")}</ol>`
        : '<p class="hint">Crossref tidak menemukan artikel yang mirip.</p>';
    } catch (e) {
      box.innerHTML = '<button class="btn small" type="button" data-act="similar">Coba lagi</button><p class="hint">Crossref tidak dapat dihubungi. Periksa koneksi internet.</p>';
    }
  }

  // ------------------------------------------------------------------ daftar saya & pembanding
  const STATUS = ["Rencana", "Disubmit", "Revisi", "Diterima", "Ditolak"];
  S.saved = prefs.get("saved", {}) || {};
  function persistSaved() { prefs.set("saved", S.saved); renderSaved(); }
  function toggleSave(j) {
    if (S.saved[j.id]) delete S.saved[j.id]; else S.saved[j.id] = { status: "Rencana", date: "", note: "" };
    persistSaved();
  }
  const savedJournals = () => Object.keys(S.saved).map((id) => S.db.journals.find((j) => j.id === id)).filter(Boolean);
  function waiting(j, v) {
    if (!v.date || !(v.status === "Disubmit" || v.status === "Revisi")) return "";
    const d = Math.floor((Date.now() - new Date(v.date + "T00:00")) / 864e5);
    if (d < 0) return "";
    const rv = reviewInfo(j), late = rv.ok && d > j.accept_months[1] * 30.44;
    return `<p class="${late ? "warn-line" : "hint"}">Hari ke-${d} sejak submit. Biasanya diterima dalam ${esc(rv.v)}${rv.ok ? "" : " (perkiraan kasar)"}.${late ? " Sudah lewat kisaran biasa; wajar menanyakan status ke editor." : ""}</p>`;
  }
  function renderSaved() {
    const js = savedJournals();
    $("#saved-count").textContent = js.length ? String(js.length) : "";
    $("#btn-compare").hidden = js.length < 2;
    $("#saved-list").innerHTML = js.length ? js.map((j) => {
      const v = S.saved[j.id];
      return `<article class="card saved" data-id="${esc(j.id)}"><div class="card-main">
        <h3>${esc(j.name)}</h3><div class="meta">${tierBadge(j)}<span>${esc(feeLabel(j, (S.form || {}).cur).v)}</span></div>
        <div class="track"><label>Status <select data-f="status">${STATUS.map((x) => `<option${x === v.status ? " selected" : ""}>${x}</option>`).join("")}</select></label>
        <label>Tanggal submit <input type="date" data-f="date" value="${esc(v.date)}"></label>
        <label class="wide">Catatan <input data-f="note" value="${esc(v.note)}" placeholder="mis. nomor naskah, nama editor"></label></div>
        <div class="wait">${waiting(j, v)}</div>
        <div class="card-actions"><a class="btn small" href="${esc(safeUrl(j.url))}" target="_blank" rel="noopener">Buka situs ↗</a>
        <button class="btn small" type="button" data-act="save">Hapus dari daftar</button></div></div></article>`;
    }).join("") : '<div class="empty"><p><strong>Daftar masih kosong.</strong> Ketuk ☆ Simpan pada jurnal di tab Rekomendasi untuk membandingkan dan mencatat status submit.</p></div>';
  }
  function setView(v) {
    S.view = v;
    $$("#views [data-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === v)));
    $(".layout").classList.toggle("solo", v !== "rec"); // filter naskah hanya berlaku di Rekomendasi
    $("#view-rec").hidden = v !== "rec"; $("#view-saved").hidden = v !== "saved"; $("#view-trend").hidden = v !== "trend"; $("#view-books").hidden = v !== "books";
    if (v === "saved") renderSaved(); else if (v === "books") renderBooks(); else if (v === "trend") renderTrend(); else compute();
  }

  // ------------------------------------------------------------------ penerbit buku
  /** Urutan mengikuti data: gratis dulu, lalu yang biayanya belum diketahui, lalu berbayar. */
  function renderBooks() {
    const o = $("#book-origin").value, free = $("#book-fee").value === "free", all = S.db.publishers || [];
    const g = (p) => (p.fee_amount === 0 ? 0 : p.fee_amount == null ? 1 : 2);
    const L = all.filter((p) => (!o || p.origin === o) && (!free || p.fee_amount === 0)).sort((a, b) => g(a) - g(b) || (b.maritime ? 1 : 0) - (a.maritime ? 1 : 0) || b.level - a.level);
    const src = (t, ok) => (ok ? "✓ " : "") + t;
    $("#book-note").textContent = L.length ? `${L.length} penerbit, ${L.filter((p) => p.fee_amount === 0).length} gratis untuk penulis. Yang gratis dan khusus maritim ditaruh paling atas.` : "";
    $("#book-list").innerHTML = L.map((p) => `<article class="card book" data-id="${esc(p.id)}"><div class="card-main">
      <h3>${esc(p.name)}</h3>
      <div class="meta"><span class="tier">${p.origin === "nasional" ? "Nasional" : "Internasional"}</span>${p.maritime ? '<span class="tier q2">Maritim</span>' : ""}<span>${esc(p.org)}</span></div>
      <div class="stats">${stat("Reputasi", p.rating, src(p.rating_src, p.rating_ok), p.rating_ok)}${stat("Biaya penulis", p.fee_text, src(p.fee_src, p.fee_ok), p.fee_ok)}
        ${stat("Waktu proses", p.time, src(p.time_src, p.time_ok), p.time_ok)}${stat("Frekuensi terbit", p.freq, src(p.freq_src, p.freq_ok), p.freq_ok)}</div>
      <p><b>Cakupan:</b> ${esc(p.fit)}.</p><p><b>Syarat:</b> ${esc(p.needs)}</p>
      ${p.note ? `<p><b>Catatan:</b> ${esc(p.note)}</p>` : ""}
      <div class="card-actions"><a class="btn small" href="${esc(safeUrl(p.url))}" target="_blank" rel="noopener">Buka situs ↗</a>
        ${p.sources.filter((u) => u !== p.url).map((u, i) => `<a class="btn small" href="${esc(safeUrl(u))}" target="_blank" rel="noopener">Sumber ${i + 1} ↗</a>`).join("")}</div>
      </div></article>`).join("") || `<div class="empty"><p>${all.length ? "Tidak ada penerbit yang cocok dengan pilihan ini." : "Data penerbit belum ada di versi ini. Ketuk Cek pembaruan."}</p></div>`;
  }

  // ------------------------------------------------------------------ tren & kualitas
  const TREND_NOTE = {
    cheap: "Kuartil atau skor SJR naik dalam 3 tahun terakhir, sedangkan biayanya gratis atau di bawah median jurnal sekuartil.",
    up: "Kuartil naik, atau skor SJR naik minimal 30%, dibanding 3 tahun sebelumnya.",
    best: "Diurutkan dari skor SJR tertinggi. SJR menghitung sitasi dan bobot jurnal yang menyitasi.",
    down: "Kuartil turun dalam 3 tahun terakhir, atau sudah keluar dari Scopus. Pikir dua kali sebelum submit.",
  };
  /** Median APC jurnal berbayar per kuartil di database ini. */
  function medianFee() {
    const out = {};
    ["Q1", "Q2", "Q3", "Q4"].forEach((q) => {
      const v = S.db.journals.filter((j) => j.quartile === q && j.fee_amount > 0).map(feeUSD).sort((a, b) => a - b);
      if (v.length >= 3) out[q] = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
    });
    return out;
  }
  function value(j, med) {
    if (j.fee_amount === 0) return "Masih gratis" + (/sampai/.test(feeLabel(j, "USD").v) ? feeLabel(j, "USD").v.slice(6) : /langganan/.test(feeLabel(j, "USD").v) ? " di jalur langganan" : feeOk(j) ? "" : ", tetapi belum dicek di situsnya");
    const u = feeUSD(j), m = med[j.quartile];
    return u != null && m && u < m ? `APC ${Math.round((1 - u / m) * 100)}% di bawah median ${j.quartile} (USD ${nf0.format(m)})` : "";
  }
  function renderTrend() {
    const mode = $("#trend-mode").value, field = $("#trend-field").value, med = medianFee();
    let rows = S.db.journals.map((j) => ({ j, t: trend(j), val: value(j, med) }))
      .filter((r) => r.t && r.j.tier !== "PROC" && (!field || (field === "M" ? r.j.maritime : r.j.fields.includes(field))));
    const last = (r) => (r.t.h.length ? r.t.h[r.t.h.length - 1][2] : 0);
    if (mode === "best") rows = rows.filter((r) => r.t.k !== "stop").sort((a, b) => last(b) - last(a));
    else if (mode === "down") rows = rows.filter((r) => r.t.k === "down" || r.t.k === "stop").sort((a, b) => (b.t.k === "stop") - (a.t.k === "stop") || a.t.step - b.t.step || a.t.grow - b.t.grow);
    else rows = rows.filter((r) => (r.t.k === "up" || r.t.k === "new") && (mode === "up" || r.val)).sort((a, b) => b.t.step - a.t.step || b.t.grow - a.t.grow);
    $("#trend-note").textContent = `${rows.length} jurnal. ${TREND_NOTE[mode]}`;
    $("#trend-list").innerHTML = rows.slice(0, 60).map((r) => `<article class="card trend" data-id="${esc(r.j.id)}"><div class="card-main">
      <h3>${esc(r.j.name)}</h3><div class="meta">${tierBadge(r.j)}<span>${esc(feeLabel(r.j, (S.form || {}).cur).v)}</span></div>
      <p class="tr-line"><b class="${r.t.k}">${esc(r.t.k === "stop" ? `Keluar dari Scopus, cakupan terakhir ${r.j.scopus_stop}` : trendText(r.t))}</b>${r.val && r.t.k !== "stop" ? `<span>${esc(r.val)}</span>` : ""}${mode === "best" ? `<span>SJR ${last(r).toLocaleString("id-ID")}</span>` : ""}</p>
      <div class="card-actions">${r.t.k === "stop" ? "" : saveBtn(r.j)}<a class="btn small" href="${esc(safeUrl(r.j.url))}" target="_blank" rel="noopener">Buka situs ↗</a></div>
      </div>${quartileChart(r.t.h)}</article>`).join("") || '<div class="empty"><p>Tidak ada jurnal di kelompok ini. Coba pilih bidang lain.</p></div>';
  }
  function openCompare() {
    const js = savedJournals(), cur = S.form.cur;
    const rank = S.match && S.form.q.trim() ? S.match.rank(S.form.q) : null;
    const rows = [
      ["Peringkat", (j) => tierLabel(j), (j) => (hasRank(j) && rankOk(j) ? "✓ bersumber" : "perlu dicek")],
      ["Tren 3 tahun", (j) => { const t = trend(j); return t && t.k !== "stop" ? trendText(t) : t ? "Keluar dari Scopus" : "-"; }, () => ""],
      ["Kecocokan naskah", (j) => (rank && rank.rel[j.id] != null ? Math.round(100 * rank.rel[j.id]) + "/100" : "-"), () => ""],
      ["Biaya penulis", (j) => feeLabel(j, cur).v, (j) => [feeLabel(j, cur).s, feeSource(j)].filter(Boolean).join(" · ")],
      ["Submit sampai diterima", (j) => reviewInfo(j).v, (j) => reviewInfo(j).s],
      ["Terbit", (j) => issueInfo(j).v, (j) => issueInfo(j).s],
      ["Seleksi", (j) => acceptInfo(j).v, (j) => acceptInfo(j).s],
      ["Artikel per tahun", (j) => (S.act[j.id] ? nf0.format(S.act[j.id]) : "-"), () => ""],
      ["Bahasa", (j) => j.lang, () => ""], ["Penerbit", (j) => j.publisher, () => ""],
    ];
    $("#compare-table").innerHTML = `<thead><tr><td></td>${js.map((j) => `<th scope="col">${esc(j.name)}</th>`).join("")}</tr></thead><tbody>` +
      rows.map(([t, v, n]) => `<tr><th scope="row">${t}</th>${js.map((j) => `<td>${esc(v(j))}${n(j) ? `<small>${esc(n(j))}</small>` : ""}</td>`).join("")}</tr>`).join("") + "</tbody>";
    openDlg("#dlg-compare");
  }

  function renderResults() {
    const list = $("#list"), F = S.form;
    const n = S.results.length;
    const prioName = { balanced: "seimbang", rep: "reputasi", cheap: "hemat biaya", fast: "proses cepat" }[F.prio];
    $("#res-summary").innerHTML = S.find.trim() ? (n ? `<strong>${n}</strong> jurnal cocok dengan nama "${esc(S.find.trim())}". Filter diabaikan selama mencari nama.` : `Tidak ada jurnal bernama "${esc(S.find.trim())}" di database.`) : n
      ? `<strong>${n}</strong> jurnal sesuai kriteria, diurutkan berdasarkan prioritas <strong>${prioName}</strong>.` +
        (S.match && S.topical ? " Naskah dicocokkan dengan judul artikel yang terbit di tiap jurnal." : "")
      : "Tidak ada jurnal yang memenuhi semua kriteria.";
    if (!n && S.find.trim()) {
      list.innerHTML = '<div class="empty"><p><strong>Jurnal belum ada di database.</strong> Usulkan lewat tombol "Laporkan jurnal yang belum ada".</p></div>';
    } else if (!n) {
      list.innerHTML = `<div class="empty"><p><strong>Belum ada yang cocok.</strong> Coba longgarkan batas biaya atau waktu tunggu, centang lebih banyak tingkat indeksasi, atau kurangi bidang yang dipilih.</p></div>`;
    } else {
      list.innerHTML = S.results.slice(0, S.shown).map(card).join("");
    }
    $("#btn-more").hidden = n <= S.shown;
    $("#btn-more").textContent = `Tampilkan ${Math.min(PAGE, n - S.shown)} lagi (dari ${n})`;
    const hn = $("#hidden-note");
    if (S.hiddenCount && !S.find.trim()) {
      hn.hidden = false;
      hn.textContent = `${S.hiddenCount} jurnal lain lolos filter tetapi topiknya tidak cocok dengan naskah, jadi tidak ditampilkan. Kosongkan kotak kata kunci untuk melihat semuanya.`;
    } else hn.hidden = true;
  }

  // ------------------------------------------------------------------ status bar
  function renderStatus() {
    const on = navigator.onLine;
    $("#net-dot").className = "dot " + (on ? "on" : "off");
    $("#net-label").textContent = on ? "Online" : "Offline";
    const d = S.db;
    $("#db-label").textContent = `Data per ${fmtDate(d.generated)} · v${d.version} · ${d.journals.length} jurnal`;
    const seen = prefs.get("seenSeq", 0);
    $("#new-badge").hidden = !(d.seq > seen);
  }

  // ------------------------------------------------------------------ pembaruan
  function validDb(d) {
    return d && typeof d === "object" && Array.isArray(d.journals) && d.journals.length > 0 && typeof d.seq === "number" &&
      d.taxonomy && d.journals.every((j) => j.id && j.name && Array.isArray(j.tags) && Array.isArray(j.accept_months));
  }
  function updateUrl(name) { return new URL(CFG.updateBase + name, location.href).toString(); }

  async function checkUpdate(manual) {
    if (location.protocol === "file:") {
      if (manual) toast("Pembaruan hanya tersedia saat aplikasi dibuka dari alamat web (mis. GitHub Pages).");
      return;
    }
    if (!navigator.onLine) { if (manual) toast("Sedang offline. Aplikasi memakai data tersimpan."); return; }
    if (manual && S.sw) S.sw.update().catch(() => {});
    const btn = $("#btn-check"); btn.disabled = true; btn.textContent = "Memeriksa…";
    try {
      const r = await fetch(updateUrl("version.json") + "?t=" + Date.now(), { cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const v = await r.json();
      prefs.set("lastCheck", new Date().toISOString());
      if (typeof v.seq === "number" && v.seq > S.db.seq) {
        S.remote = v;
        if (!manual && prefs.get("autoUpdate", true)) { await applyUpdate(); return; }
        $("#update-text").innerHTML = `Database baru tersedia: <strong>v${esc(v.version)}</strong> (${fmtDate(v.generated)}), ${v.count} jurnal. ${esc(v.summary || "")}`;
        $("#update-banner").hidden = false;
      } else if (manual) {
        toast("Database sudah versi terbaru (v" + S.db.version + ").");
      }
    } catch (e) {
      if (manual) toast("Sumber pembaruan tidak dapat dihubungi. Aplikasi tetap memakai data tersimpan.");
    } finally {
      btn.disabled = false; btn.textContent = "Cek pembaruan";
    }
  }

  async function applyUpdate() {
    const btn = $("#btn-apply-update"); btn.disabled = true; btn.textContent = "Mengunduh…";
    try {
      const r = await fetch(updateUrl("journals.json") + "?t=" + Date.now(), { cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const d = await r.json();
      if (!validDb(d)) throw new Error("format");
      await adopt(d, "pembaruan online");
      $("#update-banner").hidden = true;
      toast(`Database diperbarui ke v${d.version}.`, { label: "Lihat perubahan", run: openChanges });
    } catch (e) {
      toast("Pembaruan gagal diunduh. Coba lagi nanti; data lama tetap dipakai.");
    } finally {
      btn.disabled = false; btn.textContent = "Perbarui sekarang";
    }
  }

  async function adopt(d, source) {
    const prevSeq = S.db ? S.db.seq : 0;
    S.db = useDb(d); S.source = source;
    await store.set("db", d);
    await store.set("dbSource", source);
    requestPersist();
    prefs.set("prevSeq", prevSeq);
    buildRegex(); fillDatalist(); renderStatus(); compute(); renderSaved(); if (S.view === "trend") renderTrend();
  }

  async function requestPersist() {
    try {
      if (navigator.storage && navigator.storage.persist) S.persisted = await navigator.storage.persist();
    } catch (e) { S.persisted = null; }
  }

  // ------------------------------------------------------------------ dialog: apa yang berubah
  function openChanges() {
    const seen = prefs.get("seenSeq", 0);
    const log = (S.db.changelog || []).slice().reverse();
    $("#changes-log").innerHTML = log.length ? log.map((c) => {
      const items = (c.items || []).map((it) => {
        if (it.type === "added") return `<li><span class="tag-add">Baru</span> ${esc(it.journal)}${it.detail ? " - " + esc(it.detail) : ""}</li>`;
        if (it.type === "removed") return `<li><span class="tag-del">Dihapus</span> ${esc(it.journal)}</li>`;
        if (it.type === "candidate") return `<li><span class="tag-chg">Kandidat</span> ${esc(it.journal)}${it.detail ? " - " + esc(it.detail) : ""}</li>`;
        return `<li><span class="tag-chg">${esc(it.field || "Berubah")}</span> ${esc(it.journal)}: ${esc(it.old)} → <strong>${esc(it.new)}</strong>${it.source ? ` <span class="hint">(${esc(it.source)})</span>` : ""}</li>`;
      }).join("");
      return `<div class="log-entry${c.seq > seen ? " fresh" : ""}"><h3>v${esc(c.version)} · ${esc(fmtDate(c.date))}</h3><p>${esc(c.summary || "")}</p>${items ? `<ul>${items}</ul>` : ""}</div>`;
    }).join("") : "<p>Belum ada catatan perubahan.</p>";
    prefs.set("seenSeq", S.db.seq);
    renderStatus();
    openDlg("#dlg-changes");
  }

  // ------------------------------------------------------------------ dialog: data
  async function openData() {
    const lastCheck = prefs.get("lastCheck", null);
    let persisted = S.persisted;
    try { if (navigator.storage && navigator.storage.persisted) persisted = await navigator.storage.persisted(); } catch (e) { /* abaikan */ }
    const rows = [
      ["Versi database", `v${S.db.version} (urutan ${S.db.seq})`], ["Tanggal data", fmtDate(S.db.generated)],
      ["Jumlah jurnal", S.db.journals.length], ["Asal data", S.source],
      ["Peringkat bersumber", (() => { const q = S.db.journals.filter(hasRank); return `${q.filter(rankOk).length} dari ${q.length} jurnal`; })()],
      ["Biaya terverifikasi", `${S.db.journals.filter(feeOk).length} dari ${S.db.journals.length} jurnal`],
      ["Profil topik", S.profiles ? `${Object.keys(S.profiles.j).length} jurnal, dari judul artikel per ${fmtDate(S.profiles.generated)}` : "Belum termuat (memakai kata kunci bidang)"],
      ["Pembaruan terakhir dicek", lastCheck ? new Date(lastCheck).toLocaleString("id-ID") : "Belum pernah"],
      ["Sumber pembaruan", location.protocol === "file:" ? "Tidak tersedia (dibuka dari file lokal)" : updateUrl("version.json")],
      ["Penyimpanan permanen", persisted === true ? "Aktif" : persisted === false ? "Belum aktif (install aplikasi agar lebih awet)" : "Tidak diketahui"],
      ["Kurs", Object.entries(S.db.fx_per_usd).filter(([k]) => k !== "USD").map(([k, v]) => `1 USD = ${nf1.format(v)} ${k}`).join("; ") + ` (${S.db.fx_note || "asumsi"})`],
    ];
    $("#data-info").innerHTML = rows.map((r) => `<dt>${esc(r[0])}</dt><dd>${esc(r[1])}</dd>`).join("");
    $("#import-confirm").hidden = true; $("#reset-confirm").hidden = true;
    $("#auto-update").checked = prefs.get("autoUpdate", true);
    openDlg("#dlg-data");
  }

  async function saveFile(filename, text, mime) {
    if (window.claude && typeof window.claude.use === "function") {
      let dl = null;
      try { dl = await window.claude.use("downloads"); } catch (e) { dl = null; }
      if (!dl) { toast("Unduhan tidak tersedia di tampilan ini."); return; }
      try { await dl.save({ filename, data: text }); toast("File disiapkan: " + filename); }
      catch (e) { toast(e && e.code === "declined" ? "Penyimpanan dibatalkan." : "File tidak dapat disimpan di tampilan ini."); }
      return;
    }
    const blob = new Blob([text], { type: mime });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
    toast("File diunduh: " + filename);
  }

  function exportDb() {
    saveFile(`cosmis-journal-v${S.db.version}.json`, JSON.stringify(Object.assign({}, S.db, { daftar_saya: S.saved })), "application/json");
  }

  function importDb(file) {
    const fr = new FileReader();
    fr.onload = () => {
      let d;
      try { d = JSON.parse(fr.result); } catch (e) { d = null; }
      const box = $("#import-confirm");
      if (!validDb(d)) {
        box.hidden = false;
        box.innerHTML = "<p>File ini bukan database Cosmis Journal yang valid. Pilih file hasil <em>Ekspor database</em>.</p>";
        return;
      }
      const older = d.seq < S.db.seq;
      box.hidden = false;
      box.innerHTML = `<p>File berisi database <strong>v${esc(d.version)}</strong> (${d.journals.length} jurnal). ` +
        (older ? `Versi ini <strong>lebih lama</strong> daripada yang sedang dipakai (v${esc(S.db.version)}).` : "Versi ini sama atau lebih baru.") +
        ` Pakai database ini?</p><div class="row"><button class="btn primary" type="button" id="imp-yes">Pakai database ini</button><button class="btn" type="button" id="imp-no">Batal</button></div>`;
      $("#imp-yes").onclick = async () => {
        if (d.daftar_saya && typeof d.daftar_saya === "object") { S.saved = Object.assign({}, d.daftar_saya, S.saved); prefs.set("saved", S.saved); }
        delete d.daftar_saya;
        await adopt(d, "impor file"); box.hidden = true; closeDlg("#dlg-data"); toast("Database v" + d.version + " dipakai."); };
      $("#imp-no").onclick = () => { box.hidden = true; };
    };
    fr.readAsText(file);
  }

  async function resetDb() {
    await store.del("db"); await store.del("dbSource");
    S.db = useDb(window.__KJP_BUNDLED__); S.source = "bawaan";
    buildRegex(); fillDatalist(); renderStatus(); compute();
    closeDlg("#dlg-data"); toast("Kembali ke database bawaan v" + S.db.version + ".");
  }

  function exportCsv() {
    const F = S.form;
    const head = ["Peringkat", "Jurnal", "Tingkat", "Status peringkat", "Bidang", "Biaya", "Biaya (USD, kurs asumsi)", "Status biaya", "Submit-accept (bln)", "Sumber waktu", "Acceptance (%)", "Kecocokan", "Skor", "Link"];
    const q = (v) => '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"';
    const rows = S.results.map((r, i) => {
      const j = r.j, u = feeUSD(j);
      return [i + 1, j.name, tierLabel(j), hasRank(j) && rankOk(j) ? "bersumber" : "perlu dicek", j.fields.join(""), feeLabel(j, F.cur).v, u == null ? "" : Math.round(u), j.fee_status,
        j.accept_months.join("-"), j.review_status, j.acceptance.join("-"), Math.round(r.parts.rel * 100), r.score, j.url].map(q).join(",");
    });
    saveFile("rekomendasi-jurnal.csv", "﻿" + head.map(q).join(",") + "\n" + rows.join("\n"), "text/csv");
  }

  // ------------------------------------------------------------------ dialog: laporan
  function fillDatalist() {
    $("#rp-journals").innerHTML = S.db.journals.map((j) => `<option value="${esc(j.name)}"></option>`).join("");
  }
  function openReport(j) {
    $("#rp-journal").value = j ? j.name : "";
    $("#rp-kind").selectedIndex = j ? 1 : 0;
    $("#rp-value").value = ""; $("#rp-source").value = ""; $("#rp-note").value = "";
    updateReport();
    openDlg("#dlg-report");
  }
  function reportText() {
    const j = S.db.journals.find((x) => x.name === $("#rp-journal").value.trim());
    const lines = [
      "Laporan perubahan - Cosmis Journal",
      "Jurnal: " + ($("#rp-journal").value.trim() || "(belum diisi)"),
      "Data yang berubah: " + $("#rp-kind").value,
      "Nilai sekarang di database: " + (j ? `${tierLabel(j)}; biaya: ${j.fee_text}; link: ${j.url}` : "(tidak ada di database)"),
      "Nilai baru: " + ($("#rp-value").value.trim() || "-"),
      "Sumber: " + ($("#rp-source").value.trim() || "-"),
      "Catatan: " + ($("#rp-note").value.trim() || "-"),
      "Versi database: v" + S.db.version,
    ];
    return lines.join("\n");
  }
  function updateReport() {
    const txt = reportText();
    $("#rp-preview").textContent = txt;
    const gh = $("#rp-github");
    if (CFG.repo) {
      const p = new URLSearchParams({
        template: CFG.issueTemplate, title: `[Laporan] ${$("#rp-journal").value.trim() || "Jurnal"} - ${$("#rp-kind").value}`,
        jurnal: $("#rp-journal").value.trim(), jenis: $("#rp-kind").value, nilai: $("#rp-value").value.trim(),
        sumber: $("#rp-source").value.trim(), catatan: $("#rp-note").value.trim(),
      });
      gh.href = `https://github.com/${CFG.repo}/issues/new?${p.toString()}`;
      gh.hidden = false;
      $("#rp-hint").textContent = "Laporan masuk ke daftar usulan di GitHub. Setelah admin menyetujuinya, perubahan ikut pembaruan database berikutnya.";
    } else {
      gh.hidden = true;
      $("#rp-hint").textContent = "Sumber pembaruan belum dihubungkan ke GitHub. Salin laporan, lalu kirim ke admin database (atau tempel ke chat Claude).";
    }
  }
  async function copyReport() {
    const txt = reportText();
    try { await navigator.clipboard.writeText(txt); toast("Laporan disalin."); }
    catch (e) {
      const range = document.createRange(); range.selectNodeContents($("#rp-preview"));
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
      toast("Teks laporan sudah dipilih. Tekan Ctrl+C / Salin.");
    }
  }

  // ------------------------------------------------------------------ dialog helper
  function openDlg(sel) { const d = $(sel); if (typeof d.showModal === "function") { if (!d.open) d.showModal(); } else d.setAttribute("open", ""); }
  function closeDlg(sel) { const d = $(sel); if (typeof d.close === "function") d.close(); else d.removeAttribute("open"); }

  // ------------------------------------------------------------------ preferensi form
  const EXAMPLE = "Contoh: Optimasi bentuk lambung kapal ikan 30 GT menggunakan CFD untuk mengurangi hambatan dan konsumsi bahan bakar.";
  function savePrefs(F) {
    prefs.set("form", { q: F.q, fields: F.fields, tiers: F.tiers, cost: F.cost, costMax: F.costMax, incUnknown: F.incUnknown, wait: F.wait, prio: F.prio, langId: F.langId, verified: F.verified, rankOk: F.rankOk, cur: F.cur, excluded: Array.from(S.excluded) });
  }
  function loadPrefs() {
    const p = prefs.get("form", null);
    $("#q").value = p && typeof p.q === "string" ? p.q : EXAMPLE;
    if (!p) return;
    $$("#field-chips .chip").forEach((c) => c.setAttribute("aria-pressed", String((p.fields || []).includes(c.dataset.field))));
    $$('input[name="tier"]').forEach((c) => { c.checked = (p.tiers || []).includes(c.value); });
    const setRadio = (n, v) => { const el = $(`input[name="${n}"][value="${v}"]`); if (el) el.checked = true; };
    setRadio("cost", p.cost); setRadio("wait", p.wait); setRadio("prio", p.prio); setRadio("cur", p.cur);
    if (p.costMax != null) $("#cost-max").value = p.costMax;
    $("#inc-unknown").checked = p.incUnknown !== false; $("#lang-id").checked = !!p.langId; $("#rank-ok").checked = !!p.rankOk; $("#verified").checked = !!p.verified;
    S.excluded = new Set(p.excluded || []);
  }
  function resetForm() {
    $("#filters").reset();
    $$("#field-chips .chip").forEach((c) => c.setAttribute("aria-pressed", "false"));
    $("#q").value = EXAMPLE; S.excluded = new Set();
    syncCost(); S.shown = PAGE; compute();
  }
  function syncCost() {
    const max = $('input[name="cost"]:checked').value === "max";
    $("#cost-range").hidden = !max;
    const v = Number($("#cost-max").value);
    const cur = $('input[name="cur"]:checked').value;
    $("#cost-out").textContent = cur === "IDR" ? "Rp" + nf0.format(v * ((S.db && S.db.fx_per_usd.IDR) || 16500)) + " (USD " + nf0.format(v) + ")" : "USD " + nf0.format(v);
  }

  // ------------------------------------------------------------------ service worker (hanya di hosting web biasa)
  function registerSW() {
    if (!("serviceWorker" in navigator) || location.protocol === "file:" || window.claude) return;
    navigator.serviceWorker.register("sw.js").then((reg) => {
      S.sw = reg;
      if (reg.waiting && navigator.serviceWorker.controller) reg.waiting.postMessage("skipWaiting");
      reg.addEventListener("updatefound", () => {
        const nw = reg.installing;
        if (!nw) return;
        nw.addEventListener("statechange", () => {
          if (nw.state === "installed" && navigator.serviceWorker.controller) {
            // Baru dibuka: langsung pasang (isian tersimpan). Sedang dipakai: tanya dulu.
            if (performance.now() < 20000) nw.postMessage("skipWaiting");
            else toast("Versi aplikasi baru siap.", { label: "Muat ulang", run: () => { nw.postMessage("skipWaiting"); } });
          }
        });
      });
    }).catch(() => { /* mode offline tidak tersedia; aplikasi tetap jalan */ });
    let reloaded = !navigator.serviceWorker.controller; // kunjungan pertama tidak perlu muat ulang
    navigator.serviceWorker.addEventListener("controllerchange", () => { if (!reloaded) { reloaded = true; location.reload(); } });
  }

  // ------------------------------------------------------------------ event
  function bind() {
    let tmr;
    $("#q").addEventListener("input", () => { clearTimeout(tmr); tmr = setTimeout(() => { S.shown = PAGE; compute(); }, 200); });
    $("#filters").addEventListener("change", (e) => { if (e.target.id === "q") return; syncCost(); S.shown = PAGE; compute(); });
    $("#filters").addEventListener("submit", (e) => e.preventDefault());
    $("#cost-max").addEventListener("input", () => { syncCost(); clearTimeout(tmr); tmr = setTimeout(compute, 120); });
    $("#field-chips").addEventListener("click", (e) => {
      const c = e.target.closest(".chip"); if (!c) return;
      c.setAttribute("aria-pressed", String(c.getAttribute("aria-pressed") !== "true")); S.shown = PAGE; compute();
    });
    $("#detected").addEventListener("click", (e) => {
      const c = e.target.closest(".chip"); if (!c) return;
      const t = c.dataset.tag; if (S.excluded.has(t)) S.excluded.delete(t); else S.excluded.add(t); compute();
    });
    $("#list").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-act]"); if (!b) return;
      const art = b.closest(".card"), r = S.results.find((x) => x.j.id === art.dataset.id), act = b.dataset.act;
      if (act === "detail") {
        const d = $(".details", art), open = d.hidden;
        if (open && !d.innerHTML) d.innerHTML = detailHTML(r);
        d.hidden = !open; b.setAttribute("aria-expanded", String(open)); b.textContent = open ? "Tutup detail" : "Detail";
      } else if (act === "report") openReport(r.j);
      else if (act === "similar") findSimilar(r, b.closest(".similar"));
      else if (act === "save") { toggleSave(r.j); b.outerHTML = saveBtn(r.j); }
    });
    $("#saved-list").addEventListener("click", (e) => {
      if (e.target.closest("[data-act=save]")) {
        const id = e.target.closest(".card").dataset.id, old = S.saved[id];
        delete S.saved[id]; persistSaved();
        toast("Dihapus dari daftar.", { label: "Urungkan", run: () => { S.saved[id] = old; persistSaved(); } });
      }
    });
    $("#saved-list").addEventListener("change", (e) => {
      const f = e.target.dataset.f; if (!f) return;
      const art = e.target.closest(".card"), v = S.saved[art.dataset.id];
      v[f] = e.target.value;
      if (f === "status" && v.status === "Disubmit" && !v.date) {
        const t = new Date(); v.date = new Date(t - t.getTimezoneOffset() * 6e4).toISOString().slice(0, 10); $("[data-f=date]", art).value = v.date;
      }
      prefs.set("saved", S.saved);
      $(".wait", art).innerHTML = waiting(S.db.journals.find((j) => j.id === art.dataset.id), v);
    });
    $("#views").addEventListener("click", (e) => { const b = e.target.closest("[data-view]"); if (!b) return; setView(b.dataset.view); window.scrollTo(0, Math.min(window.scrollY, $(".layout").offsetTop)); });
    $("#find").addEventListener("input", (e) => { S.find = e.target.value; S.shown = PAGE; clearTimeout(tmr); tmr = setTimeout(compute, 150); });
    $("#btn-compare").addEventListener("click", openCompare);
    ["#trend-mode", "#trend-field"].forEach((s) => $(s).addEventListener("change", renderTrend));
    ["#book-origin", "#book-fee"].forEach((s) => $(s).addEventListener("change", renderBooks));
    $("#trend-list").addEventListener("click", (e) => {
      const b = e.target.closest("[data-act=save]"); if (!b) return;
      const j = S.db.journals.find((x) => x.id === b.closest(".card").dataset.id);
      toggleSave(j); b.outerHTML = saveBtn(j);
    });
    $("#auto-update").addEventListener("change", (e) => prefs.set("autoUpdate", e.target.checked));
    $("#btn-more").addEventListener("click", () => { S.shown += PAGE; renderResults(); });
    $("#btn-reset").addEventListener("click", resetForm);
    $("#btn-suggest").addEventListener("click", () => openReport(null));
    $("#btn-csv").addEventListener("click", exportCsv);
    $("#btn-check").addEventListener("click", () => checkUpdate(true));
    $("#btn-changes").addEventListener("click", openChanges);
    $("#btn-data").addEventListener("click", openData);
    $("#btn-apply-update").addEventListener("click", applyUpdate);
    $("#btn-later").addEventListener("click", () => { $("#update-banner").hidden = true; });
    $("#btn-export").addEventListener("click", exportDb);
    $("#import-file").addEventListener("change", (e) => { const f = e.target.files[0]; if (f) importDb(f); e.target.value = ""; });
    $("#btn-reset-db").addEventListener("click", () => { $("#reset-confirm").hidden = false; });
    $("#btn-reset-no").addEventListener("click", () => { $("#reset-confirm").hidden = true; });
    $("#btn-reset-yes").addEventListener("click", resetDb);
    ["#rp-journal", "#rp-kind", "#rp-value", "#rp-source", "#rp-note"].forEach((s) => $(s).addEventListener("input", updateReport));
    $("#rp-copy").addEventListener("click", copyReport);
    $$("dialog [data-close]").forEach((b) => b.addEventListener("click", () => closeDlg("#" + b.closest("dialog").id)));
    $$("dialog").forEach((d) => d.addEventListener("click", (e) => { if (e.target === d) closeDlg("#" + d.id); }));
    window.addEventListener("online", () => { renderStatus(); checkUpdate(false); });
    window.addEventListener("offline", renderStatus);
  }

  // ------------------------------------------------------------------ mulai
  async function init() {
    const bundled = window.__KJP_BUNDLED__;
    let saved = null, savedSource = null;
    try { saved = await store.get("db"); savedSource = await store.get("dbSource"); } catch (e) { saved = null; }
    if (validDb(saved) && (!validDb(bundled) || saved.seq >= bundled.seq)) { S.db = useDb(saved); S.source = (savedSource || "tersimpan") + " (tersimpan di perangkat)"; }
    else if (validDb(bundled)) { S.db = useDb(bundled); S.source = "bawaan aplikasi"; }
    else { $("#res-summary").textContent = "Database tidak ditemukan. Pastikan file data/journals.js ada di samping aplikasi."; return; }
    buildRegex(); fillDatalist(); loadPrefs(); syncCost(); bind(); renderStatus();
    try { if (window.matchMedia("(max-width: 860px)").matches) $("#adv").open = false; } catch (e) { /* abaikan */ }
    compute(); renderSaved(); loadProfiles();
    if (prefs.get("seenSeq", null) === null) prefs.set("seenSeq", S.db.seq);
    renderStatus();
    registerSW();
    checkUpdate(false);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
