/* Mesin pencocokan naskah: membandingkan teks pengguna dengan profil judul artikel tiap jurnal (data/profiles.js).
 * tokens() harus sama dengan scripts/build_profiles.py. Dipakai app.js dan tests/match_eval.js (Node). */
(function (root) {
  "use strict";

  // Istilah dua bahasa (Indonesia | Inggris). Naskah berbahasa Indonesia perlu dicocokkan dengan judul Inggris, dan sebaliknya.
  const PAIRS = `kapal ikan|fishing vessel;kapal|ship;perahu|boat;lambung|hull;bentuk lambung|hull form;hambatan|resistance;tahanan|resistance;
baling baling|propeller;propulsi|propulsion;gelombang|wave;arus laut|ocean current;arus|current;angin|wind;laut|sea;laut|marine;kelautan|marine;
maritim|maritime;pelabuhan|port;pelayaran|shipping;galangan|shipyard;pembangunan kapal|shipbuilding;perkapalan|naval architecture;
lepas pantai|offshore;tambat|mooring;terapung|floating;kemudi|rudder;manuver|maneuvering;gerak kapal|ship motion;gerakan|motion;stabilitas|stability;
kestabilan|stability;kecepatan|speed;aliran|flow;fluida|fluid;turbulen|turbulent;kavitasi|cavitation;simulasi numerik|numerical simulation;
simulasi|simulation;numerik|numerical;eksperimen|experimental;uji|test;pengujian|test;optimasi|optimization;optimisasi|optimization;desain|design;
perancangan|design;rancang bangun|design;kekuatan|strength;struktur|structure;struktur|structural;pelat|plate;balok|beam;elemen hingga|finite element;
kelelahan|fatigue;retak|crack;tekuk|buckling;tegangan|stress;regangan|strain;getaran|vibration;kebisingan|noise;tubrukan|collision;benturan|impact;
ledakan|explosion;komposit|composite;serat|fiber;pengelasan|welding;las|welding;las|weld;tegangan sisa|residual stress;korosi|corrosion;baja|steel;
bambu|bamboo;kayu|wood;beton|concrete;keandalan|reliability;perawatan|maintenance;inspeksi|inspection;risiko|risk;keselamatan|safety;kecelakaan|accident;
kebakaran|fire;kendali|control;kontrol|control;pengendalian|control;pengendali|controller;otonom|autonomous;tanpa awak|unmanned;lintasan|trajectory;
jalur|path;navigasi|navigation;pemantauan|monitoring;sensor nirkabel|wireless sensor;pengukuran|measurement;deteksi|detection;pengenalan|recognition;
prediksi|prediction;peramalan|forecasting;klasifikasi|classification;jaringan saraf|neural network;pembelajaran mesin|machine learning;
pembelajaran mendalam|deep learning;kecerdasan buatan|artificial intelligence;citra|image;robot bawah air|underwater robot;bawah air|underwater;
energi|energy;energi terbarukan|renewable energy;tenaga surya|solar;panel surya|solar panel;turbin|turbine;baterai|battery;listrik|electric;
daya|power;tegangan listrik|voltage;motor listrik|electric motor;mesin diesel|diesel engine;mesin|engine;bahan bakar|fuel;konsumsi bahan bakar|fuel consumption;
emisi|emission;biodiesel|biodiesel;gas buang|exhaust gas;panas|heat;perpindahan panas|heat transfer;pendingin|cooling;pompa|pump;pipa|pipe;pipa bawah laut|subsea pipeline;
rute|route;armada|fleet;logistik|logistics;angkutan|transportation;penumpang|passenger;peti kemas|container;muatan|cargo;biaya|cost;kelayakan|feasibility;
nelayan|fisherman;perikanan|fishery;ikan|fish;alat tangkap|fishing gear;alat tangkap ikan|fishing gear;pantai|coastal;pesisir|coastal;sedimen|sediment;pemecah gelombang|breakwater;
pasang surut|tidal;kualitas air|water quality;cuaca|weather;suhu|temperature;tekanan|pressure;gaya|force;beban|load;daya dorong|thrust;gaya angkat|lift`
    .split(";").map((p) => p.trim().split("|"));

  function tokens(text) {
    const s = String(text || "").normalize("NFKD").replace(/[^\x00-\x7f]/g, "").toLowerCase();
    return (s.match(/[a-z][a-z0-9]+/g) || []).map((w) => (w.length > 4 && /s$/.test(w) && !/(ss|us|is)$/.test(w) ? w.slice(0, -1) : w));
  }

  function create(P) {
    const stop = new Set(P.stop);
    const ix = new Map(P.vocab.map((w, i) => [w, i]));
    const tr = new Map(); // istilah -> terjemahannya (dua arah)
    PAIRS.forEach(([id, en]) => {
      const a = tokens(id).join(" "), b = tokens(en).join(" ");
      [[a, b], [b, a]].forEach(([x, y]) => { if (x !== y) tr.set(x, (tr.get(x) || []).concat(y)); });
    });
    const ids = Object.keys(P.j), indo = new Set(P.id || []);

    function query(text) {
      const t = tokens(text), tf = new Map();
      const add = (w, x) => { if (ix.has(w)) tf.set(w, (tf.get(w) || 0) + x); };
      for (let i = 0; i < t.length; i++) {
        for (let n = 1; n <= 3 && i + n <= t.length; n++) {
          const g = t.slice(i, i + n), term = g.join(" ");
          if (n < 3 && !g.some((w) => stop.has(w))) add(term, 1);
          (tr.get(term) || []).forEach((y) => {
            add(y, 1);
            const p = y.split(" ");
            if (p.length === 2) p.forEach((w) => { if (!stop.has(w)) add(w, 0.5); });
          });
        }
      }
      const v = new Map(); let norm = 0;
      tf.forEach((c, w) => { const x = (c >= 1 ? 1 + Math.log(c) : c) * P.idf[ix.get(w)]; v.set(ix.get(w), x); norm += x * x; });
      norm = Math.sqrt(norm) || 1;
      v.forEach((x, k) => v.set(k, x / norm));
      return v;
    }

    /** -> { rel: {id: 0..1}, terms: {id: [istilah pendukung]} }; rel kosong bila tidak ada istilah yang dikenali.
     * rel dinormalkan per bahasa jurnal: naskah berbahasa Indonesia tidak otomatis memenangkan jurnal berbahasa Indonesia. */
    function rank(text) {
      const q = query(text), cos = {}, why = {}, rel = {}, top = [0, 0];
      if (!q.size) return { rel, terms: why };
      ids.forEach((id) => {
        const p = P.j[id]; let s = 0; const hit = [];
        for (let k = 0; k < p.i.length; k++) {
          const x = q.get(p.i[k]);
          if (x) { const c = x * p.w[k] / 1000; s += c; hit.push([c, P.vocab[p.i[k]]]); }
        }
        cos[id] = s;
        const L = indo.has(id) ? 1 : 0; top[L] = Math.max(top[L], s);
        // "hull form" sudah mewakili "hull" dan "form"
        const w = hit.sort((a, b) => b[0] - a[0]).slice(0, 9).map((h) => h[1]);
        why[id] = w.filter((x) => x.includes(" ") || !w.some((y) => y.includes(" ") && y.split(" ").includes(x))).slice(0, 5);
      });
      const best = Math.max(top[0], top[1]);
      if (best > 0) ids.forEach((id) => { rel[id] = cos[id] / Math.max(top[indo.has(id) ? 1 : 0], 0.4 * best); });
      return { rel, terms: why };
    }
    return { rank };
  }

  const api = { create, tokens };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.KJPMatch = api;
})(this);
