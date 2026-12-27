/* TRV & BEC Navires — app.js (version 2.0)
 *
 * Refonte épurée : la vue principale est une Timeline d'un jour
 * (flèches ← → pour changer de jour), avec une ligne « maintenant »
 * et des blocs colorés par manœuvre. L'onglet Navires garde la liste
 * des navires (recherche, filtres, vérification).
 *
 * Une seule source de vérité : data/vessels.json, produit par le robot
 * GitHub Actions. Aucune donnée embarquée dans cette page.
 * En cas de panne réseau, on affiche les dernières données connues
 * (localStorage) avec leur date — jamais de valeurs inventées.
 */
'use strict';

const FEED_URL = './data/vessels.json';
const AIS_URL = './data/ais_verification.json';
// Mêmes clés que la v1.4 : le téléphone garde ses dernières données
// connues et son historique de changements en passant à la v2.
const CACHE_KEY = 'trv_bec_v6_data';
const PREV_KEY = 'trv_bec_v6_manoeuvres_prev';
const DIFF_KEY = 'trv_bec_v6_manoeuvres_diff';
const ADJUST_KEY = 'trv_bec_ajustements_heure';
const TUG_LABELS_KEY = 'trv_bec_etiquettes_tugs';
const PRIORITY_KEY = 'trv_bec_priorite_quart';
const SAMPLES_URL = './data/echantillons.json';
const TUG_CONFIG_URL = './data/config_tugs.json';
const STALE_MINUTES = 60;
const REFRESH_MS = 5 * 60 * 1000;
const HOUR_PX = 64; // hauteur d'une heure dans la timeline (4rem)
const BLOCK_PX = 66; // hauteur fixe d'un bloc de manœuvre
const TIMELINE_PX = 24 * HOUR_PX;

const CLASS_RE = /\(([ABC]\d?)\)/i;
const PILOTS_RE = /(\d+)\s*(?:PLT|PILOTE|PILOT)/i;
const DURATION_RE = /(\d{1,2})\s*h\s*(\d{1,2})\s*m/i;
const DATE_TIME_RE = /(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})/;

let vessels = [];
let feedMeta = { updatedAt: null, updatedLabel: '', source: '', offline: false, horizon: null };
let aisVerification = null; // { status, statusReason, checkedAt, checkedLabel, byId: Map(id -> entrée AIS) }
let activePort = 'ALL';
let activeFilter = 'all';
let activeTimelineFilter = 'all';
let manoeuvreDiff = { newIds: [], timeChanged: {}, disappeared: [] };
let commercialOnly = true;
let searchQuery = '';
let activeView = 'timeline';
let viewDate = startOfDay(new Date()); // jour affiché dans la timeline
let selectedBlockId = null; // manœuvre dont le détail est ouvert
let timeAdjustments = null; // ajustements manuels d'heure (localStorage, chargés à la demande)
let tugLabels = null; // étiquettes 0/1/2 tugs posées par Gordon (localStorage)
let tugConfig = null; // data/config_tugs.json : règles d'expert + table des quais
let tugSamples = null; // data/echantillons.json : échantillons du robot
let myPriority = null; // 1, 2 ou null (pas déclarée)

const $ = (id) => document.getElementById(id);

/* ---------- Nettoyage côté client (compatibilité + import collé) ---------- */

function cleanName(raw) {
  let name = String(raw || '').replace(/\s+/g, ' ').trim();
  name = name.replace(CLASS_RE, ' ');
  for (const word of ['SAILING', 'ORDER CONFIRMED', 'DISPATCHED', 'PROSPECT', 'DDS', 'PAF']) {
    name = name.replace(new RegExp(`\\b${word}\\b`, 'gi'), ' ');
  }
  name = name.replace(/:\s*\d+\s*(?:PLT|PILOTE|PILOT)\b/i, ' ');
  name = name.replace(/\([^)]*\)/g, ' ');
  name = name.replace(/\s+/g, ' ').trim();
  return name.toUpperCase();
}

// Normalise un navire venant du flux (ou d'un vieux cache) : on répare les
// défauts connus de l'ancien format au lieu de les afficher tels quels.
function normalizeVessel(raw) {
  const v = { ...raw };
  const nameCell = String(v.name || '');
  const extractedClass = (nameCell.match(CLASS_RE) || [])[1];
  if (!v.pilotClass || v.pilotClass === 'Commercial') {
    v.pilotClass = extractedClass ? extractedClass.toUpperCase() : '—';
  }
  v.name = cleanName(nameCell) || 'NAVIRE';

  // Ancien défaut : le tirant d'eau se retrouvait dans pilotStatus.
  if (/^\d{1,2}[.,]\d{1,2}\s*m?$/.test(String(v.pilotStatus || '').trim())) {
    if ((!v.draft || v.draft === '—') && v.pilotStatus) v.draft = `${v.pilotStatus} m`;
    v.pilotStatus = '—';
  }
  // Ancien défaut : une durée affichée comme vitesse (« 9h 32m nds »).
  if (typeof v.speed === 'string' && DURATION_RE.test(v.speed)) {
    const m = v.speed.match(DURATION_RE);
    if (!v.transitDuration || v.transitDuration === '—') {
      v.transitDuration = `${m[1]}h ${m[2].padStart(2, '0')}m`;
    }
    v.speed = '—';
    v.speedKnots = null;
  }
  if (typeof v.speed === 'number') {
    v.speedKnots = v.speed;
    v.speed = `${v.speed} nds`;
  }
  v.draft = v.draft || '—';
  v.speed = v.speed || '—';
  v.pilotStatus = v.pilotStatus || '—';
  v.pilots = typeof v.pilots === 'number' ? v.pilots : null;
  v.transitDuration = v.transitDuration || '—';
  v.orderTime = v.orderTime || 'En cours';
  // Heure de manœuvre fournie par le robot : pour une arrivée avec
  // transit publié, c'est l'heure de l'ordre + le transit, marquée
  // estimée. Il ne faut surtout pas la réécraser avec l'heure de l'ordre
  // (ancien défaut) ; on ne retombe sur l'ordre que si le flux n'a pas
  // d'heure de mouvement valide (vieux cache, import collé).
  const movementMatch = String(v.movementTime || '').match(DATE_TIME_RE);
  const orderMatch = String(v.orderTime || '').match(DATE_TIME_RE);
  v.movementTime = movementMatch
    ? `${movementMatch[1]} ${movementMatch[2]}`
    : orderMatch
      ? `${orderMatch[1]} ${orderMatch[2]}`
      : null;
  v.movementTimeEstimated = v.movementTimeEstimated === true && Boolean(movementMatch);
  // Arrivée/déplacement sans transit publié (cas GINGA ENDURANCE,
  // 2026-12-12) : movementTime retombe sur l'heure de l'ordre à
  // l'origine du tronçon, ce n'est PAS l'heure d'arrivée au quai.
  // Le robot l'annote (movementTimeOrderOnly) ; on le redéduit aussi
  // ici pour les vieux flux/caches qui ne l'ont pas.
  v.movementTimeOrderOnly =
    (v.movement === 'arrival' || v.movement === 'shift') &&
    !v.movementTimeEstimated &&
    (!v.transitDuration || v.transitDuration === '—' || v.movementTimeOrderOnly === true);
  v.movementTimeBasis = v.movementTimeBasis || null;
  v.origin = v.origin || null;
  v.destination = v.destination || null;
  v.finalDestination = v.finalDestination || null;
  v.waypoint = v.waypoint || null;
  v.berthDesc = v.berthDesc || (v.port === 'BEC' ? 'Port de Bécancour' : 'Port de Trois-Rivières');
  // Suivi des entrées en Prospect (robot) : absent des vieux flux/caches.
  v.prospectCount = Number.isFinite(v.prospectCount) ? v.prospectCount : 0;
  v.prospectSeeded = v.prospectSeeded === true;
  v.prospectEntries = Array.isArray(v.prospectEntries) ? v.prospectEntries : [];
  v.prospectTrackingSince = v.prospectTrackingSince || null;
  return v;
}

function movementTime(v) {
  const m = String(v.movementTime || v.orderTime || '').match(DATE_TIME_RE);
  return m ? `${m[1]} ${m[2]}` : '9999';
}

// Arrivée/déplacement dont l'e-fiche n'a pas publié de transit :
// l'heure montrée est l'heure de l'ordre à l'origine du tronçon,
// l'arrivée au quai reste à déterminer. Ne jamais l'étiqueter
// « Arrivée HH:MM » (cas GINGA ENDURANCE, 2026-12-12).
function arrivalTimeUnknown(v) {
  return v.movementTimeOrderOnly === true;
}

function orderOnlyNoteHTML(v) {
  if (!arrivalTimeUnknown(v)) return '';
  const origin = v.origin ? ` à ${v.origin}` : ' à l’origine du tronçon';
  return `<p class="order-only-note">Transit non publié par l’e-fiche — l’heure montrée est ` +
    `l’heure de l’ordre${origin} ; l’arrivée au quai reste à déterminer et sera plus tard.</p>`;
}

function movementBadge(v) {
  const adj = getAdjustment(v);
  const eff = effectiveDate(v);
  const m = String(v.movementTime || v.orderTime || '').match(DATE_TIME_RE);
  const time = eff
    ? `${String(eff.getHours()).padStart(2, '0')}:${String(eff.getMinutes()).padStart(2, '0')}`
    : m ? m[2] : '';
  const label =
    v.movement === 'departure' ? '↑ Départ' : v.movement === 'shift' ? '↔ Déplacement' : '↓ Arrivée';
  // Une heure estimée (ordre + transit) ne doit jamais passer pour une
  // heure publiée telle quelle par e-fiche, et une heure ajustée par
  // Gordon doit se distinguer des deux. Sans transit publié, l'heure
  // est celle de l'ordre : on le dit, arrivée à déterminer.
  if (!adj && arrivalTimeUnknown(v)) {
    const arrow = v.movement === 'shift' ? '↔' : '↓';
    return `${arrow} Ordre${time ? ` ${time}` : ''} · arrivée à déterminer`;
  }
  const suffix = adj ? ' (ajustée)' : v.movementTimeEstimated ? ' (estimée)' : '';
  return `${label}${time ? ` ${time}` : ''}${suffix}`;
}

function pilotLabel(v) {
  const parts = [];
  if (v.pilotStatus && v.pilotStatus !== '—') parts.push(v.pilotStatus);
  if (v.pilots) parts.push(`${v.pilots} plt`);
  return parts.join(' • ') || '—';
}

/* ---------- Suivi des entrées en Prospect ----------
 * Le robot compte combien de fois une manœuvre est entrée en Prospect
 * (transition seulement, jamais à chaque run) et annote vessels.json.
 * Badge seulement à partir de 2 : à l'amorçage du suivi, un « 1 » peut
 * ne pas être un vrai premier, on ne le crie donc pas dans le bloc. */
function prospectBadgeHTML(v) {
  if (!v.prospectCount || v.prospectCount < 2) return '';
  return `<span class="tl-flag prospect" title="Entré en Prospect ${v.prospectCount} fois depuis le début du suivi">Prospect ×${v.prospectCount}</span>`;
}

/* ---------- Orientation au quai et 180° au départ ----------
 * Le robot retient de quel bord chaque navire est arrivé au quai
 * (data/orientations.json) : arrivé de Québec en montant, proue en
 * montant ; repartir en descendant = 180° à faire. Gordon : les
 * navires sont rarement virés avant d'accoster, et un 180° prend
 * 2 tugs (règle d'expert dans data/config_tugs.json). turn180 vaut
 * true/false seulement quand déduit des tronçons e-fiche, null =
 * inconnu : on n'affiche alors rien plutôt que deviner. */
function turnBadgeHTML(v) {
  if (v.turn180 !== true) return '';
  return '<span class="tl-flag turn180" title="180° à faire : arrivé dans l’autre sens, il faut le virer de bord">↩ 180°</span>';
}

function turnDetailHTML(v) {
  const dirWord = (d) => (d === 'montant' ? 'en montant' : 'en descendant');
  if (v.movement === 'arrival') {
    if (!v.arrivalDirection) return '';
    return `<p class="turn-detail">🧭 Arrivée <strong>${dirWord(v.arrivalDirection)}</strong>` +
      `${v.arrivalOrigin ? ` (de ${v.arrivalOrigin})` : ''} — une fois accosté, sa proue pointe ${dirWord(v.arrivalDirection)}.</p>`;
  }
  if (v.movement !== 'departure' || typeof v.turn180 !== 'boolean') return '';
  const arrived = v.arrivalOrigin
    ? `arrivé de ${v.arrivalOrigin} ${dirWord(v.arrivalDirection)}`
    : `arrivé ${dirWord(v.arrivalDirection)}`;
  const departs = `repart ${dirWord(v.departureDirection)}${v.destination ? ` vers ${v.destination}` : ''}`;
  return v.turn180
    ? `<p class="turn-detail"><strong>↩ 180° à faire</strong> — ${arrived}, ${departs} : il faut le virer de bord. ` +
      'Déduit des tronçons e-fiche (un navire s’accoste normalement dans son sens d’arrivée).</p>'
    : `<p class="turn-detail"><strong>Départ direct</strong> — ${arrived}, ${departs} : pas de virage. ` +
      'Déduit des tronçons e-fiche.</p>';
}

function formatObservedAt(iso) {
  const date = new Date(iso || '');
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString('fr-CA', { weekday: 'short', day: 'numeric', month: 'short' }) +
    ` • ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function prospectDetailHTML(v) {
  if (!v.prospectCount) return '';
  const since = formatObservedAt(v.prospectTrackingSince);
  const entries = v.prospectEntries
    .map((e) => {
      const when = formatObservedAt(e.observedAt);
      if (!when) return '';
      const route = e.origin && e.destination ? ` (${e.origin} → ${e.destination})` : '';
      const seeded = e.seeded ? ' — déjà en Prospect au début du suivi' : '';
      return `<li>${when}${route}${seeded}</li>`;
    })
    .filter(Boolean)
    .join('');
  const ordinal = v.prospectCount === 1 ? '1re entrée' : `${v.prospectCount}e entrée`;
  return `<div class="prospect-detail">
      <strong>Prospect : ${ordinal} observée</strong>${since ? ` — suivi depuis le ${since}` : ''}.
      ${v.prospectSeeded && v.prospectCount === 1
        ? 'Le suivi a commencé pendant cette manœuvre : ce n’est pas forcément sa première fois en Prospect.'
        : 'Un retour en Prospect, c’est souvent un horaire qui glisse.'}
      ${entries ? `<ul>${entries}</ul>` : ''}
    </div>`;
}

/* ---------- Ajustement manuel d'heure (par Gordon, local seulement) ----------
 * L'heure e-fiche d'une arrivée est un horaire prévu (ordre + transit) :
 * en vrai, le navire peut arriver 2 h plus tard et l'AIS gratuit ne le
 * voit pas toujours. Gordon peut donc corriger l'heure lui-même ; le
 * bloc timeline, le compte à rebours et le tri suivent son heure, sans
 * jamais écraser l'heure e-fiche, qui reste affichée à côté.
 *
 * Stockage : localStorage seulement, aucune donnée envoyée nulle part.
 * L'id d'une manœuvre contient l'heure d'ordre (qui change), donc la clé
 * est navire + mouvement + route/quai ; la date du jour visé est gardée
 * dans l'entrée et doit correspondre au jour e-fiche actuel, pour ne pas
 * réappliquer l'ajustement à une autre visite un autre jour. Un
 * changement d'heure e-fiche le même jour conserve l'ajustement (l'écart
 * affiché change, c'est tout). Élagage : passé de plus de 48 h, jeté. */
function adjustmentKey(v) {
  const route = v.origin || v.destination
    ? `${v.origin || '?'}->${v.destination || v.berthCode || '?'}`
    : (v.berthCode || '?');
  return `${v.name}|${v.movement || 'arrival'}|${route}`;
}

function loadAdjustments() {
  if (timeAdjustments) return timeAdjustments;
  let parsed = {};
  try {
    parsed = JSON.parse(localStorage.getItem(ADJUST_KEY) || '{}') || {};
  } catch (e) { parsed = {}; }
  const cutoff = Date.now() - 48 * 3600 * 1000;
  timeAdjustments = {};
  let pruned = false;
  for (const [key, adj] of Object.entries(parsed)) {
    const valid = adj && /^\d{4}-\d{2}-\d{2}$/.test(adj.date || '') &&
      /^([01]\d|2[0-3]):[0-5]\d$/.test(adj.time || '');
    const target = valid ? new Date(`${adj.date}T${adj.time}:00`).getTime() : NaN;
    if (!valid || Number.isNaN(target) || target < cutoff) { pruned = true; continue; }
    timeAdjustments[key] = adj;
  }
  if (pruned) saveAdjustments();
  return timeAdjustments;
}

function saveAdjustments() {
  try {
    localStorage.setItem(ADJUST_KEY, JSON.stringify(timeAdjustments || {}));
  } catch (e) { /* stockage indisponible */ }
}

// L'ajustement applicable à cette manœuvre, ou null. Il ne s'applique
// que si le jour visé est encore le jour de l'heure e-fiche actuelle.
function getAdjustment(v) {
  const base = parseMovementDate(v);
  if (!base) return null;
  const adj = loadAdjustments()[adjustmentKey(v)];
  if (!adj) return null;
  const baseDay = `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(base.getDate()).padStart(2, '0')}`;
  return adj.date === baseDay ? adj : null;
}

// L'heure qui place le bloc : ajustée si Gordon en a mis une, sinon e-fiche.
function effectiveDate(v) {
  const base = parseMovementDate(v);
  if (!base) return null;
  const adj = getAdjustment(v);
  if (!adj) return base;
  const [hh, mm] = adj.time.split(':').map(Number);
  const date = new Date(base);
  date.setHours(hh, mm, 0, 0);
  return date;
}

function formatDelta(minutes) {
  const sign = minutes > 0 ? '+' : minutes < 0 ? '−' : '';
  const abs = Math.abs(minutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  if (!h) return `${sign}${m} min`;
  return m ? `${sign}${h} h ${String(m).padStart(2, '0')}` : `${sign}${h} h`;
}

function adjustBadgeHTML(v) {
  if (!getAdjustment(v)) return '';
  return '<span class="tl-flag adjusted" title="Heure ajustée par toi, pas celle de l’e-fiche">✎ ajusté</span>';
}

// Les deux heures côte à côte, avec l'écart. Si l'e-fiche a bougé depuis
// l'ajustement, on le dit — l'ajustement n'est jamais écrasé en silence.
function adjustInfoHTML(v) {
  const adj = getAdjustment(v);
  if (!adj) return '';
  const base = parseMovementDate(v);
  const eff = effectiveDate(v);
  const deltaMin = Math.round((eff.getTime() - base.getTime()) / 60000);
  const eFicheChanged = adj.eFicheTime && v.movementTime && adj.eFicheTime !== v.movementTime;
  return `<p class="adjust-info">✎ <strong>Ton heure ajustée : ${adj.time}</strong> (écart ${formatDelta(deltaMin)}${arrivalTimeUnknown(v) ? ' vs heure d’ordre' : ''})` +
    ` • Heure e-fiche${v.movementTimeEstimated ? ' estimée' : arrivalTimeUnknown(v) ? ' d’ordre (arrivée à déterminer)' : ''} : ${formatMovementTime(v.movementTime)}.` +
    (eFicheChanged
      ? ' L’e-fiche a changé son heure depuis ton ajustement — ton heure est gardée.'
      : '') +
    '</p>';
}

// Contrôle au pouce : gros champ heure natif + gros boutons.
function adjustControlHTML(v) {
  const eff = effectiveDate(v);
  if (!eff) return '';
  const adj = getAdjustment(v);
  const value = `${String(eff.getHours()).padStart(2, '0')}:${String(eff.getMinutes()).padStart(2, '0')}`;
  const key = adjustmentKey(v).replace(/"/g, '&quot;');
  return `<div class="adjust-box" data-adjust-key="${key}">
      <label class="adjust-label">✎ Ajuster l’heure
        <input type="time" class="adjust-input" value="${value}" aria-label="Heure ajustée pour ${v.name}" />
      </label>
      <button type="button" class="adjust-save">Enregistrer</button>
      ${adj ? '<button type="button" class="adjust-remove">Retirer l’ajustement</button>' : ''}
    </div>`;
}

function bindAdjustControls(container) {
  if (!container) return;
  container.querySelectorAll('.adjust-box').forEach((box) => {
    const key = box.dataset.adjustKey;
    const v = vessels.find((x) => adjustmentKey(x) === key);
    if (!v) return;
    const saveBtn = box.querySelector('.adjust-save');
    if (saveBtn) saveBtn.addEventListener('click', () => {
      const input = box.querySelector('.adjust-input');
      const time = input ? input.value : '';
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
        showToast('Choisis une heure valide.');
        return;
      }
      const base = parseMovementDate(v);
      if (!base) return;
      const baseTime = `${String(base.getHours()).padStart(2, '0')}:${String(base.getMinutes()).padStart(2, '0')}`;
      loadAdjustments();
      if (time === baseTime) {
        // Même heure que l'e-fiche : pas d'ajustement à garder.
        delete timeAdjustments[key];
        saveAdjustments();
        showToast(`${v.name} : même heure que l’e-fiche, aucun ajustement.`);
      } else {
        timeAdjustments[key] = {
          time,
          date: `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(base.getDate()).padStart(2, '0')}`,
          eFicheTime: v.movementTime || null,
          savedAt: new Date().toISOString(),
        };
        saveAdjustments();
        showToast(`${v.name} ajusté à ${time.replace(':', ' h ')}.`);
      }
      renderAll();
    });
    const removeBtn = box.querySelector('.adjust-remove');
    if (removeBtn) removeBtn.addEventListener('click', () => {
      loadAdjustments();
      delete timeAdjustments[key];
      saveAdjustments();
      showToast(`${v.name} : ajustement retiré, retour à l’heure e-fiche.`);
      renderAll();
    });
  });
}

/* ---------- Logique 1 ou 2 tugs (phase 1) ----------
 * Gordon : 2 remorqueurs à Trois-Rivières ; priorité 1 fait tous les
 * navires qui ont besoin de remorquage, priorité 2 seulement ceux qui
 * en ont besoin de 2. Facteurs : classe du navire, espace au quai
 * (serré, mal placé, 180°), météo.
 *
 * Trois sources, par ordre de force :
 * 1. Étiquette de Gordon : ce qui a VRAIMENT été utilisé (0/1/2 tugs),
 *    posée dans le détail, stockée localement sur son téléphone —
 *    limite honnête : les collègues ne la voient pas, et le robot ne la
 *    reçoit pas. La structure (identité + date + instantané des
 *    facteurs) est prête pour une future synchro sans tout refaire.
 * 2. Règles d'expert de data/config_tugs.json — aucune règle métier
 *    inventée, Gordon les dicte. Première règle (2026-12-27) :
 *    180° à faire = 2 tugs.
 * 3. Statistiques sur les cas étiquetés (locaux + échantillons robot
 *    dont le résultat serait connu un jour) : groupe le plus précis
 *    avec au moins 5 cas, badge seulement si le résultat dominant
 *    atteint 50 %, toujours avec le nombre de cas. Sans base : aucun
 *    badge dans le bloc, et le détail dit honnêtement qu'on ne sait
 *    pas encore — pas de « tugs ? » qui pollue la timeline.
 *
 * La table des quais (serré / 180° / exposition) vit aussi dans
 * config_tugs.json, champs null tant que Gordon ne les a pas dits.
 * La météo prévue à l'heure de manœuvre vient de l'échantillon robot
 * (Open-Meteo) quand il existe pour cette manœuvre. */
const TUG_MIN_CASES = 5;
const TUG_MIN_PROB = 0.5;

function tugLabelKey(v) {
  return adjustmentKey(v);
}

function loadTugLabels() {
  if (tugLabels) return tugLabels;
  let parsed = {};
  try {
    parsed = JSON.parse(localStorage.getItem(TUG_LABELS_KEY) || '{}') || {};
  } catch (e) { parsed = {}; }
  const cutoff = Date.now() - 365 * 24 * 3600 * 1000;
  tugLabels = {};
  let pruned = false;
  for (const [key, label] of Object.entries(parsed)) {
    const valid = label && [0, 1, 2].includes(label.tugs) &&
      /^\d{4}-\d{2}-\d{2}$/.test(label.date || '');
    const when = valid ? new Date(`${label.date}T12:00:00`).getTime() : NaN;
    if (!valid || Number.isNaN(when) || when < cutoff) { pruned = true; continue; }
    tugLabels[key] = label;
  }
  if (pruned) saveTugLabels();
  return tugLabels;
}

function saveTugLabels() {
  try {
    localStorage.setItem(TUG_LABELS_KEY, JSON.stringify(tugLabels || {}));
  } catch (e) { /* stockage indisponible */ }
}

// L'étiquette posée sur CETTE manœuvre (même clé stable que
// l'ajustement d'heure + même jour de manœuvre), ou null.
function getTugLabel(v) {
  const base = parseMovementDate(v);
  if (!base) return null;
  const label = loadTugLabels()[tugLabelKey(v)];
  if (!label) return null;
  const baseDay = `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(base.getDate()).padStart(2, '0')}`;
  return label.date === baseDay ? label : null;
}

function loadPriority() {
  if (myPriority !== null) return myPriority;
  try {
    const raw = localStorage.getItem(PRIORITY_KEY);
    myPriority = raw === '1' ? 1 : raw === '2' ? 2 : 0; // 0 = pas déclarée
  } catch (e) { myPriority = 0; }
  return myPriority;
}

function setPriority(p) {
  myPriority = p;
  try {
    if (p) localStorage.setItem(PRIORITY_KEY, String(p));
    else localStorage.removeItem(PRIORITY_KEY);
  } catch (e) { /* stockage indisponible */ }
}

// Échantillon robot correspondant à cette manœuvre (météo prévue),
// apparié par nom + mouvement + route + jour de manœuvre.
function sampleFor(v) {
  if (!tugSamples || !Array.isArray(tugSamples.samples)) return null;
  const base = parseMovementDate(v);
  if (!base) return null;
  const day = `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(base.getDate()).padStart(2, '0')}`;
  return tugSamples.samples.find((s) =>
    s.name === v.name && s.movement === v.movement &&
    String(s.movementTime || '').startsWith(day) &&
    ((s.origin && s.origin === v.origin) || (s.destination && s.destination === v.destination) ||
     (s.berthCode && s.berthCode === v.berthCode))
  ) || null;
}

function berthConfig(v) {
  if (!tugConfig || !tugConfig.quais) return null;
  return tugConfig.quais[v.berthCode] || null;
}

// Règle d'expert applicable, ou null. Toutes les conditions présentes
// doivent correspondre ; une condition sur un fait inconnu (quai non
// décrit, météo absente) ne correspond jamais.
function matchTugRule(v) {
  if (!tugConfig || !Array.isArray(tugConfig.regles)) return null;
  const berth = berthConfig(v);
  const sample = sampleFor(v);
  const wind = sample && sample.weather ? sample.weather.windKmh : null;
  const inList = (cond, value) => Array.isArray(cond) ? cond.includes(value) : cond === value;
  for (const rule of tugConfig.regles) {
    if (!rule || ![0, 1, 2].includes(rule.tugs) || !rule.quand) continue;
    const q = rule.quand;
    if (q.classe !== undefined && !inList(q.classe, v.pilotClass)) continue;
    if (q.quai !== undefined && !inList(q.quai, v.berthCode)) continue;
    if (q.port !== undefined && q.port !== v.port) continue;
    if (q.mouvement !== undefined && q.mouvement !== v.movement) continue;
    if (q.serre !== undefined && (!berth || berth.serre !== q.serre)) continue;
    // rotation180 : d'abord le 180° déduit pour CETTE manœuvre
    // (v.turn180, robot), sinon la géométrie du quai si Gordon l'a
    // décrite. Inconnu des deux côtés = la condition ne correspond pas.
    if (q.rotation180 !== undefined) {
      const rotation = typeof v.turn180 === 'boolean'
        ? v.turn180
        : berth ? berth.rotation180 : null;
      if (rotation !== q.rotation180) continue;
    }
    if (q.ventMinKmh !== undefined && (wind === null || wind < q.ventMinKmh)) continue;
    return rule;
  }
  return null;
}

// Cas étiquetés connus : étiquettes locales de Gordon + échantillons
// robot dont le résultat serait connu (tugs non null, future synchro).
// Dédupliqués par identité + date pour ne pas compter deux fois la
// même manœuvre si les deux sources la connaissent un jour.
function labelledCases() {
  const byKey = new Map();
  for (const [key, label] of Object.entries(loadTugLabels())) {
    byKey.set(`${key}|${label.date}`, {
      name: label.name, movement: label.movement, berthCode: label.berthCode,
      pilotClass: label.pilotClass, tugs: label.tugs, date: label.date,
    });
  }
  if (tugSamples && Array.isArray(tugSamples.samples)) {
    for (const s of tugSamples.samples) {
      if (![0, 1, 2].includes(s.tugs)) continue;
      const date = String(s.movementTime || '').slice(0, 10);
      const route = s.origin || s.destination
        ? `${s.origin || '?'}->${s.destination || s.berthCode || '?'}`
        : (s.berthCode || '?');
      const key = `${s.name}|${s.movement}|${route}|${date}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          name: s.name, movement: s.movement, berthCode: s.berthCode,
          pilotClass: s.pilotClass, tugs: s.tugs, date,
        });
      }
    }
  }
  return [...byKey.values()];
}

// Prédiction honnête pour une manœuvre :
// { kind: 'label'|'rule'|'stats', tugs, prob, n, base } ou null.
function tugPrediction(v) {
  const label = getTugLabel(v);
  if (label) return { kind: 'label', tugs: label.tugs, prob: 1, n: 1, base: 'ton étiquette' };

  const rule = matchTugRule(v);
  if (rule) {
    return { kind: 'rule', tugs: rule.tugs, prob: 1, n: null,
      base: rule.description || `règle ${rule.id || 'd’expert'}` };
  }

  // Statistiques : groupe le plus précis avec assez de cas. La
  // manœuvre elle-même n'est pas dans les cas (pas d'étiquette, sinon
  // on serait sorti plus haut).
  const cases = labelledCases();
  if (cases.length < TUG_MIN_CASES) return null;
  const movementLabel = v.movement === 'arrival' ? 'arrivées'
    : v.movement === 'departure' ? 'départs' : 'déplacements';
  const groups = [
    { test: (c) => c.pilotClass === v.pilotClass && c.berthCode === v.berthCode && c.movement === v.movement,
      base: `classe ${v.pilotClass}, ${v.berthCode}, ${movementLabel}` },
    { test: (c) => c.pilotClass === v.pilotClass && c.movement === v.movement,
      base: `classe ${v.pilotClass}, ${movementLabel}` },
    { test: (c) => c.berthCode === v.berthCode && c.movement === v.movement,
      base: `${v.berthCode}, ${movementLabel}` },
    { test: (c) => c.pilotClass === v.pilotClass,
      base: `classe ${v.pilotClass}` },
    { test: (c) => c.movement === v.movement,
      base: movementLabel },
  ];
  for (const group of groups) {
    const matched = cases.filter(group.test);
    if (matched.length < TUG_MIN_CASES) continue;
    const counts = [0, 0, 0];
    matched.forEach((c) => { counts[c.tugs] += 1; });
    const tugs = counts.indexOf(Math.max(...counts));
    const prob = counts[tugs] / matched.length;
    if (prob < TUG_MIN_PROB) return null; // trop partagé : on ne crie pas un chiffre
    return { kind: 'stats', tugs, prob, n: matched.length, base: group.base,
      counts, pTowing: (counts[1] + counts[2]) / matched.length };
  }
  return null;
}

function tugWord(n) {
  return n === 0 ? '0 tug' : n === 1 ? '1 tug' : '2 tugs';
}

// Badge du bloc timeline : seulement avec une base réelle.
function tugBadgeHTML(v) {
  const pred = tugPrediction(v);
  if (!pred) return '';
  if (pred.kind === 'label') {
    return `<span class="tl-flag tugs labelled" title="Résultat réel noté par toi">${tugWord(pred.tugs)} ✓</span>`;
  }
  if (pred.kind === 'rule') {
    return `<span class="tl-flag tugs" title="Règle d’expert : ${pred.base}">${tugWord(pred.tugs)} (règle)</span>`;
  }
  const pct = Math.round(pred.prob * 100);
  return `<span class="tl-flag tugs" title="Basé sur ${pred.n} cas étiquetés (${pred.base})">${tugWord(pred.tugs)} ~${pct} % · ${pred.n} cas</span>`;
}

// « Pour toi » selon la priorité déclarée : priorité 2 = seulement les
// 2-tugs ; priorité 1 = tout ce qui a du remorquage. Sans prédiction,
// jamais de mise en évidence devinée.
function isMineByPriority(v) {
  const priority = loadPriority();
  if (!priority) return false;
  const pred = tugPrediction(v);
  if (!pred) return false;
  if (priority === 2) {
    return pred.kind === 'stats' ? pred.tugs === 2 : pred.tugs === 2;
  }
  // Priorité 1 : remorquage probable (≥1 tug).
  if (pred.kind === 'stats') return pred.pTowing >= TUG_MIN_PROB;
  return pred.tugs >= 1;
}

function tugDetailHTML(v) {
  const pred = tugPrediction(v);
  const label = getTugLabel(v);
  const berth = berthConfig(v);
  const sample = sampleFor(v);
  const facts = [];
  if (v.turn180 === true) facts.push('180° à faire');
  if (v.turn180 === false) facts.push('départ direct, pas de 180°');
  if (berth) {
    if (berth.serre === true) facts.push('quai serré');
    if (berth.serre === false) facts.push('quai dégagé');
    if (berth.rotation180 === true) facts.push('180° requis');
    if (berth.exposition) facts.push(berth.exposition);
  }
  if (sample && sample.weather) {
    const w = sample.weather;
    facts.push(`vent prévu ${Math.round(w.windKmh)} km/h` +
      (w.gustKmh ? `, rafales ${Math.round(w.gustKmh)}` : '') +
      (w.windDirDeg !== null && w.windDirDeg !== undefined ? ` du ${Math.round(w.windDirDeg)}°` : ''));
  }
  let head;
  if (label) {
    head = `<strong>Tugs : ${tugWord(label.tugs)} — résultat réel noté par toi.</strong>`;
  } else if (pred && pred.kind === 'rule') {
    head = `<strong>Tugs : ${tugWord(pred.tugs)} selon ta règle</strong> (${pred.base}).`;
  } else if (pred && pred.kind === 'stats') {
    head = `<strong>Tugs : ${tugWord(pred.tugs)} probable à ~${Math.round(pred.prob * 100)} %</strong> — ` +
      `${pred.n} cas étiquetés (${pred.base}) : ` +
      `${pred.counts[0]}× 0, ${pred.counts[1]}× 1, ${pred.counts[2]}× 2.`;
  } else {
    const n = labelledCases().length;
    head = `<strong>Tugs : pas encore de base pour prédire</strong> ` +
      `(${n} cas étiqueté${n > 1 ? 's' : ''}, il en faut au moins ${TUG_MIN_CASES} semblables, ` +
      'ou une règle de ta part). Étiquette les résultats réels et ça va se bâtir.';
  }
  const key = tugLabelKey(v).replace(/"/g, '&quot;');
  const buttons = [0, 1, 2].map((n) =>
    `<button type="button" class="tug-btn${label && label.tugs === n ? ' active' : ''}" data-tugs="${n}" aria-pressed="${label && label.tugs === n ? 'true' : 'false'}">${tugWord(n)}</button>`
  ).join('');
  return `<div class="tug-detail">
      <p>${head}${facts.length ? `<br>Facteurs : classe ${v.pilotClass}, ${v.berthCode} — ${facts.join(', ')}.` : ''}</p>
      <div class="tug-box" data-tug-key="${key}">
        <span class="tug-label">⚓ Tugs réellement utilisés :</span>
        <span class="tug-btns">${buttons}</span>
        ${label ? '<button type="button" class="tug-remove">Retirer</button>' : ''}
      </div>
      <p class="tug-note">Étiquette gardée sur ton téléphone seulement, pour l’instant.</p>
    </div>`;
}

function bindTugControls(container) {
  if (!container) return;
  container.querySelectorAll('.tug-box').forEach((box) => {
    const key = box.dataset.tugKey;
    const v = vessels.find((x) => tugLabelKey(x) === key);
    if (!v) return;
    box.querySelectorAll('.tug-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tugs = Number(btn.dataset.tugs);
        const base = parseMovementDate(v);
        if (!base) return;
        loadTugLabels();
        tugLabels[key] = {
          tugs,
          date: `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(base.getDate()).padStart(2, '0')}`,
          // Instantané des facteurs au moment de l'étiquette : c'est la
          // matière des statistiques, et la structure d'une future synchro.
          name: v.name,
          movement: v.movement,
          port: v.port,
          berthCode: v.berthCode,
          origin: v.origin,
          destination: v.destination,
          pilotClass: v.pilotClass,
          turn180: typeof v.turn180 === 'boolean' ? v.turn180 : null,
          arrivalOrigin: v.arrivalOrigin || null,
          arrivalDirection: v.arrivalDirection || null,
          departureDirection: v.departureDirection || null,
          movementTime: v.movementTime,
          source: 'gordon-local',
          labelledAt: new Date().toISOString(),
        };
        saveTugLabels();
        showToast(`${v.name} : ${tugWord(tugs)} noté.`);
        renderAll();
      });
    });
    const removeBtn = box.querySelector('.tug-remove');
    if (removeBtn) removeBtn.addEventListener('click', () => {
      loadTugLabels();
      delete tugLabels[key];
      saveTugLabels();
      showToast(`${v.name} : étiquette tugs retirée.`);
      renderAll();
    });
  });
}

/* ---------- Partage des étiquettes à Maurice ----------
 * Les étiquettes tugs et les ajustements d'heure vivent dans le
 * localStorage du téléphone de Gordon : ni Maurice ni le robot ne les
 * voient. Ce bouton les partage en un tap (partage natif du téléphone)
 * sous forme de texte lisible + bloc JSON compact que Maurice peut
 * parser et intégrer aux échantillons du robot (c'est comme ça que le
 * robot apprend : échantillons e-fiche + résultats réels de Gordon).
 * Replis : presse-papiers, puis affichage du texte à copier à la main.
 * Aucune donnée n'est envoyée nulle part par l'app elle-même. */
const APP_VERSION = '2.7.0';
const SHARE_FORMAT = 1;

function movementWordFr(movement) {
  return movement === 'arrival' ? 'arrivée'
    : movement === 'departure' ? 'départ'
    : movement === 'shift' ? 'déplacement'
    : movement || '?';
}

// Construit le texte partagé : en-tête humain, une ligne lisible par
// étiquette (et par ajustement), puis le JSON compact avec le contenu
// des deux clés localStorage + priorité déclarée.
function buildShareText(now = new Date()) {
  const labels = loadTugLabels();
  const adjustments = loadAdjustments();
  const priority = loadPriority();
  const labelEntries = Object.entries(labels)
    .sort((a, b) => `${a[1].date}|${a[1].name || a[0]}`.localeCompare(`${b[1].date}|${b[1].name || b[0]}`));
  const adjustEntries = Object.entries(adjustments)
    .sort((a, b) => `${a[1].date}|${a[0]}`.localeCompare(`${b[1].date}|${b[0]}`));
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
    `${pad(now.getHours())} h ${pad(now.getMinutes())}`;
  const plural = (n, word) => `${n} ${word}${n > 1 ? 's' : ''}`;

  const lines = [
    '⚓ Étiquettes tugs — TRV & BEC Navires',
    `Exporté le ${stamp} (heure locale)`,
    `${plural(labelEntries.length, 'étiquette')}, ${plural(adjustEntries.length, 'ajustement')} d’heure`,
  ];
  if (priority) lines.push(`Priorité déclarée : ${priority}`);
  lines.push('');
  if (labelEntries.length) {
    lines.push('Tugs réellement utilisés :');
    for (const [key, label] of labelEntries) {
      const name = label.name || key.split('|')[0];
      const classe = label.pilotClass && label.pilotClass !== '—' ? `, classe ${label.pilotClass}` : '';
      lines.push(`- ${label.date} · ${name} · ${movementWordFr(label.movement)} ${label.berthCode || '?'}${classe} · ${tugWord(label.tugs)}`);
    }
    lines.push('');
  }
  if (adjustEntries.length) {
    lines.push('Ajustements d’heure :');
    for (const [key, adj] of adjustEntries) {
      const [name, movement, route] = key.split('|');
      const eFiche = adj.eFicheTime ? ` (e-fiche : ${adj.eFicheTime})` : '';
      lines.push(`- ${adj.date} · ${name} · ${movementWordFr(movement)} ${route || ''} · heure ajustée ${adj.time}${eFiche}`);
    }
    lines.push('');
  }
  const payload = {
    app: 'TRV & BEC Navires',
    appVersion: APP_VERSION,
    format: SHARE_FORMAT,
    exportedAt: now.toISOString(),
    priority: priority || null,
    [TUG_LABELS_KEY]: labels,
    [ADJUST_KEY]: adjustments,
  };
  lines.push('```json', JSON.stringify(payload), '```');
  return {
    text: lines.join('\n'),
    labelCount: labelEntries.length,
    adjustCount: adjustEntries.length,
  };
}

// Dernier repli : afficher le texte pour le copier à la main.
function showShareFallback(text) {
  const existing = document.getElementById('shareFallbackModal');
  if (existing) existing.remove();
  const modal = document.createElement('div');
  modal.id = 'shareFallbackModal';
  modal.className = 'modal open';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', 'Texte à copier pour Maurice');
  modal.innerHTML = `<div class="glass modal-box">
      <div class="modal-head">
        <h2>📤 Copie ce texte pour Maurice</h2>
        <button type="button" class="modal-close" aria-label="Fermer">✕</button>
      </div>
      <p>Le partage et le presse-papiers ne sont pas disponibles ici. Sélectionne tout le texte, copie-le et colle-le à Maurice.</p>
      <textarea rows="10" readonly></textarea>
      <div class="modal-actions">
        <button type="button" class="btn-primary">Fermer</button>
      </div>
    </div>`;
  const area = modal.querySelector('textarea');
  area.value = text;
  const close = () => modal.remove();
  modal.querySelector('.modal-close').addEventListener('click', close);
  modal.querySelector('.btn-primary').addEventListener('click', close);
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
  document.body.appendChild(modal);
  area.focus();
  area.select();
}

async function shareLabels() {
  const { text, labelCount, adjustCount } = buildShareText();
  if (!labelCount && !adjustCount) return;
  const title = 'Étiquettes tugs — TRV & BEC Navires';
  if (navigator.share) {
    try {
      await navigator.share({ title, text });
      return;
    } catch (e) {
      // Annulation par Gordon : on ne force rien d'autre.
      if (e && e.name === 'AbortError') return;
      // Autre échec : on tombe dans les replis ci-dessous.
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    showToast('Copié — colle-le à Maurice.');
  } catch (e) {
    showShareFallback(text);
  }
}

// Bouton + compteur, sous la carte « Mon quart ». Désactivé et expliqué
// quand il n'y a encore rien à partager.
function renderShareCard() {
  const btn = $('btnShareLabels');
  if (!btn) return;
  const labelCount = Object.keys(loadTugLabels()).length;
  const adjustCount = Object.keys(loadAdjustments()).length;
  const total = labelCount + adjustCount;
  btn.disabled = total === 0;
  btn.textContent = total
    ? `📤 Partager mes étiquettes à Maurice (${labelCount} étiquette${labelCount > 1 ? 's' : ''}, ${adjustCount} ajustement${adjustCount > 1 ? 's' : ''})`
    : '📤 Partager mes étiquettes à Maurice';
  const sub = $('shareSub');
  if (sub) {
    sub.textContent = total
      ? 'Tes étiquettes vivent sur ton téléphone seulement — partage-les pour que Maurice les intègre au robot.'
      : 'Aucune étiquette pour l’instant — note les tugs réels (0/1/2) dans le détail d’un navire, puis partage-les ici.';
  }
}

/* ---------- Appui long sur un bloc timeline (demandé par Gordon) ----------
 * Appui long (ou clic droit) sur un bateau dans la timeline → menu au
 * pouce avec deux choix, sans ouvrir le détail :
 *   1. « Ajuster l'heure d'arrivée » → le même contrôle que le détail
 *      (adjustControlHTML / bindAdjustControls) ;
 *   2. « Échantillonnage 1/2 tug » → le même étiquetage 0/1/2 que le
 *      détail (tugDetailHTML / bindTugControls).
 * Aucun stockage nouveau : ce sont les mêmes clés localStorage, donc
 * ce qui est posé ici se voit dans le détail, et inversement.
 * Un tap court garde son comportement (ouvrir/fermer le détail) : le
 * clic qui suit un appui long est avalé. */
const LONG_PRESS_MS = 500;
let suppressNextBlockClick = 0; // horodatage jusqu'auquel avaler le clic

function closeLongPressMenu() {
  const menu = document.getElementById('longPressMenu');
  if (menu) menu.remove();
  document.removeEventListener('keydown', longPressEscape);
}

function longPressEscape(e) {
  if (e.key === 'Escape') closeLongPressMenu();
}

function openLongPressMenu(v) {
  closeLongPressMenu();
  const menu = document.createElement('div');
  menu.id = 'longPressMenu';
  menu.className = 'modal open lp-menu';
  menu.setAttribute('role', 'dialog');
  menu.setAttribute('aria-modal', 'true');
  menu.setAttribute('aria-label', `Actions pour ${v.name}`);

  const showChoices = () => {
    const adj = getAdjustment(v);
    const label = getTugLabel(v);
    menu.innerHTML = `<div class="glass modal-box">
        <div class="modal-head">
          <h2>${v.name} • ${v.berthCode}</h2>
          <button type="button" class="modal-close lp-close" aria-label="Fermer">✕</button>
        </div>
        <button type="button" class="lp-choice" data-lp="adjust">
          ✎ Ajuster l’heure d’arrivée
          <span>${adj ? `Ton heure : ${adj.time} (e-fiche : ${formatMovementTime(v.movementTime).split('•')[0].trim()}${arrivalTimeUnknown(v) ? ', heure d’ordre' : ''})` : arrivalTimeUnknown(v) ? 'Heure d’ordre e-fiche, arrivée à déterminer — mets la vraie heure' : 'Corriger l’heure e-fiche avec la vraie heure'}</span>
        </button>
        <button type="button" class="lp-choice" data-lp="tugs">
          ⚓ Échantillonnage 1/2 tug
          <span>${label ? `Noté par toi : ${tugWord(label.tugs)}` : 'Noter combien de tugs ça a réellement pris (0, 1 ou 2)'}</span>
        </button>
      </div>`;
    bindMenuChrome();
    menu.querySelector('[data-lp="adjust"]').addEventListener('click', () => showPanel('adjust'));
    menu.querySelector('[data-lp="tugs"]').addEventListener('click', () => showPanel('tugs'));
  };

  const showPanel = (kind) => {
    menu.innerHTML = `<div class="glass modal-box">
        <div class="modal-head">
          <h2>${kind === 'adjust' ? '✎ Ajuster l’heure' : '⚓ Échantillonnage 1/2 tug'} — ${v.name}</h2>
          <button type="button" class="modal-close lp-close" aria-label="Fermer">✕</button>
        </div>
        ${kind === 'adjust' ? adjustInfoHTML(v) + adjustControlHTML(v) : tugDetailHTML(v)}
        <button type="button" class="lp-back">← Retour aux choix</button>
      </div>`;
    bindMenuChrome();
    if (kind === 'adjust') bindAdjustControls(menu);
    else bindTugControls(menu);
    menu.querySelector('.lp-back').addEventListener('click', showChoices);
    // Après un enregistrement, les contrôles existants re-rendent l'app
    // mais pas ce menu : on rafraîchit le panneau pour montrer l'état
    // réel (heure gardée, étiquette active, bouton Retirer).
    menu.querySelectorAll('.adjust-save, .adjust-remove, .tug-btn, .tug-remove')
      .forEach((btn) => btn.addEventListener('click', () => {
        // Heure invalide : le toast l'explique, on ne réinitialise pas le champ.
        if (btn.classList.contains('adjust-save')) {
          const input = menu.querySelector('.adjust-input');
          if (!input || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.value)) return;
        }
        setTimeout(() => { if (document.body.contains(menu)) showPanel(kind); }, 0);
      }));
    const input = menu.querySelector('.adjust-input');
    if (input) input.focus();
  };

  const bindMenuChrome = () => {
    menu.querySelector('.lp-close').addEventListener('click', closeLongPressMenu);
  };

  menu.addEventListener('click', (e) => {
    if (e.target === menu) closeLongPressMenu();
  });
  document.addEventListener('keydown', longPressEscape);
  document.body.appendChild(menu);
  showChoices();
  const closeBtn = menu.querySelector('.lp-close');
  if (closeBtn) closeBtn.focus();
}

// Branche l'appui long sur un bloc timeline. Le déplacement du doigt
// (défilement) annule : seul un appui tenu immobile ouvre le menu.
function bindLongPress(btn, v) {
  let timer = null;
  let startX = 0;
  let startY = 0;
  const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
  btn.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button > 0) return; // clic droit : contextmenu s'en occupe
    startX = e.clientX;
    startY = e.clientY;
    cancel();
    timer = setTimeout(() => {
      timer = null;
      suppressNextBlockClick = Date.now() + 700;
      if (navigator.vibrate) navigator.vibrate(30);
      openLongPressMenu(v);
    }, LONG_PRESS_MS);
  });
  btn.addEventListener('pointermove', (e) => {
    if (Math.abs(e.clientX - startX) > 12 || Math.abs(e.clientY - startY) > 12) cancel();
  });
  btn.addEventListener('pointerup', cancel);
  btn.addEventListener('pointercancel', cancel);
  btn.addEventListener('pointerleave', cancel);
  // Android peut aussi tirer un contextmenu sur l'appui long : on
  // l'empêche de montrer le menu du navigateur, et sur ordinateur le
  // clic droit ouvre le même menu.
  btn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (Date.now() < suppressNextBlockClick) return; // déjà ouvert par l'appui long
    suppressNextBlockClick = Date.now() + 700;
    openLongPressMenu(v);
  });
}

// Sélecteur de priorité du quart (carte dans index.html).
function renderPriorityCard() {
  const card = $('priorityCard');
  if (!card) return;
  const priority = loadPriority();
  card.querySelectorAll('[data-priority]').forEach((btn) => {
    const active = Number(btn.dataset.priority) === priority;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  const sub = $('prioritySub');
  if (sub) {
    sub.textContent = priority === 2
      ? 'Priorité 2 : seules les manœuvres à 2 tugs sont mises en évidence (★).'
      : priority === 1
        ? 'Priorité 1 : toutes les manœuvres avec remorquage sont mises en évidence (★).'
        : 'Déclare ta priorité pour mettre tes manœuvres en évidence (★).';
  }
}

// Config + échantillons : meilleur effort, l'app continue sans.
async function tryFetchTugData() {
  const fetchJson = async (url) => {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };
  try { tugConfig = await fetchJson(TUG_CONFIG_URL); } catch (e) { tugConfig = tugConfig || null; }
  try { tugSamples = await fetchJson(SAMPLES_URL); } catch (e) { tugSamples = tugSamples || null; }
}

/* ---------- Vérification : liens manuels + badge AIS ---------- */

// Liens de vérification manuelle (gratuits, sans clé, nouvel onglet).
// - VesselFinder : URL de recherche directe VÉRIFIÉE le 2026-11-25
//   (https://www.vesselfinder.com/vessels?name=PORT+NARA renvoie bien la
//   fiche du navire).
// - MarineTraffic : aucun format d'URL de recherche directe n'est publié
//   par MarineTraffic (leur aide dit de chercher dans la barre de la carte
//   en direct) et l'ancien motif /ais/index/search/all?keyword= renvoie
//   404 (vérifié le 2026-11-25). Le lien passe donc par une recherche web
//   restreinte à marinetraffic.com — c'est écrit dans le libellé.
//   Aucun appel à l'API MarineTraffic (payante / entreprise).
function verifyLinksHTML(v) {
  const name = encodeURIComponent(v.name);
  const mtUrl = `https://www.google.com/search?q=site%3Amarinetraffic.com+%22${name}%22`;
  const vfUrl = `https://www.vesselfinder.com/vessels?name=${name}`;
  return `<div class="verify-links">Vérifier : ` +
    `<a href="${mtUrl}" target="_blank" rel="noopener noreferrer" title="Recherche web restreinte à marinetraffic.com : MarineTraffic ne publie pas d'URL de recherche directe">MarineTraffic (recherche) ↗</a>` +
    ` · <a href="${vfUrl}" target="_blank" rel="noopener noreferrer">VesselFinder ↗</a></div>`;
}

// Badge AIS : vert « ✓ Confirmé AIS • il y a X min » quand le navire a été
// vu par AIS, gris « Non confirmé par AIS » sinon. Quand le fichier
// de vérification n'existe pas encore (ou n'a jamais tourné), on n'affiche
// rien : on ne peut pas dire « non confirmé » pour une vérification qui
// n'a jamais eu lieu. Jamais de position ni de vitesse AIS inventée.
function aisBadgeHTML(v) {
  if (!aisVerification) return '';
  const entry = aisVerification.byId.get(v.id);
  if (!entry || !entry.confirmed) {
    return '<span class="ais-badge not-confirmed">Non confirmé par AIS</span>';
  }
  const mins = minutesSince(entry.lastSeenAt);
  const ago = mins === null ? '' : mins < 1 ? ' • à l’instant' : ` • ${freshnessLabel(entry.lastSeenAt)}`;
  const title = entry.lastSeenLabel ? `Dernière observation AIS : ${entry.lastSeenLabel}` : 'Vu par AIS';
  return `<span class="ais-badge confirmed" title="${title}">✓ Confirmé AIS${ago}</span>`;
}

// Détail AIS d'une manœuvre : où le navire est vraiment, et une ETA AIS
// À CÔTÉ de l'estimée e-fiche, jamais à sa place — l'heure de la timeline
// reste celle d'e-fiche. Le robot n'écrit une ETA que si le navire bouge
// vraiment vers le port ; sinon il dit pourquoi il n'y en a pas.
function aisDetailHTML(v) {
  if (!aisVerification) return '';
  const e = aisVerification.byId.get(v.id);
  if (!e || !e.confirmed) return '';
  const parts = [];
  if (typeof e.distanceKm === 'number') {
    parts.push(`à ~${Math.round(e.distanceKm)} km le long du fleuve`);
  }
  if (typeof e.speedKnots === 'number') parts.push(`${String(e.speedKnots).replace('.', ',')} nœuds`);
  if (typeof e.course === 'number') parts.push(`cap ${e.course}°`);
  const ago = freshnessLabel(e.lastSeenAt);
  let html = `<p class="ais-detail">Vu par AIS${ago ? ` ${ago}` : ''}` +
    `${parts.length ? ` — ${parts.join(', ')}` : ''}.`;
  if (e.etaAt) {
    const eta = new Date(e.etaAt);
    if (!Number.isNaN(eta.getTime())) {
      const label =
        eta.toLocaleDateString('fr-CA', {
          weekday: 'short', day: 'numeric', month: 'short', timeZone: 'America/Toronto',
        }) +
        ' • ' +
        // HH:MM comme partout dans l'app, pas « 01 h 24 ».
        eta.toLocaleTimeString('en-GB', {
          hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/Toronto',
        });
      html += `<br><strong>ETA AIS approximative : ${label}</strong> ` +
        `(vitesse du moment tenue jusqu’au port — ignore pilote, ralentissements et mouillage). ` +
        `${arrivalTimeUnknown(v) ? 'Heure d’ordre e-fiche (arrivée à déterminer)' : 'Estimée e-fiche'} : ${formatMovementTime(v.movementTime)}.`;
    }
  } else if (e.etaUnavailableReason) {
    html += `<br>ETA AIS non calculable : ${e.etaUnavailableReason}.`;
  }
  return html + '</p>';
}

function serializeAis() {
  if (!aisVerification) return null;
  return {
    status: aisVerification.status,
    statusReason: aisVerification.statusReason,
    checkedAt: aisVerification.checkedAt,
    checkedLabel: aisVerification.checkedLabel,
    attributions: aisVerification.attributions || [],
    vessels: [...aisVerification.byId.values()],
  };
}

function restoreAis(raw) {
  if (!raw || !Array.isArray(raw.vessels)) return null;
  return {
    status: raw.status || 'unknown',
    statusReason: raw.statusReason || '',
    checkedAt: raw.checkedAt || null,
    checkedLabel: raw.checkedLabel || '',
    attributions: Array.isArray(raw.attributions) ? raw.attributions : [],
    byId: new Map(raw.vessels.map((e) => [e.id, e])),
  };
}

// Lecture de data/ais_verification.json : meilleur effort seulement —
// si le fichier est absent (vérification jamais lancée), l'appli continue
// sans badge AIS au lieu d'échouer.
async function tryFetchAisVerification() {
  try {
    const res = await fetch(AIS_URL, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    aisVerification = restoreAis(data);
    return aisVerification !== null;
  } catch (e) {
    aisVerification = null;
    return false;
  }
}

/* ---------- Heures et jours ---------- */

// L'heure publiée est une heure locale de Trois-Rivières / Bécancour
// (America/Toronto) : on l'interprète dans le fuseau de l'appareil, qui
// est celui de Gordon sur son téléphone.
function parseMovementDate(v) {
  const m = String(v.movementTime || v.orderTime || '').match(DATE_TIME_RE);
  if (!m) return null;
  const [y, mo, d] = m[1].split('-').map(Number);
  const [hh, mm] = m[2].split(':').map(Number);
  const date = new Date(y, mo - 1, d, hh, mm);
  return Number.isNaN(date.getTime()) ? null : date;
}

// Heure de l'ordre seule : c'est elle qui dit jusqu'où e-fiche publie.
// Une arrivée estimée (ordre + transit) peut tomber plus tard sans que
// e-fiche ait rien publié jusque-là.
function parseOrderDate(v) {
  const m = String(v.orderTime || '').match(DATE_TIME_RE);
  if (!m) return null;
  const [y, mo, d] = m[1].split('-').map(Number);
  const [hh, mm] = m[2].split(':').map(Number);
  const date = new Date(y, mo - 1, d, hh, mm);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatMovementTime(str) {
  const m = String(str || '').match(DATE_TIME_RE);
  if (!m) return '—';
  const [y, mo, d] = m[1].split('-').map(Number);
  const [hh, mm] = m[2].split(':').map(Number);
  const date = new Date(y, mo - 1, d, hh, mm);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('fr-CA', { weekday: 'short', day: 'numeric', month: 'short' }) +
    ` • ${m[2]}`;
}

function startOfDay(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

function dayKey(date) {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function dayLabel(date) {
  const today = startOfDay(new Date());
  const tomorrow = new Date(today);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const day = startOfDay(date);
  if (day.getTime() === today.getTime()) return "Aujourd'hui";
  if (day.getTime() === tomorrow.getTime()) return 'Demain';
  return date.toLocaleDateString('fr-CA', { weekday: 'long', day: 'numeric', month: 'long' });
}

// « dans 2 h 15 » avant l'heure, « il y a 30 min » après : la timeline
// montre aussi les manœuvres déjà passées du jour.
function relativeTimeLabel(date) {
  const diffMin = Math.round((date.getTime() - Date.now()) / 60000);
  const abs = Math.abs(diffMin);
  const fmt = (min) => {
    if (min < 60) return `${min} min`;
    const hours = Math.floor(min / 60);
    const mins = min % 60;
    if (hours < 24) return mins ? `${hours} h ${String(mins).padStart(2, '0')}` : `${hours} h`;
    const days = Math.floor(hours / 24);
    const restH = hours % 24;
    return restH ? `${days} j ${restH} h` : `${days} j`;
  };
  if (diffMin >= 0) return `dans ${fmt(abs)}`;
  return `il y a ${fmt(abs)}`;
}

/* --- Détection des changements entre deux versions d'e-fiche ---
 * La comparaison se fait contre la dernière version connue, gardée en
 * localStorage. Au tout premier chargement il n'y a rien à comparer :
 * on ne marque rien « Nouveau ». Une manœuvre disparue n'est signalée
 * que si son heure était encore à venir (sinon elle a simplement eu lieu).
 * On n'invente jamais de raison pour une disparition. */
function loadPrevSnapshot() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PREV_KEY) || 'null');
    return Array.isArray(parsed) ? parsed : null;
  } catch (e) {
    return null;
  }
}

function loadDiff() {
  try {
    const parsed = JSON.parse(localStorage.getItem(DIFF_KEY) || 'null');
    if (parsed && Array.isArray(parsed.newIds) && parsed.timeChanged && Array.isArray(parsed.disappeared)) {
      return parsed;
    }
  } catch (e) { /* diff illisible : on repart de zéro */ }
  return { newIds: [], timeChanged: {}, disappeared: [] };
}

function saveDiff() {
  try {
    localStorage.setItem(DIFF_KEY, JSON.stringify(manoeuvreDiff));
  } catch (e) { /* stockage indisponible */ }
}

function computeManoeuvreDiff(next, prev) {
  if (!prev) return { newIds: [], timeChanged: {}, disappeared: [] };
  const prevById = new Map(prev.map((v) => [v.id, v]));
  const nextIds = new Set(next.map((v) => v.id));
  const newIds = [];
  const timeChanged = {};
  for (const v of next) {
    const old = prevById.get(v.id);
    if (!old) {
      newIds.push(v.id);
    } else if (old.movementTime && v.movementTime && old.movementTime !== v.movementTime) {
      timeChanged[v.id] = old.movementTime;
    }
  }
  const now = Date.now();
  const disappeared = prev
    .filter((v) => {
      if (nextIds.has(v.id)) return false;
      const d = parseMovementDate(v);
      return d && d.getTime() >= now;
    })
    .map((v) => ({
      id: v.id,
      name: v.name,
      movement: v.movement,
      movementTime: v.movementTime,
      orderTime: v.orderTime,
      berthCode: v.berthCode,
      berthDesc: v.berthDesc,
      port: v.port,
      draft: v.draft,
      pilotStatus: v.pilotStatus,
      pilots: v.pilots,
    }));
  return { newIds, timeChanged, disappeared };
}

function applyNewFeed(nextVessels) {
  const prev = loadPrevSnapshot();
  manoeuvreDiff = computeManoeuvreDiff(nextVessels, prev);
  saveDiff();
  try {
    localStorage.setItem(PREV_KEY, JSON.stringify(nextVessels));
  } catch (e) { /* stockage indisponible */ }
}

/* ---------- Timeline du jour ---------- */

// Jours navigables : toujours aujourd'hui, demain et après-demain
// (même vides, pour voir l'horizon), plus chaque jour où e-fiche
// publie une manœuvre (selon le port affiché).
function getAvailableDays() {
  const days = new Map();
  for (let i = 0; i < 3; i++) {
    const d = startOfDay(new Date());
    d.setDate(d.getDate() + i);
    days.set(dayKey(d), d);
  }
  for (const v of vessels) {
    if (commercialOnly && !v.isCommercial) continue;
    if (activePort !== 'ALL' && v.port !== activePort) continue;
    const d = effectiveDate(v);
    if (!d) continue;
    const key = dayKey(d);
    if (!days.has(key)) days.set(key, startOfDay(d));
  }
  return [...days.values()].sort((a, b) => a - b);
}

function clampViewDate() {
  const days = getAvailableDays();
  if (!days.length) return;
  if (viewDate < days[0]) viewDate = days[0];
  if (viewDate > days[days.length - 1]) viewDate = days[days.length - 1];
}

function getDayManoeuvres() {
  const key = dayKey(viewDate);
  return vessels
    .filter((v) => !commercialOnly || v.isCommercial)
    .filter((v) => activePort === 'ALL' || v.port === activePort)
    .map((v) => ({ v, date: effectiveDate(v) }))
    .filter(({ date }) => date && dayKey(date) === key)
    .sort((a, b) => a.date - b.date);
}

// Position verticale d'une heure dans la timeline (00:00 en haut).
function topForDate(date) {
  const minutes = date.getHours() * 60 + date.getMinutes();
  return (minutes / 1440) * TIMELINE_PX;
}

// Quand deux blocs se chevauchent, on les met côte à côte (colonnes).
function layoutBlocks(items) {
  const positioned = items.map(({ v, date }) => ({
    v, date, top: topForDate(date), height: BLOCK_PX, col: 0, cols: 1,
  }));
  // Groupes de chevauchement : un bloc rejoint le groupe si son haut
  // tombe avant la fin du bloc le plus bas du groupe.
  let group = [];
  let groupBottom = -Infinity;
  const flush = (g) => {
    if (!g.length) return;
    const colBottoms = [];
    for (const b of g) {
      let col = colBottoms.findIndex((bottom) => bottom <= b.top + 1);
      if (col === -1) { col = colBottoms.length; colBottoms.push(0); }
      b.col = col;
      colBottoms[col] = b.top + b.height;
    }
    const cols = colBottoms.length;
    for (const b of g) b.cols = cols;
  };
  for (const b of positioned) {
    if (group.length && b.top >= groupBottom) { flush(group); group = []; groupBottom = -Infinity; }
    group.push(b);
    groupBottom = Math.max(groupBottom, b.top + b.height);
  }
  flush(group);
  return positioned;
}


// Statut e-fiche en badge court dans le bloc timeline.
function statusBadgeHTML(v) {
  const st = String(v.pilotStatus || '');
  if (/prospect/i.test(st)) return '<span class="tl-flag prospect">Prospect</span>';
  if (/order confirmed/i.test(st)) return '<span class="tl-flag confirmed">Confirmé</span>';
  if (/dispatched/i.test(st)) return '<span class="tl-flag dispatched">Dispatched</span>';
  if (/sailing/i.test(st)) return '<span class="tl-flag sailing">En route</span>';
  return '';
}

function timelineBlockHTML(b) {
  const { v, date } = b;
  const isArr = v.movement === 'arrival';
  const moveCls = v.movement === 'shift' ? 'shift' : isArr ? 'arrival' : 'departure';
  const flag = manoeuvreDiff.newIds.includes(v.id)
    ? '<span class="tl-flag new">Nouveau</span>'
    : manoeuvreDiff.timeChanged[v.id]
      ? '<span class="tl-flag changed">Heure changée</span>'
      : '';
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const widthPct = 100 / b.cols;
  const leftPct = b.col * widthPct;
  const style = `top:${b.top.toFixed(1)}px;height:${b.height}px;left:calc(${leftPct.toFixed(2)}% + ${b.col * 4}px);width:calc(${widthPct.toFixed(2)}% - ${b.cols > 1 ? 4 : 0}px);`;
  const mine = isMineByPriority(v);
  return `<button type="button" class="tl-block ${moveCls}${mine ? ' mine' : ''}${selectedBlockId === v.id ? ' selected' : ''}" data-block="${v.id}" style="${style}" aria-label="${v.name}, ${movementBadge(v)}${mine ? ', ta manœuvre selon ta priorité' : ''}${getAdjustment(v) ? ', heure ajustée par toi' : ''}${v.prospectCount >= 2 ? `, entré en Prospect ${v.prospectCount} fois` : ''}${v.turn180 === true ? ', 180 degrés à faire' : ''}">
    <span class="tl-block-row1">
      ${mine ? '<span class="tl-mine-star" aria-hidden="true">★</span>' : ''}
      <span class="tl-block-time">${time}</span>
      <span class="tl-block-name">${v.name}</span>
      ${flag}
    </span>
    <span class="tl-block-row2">
      <span class="berth">${v.berthCode}</span>
      ${v.pilotClass && v.pilotClass !== '—' ? `<span class="cls" title="Classe pilote">(${v.pilotClass})</span>` : ''}
      ${statusBadgeHTML(v)}
      ${turnBadgeHTML(v)}
      ${prospectBadgeHTML(v)}
      ${adjustBadgeHTML(v)}
      ${tugBadgeHTML(v)}
      <span class="cd" data-time="${date.getTime()}">${relativeTimeLabel(date)}</span>
      <span class="mv">${!getAdjustment(v) && arrivalTimeUnknown(v) ? `${v.movement === 'shift' ? '↔' : '↓'} Ordre · arrivée à déterminer` : `${isArr ? '↓ Arrivée' : v.movement === 'shift' ? '↔ Déplacement' : '↑ Départ'}${getAdjustment(v) ? ' ajustée' : v.movementTimeEstimated ? ' estimée' : ''}`}</span>
    </span>
  </button>`;
}

function renderTimelineDetail(v, date) {
  const detail = $('tlDetail');
  if (!v) { detail.hidden = true; detail.innerHTML = ''; return; }
  const isArr = v.movement === 'arrival';
  const portCls = v.port === 'BEC' ? 'port-bec' : 'port-trv';
  const moveCls = v.movement === 'shift' ? 'shift' : isArr ? 'arrival' : 'departure';
  const flag = manoeuvreDiff.newIds.includes(v.id)
    ? '<span class="man-flag new">Nouveau</span>'
    : manoeuvreDiff.timeChanged[v.id]
      ? '<span class="man-flag changed">Heure changée</span>'
      : '';
  const oldTime = manoeuvreDiff.timeChanged[v.id];
  detail.innerHTML = `<div class="detail-head">
      <div>
        <div class="detail-name">${v.name}
          <span class="chip ${portCls}">${v.port}</span>
          <span class="chip ${moveCls}">${movementBadge(v)}</span>
          ${flag}
        </div>
        <p class="detail-time"><strong>${getAdjustment(v)
            ? `${formatMovementTime(v.movementTime).split('•')[0].trim()} • ${getAdjustment(v).time}`
            : formatMovementTime(v.movementTime)}</strong>${getAdjustment(v)
            ? ' (ton heure ajustée)'
            : v.movementTimeEstimated ? ' (heure estimée : ordre + transit)'
            : arrivalTimeUnknown(v) ? ` (heure d’ordre${v.origin ? ` à ${v.origin}` : ''} — arrivée à déterminer)` : ''} •
          <span class="detail-countdown" data-time="${date.getTime()}">${relativeTimeLabel(date)}</span></p>
      </div>
      <button type="button" class="detail-close" id="tlDetailClose" aria-label="Fermer le détail">✕</button>
    </div>
    ${oldTime ? `<span class="detail-old-time">Ancienne heure publiée : ${formatMovementTime(oldTime)}</span>` : ''}
    <div class="man-grid">
      <div><span class="lbl">Quai</span><strong>${v.berthCode} • ${v.berthDesc}</strong></div>
      <div><span class="lbl">Heure de l’ordre (e-fiche)</span><strong>${formatMovementTime(v.orderTime)}</strong></div>
      ${v.origin && v.destination ? `<div><span class="lbl">Tronçon</span><strong>${v.origin} → ${v.destination}</strong></div>` : ''}
      <div><span class="lbl">Tirant d’eau</span><strong>${v.draft}</strong></div>
      <div><span class="lbl">Pilotes</span><strong>${pilotLabel(v)}</strong></div>
      <div><span class="lbl">Vitesse</span><strong>${v.speed}</strong></div>
      <div><span class="lbl">Transit</span><strong>${arrivalTimeUnknown(v) ? '— (non publié)' : v.transitDuration}</strong></div>
      <div><span class="lbl">Classe pilote</span><strong>${v.pilotClass}</strong></div>
    </div>
    ${orderOnlyNoteHTML(v)}
    ${turnDetailHTML(v)}
    ${adjustInfoHTML(v)}
    ${adjustControlHTML(v)}
    ${tugDetailHTML(v)}
    ${prospectDetailHTML(v)}
    ${aisDetailHTML(v)}
    <div class="man-verify">${aisBadgeHTML(v)}${verifyLinksHTML(v)}</div>`;
  detail.hidden = false;
  bindAdjustControls(detail);
  bindTugControls(detail);
  $('tlDetailClose').addEventListener('click', () => {
    selectedBlockId = null;
    renderTimeline();
  });
}

function renderTimeline() {
  clampViewDate();
  const days = getAvailableDays();
  const isToday = dayKey(viewDate) === dayKey(new Date());

  // Navigation de jour : flèches limitées aux jours présents dans les données.
  $('tlDayLabel').textContent = dayLabel(viewDate);
  $('tlDaySub').textContent = viewDate.toLocaleDateString('fr-CA', { weekday: 'short', day: 'numeric', month: 'long' });
  $('tlPrevDay').disabled = !days.length || viewDate <= days[0];
  $('tlNextDay').disabled = !days.length || viewDate >= days[days.length - 1];
  $('tlTodayBtn').hidden = isToday;

  const all = getDayManoeuvres();
  const hasShift = all.some(({ v }) => v.movement === 'shift');
  $('tlFilterShift').hidden = !hasShift;
  if (activeTimelineFilter === 'shift' && !hasShift) activeTimelineFilter = 'all';

  const filtered = activeTimelineFilter === 'all'
    ? all
    : all.filter(({ v }) => v.movement === activeTimelineFilter);

  $('tlCount').textContent =
    `${all.length} manœuvre${all.length > 1 ? 's' : ''} ce jour` +
    (filtered.length !== all.length ? ` — ${filtered.length} affichée${filtered.length > 1 ? 's' : ''}` : '');

  // Honnêteté sur l'horizon : jusqu'où e-fiche publie vraiment, et si
  // ça couvre le jour affiché.
  const allCommercial = vessels.filter((v) => !commercialOnly || v.isCommercial)
    .filter((v) => activePort === 'ALL' || v.port === activePort);
  // Jusqu'où e-fiche publie = dernier ORDRE publié, pas la dernière
  // arrivée estimée (ordre + transit), qui tombe plus tard.
  const latestDates = allCommercial.map((v) => parseOrderDate(v)).filter(Boolean).sort((a, b) => a - b);
  const latest = latestDates.length ? latestDates[latestDates.length - 1] : null;
  const horizonEl = $('tlHorizon');
  const warnEl = $('tlHorizonWarn');
  if (!latest) {
    horizonEl.textContent = 'Aucune heure d’ordre publiée par e-fiche pour le moment.';
    warnEl.hidden = true;
  } else {
    const latestLabel = latest.toLocaleDateString('fr-CA', { weekday: 'short', day: 'numeric', month: 'short' }) +
      ` • ${String(latest.getHours()).padStart(2, '0')}:${String(latest.getMinutes()).padStart(2, '0')}`;
    horizonEl.textContent = `Dernier ordre e-fiche publié : ${latestLabel} (heure de Trois-Rivières). Les arrivées estimées peuvent tomber plus tard.`;
    const dayEnd = new Date(viewDate);
    dayEnd.setHours(23, 59, 59, 999);
    warnEl.hidden = latest.getTime() >= dayEnd.getTime();
    if (!warnEl.hidden) {
      warnEl.textContent =
        `⚠️ L’e-fiche ne publie que jusqu’au ${latestLabel} : d’autres manœuvres pour ce jour ` +
        'pourraient ne pas encore être publiées.';
    }
  }

  // État de la vérification AIS (une seule ligne, pas une par carte).
  const aisLine = $('aisStatusLine');
  if (!aisVerification) {
    aisLine.textContent = '';
    aisLine.hidden = true;
  } else if (aisVerification.status === 'ok') {
    aisLine.textContent =
      `Vérification AIS : ${aisVerification.checkedLabel || 'récente'} — ` +
      'les badges « Confirmé AIS » viennent du trafic AIS réel.' +
      // Attribution exigée par les sources (AISHub, Open Waters…),
      // telle que le robot l'a reçue de l'API.
      (aisVerification.attributions?.length
        ? ` Données AIS : ${aisVerification.attributions.join(' · ')}.`
        : '');
    aisLine.hidden = false;
  } else if (aisVerification.status === 'not_configured') {
    aisLine.textContent =
      'Vérification AIS non configurée. Les liens de vérification ci-dessous fonctionnent déjà.';
    aisLine.hidden = false;
  } else {
    aisLine.textContent = `Vérification AIS indisponible : ${aisVerification.statusReason || 'raison inconnue'}`;
    aisLine.hidden = false;
  }

  // Navires sans heure publiée : impossibles à placer dans la timeline.
  const noTimeCount = vessels.filter(
    (v) => (!commercialOnly || v.isCommercial) && (activePort === 'ALL' || v.port === activePort) && !parseMovementDate(v)
  ).length;
  $('tlNoTime').textContent = noTimeCount
    ? `${noTimeCount} navire${noTimeCount > 1 ? 's' : ''} dans e-fiche sans heure publiée — ${noTimeCount > 1 ? 'ils' : 'il'} ne ${noTimeCount > 1 ? 'peuvent' : 'peut'} pas être placé${noTimeCount > 1 ? 's' : ''} dans la timeline.`
    : '';

  // Grille des heures (00:00 – 23:00), une seule fois par rendu.
  const track = $('tlTrack');
  track.querySelectorAll('.tl-hour').forEach((el) => el.remove());
  const hoursFrag = document.createDocumentFragment();
  for (let h = 0; h < 24; h++) {
    const row = document.createElement('div');
    row.className = 'tl-hour';
    row.innerHTML = `<span class="tl-h-label">${String(h).padStart(2, '0')}:00</span>`;
    hoursFrag.appendChild(row);
  }
  track.insertBefore(hoursFrag, $('tlNowLine'));

  // Blocs de manœuvres.
  const blocksEl = $('tlBlocks');
  const positioned = layoutBlocks(filtered);
  blocksEl.innerHTML = positioned.map(timelineBlockHTML).join('');
  blocksEl.querySelectorAll('.tl-block').forEach((btn) => {
    const foundBlock = filtered.find(({ v }) => v.id === btn.dataset.block);
    if (foundBlock) bindLongPress(btn, foundBlock.v);
    btn.addEventListener('click', () => {
      // Le clic qui suit un appui long ne doit pas ouvrir le détail.
      if (Date.now() < suppressNextBlockClick) return;
      const id = btn.dataset.block;
      const found = filtered.find(({ v }) => v.id === id);
      if (!found) return;
      selectedBlockId = selectedBlockId === id ? null : id;
      renderTimeline();
      if (selectedBlockId) {
        $('tlDetail').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });
  });

  // Ligne « maintenant » (seulement sur le jour courant).
  updateNowLine();

  // Détail de la manœuvre sélectionnée (conservé entre les rendus).
  const selected = selectedBlockId
    ? filtered.find(({ v }) => v.id === selectedBlockId)
    : null;
  if (selected) renderTimelineDetail(selected.v, selected.date);
  else if (selectedBlockId) { selectedBlockId = null; renderTimelineDetail(null); }
  else renderTimelineDetail(null);

  // État vide : le jour n'a aucune manœuvre publiée.
  $('tlEmpty').hidden = filtered.length > 0;
  $('tlBody').style.display = filtered.length ? '' : 'none';

  // Manœuvres disparues de l'e-fiche (heure encore à venir).
  const goneEl = $('tlGone');
  const gone = manoeuvreDiff.disappeared
    .map((v) => ({ v, date: effectiveDate(v) }))
    .filter(({ date }) => date && date.getTime() >= Date.now());
  if (!gone.length) {
    goneEl.hidden = true;
    goneEl.innerHTML = '';
  } else {
    goneEl.hidden = false;
    goneEl.innerHTML =
      '<h3>Disparues de l’e-fiche</h3>' +
      '<p>Ces manœuvres étaient dans la dernière version d’e-fiche et n’y sont plus. ' +
      'Aucune raison connue — vérifie auprès du dispatch ou sur e-fiche direct.</p>' +
      '<ul>' +
      gone.map(({ v, date }) =>
        `<li><strong>${v.name}</strong> — ${movementBadge(v)} • ${v.berthCode} • ${formatMovementTime(v.movementTime)}</li>`
      ).join('') +
      '</ul>';
  }
}

function updateNowLine() {
  const nowLine = $('tlNowLine');
  const isToday = dayKey(viewDate) === dayKey(new Date());
  if (!isToday) { nowLine.hidden = true; return; }
  const now = new Date();
  nowLine.style.top = `${topForDate(now).toFixed(1)}px`;
  $('tlNowLabel').textContent =
    `maintenant ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  nowLine.hidden = false;
}

// Rafraîchit la ligne « maintenant » et les comptes à rebours sans
// reconstruire toute la timeline (toutes les 60 s).
function updateTimelineLive() {
  updateNowLine();
  document.querySelectorAll('[data-time]').forEach((el) => {
    const date = new Date(Number(el.dataset.time));
    if (!Number.isNaN(date.getTime())) el.textContent = relativeTimeLabel(date);
  });
}

/* ---------- Fraîcheur des données ---------- */

function minutesSince(iso) {
  if (!iso) return null;
  const diff = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(diff) || diff < 0) return null;
  return Math.floor(diff / 60000);
}

function freshnessLabel(iso) {
  const min = minutesSince(iso);
  if (min === null) return '';
  if (min < 1) return 'à l’instant';
  if (min < 60) return `il y a ${min} min`;
  const hours = Math.floor(min / 60);
  return `il y a ${hours} h${min % 60 ? ` ${min % 60} min` : ''}`;
}

function updateFreshness() {
  const freshEl = $('freshLabel');
  const staleEl = $('staleBanner');
  const dot = $('liveDot');
  const min = minutesSince(feedMeta.updatedAt);
  freshEl.textContent = feedMeta.updatedLabel || '';
  if (min !== null) freshEl.textContent += ` • ${freshnessLabel(feedMeta.updatedAt)}`;
  const stale = min !== null && min > STALE_MINUTES;
  staleEl.classList.toggle('visible', stale);
  dot.classList.toggle('stale', stale);
  if (stale) {
    $('staleText').textContent =
      `Données de plus d’une heure — dernière mise à jour ${feedMeta.updatedLabel || 'inconnue'}. ` +
      'Le robot met à jour toutes les 15 minutes ; vérifie e-fiche direct si le problème persiste.';
  }
  $('footerUpdatedAt').textContent = feedMeta.updatedAt
    ? new Date(feedMeta.updatedAt).toLocaleString('fr-CA', { timeZone: 'America/Toronto' })
    : 'inconnue';
}

/* ---------- Chargement du flux ---------- */

function saveCache() {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ vessels, meta: feedMeta, ais: serializeAis(), tugConfig, tugSamples }));
  } catch (e) { /* stockage indisponible : on continue sans cache */ }
}

function loadCache() {
  try {
    const parsed = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (parsed && Array.isArray(parsed.vessels) && parsed.vessels.length) {
      aisVerification = restoreAis(parsed.ais);
      if (parsed.tugConfig) tugConfig = parsed.tugConfig;
      if (parsed.tugSamples) tugSamples = parsed.tugSamples;
      return { vessels: parsed.vessels.map(normalizeVessel), meta: parsed.meta || {} };
    }
  } catch (e) { /* cache illisible : on l'ignore */ }
  return null;
}

async function tryFetchAutoFeed(silent) {
  try {
    const res = await fetch(FEED_URL, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data.vessels) || !data.vessels.length) throw new Error('flux vide');
    vessels = data.vessels.map(normalizeVessel);
    feedMeta = {
      updatedAt: data.updatedAt || null,
      updatedLabel: data.updatedLabel || '',
      source: data.source || 'e-fiche — Pilotage Saint-Laurent (APL)',
      offline: false,
      horizon: data.horizon || null,
    };
    applyNewFeed(vessels);
    await tryFetchAisVerification();
    await tryFetchTugData();
    $('offlineNote').classList.remove('visible');
    saveCache();
    updateFreshness();
    renderAll();
    if (!silent) showToast('Flux automatique synchronisé ✓');
    return true;
  } catch (e) {
    // Repli : dernières données connues, avec leur date — jamais de vide.
    const cached = loadCache();
    if (cached) {
      vessels = cached.vessels;
      feedMeta = { ...cached.meta, offline: true };
      manoeuvreDiff = loadDiff();
      $('offlineNote').classList.add('visible');
      $('offlineNoteText').textContent =
        `Hors-ligne : dernières données connues du ${feedMeta.updatedLabel || 'cache'}. ` +
        'Elles seront remplacées dès que le réseau revient.';
      updateFreshness();
      renderAll();
    }
    return false;
  }
}

/* ---------- Rendu ---------- */

function getFilteredVessels(portOverride) {
  const target = portOverride !== undefined ? portOverride : activePort;
  return vessels.filter((v) => {
    if (commercialOnly && !v.isCommercial) return false;
    if (target !== 'ALL' && v.port !== target) return false;
    if (activeFilter !== 'all' && v.movement !== activeFilter) return false;
    if (searchQuery) {
      const hay = `${v.name} ${v.berthCode} ${v.berthDesc} ${v.pilotClass}`.toUpperCase();
      if (!hay.includes(searchQuery.toUpperCase())) return false;
    }
    return true;
  });
}

function sortedVessels(list) {
  const key = (v) => {
    const d = effectiveDate(v);
    return d ? d.getTime() : Number.MAX_SAFE_INTEGER;
  };
  return [...list].sort((a, b) => key(a) - key(b));
}

function showToast(msg) {
  const banner = $('toastBanner');
  $('toastMessage').textContent = msg;
  banner.classList.add('visible');
  setTimeout(() => banner.classList.remove('visible'), 2800);
}

function renderVessels() {
  const visibleAll = vessels.filter((v) => !commercialOnly || v.isCommercial);
  $('countPortAll').textContent = visibleAll.length;
  $('countPortTrv').textContent = visibleAll.filter((v) => v.port === 'TRV').length;
  $('countPortBec').textContent = visibleAll.filter((v) => v.port === 'BEC').length;
  $('excludedCountLabel').textContent = `${vessels.filter((v) => !v.isCommercial).length} remorqueurs/taxis masqués`;

  const list = sortedVessels(getFilteredVessels());
  const container = $('vesselListContainer');
  if (!list.length) {
    container.innerHTML =
      '<div class="glass empty-state">Aucun navire commercial ne correspond à ce filtre.</div>';
    return;
  }
  container.innerHTML = list
    .map((v) => {
      const isArr = v.movement === 'arrival';
      const portCls = v.port === 'BEC' ? 'port-bec' : 'port-trv';
      const moveCls = v.movement === 'shift' ? 'shift' : isArr ? 'arrival' : 'departure';
      return `<article class="glass vessel-card">
        <div class="vessel-head">
          <div>
            <div class="vessel-name-row">
              <span class="vessel-name">${v.name}</span>
              <span class="chip ${portCls}">${v.port}</span>
              ${v.pilotClass !== '—' ? `<span class="chip class">Classe ${v.pilotClass}</span>` : ''}
              <span class="chip ${moveCls}">${movementBadge(v)}</span>
              ${adjustBadgeHTML(v)}
              ${tugBadgeHTML(v)}
            </div>
            <p class="vessel-sub">${v.berthDesc}${v.transitDuration !== '—' ? ` • Transit ${v.transitDuration}` : ''}${arrivalTimeUnknown(v) ? ` • Transit non publié — heure d’ordre${v.origin ? ` à ${v.origin}` : ''}, arrivée à déterminer` : ''}${getAdjustment(v) ? ` • e-fiche : ${formatMovementTime(v.movementTime)}` : ''}</p>
          </div>
        </div>
        <div class="vessel-grid">
          <div><span class="lbl">Quai</span><strong>${v.berthCode}</strong></div>
          <div><span class="lbl">Tirant / Vit.</span><strong>${v.draft} • ${v.speed}</strong></div>
          <div><span class="lbl">Pilotes</span><strong>${pilotLabel(v)}</strong></div>
        </div>
        ${adjustInfoHTML(v)}
        ${adjustControlHTML(v)}
        ${tugDetailHTML(v)}
        <div class="vessel-verify">${aisBadgeHTML(v)}${verifyLinksHTML(v)}</div>
      </article>`;
    })
    .join('');
  bindAdjustControls(container);
  bindTugControls(container);
}

function renderAll() {
  renderPriorityCard();
  renderShareCard();
  renderTimeline();
  renderVessels();
}

/* ---------- Import collé depuis e-fiche (même nettoyage que le robot) ---------- */

function parsePastedLine(line) {
  const berthMatch = line.match(/\b(TRV\d+|BEC\d+)\b/i);
  if (!berthMatch) return null;
  const berthCode = berthMatch[1].toUpperCase();
  if (['TUG', 'REMORQUEUR', 'TAXI', 'PILOT', 'BARGE', 'GCC', 'CCGS'].some((k) => line.toUpperCase().includes(k))) {
    return null;
  }
  const firstCell = line.split(/\t|\s{2,}/)[0].trim();
  const name = cleanName(firstCell);
  if (!name) return null;
  const pilotClass = ((firstCell.match(CLASS_RE) || [])[1] || '').toUpperCase() || '—';
  const pilotsMatch = line.match(PILOTS_RE);
  const timeMatch = line.match(DATE_TIME_RE);
  const draftMatch = line.match(/(\d{1,2}[.,]\d{1,2})\s*m\b/);
  const speedMatch = line.match(/(\d{1,2}[.,]\d{1,2})\s*(?:NDS|NŒUDS?|NOEUDS?|KN)\b/i);
  const durationMatch = line.match(DURATION_RE);
  let movement = 'arrival';
  if (/d[eé]placement|shift|changement de poste|mouvement interne/i.test(line)) movement = 'shift';
  else if (/d[eé]part|departure|sailing/i.test(line)) movement = 'departure';
  else if (/arriv[eé]e|arrival/i.test(line)) movement = 'arrival';
  return normalizeVessel({
    id: `paste-${berthCode.toLowerCase()}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    port: berthCode.startsWith('BEC') ? 'BEC' : 'TRV',
    name,
    pilotClass,
    pilotStatus: '—',
    pilots: pilotsMatch ? Number.parseInt(pilotsMatch[1], 10) : null,
    isCommercial: true,
    movement,
    draft: draftMatch ? `${Number.parseFloat(draftMatch[1].replace(',', '.'))} m` : '—',
    speed: speedMatch ? `${Number.parseFloat(speedMatch[1].replace(',', '.'))} nds` : '—',
    speedKnots: speedMatch ? Number.parseFloat(speedMatch[1].replace(',', '.')) : null,
    transitDuration: durationMatch ? `${durationMatch[1]}h ${durationMatch[2].padStart(2, '0')}m` : '—',
    orderTime: timeMatch ? `${timeMatch[1]} ${timeMatch[2]}` : 'En cours',
    origin: null,
    waypoint: null,
    berthCode,
    berthDesc: berthCode.startsWith('BEC') ? 'Port de Bécancour' : 'Port de Trois-Rivières',
  });
}

/* ---------- Démarrage ---------- */

document.addEventListener('DOMContentLoaded', () => {
  try {
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      // updateViaCache 'none' : le navigateur revérifie sw.js sur le
      // réseau au lieu de son cache HTTP, pour prendre une nouvelle
      // version tout de suite (leçon du 2026-12-11).
      navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).catch(() => {});
    }
  } catch (e) { /* PWA facultative */ }

  let deferredPrompt = null;
  const pwaBtn = $('btnNativePwaInstall');
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    pwaBtn.classList.add('visible');
  });
  pwaBtn.addEventListener('click', async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    pwaBtn.classList.remove('visible');
  });

  // Onglets de port.
  document.querySelectorAll('.port-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      activePort = tab.dataset.port;
      document.querySelectorAll('.port-tab').forEach((t) => t.classList.toggle('active', t === tab));
      $('headerPortCodeLabel').textContent = activePort === 'ALL' ? 'TRV + BEC' : activePort;
      selectedBlockId = null;
      renderAll();
    });
  });

  // Onglets principaux : Timeline / Navires.
  document.querySelectorAll('.main-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      activeView = tab.dataset.view;
      document.querySelectorAll('.main-tab').forEach((t) => t.classList.toggle('active', t === tab));
      $('timelineView').hidden = activeView !== 'timeline';
      $('naviresView').hidden = activeView !== 'navires';
      if (activeView === 'timeline') renderTimeline();
      else renderVessels();
    });
  });

  // Navigation de jour de la timeline.
  $('tlPrevDay').addEventListener('click', () => {
    const days = getAvailableDays();
    const prev = [...days].reverse().find((d) => d < viewDate);
    if (prev) { viewDate = prev; selectedBlockId = null; renderTimeline(); }
  });
  $('tlNextDay').addEventListener('click', () => {
    const days = getAvailableDays();
    const next = days.find((d) => d > viewDate);
    if (next) { viewDate = next; selectedBlockId = null; renderTimeline(); }
  });
  $('tlTodayBtn').addEventListener('click', () => {
    viewDate = startOfDay(new Date());
    selectedBlockId = null;
    renderTimeline();
  });

  // Filtres de la timeline.
  document.querySelectorAll('[data-tfilter]').forEach((pill) => {
    pill.addEventListener('click', () => {
      activeTimelineFilter = pill.dataset.tfilter;
      document.querySelectorAll('[data-tfilter]').forEach((p) => p.classList.toggle('active', p === pill));
      selectedBlockId = null;
      renderTimeline();
    });
  });

  // Filtres de la vue Navires.
  document.querySelectorAll('.filter-pill[data-filter]').forEach((pill) => {
    pill.addEventListener('click', () => {
      activeFilter = pill.dataset.filter;
      document.querySelectorAll('.filter-pill[data-filter]').forEach((p) => p.classList.toggle('active', p === pill));
      renderVessels();
    });
  });

  $('toggleCommercialOnly').addEventListener('click', () => {
    commercialOnly = !commercialOnly;
    $('toggleCommercialOnly').classList.toggle('off', !commercialOnly);
    $('commercialBadgeState').textContent = commercialOnly ? 'ACTIF' : 'TOUS';
    selectedBlockId = null;
    renderAll();
  });

  $('searchInput').addEventListener('input', (e) => {
    searchQuery = e.target.value.trim();
    renderVessels();
  });

  // Priorité du quart : re-taper la même la retire (pas déclarée).
  document.querySelectorAll('[data-priority]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = Number(btn.dataset.priority);
      setPriority(loadPriority() === p ? 0 : p);
      renderAll();
    });
  });

  // Partage des étiquettes tugs + ajustements à Maurice.
  const shareBtn = $('btnShareLabels');
  if (shareBtn) shareBtn.addEventListener('click', shareLabels);

  const importModal = $('importModal');
  const openImport = () => importModal.classList.add('open');
  $('btnOpenImportModal').addEventListener('click', openImport);
  $('dockBtnPaste').addEventListener('click', openImport);
  $('btnCloseImportModal').addEventListener('click', () => importModal.classList.remove('open'));

  $('btnApplyPaste').addEventListener('click', () => {
    const raw = $('pasteInput').value.trim();
    if (!raw) return;
    const parsed = raw
      .split(/\n+/)
      .map((line) => parsePastedLine(line))
      .filter(Boolean);
    if (parsed.length) {
      vessels = parsed;
      feedMeta = { updatedAt: new Date().toISOString(), updatedLabel: 'Import manuel', source: 'Importé depuis e-fiche — non vérifié par le robot', offline: false, horizon: null };
      applyNewFeed(vessels);
      saveCache();
      updateFreshness();
      renderAll();
      showToast(`${parsed.length} navires commerciaux mis à jour ✓`);
    } else {
      showToast('Aucun navire commercial TRV/BEC détecté dans le texte');
    }
    importModal.classList.remove('open');
  });

  $('btnResetSeed').addEventListener('click', () => {
    try {
      localStorage.removeItem(CACHE_KEY);
      localStorage.removeItem(PREV_KEY);
      localStorage.removeItem(DIFF_KEY);
      manoeuvreDiff = { newIds: [], timeChanged: {}, disappeared: [] };
    } catch (e) { /* ignore */ }
    importModal.classList.remove('open');
    tryFetchAutoFeed(false).then((ok) => {
      if (!ok) showToast('Flux indisponible, réessaie plus tard');
    });
  });

  const installModal = $('installModal');
  $('btnOpenInstallModal').addEventListener('click', () => installModal.classList.add('open'));
  $('btnCloseInstallModal').addEventListener('click', () => installModal.classList.remove('open'));

  $('dockBtnRefresh').addEventListener('click', async () => {
    const icon = $('refreshSpinnerIcon');
    icon.classList.add('spin');
    const ok = await tryFetchAutoFeed(false);
    setTimeout(() => {
      icon.classList.remove('spin');
      if (!ok) showToast('Actualisé à partir des dernières données connues ✓');
    }, 500);
  });

  renderAll();
  tryFetchAutoFeed(true);
  setInterval(() => tryFetchAutoFeed(true), REFRESH_MS);
  setInterval(updateFreshness, 60_000);
  setInterval(updateTimelineLive, 60_000);
});
