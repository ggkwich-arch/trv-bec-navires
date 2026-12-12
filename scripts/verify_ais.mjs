// Vérification AIS automatique — AISStream.io (gratuit, côté serveur seulement).
//
// Principe (amélioré le 2026-12-11, idée de Gordon : « les trouver peu
// importe où ils sont ») : on écoute le flux AIS en direct sur tout le
// Saint-Laurent utile — Montréal jusqu'en aval des Escoumins — au lieu
// d'une petite boîte autour de TRV/BEC, et on note lesquels des navires
// d'e-fiche (data/vessels.json) sont réellement vus, avec position,
// vitesse et cap réels, une distance approximative LE LONG DU FLEUVE
// jusqu'au port de la manœuvre, et une ETA AIS quand elle est défendable.
// Le résultat va dans data/ais_verification.json.
//
// ⚠️ FERMETURE ANNONCÉE : la documentation officielle d'AISStream
// (https://aisstream.io/documentation, lue le 2026-12-11) annonce que
// le service ferme le 31 décembre 2026 (UTC) et que l'API deviendra
// inaccessible. Ce script est tolérant aux échecs (statut honnête, robot
// jamais planté), donc l'app continuera sur l'e-fiche seule, mais il
// faudra une autre source AIS pour garder ces badges en 2027.
//
// Protocole vérifié dans cette même documentation :
// - wss://stream.aisstream.io/v0/stream, abonnement JSON complet dans les
//   3 secondes, BoundingBoxes requis (paires de coins lat/lon),
//   FilterMessageTypes optionnel, permessage-deflate recommandé (limites
//   de bande passante sur les connexions non compressées depuis sept. 2026).
// - Chaque message : MessageType, MetaData normalisé (MMSI, ShipName,
//   Latitude, Longitude — donc le NOM est là même sur un PositionReport,
//   pas besoin d'attendre les données statiques), et Message.<Type>.
// - PositionReport : Sog (nœuds), Cog (degrés), TrueHeading,
//   NavigationalStatus, Latitude/Longitude, Valid.
// - Limites : 3 connexions par compte et par IP, aucun SLA, événements
//   non rejoués. Un robot aux 15 minutes avec UNE connexion est loin des
//   limites ; la couverture réelle (récepteurs terrestres bénévoles)
//   reste inconnue avant un vrai run.
//
// SÉCURITÉ :
// - La clé se lit UNIQUEMENT dans AISSTREAM_API_KEY. Jamais dans ce
//   fichier, jamais dans un .env commité, jamais journalisée (compteurs
//   seulement). Dans GitHub Actions elle arrive par le secret du dépôt.
// - Serveur seulement : la doc interdit les connexions directes depuis un
//   navigateur, et la clé ne doit pas quitter le serveur.
//
// ÉCHEC TOLÉRANT : clé absente, connexion impossible, aucun navire vu, ou
// vessels.json illisible — dans tous les cas on écrit un
// data/ais_verification.json avec statut et raison, code de sortie 0.
// L'e-fiche reste la source principale ; l'AIS est un supplément.
//
// Usage : AISSTREAM_API_KEY=... node scripts/verify_ais.mjs
// Sortie : data/ais_verification.json
//
// Les fonctions pures sont exportées et « ws » n'est importé que dans
// main() : un test isolé peut importer ce fichier sans réseau ni clé.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VESSELS_FILE = path.join('data', 'vessels.json');
const OUT_FILE = path.join('data', 'ais_verification.json');
const AISSTREAM_URL = 'wss://stream.aisstream.io/v0/stream';

// Durée d'écoute : 180 s. Un commercial classe A en mouvement émet une
// position toutes les quelques secondes, mais à l'ancre ou à quai c'est
// environ toutes les 3 minutes — les 75 s d'avant pouvaient donc manquer
// un navire amarré même en pleine zone (cas vécu le 2026-12-11 au TRV17,
// même si la couverture peut aussi être en cause). Le nom vient du
// MetaData de chaque PositionReport, donc pas besoin d'attendre les
// données statiques (~6 min). 3 minutes d'écoute par run aux ~15 minutes
// reste raisonnable ; le workflow laisse 5 minutes à cette étape.
export const LISTEN_MS = 180_000;

// Boîtes d'écoute : le fleuve de Montréal à Matane, en quatre boîtes qui
// suivent son coude plutôt qu'un immense rectangle (débit raisonnable :
// on ne prend ni les Grands Lacs, ni le golfe entier, ni la côte est).
// Coordonnées approximatives, coins [lat, lon] :
//  1. Montréal → Deschaillons (TRV/BEC dedans)
//  2. Deschaillons → Charlevoix (Québec, île d'Orléans)
//  3. Saguenay + Tadoussac (le fjord, d'où viennent parfois des navires)
//  4. Les Escoumins → Matane/Baie-Comeau (l'estuaire, les deux rives)
export const BOUNDING_BOXES = [
  [[45.35, -73.85], [46.75, -71.95]],
  [[46.45, -72.35], [47.95, -69.85]],
  [[47.95, -71.35], [48.65, -69.45]],
  [[47.9, -70.0], [49.65, -66.9]],
];

// Ligne de chenal grossière, d'amont en aval, pour une distance LE LONG
// DU FLEUVE. Une distance à vol d'oiseau sous-estime sur un fleuve qui
// serpente (Québec → TRV, par exemple). Méthode : on projette la position
// AIS sur le segment le plus proche de cette polyligne, la distance est
// l'écart de chaînage jusqu'au port + l'écart latéral au chenal. C'est
// approximatif à quelques kilomètres près (points espacés, chenal réel
// plus sinueux, Saguenay sans branche propre : un navire dans le fjord
// est projeté vers Tadoussac et sa distance est sous-estimée) —
// l'interface l'étiquette « ~ » et « approximative ».
export const CHANNEL = [
  ['Montréal', 45.56, -73.52],
  ['Repentigny', 45.74, -73.42],
  ['Contrecœur', 45.87, -73.2],
  ['Sorel', 46.06, -73.04],
  ['Lac Saint-Pierre', 46.2, -72.84],
  ['Pointe-du-Lac', 46.28, -72.68],
  ['TRV', 46.35, -72.55],
  ['BEC', 46.33, -72.43],
  ['Batiscan', 46.5, -72.24],
  ['Deschaillons', 46.57, -72.09],
  ['Portneuf', 46.69, -71.88],
  ['Neuville', 46.72, -71.6],
  ['Ponts de Québec', 46.75, -71.28],
  ['Québec', 46.83, -71.17],
  ['Île d’Orléans', 47.02, -70.88],
  ['Baie-Saint-Paul', 47.3, -70.5],
  ['Île aux Coudres', 47.46, -70.3],
  ['La Malbaie', 47.66, -70.1],
  ['Tadoussac', 48.14, -69.72],
  ['Les Escoumins', 48.32, -69.4],
  ['Estuaire (Forestville)', 48.66, -68.9],
  ['Estuaire (Baie-Comeau)', 48.88, -68.25],
  ['Matane', 49.08, -67.5],
];

const EARTH_KM = 6371;
const KNOT_KMH = 1.852;
// En deçà, un navire ne « vient » pas vers le port : manœuvre de quai,
// dérive au mouillage, bruit GPS. Au-dessus de 75° d'écart entre le cap
// AIS et la direction du chenal vers le port, il ne s'en approche pas
// (75° laisse de la place aux coudes du fleuve et à notre polyligne
// grossière, tout en rejetant un navire qui s'éloigne franchement).
export const MIN_ETA_SPEED_KNOTS = 1.5;
export const MAX_COURSE_DEVIATION_DEG = 75;
export const IN_PORT_KM = 3;
export const MAX_SIGNAL_AGE_MIN = 20;

export function normaliseName(name) {
  return String(name || '')
    .toUpperCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Z0-9]/g, '');
}

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

export function haversineKm(lat1, lon1, lat2, lon2) {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.sqrt(a));
}

export function bearingDeg(lat1, lon1, lat2, lon2) {
  const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lon2 - lon1));
  return (((Math.atan2(y, x) * 180) / Math.PI) % 360 + 360) % 360;
}

// Chaînage (km depuis Montréal) de chaque point du chenal, calculé une fois.
const CHAINAGE = CHANNEL.reduce((acc, point, i) => {
  if (i === 0) return [0];
  const [, lat, lon] = point;
  const [, pLat, pLon] = CHANNEL[i - 1];
  acc.push(acc[i - 1] + haversineKm(pLat, pLon, lat, lon));
  return acc;
}, []);

export function portChainageKm(port) {
  const i = CHANNEL.findIndex(([name]) => name === port);
  return i === -1 ? null : CHAINAGE[i];
}

// Projette une position sur la polyligne du chenal (plan local en km,
// assez exact à cette échelle). Retourne le chaînage du point projeté,
// l'écart latéral, et où on est dans la polyligne.
export function projectOnChannel(lat, lon) {
  let best = null;
  for (let i = 0; i < CHANNEL.length - 1; i++) {
    const [, aLat, aLon] = CHANNEL[i];
    const [, bLat, bLon] = CHANNEL[i + 1];
    const kx = 111.32 * Math.cos(toRad((aLat + bLat) / 2));
    const ky = 110.57;
    const ax = 0;
    const ay = 0;
    const bx = (bLon - aLon) * kx;
    const by = (bLat - aLat) * ky;
    const px = (lon - aLon) * kx;
    const py = (lat - aLat) * ky;
    const len2 = bx * bx + by * by;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, (px * bx + py * by) / len2));
    const crossKm = Math.hypot(px - t * bx, py - t * by);
    if (!best || crossKm < best.crossKm) {
      best = {
        segment: i,
        t,
        crossKm,
        chainageKm: CHAINAGE[i] + t * (CHAINAGE[i + 1] - CHAINAGE[i]),
        latitude: aLat + t * (bLat - aLat),
        longitude: aLon + t * (bLon - aLon),
        ax,
        ay,
      };
    }
  }
  return best;
}

// Cap à suivre le long du chenal, depuis la projection, vers le port.
function channelBearingToward(projection, targetChainageKm) {
  const downstream = targetChainageKm >= projection.chainageKm;
  let i = downstream ? projection.segment + 1 : projection.segment;
  // Si le prochain point est collé sur nous, vise le suivant : un cap
  // calculé sur 200 m ne veut rien dire.
  while (
    i > 0 &&
    i < CHANNEL.length - 1 &&
    haversineKm(projection.latitude, projection.longitude, CHANNEL[i][1], CHANNEL[i][2]) < 1
  ) {
    i += downstream ? 1 : -1;
  }
  const [, lat, lon] = CHANNEL[Math.max(0, Math.min(CHANNEL.length - 1, i))];
  return bearingDeg(projection.latitude, projection.longitude, lat, lon);
}

function angleDiffDeg(a, b) {
  const d = Math.abs(((a - b) % 360 + 360) % 360);
  return d > 180 ? 360 - d : d;
}

// Distance approximative le long du fleuve + ETA AIS si défendable.
// L'ETA suppose la vitesse AIS du moment tenue jusqu'au port : elle
// ignore le changement de pilote, les ralentissements, la marée, un
// mouillage d'attente et l'accostage. Utile pour voir si un navire est
// en avance ou en retard sur l'e-fiche, pas une heure de manœuvre.
export function assessAis(expected, seen, checkedAt = new Date()) {
  const none = { distanceKm: null, etaAt: null, etaUnavailableReason: null };
  if (!seen) return none;
  if (typeof seen.latitude !== 'number' || typeof seen.longitude !== 'number') {
    return { ...none, etaUnavailableReason: 'position AIS inconnue' };
  }
  const target = portChainageKm(expected.port === 'BEC' ? 'BEC' : 'TRV');
  const projection = projectOnChannel(seen.latitude, seen.longitude);
  const distanceKm =
    Math.round((Math.abs(target - projection.chainageKm) + projection.crossKm) * 10) / 10;
  const noEta = (reason) => ({ distanceKm, etaAt: null, etaUnavailableReason: reason });

  if (expected.movement === 'departure') {
    return noEta('départ : pas d’heure d’arrivée à estimer');
  }
  if (distanceKm <= IN_PORT_KM) return noEta('déjà dans la zone du port');
  if (seen.navigationalStatus === 1) return noEta('à l’ancre selon l’AIS');
  if (seen.navigationalStatus === 5) return noEta('amarré selon l’AIS');
  const seenAt = new Date(seen.lastSeenAt);
  if (Number.isNaN(seenAt.getTime())) return noEta('heure du signal AIS illisible');
  if ((checkedAt.getTime() - seenAt.getTime()) / 60000 > MAX_SIGNAL_AGE_MIN) {
    return noEta('signal AIS trop vieux');
  }
  if (typeof seen.speedKnots !== 'number') return noEta('vitesse AIS inconnue');
  if (seen.speedKnots < MIN_ETA_SPEED_KNOTS) {
    return noEta(`presque immobile (${seen.speedKnots} nœuds)`);
  }
  if (typeof seen.course !== 'number') return noEta('cap AIS inconnu');
  const toward = channelBearingToward(projection, target);
  if (angleDiffDeg(seen.course, toward) > MAX_COURSE_DEVIATION_DEG) {
    return noEta('ne semble pas se diriger vers le port');
  }
  const hours = distanceKm / (seen.speedKnots * KNOT_KMH);
  return {
    distanceKm,
    etaAt: new Date(seenAt.getTime() + hours * 3600_000).toISOString(),
    etaUnavailableReason: null,
  };
}

/* ---------- Lecture des messages AISStream ---------- */

function validNumber(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? value
    : null;
}

// Extrait une observation d'un message, ou null. Tolère les variantes de
// casse vues dans la doc et dans le flux (Latitude/latitude, time_utc
// absent de l'exemple officiel : repli sur l'heure de réception).
export function parseAisMessage(parsed, receivedAt = new Date()) {
  if (!parsed || typeof parsed !== 'object') return null;
  const type = parsed.MessageType;
  if (type !== 'PositionReport' && type !== 'ShipStaticData') return null;
  const meta = parsed.MetaData || {};
  const report = parsed.Message?.PositionReport || {};
  const staticData = parsed.Message?.ShipStaticData || {};
  if (type === 'PositionReport' && report.Valid === false) return null;

  const mmsi =
    validNumber(meta.MMSI, 1, 999999999) ??
    validNumber(report.UserID, 1, 999999999) ??
    validNumber(staticData.UserID, 1, 999999999);
  const shipName = String(meta.ShipName || staticData.Name || '').replace(/@+$/g, '').trim();

  let observedAt = meta.time_utc ? new Date(meta.time_utc) : null;
  if (
    !observedAt ||
    Number.isNaN(observedAt.getTime()) ||
    observedAt.getTime() > receivedAt.getTime() + 5 * 60000
  ) {
    observedAt = receivedAt;
  }

  const latitude =
    validNumber(report.Latitude, -90, 90) ??
    validNumber(meta.Latitude, -90, 90) ??
    validNumber(meta.latitude, -90, 90);
  const longitude =
    validNumber(report.Longitude, -180, 180) ??
    validNumber(meta.Longitude, -180, 180) ??
    validNumber(meta.longitude, -180, 180);
  // 102,3 nœuds et 360° sont les codes AIS « non disponible » ; un
  // commercial du Saint-Laurent ne fait de toute façon pas 40 nœuds.
  const sog = type === 'PositionReport' ? validNumber(report.Sog, 0, 40) : null;
  const cog = type === 'PositionReport' ? validNumber(report.Cog, 0, 359.9) : null;

  return {
    type,
    mmsi,
    shipName,
    lastSeenAt: observedAt.toISOString(),
    latitude,
    longitude,
    speedKnots: sog === null ? null : Math.round(sog * 10) / 10,
    course: cog === null ? null : Math.round(cog),
    navigationalStatus:
      type === 'PositionReport' && Number.isInteger(report.NavigationalStatus)
        ? report.NavigationalStatus
        : null,
  };
}

// Collecteur : apparie par nom normalisé (ou MMSI si e-fiche un jour le
// fournit), apprend le MMSI d'un navire reconnu pour accepter ensuite
// ses positions même sans nom, et garde l'observation la plus récente
// PAR NAVIRE — pas par manœuvre. C'est ce qui corrige le bug connu :
// un navire avec deux tronçons gardés reçoit l'AIS sur les deux, parce
// que buildResult distribue l'observation du navire à chaque tronçon.
export function createAisCollector(expected) {
  const nameKeys = new Set(expected.map((v) => normaliseName(v.name)));
  const keyByMmsi = new Map(
    expected.filter((v) => v.mmsi).map((v) => [v.mmsi, normaliseName(v.name)])
  );
  const seenByName = new Map();
  let matchedMessages = 0;

  return {
    seenByName,
    get matchedMessages() {
      return matchedMessages;
    },
    ingest(parsed, receivedAt = new Date()) {
      const obs = parseAisMessage(parsed, receivedAt);
      if (!obs) return false;
      const byName = normaliseName(obs.shipName);
      const key = nameKeys.has(byName) ? byName : obs.mmsi ? keyByMmsi.get(obs.mmsi) : null;
      if (!key) return false;
      if (obs.mmsi) keyByMmsi.set(obs.mmsi, key);
      matchedMessages += 1;
      const previous = seenByName.get(key);
      // Un ShipStaticData (sans vitesse ni cap) ne doit jamais écraser
      // une vraie position ; sinon, la plus récente gagne.
      if (previous?.type === 'PositionReport' && obs.type !== 'PositionReport') return true;
      if (!previous || new Date(obs.lastSeenAt) >= new Date(previous.lastSeenAt)) {
        seenByName.set(key, obs);
      }
      return true;
    },
  };
}

/* ---------- Fichiers et résultat ---------- */

function nowLabel(date = new Date()) {
  return date.toLocaleTimeString('fr-CA', {
    timeZone: 'America/Toronto',
    hour: '2-digit',
    minute: '2-digit',
  });
}

// Lit les manœuvres attendues (e-fiche 1.4.2). Ne fait jamais échouer.
export function readExpectedVessels(file = VESSELS_FILE) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(data.vessels)) return [];
    return data.vessels.map((v) => ({
      id: v.id || normaliseName(v.name),
      name: v.name || 'NAVIRE',
      mmsi: typeof v.mmsi === 'number' ? v.mmsi : null,
      port: v.port === 'BEC' ? 'BEC' : 'TRV',
      movement: v.movement || null,
      berthCode: v.berthCode || null,
    }));
  } catch {
    return [];
  }
}

function writeResult(result) {
  fs.mkdirSync('data', { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(result, null, 2));
}

export function buildResult(status, reason, expected, seenByName, checkedAt = new Date()) {
  const vessels = expected.map((exp) => {
    const seen = seenByName.get(normaliseName(exp.name)) || null;
    const { distanceKm, etaAt, etaUnavailableReason } = assessAis(exp, seen, checkedAt);
    return {
      id: exp.id,
      name: exp.name,
      // MMSI appris du flux quand le navire a été vu, sinon celui
      // d'e-fiche (absent pour le moment), sinon null.
      mmsi: seen?.mmsi ?? exp.mmsi ?? null,
      confirmed: Boolean(seen),
      // Tout est null quand non confirmé : jamais de valeur inventée.
      lastSeenAt: seen ? seen.lastSeenAt : null,
      lastSeenLabel: seen
        ? new Date(seen.lastSeenAt).toLocaleString('fr-CA', { timeZone: 'America/Toronto' })
        : null,
      latitude: seen ? seen.latitude : null,
      longitude: seen ? seen.longitude : null,
      speedKnots: seen ? seen.speedKnots : null,
      course: seen ? seen.course : null,
      navigationalStatus: seen ? seen.navigationalStatus : null,
      // Distance approximative le long du fleuve jusqu'au port de CETTE
      // manœuvre, et ETA AIS seulement quand elle est défendable.
      distanceKm,
      etaAt,
      etaUnavailableReason,
    };
  });
  return {
    checkedAt: checkedAt.toISOString(),
    checkedLabel: `Auto • ${nowLabel(checkedAt)}`,
    status,
    statusReason: reason,
    // Zone écoutée, pour le diagnostic (remplace l'ancien « bbox »).
    boundingBoxes: BOUNDING_BOXES,
    listenSeconds: LISTEN_MS / 1000,
    confirmedCount: vessels.filter((v) => v.confirmed).length,
    expectedCount: expected.length,
    vessels,
  };
}

async function main() {
  const expected = readExpectedVessels();
  const apiKey = process.env.AISSTREAM_API_KEY || '';

  if (!apiKey) {
    writeResult(
      buildResult(
        'not_configured',
        'Clé AISStream absente : ajoute le secret AISSTREAM_API_KEY au dépôt (voir APPLIQUER.md).',
        expected,
        new Map()
      )
    );
    console.log('AISStream : clé absente — vérification non configurée, fichier écrit avec le statut.');
    return;
  }

  const { default: WebSocket } = await import('ws');
  const collector = createAisCollector(expected);
  let messageCount = 0;

  const done = await new Promise((resolve) => {
    let socket;
    let settled = false;
    try {
      // Compression demandée par la doc ; les trames restent du JSON UTF-8.
      socket = new WebSocket(AISSTREAM_URL, { perMessageDeflate: true });
    } catch (error) {
      console.error('AISStream : connexion impossible :', error.message);
      resolve('connection_failed');
      return;
    }

    const finish = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(listenTimer);
      clearTimeout(hardTimeout);
      try {
        socket.close();
      } catch {
        /* déjà fermé */
      }
      resolve(status);
    };

    const hardTimeout = setTimeout(() => finish('ok'), LISTEN_MS + 15_000);
    const listenTimer = setTimeout(() => finish('ok'), LISTEN_MS);

    socket.on('open', () => {
      // Abonnement complet tout de suite : la limite est de 3 secondes.
      socket.send(
        JSON.stringify({
          APIKey: apiKey,
          BoundingBoxes: BOUNDING_BOXES,
          FilterMessageTypes: ['PositionReport', 'ShipStaticData'],
        })
      );
    });

    socket.on('message', (data) => {
      messageCount += 1;
      let parsed;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        return; // trame non JSON : on l'ignore
      }
      collector.ingest(parsed);
    });

    socket.on('error', (error) => {
      console.error('AISStream : erreur de connexion :', error.message);
      finish('connection_failed');
    });

    socket.on('close', () => finish('ok'));
  });

  const seenByName = collector.seenByName;
  if (done === 'connection_failed' && seenByName.size === 0) {
    writeResult(
      buildResult(
        'connection_failed',
        'Connexion à AISStream impossible (réseau, clé invalide, ou service fermé — fermeture annoncée le 31 décembre 2026).',
        expected,
        seenByName
      )
    );
    console.log('AISStream : connexion impossible — fichier écrit avec le statut.');
    return;
  }
  const uniqueExpected = new Set(expected.map((v) => normaliseName(v.name))).size;
  const status = seenByName.size > 0 ? 'ok' : 'no_data';
  const reason =
    status === 'ok'
      ? `${seenByName.size} navire(s) d'e-fiche vu(s) par AIS sur le Saint-Laurent (Montréal à Matane).`
      : `Aucun navire d’e-fiche vu par AIS pendant l’écoute (${LISTEN_MS / 1000} s, Montréal à Matane) — couverture AIS gratuite limitée, navires à quai sans émission, ou l’e-fiche a changé.`;
  writeResult(buildResult(status, reason, expected, seenByName));
  console.log(
    `AISStream : ${messageCount} messages reçus, ${collector.matchedMessages} observation(s) de navires d’e-fiche, ` +
      `${seenByName.size}/${uniqueExpected} navire(s) confirmé(s) (${expected.length} manœuvre(s)) — fichier écrit.`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    // Dernier filet : on écrit quand même un fichier, on ne fait jamais
    // échouer le workflow à cause de la vérification AIS.
    console.error('AISStream : erreur inattendue :', error.message);
    try {
      writeResult(
        buildResult(
          'connection_failed',
          `Erreur inattendue pendant la vérification AIS : ${error.message}`,
          readExpectedVessels(),
          new Map()
        )
      );
    } catch {
      /* même l'écriture a échoué : on ne bloque pas le workflow */
    }
  }
  process.exit(0);
}
