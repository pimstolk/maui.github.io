import { fmt, gaugePct, stageLabel } from './format.js?v=25da5fd1';
import { meldingBestanden, ankerBestanden, alarmReeks, SIGNAAL, PROEF } from './stem.js';
import { kaartSvg } from './kaart.js';

// Data source: 'local' (served by the Pi, uses /ws) or 'cloud' (GitHub Pages,
// reads a public Adafruit IO feed). config.js sets window.RENOGY_CONFIG.
const CFG = (typeof window !== 'undefined' && window.RENOGY_CONFIG) || { mode: 'local' };

let _lastAis = [];          // latest AIS targets (for the radar map)
let _self = null;           // our own {lat, lon, heading_deg}
let _aisMapOpen = false;
let _kaartAis = null;        // álle schepen voor de kaart (/api/ais/kaart), alleen aan boord
// De schaal van + en - (NM, of null = automatisch). Bewaard, zodat een herstart
// van de kiosk hem niet terugzet.
let _kaartBereik = (() => {
  try { const v = Number(localStorage.getItem('maui.verkeerBereik')); return v > 0 ? v : null; }
  catch (e) { return null; }
})();
// Noord boven (standaard, met een koerspijl) of koers boven (de kaart draait mee).
let _kaartKoersBoven = (() => {
  try { return localStorage.getItem('maui.verkeerKoersBoven') === '1'; }
  catch (e) { return false; }
})();
let _settings = null;       // de instellingen; komen mee over de websocket
let _alarm = null;          // het scheepsalarm zoals de Pi het beoordeelt (aisalarm.py)
let _wachters = [];         // wie zich als oor gemeld heeft (de telefoon)
let _lastBeep = 0;
let _spreekt = false;       // een melding loopt; er mag er geen tweede overheen
let _saveTimer = 0;
let _audioCtx = null;
let _zonRen = null;         // Renogy-zon (W), uit de lader
let _zonVic = null;         // Victron-zon (W), som van de MPPT's
let _oordeel = null;        // het verkeersoordeel (verkeerOordeel), voor kaart en lijst
let _aisBron = null;        // staat de AIS aan? {aan, sinds} van de Pi (signalk.ais_bron)

const U = (v, unit, d = 1) => `${fmt(v, unit, d)}<small>${unit}</small>`;

// Pure-ish: takes a document and a setGauge fn so it is unit-testable in node.
export function applyReading(r, doc = document, setGauge = defaultSetGauge) {
  const set = (id, html) => { const e = doc.getElementById(id); if (e) e.innerHTML = html; };
  const text = (id, t) => { const e = doc.getElementById(id); if (e) e.textContent = t; };

  set('soc', r.soc == null ? '–' : String(Math.round(r.soc)));
  set('battV', U(r.battery_voltage, 'V', 1));
  set('battA', U(r.charge_current, 'A', 1));
  set('battT', U(r.battery_temp, '°C', 0));

  set('pvPower', r.pv_power == null ? '–' : String(Math.round(r.pv_power)));
  set('pvV', U(r.pv_voltage, 'V', 1));
  set('pvA', U(r.pv_current, 'A', 1));

  set('altPower', r.alt_power == null ? '–' : String(Math.round(r.alt_power)));
  set('altV', U(r.alt_voltage, 'V', 1));
  set('altA', U(r.alt_current, 'A', 1));

  // de eenheid staat al in index.html ("Ah Ah" op het scherm)
  if (r.ah_today != null) set('ahToday', Number(r.ah_today).toFixed(1));
  if (r.wh_today != null) set('whToday', U(r.wh_today, 'Wh', 0));
  if (r.peak_power_today != null) set('peakW', U(r.peak_power_today, 'W', 0));
  if (r.batt_max_v_today != null) set('maxV', U(r.batt_max_v_today, 'V', 1));

  text('stageName', stageLabel(r.charge_status));
  text('fPv', `${r.pv_power == null ? '–' : Math.round(r.pv_power)} W`);
  text('fComb', `${fmt(r.charge_current, 'A', 1)} A`);

  setGauge('battery', gaugePct(r.soc, 100));
  setGauge('solar', gaugePct(r.pv_power, 360));
  setGauge('alt', gaugePct(r.alt_power, 600));
  _zonRen = r.pv_power;
  renderZon(doc);
}

// Combined solar: the "Zon (totaal)" hero = Renogy PV + every Victron MPPT.
// victron is a {name: {solar_power, battery_voltage, ...}} map; totalSolar comes
// from the backend so both sides agree.
export function applyVictron(victron, totalSolar, doc = document) {
  const set = (id, html) => { const e = doc.getElementById(id); if (e) e.innerHTML = html; };
  let vic = 0;
  for (const d of Object.values(victron || {})) if (d && d.solar_power) vic += d.solar_power;
  set('totalSolar', totalSolar == null ? '–' : String(Math.round(totalSolar)));
  set('vicSolar', String(Math.round(vic)));
  _zonVic = vic;
  renderZon(doc);
}

// Welk paneel levert nu het meest (B2): twee balken, de grootste is vol.
function renderZon(doc = document) {
  const z = zonRace(_zonRen, _zonVic);
  const balk = (id, pct, wint) => {
    const e = doc.getElementById(id);
    if (!e || !e.style) return;
    e.style.width = pct + '%';
    if (e.classList) e.classList.toggle('wint', wint);
  };
  balk('zonVicBar', z.vicPct, z.vicPct === 100 && z.renPct < 100);
  balk('zonRenBar', z.renPct, z.renPct === 100 && z.vicPct < 100);
  const t = doc.getElementById('zonTekst');
  if (t) t.textContent = z.tekst;
}

function defaultSetGauge(name, pct) {
  const Circ = 2 * Math.PI * 86;
  const arc = document.querySelector(`[data-color=${name}] .arc`);
  if (arc) arc.style.strokeDashoffset = Circ * (1 - pct);
}

// go2rtc WebRTC player URL for the Camera tab. Built from the page's own host so
// it works on the boat TV (localhost) and for remote viewers (Pi LAN ip) alike.
export function cameraStreamUrl(hostname, { port = 1984, src = 'boatcam' } = {}) {
  return `http://${hostname}:${port}/webrtc.html?src=${src}`;
}
// expose to the inline tab-wiring script (evaluated at click-time, after this module loads)
if (typeof window !== 'undefined') window.cameraStreamUrl = cameraStreamUrl;

// PTZ control: press starts a continuous move, release stops it. A quick tap =
// a short move (nudge); a hold = a sweep. A safety timer stops the camera if a
// release event is ever missed (finger slides off the button). `post(move)`
// performs the request; timer fns are injectable for tests.
export function makePtzController(post, { safetyMs = 4000,
    setTimer = (typeof setTimeout !== 'undefined' ? setTimeout : null),
    clearTimer = (typeof clearTimeout !== 'undefined' ? clearTimeout : null) } = {}) {
  let timer = null;
  const clear = () => { if (timer != null) { clearTimer(timer); timer = null; } };
  return {
    press(move) {
      clear();
      post(move);
      timer = setTimer(() => { timer = null; post('stop'); }, safetyMs);
    },
    release() { clear(); post('stop'); },
  };
}
if (typeof window !== 'undefined') window.makePtzController = makePtzController;

// ---- het scheepsalarm ----
//
// Sinds 19-09-2026 beoordeelt de Pi het scheepsalarm zelf (aisalarm.py) en
// zendt hij de uitkomst uit: dreigingen, of er geluid moet zijn, tot wanneer
// het stil is. Dit scherm speelt dat na en stuurt alleen bevestigingen en
// snooze terug. Daarvoor besliste elke luisteraar zelf, met als gevolg dat
// snooze per apparaat gold, dat niemand wist of de telefoon wel luisterde, en
// dat de lijst eerst werd afgeknipt op "aantal tonen" en daarna pas op
// ramkoers werd bekeken -- een schip op twee mijl viel dan buiten beeld.

const klokKort = (s) => new Date(s * 1000).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });

/** De tekst van de alarmbalk uit wat de Pi meldt. Puur, voor node. */
export function alarmTekst(alarm) {
  const d = (alarm && alarm.dreigingen) || [];
  if (!d.length) return { tonen: false, geluid: false, tekst: '', schip: null };
  const near = d[0];
  const tcpa = near.tcpa_min != null ? ` · ${Math.round(near.tcpa_min)} min` : '';
  const reden = near.reden === 'ramkoers' ? 'ramkoers' : 'dichtbij';
  const staart = alarm.stil_tot ? `  (stil tot ${klokKort(alarm.stil_tot)})`
    : (!alarm.geluid ? '  (bevestigd)' : '');
  return {
    tonen: true, geluid: !!alarm.geluid, schip: near,
    tekst: `⚠ ${near.name} · ${Number(near.dist_nm).toFixed(2)} NM${tcpa} · ${reden}${staart}`,
  };
}

/**
 * Het oor-lampje: luistert er een telefoon, en hoe hard staat hij?
 *
 * Rood zodra er niemand luistert terwijl er iets te bewaken valt (alarm aan
 * of een anker uit). Een telefoon die wel luistert maar zacht staat is oranje:
 * een alarm op twintig procent is fluisteren.
 */
export function wachterTekst(wachters, { alarmAan = true, ankerActief = false } = {}) {
  const lijst = wachters || [];
  const oren = lijst.filter((w) => w.vers && w.luistert);
  const nodig = alarmAan || ankerActief;
  if (oren.length) {
    const w = oren[0];
    const vol = w.volume == null ? null : Math.round(w.volume * 100);
    if (vol != null && vol < 50) {
      return { tekst: `oor · ${w.naam} luistert · VOLUME ${vol}%`, klasse: 'let', kort: `${vol}%` };
    }
    return { tekst: `oor · ${w.naam} luistert${vol != null ? ` · ${vol}%` : ''}`, klasse: 'goed' };
  }
  const bekend = lijst[0];
  if (bekend) {
    const wat = bekend.luistert ? 'stil sinds' : 'luistert niet sinds';
    return { tekst: `oor · ${bekend.naam} ${wat} ${klokKort(bekend.laatst)}`, klasse: nodig ? 'alarm' : 'stil' };
  }
  return { tekst: 'geen oor', klasse: nodig ? 'alarm' : 'stil' };
}

// De veiligheidsstraal loopt van 0,1 tot 45 NM -- een factor 450. Op een rechte
// schuif zouden de waarden die er in nauw vaarwater toe doen (0,3 tot 1 NM) in
// de eerste procenten van de baan geperst worden, precies waar je met een vinger
// op een kuipscherm het minst nauwkeurig bent. Daarom schuift hij langs deze
// vaste reeks: fijn waar het om scheepslengtes gaat, grof waar het om uren gaat.
export const STRAAL_NM = [0.1, 0.2, 0.3, 0.5, 0.75, 1, 1.5, 2, 3, 4,
                          5, 7.5, 10, 15, 20, 25, 30, 35, 40, 45];

// Bij welke stap hoort een bewaarde waarde? De dichtstbijzijnde, zodat een
// waarde van voor deze reeks (of met de hand gezet) blijft staan waar hij hoort
// in plaats van naar het begin te springen.
export function straalIndex(nm, schaal = STRAAL_NM) {
  const v = Number(nm);
  if (!Number.isFinite(v)) return 0;
  let beste = 0;
  for (let i = 1; i < schaal.length; i++) {
    if (Math.abs(schaal[i] - v) < Math.abs(schaal[beste] - v)) beste = i;
  }
  return beste;
}

// En terug: welke straal hoort bij stap i. Buiten de reeks wordt afgekapt, zodat
// een rare schuifstand nooit een onbedoelde straal oplevert.
export function straalWaarde(i, schaal = STRAAL_NM) {
  const n = Math.round(Number(i));
  if (!Number.isFinite(n)) return schaal[0];
  return schaal[Math.max(0, Math.min(schaal.length - 1, n))];
}
if (typeof window !== 'undefined') {
  window.STRAAL_NM = STRAAL_NM;
  window.straalIndex = straalIndex; window.straalWaarde = straalWaarde;
}

// ---- boat instruments (NMEA 2000 via SignalK) ----
export function windLabel(awaDeg) {
  if (awaDeg == null) return '—';
  const side = awaDeg >= 0 ? 'SB' : 'BB';          // stuurboord / bakboord
  return `${Math.abs(Math.round(awaDeg))}° ${side}`;
}

export function applyBoat(b, doc = document) {
  if (!b) return;
  const set = (id, html) => { const e = doc.getElementById(id); if (e) e.innerHTML = html; };
  const u = (v, unit, d = 1) => (v == null ? '–' : `${Number(v).toFixed(d)}<small>${unit}</small>`);

  set('aws', b.aws_kn == null ? '–' : Number(b.aws_kn).toFixed(1));
  set('awsNow', b.aws_kn == null ? '–' : Number(b.aws_kn).toFixed(1));
  set('awaLabel', windLabel(b.awa_deg));
  set('hdg', b.heading_deg == null ? '–' : `${Math.round(b.heading_deg)}°`);
  set('stw', u(b.stw_kn, 'kn', 1));
  set('sog', u(b.sog_kn, 'kn', 1));
  set('depth', b.depth_m == null ? '–' : `${Number(b.depth_m).toFixed(1)}<small>m</small>`);
  set('rudder', b.rudder_deg == null ? '–' : `${Math.round(b.rudder_deg)}°`);
  set('rot', b.rot_deg_min == null ? '–' : `${Math.round(b.rot_deg_min)}<small>°/min</small>`);
  // motorvak (B2): een sensorfout (de uitlaat gaf ook -1760 °C) komt er niet op
  const motor = motorOordeel(b.engineroom_c, b.exhaust_c);
  set('engTemp', u(motor.ruimte, '°C', 0));
  set('exhTemp', u(motor.uitlaat, '°C', 0));
  set('motorTekst', motor.tekst);
  zetStand(doc.getElementById('motorTile'), ['ok', 'warm', 'heet', 'geen'], motor.niveau);
  // ware wind naast de roos (de roos zelf blijft schijnbaar)
  const ww = wareWind(b);
  set('tws', ww ? dec(ww.kn) : '–');
  set('twd', ww ? `uit ${String(ww.uit).padStart(3, '0')}°` : '');
  set('awaTekst', windLabel(b.awa_deg));
  // barometer: op 04-12-2026 is er geen op de bus
  const heeftDruk = getal(b.druk_hpa);
  set('druk', heeftDruk ? `${Math.round(b.druk_hpa)}<small>hPa</small>` : 'Geen barometer');
  zetStand(doc.getElementById('drukTile'), ['geen'], heeftDruk ? null : 'geen');
  set('logNm', b.log_nm == null ? '–' : `${Math.round(b.log_nm)}<small>nm</small>`);
  set('cog', b.cog_deg == null ? '–' : `${Math.round(b.cog_deg)}°`);

  // Drinkwatertank (STR-2). Het vak staat er altijd (Pim: "Als die niet
  // verbonden is, wil ik dat er staat dat de watertanksensor offline is").
  // Geen stand = de gever is niet op de bus, of zijn laatste stand is ouder dan
  // 10 minuten (signalk.extract_water).
  const waterRow = doc.getElementById('waterRow');
  if (waterRow) {
    const pct = b.water_pct;
    const offline = pct == null;
    waterRow.hidden = false;
    if (waterRow.classList) waterRow.classList.toggle('offline', offline);
    set('waterPct', offline ? 'Watertanksensor offline' : `${Math.round(pct)}%`);
    set('waterL', offline || b.water_l == null ? '' : `${b.water_l}<small>L</small>`);
    const bar = doc.getElementById('waterBar');
    if (bar) bar.style.height = `${offline ? 0 : Math.round(pct)}%`;   // staande balk (Pim, 08-12-2026)
  }

  // expose GPS position for the weather buttons + AIS radar (fallback if absent)
  if (b.lat != null && b.lon != null) {
    _self = { lat: b.lat, lon: b.lon, heading_deg: b.heading_deg, variatie_deg: b.variatie_deg,
      cog_deg: b.cog_deg, sog_kn: b.sog_kn };
    if (typeof window !== 'undefined') window.__latlon = [b.lat, b.lon];
  }

  const card = doc.getElementById('compassCard');
  if (card && b.heading_deg != null) card.style.transform = `rotate(${-b.heading_deg}deg)`;
  const arrow = doc.getElementById('windArrow');
  if (arrow && b.awa_deg != null) {
    arrow.style.transform = `rotate(${b.awa_deg}deg)`;
    arrow.style.color = b.awa_deg >= 0 ? '#2bd576' : '#ff5d63';
  }
  const dt = doc.getElementById('depthTile');
  if (dt && dt.classList) dt.classList.toggle('warn', b.depth_m != null && b.depth_m < 1.0);
}

// Zet precies één van de standen als class (of geen, bij null).
function zetStand(el, standen, stand) {
  if (!el || !el.classList) return;
  el.classList.remove(...standen);
  if (stand) el.classList.add(stand);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// ---- Kuipscherm B2 (04-12-2026): de oordelen. Pure functies; het scherm
// schrijft alleen op wat hier beslist wordt. ----
// Opletten: een schip dat binnen het uur dichter dan 2 NM komt. Alarm blijft
// het oordeel van de Pi (aisalarm.py, standaard 0,3 NM binnen 12 min).
const OPLETTEN_CPA_NM = 2;
const OPLETTEN_TCPA_MIN = 60;
// Wie langzamer dan dit op ons af komt, nadert niet: aan de steiger gaf AIS-
// gewiebel buren een CPA van 0,0 NM "over 1-2 min", rekenkundig ~1,2 kn (Pi,
// 04-12-2026). Op zee gaat wat echt nadert ruim sneller; dichterbij dan de
// straal (0,5 NM) vangt het alarm van de Pi het toch. Varen wíj op een
// stilliggend schip af, dan telt onze eigen vaart in de relatieve snelheid.
const MIN_NADER_KN = 2;
// Gemeten met draaiende motor (dynamo > 100 W), seizoen 2026: motorruimte p50
// 52 °C, max 65; uitlaat p50 62 °C, max 81. De grenzen liggen daarboven.
const MOTOR = { ruimte: [70, 80], uitlaat: [85, 95] };
// De uitlaatsensor gaf ook -1760 en 175 °C bij stilstaande motor: buiten dit
// bereik is het een sensorfout, geen temperatuur.
const SENSOR_BEREIK = [-20, 250];
const RAD = Math.PI / 180;
const getal = (v) => typeof v === 'number' && Number.isFinite(v);
// met een punt, zoals alle andere getallen op het kuipscherm (6.8 kn, 13.4 V)
const dec = (v, d = 1) => Number(v).toFixed(d);

// dreig: een Map mmsi → niveau (dreigingNiveaus), of een Set: dan is elke dreiging alarm
export function schipNiveau(s, dreig) {
  if (dreig && dreig.has(s.mmsi)) return dreig instanceof Map ? dreig.get(s.mmsi) : 'alarm';
  if (getal(s.cpa_nm) && getal(s.tcpa_min) && s.tcpa_min > 0
      && s.tcpa_min <= OPLETTEN_TCPA_MIN && s.cpa_nm < OPLETTEN_CPA_NM
      && naderKn(s) >= MIN_NADER_KN) return 'opletten';
  return 'veilig';
}

// De relatieve snelheid (kn) waarmee het schip zijn dichtste punt nadert: de
// afgelegde weg langs de lijn (Pythagoras uit afstand en CPA) gedeeld door de tijd.
function naderKn(s) {
  if (!getal(s.dist_nm)) return Infinity;            // zonder afstand niet afkeuren
  const weg = Math.sqrt(Math.max(0, s.dist_nm * s.dist_nm - s.cpa_nm * s.cpa_nm));
  return weg / (s.tcpa_min / 60);
}

// Tijd tot het dichtste punt: "34 m", "1u40", "weg" (al voorbij), "–" (geen koers)
export function tcpaTekst(min) {
  if (!getal(min)) return '–';
  if (min <= 0) return 'weg';
  const m = Math.round(min);
  return m < 60 ? `${m} m` : `${Math.floor(m / 60)}u${String(m % 60).padStart(2, '0')}`;
}

const naderZin = (s) => `${s.name} komt tot ${dec(s.cpa_nm)} NM over ${Math.round(s.tcpa_min)} min`;

// Eén zin boven de kaart. Een dreiging van de Pi gaat altijd voor, ook als ze
// niet in de lijst staat; zonder geluid (gezien of stil) is het opletten.
// Dezelfde sleutel als de Pi (aisalarm._id): MMSI, anders naam, anders plek.
const dreigId = (d) => String(d.mmsi || d.name || `${d.lat},${d.lon}`);

// Per dreiging van de Pi: 'alarm' als hij klinkt en nog niet gezien is, anders
// 'opletten'. Het alarm van de Pi is één vlag; welk schip klinkt, zegt bevestigd.
export function dreigingNiveaus(alarm) {
  const m = new Map();
  const gezien = new Set((alarm && alarm.bevestigd) || []);
  ((alarm && alarm.dreigingen) || []).forEach((d) => {
    m.set(d.mmsi, alarm.geluid && !gezien.has(dreigId(d)) ? 'alarm' : 'opletten');
  });
  return m;
}

export function verkeerOordeel(lijst, alarm, aisBron = null) {
  // AIS uit: wat SignalK nog aan schepen en dreigingen heeft, zijn spoken
  if (aisBron && aisBron.aan === false) return { niveau: 'opletten', kop: 'Let op', tekst: 'AIS staat uit', mmsi: null };
  const dreigingen = (alarm && alarm.dreigingen) || [];
  if (dreigingen.length) {
    // het ergste schip, bij gelijk niveau de kleinste CPA (binnen de straal: de afstand)
    const niveaus = dreigingNiveaus(alarm);
    const rang = (d) => (niveaus.get(d.mmsi) === 'alarm' ? 0 : 1);
    const dichtst = (d) => (getal(d.cpa_nm) ? d.cpa_nm : getal(d.dist_nm) ? d.dist_nm : Infinity);
    const d = [...dreigingen].sort((a, b) => (rang(a) - rang(b)) || (dichtst(a) - dichtst(b)))[0];
    const niveau = niveaus.get(d.mmsi);
    const tekst = d.reden === 'straal' || !getal(d.cpa_nm) || !getal(d.tcpa_min)
      ? `${d.name} binnen de straal, op ${dec(d.dist_nm)} NM` : naderZin(d);
    return { niveau, kop: niveau === 'alarm' ? 'Alarm' : 'Opletten', tekst, mmsi: d.mmsi ?? null };
  }
  const schepen = lijst || [];
  if (!schepen.length) return { niveau: 'veilig', kop: 'Veilig', tekst: 'Geen schepen in beeld', mmsi: null };
  const opletten = schepen.filter(s => schipNiveau(s, null) === 'opletten')
    .sort((a, b) => (a.cpa_nm - b.cpa_nm) || (a.tcpa_min - b.tcpa_min));
  if (opletten.length) {
    const s = opletten[0];
    return { niveau: 'opletten', kop: 'Opletten', tekst: naderZin(s), mmsi: s.mmsi ?? null };
  }
  return { niveau: 'veilig', kop: 'Veilig', tekst: 'Geen schip komt binnen 2 NM', mmsi: null };
}

// Hoe het schip ten opzichte van ons beweegt: van nu (start) tot het dichtste
// punt (cpa), en een stuk verder (eind). NM oost/noord, ware richtingen. Zonder
// eigen koers rekent het met Maui stilliggend, net als de Pi (signalk.cpa_tcpa).
export function naderingsLijn(s, self) {
  if (!s || !self || ![s.lat, s.lon, s.cog_deg, s.sog_kn, self.lat, self.lon].every(getal)) return null;
  const coslat = Math.cos(self.lat * RAD);
  const o = (s.lon - self.lon) * coslat * 60, n = (s.lat - self.lat) * 60;
  const snel = (cog, sog) => (getal(cog) && getal(sog) ? [sog * Math.sin(cog * RAD), sog * Math.cos(cog * RAD)] : [0, 0]);
  const [tx, ty] = snel(s.cog_deg, s.sog_kn);
  const [ex, ey] = snel(self.cog_deg, self.sog_kn);
  const vx = tx - ex, vy = ty - ey, v2 = vx * vx + vy * vy;
  if (v2 < 1e-9) return null;
  const t = -(o * vx + n * vy) / v2;                  // uren tot het dichtste punt
  if (t <= 0) return null;                           // al voorbij
  const cpa = [o + vx * t, n + vy * t];
  return { start: [o, n], cpa, eind: [cpa[0] + vx * t / 2, cpa[1] + vy * t / 2] };
}

export function motorOordeel(ruimte, uitlaat) {
  const geldig = (v) => (getal(v) && v >= SENSOR_BEREIK[0] && v <= SENSOR_BEREIK[1] ? v : null);
  const r = geldig(ruimte), u = geldig(uitlaat);
  if (r == null && u == null) return { niveau: 'geen', tekst: 'Geen meting', ruimte: null, uitlaat: null };
  const stand = (v, [warm, heet]) => (v == null ? 0 : v >= heet ? 2 : v >= warm ? 1 : 0);
  const k = Math.max(stand(r, MOTOR.ruimte), stand(u, MOTOR.uitlaat));
  return { niveau: ['ok', 'warm', 'heet'][k], tekst: ['In orde', 'Warm', 'Te heet'][k], ruimte: r, uitlaat: u };
}

// Victron tegen Renogy: de grootste is de volle balk; binnen 10% is het gelijk op.
export function zonRace(renogyW, victronW) {
  const r = getal(renogyW) && renogyW > 0 ? renogyW : 0;
  const v = getal(victronW) && victronW > 0 ? victronW : 0;
  if (r + v < 5) return { renPct: 0, vicPct: 0, tekst: 'Geen zon' };
  const max = Math.max(r, v);
  const tekst = Math.abs(r - v) <= 0.1 * max ? 'Gelijk op' : `${v > r ? 'Victron' : 'Renogy'} levert het meest`;
  return { renPct: Math.round(r / max * 100), vicPct: Math.round(v / max * 100), tekst };
}

// Ware wind uit de schijnbare: de vaart eraf (door het water, anders over de
// grond). "uit" in kompasgraden, net als de kompaskoers waarin Pim denkt.
export function wareWind(b) {
  if (!b || !getal(b.aws_kn) || !getal(b.awa_deg) || !getal(b.heading_deg)) return null;
  const vaart = getal(b.stw_kn) ? b.stw_kn : getal(b.sog_kn) ? b.sog_kn : 0;
  const u = b.aws_kn * Math.cos(b.awa_deg * RAD) - vaart, v = b.aws_kn * Math.sin(b.awa_deg * RAD);
  const twa = Math.atan2(v, u) / RAD;
  return { kn: Math.round(Math.hypot(u, v) * 10) / 10,
    uit: Math.round((((b.heading_deg + twa) % 360) + 360) % 360) % 360 };
}

// [[ts, kn], ...]: de laatste vijf minuten tegen de eerste vijf; 2 kn telt.
export function windTrend(points) {
  if (!points || points.length < 4) return '';
  const t0 = points[0][0], t1 = points[points.length - 1][0];
  const gem = (a) => a.reduce((s, p) => s + (p[1] || 0), 0) / a.length;
  const d = gem(points.filter(p => p[0] >= t1 - 300)) - gem(points.filter(p => p[0] <= t0 + 300));
  // De geschiedenis is schijnbare wind (core.record_wind). Voor de wind afvallen
  // laat die dalen terwijl de ware wind gelijk blijft: zeg dus welke het is.
  return `schijnbaar ${d >= 2 ? 'neemt toe' : d <= -2 ? 'neemt af' : 'gelijk'}`;
}

// Zuinig tekenen: de websocket stuurt ~2,4 berichten per seconde; het scherm
// tekent er hooguit één per minMs, met de laatste waarde van elk veld.
export function maakTekenaar(teken, { minMs = 1000, nu = () => Date.now(), later = (fn, ms) => setTimeout(fn, ms) } = {}) {
  let laatst = -Infinity, wacht = null, gepland = false;
  const nuTekenen = () => { gepland = false; laatst = nu(); const d = wacht; wacht = null; teken(d); };
  return (data) => {
    wacht = wacht ? { ...wacht, ...data } : { ...data };
    if (gepland) return;
    const rust = minMs - (nu() - laatst);
    if (rust <= 0) nuTekenen();
    else { gepland = true; later(nuTekenen, rust); }
  };
}

// Schepen dichtbij (B2): per schip een stip (alarm/opletten/veilig), de naam,
// de afstand nu, de dichtste nadering (alleen als het schip nadert) en over hoe
// lang. Een dreiging van de Pi krijgt .ais-threat: tik = gezien.
export function renderAis(list, doc = document, threatMmsi = null, aisBron = null) {
  const el = doc.getElementById('aisTable');
  if (!el) return;
  if (aisBron && aisBron.aan === false) {
    el.innerHTML = '<div class="ais-empty ais-uit">AIS staat uit</div>';
    return;
  }
  if (!list || !list.length) {
    el.innerHTML = '<div class="ais-empty">geen schepen</div>';
    return;
  }
  const threats = threatMmsi || new Set();
  // nu: onder 1 NM op twee decimalen (haven); de CPA zoals in het oordeel, op één
  const nm = (v) => (getal(v) ? dec(v, v < 1 ? 2 : 1) : '–');
  el.innerHTML = list.slice(0, 20).map((s) => {
    const niveau = schipNiveau(s, threats);
    const nadert = getal(s.tcpa_min) && s.tcpa_min > 0;
    const cls = threats.has(s.mmsi) ? 'ais-row ais-threat' : 'ais-row';
    return `<div class="${cls}" data-mmsi="${s.mmsi == null ? '' : s.mmsi}">` +
      `<span class="ais-dot ${niveau}"></span>` +
      `<span class="ais-n">${escapeHtml(s.name)}</span>` +
      `<span class="ais-d">${nm(s.dist_nm)}</span>` +
      `<span class="ais-cpa ${niveau}">${nadert && getal(s.cpa_nm) ? dec(s.cpa_nm) : '–'}</span>` +
      `<span class="ais-t">${tcpaTekst(s.tcpa_min)}</span></div>`;
  }).join('');
}

// ---- AIS radar map (self-rendered from our bus AIS; no internet needed) ----
function niceCeilRange(nm) {
  for (const s of [0.25, 0.5, 1, 2, 3, 5, 10, 20]) if (nm <= s) return s;
  return Math.ceil(nm / 10) * 10;
}

// Afstandsschaal (NM): tot hier vrijwel lineair, daarboven logaritmisch. Zo staan
// álle schepen op de kaart (Pim: "ik wil echt alle schepen zien") en ligt de haven
// toch uit elkaar als het verste schip op 20 NM ligt. Richtingen kloppen altijd;
// alleen de afstanden tussen de ringen worden zachter -- de ringen hebben labels.
const KAART_D0 = 0.1;
const MOOIE_NM = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 50, 100];
// De stappen van + en -. null = automatisch: alle schepen passen.
const BEREIKEN = [0.25, 0.5, 1, 2, 5, 10, 20, 50, 100];

// richting +1 = '+' (inzoomen), -1 = '-' (uitzoomen). Uitzoomen tot alles past
// zet hem terug op automatisch, zodat hij weer meegroeit met het verkeer.
export function volgendBereik(huidig, auto, richting) {
  const nu = huidig ?? auto;
  if (richting > 0) {
    const kleiner = BEREIKEN.filter(b => b < nu);
    if (kleiner.length) return kleiner[kleiner.length - 1];
    return huidig == null ? null : BEREIKEN[0];      // niets om in te zoomen
  }
  const groter = BEREIKEN.find(b => b > nu);
  if (huidig != null && nu >= auto) return groter ?? nu;   // met de hand al ruimer dan nodig: verder uit
  return groter == null || groter >= auto ? null : groter;
}

export function autoBereik(ais) {
  let m = 0.25;
  (ais || []).forEach(s => { if (s.lat != null && s.lon != null) m = Math.max(m, s.dist_nm || 0); });
  return niceCeilRange(m);
}

// namen: hoeveel van de dichtstbijzijnde (de lijst komt dichtste-eerst binnen) een
// naam krijgen; dreigingen: Set met MMSI's die het alarm op de Pi aanwijst -- die
// worden rood, krijgen voorrang bij de namen en worden bovenop getekend. Een naam
// die over een al geplaatste naam zou vallen, blijft weg. bereik: NM tot de rand
// (de + en -); null = automatisch. Een schip verder weg staat vaag op de rand.
// Oriëntatie: noord boven met een pijl voor de kompaskoers, of (koersBoven) de
// kaart gedraaid zodat de boeg boven staat. De schepen liggen op ware posities,
// dus de pijl en het draaien gebruiken de ware koers = kompaskoers + afwijking.
// Geen kompaskoers: noord boven, Maui als rondje.
export function aisMapSvg(ais, self, size = 620, { namen = 14, dreigingen = null, bereik = null, koersBoven = false, nadering = null, aisBron = null, tik = 0 } = {}) {
  const cx = size / 2, cy = size / 2, R = size / 2 - 34;
  if (aisBron && aisBron.aan === false) return aisUitSvg(cx, cy, aisBron);
  if (!self || self.lat == null || self.lon == null) {
    return `<text x="${cx}" y="${cy}" fill="#7c8ba0" font-size="16" text-anchor="middle">geen GPS-positie</text>`;
  }
  const ships = (ais || []).filter(s => s.lat != null && s.lon != null);
  const maxR = bereik ?? autoBereik(ships);
  const coslat = Math.cos(self.lat * Math.PI / 180);
  const schaal = Math.log1p(maxR / KAART_D0);
  const straal = (nm) => R * Math.log1p(Math.min(nm, maxR) / KAART_D0) / schaal;
  const kk = self.heading_deg;                               // kompaskoers, zoals op het kompas
  const heeftKoers = typeof kk === 'number' && Number.isFinite(kk);
  const waar = heeftKoers ? kk + (Number(self.variatie_deg) || 0) : 0;
  const rot = koersBoven && heeftKoers ? waar : 0;           // zoveel draait de kaart
  const pijl = waar - rot;                                   // schermhoek van de boeg
  // wijst de koerspijl ongeveer omhoog, dan gaan de ringafstanden naar de onderkant
  const labelsOnder = heeftKoers && Math.abs((((pijl % 360) + 540) % 360) - 180) < 30;
  const cr = Math.cos(rot * Math.PI / 180), sr = Math.sin(rot * Math.PI / 180);
  const projNM = (o0, n0) => {        // NM oost/noord (waar) ten opzichte van Maui
    const oost = o0 * cr - n0 * sr, noord = o0 * sr + n0 * cr;
    const d = Math.hypot(oost, noord);
    if (d === 0) return [cx, cy, false];
    const r = straal(d);
    return [cx + r * oost / d, cy - r * noord / d, d > maxR];
  };
  const proj = (lat, lon) => projNM((lon - self.lon) * coslat * 60, (lat - self.lat) * 60);
  let svg = '';
  // vier ringen, gelijk verdeeld op de schaal, afgerond op mooie afstanden
  const ringen = [];
  for (let k = 1; k <= 4; k++) {
    const doel = KAART_D0 * Math.expm1(schaal * k / 4);
    const nm = k === 4 ? maxR : MOOIE_NM.reduce((a, b) =>
      (Math.abs(Math.log(b / doel)) < Math.abs(Math.log(a / doel)) ? b : a));
    if (nm <= maxR && !ringen.includes(nm)) ringen.push(nm);
  }
  ringen.forEach((nm) => {
    const rr = straal(nm);
    svg += `<circle cx="${cx}" cy="${cy}" r="${rr.toFixed(1)}" class="rr"/>`;
    svg += `<text x="${cx + 5}" y="${(labelsOnder ? cy + rr - 4 : cy - rr + 12).toFixed(1)}" class="rrl">${nm} NM</text>`;
  });
  if (rot === 0) {
    svg += `<text x="${cx}" y="20" class="card-n2">N</text>`;
    svg += `<text x="${size - 13}" y="${cy + 5}" class="card-c2">O</text>`;
    svg += `<text x="${cx}" y="${size - 6}" class="card-c2">Z</text>`;
    svg += `<text x="11" y="${cy + 5}" class="card-c2">W</text>`;
  } else {          // de windstreken draaien mee langs de rand
    const rL = size / 2 - 15;
    [['N', 0, 'card-n2'], ['O', 90, 'card-c2'], ['Z', 180, 'card-c2'], ['W', 270, 'card-c2']].forEach(([t, b, k]) => {
      const a = (b - rot) * Math.PI / 180;
      svg += `<text x="${(cx + rL * Math.sin(a)).toFixed(1)}" y="${(cy - rL * Math.cos(a) + 5).toFixed(1)}" class="${k}">${t}</text>`;
    });
  }
  if (heeftKoers) {  // koerspijl tot de buitenste ring, onder de schepen; kompaskoers linksboven
    const a = pijl * Math.PI / 180;
    svg += `<line x1="${cx}" y1="${cy}" x2="${(cx + R * Math.sin(a)).toFixed(1)}" y2="${(cy - R * Math.cos(a)).toFixed(1)}" class="koerslijn"/>`;
    svg += `<path d="M${cx} ${cy - R - 2} l-7 14 h14 z" transform="rotate(${+pijl.toFixed(1)} ${cx} ${cy})" class="koerspunt"/>`;
    svg += `<text x="12" y="18" class="kopk">KOMPAS</text><text x="12" y="40" class="kop">${Math.round(kk)}°</text>`;
  }

  const isDreiging = (s) => !!dreigingen && dreigingen.has(s.mmsi);
  // B2: hoe het schip van het oordeel ten opzichte van ons beweegt. Getekend in
  // NM en daarna geprojecteerd, dus op de logaritmische schaal een kromme.
  const nadSchip = nadering == null ? null : ships.find(s => s.mmsi === nadering);
  const lijn = nadSchip ? naderingsLijn(nadSchip, self) : null;
  if (lijn) {
    const stuk = (p, q, k) => Array.from({ length: k + 1 }, (_, i) =>
      projNM(p[0] + (q[0] - p[0]) * i / k, p[1] + (q[1] - p[1]) * i / k));
    const pts = (a) => a.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    const extra = isDreiging(nadSchip) ? ' dreig' : '';
    // Alleen wat binnen de schaal valt: buiten de schaal komt alles op de rand
    // terecht, en dan liep de lijn als een boog over de buitenste ring (Pi, 04-12).
    const lijnen = (punten, cls) => {
      let uit = '', run = [];
      const sluit = () => { if (run.length > 1) uit += `<polyline points="${pts(run)}" class="${cls}"/>`; run = []; };
      punten.forEach((p) => { if (p[2]) sluit(); else run.push(p); });
      sluit();
      return uit;
    };
    let [px, py, cpaBuiten] = projNM(...lijn.cpa);
    if (!cpaBuiten) svg += lijnen(stuk([0, 0], lijn.cpa, 6), 'nadc');   // Maui → CPA
    svg += lijnen(stuk(lijn.cpa, lijn.eind, 16), `nad stip${extra}`);
    svg += lijnen(stuk(lijn.start, lijn.cpa, 32), `nad${extra}`);
    if (cpaBuiten) [px, py] = proj(nadSchip.lat, nadSchip.lon);   // het getal dan bij het schip
    else svg += `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="5" class="nadp${extra}"/>`;
    const cpa = getal(nadSchip.cpa_nm) ? nadSchip.cpa_nm : Math.hypot(...lijn.cpa);
    const tekst = `${dec(cpa)} NM${getal(nadSchip.tcpa_min) ? ` · ${Math.round(nadSchip.tcpa_min)} min` : ''}`;
    const links = px - 10 > 130;
    svg += `<text x="${(links ? px - 10 : px + 10).toFixed(1)}" y="${(py - 8).toFixed(1)}"${links ? ' text-anchor="end"' : ''} class="nadl${extra}">${tekst}</text>`;
  }
  const geplaatst = ships.map((s, i) => {
    const [x, y, ver] = proj(s.lat, s.lon);
    return { s, i, x, y, ver, d: isDreiging(s) };
  });
  // stippen: dreigingen als laatste, dus bovenop; buiten het bereik vaag op de rand
  [...geplaatst].sort((a, b) => a.d - b.d).forEach(({ s, x, y, d, ver }) => {
    const opl = !d && lijn && s === nadSchip;      // het schip van het oordeel, in oranje
    if (ver) {
      svg += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${opl ? 5 : 3.6}" class="${d ? 'sh dreig ver' : opl ? 'sh opl ver' : 'sh ver'}"/>`;
      return;
    }
    if (s.cog_deg != null && (s.sog_kn || 0) > 0.3) {
      const r = (s.cog_deg - rot) * Math.PI / 180;
      svg += `<line x1="${x.toFixed(1)}" y1="${y.toFixed(1)}" x2="${(x + 12 * Math.sin(r)).toFixed(1)}" y2="${(y - 12 * Math.cos(r)).toFixed(1)}" class="${d ? 'shv dreig' : 'shv'}"/>`;
    }
    svg += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${opl ? 5 : 3.6}" class="${d ? 'sh dreig' : opl ? 'sh opl' : 'sh'}"/>`;
  });
  // namen: dreigingen eerst, dan de dichtstbijzijnde; nooit over elkaar
  const vakken = [];
  const vrij = (v) => vakken.every(w => v.x1 < w.x0 || v.x0 > w.x1 || v.y1 < w.y0 || v.y0 > w.y1);
  geplaatst.filter(p => p.d || (p.i < namen && !p.ver))
    .sort((a, b) => (b.d - a.d) || (a.i - b.i))
    .forEach(({ s, x, y, d, ver }) => {
      const naam = String(s.name || '');
      const breed = 2 + naam.length * 6;
      // op de rechterrand (buiten bereik) de naam naar binnen, anders valt hij van de kaart
      const links = ver && x > cx;
      const v = links ? { x0: x - 5 - breed, x1: x - 5, y0: y - 8, y1: y + 4 }
                      : { x0: x + 5, x1: x + 5 + breed, y0: y - 8, y1: y + 4 };
      if (!d && !vrij(v)) return;
      vakken.push(v);
      const plek = links ? `x="${(x - 6).toFixed(1)}" y="${(y + 3).toFixed(1)}" text-anchor="end"`
                         : `x="${(x + 6).toFixed(1)}" y="${(y + 3).toFixed(1)}"`;
      svg += `<text ${plek} class="${d ? 'shl dreig' : 'shl'}">${escapeHtml(naam)}</text>`;
    });
  if (aisBron && aisBron.aan === true && !ships.length) svg += radarVeeg(cx, cy, R, tik);
  svg += heeftKoers
    ? `<g transform="rotate(${+pijl.toFixed(1)} ${cx} ${cy})"><path d="M${cx} ${cy - 11} l7 18 h-14 z" class="selfm"/></g>`
    : `<circle cx="${cx}" cy="${cy}" r="6" class="selfm"/>`;
  return svg;
}

// AIS uit (Pim, 04-12-2026: "een nette errormelding in het midden"). De Pi
// beslist dat aan het eigen bericht van de transponder (signalk.ais_bron).
const uurMin = (t) => new Date(t * 1000).toTimeString().slice(0, 5);
function aisUitSvg(cx, cy, bron) {
  const sub = getal(bron.sinds) ? `Geen bericht van de AIS sinds ${uurMin(bron.sinds)}` : 'Nog geen bericht van de AIS';
  return `<rect x="${cx - 175}" y="${cy - 52}" width="350" height="104" rx="14" class="ais-uit-vak"/>` +
    `<text x="${cx}" y="${cy - 2}" text-anchor="middle" class="ais-uit-kop">AIS staat uit</text>` +
    `<text x="${cx}" y="${cy + 28}" text-anchor="middle" class="ais-uit-sub">${sub}</text>`;
}

// AIS aan, maar niemand in de buurt: een radarstraal, "dat je toch weet: het
// werkt" (Pim). Geen CSS-animatie (zuinig): 30 graden per tekenbeurt, en het
// scherm tekent hooguit één keer per seconde. Komt er geen data, dan staat hij stil.
function radarVeeg(cx, cy, R, tik) {
  const hoek = ((tik % 12) + 12) % 12 * 30;
  const punt = (g) => [cx + R * Math.sin(g * Math.PI / 180), cy - R * Math.cos(g * Math.PI / 180)]
    .map(v => v.toFixed(1));
  const [x0, y0] = punt(hoek - 30), [x1, y1] = punt(hoek);
  return `<path d="M${cx} ${cy} L${x0} ${y0} A${R} ${R} 0 0 1 ${x1} ${y1} Z" class="veeg"/>` +
    `<line x1="${cx}" y1="${cy}" x2="${x1}" y2="${y1}" class="veeglijn"/>` +
    `<text x="${cx}" y="${cy + 44}" text-anchor="middle" class="veeg-tekst">AIS aan · niemand in de buurt</text>`;
}

// De kaarten tekenen álle schepen als de Pi die levert (aan boord), anders de
// lijst uit de websocket of de website. Een dreiging van het Pi-alarm die daar
// (nog) niet in staat -- op de website buiten de 40, of vlak na een nieuw alarm
// -- komt er altijd bij: wat alarm geeft, moet op de kaart staan.
export function kaartLijst(kaart, lijst, dreigingen) {
  const basis = kaart || lijst || [];
  const er = new Set(basis.map(s => s.mmsi));
  const extra = (dreigingen || []).filter(t => t && t.lat != null && t.lon != null && !er.has(t.mmsi));
  return extra.length ? basis.concat(extra) : basis;
}
function kaartSchepen() { return kaartLijst(_kaartAis, _lastAis, _alarm && _alarm.dreigingen); }
function dreigingMmsi() {
  return new Set(((_alarm && _alarm.dreigingen) || []).map(t => t.mmsi).filter(m => m != null));
}

// Alleen in de pagina zetten als de tekening echt anders is: de websocket komt
// ~2,4 keer per seconde, de schepen veranderen hooguit elke 15 s. Elke keer de
// hele SVG vervangen kostte de kiosk merkbaar rekenwerk (gemeten 04-12-2026).
export function zetSvg(el, svg) {
  if (el._svg === svg) return false;
  el.innerHTML = svg;
  el._svg = svg;
  return true;
}

export function verkeerTekst(n, bereik, aisBron = null) {
  if (aisBron && aisBron.aan === false) return 'AIS uit';
  if (!n) return '';
  const tal = n === 1 ? '1 schip' : `${n} schepen`;
  return bereik == null ? tal : `${tal} · schaal ${bereik} NM`;
}

const veegTik = () => Math.floor(Date.now() / 1000);

function renderAisMap(doc = document) {
  const el = doc.getElementById('aisMap');
  if (el) zetSvg(el, aisMapSvg(kaartSchepen(), _self, 620,
    { namen: 14, dreigingen: dreigingMmsi(), bereik: _kaartBereik, koersBoven: _kaartKoersBoven,
      nadering: _oordeel && _oordeel.mmsi, aisBron: _aisBron, tik: veegTik() }));
}

function renderAisMini(doc = document) {
  const el = doc.getElementById('aisMini');
  if (!el) return;
  const schepen = kaartSchepen();
  zetSvg(el, aisMapSvg(schepen, _self, 560,
    { namen: 10, dreigingen: dreigingMmsi(), bereik: _kaartBereik, koersBoven: _kaartKoersBoven,
      nadering: _oordeel && _oordeel.mmsi, aisBron: _aisBron, tik: veegTik() }));
  const n = doc.getElementById('verkeerN');
  if (n) n.textContent = verkeerTekst(schepen.length, _kaartBereik, _aisBron);
  toonOordeel(doc);
}

// Het oordeel boven de kaart, over álle schepen die de kaart kent (niet alleen de
// lijst): een schip op ramkoers kan de vijftiende dichtstbijzijnde zijn.
function herOordeel() { _oordeel = verkeerOordeel(kaartSchepen(), _alarm, _aisBron); }

function toonOordeel(doc = document) {
  const el = doc.getElementById('verkeerOordeel');
  if (!el || !_oordeel) return;
  el.className = `verkeer-oordeel ${_oordeel.niveau}`;
  zetSvg(el, `<b>${_oordeel.kop}</b><span>${escapeHtml(_oordeel.tekst)}</span>`);
}

// Aan boord: elke 15 s alle schepen ophalen (zo vaak ververst de Pi ze ook).
// Mislukt dat, dan blijft de laatste lijst staan; nieuwe dreigingen komen via de
// websocket toch meteen op de kaart (kaartLijst).
async function haalKaartAis() {
  try {
    const r = await fetch('/api/ais/kaart', { cache: 'no-store' });
    if (!r.ok) return;
    _kaartAis = (await r.json()).ais;
    herOordeel();
    renderAisMini();
    if (_aisMapOpen) renderAisMap();
  } catch (e) { /* Pi even weg: laatste stand blijft */ }
}

// + en − en de tik op het Verkeer-vak. open = het grote Verkeer-scherm, of null
// als dat er niet is (de publieke website): dan werken + en − gewoon, en is het
// vak zelf geen knop.
export function koppelVerkeer(doc, open) {
  const kaart = doc.getElementById('verkeerCard');
  if (kaart && open) {
    if (kaart.classList) kaart.classList.add('klikbaar');
    kaart.addEventListener('click', (e) => {
      // een tik op, naast of tussen de knoppen is geen tik op de kaart
      if (e && e.target && e.target.closest && e.target.closest('.verkeer-zoom')) return;
      open();
    });
  }
  const zoom = (richting) => (e) => {
    if (e && e.stopPropagation) e.stopPropagation();
    _kaartBereik = volgendBereik(_kaartBereik, autoBereik(kaartSchepen()), richting);
    try {
      if (_kaartBereik == null) localStorage.removeItem('maui.verkeerBereik');
      else localStorage.setItem('maui.verkeerBereik', String(_kaartBereik));
    } catch (err) { /* geen opslag: alleen deze sessie */ }
    renderAisMini(doc);
    if (_aisMapOpen) renderAisMap(doc);
  };
  const zp = doc.getElementById('verkeerPlus'), zm = doc.getElementById('verkeerMin');
  if (zp) zp.addEventListener('click', zoom(+1));
  if (zm) zm.addEventListener('click', zoom(-1));
  // N↑ = noord boven met koerspijl, K↑ = koers boven; de knop toont wat er nu staat
  const kb = doc.getElementById('verkeerKoers');
  const toonKoers = () => {
    if (!kb) return;
    kb.textContent = _kaartKoersBoven ? 'K↑' : 'N↑';
    kb.title = _kaartKoersBoven ? 'Koers boven · tik voor noord boven' : 'Noord boven · tik voor koers boven';
  };
  toonKoers();
  if (kb) kb.addEventListener('click', (e) => {
    if (e && e.stopPropagation) e.stopPropagation();
    _kaartKoersBoven = volgendeOrientatie(_kaartKoersBoven);
    try {
      if (_kaartKoersBoven) localStorage.setItem('maui.verkeerKoersBoven', '1');
      else localStorage.removeItem('maui.verkeerKoersBoven');
    } catch (err) { /* geen opslag: alleen deze sessie */ }
    toonKoers();
    renderAisMini(doc);
    if (_aisMapOpen) renderAisMap(doc);
  });
}

export function volgendeOrientatie(koersBoven) { return !koersBoven; }

// wind-speed sparkline over the last ~30 min (from /api/wind: [[ts, aws_kn], ...])
function renderWind(points) {
  const svg = document.getElementById('windTrend');
  const setTxt = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };
  if (!svg) return;
  if (!points || points.length < 2) { svg.innerHTML = ''; return; }
  setTxt('windTrendTxt', windTrend(points));
  const vals = points.map(p => p[1] || 0);
  const vmin = Math.min(...vals), vmax = Math.max(...vals);
  setTxt('windMin', vmin.toFixed(1));
  setTxt('windMax', vmax.toFixed(1));
  const W = 300, H = 150;
  let max = Math.max(5, vmax); max = Math.ceil(max / 5) * 5;
  setTxt('windAxTop', String(max));
  setTxt('windAxMid', String(max / 2));
  const t0 = points[0][0], span = (points[points.length - 1][0] - t0) || 1;
  const y = v => H - 6 - (v / max) * (H - 18);
  const xy = points.map(p => [((p[0] - t0) / span) * W, y(p[1] || 0)]);
  const line = xy.map((q, i) => (i ? 'L' : 'M') + q[0].toFixed(1) + ' ' + q[1].toFixed(1)).join(' ');
  const grid = [max / 2, max].map(v =>
    `<line x1="0" y1="${y(v).toFixed(1)}" x2="${W}" y2="${y(v).toFixed(1)}" class="wgrid"/>`).join('');
  svg.innerHTML =
    `<defs><linearGradient id="gWind" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0" stop-color="#6fd6ff" stop-opacity=".34"/><stop offset="1" stop-color="#6fd6ff" stop-opacity="0"/></linearGradient></defs>` +
    grid +
    `<path d="${line} L ${W} ${H} L 0 ${H} Z" fill="url(#gWind)"/>` +
    `<path d="${line}" fill="none" stroke="#6fd6ff" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>`;
}

async function refreshWind() {
  try {
    const res = await fetch('/api/wind');
    const { wind } = await res.json();
    renderWind(wind);
  } catch (e) { /* keep last chart */ }
}

// Pure helper for the 24h trend chart — unit-tested in node.
export function seriesToPath(points, key, { w, h, min, max }) {
  if (!points.length) return '';
  const span = (max - min) || 1;
  const n = points.length - 1 || 1;
  return points.map((p, i) => {
    const x = (i / n) * w;
    const y = h - 10 - ((p[key] - min) / span) * (h - 20);
    return `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
  }).join(' ');
}

function renderChart(series) {
  const svg = document.getElementById('trend');
  if (!svg || !series.length) return;
  let max = 50;
  series.forEach(p => { max = Math.max(max, p.pv_power || 0, p.alt_power || 0); });
  const dims = { w: 600, h: 118, min: 0, max: Math.ceil(max / 50) * 50 };
  const pv = seriesToPath(series, 'pv_power', dims);
  const alt = seriesToPath(series, 'alt_power', dims);
  const area = p => (p ? `${p} L ${dims.w} ${dims.h} L 0 ${dims.h} Z` : '');
  svg.innerHTML = `
    <defs>
      <linearGradient id="gPv" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#ffc24b" stop-opacity=".30"/><stop offset="1" stop-color="#ffc24b" stop-opacity="0"/>
      </linearGradient>
      <linearGradient id="gAlt" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#49b6ff" stop-opacity=".28"/><stop offset="1" stop-color="#49b6ff" stop-opacity="0"/>
      </linearGradient>
    </defs>
    <path d="${area(alt)}" fill="url(#gAlt)"/>
    <path d="${area(pv)}" fill="url(#gPv)"/>
    <path d="${alt}" fill="none" stroke="#49b6ff" stroke-width="2" stroke-linecap="round"/>
    <path d="${pv}" fill="none" stroke="#ffc24b" stroke-width="2.5" stroke-linecap="round"/>`;
}

// ---- Adafruit IO (cloud) parsing — pure, unit-tested in node ----
const AIO_BASE = 'https://io.adafruit.com/api/v2';

export function parseAioValue(value) {
  return JSON.parse(value);            // our compact snapshot JSON
}

export function aioHistoryToSeries(items) {
  // AIO returns data newest-first; chart wants chronological order.
  return items
    .map((it) => {
      let v;
      try { v = JSON.parse(it.value); } catch (e) { return null; }
      return {
        t: Math.floor(new Date(it.created_at).getTime() / 1000),
        soc: v.soc, pv_power: v.pv_power, alt_power: v.alt_power,
      };
    })
    .filter(Boolean)
    .reverse();
}

// Eén publieke aanroep naar /feeds levert alle feeds mét last_value. Daaruit
// stellen we hetzelfde reading- en boat-object samen als de Pi over de websocket
// stuurt, zodat applyReading/applyBoat hier ongewijzigd op werken.
const AIO_SOLAR = {
  soc: 'soc',
  battery_voltage: 'battery-voltage',
  charge_current: 'charge-current',
  battery_temp: 'battery-temp',
  pv_power: 'pv-power',
  alt_power: 'alt-power',
  ah_today: 'ah-today',
};

export function aioFeedsToState(feeds) {
  const byKey = {};
  (feeds || []).forEach((f) => { if (f && f.key) byKey[f.key] = f; });

  const num = (key) => {
    const f = byKey[key];
    const raw = f && f.last_value;
    if (raw == null || raw === '') return null;   // nooit 0 verzinnen voor "onbekend"
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  };
  const reading = {};
  Object.entries(AIO_SOLAR).forEach(([veld, key]) => { reading[veld] = num(key); });

  // De extra-feed draagt de laderwaarden die geen eigen feed hebben (dynamo-volt
  // en -ampère, Wh vandaag, piekvermogen, laadfase). Zonder deze aanvulling toont
  // het dashboard daar streepjes. De sleutels overlappen niet met de losse feeds.
  const extra = byKey.extra && byKey.extra.last_value;
  if (extra) { try { Object.assign(reading, JSON.parse(extra)); } catch (e) { /* laat staan */ } }

  let boat = null;
  const nmea = byKey.nmea && byKey.nmea.last_value;
  if (nmea) { try { boat = JSON.parse(nmea); } catch (e) { boat = null; } }

  // De publieke feedlijst zet de tijd van de laatste meting in last_value_at en
  // stuurt geen updated_at mee; de geauthenticeerde variant doet het andersom.
  // Beide lezen, anders blijft de leeftijd Infinity en meldt het dashboard
  // eeuwig "verbinden" terwijl de gegevens gewoon binnenkomen.
  const stamps = [];
  (feeds || []).forEach((f) => {
    ['last_value_at', 'updated_at'].forEach((veld) => {
      const ms = f && f[veld] && new Date(f[veld]).getTime();
      if (typeof ms === 'number' && !Number.isNaN(ms)) stamps.push(ms);
    });
  });
  const updated = stamps.length ? Math.max(...stamps) : null;

  return { reading, boat, updated };
}

export function aioChartSeries(pvItems, altItems, bucket = 300) {
  const rijen = new Map();
  const voegToe = (items, veld) => (items || []).forEach((it) => {
    const ms = new Date(it.created_at).getTime();
    const v = Number(it.value);
    if (Number.isNaN(ms) || !Number.isFinite(v)) return;
    const t = Math.floor(ms / 1000 / bucket) * bucket;   // zelfde tijdvakken als lokaal
    if (!rijen.has(t)) rijen.set(t, { t });
    rijen.get(t)[veld] = v;
  });
  voegToe(pvItems, 'pv_power');
  voegToe(altItems, 'alt_power');
  return [...rijen.values()].sort((a, b) => a.t - b.t);
}

// ---------- browser-only wiring (guarded so node import is side-effect free) ----------
// De processortemperatuur, klein in de kop. Groen normaal, oranje boven de 70,
// rood boven de 80 -- dan zit de Pi tegen zijn grens (ventilator uitgevallen?).
function applyPiTemp(c, doc = document) {
  const vak = doc.getElementById('piTemp'), w = doc.getElementById('piTempW');
  if (!vak || !w) return;
  if (c == null) { vak.hidden = true; return; }
  vak.hidden = false;
  w.textContent = `${Math.round(c)}\u00b0`;
  vak.classList.toggle('warm', c >= 70 && c < 80);
  vak.classList.toggle('heet', c >= 80);
}
if (typeof window !== 'undefined') window.applyPiTemp = applyPiTemp;

function markStale(stale) {
  const banner = document.getElementById('staleBanner');
  if (banner) banner.style.display = stale ? 'flex' : 'none';
}

/**
 * De kaart aan boord: spoor, route, foto's, wij en de schepen om ons heen.
 *
 * Alles komt van de Pi zelf, niets van internet — op zee is er geen verbinding,
 * en op satelliet zijn kaartbeelden de duurste bytes die er zijn. Zie kaart.js.
 *
 * Alleen ophalen wanneer het scherm openstaat: het spoor is duizenden punten en
 * dat elke seconde herbouwen kost de Pi onnodig werk.
 */
let _land = null;          // de kustlijnen; één keer laden en vasthouden

async function tekenKaartAanBoord() {
  const vlak = document.getElementById('kaartVlak');
  if (!vlak) return;
  try {
    // De kustlijnen zijn 335 kB en veranderen nooit: één keer halen en houden.
    if (_land === null) {
      _land = await fetch('land.json').then(r => r.json())
        .then(d => d.vlakken || []).catch(() => []);
    }

    const [spoorD, routeD, fotoD] = await Promise.all([
      fetch('/api/spoor').then(r => r.json()).catch(() => null),
      fetch('/api/routes/punten').then(r => r.json()).catch(() => null),
      fetch('/api/fotos').then(r => r.json()).catch(() => null),
    ]);

    const spoor = ((spoorD && spoorD.spoor) || [])
      .map(([t, lat, lon]) => ({ t: t * 1000, lat, lon }));

    // De nieuwste geplande route; sporen uit een GPX doen hier niet mee.
    const route = (((routeD && routeD.routes) || [])
      .find(r => r.soort === 'route' && (r.punten || []).length >= 2) || {})
      .punten || [];

    const fotos = [];
    for (const dag of ((fotoD && fotoD.dagen) || [])) {
      for (const b of dag.beelden || []) {
        if (Number.isFinite(b.lat) && Number.isFinite(b.lon)) {
          fotos.push({ lat: b.lat, lon: b.lon });
        }
      }
    }

    // Geen fix? Dan de laatst bekende plek uit het spoor. Zonder GPS staat de
    // boot nog steeds ergens, en dat is bruikbaarder dan een lege kaart. De
    // koersstreep laten we dan weg: die zou een richting suggereren die we niet
    // meten.
    let eigen = null;
    if (_self && Number.isFinite(_self.lat) && Number.isFinite(_self.lon)) {
      eigen = { lat: _self.lat, lon: _self.lon, cog: _self.cog_deg };
    } else if (spoor.length) {
      const laatst = spoor[spoor.length - 1];
      eigen = { lat: laatst.lat, lon: laatst.lon };
    }
    const schepen = (_lastAis || [])
      .filter(s => Number.isFinite(s.lat) && Number.isFinite(s.lon))
      .map(s => ({ lat: s.lat, lon: s.lon }));

    const anker = (_anker && _anker.actief)
      ? { lat: _anker.lat, lon: _anker.lon, straal_m: _anker.straal_m } : null;
    vlak.innerHTML = kaartSvg({
      spoor, route: route.map(([lat, lon]) => ({ lat, lon })), fotos, eigen, schepen,
      land: _land, anker, breedte: 1180, hoogte: 560,
    });

    const sam = document.getElementById('kaartSamenvatting');
    if (sam) {
      const delen = [];
      if (spoorD && spoorD.afstand_nm) delen.push(`${spoorD.afstand_nm} NM gevaren`);
      if (fotos.length) delen.push(`${fotos.length} beeld${fotos.length === 1 ? '' : 'en'}`);
      if (schepen.length) delen.push(`${schepen.length} schepen`);
      if (!(_self && Number.isFinite(_self.lat))) delen.push('geen fix — laatst bekende plek');
      sam.textContent = delen.join(' · ');
    }
  } catch (e) {
    vlak.innerHTML = '<p class="kaart-fout">Kaartgegevens niet op te halen.</p>';
  }
}

if (typeof window !== 'undefined') window.tekenKaartAanBoord = tekenKaartAanBoord;

// ---- ankerwacht ----
//
// De regels zitten op de Pi (renogy_dashboard/anker.py); het scherm krijgt de
// toestand kant-en-klaar via de websocket en hoeft alleen te tonen en te
// bedienen. De twee functies hieronder zijn puur, zodat node ze kan toetsen:
// een alarmbalk die het verkeerde getal noemt is erger dan geen balk.

const GEEN_FIX_S = 120;

function minTekst(s) {
  if (s == null || !Number.isFinite(s)) return '—';
  if (s < 60) return `${Math.round(s)} s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  return `${Math.floor(m / 60)} u ${m % 60} min`;
}

export function ankerTekst(a, nuS = Date.now() / 1000) {
  if (!a || !a.actief) {
    return { actief: false, status: 'uit', chip: '', banner: '', kop: 'Geen anker gezet' };
  }
  const afstand = a.afstand_m == null ? null : Math.round(a.afstand_m);
  const straal = Math.round(a.straal_m);
  const fixOudS = a.fix_op == null ? null : Math.max(0, nuS - a.fix_op);
  let status = 'rust', banner = '', kop = 'Anker houdt';
  let chip = `⚓ ${afstand == null ? '—' : afstand} m / ${straal} m`;
  if (a.alarm && a.reden === 'geen fix') {
    status = 'geenfix';
    const weg = fixOudS == null ? (nuS - a.alarm_sinds + GEEN_FIX_S) : fixOudS;
    banner = `⚓ ANKERALARM · geen GPS-positie sinds ${minTekst(weg)}`;
    kop = 'Geen GPS-positie';
    chip = '⚓ geen fix';
  } else if (a.alarm) {
    status = 'buiten';
    banner = `⚓ ANKERALARM · ${afstand} m van het anker, straal ${straal} m`;
    kop = 'Anker krabt';
  }
  return {
    actief: true, status, chip, banner, kop, afstand, straal,
    max: Math.round(a.max_afstand_m || 0), peiling: a.peiling,
    sinds: a.gezet_op, fixOudS, alarmSinds: a.alarm_sinds,
  };
}

/**
 * De tekening in het ankerscherm: het anker in het midden, de straal als
 * cirkel, het zwaaispoor sinds het anker viel (ouder = vager) en de boot.
 * De schaal past zich aan: ligt de boot buiten de straal, dan zoomt hij uit
 * zodat je ziet hoe ver.
 */
export function ankerPlotSvg(a, spoor, size = 560, eigen = null) {
  const cx = size / 2, cy = size / 2, R = size / 2 - 34;
  if (!a || !a.actief || !Number.isFinite(a.lat) || !Number.isFinite(a.lon)) {
    return `<text x="${cx}" y="${cy}" fill="#7c8ba0" font-size="16" text-anchor="middle">geen anker gezet</text>`;
  }
  const coslat = Math.cos(a.lat * Math.PI / 180);
  const mNoord = (lat) => (lat - a.lat) * 110574;
  const mOost = (lon) => (lon - a.lon) * 111320 * coslat;
  const afstandVan = (lat, lon) => Math.hypot(mNoord(lat), mOost(lon));
  const punten = (spoor || [])
    .filter((p) => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite))
    .map(([t, lat, lon]) => ({ t, lat, lon }));
  let maxM = Number(a.straal_m) * 1.3;
  punten.forEach((p) => { maxM = Math.max(maxM, afstandVan(p.lat, p.lon) * 1.15); });
  if (eigen && Number.isFinite(eigen.lat)) maxM = Math.max(maxM, afstandVan(eigen.lat, eigen.lon) * 1.15);
  if (a.afstand_m != null) maxM = Math.max(maxM, a.afstand_m * 1.15);
  const k = R / maxM;
  const proj = (lat, lon) => [cx + mOost(lon) * k, cy - mNoord(lat) * k];
  const f = (v) => v.toFixed(1);

  let svg = '';
  // Een fijne ring op de halve straal, en de straal zelf in het rood van het alarm.
  const rs = Number(a.straal_m) * k;
  svg += `<circle cx="${cx}" cy="${cy}" r="${f(rs / 2)}" class="rr"/>`;
  svg += `<circle cx="${cx}" cy="${cy}" r="${f(rs)}" class="straal"/>`;
  svg += `<text x="${f(cx + 6)}" y="${f(cy - rs + 15)}" class="rrl">${Math.round(a.straal_m)} m</text>`;
  svg += `<text x="${cx}" y="20" class="card-n2">N</text>`;

  // Het zwaaispoor in drie leeftijden: alles ouder dan een uur vaag, het
  // laatste uur duidelijker, het laatste kwartier fel.
  const nuS = punten.length ? punten[punten.length - 1].t : 0;
  const lagen = [[Infinity, 3600, .25], [3600, 900, .5], [900, 0, .9]];
  lagen.forEach(([van, tot, op]) => {
    const deel = punten.filter((p) => (nuS - p.t) < van && (nuS - p.t) >= tot);
    if (deel.length < 2) return;
    const d = deel.map((p, i) => { const [x, y] = proj(p.lat, p.lon); return `${i ? 'L' : 'M'}${f(x)},${f(y)}`; }).join('');
    svg += `<path d="${d}" class="zwaai" opacity="${op}"/>`;
  });

  // Het anker zelf.
  svg += `<text x="${cx}" y="${f(cy + 7)}" class="ankermerk" text-anchor="middle">⚓</text>`;

  // Wij: de laatste fix, of het laatste spoorpunt.
  const b = (eigen && Number.isFinite(eigen.lat) && Number.isFinite(eigen.lon))
    ? eigen : (punten.length ? punten[punten.length - 1] : null);
  if (b) {
    const [x, y] = proj(b.lat, b.lon);
    svg += `<line x1="${cx}" y1="${cy}" x2="${f(x)}" y2="${f(y)}" class="lijn"/>`;
    svg += `<circle cx="${f(x)}" cy="${f(y)}" r="7" class="boot"/>`;
  }
  return svg;
}

let _anker = null;
let _ankerSpoor = [];
let _ankerOpen = false;
let _ankerSpoorTimer = 0;
let _ankerLaatsteMelding = 0;      // wanneer de stem voor het laatst over het anker sprak
let _ankerAlarmWas = false;        // om "het anker houdt weer" één keer te zeggen
const ANKER_HERHAAL_MS = 30000;    // een ankeralarm blijft zeuren tot er iemand komt

const klokVan = (ts) => {
  if (ts == null) return '—';
  const d = new Date(ts * 1000);
  return d.toLocaleString('nl-NL', { weekday: 'short', day: '2-digit', month: 'short',
                                     hour: '2-digit', minute: '2-digit' });
};

function renderAnkerPlot(doc = document) {
  const el = doc.getElementById('ankerPlot');
  if (el) el.innerHTML = ankerPlotSvg(_anker, _ankerSpoor, 560, _self);
}

async function haalAnkerSpoor() {
  try {
    const r = await fetch('/api/anker/spoor');
    const { spoor } = await r.json();
    _ankerSpoor = spoor || [];
    renderAnkerPlot();
  } catch (e) { /* laat de vorige tekening staan */ }
}

export function applyAnker(a, doc = document, nuS = Date.now() / 1000) {
  _anker = a;
  const t = ankerTekst(a, nuS);
  const set = (id, s) => { const e = doc.getElementById(id); if (e) e.textContent = s; };

  // De chip in de kop: altijd zichtbaar zolang het anker ligt.
  const chip = doc.getElementById('ankerChip');
  if (chip) {
    chip.style.display = t.actief ? 'inline-flex' : 'none';
    chip.textContent = t.chip;
    chip.classList.toggle('alarm', t.status !== 'rust' && t.actief);
  }

  // De alarmbalk over het hele scherm.
  const banner = doc.getElementById('ankerBanner');
  if (banner) {
    banner.style.display = t.banner ? 'flex' : 'none';
    set('ankerBannerText', t.banner);
    // Alleen aan boord klinkt er iets; thuis is de balk genoeg.
    const geluid = !!t.banner && CFG.mode !== 'cloud';
    banner.classList.toggle('sounding', geluid);
    if (geluid) {
      // Dezelfde zinnen als de telefoon (Alarm.swift), elke halve minuut
      // opnieuw: een krabbend anker is pas voorbij als er iemand aan dek is.
      if (!_spreekt && Date.now() - _ankerLaatsteMelding > ANKER_HERHAAL_MS) {
        _ankerLaatsteMelding = Date.now();
        spreekBestanden(alarmReeks(ankerBestanden(a)));
      }
      _ankerAlarmWas = true;
    } else if (_ankerAlarmWas) {
      _ankerAlarmWas = false;
      if (CFG.mode !== 'cloud' && !_spreekt) spreekBestanden(['anker-houdt.mp3']);
    }
  }

  // Het ankerscherm zelf.
  set('ankerStatus', t.kop);
  const st = doc.getElementById('ankerStatus');
  if (st) st.className = `anker-status ${t.status}`;
  set('ankerAfstand', t.actief && t.afstand != null ? String(t.afstand) : '–');
  set('ankerStraalW', t.actief ? String(t.straal) : '–');
  set('ankerMax', t.actief ? String(t.max) : '–');
  set('ankerPeiling', t.actief && t.peiling != null ? `${t.peiling}°` : '–');
  set('ankerSinds', t.actief ? klokVan(t.sinds) : '–');
  set('ankerFix', t.fixOudS == null ? '–' : `${minTekst(t.fixOudS)} geleden`);
  const zet = doc.getElementById('ankerZet');
  if (zet) zet.textContent = t.actief ? '⚓ Anker opnieuw zetten hier' : '⚓ Anker zetten hier';
  const op = doc.getElementById('ankerOp');
  if (op) op.disabled = !t.actief;
  const schuif = doc.getElementById('ankerStraal');
  if (schuif && a && a.straal_m != null && doc.activeElement !== schuif) {
    schuif.value = Math.round(a.straal_m);
    set('ankerStraalOut', `${Math.round(a.straal_m)} m`);
  }
  if (_ankerOpen) renderAnkerPlot(doc);
  renderWachters(doc);
}

export function ankerOpen(open) {
  _ankerOpen = !!open;
  clearInterval(_ankerSpoorTimer); _ankerSpoorTimer = 0;
  if (_ankerOpen) {
    applyAnker(_anker);
    haalAnkerSpoor();
    _ankerSpoorTimer = setInterval(haalAnkerSpoor, 30000);
  }
}
if (typeof window !== 'undefined') { window.applyAnker = applyAnker; window.ankerOpen = ankerOpen; }

// --- alarm runtime (uses the tested alarmReason/evaluateAlarms) ---

/**
 * Gesproken alarm in plaats van een piep.
 *
 * De zinnen zijn vooraf ingesproken en staan als bestand op de Pi, zodat dit
 * midden op zee zonder internet werkt. welke bestanden bij welke situatie horen
 * bepaalt stem.js — puur en getest, want een melding die de verkeerde peiling
 * noemt is erger dan geen melding.
 *
 * Lukt afspelen niet — geen geluidskaart, bestand weg, browser die dwarsligt —
 * dan klinkt alsnog de oude piep. Bij alarm is stilte de enige uitkomst die
 * echt fout is.
 */
const MELDING_PAUZE_MS = 20000;

function speelBestand(url) {
  return new Promise((klaar, mis) => {
    const a = new Audio(url);
    a.onended = klaar;
    a.onerror = () => mis(new Error(`kan ${url} niet afspelen`));
    const p = a.play();
    if (p && p.catch) p.catch(mis);
  });
}

/**
 * Speelt een reeks na elkaar en zegt of alles speelde. Mislukt een bestand, dan
 * klinkt de piep; mislukt een stem, dan stopt de reeks. Zonder signaal mag de
 * stem nog wel, maar dan is het niet "klaar". Puur: speler en piep komen van
 * buiten, zodat de testknop (06-12-2026) te toetsen is.
 */
export async function speelReeks(bestanden, speel, piep) {
  let alles = true;
  for (const naam of bestanden) {
    try {
      await speel(`geluid/${naam}`);
    } catch (e) {
      piep();
      alles = false;
      if (naam !== SIGNAAL) return false;
    }
  }
  return alles;
}

/** true = alles speelde, false = iets mislukte, null = er liep al een melding. */
async function spreekBestanden(bestanden) {
  if (_spreekt || !bestanden.length) return null;
  _spreekt = true;
  try {
    return await speelReeks(bestanden, speelBestand, alarmBeep);
  } finally {
    _spreekt = false;
  }
}

// De testknop in Instellingen (Pim, 06-12-2026): signaal en testzin, langs
// dezelfde weg als een echt alarm. Loopt er al een melding, dan gaat die voor.
export function testGeluid() {
  return spreekBestanden(alarmReeks([PROEF]));
}

export function geluidTestTekst(uitslag) {
  if (uitslag === true) return 'klaar: signaal en stem gespeeld';
  if (uitslag === false) return 'kon niet alles afspelen — wat ontbrak, werd een piep';
  return 'er speelt al een melding — probeer het zo nog eens';
}

function spreekAlarm(schip, eigen) {
  return spreekBestanden(alarmReeks(meldingBestanden(schip, eigen)));
}

function alarmBeep() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    _audioCtx = _audioCtx || new AC();
    if (_audioCtx.state === 'suspended') _audioCtx.resume();   // unattended kiosk
    const t = _audioCtx.currentTime;
    const osc = _audioCtx.createOscillator(), g = _audioCtx.createGain();
    osc.type = 'square'; osc.frequency.value = 880;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.35, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.28);
    osc.connect(g); g.connect(_audioCtx.destination);
    osc.start(t); osc.stop(t + 0.3);
  } catch (e) { /* audio unavailable */ }
}

// De lijst voor het scherm: gefilterd en afgeknipt op "aantal tonen" -- maar
// een dreiging die daarbuiten valt komt er bovenaan bij, want die is het nieuws.
function processAis() {
  const s = _settings;
  let list = _lastAis || [];
  if (s) {
    if (s.ais_min_sog_kn > 0) {
      list = list.filter(t => t.sog_kn == null || t.sog_kn >= s.ais_min_sog_kn);
    }
    list = list.slice(0, s.ais_max_ships);
  } else {
    list = list.slice(0, 10);
  }
  const dreigingen = (_alarm && _alarm.dreigingen) || [];
  herOordeel();
  const oordeelSchip = _oordeel.mmsi == null ? null : kaartSchepen().find(x => x.mmsi === _oordeel.mmsi);
  const extra = [...dreigingen, ...(oordeelSchip ? [oordeelSchip] : [])]
    .filter((d, i, a) => !list.some(x => x.mmsi === d.mmsi) && a.findIndex(y => y.mmsi === d.mmsi) === i);
  list = [...extra, ...list];
  renderAis(list, document, dreigingNiveaus(_alarm), _aisBron);
  updateAlarmUi(_alarm);
  renderAisMini();
  if (_aisMapOpen) renderAisMap();
}

function updateAlarmUi(alarm) {
  const banner = document.getElementById('alarmBanner');
  if (!banner) return;
  const t = alarmTekst(alarm);
  if (t.tonen) {
    const txt = document.getElementById('alarmText');
    if (txt) txt.textContent = t.tekst;
    banner.style.display = 'flex';
    banner.classList.toggle('sounding', t.geluid);
    // Een gesproken melding duurt zes tot acht seconden; de oude tel van twee
    // seconden zou hem over zichzelf heen laten struikelen.
    if (t.geluid && CFG.mode !== 'cloud' && !_spreekt && Date.now() - _lastBeep > MELDING_PAUZE_MS) {
      _lastBeep = Date.now();
      spreekAlarm(t.schip, _self);
    }
  } else {
    banner.style.display = 'none';
    banner.classList.remove('sounding');
  }
}

// Het oor als icoon in de statusbalk (Pim, 04-12-2026: de pil linksonder kostte
// een hele rij). De kleur zegt het: groen luistert, oranje zacht (met het volume
// ernaast), rood knipperend = niemand luistert terwijl er iets te bewaken valt.
const OOR_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 9a5.5 5.5 0 0 1 11 0c0 3.2-2.6 4.2-3.2 6.6-.5 2.1-1.8 3.9-4 3.9-1.6 0-2.8-1-2.8-2.4"/><path d="M9.6 9.4a2.4 2.4 0 0 1 4.8 0c0 1.4-1.2 1.9-1.7 2.8"/></svg>';
export function toonOor(chip, w) {
  chip.innerHTML = OOR_SVG + (w.kort ? `<b>${escapeHtml(w.kort)}</b>` : '');
  chip.title = w.tekst;
  if (chip.setAttribute) chip.setAttribute('aria-label', w.tekst);
  chip.className = `oor-chip ${w.klasse}`;
}

function renderWachters(doc = document) {
  const chip = doc.getElementById('oorChip');
  if (!chip) return;
  toonOor(chip, wachterTekst(_wachters, {
    alarmAan: !_settings || _settings.alarm_enabled !== false,
    ankerActief: !!(_anker && _anker.actief),
  }));
}

// Called by the Instellingen sliders: apply live, persist (debounced), side-effects.
export function setSetting(key, value) {
  if (!_settings) _settings = {};
  _settings[key] = value;
  if (typeof window !== 'undefined') window.__settings = _settings;
  processAis();
  clearTimeout(_saveTimer);
  _saveTimer = setTimeout(() => {
    fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [key]: value }) })
      .then(r => r.json()).then(s => { _settings = s; if (typeof window !== 'undefined') window.__settings = s; })
      .catch(() => {});
  }, 400);
  // De helderheid zet de Pi zelf bij het opslaan: overdag de dagstand, 's nachts
  // de nachtstand (nacht.py). Zo verzet de dagschuif in de nacht het scherm niet.
}
// Bevestigen en snoozen gaan naar de Pi: ze gelden dan ook voor de telefoon.
const alarmPost = (pad, body) => fetch(`/api/alarm/${pad}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}).catch(() => {});
export function ackThreat(mmsi) { if (mmsi) alarmPost('bevestig', { id: String(mmsi) }); }
export function snoozeAlarms() {
  const m = (_settings && _settings.alarm_snooze_min) || 10;
  alarmPost('stil', { minuten: m });
}
function loadSettings() {
  fetch('/api/settings').then(r => r.json()).then(s => {
    _settings = s;
    if (typeof window !== 'undefined') window.__settings = s;
    processAis();
  }).catch(() => {});
}
if (typeof window !== 'undefined') {
  window.setSetting = setSetting; window.ackThreat = ackThreat; window.snoozeAlarms = snoozeAlarms;
  window.testGeluid = testGeluid; window.geluidTestTekst = geluidTestTekst;
}

// Local mode: live WebSocket + /api/history.
function connect() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  let lastMsg = Date.now();
  // Zuinig (Pim: "elke ampère is er één te veel"): de Pi stuurt ~2,4 berichten
  // per seconde; het scherm tekent er hooguit één per seconde.
  const teken = maakTekenaar((data) => {
    if (data.reading) applyReading(data.reading);
    if (data.boat) applyBoat(data.boat);
    if (data.instellingen) { _settings = data.instellingen; window.__settings = _settings; }
    if ('alarm' in data) _alarm = data.alarm;
    if ('ais_bron' in data) _aisBron = data.ais_bron;
    if (data.ais) _lastAis = data.ais;
    if (data.ais || 'alarm' in data) processAis();
    if (data.total_solar_w != null || data.victron) applyVictron(data.victron, data.total_solar_w);
    if ('anker' in data) applyAnker(data.anker);
    if (data.wachters) { _wachters = data.wachters; renderWachters(); }
    if ('pi_temp' in data) applyPiTemp(data.pi_temp);
  });
  ws.onmessage = (ev) => {
    teken(JSON.parse(ev.data));
    lastMsg = Date.now();
    markStale(false);                  // data is flowing
  };
  ws.onclose = () => { markStale(true); setTimeout(connect, 2000); };
  ws.onerror = () => { try { ws.close(); } catch (e) { /* ignore */ } };
  // banner only on a real loss of the live connection, not charger hiccups
  setInterval(() => { markStale(Date.now() - lastMsg > 6000); }, 2000);
}

async function refreshChart() {
  const until = Math.floor(Date.now() / 1000);
  const since = until - 24 * 3600;
  try {
    const res = await fetch(`/api/history?metrics=pv_power,alt_power&since=${since}&until=${until}&bucket=300`);
    const { series } = await res.json();
    renderChart(series);
  } catch (e) { /* keep last chart on error */ }
}

// Cloud-modus: de Pi publiceert data/nu.json naast de site. Dit verving de
// Adafruit-feeds, die een plafond van tien feeds en 1024 bytes per waarde hadden.
// Lui bepalen: dit bestand moet importeerbaar blijven in node, waar `location`
// niet bestaat. De hele module is daarom vrij van neveneffecten bij het laden.
function dataBasis() {
  const map = CFG.data || 'data';
  const pad = (typeof location !== 'undefined' && location.pathname) || '';
  return pad.includes('/cockpit') ? `../${map}` : map;
}

async function cloudTick() {
  try {
    const res = await fetch(`${dataBasis()}/nu.json?t=${Date.now()}`);
    if (!res.ok) { markStale(true); return; }
    const nu = await res.json();
    if (nu.reading) applyReading(nu.reading);
    if (nu.boat) applyBoat(nu.boat);
    if ('alarm' in nu) _alarm = nu.alarm;
    if ('ais_bron' in nu) _aisBron = nu.ais_bron;
    if (nu.ais) applyAisFromCloud(nu.ais);
    if (nu.wachters) { _wachters = nu.wachters; renderWachters(); }
    if (nu.victron || nu.total_solar_w != null) {
      applyVictron(nu.victron, nu.total_solar_w);
    }
    if ('anker' in nu) applyAnker(nu.anker);
    if ('pi_temp' in nu) applyPiTemp(nu.pi_temp);
    const ageS = nu.t ? (Date.now() / 1000 - nu.t) : Infinity;
    markStale(ageS > 300);
  } catch (e) { markStale(true); }
}

// De gepubliceerde lijst gebruikt (soms) korte sleutels om bytes te sparen. De
// CPA en TCPA moeten mee, anders zegt het oordeel op de website altijd "Veilig".
export function cloudSchepen(lijst) {
  return (lijst || []).map((s) => ({
    name: s.n ?? s.name, mmsi: s.mmsi, dist_nm: s.d ?? s.dist_nm,
    sog_kn: s.s ?? s.sog_kn, cog_deg: s.c ?? s.cog_deg,
    lat: s.a ?? s.lat, lon: s.o ?? s.lon,
    cpa_nm: s.cpa_nm, tcpa_min: s.tcpa_min,
  }));
}

function applyAisFromCloud(lijst) {
  _lastAis = cloudSchepen(lijst);
  processAis();
}

async function cloudChart() {
  try {
    const dag = new Date().toISOString().slice(0, 10);
    const res = await fetch(`${dataBasis()}/dag-${dag}.jsonl?t=${Date.now()}`);
    if (!res.ok) return;
    const reeks = (await res.text()).split('\n').filter(Boolean).map((r) => {
      try {
        const x = JSON.parse(r);
        return { t: x.ts, pv_power: x.pv_power, alt_power: x.alt_power };
      } catch (e) { return null; }
    }).filter(Boolean);
    renderChart(reeks);
  } catch (e) { /* laatste grafiek laten staan */ }
}

function startCloud() {
  cloudTick();
  cloudChart();
  setInterval(cloudTick, 30000);
  setInterval(cloudChart, 120000);
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener('DOMContentLoaded', () => {
    if (CFG.mode === 'cloud') {
      startCloud();
    } else {
      connect();
      refreshChart();
      setInterval(refreshChart, 60000);
      refreshWind();
      setInterval(refreshWind, 10000);
      haalKaartAis();
      setInterval(haalKaartAis, 15000);
    }
    // AIS radar map (own ships-around-me view)
    const vb = document.getElementById('verkeerBtn');
    const aisOv = document.getElementById('aisMapOverlay');
    const openVerkeer = aisOv
      ? () => { _aisMapOpen = true; renderAisMap(); aisOv.style.display = 'flex'; }
      : null;
    koppelVerkeer(document, openVerkeer);
    if (vb && aisOv) {
      vb.addEventListener('click', openVerkeer);
      const ac = document.getElementById('aisMapClose');
      if (ac) ac.addEventListener('click', () => { _aisMapOpen = false; aisOv.style.display = 'none'; });
    }
    // settings (alarm/AIS/screen) + per-ship alarm acknowledge
    loadSettings();
    const aisTable = document.getElementById('aisTable');
    if (aisTable) aisTable.addEventListener('click', (e) => {
      const row = e.target.closest && e.target.closest('.ais-row.ais-threat');
      if (row && row.dataset.mmsi) ackThreat(row.dataset.mmsi);
    });
  });
}
