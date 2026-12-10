/* Vélo ou pas ? — logique de calcul + rendu.
   Données : Open-Meteo (modèles déterministes + ensembles), géocodage : Base Adresse Nationale. */
'use strict';

const MODELS = [
  // id Open-Meteo, libellé, poids de base (finesse de maille), nom court, couleur
  ['meteofrance_arome_france_hd', 'AROME HD 1,3 km (Météo-France)', 3, 'AROME HD', '#2563c9'],
  ['meteofrance_arome_france', 'AROME 2,5 km (Météo-France)', 2, 'AROME', '#0f9d8a'],
  ['icon_d2', 'ICON-D2 2 km (DWD)', 2, 'ICON-D2', '#7c3aed'],
  ['meteofrance_arpege_europe', 'ARPEGE (Météo-France)', 1, 'ARPEGE', '#e07a1f'],
  ['icon_eu', 'ICON-EU (DWD)', 1, 'ICON-EU', '#d9473a'],
  ['ecmwf_ifs025', 'ECMWF IFS', 1.5, 'ECMWF', '#8a6d3b'],
  ['gfs_seamless', 'GFS (NOAA)', 0.5, 'GFS', '#64748b']
];
// Poids dynamiques (base × fiabilité mesurée). Vide = poids de base.
let WEIGHTS = {};
const setWeights = w => { WEIGHTS = w || {}; };
const wOf = (id, base) => WEIGHTS[id] ?? base;
// « Vérité » automatique : analyse à très courte échéance des modèles qui assimilent le radar
const TRUTH = ['meteofrance_arome_france_hd', 'meteofrance_arome_france', 'icon_d2'];
const ENS_MODELS = [['icon_d2', 'ICON-D2 ensemble'], ['icon_eu', 'ICON-EU ensemble'], ['ecmwf_ifs025', 'ECMWF ensemble']];
const WET = 0.2;          // mm/h : seuil « ça mouille »
const HOUR = 3600e3;

/* ---------- utilitaires ---------- */
const pad = n => String(n).padStart(2, '0');
const key = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:00`;
const parseLocal = s => { const [d, t] = s.split('T'); const [y, m, j] = d.split('-').map(Number); const [h, mi] = t.split(':').map(Number); return new Date(y, m - 1, j, h, mi); };
function wMedian(pairs) { // [[valeur, poids]]
  const p = pairs.filter(x => x[0] != null && !isNaN(x[0])).sort((a, b) => a[0] - b[0]);
  if (!p.length) return null;
  const tot = p.reduce((s, x) => s + x[1], 0); let acc = 0;
  for (const [v, w] of p) { acc += w; if (acc >= tot / 2) return v; }
  return p[p.length - 1][0];
}

/* ---------- lecture des réponses Open-Meteo ---------- */
// Déterministe : clés « precipitation_<modèle> »
function parseDet(json) {
  const h = json.hourly, idx = new Map(h.time.map((t, i) => [t, i])), out = {};
  for (const [id] of MODELS) {
    const g = v => h[`${v}_${id}`];
    const pr = g('precipitation');
    if (!pr || pr.every(x => x == null)) continue;
    out[id] = { precipitation: pr, temperature_2m: g('temperature_2m'), apparent_temperature: g('apparent_temperature'),
      relative_humidity_2m: g('relative_humidity_2m'), dew_point_2m: g('dew_point_2m') };
  }
  return { idx, models: out };
}
// Ensemble : clés « precipitation[_memberNN][_<modèle>] »
function parseEns(json) {
  const h = json.hourly, idx = new Map(h.time.map((t, i) => [t, i])), out = {};
  const ids = ENS_MODELS.map(m => m[0]).sort((a, b) => b.length - a.length);
  for (const k of Object.keys(h)) {
    if (!k.startsWith('precipitation')) continue;
    const arr = h[k]; if (!arr || arr.every(x => x == null)) continue;
    const id = ids.find(m => k.endsWith('_' + m)) || (ENS_MODELS.length === 1 ? ENS_MODELS[0][0] : null);
    if (!id) continue;
    (out[id] = out[id] || []).push(arr);
  }
  return { idx, models: out };
}

/* ---------- analyse d'un trajet ---------- */
// Open-Meteo : la pluie horaire à T est le cumul de T-1h à T.
function windowHours(start, durMin, marginMin = 15) {
  const s = new Date(start - marginMin * 60e3), e = new Date(+start + (durMin + marginMin) * 60e3);
  const precipT = [], instT = [];
  let t = new Date(s); t.setMinutes(0, 0, 0); t = new Date(+t + HOUR);
  for (; t <= new Date(Math.ceil(e / HOUR) * HOUR + 1); t = new Date(+t + HOUR)) precipT.push(key(t));
  let u = new Date(s); u.setMinutes(0, 0, 0);
  for (const uEnd = Math.ceil(e / HOUR) * HOUR; +u <= uEnd || instT.length < 2; u = new Date(+u + HOUR)) instT.push(key(u));
  return { precipT, instT };
}

function analyseTrip(det, ens, start, durMin) {
  const { precipT, instT } = windowHours(start, durMin);
  const rows = [];
  for (const [id, label, base] of MODELS) {
    const w = wOf(id, base);
    const m = det.models[id]; if (!m) continue;
    const at = (arr, ks) => ks.map(k => det.idx.has(k) ? arr?.[det.idx.get(k)] : null).filter(v => v != null);
    const pr = at(m.precipitation, precipT), te = at(m.temperature_2m, instT), ap = at(m.apparent_temperature, instT);
    if (!pr.length) continue;
    rows.push({ id, label, w, rain: Math.max(...pr), tmin: te.length ? Math.min(...te) : null, app: ap.length ? Math.min(...ap) : null,
      rh: Math.max(...at(m.relative_humidity_2m, instT), 0), dew: Math.max(...at(m.dew_point_2m, instT), -99),
      past: pastRain(det, m, start) });
  }
  if (!rows.length) return null;

  // Accord des modèles déterministes (part pondérée qui voit de la pluie)
  const wTot = rows.reduce((s, r) => s + r.w, 0);
  const pDet = rows.filter(r => r.rain >= WET).reduce((s, r) => s + r.w, 0) / wTot;

  // Ensembles : part des membres pluvieux, moyenne par modèle
  const ensRows = [];
  if (ens) for (const [id, label] of ENS_MODELS) {
    const mem = ens.models[id]; if (!mem) continue;
    let wet = 0, n = 0;
    for (const arr of mem) {
      const v = precipT.map(k => ens.idx.has(k) ? arr[ens.idx.get(k)] : null).filter(x => x != null);
      if (!v.length) continue; n++; if (Math.max(...v) >= WET) wet++;
    }
    if (n) ensRows.push({ id, label, wet, n, p: wet / n });
  }
  const pEns = ensRows.length ? ensRows.reduce((s, r) => s + r.p, 0) / ensRows.length : null;
  const prob = pEns == null ? pDet : 0.5 * pDet + 0.5 * pEns;

  const rain = wMedian(rows.map(r => [r.rain, r.w]));
  const rainWet = wMedian(rows.filter(r => r.rain >= WET).map(r => [r.rain, r.w])) || 0; // intensité si pluie
  const tmin = wMedian(rows.map(r => [r.tmin, r.w]));
  const app = wMedian(rows.map(r => [r.app, r.w]));
  const past = wMedian(rows.map(r => [r.past, r.w]));
  const humid = rows.some(r => r.rh >= 95 && r.tmin != null && r.tmin <= r.dew + 1);

  // Risque de gel / verglas
  let ice = 0;
  if (tmin != null && tmin <= 1 && (past >= 0.3 || prob >= 0.3 || humid)) ice = tmin <= 0 && (past >= 0.3 || prob >= 0.5) ? 2 : 1;
  else if (tmin != null && tmin <= 0) ice = 1;

  // Confiance : modèles et ensembles d'accord, et loin de 50 %
  const spread = pEns == null ? 0 : Math.abs(pDet - pEns);
  const certainty = Math.abs(prob - 0.5) * 2 - spread * 0.5;
  const conf = certainty >= 0.6 ? 'forte' : certainty >= 0.25 ? 'moyenne' : 'faible';

  // Verdict : 0 = vélo, 1 = vélo équipé, 2 = à éviter
  let level = 0; const why = [];
  if (prob >= 0.6 && rainWet >= 1) { level = 2; why.push(`pluie probable (${Math.round(prob * 100)} %), ~${rainWet.toFixed(1)} mm/h`); }
  else if (prob >= 0.3) { level = 1; why.push(`risque d'averse ${Math.round(prob * 100)} %${rainWet ? `, ~${rainWet.toFixed(1)} mm/h` : ''}`); }
  if (ice === 2) { level = 2; why.push('verglas probable'); }
  else if (ice === 1) { level = Math.max(level, 1); why.push('risque de gel / verglas'); }
  if (app != null && app <= 0) { level = Math.max(level, 1); why.push(`ressenti ${Math.round(app)} °C`); }
  if (!why.length) why.push('sec et praticable');
  return { start, prob, pDet, pEns, rain, rainWet, tmin, app, past, ice, conf, level, why, rows, ensRows };
}

function pastRain(det, m, start) { // cumul des 12 h précédentes
  let s = 0; for (let i = 0; i < 12; i++) { const k = key(new Date(+start - i * HOUR)); if (det.idx.has(k)) s += m.precipitation[det.idx.get(k)] || 0; }
  return s;
}

// Profil horaire de la journée (pour le graphique)
function dayProfile(det, ens, day, h0 = 6, h1 = 22) {
  const out = [];
  for (let h = h0; h <= h1; h++) {
    const t = new Date(day); t.setHours(h, 0, 0, 0); const k = key(new Date(+t + HOUR)); // pluie de h à h+1
    const kt = key(t); const vals = [], temps = [], per = {};
    for (const [id, , base] of MODELS) { const w = wOf(id, base); const m = det.models[id]; if (!m) continue;
      if (det.idx.has(k)) { const v = m.precipitation[det.idx.get(k)]; vals.push([v, w]); if (v != null) per[id] = v; }
      if (det.idx.has(kt)) temps.push([m.temperature_2m?.[det.idx.get(kt)], w]); }
    let p = null;
    if (ens) { const ps = []; for (const [id] of ENS_MODELS) { const mem = ens.models[id]; if (!mem || !ens.idx.has(k)) continue;
      const v = mem.map(a => a[ens.idx.get(k)]).filter(x => x != null); if (v.length) ps.push(v.filter(x => x >= WET).length / v.length); }
      if (ps.length) p = ps.reduce((a, b) => a + b) / ps.length; }
    out.push({ h, rain: wMedian(vals), temp: wMedian(temps), p, per });
  }
  return out;
}

/* ---------- mesure de fiabilité ---------- */
const median = a => { const b = a.filter(v => v != null).sort((x, y) => x - y); if (!b.length) return null; const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
// Previous Runs API : precipitation_<modèle> = run le plus récent, precipitation_previous_day1_<modèle> = run de la veille
function parsePrev(json) {
  const h = json.hourly, idx = new Map(h.time.map((t, i) => [t, i])), d0 = {}, d1 = {};
  for (const [id] of MODELS) {
    const a = h[`precipitation_${id}`], b = h[`precipitation_previous_day1_${id}`];
    if (a && a.some(x => x != null)) d0[id] = a;
    if (b && b.some(x => x != null)) d1[id] = b;
  }
  return { time: h.time, idx, d0, d1 };
}
// Score auto : prévision de la veille vs analyse courte échéance, heures 6h–22h, 30 jours.
// CSI (indice de réussite sur les heures pluvieuses), lissé vers 0,4 pour éviter les extrêmes sur peu d'événements.
function autoSkill(prev, now = new Date(), h0 = 6, h1 = 22) {
  const res = {};
  for (const [id] of MODELS) {
    const f = prev.d1[id]; if (!f) continue;
    let H = 0, M = 0, F = 0, N = 0, ae = 0;
    prev.time.forEach((t, i) => {
      const d = parseLocal(t); if (d > now) return;
      const hr = d.getHours(); if (hr < h0 || hr > h1) return;
      const o = median(TRUTH.filter(m => m !== id).map(m => prev.d0[m]?.[i])); // sans le modèle noté lui-même if (o == null || f[i] == null) return;
      const fw = f[i] >= WET, ow = o >= WET;
      if (fw && ow) H++; else if (ow) M++; else if (fw) F++; else N++;
      ae += Math.abs(Math.min(f[i], 5) - Math.min(o, 5));
    });
    const n = H + M + F + N; if (!n) continue;
    res[id] = { H, M, F, N, n, csi: (H + 2) / (H + M + F + 5), mae: ae / n };
  }
  return res;
}
// Retours d'Antoine : [{t, wet, preds:{modèle: mm/h max prévu la veille}}]
function userSkill(obs) {
  const res = {};
  for (const [id] of MODELS) {
    let n = 0, ok = 0;
    for (const o of obs) { if (o.skip || o.preds?.[id] == null) continue; n++; if ((o.preds[id] >= WET) === o.wet) ok++; }
    if (n) res[id] = { n, ok, acc: (ok + 1.4) / (n + 2) };
  }
  return res;
}
// Poids final = base × (fiabilité relative)². Les retours prennent le relais : alpha = n/(n+10).
function computeWeights(auto, user) {
  const ids = MODELS.map(m => m[0]);
  const rel = (o, k) => { const v = ids.filter(i => o[i]).map(i => o[i][k]); const m = v.length ? v.reduce((a, b) => a + b) / v.length : 0; const r = {}; for (const i of ids) r[i] = o[i] && m ? o[i][k] / m : 1; return r; };
  const ra = rel(auto, 'csi'), ru = rel(user, 'acc');
  const nU = Math.max(0, ...ids.map(i => user[i]?.n || 0)), alpha = nU / (nU + 10);
  const W = {}, R = {};
  for (const [id, , base] of MODELS) { R[id] = (1 - alpha) * ra[id] + alpha * ru[id]; W[id] = base * R[id] * R[id]; }
  return { W, R, alpha, nU };
}
function tripPreds(prev, start, durMin) {
  const { precipT } = windowHours(start, durMin), out = {};
  for (const [id] of MODELS) { const f = prev?.d1[id]; if (!f) continue;
    const v = precipT.map(k => prev.idx.has(k) ? f[prev.idx.get(k)] : null).filter(x => x != null);
    if (v.length) out[id] = Math.max(...v); }
  return out;
}

if (typeof module !== 'undefined') module.exports = { analyseTrip, parseDet, parseEns, dayProfile, windowHours, key, MODELS, ENS_MODELS, parsePrev, autoSkill, userSkill, computeWeights, tripPreds, setWeights };

/* ======================= Interface ======================= */
if (typeof document !== 'undefined') {
  const $ = s => document.querySelector(s);
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const DEF = { from: '31 avenue Maunoury, 41000 Blois', to: '4 rue Bretonneau, 41260 La Chaussée-Saint-Victor', h1: '09:00', h2: '18:00', dur: 15,
    fromC: [47.5935, 1.3285], toC: [47.6075, 1.3565] };
  let cfg; try { cfg = { ...DEF, ...JSON.parse(localStorage.getItem('velo-cfg') || '{}') }; } catch { cfg = { ...DEF }; }
  const save = () => { try { localStorage.setItem('velo-cfg', JSON.stringify(cfg)); } catch {} };
  let data = null, dayOffset = null;

  async function geocode(q) {
    for (const url of [`https://data.geopf.fr/geocodage/search?q=${encodeURIComponent(q)}&limit=1`,
      `https://api-adresse.data.gouv.fr/search/?q=${encodeURIComponent(q)}&limit=1`]) {
      try { const r = await fetch(url); if (!r.ok) continue; const j = await r.json(); const c = j.features?.[0]?.geometry?.coordinates;
        if (c) return [c[1], c[0]]; } catch {}
    }
    return null;
  }

  async function load() {
    $('#status').textContent = 'Récupération des 7 modèles et des ensembles…';
    const lat = ((cfg.fromC[0] + cfg.toC[0]) / 2).toFixed(4), lon = ((cfg.fromC[1] + cfg.toC[1]) / 2).toFixed(4);
    const vars = 'precipitation,temperature_2m,apparent_temperature,relative_humidity_2m,dew_point_2m';
    const u1 = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=${vars}&models=${MODELS.map(m => m[0]).join(',')}&timezone=Europe%2FParis&past_days=1&forecast_days=3`;
    const u2 = `https://ensemble-api.open-meteo.com/v1/ensemble?latitude=${lat}&longitude=${lon}&hourly=precipitation&models=${ENS_MODELS.map(m => m[0]).join(',')}&timezone=Europe%2FParis&forecast_days=3`;
    const u3 = `https://previous-runs-api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=precipitation,precipitation_previous_day1&models=${MODELS.map(m => m[0]).join(',')}&timezone=Europe%2FParis&past_days=30&forecast_days=1`;
    const get = u => fetch(u).then(r => r.ok ? r.json() : Promise.reject(r.status));
    const [a, b, c] = await Promise.allSettled([get(u1), get(u2), get(u3)]);
    if (a.status !== 'fulfilled') { $('#status').textContent = 'Impossible de joindre Open-Meteo. Vérifie la connexion puis réessaie.'; return; }
    let prev = null; try { if (c.status === 'fulfilled') prev = parsePrev(c.value); } catch {}
    data = { det: parseDet(a.value), ens: b.status === 'fulfilled' ? parseEns(b.value) : null, prev, auto: prev ? autoSkill(prev) : {}, at: new Date() };
    reweight();
    if (dayOffset == null) { const n = new Date(), [hh, mm] = cfg.h2.split(':').map(Number); dayOffset = n.getHours() * 60 + n.getMinutes() > hh * 60 + mm + 30 ? 1 : 0; }
    render();
  }

  // Retours après trajet, gardés sur le téléphone
  const loadObs = () => { try { return JSON.parse(localStorage.getItem('velo-obs') || '[]'); } catch { return []; } };
  const saveObs = o => { try { localStorage.setItem('velo-obs', JSON.stringify(o.slice(-400))); } catch {} };
  function reweight() { const user = userSkill(loadObs()); data.user = user; data.wt = computeWeights(data.auto, user); setWeights(data.wt.W); }

  function pendingTrips() {
    const obs = new Set(loadObs().map(o => o.t)), out = [], now = new Date();
    for (let d = 0; d < 7 && out.length < 4; d++) {
      const day = new Date(); day.setHours(0, 0, 0, 0); day.setDate(day.getDate() - d);
      if (day.getDay() === 0 || day.getDay() === 6) continue;
      for (const [lab, hm] of [['retour', cfg.h2], ['aller', cfg.h1]]) {
        const s0 = at(day, hm); if (+s0 + cfg.dur * 60e3 > now || obs.has(key(s0) + hm)) continue;
        out.push({ s0, lab, id: key(s0) + hm });
      }
    }
    return out.slice(0, 4);
  }
  function renderFeedback() {
    const P = pendingTrips(), n = loadObs().filter(o => !o.skip).length;
    $('#fb').innerHTML = (P.length ? P.map(p => `<div class="fbrow"><span>${esc(p.s0.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric' }))} · ${p.lab} ${esc(cfg[p.lab === 'aller' ? 'h1' : 'h2'])}</span>
      <span class="fbb"><button data-id="${p.id}" data-t="${+p.s0}" data-v="1">Il a plu</button><button data-id="${p.id}" data-t="${+p.s0}" data-v="0">Sec</button><button data-id="${p.id}" data-t="${+p.s0}" data-v="x" aria-label="Pas roulé">–</button></span></div>`).join('')
      : '<p class="muted">Rien à noter pour l\'instant. Reviens après ton prochain trajet.</p>') +
      `<p class="muted">${n} retour${n > 1 ? 's' : ''} enregistré${n > 1 ? 's' : ''} · ils comptent pour ${Math.round((data.wt?.alpha || 0) * 100)} % dans la fiabilité (la moitié à partir de 10 retours).</p>`;
  }
  document.addEventListener('click', e => {
    const b = e.target.closest('#fb button'); if (!b || !data) return;
    const s0 = new Date(+b.dataset.t), o = loadObs();
    o.push(b.dataset.v === 'x' ? { t: b.dataset.id, skip: true } : { t: b.dataset.id, wet: b.dataset.v === '1', preds: tripPreds(data.prev, s0, +cfg.dur) });
    saveObs(o); reweight(); render();
  });

  function renderRel() {
    const A = data.auto || {}, U = data.user || {}, W = data.wt?.W || {}, tot = Object.values(W).reduce((a, b) => a + b, 0) || 1;
    const rows = MODELS.filter(([id]) => data.det.models[id]).map(([id, , base, short, col]) => {
      const a = A[id], u = U[id];
      return `<tr><td><i class="sw" style="background:${col}"></i>${short}</td><td class="n"><b>${Math.round((W[id] ?? base) / tot * 100)} %</b></td><td class="n">${a ? Math.round(a.csi * 100) + ' %' : '–'}</td><td class="n">${u ? `${u.ok}/${u.n}` : '–'}</td><td class="n">${a ? `${a.H}/${a.H + a.M}` : '–'}</td><td class="n">${a ? a.F : '–'}</td></tr>`;
    }).join('');
    $('#rel').innerHTML = `<table><thead><tr><th>Modèle</th><th class="n">Poids</th><th class="n">Réussite</th><th class="n">Retours</th><th class="n">Averses vues</th><th class="n">Fausses al.</th></tr></thead><tbody>${rows}</tbody></table>
      <p class="muted">${data.prev ? `Sur les 30 derniers jours (6h–22h), prévision de la veille comparée à l'analyse à très courte échéance d'AROME HD, AROME et ICON-D2, qui intègrent le radar : c'est une approximation de la pluie réelle, pas une mesure.` : 'Historique des prévisions indisponible : poids de base appliqués.'} Réussite = averses bien prévues ÷ (averses + ratés + fausses alertes).</p>`;
  }

  const at = (day, hm) => { const [h, m] = hm.split(':').map(Number); const d = new Date(day); d.setHours(h, m, 0, 0); return d; };
  const LV = [['Vélo', 'go'], ['Vélo, bien équipé', 'mid'], ['Plutôt pas', 'no']];
  const fmt = v => v == null ? '–' : `${Math.round(v)} °C`;

  function tripCard(title, r, passed) {
    if (!r) return `<article class="trip"><h3>${title}</h3><p class="muted">Pas encore de prévision pour cette échéance.</p></article>`;
    const det = r.rows.map(x => `<tr><td>${esc(x.label)}</td><td class="n">${x.rain.toFixed(1)}</td><td class="n">${fmt(x.tmin)}</td></tr>`).join('');
    const ens = r.ensRows.map(x => `<tr><td>${esc(x.label)}</td><td class="n" colspan="2">${x.wet}/${x.n} scénarios pluvieux</td></tr>`).join('');
    return `<article class="trip ${LV[r.level][1]}${passed ? ' passed' : ''}">
      <h3>${title} <span class="tag">${LV[r.level][0]}</span></h3>
      <div class="kpis"><div><b>${Math.round(r.prob * 100)} %</b><span>risque de pluie</span></div>
        <div><b>${r.rainWet ? r.rainWet.toFixed(1) : '0'}</b><span>mm/h si pluie</span></div>
        <div><b>${fmt(r.tmin)}</b><span>ressenti ${fmt(r.app)}</span></div></div>
      <p>${esc(r.why.join(' · '))}. Confiance <strong>${r.conf}</strong>${passed ? ' (créneau passé)' : ''}.</p>
      <details><summary>Détail par modèle</summary><table><thead><tr><th>Modèle</th><th class="n">Pluie mm/h</th><th class="n">T min</th></tr></thead><tbody>${det}${ens}</tbody></table>
      <p class="muted">Modèles d'accord sur la pluie : ${Math.round(r.pDet * 100)} %${r.pEns != null ? ` · ensembles : ${Math.round(r.pEns * 100)} %` : ''}. Pluie des 12 h précédentes : ${(r.past || 0).toFixed(1)} mm.</p></details></article>`;
  }

  function render() {
    if (!data) return;
    const day = new Date(); day.setHours(0, 0, 0, 0); day.setDate(day.getDate() + dayOffset);
    const go = at(day, cfg.h1), back = at(day, cfg.h2), now = new Date();
    const A = analyseTrip(data.det, data.ens, go, +cfg.dur), R = analyseTrip(data.det, data.ens, back, +cfg.dur);
    const live = [A && go > now - 30 * 60e3 ? A : null, R].filter(Boolean);
    const lvl = live.length ? Math.max(...live.map(x => x.level)) : null;
    document.querySelectorAll('.days button').forEach((b, i) => b.setAttribute('aria-pressed', i === dayOffset));
    $('#verdict').className = 'verdict ' + (lvl == null ? '' : LV[lvl][1]);
    $('#verdict').innerHTML = lvl == null ? '<b>Pas de prévision</b>' :
      `<b>${LV[lvl][0]}</b><span>${day.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })} · aller ${cfg.h1}, retour ${cfg.h2}</span>`;
    $('#trips').innerHTML = tripCard('Aller', A, go < now - 30 * 60e3) + tripCard('Retour', R, false);
    drawProfile(dayProfile(data.det, data.ens, day), [go.getHours() + go.getMinutes() / 60, back.getHours() + back.getMinutes() / 60]);
    renderRel(); renderFeedback();
    $('#status').textContent = `Mis à jour à ${data.at.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })} · ${Object.keys(data.det.models).length} modèles${data.ens ? ` + ${Object.keys(data.ens.models).length} ensembles` : ' (ensembles indisponibles)'}`;
  }

  function drawProfile(P, marks) {
    const s = $('#chart'), W8 = WEIGHTS, act = MODELS.filter(([id]) => P.some(p => p.per[id] != null));
    const wmax = Math.max(...act.map(([id, , b]) => W8[id] ?? b), 0.001), tot = act.reduce((t, [id, , b]) => t + (W8[id] ?? b), 0) || 1;
    const draw = () => {
      const W = s.clientWidth, H = s.clientHeight, top = 18, bot = 40, x0 = 6, n = P.length, bw = (W - x0 * 2) / n;
      const max = Math.max(2, ...P.flatMap(p => [p.rain || 0, ...Object.values(p.per)].map(v => Math.min(v, 8)))), y = v => H - bot - (Math.min(v, 8) / max) * (H - top - bot);
      let g = '';
      for (const m of marks) { const x = x0 + (m - P[0].h) * bw; g += `<rect x="${x}" y="${top - 6}" width="${bw * cfg.dur / 60}" height="${H - bot - top + 6}" class="win"/>`; }
      P.forEach((p, i) => { const x = x0 + i * bw;
        if (p.rain) g += `<rect x="${x + 2}" y="${y(p.rain)}" width="${bw - 4}" height="${H - bot - y(p.rain)}" rx="2" class="bar" style="opacity:${0.25 + 0.45 * (p.p ?? 0.5)}"/>`;
        if (W > 420 || i % 2 === 0) g += `<text x="${x + bw / 2}" y="${H - bot + 15}" class="lb">${p.h}h</text>`;
        if (p.temp != null && (W > 520 || i % 2 === 0)) g += `<text x="${x + bw / 2}" y="${H - 6}" class="tp">${Math.round(p.temp)}°</text>`; });
      // Courbes concurrentes : opacité et épaisseur selon le poids du modèle (les plus fiables dessinées en dernier)
      for (const [id, , b, , col] of [...act].sort((u, v) => (W8[u[0]] ?? u[2]) - (W8[v[0]] ?? v[2]))) {
        const r = (W8[id] ?? b) / wmax, pts = P.map((p, i) => p.per[id] == null ? null : `${(x0 + (i + 0.5) * bw).toFixed(1)},${y(p.per[id]).toFixed(1)}`).filter(Boolean).join(' ');
        g += `<polyline points="${pts}" fill="none" stroke="${col}" stroke-width="${(1 + 2.5 * r).toFixed(1)}" stroke-linejoin="round" stroke-opacity="${(0.15 + 0.85 * r).toFixed(2)}"/>`;
      }
      g += `<line x1="0" x2="${W}" y1="${H - bot}" y2="${H - bot}" class="ax"/>`;
      s.innerHTML = g; };
    draw(); if (s._ro) s._ro.disconnect();
    s._ro = new ResizeObserver(draw); s._ro.observe(s);
    $('#legend').innerHTML = [...act].sort((u, v) => (W8[v[0]] ?? v[2]) - (W8[u[0]] ?? u[2])).map(([id, , b, short, col]) => { const r = (W8[id] ?? b) / wmax;
      return `<span style="opacity:${(0.45 + 0.55 * r).toFixed(2)}"><i class="sw" style="background:${col}"></i>${short} ${Math.round((W8[id] ?? b) / tot * 100)} %</span>`; }).join('');
  }

  // Réglages
  const form = $('#cfg');
  for (const k of ['from', 'to', 'h1', 'h2', 'dur']) form.elements[k].value = cfg[k];
  form.addEventListener('submit', async e => {
    e.preventDefault(); const f = form.elements; $('#cfgmsg').textContent = 'Localisation des adresses…';
    const moved = f.from.value !== cfg.from || f.to.value !== cfg.to;
    Object.assign(cfg, { from: f.from.value.trim(), to: f.to.value.trim(), h1: f.h1.value, h2: f.h2.value, dur: Math.max(5, +f.dur.value || 15) });
    if (moved) { const [a, b] = await Promise.all([geocode(cfg.from), geocode(cfg.to)]);
      if (!a || !b) { $('#cfgmsg').textContent = 'Adresse introuvable, précise-la (numéro, rue, code postal).'; return; }
      cfg.fromC = a; cfg.toC = b; }
    save(); $('#cfgmsg').textContent = 'Enregistré.'; load();
  });
  document.querySelectorAll('.days button').forEach((b, i) => b.addEventListener('click', () => { dayOffset = i; render(); }));
  $('#refresh').addEventListener('click', load);

  // Premier lancement : géocodage précis des adresses par défaut
  (async () => {
    if (!cfg.geo) { const [a, b] = await Promise.all([geocode(cfg.from), geocode(cfg.to)]); if (a && b) { cfg.fromC = a; cfg.toC = b; cfg.geo = 1; save(); } }
    load();
  })();
  document.addEventListener('visibilitychange', () => { if (!document.hidden && data && Date.now() - data.at > 20 * 60e3) load(); });
}
