// Scrape e-fiche — Pilotage Saint-Laurent (TRV & BEC).
//
// Structure vérifiée en direct le 2026-12-11 (Tidalis PortControl) :
//   - 9 colonnes : Navire | Tirant d'eau | Heure de l'ordre | Pilotes |
//     Vitesse | Temps de transit | Point de passage | Destination finale |
//     Tug / Barge Info. Il n'y a NI colonne statut, NI colonne
//     origine/destination.
//   - Le statut et le nombre de pilotes sont dans la cellule Navire,
//     avec le nom et des codes entre parenthèses.
//   - La cellule « Heure de l'ordre » contient « YYYY-MM-DD HH:MM » puis
//     la route du tronçon, « ORIGINE - DESTINATION » en codes nus
//     (ex. QBCSTN - BEC5, TRV17 - QBCSTN). C'est CETTE route, et elle
//     seule, qui décide si le tronçon touche un quai TRV/BEC et s'il
//     s'agit d'une arrivée, d'un départ ou d'un déplacement.
//     « Destination finale » est identique sur tous les tronçons d'un
//     voyage : s'en servir pour classer était le bug qui produisait de
//     faux départs. On la garde seulement comme métadonnée. De même,
//     « Point de passage » n'est pas l'origine et ne sert jamais de route.
//   - La grille est virtualisée : seulement ~12-14 lignes sont dans le
//     DOM à la fois et le défilement REMPLACE les lignes. Lire le DOM une
//     seule fois après avoir défilé jusqu'en bas ne donne donc que le
//     dernier écran. Ici, on défile par pas plus petits qu'un écran et on
//     récolte les lignes après CHAQUE pas, en dédupliquant.
//   - Le pied de page annonce « Affichage N entrées ... » ; au chargement
//     il affiche d'abord 0, donc on attend un compte non nul. Ce compte
//     sert aussi de garde-fou de complétude (voir MIN_HARVEST_RATIO).
//
// Heures : l'heure de l'ordre est locale (America/Toronto) et n'est
// jamais convertie ni décalée. Pour une arrivée avec un temps de transit
// publié, movementTime = heure de l'ordre + transit, avec
// movementTimeEstimated: true — c'est l'heure estimée de manœuvre que la
// timeline doit montrer, et l'interface l'étiquette « estimée ».
// Sans transit, ou pour un départ/déplacement, movementTime est l'heure
// de l'ordre et movementTimeEstimated vaut false. Pour une arrivée ou un
// déplacement SANS transit publié, movementTimeOrderOnly vaut true :
// l'heure montrée est l'heure de l'ordre à l'origine du tronçon, pas
// l'arrivée au quai (à déterminer) — l'interface l'étiquette « Ordre
// HH:MM · arrivée à déterminer » (cas GINGA ENDURANCE, 2026-12-12).
// L'addition se fait en
// heure murale, sans fuseau : le seul cas limite est la nuit d'un
// changement d'heure, où une arrivée estimée peut être décalée d'une
// heure par rapport à l'écoulement réel.
//
// Prudence : retry, navigateur fermé dans un finally, et
// data/vessels.json n'est jamais écrasé par une récolte manifestement
// incomplète ou par zéro manœuvre. Il n'y a volontairement PLUS de
// garde-fou « chute de 75 % par rapport au fichier précédent » sur le
// nombre de manœuvres à quai : ce nombre est petit et varie vraiment
// d'un jour à l'autre (une journée calme peut légitimement passer de 12
// à 2 manœuvres), donc ce seuil bloquait de vraies données. Le vrai
// contrôle de qualité est la complétude de la grille entière, comparée
// au compte annoncé par e-fiche, avant le filtrage TRV/BEC.
//
// Usage : node scripts/scripts/scrape_efiche.mjs
// Sorties : data/vessels.json + data/prospect_history.json (suivi des
// entrées en Prospect) + data/echantillons.json (échantillonnage pour
// la logique 1 ou 2 tugs, voir plus bas) + data/orientations.json
// (sens d'arrivée au quai, pour déduire le 180° au départ).
//
// Les fonctions de parsing sont exportées et Playwright n'est importé que
// dans main() : un test de parsing isolé peut donc importer ce fichier
// sans navigateur et sans réseau.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EFICHE_URL = 'https://efiche.live.pilotagestlaurent.gc.ca/';
const OUT_FILE = path.join('data', 'vessels.json');
const PROSPECT_HISTORY_FILE = path.join('data', 'prospect_history.json');
const SAMPLES_FILE = path.join('data', 'echantillons.json');
const ORIENTATIONS_FILE = path.join('data', 'orientations.json');
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 10_000;

// Seuil de complétude : lignes de données récoltées / entrées annoncées
// au pied de page. 85 % laisse de la place aux en-têtes de groupe de
// secteur (qui ne sont pas des lignes de données et dont on ne sait pas
// s'ils sont inclus dans le compte annoncé) et à une entrée qui
// apparaîtrait ou disparaîtrait pendant la lecture, tout en attrapant
// les vrais échecs : défilement bloqué, conteneur mal identifié ou
// grille lue à moitié donneraient un ratio très inférieur. Un échec ici
// relance une tentative, puis fait échouer le robot sans écraser le JSON.
const MIN_HARVEST_RATIO = 0.85;

// Marqueurs de navires non commerciaux, cherchés dans le NOM seulement :
// la colonne « Tug / Barge Info » d'un navire commercial peut très bien
// mentionner un remorqueur, il ne faut surtout pas filtrer là-dessus.
const NON_COMM = ['TUG', 'REMORQUEUR', 'TAXI', 'PILOT', 'GCC', 'CCGS'];

const STATUS_RE =
  /(SAILING|DISPATCHED|ORDER CONFIRMED|ORDER CONFIRME|PROSPECT|ANCHORED|ANCRÉ|ANCRE|ARRIVED|ARRIVÉ|DEPARTED|EN TRANSIT)\s*(\([^)]*\))?/i;
const CLASS_RE = /\(([ABC]\d?)\)/i;
const PILOTS_RE = /(\d+)\s*(?:PLT|PILOTE|PILOT)\b/i;
const DURATION_RE = /(\d{1,2})\s*h\s*(\d{1,2})\s*m/i;
const DATE_TIME_RE = /(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})/;
// Un quai, pas une station : TRV17 et BEC5 oui, TRVSTN et QBCSTN non.
const BERTH_CODE_RE = /^(TRV|BEC)(\d+|Q)$/; // BECQ/TRVQ = quai à confirmer
// Route du tronçon en codes nus : « QBCSTN - BEC5 », « QBC52 - TRVSTN ».
const ROUTE_RE = /\b([A-Z]{2,}[A-Z0-9]*)\s*-\s*([A-Z]{2,}[A-Z0-9]*)\b/;

function normaliseHeader(text) {
  return (text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Associe chaque colonne à un rôle, d'après son en-tête exact d'abord.
// Un en-tête = un seul rôle (le premier qui correspond), et les motifs
// sont ordonnés du plus précis au plus général : « Pilotes » ne doit pas
// être pris pour un statut, ni « Destination finale » pour une route.
export function mapColumns(headers) {
  const map = {};
  const exact = {
    navire: 'name',
    'tirant d eau': 'draft',
    'heure de l ordre': 'order',
    pilotes: 'pilotsColumn',
    vitesse: 'speed',
    'temps de transit': 'transit',
    'point de passage': 'waypoint',
    'destination finale': 'finalDestination',
    'tug barge info': 'tugBarge',
  };
  const matchers = [
    ['finalDestination', /destination finale|final destination/],
    ['waypoint', /point de passage|waypoint/],
    ['tugBarge', /tug|barge/],
    ['transit', /transit/],
    ['draft', /tirant|draft/],
    ['order', /heure de l ordre|order time/],
    ['pilotsColumn', /^pilotes?$|^pilots?$/],
    ['speed', /vitesse|speed/],
    ['name', /navire|vessel|ship/],
  ];
  headers.forEach((header, index) => {
    const h = normaliseHeader(header);
    if (!h) return;
    if (exact[h] && !(exact[h] in map)) {
      map[exact[h]] = index;
      return;
    }
    for (const [role, re] of matchers) {
      if (re.test(h)) {
        if (!(role in map)) map[role] = index;
        break;
      }
    }
  });
  return map;
}

function slugify(text) {
  return (text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

// « XIN YAO HUA * (FG) (L) (A) Prospect : 1 plt » -> « XIN YAO HUA ».
// On coupe au statut, puis on retire codes entre parenthèses et ponctuation
// parasite. Aucune heuristique sur la dernière lettre : un vrai nom peut
// se terminer par une lettre ou un chiffre isolé.
export function cleanName(raw) {
  let name = (raw || '').replace(/\s+/g, ' ').trim();
  const status = name.match(STATUS_RE);
  if (status) name = name.slice(0, status.index);
  name = name.replace(/:\s*\d+\s*(?:PLT|PILOTE|PILOT)\b.*$/i, ' ');
  name = name.replace(/\([^)]*\)/g, ' ');
  name = name.replace(/[^A-Z0-9 '\-À-ÿ]/gi, ' ');
  return name.replace(/\s+/g, ' ').trim().toUpperCase();
}

export function extractStatus(raw) {
  const m = (raw || '').match(STATUS_RE);
  return m ? m[0].replace(/\s+/g, ' ').trim() : null;
}

// Nombre nu de colonne : « 7 », « 9.33 », « 13.5 », parfois vide.
// Strict (toute la cellule), pour ne jamais ramasser un nombre parasite.
function parseBareNumber(cell) {
  const m = (cell || '').trim().match(/^(\d{1,2}(?:[.,]\d{1,3})?)\s*(?:m|nds|nœuds?|noeuds?|kn)?$/i);
  return m ? Number.parseFloat(m[1].replace(',', '.')) : null;
}

export function parseTransit(cell) {
  const m = (cell || '').match(DURATION_RE);
  if (!m) return null;
  const hours = Number.parseInt(m[1], 10);
  const minutes = Number.parseInt(m[2], 10);
  return {
    label: `${hours}h ${String(minutes).padStart(2, '0')}m`,
    minutes: hours * 60 + minutes,
  };
}

// Cellule « Heure de l'ordre » : « 2026-12-12 06:00 QBCSTN - BEC5 »
// (souvent sur deux lignes). La route est cherchée APRÈS la date, pour que
// les traits d'union de la date ne puissent pas être pris pour la route.
export function parseOrderCell(cell) {
  const text = (cell || '').replace(/\s+/g, ' ').trim();
  const time = text.match(DATE_TIME_RE);
  const rest = time ? text.slice(time.index + time[0].length) : text;
  const route = rest.match(ROUTE_RE);
  return {
    orderTime: time ? `${time[1]} ${time[2]}` : null,
    origin: route ? route[1].toUpperCase() : null,
    destination: route ? route[2].toUpperCase() : null,
  };
}

// Arithmétique en heure murale : on passe par UTC uniquement comme
// calculatrice de calendrier, sans jamais convertir l'heure locale.
export function parseWallTime(str) {
  const m = (str || '').match(DATE_TIME_RE);
  if (!m) return null;
  const [y, mo, d] = m[1].split('-').map(Number);
  const [hh, mm] = m[2].split(':').map(Number);
  return new Date(Date.UTC(y, mo - 1, d, hh, mm));
}

export function formatWallTime(date) {
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}-${p(date.getUTCMonth() + 1)}-${p(date.getUTCDate())} ` +
    `${p(date.getUTCHours())}:${p(date.getUTCMinutes())}`
  );
}

function addMinutesWall(str, minutes) {
  const date = parseWallTime(str);
  if (!date) return null;
  return formatWallTime(new Date(date.getTime() + minutes * 60_000));
}

// Une ligne de la grille -> une manœuvre à quai, ou un rejet motivé.
// Chaque tronçon est gardé séparément : un même navire peut produire une
// arrivée et, plus tard, un départ.
export function parseRow(cells, columnMap) {
  const get = (role) => (role in columnMap ? cells[columnMap[role]] || '' : '');
  const nameCell = get('name');
  const name = cleanName(nameCell);
  if (!name) return { vessel: null, reason: 'no-name' };

  const { orderTime, origin, destination } = parseOrderCell(get('order'));
  if (!origin || !destination) return { vessel: null, reason: 'no-route' };

  const originIsBerth = BERTH_CODE_RE.test(origin);
  const destinationIsBerth = BERTH_CODE_RE.test(destination);
  // Seuls les tronçons qui touchent un quai TRV\d+ / BEC\d+ comptent.
  // LESSTN - QBCSTN, QBCSTN - LESSTN, QBC52 - TRVSTN : dehors, même si
  // leur « Destination finale » nomme un quai TRV/BEC.
  if (!originIsBerth && !destinationIsBerth) return { vessel: null, reason: 'no-berth-leg' };

  if (NON_COMM.some((keyword) => new RegExp(`\\b${keyword}\\b`).test(name))) {
    return { vessel: null, reason: 'non-commercial' };
  }

  const movement =
    originIsBerth && destinationIsBerth ? 'shift' : destinationIsBerth ? 'arrival' : 'departure';
  // Quai affiché : celui de la manœuvre — destination pour une arrivée ou
  // un déplacement, origine pour un départ.
  const berthCode = movement === 'departure' ? origin : destination;
  const isBec = berthCode.startsWith('BEC');

  const classMatch = nameCell.match(CLASS_RE);
  const pilotsMatch = nameCell.match(PILOTS_RE);
  const pilotsColumn = (get('pilotsColumn') || '').trim();
  const pilots = pilotsMatch
    ? Number.parseInt(pilotsMatch[1], 10)
    : /^\d+$/.test(pilotsColumn)
      ? Number.parseInt(pilotsColumn, 10)
      : null;

  const draftValue = parseBareNumber(get('draft'));
  const speedValue = parseBareNumber(get('speed'));
  // Vitesse 0 dans e-fiche = inconnue, pas un navire à l'arrêt mesuré.
  const speedKnots = speedValue && speedValue > 0 ? speedValue : null;
  const transit = parseTransit(get('transit'));

  let movementTime = orderTime;
  let movementTimeEstimated = false;
  if (movement === 'arrival' && orderTime && transit) {
    const estimated = addMinutesWall(orderTime, transit.minutes);
    if (estimated) {
      movementTime = estimated;
      movementTimeEstimated = true;
    }
  }
  const movementTimeOrderOnly =
    (movement === 'arrival' || movement === 'shift') && !transit;
  const timeLabel = movementTime ? movementTime.slice(11) : '';
  const movementLabel =
    movement === 'departure' ? '↑ Départ' : movement === 'shift' ? '↔ Déplacement' : '↓ Arrivée';

  return {
    vessel: {
      // Unique par navire + route + heure de l'ordre. La classe n'y est
      // jamais : elle change d'un tronçon à l'autre.
      id:
        `${slugify(name)}-${origin.toLowerCase()}-${destination.toLowerCase()}-` +
        (orderTime ? orderTime.replace(/[^0-9]/g, '') : 'sans-heure'),
      port: isBec ? 'BEC' : 'TRV',
      name,
      pilotClass: classMatch ? classMatch[1].toUpperCase() : '—',
      pilotStatus: extractStatus(nameCell) || '—',
      pilots,
      isCommercial: true,
      movement,
      movementBadge: movementTimeOrderOnly
        ? `${movement === 'shift' ? '↔' : '↓'} Ordre${timeLabel ? ` ${timeLabel}` : ''} · arrivée à déterminer`
        : `${movementLabel}${timeLabel ? ` ${timeLabel}` : ''}` +
          (movementTimeEstimated ? ' (estimée)' : ''),
      movementTime,
      movementTimeEstimated,
      movementTimeOrderOnly,
      movementTimeBasis: movementTimeEstimated
        ? "Estimée : heure de l'ordre + temps de transit publiés par e-fiche."
        : movementTimeOrderOnly
          ? `Transit non publié par e-fiche : l'heure montrée est l'heure de l'ordre à ${origin}, l'arrivée au quai reste à déterminer.`
          : "Heure de l'ordre publiée par e-fiche.",
      draft: draftValue === null ? '—' : `${draftValue} m`,
      speed: speedKnots === null ? '—' : `${speedKnots} nds`,
      speedKnots,
      transitDuration: transit ? transit.label : '—',
      orderTime,
      origin,
      destination,
      // Métadonnées seulement : ni l'une ni l'autre ne classe le tronçon.
      finalDestination: (get('finalDestination') || '').replace(/\s+/g, ' ').trim() || null,
      waypoint: (get('waypoint') || '').replace(/\s+/g, ' ').trim() || null,
      berthCode,
      berthDesc: isBec ? 'Port de Bécancour' : 'Port de Trois-Rivières',
    },
    reason: null,
  };
}

/* ---------- Suivi des entrées en Prospect ----------
 *
 * Gordon veut savoir combien de fois une manœuvre s'est « mise en
 * prospect » (1er, 2e, 3e…) : un navire remis en prospect plusieurs fois,
 * c'est un horaire qui glisse. Le robot n'a pas de mémoire entre deux
 * runs GitHub Actions, donc l'état vit dans data/prospect_history.json,
 * commité par le workflow à chaque run (voir git add dans le workflow).
 *
 * Identité d'une manœuvre à travers les runs : l'id de vessels.json
 * contient l'heure d'ordre, qui change justement quand ça glisse — il ne
 * peut donc pas servir d'identité. On apparie plutôt chaque manœuvre du
 * run courant à une entrée suivie par : même nom de navire, même type de
 * mouvement (arrivée/départ/déplacement), heure d'ordre à ±72 h de la
 * DERNIÈRE heure d'ordre vue pour cette entrée (un glissement graduel,
 * run après run, reste donc apparié même s'il dépasse 72 h au total),
 * et au moins un point commun de route (origine, destination, quai ou
 * port). Parmi les candidates, la plus proche en heure d'ordre gagne,
 * chaque entrée ne sert qu'une fois par run, et l'appariement global se
 * fait du plus petit écart au plus grand — deux tronçons du même navire
 * dans le même run ne se volent pas leur historique.
 *
 * Cas limites, tranchés ainsi :
 * - Changement de quai (TRV9 → TRV10, même origine) : même manœuvre,
 *   l'entrée suit le nouveau quai.
 * - TRV9 → TRVA (mouillage) : ce tronçon ne touche plus un quai, il
 *   sort de vessels.json; la manœuvre est « disparue ». Si elle revient
 *   vers un quai en Prospect, c'est une réapparition = nouvelle entrée.
 * - Même navire, deux visites rapprochées : si la première manœuvre a
 *   disparu après un statut Sailing/Dispatched, elle est fermée et ne
 *   peut plus être réappariée — la visite suivante repart à 1. Si elle a
 *   disparu en Prospect/Order Confirmed puis réapparaît, on considère
 *   que c'est la même manœuvre annulée puis redéposée.
 * - Glissement d'un coup de plus de 72 h entre deux runs, ou changement
 *   de type de mouvement : nouvelle entrée suivie, compteur reparti.
 *   C'est une limite assumée plutôt qu'un appariement deviné.
 *
 * Comptage — une « entrée en Prospect » est comptée seulement sur
 * transition, jamais à chaque run :
 * - manœuvre jamais vue, en Prospect : 1 (voir amorçage ci-dessous);
 * - présente au run précédent avec un autre statut, maintenant
 *   Prospect : +1;
 * - absente au run précédent, réapparaît en Prospect : +1 (même si son
 *   dernier statut vu était déjà Prospect : elle avait disparu);
 * - Prospect stable d'un run à l'autre : rien;
 * - statut inconnu (« — ») : ni transition ni mise à jour du dernier
 *   statut, pour ne pas fabriquer un aller-retour sur un trou de lecture.
 * Un run rejoué ne recompte pas : à heure d'observation égale ou
 * antérieure au dernier run enregistré, l'état est retourné tel quel;
 * et même rejoué plus tard avec les mêmes données, les transitions
 * ci-dessus ne se redéclenchent pas (statut et présence déjà à jour).
 *
 * Amorçage honnête : au tout premier run (fichier absent ou corrompu),
 * les prospects déjà là reçoivent count=1 avec seeded=true. Ce n'est pas
 * un vrai « premier » historique — on ne sait pas ce qui s'est passé
 * avant le suivi. L'interface n'affiche donc le badge « Prospect ×N »
 * qu'à partir de 2 (une 2e entrée vraiment observée), et le détail dit
 * depuis quand le suivi existe.
 *
 * Élagage : entrées absentes et non vues depuis plus de 14 jours
 * retirées; l'historique d'heures d'entrée est plafonné aux 10
 * dernières (le compteur, lui, reste le total).
 */

const PROSPECT_MATCH_WINDOW_MS = 72 * 3600 * 1000;
const PROSPECT_PRUNE_MS = 14 * 24 * 3600 * 1000;
const PROSPECT_MAX_ENTRIES_KEPT = 10;

export function isProspectStatus(status) {
  return /^prospect\b/i.test(String(status || '').trim());
}

function isKnownStatus(status) {
  const s = String(status || '').trim();
  return Boolean(s) && s !== '—' && s !== '-';
}

function isClosedStatus(status) {
  return /^(sailing|dispatched)\b/i.test(String(status || '').trim());
}

// État vide d'amorçage. trackingSince = première observation du suivi.
export function emptyProspectState(observedAt) {
  return {
    version: 1,
    trackingSince: observedAt,
    lastRunAt: null,
    entries: [],
  };
}

// Lit l'état commité. Absent, illisible ou forme inattendue = amorçage
// propre (null), jamais un plantage du robot.
export function parseProspectState(text) {
  if (!text) return null;
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || !Array.isArray(data.entries)) return null;
    const entries = data.entries.filter(
      (e) =>
        e &&
        typeof e === 'object' &&
        typeof e.id === 'string' &&
        typeof e.name === 'string' &&
        typeof e.movement === 'string' &&
        Number.isFinite(e.prospectCount)
    );
    return {
      version: 1,
      trackingSince:
        typeof data.trackingSince === 'string' ? data.trackingSince : null,
      lastRunAt: typeof data.lastRunAt === 'string' ? data.lastRunAt : null,
      entries,
    };
  } catch {
    return null;
  }
}

function loadProspectState() {
  try {
    const text = fs.readFileSync(PROSPECT_HISTORY_FILE, 'utf8');
    const state = parseProspectState(text);
    if (!state) {
      console.warn(
        `${PROSPECT_HISTORY_FILE} illisible ou forme inattendue : suivi des prospects réamorcé.`
      );
    }
    return state;
  } catch {
    return null; // absent au premier run : normal
  }
}

function prospectEntryId(vessel, taken) {
  const base =
    `${slugify(vessel.name)}-${vessel.movement}-` +
    (vessel.orderTime ? vessel.orderTime.replace(/[^0-9]/g, '') : 'sans-heure');
  let id = base;
  let n = 2;
  while (taken.has(id)) id = `${base}-${n++}`;
  return id;
}

// Écart d'appariement entre une manœuvre du run et une entrée suivie,
// ou null si ce n'est pas la même manœuvre. Plus petit = plus proche.
function prospectMatchScore(entry, vessel) {
  if (entry.closed) return null;
  if (entry.name !== vessel.name || entry.movement !== vessel.movement) return null;
  const routeCommon =
    (entry.origin && vessel.origin && entry.origin === vessel.origin) ||
    (entry.destination && vessel.destination && entry.destination === vessel.destination) ||
    (entry.berthCode && vessel.berthCode && entry.berthCode === vessel.berthCode) ||
    (entry.port && vessel.port && entry.port === vessel.port);
  if (!routeCommon) return null;
  const entryOrder = parseWallTime(entry.lastOrderTime);
  const vesselOrder = parseWallTime(vessel.orderTime);
  if (!entryOrder || !vesselOrder) return 0; // sans heure des deux côtés : nom+route suffisent
  const diff = Math.abs(vesselOrder.getTime() - entryOrder.getTime());
  if (diff > PROSPECT_MATCH_WINDOW_MS) return null;
  // À écart d'heure comparable, même quai/destination d'abord.
  const routePenalty =
    entry.destination === vessel.destination && entry.origin === vessel.origin ? 0 : 3600 * 1000;
  return diff + routePenalty;
}

// Met à jour le suivi avec les manœuvres d'un run et annote chaque
// manœuvre (prospectCount, prospectEntries, prospectSeeded,
// prospectTrackingSince). Fonction pure : ni fichier, ni réseau —
// l'heure d'observation est fournie par l'appelant.
export function updateProspectHistory(previousState, vessels, observedAt) {
  const observedMs = Date.parse(observedAt);
  const bootstrap = !previousState;
  const state = bootstrap
    ? emptyProspectState(observedAt)
    : JSON.parse(JSON.stringify(previousState));
  if (!state.trackingSince) state.trackingSince = observedAt;

  // Appariement global, du plus petit écart au plus grand.
  const pairs = [];
  vessels.forEach((vessel, vi) => {
    state.entries.forEach((entry, ei) => {
      const score = prospectMatchScore(entry, vessel);
      if (score !== null) pairs.push({ vi, ei, score });
    });
  });
  pairs.sort((a, b) => a.score - b.score);
  const vesselToEntry = new Map();
  const usedEntries = new Set();
  for (const { vi, ei } of pairs) {
    if (vesselToEntry.has(vi) || usedEntries.has(ei)) continue;
    vesselToEntry.set(vi, ei);
    usedEntries.add(ei);
  }

  // Run rejoué à la même heure (ou plus vieux) : ne rien recompter,
  // mais annoter quand même avec les compteurs déjà enregistrés.
  if (state.lastRunAt && Number.isFinite(observedMs) && observedMs <= Date.parse(state.lastRunAt)) {
    return {
      state,
      vessels: vessels.map((v, vi) =>
        annotateProspect(v, vesselToEntry.has(vi) ? state.entries[vesselToEntry.get(vi)] : null, state)
      ),
      replayed: true,
      bootstrap: false,
      stats: { tracked: state.entries.length, newEntries: 0, prospectTransitions: 0, pruned: 0 },
    };
  }

  const takenIds = new Set(state.entries.map((e) => e.id));
  let newEntries = 0;
  let prospectTransitions = 0;

  const annotated = vessels.map((vessel, vi) => {
    let entry = vesselToEntry.has(vi) ? state.entries[vesselToEntry.get(vi)] : null;
    const status = vessel.pilotStatus;
    const known = isKnownStatus(status);
    const prospect = known && isProspectStatus(status);

    if (!entry) {
      entry = {
        id: prospectEntryId(vessel, takenIds),
        name: vessel.name,
        movement: vessel.movement,
        port: vessel.port || null,
        origin: vessel.origin || null,
        destination: vessel.destination || null,
        berthCode: vessel.berthCode || null,
        firstSeenAt: observedAt,
        lastSeenAt: observedAt,
        present: true,
        closed: false,
        lastStatus: known ? status : null,
        lastOrderTime: vessel.orderTime || null,
        prospectCount: 0,
        // Amorçage : ce premier « 1 » peut ne pas être un vrai premier.
        prospectSeeded: bootstrap,
        prospectEntries: [],
      };
      takenIds.add(entry.id);
      state.entries.push(entry);
      newEntries += 1;
      if (prospect) {
        entry.prospectCount = 1;
        entry.prospectEntries.push(prospectEntryRecord(vessel, observedAt, bootstrap));
        prospectTransitions += 1;
      }
    } else {
      const wasPresent = entry.present === true;
      if (prospect && (!wasPresent || !isProspectStatus(entry.lastStatus))) {
        entry.prospectCount += 1;
        entry.prospectEntries.push(prospectEntryRecord(vessel, observedAt, false));
        if (entry.prospectEntries.length > PROSPECT_MAX_ENTRIES_KEPT) {
          entry.prospectEntries = entry.prospectEntries.slice(-PROSPECT_MAX_ENTRIES_KEPT);
        }
        prospectTransitions += 1;
      }
      entry.present = true;
      entry.closed = false;
      entry.lastSeenAt = observedAt;
      if (known) entry.lastStatus = status;
      if (vessel.orderTime) entry.lastOrderTime = vessel.orderTime;
      entry.port = vessel.port || entry.port;
      entry.origin = vessel.origin || entry.origin;
      entry.destination = vessel.destination || entry.destination;
      entry.berthCode = vessel.berthCode || entry.berthCode;
    }
    return annotateProspect(vessel, entry, state);
  });

  // Disparitions : absentes ce run. Fermées si parties en navigation,
  // pour qu'une visite suivante du même navire reparte à neuf.
  for (const entry of state.entries) {
    if (entry.lastSeenAt === observedAt && entry.present) continue;
    if (entry.present) {
      entry.present = false;
      entry.missedSinceAt = observedAt;
      if (isClosedStatus(entry.lastStatus)) entry.closed = true;
    }
  }

  // Élagage : absentes et non vues depuis plus de 14 jours.
  const beforePrune = state.entries.length;
  state.entries = state.entries.filter((entry) => {
    if (entry.present) return true;
    const lastSeenMs = Date.parse(entry.lastSeenAt || '');
    return !Number.isFinite(lastSeenMs) || !Number.isFinite(observedMs)
      ? true
      : observedMs - lastSeenMs <= PROSPECT_PRUNE_MS;
  });

  state.lastRunAt = observedAt;
  return {
    state,
    vessels: annotated,
    replayed: false,
    bootstrap,
    stats: {
      tracked: state.entries.length,
      newEntries,
      prospectTransitions,
      pruned: beforePrune - state.entries.length,
    },
  };
}

function prospectEntryRecord(vessel, observedAt, seeded) {
  return {
    observedAt,
    orderTime: vessel.orderTime || null,
    origin: vessel.origin || null,
    destination: vessel.destination || null,
    berthCode: vessel.berthCode || null,
    seeded: seeded === true,
  };
}

function annotateProspect(vessel, entry, state) {
  return {
    ...vessel,
    prospectCount: entry ? entry.prospectCount : 0,
    prospectSeeded: entry ? entry.prospectSeeded === true : false,
    prospectEntries: entry ? entry.prospectEntries : [],
    prospectTrackingSince: state.trackingSince,
  };
}

/* ---------- Orientation au quai et 180° au départ ----------
 *
 * Gordon (2026-12-27) : un navire est rarement viré avant d'accoster ;
 * il s'accoste dans le sens de son arrivée, fait ce qu'il a à faire,
 * puis se fait virer de bord si son départ repart dans l'autre sens.
 * Le sens d'arrivée se déduit donc du tronçon d'arrivée publié par
 * e-fiche, et le 180° du tronçon de départ :
 *   - arrivé de l'aval (Québec, Les Escoumins…) en montant : proue
 *     vers l'amont ; repartir vers l'aval (en descendant) = 180°.
 *   - arrivé de l'amont (Sorel, Montréal…) en descendant : proue
 *     vers l'aval ; repartir vers l'aval = départ direct, repartir
 *     vers l'amont = 180°.
 * Règle d'expert de Gordon pour l'échantillonnage 1/2 tugs : un 180°
 * à faire prend 2 tugs (règle dans data/config_tugs.json, lue par
 * l'app ; le robot enregistre turn180 dans chaque échantillon).
 *
 * Codes de route observés dans les relevés e-fiche (rapports des
 * 12–24 déc. 2026) — seuls les codes dont le côté est établi sont
 * classés, le reste donne « inconnu » plutôt qu'une devinette :
 *   - aval (est, en aval de TRV/BEC) : QBC* (QBCSTN, QBC50/52/53/87,
 *     QBC18, QBC103…), LESSTN (Les Escoumins), SNOA (ancrage de
 *     Saint-Nicolas, près de Québec).
 *   - amont (ouest) : SORA (ancrage de Sorel), SOR* (quais de Sorel,
 *     ex. SOR15, SORH), SLBSTN (station Saint-Lambert/Montréal),
 *     MB* (quais de Montréal, ex. MB56, MB57N, MB102E), MTL*
 *     (ex. MTLH), TCYQ (quai de Tracy, près de Sorel).
 *   - ambigus, jamais classés : TRVSTN (station de Trois-Rivières
 *     même : un tronçon TRVSTN → quai peut venir des deux bords, le
 *     tronçon précédent n'est pas gardé par le robot), TRVA et PORA
 *     (mouillages locaux de Trois-Rivières / Pointe des Ormes),
 *     quais TRV/BEC (déplacement local), et tout code inconnu
 *     (ex. PALPO2, GRDQ vus une fois, côté non établi).
 * Pour un départ vers un code ambigu (souvent TRVSTN), la destination
 * finale publiée sert de repli quand son côté est établi (ex.
 * BEC3 → TRVSTN, destination finale SORA = départ en montant ;
 * TRV20 → QBCSTN, destination finale LESSTN = descendant). Elle ne
 * sert qu'à ça, jamais à classer le tronçon.
 *
 * État : data/orientations.json, une entrée par navire + quai,
 * commité par le workflow comme les autres états. Une arrivée publiée
 * (même future) enregistre le sens ; un départ présent dans la liste
 * garde l'entrée vivante ; quand le départ disparaît après un statut
 * Dispatched/Sailing, l'entrée est retirée (navire parti). Un
 * déplacement de quai (shift) efface le sens connu : la traversée
 * change l'orientation, on préfère « inconnu » à un faux 180°.
 * Élagage : entrées non vues depuis plus de 14 jours. Au premier run,
 * seules les arrivées alors publiées sont enregistrées — un navire
 * déjà accosté sans arrivée publiée reste inconnu, rien n'est inventé.
 */

const ORIENTATION_PRUNE_MS = 14 * 24 * 3600 * 1000;

// Côté d'un code de route par rapport à TRV/BEC : 'aval', 'amont' ou
// null (ambigu/inconnu). Voir le tableau dans le commentaire ci-dessus.
export function codeSide(code) {
  const c = String(code || '').trim().toUpperCase();
  if (!c) return null;
  if (/^QBC/.test(c) || c === 'LESSTN' || c === 'SNOA') return 'aval';
  if (
    c === 'SORA' || /^SOR/.test(c) || c === 'SLBSTN' ||
    /^MB\d/.test(c) || /^MTL/.test(c) || c === 'TCYQ'
  ) return 'amont';
  return null;
}

// Sens de navigation d'une arrivée depuis ce code : venu de l'aval =
// en montant, venu de l'amont = en descendant, sinon inconnu.
export function arrivalDirectionFor(origin) {
  const side = codeSide(origin);
  return side === 'aval' ? 'montant' : side === 'amont' ? 'descendant' : null;
}

// Sens de navigation d'un départ vers ce code : vers l'aval = en
// descendant, vers l'amont = en montant. Repli sur la destination
// finale (« SORA - Saint-Nicolas Ancrage ») si le code du tronçon est
// ambigu (ex. TRVSTN).
export function departureDirectionFor(destination, finalDestination) {
  let side = codeSide(destination);
  if (!side && finalDestination) {
    const m = String(finalDestination).trim().toUpperCase().match(/^([A-Z0-9]+)/);
    if (m) side = codeSide(m[1]);
  }
  return side === 'aval' ? 'descendant' : side === 'amont' ? 'montant' : null;
}

export function emptyOrientationState(observedAt) {
  return { version: 1, trackingSince: observedAt, lastRunAt: null, entries: [] };
}

export function parseOrientationState(text) {
  if (!text) return null;
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || !Array.isArray(data.entries)) return null;
    const entries = data.entries.filter(
      (e) =>
        e && typeof e === 'object' &&
        typeof e.name === 'string' && typeof e.berthCode === 'string' &&
        (e.arrivalDirection === 'montant' || e.arrivalDirection === 'descendant')
    );
    return {
      version: 1,
      trackingSince: typeof data.trackingSince === 'string' ? data.trackingSince : null,
      lastRunAt: typeof data.lastRunAt === 'string' ? data.lastRunAt : null,
      entries,
    };
  } catch {
    return null;
  }
}

function loadOrientationState() {
  try {
    const text = fs.readFileSync(ORIENTATIONS_FILE, 'utf8');
    const state = parseOrientationState(text);
    if (!state) {
      console.warn(`${ORIENTATIONS_FILE} illisible ou forme inattendue : orientations réamorcées.`);
    }
    return state;
  } catch {
    return null; // absent au premier run : normal
  }
}

function orientationKey(name, berthCode) {
  return `${name}|${berthCode}`;
}

// Met à jour les orientations avec les manœuvres d'un run et annote
// chaque manœuvre : turn180 (true/false/null, départs seulement),
// arrivalOrigin, arrivalDirection ('montant'/'descendant'/null) et
// departureDirection (départs). Fonction pure, comme les autres.
export function updateOrientations(previousState, vessels, observedAt) {
  const observedMs = Date.parse(observedAt);
  const bootstrap = !previousState;
  const state = bootstrap
    ? emptyOrientationState(observedAt)
    : JSON.parse(JSON.stringify(previousState));
  if (!state.trackingSince) state.trackingSince = observedAt;

  const byKey = new Map(state.entries.map((e) => [orientationKey(e.name, e.berthCode), e]));
  const replayed =
    state.lastRunAt && Number.isFinite(observedMs) && observedMs <= Date.parse(state.lastRunAt);

  if (!replayed) {
    // 1. Arrivées publiées (même futures) : enregistrer le sens quand
    //    l'origine le dit. Une origine ambiguë n'écrase jamais un sens
    //    déjà connu pour ce navire à ce quai.
    for (const v of vessels) {
      if (v.movement !== 'arrival') continue;
      const direction = arrivalDirectionFor(v.origin);
      if (!direction) continue;
      const key = orientationKey(v.name, v.berthCode);
      const existing = byKey.get(key);
      if (existing) {
        existing.arrivalOrigin = v.origin;
        existing.arrivalDirection = direction;
        existing.arrivalOrderTime = v.orderTime || existing.arrivalOrderTime || null;
        existing.port = v.port || existing.port || null;
        existing.lastSeenAt = observedAt;
        existing.present = true;
        existing.departureClosedSeen = false;
      } else {
        const entry = {
          name: v.name,
          berthCode: v.berthCode,
          port: v.port || null,
          arrivalOrigin: v.origin,
          arrivalDirection: direction,
          arrivalOrderTime: v.orderTime || null,
          firstSeenAt: observedAt,
          lastSeenAt: observedAt,
          present: true,
          departureClosedSeen: false,
        };
        state.entries.push(entry);
        byKey.set(key, entry);
      }
    }
    // 2. Déplacements de quai : orientation après traversée inconnue,
    //    on efface le sens plutôt que risquer un faux 180°.
    for (const v of vessels) {
      if (v.movement !== 'shift') continue;
      const key = orientationKey(v.name, v.origin);
      const entry = byKey.get(key);
      if (entry) {
        state.entries = state.entries.filter((e) => e !== entry);
        byKey.delete(key);
      }
    }
    // 3. Départs présents : garder l'entrée vivante, noter si le
    //    départ est déjà en cours (Dispatched/Sailing) pour la
    //    retirer quand il disparaîtra de la liste.
    for (const v of vessels) {
      if (v.movement !== 'departure') continue;
      const entry = byKey.get(orientationKey(v.name, v.berthCode));
      if (!entry) continue;
      entry.lastSeenAt = observedAt;
      entry.present = true;
      if (isClosedStatus(v.pilotStatus)) entry.departureClosedSeen = true;
    }
    // 4. Disparitions et élagage : parti (départ fermé puis disparu)
    //    = retiré tout de suite ; sinon retiré après 14 jours sans
    //    être revu (navire accosté longtemps sans tronçon publié).
    const touched = new Set();
    for (const v of vessels) {
      if (v.movement === 'arrival' || v.movement === 'departure') {
        touched.add(orientationKey(v.name, v.berthCode));
      }
    }
    const beforePrune = state.entries.length;
    state.entries = state.entries.filter((entry) => {
      const key = orientationKey(entry.name, entry.berthCode);
      if (touched.has(key)) return true;
      if (entry.present && entry.departureClosedSeen) return false; // parti
      entry.present = false;
      const lastSeenMs = Date.parse(entry.lastSeenAt || '');
      return !Number.isFinite(lastSeenMs) || !Number.isFinite(observedMs)
        ? true
        : observedMs - lastSeenMs <= ORIENTATION_PRUNE_MS;
    });
    state.lastRunAt = observedAt;
    var stats = {
      tracked: state.entries.length,
      knownDepartures: 0,
      turn180: 0,
      pruned: beforePrune - state.entries.length,
    };
  }

  // Annotation (aussi en run rejoué, depuis l'état tel quel).
  const finalByKey = new Map(state.entries.map((e) => [orientationKey(e.name, e.berthCode), e]));
  const annotated = vessels.map((v) => {
    if (v.movement === 'arrival') {
      return {
        ...v,
        turn180: null,
        arrivalOrigin: v.origin || null,
        arrivalDirection: arrivalDirectionFor(v.origin),
        departureDirection: null,
      };
    }
    if (v.movement === 'departure') {
      const entry = finalByKey.get(orientationKey(v.name, v.berthCode)) || null;
      const departureDirection = departureDirectionFor(v.destination, v.finalDestination);
      const turn180 =
        entry && departureDirection ? departureDirection !== entry.arrivalDirection : null;
      if (!replayed) {
        if (turn180 !== null) stats.knownDepartures += 1;
        if (turn180 === true) stats.turn180 += 1;
      }
      return {
        ...v,
        turn180,
        arrivalOrigin: entry ? entry.arrivalOrigin : null,
        arrivalDirection: entry ? entry.arrivalDirection : null,
        departureDirection,
      };
    }
    // Déplacement : pas de 180° déductible.
    return {
      ...v,
      turn180: null,
      arrivalOrigin: null,
      arrivalDirection: null,
      departureDirection: null,
    };
  });

  return {
    state,
    vessels: annotated,
    replayed: Boolean(replayed),
    bootstrap,
    stats: replayed
      ? { tracked: state.entries.length, knownDepartures: 0, turn180: 0, pruned: 0 }
      : stats,
  };
}

/* ---------- Échantillonnage pour la logique 1 ou 2 tugs ----------
 *
 * Gordon (2026-12-12) : 2 remorqueurs à Trois-Rivières, priorité 1 fait
 * tous les navires qui ont besoin de remorquage, priorité 2 seulement
 * ceux qui en ont besoin de 2. Facteurs : classe du navire, espace au
 * quai (serré, mal placé, 180°), météo. Pour prédire un jour, il faut
 * d'abord des échantillons : chaque manœuvre à quai TRV/BEC est archivée
 * ici, un échantillon par manœuvre, mis à jour à chaque run jusqu'à sa
 * finalisation (disparue de l'e-fiche). Le résultat réel (0/1/2 tugs)
 * n'est PAS connu du robot — l'e-fiche ne le publie pas (colonne
 * « Tug / Barge Info » vue vide) : le champ `tugs` reste null, prêt pour
 * une future synchro des étiquettes que Gordon pose dans l'app (pour
 * l'instant locales à son téléphone).
 *
 * Identité : même appariement que le suivi Prospect (nom + mouvement +
 * route commune + heure d'ordre à ±72 h de la dernière vue). Un
 * échantillon finalisé n'est plus réapparié : une visite suivante du
 * même navire crée un nouvel échantillon.
 *
 * Météo : Open-Meteo (https://open-meteo.com), gratuit sans clé pour
 * usage non commercial, données CC BY 4.0 — attribution requise, elle
 * est dans le fichier et dans le pied de page de l'app. Un seul appel
 * par run (prévision horaire, passé 2 jours + 4 jours), un seul point
 * (Trois-Rivières, 46.34/-72.54 — Bécancour est de l'autre côté du
 * fleuve, même météo à cette échelle). La météo attachée est celle de
 * l'heure la plus proche de l'heure de manœuvre ; elle est rafraîchie
 * à chaque run tant que la manœuvre est présente (la prévision se
 * précise), puis figée à la finalisation. Si l'appel échoue, weather
 * reste ce qu'il était (null au départ) — jamais de météo inventée, et
 * jamais un plantage du robot pour l'échantillonnage.
 *
 * Bornes : élagage des échantillons finalisés dont la manœuvre date de
 * plus de 12 mois, plafond dur de 3000 échantillons (les plus vieux
 * finalisés partent d'abord). À ~5-10 manœuvres/jour, 12 mois ≈
 * 2000-3500 entrées de ~400 octets : fichier de l'ordre du Mo, raisonnable.
 */

const SAMPLE_MATCH_WINDOW_MS = 72 * 3600 * 1000;
const SAMPLE_PRUNE_MS = 365 * 24 * 3600 * 1000;
const SAMPLE_MAX_ENTRIES = 3000;
const WEATHER_ATTRIBUTION = 'Météo : Open-Meteo.com (CC BY 4.0)';

export function emptySampleState(observedAt) {
  return {
    version: 1,
    samplingSince: observedAt,
    lastRunAt: null,
    weatherAttribution: WEATHER_ATTRIBUTION,
    samples: [],
  };
}

export function parseSampleState(text) {
  if (!text) return null;
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || !Array.isArray(data.samples)) return null;
    const samples = data.samples.filter(
      (s) =>
        s &&
        typeof s === 'object' &&
        typeof s.id === 'string' &&
        typeof s.name === 'string' &&
        typeof s.movement === 'string'
    );
    return {
      version: 1,
      samplingSince: typeof data.samplingSince === 'string' ? data.samplingSince : null,
      lastRunAt: typeof data.lastRunAt === 'string' ? data.lastRunAt : null,
      weatherAttribution: WEATHER_ATTRIBUTION,
      samples,
    };
  } catch {
    return null;
  }
}

function loadSampleState() {
  try {
    const text = fs.readFileSync(SAMPLES_FILE, 'utf8');
    const state = parseSampleState(text);
    if (!state) {
      console.warn(`${SAMPLES_FILE} illisible ou forme inattendue : échantillonnage réamorcé.`);
    }
    return state;
  } catch {
    return null; // absent au premier run : normal
  }
}

function sampleMatchScore(sample, vessel) {
  if (sample.finalizedAt) return null;
  if (sample.name !== vessel.name || sample.movement !== vessel.movement) return null;
  const routeCommon =
    (sample.origin && vessel.origin && sample.origin === vessel.origin) ||
    (sample.destination && vessel.destination && sample.destination === vessel.destination) ||
    (sample.berthCode && vessel.berthCode && sample.berthCode === vessel.berthCode) ||
    (sample.port && vessel.port && sample.port === vessel.port);
  if (!routeCommon) return null;
  const sampleOrder = parseWallTime(sample.orderTime);
  const vesselOrder = parseWallTime(vessel.orderTime);
  if (!sampleOrder || !vesselOrder) return 0;
  const diff = Math.abs(vesselOrder.getTime() - sampleOrder.getTime());
  if (diff > SAMPLE_MATCH_WINDOW_MS) return null;
  const routePenalty =
    sample.destination === vessel.destination && sample.origin === vessel.origin ? 0 : 3600 * 1000;
  return diff + routePenalty;
}

// Météo Open-Meteo (réponse horaire) -> météo de l'heure la plus proche
// de l'heure de manœuvre (heure murale locale des deux côtés : l'API est
// interrogée avec timezone=America/Toronto). null si rien de défendable.
export function weatherForMovement(weather, movementTime) {
  if (!weather || !Array.isArray(weather.time) || !movementTime) return null;
  const target = parseWallTime(movementTime);
  if (!target) return null;
  let best = -1;
  let bestDiff = Infinity;
  weather.time.forEach((t, i) => {
    const m = String(t).match(/(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
    if (!m) return;
    const date = parseWallTime(`${m[1]} ${m[2]}`);
    if (!date) return;
    const diff = Math.abs(date.getTime() - target.getTime());
    if (diff < bestDiff) { bestDiff = diff; best = i; }
  });
  // Au-delà de 90 min de l'heure visée, ce n'est plus « la météo de la
  // manœuvre » : on préfère null à un chiffre à côté.
  if (best < 0 || bestDiff > 90 * 60 * 1000) return null;
  const num = (arr) => {
    const val = Array.isArray(arr) ? arr[best] : null;
    return typeof val === 'number' && Number.isFinite(val) ? val : null;
  };
  const windKmh = num(weather.wind_speed_10m);
  if (windKmh === null) return null;
  const t = String(weather.time[best]).match(/(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
  return {
    at: `${t[1]} ${t[2]}`,
    windKmh,
    gustKmh: num(weather.wind_gusts_10m),
    windDirDeg: num(weather.wind_direction_10m),
    tempC: num(weather.temperature_2m),
    precipMm: num(weather.precipitation),
    source: 'Open-Meteo (prévision horaire)',
  };
}

// Un appel par run. Échec = null, jamais d'exception qui remonte.
export async function fetchWeather(fetchImpl = fetch) {
  const url =
    'https://api.open-meteo.com/v1/forecast?latitude=46.34&longitude=-72.54' +
    '&hourly=temperature_2m,precipitation,wind_speed_10m,wind_direction_10m,wind_gusts_10m' +
    '&timezone=America%2FToronto&past_days=2&forecast_days=4';
  try {
    const res = await fetchImpl(url, {
      signal: AbortSignal.timeout(10_000),
      headers: { 'User-Agent': 'trv-bec-navires (app personnelle, echantillonnage tugs)' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data || !data.hourly || !Array.isArray(data.hourly.time)) return null;
    return data.hourly;
  } catch (error) {
    console.warn(`Météo Open-Meteo indisponible ce run (${error.message}) : échantillons sans météo fraîche.`);
    return null;
  }
}

function draftNumber(vessel) {
  const m = String(vessel.draft || '').match(/(\d{1,2}(?:[.,]\d{1,3})?)/);
  return m ? Number.parseFloat(m[1].replace(',', '.')) : null;
}

// Met à jour les échantillons avec les manœuvres d'un run. Fonction
// pure : ni fichier, ni réseau — météo et heure d'observation fournies.
export function updateSamples(previousState, vessels, observedAt, weather = null) {
  const observedMs = Date.parse(observedAt);
  const bootstrap = !previousState;
  const state = bootstrap
    ? emptySampleState(observedAt)
    : JSON.parse(JSON.stringify(previousState));
  if (!state.samplingSince) state.samplingSince = observedAt;
  state.weatherAttribution = WEATHER_ATTRIBUTION;

  const pairs = [];
  vessels.forEach((vessel, vi) => {
    state.samples.forEach((sample, si) => {
      const score = sampleMatchScore(sample, vessel);
      if (score !== null) pairs.push({ vi, si, score });
    });
  });
  pairs.sort((a, b) => a.score - b.score);
  const vesselToSample = new Map();
  const usedSamples = new Set();
  for (const { vi, si } of pairs) {
    if (vesselToSample.has(vi) || usedSamples.has(si)) continue;
    vesselToSample.set(vi, si);
    usedSamples.add(si);
  }

  // Run rejoué : rien à réécrire.
  if (state.lastRunAt && Number.isFinite(observedMs) && observedMs <= Date.parse(state.lastRunAt)) {
    return { state, replayed: true, bootstrap: false,
      stats: { total: state.samples.length, created: 0, updated: 0, finalized: 0, pruned: 0, withWeather: 0 } };
  }

  const takenIds = new Set(state.samples.map((s) => s.id));
  let created = 0;
  let updated = 0;
  let withWeather = 0;

  vessels.forEach((vessel, vi) => {
    let sample = vesselToSample.has(vi) ? state.samples[vesselToSample.get(vi)] : null;
    if (!sample) {
      const base =
        `${slugify(vessel.name)}-${vessel.movement}-` +
        (vessel.orderTime ? vessel.orderTime.replace(/[^0-9]/g, '') : 'sans-heure');
      let id = base;
      let n = 2;
      while (takenIds.has(id)) id = `${base}-${n++}`;
      takenIds.add(id);
      sample = {
        id,
        name: vessel.name,
        movement: vessel.movement,
        firstSeenAt: observedAt,
        lastSeenAt: observedAt,
        present: true,
        finalizedAt: null,
        observations: 0,
        // Résultat réel inconnu du robot : prêt pour une future synchro
        // des étiquettes de Gordon, jamais deviné ici.
        tugs: null,
        tugsSource: null,
        weather: null,
      };
      state.samples.push(sample);
      created += 1;
    } else {
      updated += 1;
    }
    // Dernières valeurs connues = valeurs finales à la finalisation.
    sample.port = vessel.port || sample.port || null;
    sample.berthCode = vessel.berthCode || sample.berthCode || null;
    sample.origin = vessel.origin || sample.origin || null;
    sample.destination = vessel.destination || sample.destination || null;
    sample.pilotClass = vessel.pilotClass && vessel.pilotClass !== '—'
      ? vessel.pilotClass
      : sample.pilotClass || null;
    const draft = draftNumber(vessel);
    if (draft !== null) sample.draftM = draft;
    else if (sample.draftM === undefined) sample.draftM = null;
    if (vessel.orderTime) sample.orderTime = vessel.orderTime;
    if (vessel.movementTime) sample.movementTime = vessel.movementTime;
    sample.movementTimeEstimated = vessel.movementTimeEstimated === true;
    sample.movementTimeOrderOnly = vessel.movementTimeOrderOnly === true;
    if (isKnownStatus(vessel.pilotStatus)) sample.finalStatus = vessel.pilotStatus;
    else if (sample.finalStatus === undefined) sample.finalStatus = null;
    if (Number.isFinite(vessel.prospectCount)) sample.prospectCount = vessel.prospectCount;
    // Facteur 180° (règle de Gordon : 180° à faire = 2 tugs) : figé
    // dans l'échantillon pour que les cas étiquetés le portent.
    // true/false seulement quand déduit, null = inconnu, jamais deviné.
    sample.turn180 = typeof vessel.turn180 === 'boolean' ? vessel.turn180 : null;
    sample.arrivalOrigin = vessel.arrivalOrigin || null;
    sample.arrivalDirection = vessel.arrivalDirection || null;
    sample.departureDirection = vessel.departureDirection || null;
    sample.present = true;
    sample.lastSeenAt = observedAt;
    sample.observations += 1;
    const w = weatherForMovement(weather, sample.movementTime);
    if (w) { sample.weather = w; withWeather += 1; }
  });

  // Finalisation : disparue de l'e-fiche = échantillon clos, valeurs
  // figées telles que vues au dernier run où elle était présente.
  let finalized = 0;
  for (const sample of state.samples) {
    if (sample.present && sample.lastSeenAt !== observedAt) {
      sample.present = false;
      sample.finalizedAt = observedAt;
      finalized += 1;
    }
  }

  // Élagage 12 mois (finalisés seulement), puis plafond dur.
  const beforePrune = state.samples.length;
  state.samples = state.samples.filter((sample) => {
    if (!sample.finalizedAt) return true;
    const ref = parseWallTime(sample.movementTime) || new Date(sample.lastSeenAt || '');
    const refMs = ref instanceof Date ? ref.getTime() : NaN;
    // movementTime est une heure murale : comparaison approximative au
    // jour près, largement assez pour un élagage à 12 mois.
    return !Number.isFinite(refMs) || !Number.isFinite(observedMs)
      ? true
      : observedMs - refMs <= SAMPLE_PRUNE_MS;
  });
  if (state.samples.length > SAMPLE_MAX_ENTRIES) {
    const finalizedSorted = state.samples
      .filter((s) => s.finalizedAt)
      .sort((a, b) => String(a.movementTime || a.lastSeenAt).localeCompare(String(b.movementTime || b.lastSeenAt)));
    const excess = state.samples.length - SAMPLE_MAX_ENTRIES;
    const drop = new Set(finalizedSorted.slice(0, excess).map((s) => s.id));
    state.samples = state.samples.filter((s) => !drop.has(s.id));
  }

  state.lastRunAt = observedAt;
  return {
    state,
    replayed: false,
    bootstrap,
    stats: {
      total: state.samples.length,
      created,
      updated,
      finalized,
      pruned: beforePrune - state.samples.length,
      withWeather,
    },
  };
}

/* ---------- Lecture de la grille virtualisée ---------- */

// En-têtes, en respectant aria-colindex quand la grille le fournit (les
// colonnes aussi peuvent être virtualisées ; la position DOM seule ne
// serait alors pas fiable).
async function readHeaders(page) {
  return page.evaluate(() => {
    const headers = [];
    Array.from(document.querySelectorAll('[role="columnheader"]')).forEach((el, i) => {
      const colIndex = Number.parseInt(el.getAttribute('aria-colindex') || '', 10);
      headers[Number.isInteger(colIndex) && colIndex > 0 ? colIndex - 1 : i] =
        (el.innerText || '').trim();
    });
    return Array.from(headers, (h) => h || '');
  });
}

// « Affichage 126 entrées à partir de ... » au pied de page.
async function readAnnouncedCount(page) {
  return page.evaluate(() => {
    const m = (document.body.innerText || '').match(/Affichage\s+(\d+)\s+entr/i);
    return m ? Number.parseInt(m[1], 10) : null;
  });
}

// Lignes actuellement dans le DOM. Les lignes de groupe de secteur n'ont
// qu'une cellule (ou aucune gridcell) : comptées à part, jamais parsées,
// et on ne se fie pas à leur position dans le DOM.
async function readVisibleRows(page) {
  return page.evaluate(() => {
    const data = [];
    const groups = [];
    for (const el of document.querySelectorAll('[role="row"]')) {
      const cellEls = Array.from(el.querySelectorAll('[role="gridcell"]'));
      if (cellEls.length < 2) {
        const label = (el.innerText || '').replace(/\s+/g, ' ').trim();
        if (label) groups.push(label);
        continue;
      }
      const cells = [];
      cellEls.forEach((c, i) => {
        const colIndex = Number.parseInt(c.getAttribute('aria-colindex') || '', 10);
        cells[Number.isInteger(colIndex) && colIndex > 0 ? colIndex - 1 : i] =
          (c.innerText || '').trim();
      });
      const filled = Array.from(cells, (c) => c || '');
      if (filled.some(Boolean)) data.push(filled);
    }
    return { data, groups };
  });
}

// Le vrai conteneur qui défile : l'ancêtre le plus proche d'une ligne de
// données dont le contenu dépasse la hauteur visible. On part d'une ligne
// de données (pas de l'en-tête, souvent dans un conteneur séparé) et on
// remonte ; à défaut, l'élément de défilement du document. L'élément est
// gardé dans la page pour les pas suivants.
async function findScroller(page) {
  return page.evaluate(() => {
    const row = Array.from(document.querySelectorAll('[role="row"]')).find(
      (el) => el.querySelectorAll('[role="gridcell"]').length >= 2
    );
    let el = row ? row.parentElement : null;
    const candidates = [];
    while (el && el !== document.body) {
      if (el.scrollHeight > el.clientHeight + 20 && el.clientHeight > 0) candidates.push(el);
      el = el.parentElement;
    }
    // Préférer un conteneur qui défile vraiment (overflow auto/scroll) à
    // un simple ancêtre dont le contenu dépasse sans défiler.
    let scroller =
      candidates.find((c) => ['auto', 'scroll'].includes(getComputedStyle(c).overflowY)) ||
      candidates[0] ||
      null;
    if (!scroller) {
      const doc = document.scrollingElement;
      if (doc && doc.scrollHeight > doc.clientHeight + 20) scroller = doc;
    }
    window.__eficheScroller = scroller || null;
    if (!scroller) return null;
    return {
      tag: scroller.tagName,
      className: String(scroller.className || '').slice(0, 120),
      clientHeight: scroller.clientHeight,
      scrollHeight: scroller.scrollHeight,
      scrollTop: scroller.scrollTop,
    };
  });
}

async function scrollerMetrics(page) {
  return page.evaluate(() => {
    const el = window.__eficheScroller;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return {
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      centerX: rect.left + rect.width / 2,
      centerY: rect.top + rect.height / 2,
    };
  });
}

async function scrollTo(page, top) {
  await page.evaluate((target) => {
    const el = window.__eficheScroller;
    if (!el) return;
    el.scrollTop = target;
    el.dispatchEvent(new Event('scroll', { bubbles: true }));
  }, top);
}

async function scrapeOnce(browser) {
  // Grande fenêtre : les 9 colonnes doivent tenir en largeur, sinon la
  // virtualisation horizontale cacherait des cellules.
  const page = await browser.newPage({ viewport: { width: 1920, height: 1200 } });
  try {
    await page.goto(EFICHE_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    // Chargement initial : spinner, puis « Affichage 0 entrées », puis la
    // grille se remplit. On attend donc un compte annoncé NON NUL et des
    // lignes de données, pas seulement la première cellule venue.
    await page.waitForFunction(
      () => {
        const m = (document.body.innerText || '').match(/Affichage\s+(\d+)\s+entr/i);
        const announced = m ? Number.parseInt(m[1], 10) : 0;
        const dataRows = Array.from(document.querySelectorAll('[role="row"]')).filter(
          (el) => el.querySelectorAll('[role="gridcell"]').length >= 2
        );
        return announced > 0 && dataRows.length > 0;
      },
      null,
      { timeout: 90_000 }
    );

    const headers = await readHeaders(page);
    const columnMap = mapColumns(headers);
    console.log('En-têtes lus :', JSON.stringify(headers));
    console.log('Colonnes reconnues :', JSON.stringify(columnMap));
    if (!('name' in columnMap) || !('order' in columnMap)) {
      throw new Error(
        `colonnes essentielles introuvables (Navire / Heure de l'ordre) : ${JSON.stringify(headers)}`
      );
    }
    const announcedStart = await readAnnouncedCount(page);

    // Récolte dédupliquée sur (nom nettoyé + cellule heure/route), donc
    // nom + heure + route ; repli sur le contenu complet si la cellule
    // d'ordre est vide. Le statut est hors clé : il peut changer pendant
    // la lecture sans créer un doublon.
    const harvested = new Map();
    const groupLabels = new Set();
    const harvest = async () => {
      const { data, groups } = await readVisibleRows(page);
      for (const label of groups) groupLabels.add(label);
      for (const cells of data) {
        const orderCell = (cells[columnMap.order] || '').replace(/\s+/g, ' ').trim();
        const key = orderCell
          ? `${cleanName(cells[columnMap.name] || '')}\u001f${orderCell}`
          : cells.join('\u001f');
        if (!harvested.has(key)) harvested.set(key, cells);
      }
      return data.length;
    };

    await harvest();
    const scroller = await findScroller(page);
    console.log('Conteneur de défilement :', JSON.stringify(scroller));

    if (scroller) {
      // Pas de la moitié d'un écran : chaque ligne est vue au moins deux
      // fois, aucune ne peut être sautée entre deux écrans.
      const step = Math.max(150, Math.floor(scroller.clientHeight / 2));
      let stuck = false;
      for (let i = 0; i < 400 && !stuck; i++) {
        const before = await scrollerMetrics(page);
        if (!before) break;
        if (before.scrollTop + before.clientHeight >= before.scrollHeight - 2) break;
        await scrollTo(page, Math.min(before.scrollHeight, before.scrollTop + step));
        await page.waitForTimeout(500);
        await harvest();
        const after = await scrollerMetrics(page);
        if (after && after.scrollTop <= before.scrollTop + 1) {
          // scrollTop refusé (certaines grilles n'écoutent que la molette) :
          // un vrai coup de molette au centre du conteneur, puis on
          // vérifie. Toujours bloqué = on arrête et le contrôle de
          // complétude décidera, plutôt que boucler pour rien.
          await page.mouse.move(after.centerX, after.centerY);
          await page.mouse.wheel(0, step);
          await page.waitForTimeout(500);
          await harvest();
          const retried = await scrollerMetrics(page);
          if (!retried || retried.scrollTop <= before.scrollTop + 1) stuck = true;
        }
      }
      // Dernier écran, explicitement.
      const end = await scrollerMetrics(page);
      if (end) {
        await scrollTo(page, end.scrollHeight);
        await page.waitForTimeout(500);
        await harvest();
      }
      if (stuck) console.warn('Avertissement : le défilement semble bloqué avant le bas de la grille.');
    }

    const announcedEnd = await readAnnouncedCount(page);
    const announced = announcedEnd || announcedStart;
    const rows = [...harvested.values()];
    console.log(
      `Récolte : ${rows.length} lignes de données uniques, ${groupLabels.size} en-têtes de groupe vus, ` +
        `compte annoncé ${announced} (début ${announcedStart}, fin ${announcedEnd})` +
        (announced ? ` — ratio ${(rows.length / announced).toFixed(3)}` : '')
    );
    if (!announced) {
      throw new Error('compte annoncé introuvable au pied de page : complétude invérifiable');
    }
    if (rows.length < announced * MIN_HARVEST_RATIO) {
      throw new Error(
        `récolte manifestement incomplète : ${rows.length} lignes pour ${announced} entrées annoncées ` +
          `(seuil ${MIN_HARVEST_RATIO})`
      );
    }
    return { headers, columnMap, rows, announced };
  } finally {
    await page.close().catch(() => {});
  }
}

// Heure murale actuelle à Toronto, comme Date « calculatrice » (UTC),
// pour la comparer aux heures murales publiées sans décalage de fuseau.
function torontoWallNow() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date());
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return new Date(Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute')));
}

function wallLabel(str) {
  const date = parseWallTime(str);
  if (!date) return null;
  return (
    `${date.toLocaleDateString('fr-CA', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })}` +
    ` • ${str.slice(11)}`
  );
}

async function main() {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  let scraped = null;
  let lastError = null;
  try {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        scraped = await scrapeOnce(browser);
        break;
      } catch (error) {
        lastError = error;
        console.error(`Tentative ${attempt}/${MAX_ATTEMPTS} échouée :`, error.message);
      }
      if (attempt < MAX_ATTEMPTS) await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    }
  } finally {
    // Le navigateur est TOUJOURS fermé, même en cas d'erreur.
    await browser.close().catch(() => {});
  }

  if (!scraped) {
    console.error('Échec du scrape après', MAX_ATTEMPTS, 'tentatives :', lastError?.message);
    console.error('data/vessels.json est conservé tel quel (anciennes données).');
    process.exit(1);
  }

  const seen = new Set();
  let vessels = [];
  const rejected = { 'no-name': 0, 'no-route': 0, 'no-berth-leg': 0, 'non-commercial': 0, duplicate: 0 };
  for (const cells of scraped.rows) {
    const { vessel, reason } = parseRow(cells, scraped.columnMap);
    if (!vessel) {
      if (reason in rejected) rejected[reason] += 1;
      continue;
    }
    if (seen.has(vessel.id)) {
      rejected.duplicate += 1;
      continue;
    }
    seen.add(vessel.id);
    vessels.push(vessel);
  }
  vessels.sort((a, b) =>
    String(a.movementTime || a.orderTime || '9999').localeCompare(
      String(b.movementTime || b.orderTime || '9999')
    )
  );

  console.log(
    `Manœuvres à quai TRV/BEC : ${vessels.length} ` +
      `(${vessels.filter((v) => v.movement === 'arrival').length} arrivées, ` +
      `${vessels.filter((v) => v.movement === 'departure').length} départs, ` +
      `${vessels.filter((v) => v.movement === 'shift').length} déplacements) ` +
      `sur ${scraped.rows.length} lignes récoltées / ${scraped.announced} annoncées`
  );
  console.log('Rejetées :', JSON.stringify(rejected));

  if (vessels.length === 0) {
    console.error(
      '0 manœuvre à quai malgré une grille complète : résultat anormal, ' +
        'data/vessels.json est conservé, rien n’est écrasé.'
    );
    process.exit(1);
  }

  // Horizon, sur les mouvements gardés seulement. Deux heures distinctes,
  // parce qu'elles ne disent pas la même chose : la dernière heure
  // d'ORDRE est jusqu'où e-fiche publie ; une arrivée estimée
  // (ordre + transit) peut tomber plus tard sans que e-fiche ait rien
  // publié jusque-là.
  const orderTimes = vessels.map((v) => v.orderTime).filter(Boolean).sort();
  const movementTimes = vessels.map((v) => v.movementTime).filter(Boolean).sort();
  const latestOrderTime = orderTimes.length ? orderTimes[orderTimes.length - 1] : null;
  const latestMovementTime = movementTimes.length ? movementTimes[movementTimes.length - 1] : null;
  const latestOrderDate = parseWallTime(latestOrderTime);
  const windowEnd = new Date(torontoWallNow().getTime() + 48 * 3600 * 1000);
  const covers48h = latestOrderDate ? latestOrderDate.getTime() >= windowEnd.getTime() : false;
  const horizon = {
    windowHours: 48,
    latestOrderTime,
    latestOrderLabel: wallLabel(latestOrderTime),
    latestMovementTime,
    latestMovementLabel: wallLabel(latestMovementTime),
    covers48h,
    note: latestOrderTime
      ? `Dernier ordre TRV/BEC publié par e-fiche : ${wallLabel(latestOrderTime)} (heure de Trois-Rivières). ` +
        'Les heures d’arrivée estimées (ordre + transit) peuvent tomber plus tard ; ' +
        (covers48h
          ? 'les ordres publiés couvrent au moins 48 h.'
          : 'les ordres publiés ne couvrent pas 48 h, d’autres manœuvres peuvent s’ajouter.')
      : 'Aucune heure d’ordre TRV/BEC publiée par e-fiche pour le moment.',
  };
  console.log('Horizon e-fiche :', JSON.stringify(horizon));

  // Suivi des entrées en Prospect : état persistant relu du dépôt,
  // mis à jour avec ce run, réécrit pour le prochain. Une seule heure
  // d'observation pour tout le run, la même que updatedAt.
  const observedAt = new Date().toISOString();
  const prospect = updateProspectHistory(loadProspectState(), vessels, observedAt);
  vessels = prospect.vessels;
  console.log(
    `Suivi prospects : ${prospect.stats.tracked} manœuvre(s) suivie(s), ` +
      `${prospect.stats.newEntries} nouvelle(s), ` +
      `${prospect.stats.prospectTransitions} entrée(s) en Prospect ce run, ` +
      `${prospect.stats.pruned} élaguée(s)` +
      (prospect.bootstrap ? ' (amorçage du suivi)' : '')
  );

  // Orientation au quai / 180° : après les prospects, avant
  // l'échantillonnage (les échantillons portent turn180).
  const orientations = updateOrientations(loadOrientationState(), vessels, observedAt);
  vessels = orientations.vessels;
  console.log(
    `Orientations : ${orientations.stats.tracked} navire(s) à quai suivi(s), ` +
      `${orientations.stats.knownDepartures} départ(s) avec sens connu, ` +
      `${orientations.stats.turn180} avec 180° à faire, ` +
      `${orientations.stats.pruned} élaguée(s)` +
      (orientations.bootstrap ? ' (amorçage)' : '')
  );

  // Échantillonnage 1/2 tugs : même heure d'observation, météo
  // Open-Meteo en meilleur effort. Tout échec ici est absorbé : le
  // robot publie vessels.json quoi qu'il arrive.
  let sampleState = null;
  try {
    const weather = await fetchWeather();
    const sampling = updateSamples(loadSampleState(), vessels, observedAt, weather);
    sampleState = sampling.state;
    console.log(
      `Échantillonnage tugs : ${sampling.stats.total} échantillon(s) au total, ` +
        `${sampling.stats.created} créé(s), ${sampling.stats.updated} mis à jour, ` +
        `${sampling.stats.finalized} finalisé(s), ${sampling.stats.pruned} élagué(s), ` +
        `${sampling.stats.withWeather} avec météo fraîche` +
        (sampling.bootstrap ? ' (amorçage)' : '')
    );
  } catch (error) {
    console.warn(`Échantillonnage tugs échoué ce run (${error.message}) : vessels.json publié quand même.`);
  }

  const now = new Date().toLocaleTimeString('fr-CA', {
    timeZone: 'America/Toronto',
    hour: '2-digit',
    minute: '2-digit',
  });
  fs.mkdirSync('data', { recursive: true });
  // Écritures atomiques (fichier temporaire + renommage) : un robot tué
  // en pleine écriture ne laisse ni JSON tronqué ni état corrompu.
  const writeJsonAtomic = (file, data) => {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
    fs.renameSync(tmp, file);
  };
  writeJsonAtomic(PROSPECT_HISTORY_FILE, prospect.state);
  writeJsonAtomic(ORIENTATIONS_FILE, orientations.state);
  if (sampleState) writeJsonAtomic(SAMPLES_FILE, sampleState);
  writeJsonAtomic(
    OUT_FILE,
      {
        updatedAt: observedAt,
        updatedLabel: `Auto • ${now}`,
        source: 'e-fiche — Pilotage Saint-Laurent (APL)',
        sourceUrl: EFICHE_URL,
        count: vessels.length,
        // Preuve de complétude de cette lecture, pour les logs et le diagnostic.
        harvest: { rows: scraped.rows.length, announced: scraped.announced },
        horizon,
        vessels,
      }
  );
  console.log(
    `Écrit ${vessels.length} manœuvres dans ${OUT_FILE} et le suivi prospects dans ${PROSPECT_HISTORY_FILE}`
  );
}

// Exécuté seulement en ligne de commande ; un import (test de parsing)
// ne lance ni navigateur ni réseau.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
