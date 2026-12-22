/************************************************************************
 * WFM — WEB APP « PLANNING FORMATION » · backend
 *
 * Fichiers du projet :
 *   Code.gs        → pipeline (dailyUpdate…)
 *   WebApp.gs      → ce fichier
 *   Index.html     → écran des site managers
 *   Admin.html     → écran WFM (validation + calendrier + tableau de bord)
 *   Confirm.html   → page de confirmation du demandeur
 *   TeamLead.html  → calendrier et déclarations des team leaders
 *   Dashboard.html → tableau de bord partagé (Admin + Index)
 *
 * v-audit :
 *   • Paramètres d'URL filtrés (liste blanche) avant injection dans les pages
 *   • Fonctions de maintenance réservées au WFM
 *   • Statut lu par libellé (le refus n'écrase plus les agrégats)
 *   • Confirmation idempotente : jamais d'invitations en double
 *   • Suppression d'une séance = cette séance seulement (pas toute la série)
 *   • Identifiants uniques même à la même seconde
 *   • Slack : un webhook mort est détecté
 *   • Tableau de bord : indicateurs corrigés et simplifiés
 ************************************************************************/

const CFG = {
  SH_EXPERTS: 'Experts',
  SH_PARAMS: 'Paramètres',
  SH_REQUESTS: 'Demandes',
  SH_SESSIONS: 'Sessions',
  SH_EMAILS: 'Emails',        // corrections manuelles nom → adresse
  TITLE: 'Planning formation',
  TZ: Session.getScriptTimeZone(),
};

const DEFAULT_PARAMS = [
  ['Jours autorisés (1=lun … 7=dim)', '2,3,4', 'Jours de formation par défaut'],
  ['Heure de début', '09:00', 'Début par défaut — surchargeable par le WFM'],
  ['Heure de fin', '18:00', 'Fin par défaut — surchargeable par le WFM'],
  ['Max même agrégat / groupe', '1',
   'Dans UNE séance : combien de personnes du même agrégat peuvent être ensemble'],
  ['Max groupes / jour (0 = auto)', '0', '0 = autant que la plage horaire le permet'],
  ['Concurrence agrégat — % effectif', '15',
   'Absences simultanées tolérées, en % de l\'effectif de l\'agrégat (toutes formations)'],
  ['Concurrence agrégat — minimum', '1', 'Plancher quand le % donne moins de 1'],
  ['Emails admin', '', 'Qui peut valider les plannings (séparés par des virgules)'],
  ['Format email', '{prenom}.{nom}@example.com', 'Gabarit de reconstruction des adresses'],
  ['Lieu par défaut', 'Visio', 'Lieu inscrit sur les invitations agenda'],
  ['ID Calendrier',
   '',
   'Agenda dédié aux formations — vide = agenda personnel du propriétaire'],
  ['Webhook Slack', '', 'URL du webhook entrant — vide = aucune notification Slack'],
  ['Calendrier — heure début', '08:00', 'Bornes AFFICHÉES du calendrier (≠ règle de planification)'],
  ['Calendrier — heure fin', '19:00', 'Bornes affichées du calendrier'],
  ['Envoyer les invitations', 'OUI', 'NON = mode test, aucun agenda touché'],
  ['Pause déjeuner par défaut', '12:30-13:30', 'Horaires proposés quand une pause déjeuner est demandée'],
];

/* ===================== CACHE ===================== */
/*
 * MEMO  → mémoire de l'exécution en cours
 * CACHE → CacheService, partagé entre exécutions (15 min)
 * dailyUpdate() vide le cache automatiquement.
 */
var MEMO = {};
var CACHE_TTL = 900; // 15 min

function cacheGet_(key, ttl, producer) {
  if (MEMO[key] !== undefined) return MEMO[key];
  const c = CacheService.getScriptCache();
  const hit = c.get(key);
  if (hit) {
    try { return (MEMO[key] = JSON.parse(hit)); } catch (e) { /* cache corrompu */ }
  }
  const val = producer();
  MEMO[key] = val;
  try { c.put(key, JSON.stringify(val), ttl || CACHE_TTL); } catch (e) { /* > 100 Ko */ }
  return val;
}

/** À lancer après avoir modifié l'onglet Paramètres (dailyUpdate le fait seul). */
function invalidateCache() {
  assertMaintenance_();
  CacheService.getScriptCache().removeAll(['wfm_experts', 'wfm_params', 'wfm_heads']);
  MEMO = {};
  Logger.log('🧹 Cache vidé.');
}

/* ===================== ROUTAGE ===================== */

function doGet(e) {
  const p = (e && e.parameter) || {};
  let page = 'Index';
  if (p.page === 'admin' && isAdmin_()) page = 'Admin';
  if (p.page === 'confirm') page = 'Confirm';
  if (p.page === 'tl') page = 'TeamLead';

  const tpl = HtmlService.createTemplateFromFile(page);
  // Liste blanche : ces valeurs sont injectées telles quelles dans les pages.
  // Tout ce qui ne ressemble pas à un identifiant ou à un jeton est écarté
  // (protection contre l'injection de script via un lien piégé).
  const rawId = String(p.id || p.req || '');
  tpl.reqId = /^(REQ|TL|MAN)-[\w-]+$/.test(rawId) ? rawId : '';
  const rawTok = String(p.token || '');
  tpl.token = /^[a-f0-9]{16}$/.test(rawTok) ? rawTok : '';
  // « chg » et non « c » : Apps Script réserve les paramètres c et sid (page d'erreur Drive).
  const rawChg = String(p.chg || '');
  tpl.change = /^[a-f0-9]{12}$/.test(rawChg) ? rawChg : '';

  // Données calculées avec la page (un ou deux allers-retours serveur de moins à l'ouverture).
  // Chaque bloc est facultatif : en cas d'erreur, la page les recharge elle-même.
  const boot = {};
  const essai = function (cle, fn) {
    try { boot[cle] = fn(); } catch (err) { Logger.log('boot ' + cle + ' : ' + err.message); }
  };
  if (page === 'Admin') {
    essai('listRequests', function () { return listRequests(null); });
    if (tpl.reqId) essai('proposal', function () { return buildProposal(tpl.reqId, null); });
  } else if (page === 'Index') {
    essai('rules', getSchedulingRules);
    essai('experts', getExperts);
  } else if (page === 'TeamLead') {
    essai('types', getTLTypes);
    essai('week', function () {
      const auj = new Date();
      return getWeekTL(fmtDateObj_(addDays_(auj, 1 - isoDow_(auj))));
    });
  }
  // JSON injecté dans un <script> : on neutralise « </script> » et les séparateurs de ligne.
  tpl.boot = JSON.stringify(boot).replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

  return tpl
    .evaluate()
    .setTitle(CFG.TITLE)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/** Injecte un fichier HTML dans un autre : <?!= include_('Dashboard') ?> */
function include_(nom) {
  return HtmlService.createHtmlOutputFromFile(nom).getContent();
}

/* ===================== CONTRÔLE D'ACCÈS ===================== */

function adminEmails_() {
  const p = getParamsRaw_();
  const liste = String(p['Emails admin'] || '').split(',')
    .map(function (s) { return s.trim().toLowerCase(); }).filter(Boolean);
  // Le propriétaire du script est toujours autorisé : impossible de se verrouiller dehors.
  const proprio = (Session.getEffectiveUser().getEmail() || '').toLowerCase();
  if (proprio && liste.indexOf(proprio) === -1) liste.push(proprio);
  return liste;
}

function isAdmin_() {
  if (MEMO.isAdmin !== undefined) return MEMO.isAdmin;
  const moi = (Session.getActiveUser().getEmail() || '').toLowerCase();
  return (MEMO.isAdmin = !!moi && adminEmails_().indexOf(moi) !== -1);
}

function assertAdmin_() {
  if (!isAdmin_()) throw new Error('Accès réservé au WFM.');
}

/**
 * Fonctions de maintenance (reset, cache, tests, pipeline).
 * Toute fonction sans « _ » final peut être appelée depuis un navigateur via
 * google.script.run : sans cette garde, n'importe qui dans le domaine
 * pourrait les déclencher avec les droits du propriétaire.
 * Passent : un admin, l'éditeur Apps Script, un trigger (identité vide ou propriétaire).
 * ⚠️ Repose sur un accès « DOMAIN » : à revoir si la web app s'ouvre à « ANYONE ».
 */
function assertMaintenance_() {
  const moi = (Session.getActiveUser().getEmail() || '').toLowerCase();
  if (moi && !isAdmin_()) throw new Error('Accès réservé au WFM.');
}

/* ===================== ÉCRITURES CONCURRENTES ===================== */

var LOCK_DEPTH = 0;

/**
 * Sérialise les écritures : deux déclarations simultanées ne s'écrasent plus.
 * Réentrant : une fonction déjà sous verrou peut appeler un utilitaire qui
 * se verrouille lui-même (setRequestStatus_…) sans se bloquer.
 * Règle : toute écriture par numéro de ligne relit la feuille DANS le verrou.
 * attenteMs : plus long quand l'écriture suit un effet déjà visible (invitations
 * envoyées) et qu'un échec laisserait la demande à moitié traitée.
 */
function withLock_(fn, attenteMs) {
  if (LOCK_DEPTH > 0) return fn();
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(attenteMs || 20000)) {
    throw new Error('Le système est occupé, réessaie dans quelques secondes.');
  }
  LOCK_DEPTH++;
  try {
    return fn();
  } finally {
    LOCK_DEPTH--;
    lock.releaseLock();
  }
}

/* ===================== SAISIES → CLASSEUR ===================== */

/**
 * Neutralise une valeur saisie avant écriture dans le classeur.
 * appendRow / setValues interprètent « =… », « +… », « -… », « @… » comme une
 * formule : =IMAGE("https://…"&Experts!D:D) exfiltrerait le classeur.
 * L'apostrophe force le texte ; getValues() la retire à la lecture.
 */
function safeCell_(v) {
  if (typeof v !== 'string') return v;
  return /^[=+\-@\t\r]/.test(v) ? "'" + v : v;
}

/** Longueur maximale des champs libres (null si tout va bien). */
function tooLong_(champs) {
  for (let i = 0; i < champs.length; i++) {
    const c = champs[i];
    if (t_(c[1]).length > c[2]) return c[0] + ' : ' + c[2] + ' caractères maximum.';
  }
  return null;
}

/* ===================== IDENTITÉ DES PARTICIPANTS ===================== */

/** Clé de nom insensible à la casse et aux espaces multiples. */
function nameKey_(n) { return t_(n).toLowerCase().replace(/\s+/g, ' '); }

/**
 * Même personne ? Par ID agent quand les deux en ont un (deux homonymes restent
 * distincts) ; sinon repli sur le nom (lignes écrites avant l'ajout de l'ID).
 */
function samePerson_(a, b) {
  const ia = t_(a && a.id), ib = t_(b && b.id);
  if (ia && ib) return ia === ib;
  const na = nameKey_(a && a.name);
  return !!na && na === nameKey_(b && b.name);
}

/** Clé de dédoublonnage d'un participant. */
function personKey_(p) {
  const id = t_(p && p.id);
  return id ? 'id:' + id : 'nm:' + nameKey_(p && p.name);
}

/** Index de recherche « cette personne est-elle dans la liste ? » (même règle que samePerson_). */
function personIndex_(list) {
  const ids = {}, names = {};
  (list || []).forEach(function (p) {
    if (!p) return;
    const id = t_(p.id), nk = nameKey_(p.name);
    if (id) ids[id] = true;
    if (!nk) return;
    const e = names[nk] || (names[nk] = { anon: false });
    if (!id) e.anon = true;
  });
  return {
    has: function (m) {
      const id = t_(m && m.id), e = names[nameKey_(m && m.name)];
      if (id) return !!ids[id] || !!(e && e.anon);
      return !!e;
    },
  };
}

/** Index de la master list : site|équipe|nom → ID, nom → [ID], ID → fiche. */
function expertIdIndex_() {
  if (MEMO.idIdx) return MEMO.idIdx;
  const full = {}, byName = {}, byId = {};
  let liste = [];
  try { liste = getExperts(); } catch (e) { /* master list absente : pas d'ID */ }
  liste.forEach(function (p) {
    if (!p.id) return;
    const nk = nameKey_(p.name);
    full[p.site + '|' + p.team + '|' + nk] = p.id;
    (byName[nk] = byName[nk] || []).push(p.id);
    byId[p.id] = p;
  });
  return (MEMO.idIdx = { full: full, byName: byName, byId: byId });
}

/**
 * Complète chaque participant avec son ID agent, retrouvé dans la master list
 * (site + équipe + nom, puis nom seul s'il est unique). Les écrans n'envoient
 * que des noms : l'ID est attribué ici, côté serveur.
 * keepIds = false : un ID envoyé par le navigateur est ignoré (écrans ouverts
 * à tout le domaine) ; true : conservé (données relues par le WFM).
 */
function withIds_(members, keepIds) {
  const idx = expertIdIndex_();
  return (members || []).map(function (m) {
    if (!m || typeof m !== 'object') return m;
    const o = {};
    Object.keys(m).forEach(function (k) { o[k] = m[k]; });
    let id = keepIds ? t_(m.id) : '';
    if (!id) {
      id = idx.full[t_(m.site) + '|' + t_(m.team) + '|' + nameKey_(m.name)] || '';
      if (!id) {
        const l = idx.byName[nameKey_(m.name)];
        if (l && l.length === 1) id = l[0];
      }
    }
    if (id) o.id = id; else delete o.id;
    return o;
  });
}

/** Index d'une colonne de l'onglet Sessions par libellé (-1 si absente). */
function sessionCol_(sh, label) {
  const n = Math.max(1, sh.getLastColumn());
  return sh.getRange(1, 1, 1, n).getValues()[0]
    .map(function (h) { return String(h).trim(); }).indexOf(label);
}

/** Identifiant horodaté + suffixe aléatoire : unique même à la même seconde. */
function newId_(prefix) {
  return prefix + '-' + Utilities.formatDate(new Date(), CFG.TZ, 'yyyyMMdd-HHmmss')
    + '-' + Utilities.getUuid().replace(/-/g, '').slice(0, 4);
}

/* ===================== PARAMÈTRES ===================== */

function sheet_(name, headers) {
  if (MEMO['sh_' + name]) return MEMO['sh_' + name];
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    if (headers) {
      sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
      sh.setFrozenRows(1);
    }
  }
  MEMO['sh_' + name] = sh;
  return sh;
}

function getParamsRaw_() {
  return cacheGet_('wfm_params', CACHE_TTL, function () {
    const sh = sheet_(CFG.SH_PARAMS, ['Paramètre', 'Valeur', 'Explication']);
    if (sh.getLastRow() < 2) sh.getRange(2, 1, DEFAULT_PARAMS.length, 3).setValues(DEFAULT_PARAMS);
    const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
    const p = {};
    sh.getDataRange().getValues().slice(1).forEach(function (r) {
      const k = String(r[0]).trim();
      if (!k) return;
      // Une cellule « 11:00 » est stockée comme valeur horaire : on la formate.
      p[k] = (r[1] instanceof Date)
        ? Utilities.formatDate(r[1], tz, 'HH:mm')
        : String(r[1]).trim();
    });
    return p;
  });
}

function getParams() {
  const p = getParamsRaw_();
  const caps = {};
  Object.keys(p).forEach(function (k) {
    const m = k.match(/^Concurrence\s+—\s+(.+)$/);
    if (m) caps[m[1].trim()] = parseInt(p[k], 10);
  });
  return {
    days: (p['Jours autorisés (1=lun … 7=dim)'] || '2,3,4').split(',')
            .map(function (x) { return parseInt(x, 10); }).filter(Boolean),
    startMin: hhmmToMin_(p['Heure de début'] || '09:00'),
    endMin: hhmmToMin_(p['Heure de fin'] || '18:00'),
    maxSameAggPerGroup: Math.max(1, parseInt(p['Max même agrégat / groupe'] || '1', 10)),
    maxGroupsPerDay: Math.max(0, parseInt(p['Max groupes / jour (0 = auto)'] || '0', 10)),
    concurrencyPct: Math.max(1, parseInt(p['Concurrence agrégat — % effectif'] || '15', 10)),
    concurrencyMin: Math.max(1, parseInt(p['Concurrence agrégat — minimum'] || '1', 10)),
    capsByAgg: caps,
  };
}

/** Règles exposées à l'écran manager, pour que son estimation soit exacte. */
function getSchedulingRules() {
  const p = getParams();
  return {
    maxSameAggPerGroup: p.maxSameAggPerGroup,
    days: p.days,
    start: minToHhmm_(p.startMin),
    end: minToHhmm_(p.endMin),
    lunch: lunchDefault_(),
  };
}

/** Horaires de pause proposés par défaut (« 12:30-13:30 » dans Paramètres). */
function lunchDefault_() {
  const m = String(getParamsRaw_()['Pause déjeuner par défaut'] || '12:30-13:30')
    .match(/(\d{1,2}[:hH]\d{2})\s*[-–—]\s*(\d{1,2}[:hH]\d{2})/);
  return m ? { start: hhmm_(m[1]), end: hhmm_(m[2]) } : { start: '12:30', end: '13:30' };
}

/** {start:'12:30', end:'13:30'} → minutes ; null si absent ou incohérent. */
function lunchMinutes_(l) {
  if (!l || !l.start || !l.end) return null;
  const a = hhmmToMin_(l.start), b = hhmmToMin_(l.end);
  return b > a ? { start: a, end: b } : null;
}

/**
 * Découpe d'une séance autour de la pause déjeuner.
 *   • pas de chevauchement            → un bloc
 *   • démarre pendant la pause        → null (à décaler après la pause)
 *   • séance d'1 h ou moins           → null : jamais coupée, placée après la pause
 *   • séance plus longue              → deux blocs, avant et après la pause
 *     (sauf si moins de 30 min tiendraient avant : on décale après)
 */
function blocksFor_(start, dur, lunch) {
  const end = start + dur;
  if (!lunch || end <= lunch.start || start >= lunch.end) return [{ start: start, end: end }];
  if (start >= lunch.start) return null;
  const avant = lunch.start - start;
  if (dur <= 60 || avant < 30) return null;
  return [{ start: start, end: lunch.start },
          { start: lunch.end, end: lunch.end + (dur - avant) }];
}

/** Vérifie tous les blocs d'une séance (même contrôle que fits_, bloc par bloc). */
function fitsBlocks_(group, dateKey, blocks, booked, caps) {
  for (let i = 0; i < blocks.length; i++) {
    const t = fits_(group, dateKey, blocks[i].start, blocks[i].end, booked, caps);
    if (!t.ok) return t;
  }
  return { ok: true };
}

/** Enregistre une séance placée (un élément par bloc) et réserve ses créneaux. */
function placeBlocks_(placed, booked, g, dateKey, blocks, beyond) {
  blocks.forEach(function (b) {
    placed.push({ group: g.index, date: dateKey, start: minToHhmm_(b.start), end: minToHhmm_(b.end),
                  members: g.members, beyond: !!beyond });
    g.members.forEach(function (m) {
      booked.push({ dateKey: dateKey, start: b.start, end: b.end, agg: m.agg, name: m.name,
                    id: m.id });
    });
  });
}

/* ===================== EFFECTIF ===================== */

function getExperts() {
  return cacheGet_('wfm_experts', CACHE_TTL, readExperts_);
}

function readExperts_() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CFG.SH_EXPERTS);
  if (!sh) throw new Error('Onglet « Experts » introuvable. Lance dailyUpdate().');
  const out = [];
  sh.getDataRange().getValues().slice(1).forEach(function (r) {
    const site = t_(r[0]), team = t_(r[1]), agg = t_(r[2]), name = t_(r[3]);
    const act = String(r[4]).trim().toUpperCase();
    if (!site || !team || !name) return;
    if (r[4] === false || act === 'FALSE' || act === 'NON') return;
    // H/I : prénom et nom séparés (écrits par Code.gs) pour reconstruire l'adresse.
    out.push({ site: site, team: team, agg: agg || '—', name: name, id: t_(r[5]),
               first: t_(r[7]), last: t_(r[8]) });
  });
  if (!out.length) throw new Error('Aucun expert actif. Lance dailyUpdate().');
  return out;
}

function headcountByAgg_() {
  if (MEMO.heads) return MEMO.heads;
  const h = {};
  getExperts().forEach(function (p) { h[p.agg] = (h[p.agg] || 0) + 1; });
  return (MEMO.heads = h);
}

function capFor_(agg, params, heads) {
  if (params.capsByAgg[agg]) return params.capsByAgg[agg];
  const n = heads[agg] || 0;
  return Math.max(params.concurrencyMin, Math.round(n * params.concurrencyPct / 100));
}

/* ===================== DEMANDES ===================== */

const REQ_HEADERS = ['ID', 'Horodatage', 'Demandeur', 'Formation', 'Type de séance',
  'Durée (min)', 'Taille de groupe', 'Date début souhaitée', 'Date fin souhaitée',
  'Horaire souhaité', 'Jours souhaités', 'Team leaders', 'Commentaire',
  'Nb participants', 'Sites', 'Équipes', 'Agrégats', 'Statut', 'Participants (JSON)',
  // Ajouté en fin de liste : les index positionnels existants restent valides.
  'Lien e-learning', 'Note WFM', 'Récurrence', 'Plages horaires',
  // Choix du WFM à la validation : « Non » = aucune invitation agenda pour cette demande.
  'Invitations agenda',
  // Ce que le manager veut, dans ses mots (formulaire v2) : structure + phrase lisible.
  'Intention (JSON)', 'Résumé demande',
  // Fil des propositions, refus et confirmations (voir addHistory_).
  'Historique (JSON)'];

/** Lit un champ d'une demande par son libellé (jamais par position). */
function reqField_(req, label) {
  const i = REQ_HEADERS.indexOf(label);
  return i === -1 ? '' : t_(req[i]);
}

/**
 * Écrit une ligne en suivant l'en-tête RÉELLEMENT présent dans l'onglet.
 * Ajouter une colonne au code ne décale plus les lignes déjà enregistrées.
 */
function appendByHeader_(sh, headers, obj) {
  let head = sh.getLastRow() >= 1
    ? sh.getRange(1, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0]
        .map(function (h) { return String(h).trim(); })
    : [];

  const manquantes = headers.filter(function (h) { return head.indexOf(h) === -1; });

  if (!head.length || (sh.getLastRow() <= 1 && manquantes.length)) {
    sh.clear();
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
    head = headers.slice();
  } else if (manquantes.length) {
    sh.getRange(1, head.length + 1, 1, manquantes.length)
      .setValues([manquantes]).setFontWeight('bold');
    head = head.concat(manquantes);
  }

  const row = head.map(function (h) {
    return obj[h] === undefined ? '' : safeCell_(obj[h]);
  });
  sh.appendRow(row);
  return head;
}

function submitRequest(payload) {
  const err = validateRequest_(payload);
  if (err) throw new Error(err);

  const sh = sheet_(CFG.SH_REQUESTS, REQ_HEADERS);
  const id = newId_('REQ');
  // ID agent attribué côté serveur (un ID envoyé par le navigateur est ignoré).
  const ex = withIds_(payload.experts, false);
  const uniq = function (a) {
    return a.filter(function (v, i) { return a.indexOf(v) === i; }).sort().join(', ');
  };

  withLock_(function () {
    appendByHeader_(sh, REQ_HEADERS, {
      'ID': id,
      'Horodatage': new Date(),
      'Demandeur': Session.getActiveUser().getEmail() || '(inconnu)',
      'Formation': payload.formation,
      'Type de séance': payload.type,
      'Durée (min)': payload.duration,
      'Taille de groupe': payload.groupSize,
      'Date début souhaitée': payload.dateStart,
      'Date fin souhaitée': payload.dateEnd,
      'Horaire souhaité': payload.prefTime || '',
      'Jours souhaités': (payload.prefDays || []).join(','),
      'Team leaders': (payload.leaders || []).join(', '),
      'Commentaire': payload.comment || '',
      'Nb participants': ex.length,
      'Sites': uniq(ex.map(function (e) { return e.site; })),
      'Équipes': uniq(ex.map(function (e) { return e.site + '/' + e.team; })),
      'Agrégats': uniq(ex.map(function (e) { return e.agg; })),
      'Statut': 'À valider',
      'Participants (JSON)': JSON.stringify(ex),
      'Lien e-learning': t_(payload.link),
      'Récurrence': payload.repeat ? 'Chaque jour retenu' : '',
      'Intention (JSON)': payload.intent ? JSON.stringify(payload.intent) : '',
      'Résumé demande': t_(payload.summary),
    });
  });

  const aggs = uniq(ex.map(function (e) { return e.agg; }));
  const sites = uniq(ex.map(function (e) { return e.site; }));
  const requester = Session.getActiveUser().getEmail() || '(inconnu)';

  // Notifications non bloquantes : la demande est enregistrée même si
  // l'email ou Slack échoue.
  try { notifyAdminNewRequest_(id, payload, aggs, sites, requester); } catch (e) {
    Logger.log('⚠️ Email WFM non envoyé : ' + e.message);
  }
  try { notifyNewRequest_(id, payload, aggs, sites); } catch (e) {
    Logger.log('⚠️ Slack non envoyé : ' + e.message);
  }

  MEMO = {};
  return { ok: true, id: id, count: ex.length };
}

/**
 * Remet à zéro les onglets Demandes et Sessions (données de test).
 * À lancer depuis l'éditeur Apps Script. Irréversible.
 */
function resetRequestsAndSessions() {
  assertMaintenance_();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  [[CFG.SH_REQUESTS, REQ_HEADERS], [CFG.SH_SESSIONS, SESSION_HEADERS]].forEach(function (p) {
    const sh = ss.getSheetByName(p[0]);
    if (!sh) return;
    sh.clear();
    sh.getRange(1, 1, 1, p[1].length).setValues([p[1]]).setFontWeight('bold');
    sh.setFrozenRows(1);
    Logger.log('🧹 ' + p[0] + ' réinitialisé (' + p[1].length + ' colonnes).');
  });
  const props = PropertiesService.getScriptProperties();
  Object.keys(props.getProperties()).forEach(function (k) {
    if (k.indexOf('tok_') === 0) props.deleteProperty(k);
  });
  MEMO = {};
  Logger.log('✅ Terminé.');
}

function validateRequest_(p) {
  if (!p) return 'Requête vide.';
  if (!t_(p.formation)) return 'Le nom de la formation est obligatoire.';
  if (!t_(p.type)) return 'Le type de séance est obligatoire.';
  if (!p.experts || !p.experts.length) return 'Sélectionne au moins un participant.';
  if (!(p.duration >= 5)) return 'La durée doit être d\'au moins 5 minutes.';
  if (!(p.groupSize >= 1)) return 'Indique au moins 1 expert par groupe.';
  if (!p.dateStart || !p.dateEnd) return 'La période souhaitée est obligatoire.';
  if (p.dateEnd < p.dateStart) return 'La date de fin doit suivre la date de début.';
  const auj = Utilities.formatDate(new Date(), CFG.TZ, 'yyyy-MM-dd');
  if (p.dateStart < auj) return 'La période ne peut pas commencer dans le passé.';
  if (!p.leaders || !p.leaders.length) {
    return 'Indique au moins un team leader à mettre dans la boucle.';
  }
  const elearning = String(p.type).toLowerCase().indexOf('e-learning') === 0;
  if (elearning && !t_(p.link)) return 'Ajoute le lien vers le e-learning.';
  // Pour les autres types, le champ lien est masqué mais garde sa valeur : un
  // reste invalide ne doit pas bloquer une demande pour un champ invisible.
  if (!elearning && t_(p.link) &&
      (!/^https?:\/\//i.test(t_(p.link)) || t_(p.link).length > 500)) {
    p.link = '';
  }
  // Pour tous les types : un lien « javascript:… » serait affiché au WFM.
  if (t_(p.link) && !/^https?:\/\//i.test(t_(p.link))) {
    return 'Le lien doit commencer par http:// ou https://';
  }
  const long = tooLong_([['Nom de la formation', p.formation, 200], ['Type de séance', p.type, 100],
    ['Commentaire', p.comment, 2000], ['Résumé', p.summary, 2000], ['Lien', p.link, 500],
    ['Horaire souhaité', p.prefTime, 50]]);
  if (long) return long;
  if (p.experts.length > 1000) return 'Trop de participants (1000 maximum).';
  const mauvais = p.leaders.filter(function (e) {
    return !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(e).trim());
  });
  if (mauvais.length) return 'Adresse invalide : ' + mauvais.join(', ');
  return null;
}

function listRequests(status) {
  assertAdmin_();
  const sh = sheet_(CFG.SH_REQUESTS, REQ_HEADERS);
  if (sh.getLastRow() < 2) return [];

  const values = sh.getDataRange().getValues();
  const head = values[0].map(function (h) { return String(h).trim(); });

  const at = function (row, label, dflt) {
    const i = head.indexOf(label);
    return (i === -1 || row[i] === undefined || row[i] === '') ? (dflt === undefined ? '' : dflt) : row[i];
  };

  const out = [];
  values.slice(1).forEach(function (r) {
    if (!r[0]) return;
    const statut = String(at(r, 'Statut', 'À valider')).trim();
    if (status && statut !== status) return;

    let quand = '';
    try {
      const d = at(r, 'Horodatage');
      if (d) quand = Utilities.formatDate(new Date(d), CFG.TZ, 'dd/MM/yyyy HH:mm');
    } catch (e) { quand = String(at(r, 'Horodatage')); }

    out.push({
      id: String(r[0]),
      when: quand,
      requester: String(at(r, 'Demandeur')),
      formation: String(at(r, 'Formation')),
      type: String(at(r, 'Type de séance')),
      duration: Number(at(r, 'Durée (min)', 30)),
      groupSize: Number(at(r, 'Taille de groupe', 4)),
      dateStart: fmtDate_(at(r, 'Date début souhaitée')),
      dateEnd: fmtDate_(at(r, 'Date fin souhaitée')),
      prefTime: hhmm_(at(r, 'Horaire souhaité')),
      prefDays: String(at(r, 'Jours souhaités')),
      leaders: String(at(r, 'Team leaders')),
      link: String(at(r, 'Lien e-learning')),
      repeat: String(at(r, 'Récurrence')),
      comment: String(at(r, 'Commentaire')),
      count: Number(at(r, 'Nb participants', 0)),
      sites: String(at(r, 'Sites')),
      teams: String(at(r, 'Équipes')),
      aggs: String(at(r, 'Agrégats')),
      status: statut,
    });
  });
  return out.reverse();
}

function getRequest_(id) {
  const sh = sheet_(CFG.SH_REQUESTS, REQ_HEADERS);
  const rows = sh.getDataRange().getValues();
  const head = rows[0].map(function (h) { return String(h).trim(); });

  for (let i = 1; i < rows.length; i++) {
    if (rows[i][0] !== id) continue;
    // Ré-indexation par libellé → toujours le même format, quelle que soit
    // la version qui a écrit la ligne.
    const src = rows[i], v = [];
    REQ_HEADERS.forEach(function (label, k) {
      const j = head.indexOf(label);
      v[k] = (j === -1) ? '' : src[j];
    });
    if (!v[18]) throw new Error('Demande ' + id + ' : participants illisibles ' +
      '(ligne écrite par une version antérieure). Supprime cette ligne et refais la demande.');
    return { row: i + 1, values: v };
  }
  throw new Error('Demande ' + id + ' introuvable.');
}

/** Ajoute des participants à une demande existante (enregistré dans la demande). */
function addParticipants(id, members) {
  assertAdmin_();
  if (!members || !members.length) throw new Error('Aucun participant à ajouter.');

  const sh = sheet_(CFG.SH_REQUESTS, REQ_HEADERS);
  const uniq = function (a) {
    return a.filter(function (v, i) { return a.indexOf(v) === i; }).sort().join(', ');
  };
  const nouveaux = withIds_(members.map(function (m) {
    return { site: m.site, team: m.team, agg: m.agg, name: m.name, id: m.id };
  }), true);

  // Lecture ET écriture sous le même verrou : la ligne de la demande ne peut
  // pas être décalée entre les deux par une autre exécution.
  let ajoutes = [], total = 0;
  withLock_(function () {
    const rows = sh.getDataRange().getValues();
    const head = rows[0].map(function (h) { return String(h).trim(); });
    const col = function (label) { return head.indexOf(label); };

    let ligne = -1;
    for (let i = 1; i < rows.length; i++) if (rows[i][0] === id) { ligne = i; break; }
    if (ligne === -1) throw new Error('Demande ' + id + ' introuvable.');

    const iJson = col('Participants (JSON)');
    if (iJson === -1) throw new Error('Colonne des participants absente.');

    let liste = [];
    try { liste = JSON.parse(rows[ligne][iJson] || '[]'); } catch (e) { liste = []; }
    liste = withIds_(liste, true);

    nouveaux.forEach(function (p) {
      if (liste.some(function (q) { return samePerson_(q, p); })) return;
      liste.push(p); ajoutes.push(p);
    });
    total = liste.length;
    if (!ajoutes.length) return;

    const set = function (label, valeur) {
      const c = col(label);
      if (c !== -1) sh.getRange(ligne + 1, c + 1).setValue(safeCell_(valeur));
    };
    set('Participants (JSON)', JSON.stringify(liste));
    set('Nb participants', liste.length);
    set('Sites', uniq(liste.map(function (p) { return p.site; })));
    set('Équipes', uniq(liste.map(function (p) { return p.site + '/' + p.team; })));
    set('Agrégats', uniq(liste.map(function (p) { return p.agg; })));
  });

  if (!ajoutes.length) return { ok: true, added: 0, total: total, people: [] };
  MEMO = {};
  return { ok: true, added: ajoutes.length, total: total, people: ajoutes };
}

/**
 * Analyse une saisie de plages horaires : « 11:00-13:00, 14:00-15:00 ».
 * Chaque plage devient un bloc de la séance. Renvoie [] si vide ou illisible.
 */
function parseSlots_(txt) {
  const out = [];
  String(txt || '').split(/[,;]/).forEach(function (part) {
    const m = String(part).match(/(\d{1,2}\s*[:hH]\s*\d{2})\s*[-–—]\s*(\d{1,2}\s*[:hH]\s*\d{2})/);
    if (!m) return;
    const a = hhmmToMin_(m[1].replace(/\s/g, ''));
    const b = hhmmToMin_(m[2].replace(/\s/g, ''));
    if (b > a) out.push({ start: a, end: b });
  });
  return out.sort(function (x, y) { return x.start - y.start; });
}

/* ===================== MOTEUR ===================== */

/**
 * opts (surcharges WFM, rien n'est enregistré) :
 *   { groupSize, duration, maxSameAggPerGroup, maxGroupsPerDay,
 *     dateStart, startTime:'10:30', endTime:'16:00', days:[2,3,4],
 *     teamPlan: { 'Site C / Echo': { date:'2026-11-30', part:'am', from:'10:00' } } }
 *   teamPlan : jour imposé par équipe (part = 'day' | 'am' | 'pm', from = pas avant).
 */
function buildProposal(id, opts) {
  assertAdmin_();
  opts = opts || {};
  const req = getRequest_(id).values;
  const params = getParams();
  const heads = headcountByAgg_();

  // Demandes antérieures à l'ID agent : l'ID est retrouvé dans la master list.
  const people = withIds_(JSON.parse(req[18]), true);
  const intent = parseIntent_(reqField_(req, 'Intention (JSON)'));
  const d = intentDefaults_(intent, people.length, Number(req[6]), params,
                            /jour/i.test(reqField_(req, 'Récurrence')));
  const duration = num_(opts.duration, Number(req[5]));
  if (!(duration > 0)) throw new Error('Indique la durée d\'une séance, en minutes.');
  const groupSize = Math.max(1, num_(opts.groupSize, d.groupSize));
  const maxAggGrp = Math.max(1, num_(opts.maxSameAggPerGroup, d.maxAgg));
  const groupBy = opts.groupBy || d.groupBy;
  const maxJoursSerie = Math.max(1, num_(opts.seriesDays, d.seriesDays));
  const dateStart = opts.dateStart || fmtDate_(req[7]);
  const dateEnd = fmtDate_(req[8]);

  const prefTime = hhmm_(req[9]);
  const prefDays = t_(req[10]).split(',').map(Number).filter(Boolean);

  // Plage horaire : surcharge WFM > souhait du manager > valeur par défaut.
  const startMin = opts.startTime ? hhmmToMin_(opts.startTime)
                 : (prefTime ? hhmmToMin_(prefTime) : params.startMin);
  const lunchSrc = (opts.lunch !== undefined) ? opts.lunch : ((intent && intent.lunch) || null);
  const lunch = lunchMinutes_(lunchSrc);
  const endMin = opts.endTime ? hhmmToMin_(opts.endTime)
               : Math.max(params.endMin, startMin + duration + (lunch ? lunch.end - lunch.start : 0));
  const days = (opts.days && opts.days.length) ? opts.days
             : (prefDays.length ? prefDays : params.days);

  const rules = { days: days, startMin: startMin, endMin: endMin, lunch: lunch };
  const slotsPerDayMax = Math.max(1, Math.floor((endMin - startMin) / duration));
  const perDay = num_(opts.maxGroupsPerDay, d.perDay) || slotsPerDayMax;

  const slots = parseSlots_(opts.slots !== undefined
    ? opts.slots : reqField_(req, 'Plages horaires'));
  const serie = (opts.repeat !== undefined) ? !!opts.repeat : d.serie;

  // Jour imposé par équipe (demande du manager relayée au WFM) : mode classique seulement.
  const teamPlan = normTeamPlan_(opts.teamPlan, people);
  const planOn = Object.keys(teamPlan).length > 0 && !slots.length && !serie;
  const plan = planOn ? planBuckets_(people, teamPlan, groupSize, maxAggGrp, groupBy) : null;
  const groups = plan ? plan.groups : makeGroups_(people, groupSize, maxAggGrp, groupBy);
  const booked = loadBookedSessions_(id);

  /* Plafond d'absents simultanés par agrégat : le plafond RÉEL est conservé
   * (W2 : il n'est plus relevé au niveau de la composition, ce qui faisait
   * sauter les 15 % sans signal pour les intentions « tous ensemble »).
   * Un groupe plus gros que le plafond n'est placé que seul sur son agrégat
   * (voir fits_), et la séance est marquée « dépasse le plafond ». */
  const capOver = num_(opts.concurrency, 0);
  const caps = {}, realCaps = {};
  people.forEach(function (p) {
    realCaps[p.agg] = capFor_(p.agg, params, heads);
    caps[p.agg] = capOver > 0 ? capOver : realCaps[p.agg];
  });

  const placed = [], unplaced = [], journal = [];
  let nImposees = 0;          // séances des créneaux imposés, en tête de « placed »
  const limit = parseDate_(dateEnd);

  if (slots.length) {
    let jour = parseDate_(dateStart);
    let nJours = 0;
    const maxJours = serie ? maxJoursSerie : 1;

    while (jour <= limit && nJours < maxJours) {
      if (rules.days.indexOf(isoDow_(jour)) !== -1) {
        const jourKey = fmtDateObj_(jour);
        groups.forEach(function (g) {
          slots.forEach(function (sl) {
            const test = fits_(g, jourKey, sl.start, sl.end, booked, caps);
            if (!test.ok) {
              if (journal.length < 12) {
                journal.push({ group: g.index, date: jourKey,
                               start: minToHhmm_(sl.start), why: test.why });
              }
              return;
            }
            placed.push({
              group: g.index, date: jourKey,
              start: minToHhmm_(sl.start), end: minToHhmm_(sl.end),
              members: g.members, beyond: false,
            });
            g.members.forEach(function (m) {
              booked.push({ dateKey: jourKey, start: sl.start, end: sl.end,
                            agg: m.agg, name: m.name, id: m.id });
            });
          });
        });
        nJours++;
      }
      jour = nextDay_(jour);
    }
    if (!placed.length) groups.forEach(function (g) { unplaced.push(g); });

  } else if (serie) {
    let jour = parseDate_(dateStart);
    let nJours = 0;
    while (jour <= limit && nJours < maxJoursSerie) {
      if (rules.days.indexOf(isoDow_(jour)) !== -1) {
        const jourKey = fmtDateObj_(jour);
        let curseur = rules.startMin;
        groups.forEach(function (g) {
          let blocs = blocksFor_(curseur, duration, rules.lunch);
          if (!blocs) { curseur = rules.lunch.end; blocs = blocksFor_(curseur, duration, rules.lunch); }
          if (!blocs || blocs[blocs.length - 1].end > rules.endMin) return;   // ne tient pas dans la journée

          const test = fitsBlocks_(g, jourKey, blocs, booked, caps);
          if (!test.ok) {
            if (journal.length < 12) {
              journal.push({ group: g.index, date: jourKey,
                             start: minToHhmm_(blocs[0].start), why: test.why });
            }
            return;
          }
          placeBlocks_(placed, booked, g, jourKey, blocs, false);
          curseur = blocs[blocs.length - 1].end;
        });
        nJours++;
      }
      jour = nextDay_(jour);
    }
    if (!placed.length) groups.forEach(function (g) { unplaced.push(g); });
  } else {

    if (plan) {
      // Chaque créneau (jour + matin / après-midi) ne reçoit que ses équipes ; les
      // équipes d'un même créneau peuvent partager une séance. Le jour imposé passe
      // outre les jours autorisés et le nombre max de séances par jour.
      plan.buckets.forEach(function (b) {
        const jour = parseDate_(b.date);
        b.win = partWindow_(b.part, b.from, rules);
        b.unplaced = 0;
        const r = { days: [isoDow_(jour)], startMin: b.win.start, endMin: b.win.end,
                    lunch: rules.lunch };
        b.groups.forEach(function (g) {
          // Chaque groupe repart du début du créneau : un créneau libre laissé par un
          // expert déjà pris reste utilisable (own = placed évite les chevauchements).
          const jb = [];
          const slot = findSlot_(g, { date: jour, count: 0, next: null }, r, duration, Infinity,
                                 booked, caps, jour, jb, placed);
          mergeJournal_(journal, jb);
          if (!slot) { unplaced.push(g); b.unplaced++; return; }
          placeBlocks_(placed, booked, g, fmtDateObj_(slot.date), slot.blocks, slot.date > limit);
        });
      });
      nImposees = placed.length;
    }

    let cursor = { date: parseDate_(dateStart), count: 0, next: null };
    const hardStop = new Date(limit.getTime() + 120 * 864e5);

    (plan ? plan.free : groups).forEach(function (g) {
      const slot = findSlot_(g, cursor, rules, duration, perDay, booked, caps,
                             hardStop, journal, plan ? placed : null);
      if (!slot) { unplaced.push(g); return; }
      cursor = slot.cursor;
      placeBlocks_(placed, booked, g, fmtDateObj_(slot.date), slot.blocks, slot.date > limit);
    });

  }   // fin du mode classique

  const premier = premierLibre_(placed, nImposees);
  // Jours imposés : chaque groupe repart du début de son créneau, on range donc par date et heure.
  if (plan) {
    placed.sort(function (a, b) {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      return a.start < b.start ? -1 : (a.start > b.start ? 1 : 0);
    });
  }

  const aggLoad = {};
  people.forEach(function (p) { aggLoad[p.agg] = (aggLoad[p.agg] || 0) + 1; });
  const capExceeded = capExceeded_(placed, realCaps);
  const days_ = {};
  placed.forEach(function (s) { days_[s.date] = 1; });

  return {
    id: id, formation: req[3], type: req[4], requester: req[2],
    status: reqField_(req, 'Statut'),
    duration: duration, groupSize: groupSize, maxSameAggPerGroup: maxAggGrp,
    maxGroupsPerDay: perDay, dateStart: dateStart, dateEnd: dateEnd,
    concurrency: capOver, repeat: serie,
    slots: slots.map(function (x) {
      return minToHhmm_(x.start) + '-' + minToHhmm_(x.end); }).join(', '),
    startTime: minToHhmm_(startMin), endTime: minToHhmm_(endMin), days: days,
    prefTime: prefTime, prefDays: t_(req[10]),
    leaders: t_(req[11]), comment: t_(req[12]),
    history: parseHistory_(reqField_(req, HIST_COL)),
    link: reqField_(req, 'Lien e-learning'),
    note: reqField_(req, 'Note WFM'),
    people: people.length, groups: groups.length,
    allPeople: people,
    // Intention du manager : affichée telle quelle en tête de l'écran de validation
    intent: intent, summary: reqField_(req, 'Résumé demande'),
    groupBy: groupBy, seriesDays: maxJoursSerie,
    // Équipes de la demande et jour imposé à chacune (renvoyé tel que normalisé).
    teams: teamsOf_(people), teamPlan: teamPlan, teamPlanOn: planOn,
    sessions: placed, unplaced: unplaced.length,
    // Les membres des groupes non placés restent visibles à l'écran.
    pool: unplaced.reduce(function (acc, g) { return acc.concat(g.members); }, []),
    daysUsed: Object.keys(days_).length,
    slotsPerDayMax: slotsPerDayMax,
    beyondPeriod: placed.filter(function (s) { return s.beyond; }).length,
    caps: caps, realCaps: realCaps, aggLoad: aggLoad, skipped: journal,
    // Séances au-delà du plafond réel : à afficher, et bloquant pour l'auto-validation.
    capExceeded: capExceeded,
    defaults: { start: minToHhmm_(params.startMin), end: minToHhmm_(params.endMin) },
    invitesEnabled: invitesEnabled_(),
    invitesWanted: reqField_(req, 'Invitations agenda') !== 'Non',
    lunch: lunch ? { start: minToHhmm_(lunch.start), end: minToHhmm_(lunch.end) } : null,
    lunchDefault: lunchDefault_(),
    warnings: (lunch ? ['Pause déjeuner de ' + minToHhmm_(lunch.start) + ' à ' + minToHhmm_(lunch.end)
        + ' : aucune séance pendant ce créneau. Les séances de plus d\'1 h qui tombent dessus sont '
        + 'coupées en deux autour.'] : []).concat(buildWarnings_(groups, placed,
                             // groupes des créneaux imposés : déjà nommés par teamPlanWarnings_
                             unplaced.length - (plan ? plan.buckets.reduce(
                               function (n, b) { return n + (b.unplaced || 0); }, 0) : 0),
                             aggLoad, caps, maxAggGrp,
                             groupSize, people.length, startMin, endMin, params,
                             premier, dateStart, serie, slots, planOn))
      .concat(capWarnings_(capExceeded, capOver, realCaps))
      .concat(teamPlanWarnings_(plan, teamPlan, planOn, unplaced, duration, lunch)),
  };
}

/* ===================== RÉPARTITION PAR ÉQUIPE ===================== */

/** Clé d'équipe d'un participant : « Site C / Echo ». */
function teamKey_(p) { return t_(p.site) + ' / ' + (t_(p.team) || '—'); }

/** Équipes d'une demande : effectif et agrégats, triées par site puis équipe. */
function teamsOf_(people) {
  const m = {};
  people.forEach(function (p) {
    const k = teamKey_(p);
    if (!m[k]) m[k] = { key: k, site: t_(p.site), team: t_(p.team) || '—', n: 0, aggs: {} };
    m[k].n++;
    m[k].aggs[p.agg] = (m[k].aggs[p.agg] || 0) + 1;
  });
  return Object.keys(m).sort().map(function (k) { return m[k]; });
}

/**
 * Nettoie le plan envoyé par l'écran : équipes présentes dans la demande,
 * date AAAA-MM-JJ obligatoire ; part 'am' | 'pm' | 'day' ; from = « pas avant » HH:mm.
 */
function normTeamPlan_(plan, people) {
  const out = {};
  if (!plan || typeof plan !== 'object') return out;
  const connues = {};
  people.forEach(function (p) { connues[teamKey_(p)] = 1; });
  Object.keys(plan).forEach(function (k) {
    const v = plan[k];
    if (!connues[k] || !v || typeof v !== 'object') return;
    const date = t_(v.date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
    const from = /^\d{1,2}[:hH]\d{2}$/.test(t_(v.from)) ? minToHhmm_(hhmmToMin_(v.from)) : '';
    out[k] = { date: date, part: (v.part === 'am' || v.part === 'pm') ? v.part : 'day', from: from };
  });
  return out;
}

/**
 * Regroupe les participants par créneau imposé (jour + moment + « pas avant ») ;
 * chaque créneau forme ses propres groupes (mélangés ou non selon groupBy).
 * Les équipes sans jour imposé suivent le calcul habituel (plan.free).
 */
function planBuckets_(people, teamPlan, groupSize, maxAggGrp, groupBy) {
  const parts = {}, cles = [], libres = [];
  const label = teamLabelFn_(people);
  people.forEach(function (p) {
    const v = teamPlan[teamKey_(p)];
    if (!v) { libres.push(p); return; }
    const k = v.date + '|' + v.part + '|' + v.from;
    if (!parts[k]) {
      parts[k] = { date: v.date, part: v.part, from: v.from, people: [], teams: {} };
      cles.push(k);
    }
    parts[k].people.push(p);
    parts[k].teams[label(p)] = 1;
  });
  const rang = { am: 0, day: 1, pm: 2 };
  cles.sort(function (a, b) {
    const x = parts[a], y = parts[b];
    if (x.date !== y.date) return x.date < y.date ? -1 : 1;
    if (x.part !== y.part) return rang[x.part] - rang[y.part];
    return x.from < y.from ? -1 : (x.from > y.from ? 1 : 0);
  });
  const buckets = cles.map(function (k) {
    const b = parts[k];
    b.groups = makeGroups_(b.people, groupSize, maxAggGrp, groupBy);
    return b;
  });
  const free = libres.length ? makeGroups_(libres, groupSize, maxAggGrp, groupBy) : [];
  let tous = [];
  buckets.forEach(function (b) { tous = tous.concat(b.groups); });
  tous = tous.concat(free);
  tous.forEach(function (g, i) { g.index = i + 1; });
  return { buckets: buckets, free: free, groups: tous, label: label };
}

/** Nom d'équipe pour les messages : « Echo », ou « Site C / Echo » si la demande couvre plusieurs sites. */
function teamLabelFn_(people) {
  const sites = {};
  people.forEach(function (p) { sites[t_(p.site)] = 1; });
  const multi = Object.keys(sites).length > 1;
  return function (p) { return multi ? teamKey_(p) : (t_(p.team) || '—'); };
}

/**
 * Plage d'un créneau : matin = jusqu'au début de la pause (13:00 sans pause),
 * après-midi = à partir de la fin de la pause ; « pas avant » repousse le début.
 */
function partWindow_(part, from, rules) {
  const coupure = rules.lunch || { start: 13 * 60, end: 13 * 60 };
  let a = rules.startMin, b = rules.endMin;
  if (part === 'am') b = Math.min(b, coupure.start);
  if (part === 'pm') a = Math.max(a, coupure.end);
  if (from) a = Math.max(a, hhmmToMin_(from));
  return { start: a, end: b };
}

function teamPlanWarnings_(plan, teamPlan, planOn, unplaced, duration, lunch) {
  const w = [];
  if (Object.keys(teamPlan).length && !planOn) {
    w.push('Jours par équipe non appliqués : ils ne valent pas pour une séance répétée '
      + 'ni découpée en blocs.');
  }
  if (!plan) return w;
  const moment = { am: 'matin', pm: 'après-midi', day: 'journée' };
  plan.buckets.forEach(function (b) {
    if (!b.unplaced) return;
    const quand = b.date.slice(8, 10) + '/' + b.date.slice(5, 7) + ' ' + moment[b.part];
    if (b.win.end <= b.win.start) {
      w.push(Object.keys(b.teams).sort().join(' + ') + ' (' + quand + ') : créneau vide, il commence à '
        + minToHhmm_(b.win.start) + ' et finit à ' + minToHhmm_(b.win.end) + '. Corrige « Pas avant » '
        + 'ou le créneau.');
      return;
    }
    if (duration && !windowFits_(b.win, duration, lunch)) {
      const pause = lunch && lunch.start < b.win.end && b.win.start < lunch.end;
      w.push(Object.keys(b.teams).sort().join(' + ') + ' (' + quand + ') : créneau trop court, '
        + 'une séance de ' + duration + ' min ne tient pas entre ' + minToHhmm_(b.win.start) + ' et '
        + minToHhmm_(b.win.end) + (pause ? ' (pause déjeuner de ' + minToHhmm_(lunch.start) + ' à '
        + minToHhmm_(lunch.end) + ' comprise)' : '') + '. Corrige « Pas avant » ou le créneau.');
      return;
    }
    w.push(Object.keys(b.teams).sort().join(' + ') + ' (' + quand + ') : ' + b.unplaced
      + ' groupe(s) sans place entre ' + minToHhmm_(b.win.start) + ' et ' + minToHhmm_(b.win.end)
      + '. Fais des groupes plus gros (« Dont du même agrégat »), relève le plafond d\'absents '
      + 'ou élargis le créneau.');
  });
  const libres = {};
  plan.free.forEach(function (g) {
    if (unplaced && unplaced.indexOf(g) !== -1) return;   // déjà signalé « à placer »
    g.members.forEach(function (m) { const t = plan.label(m); libres[t] = (libres[t] || 0) + 1; });
  });
  const noms = Object.keys(libres).sort();
  if (noms.length) {
    w.push('Sans jour imposé, placées automatiquement : ' + noms.map(function (t) {
      return t + ' (' + libres[t] + ')'; }).join(', ') + '.');
  }
  return w;
}

/**
 * Séances dont l'effectif d'un agrégat dépasse son plafond réel.
 * Une entrée par séance × agrégat (les blocs d'une même séance coupée par la
 * pause déjeuner sont regroupés).
 */
function capExceeded_(placed, realCaps) {
  const out = [], vus = {};
  placed.forEach(function (s) {
    const need = {};
    s.members.forEach(function (m) { need[m.agg] = (need[m.agg] || 0) + 1; });
    Object.keys(need).forEach(function (agg) {
      const cap = realCaps[agg] || 1;
      const k = s.group + '|' + s.date + '|' + agg;
      if (need[agg] <= cap || vus[k]) return;
      vus[k] = true;
      out.push({ group: s.group, date: s.date, start: s.start, agg: agg,
                 need: need[agg], cap: cap });
    });
  });
  return out;
}

function capWarnings_(capExceeded, capOver, realCaps) {
  const w = [];
  if (capOver > 0) {
    const sous = Object.keys(realCaps).filter(function (a) { return capOver > realCaps[a]; });
    if (sous.length) {
      w.push('⚠️ Plafond forcé à ' + capOver + ' : au-dessus du plafond réel pour ' +
        sous.map(function (a) { return a + ' (' + realCaps[a] + ')'; }).join(', ') + '.');
    }
  }
  if (capExceeded.length) {
    w.push('⚠️ Dépasse le plafond : ' + capExceeded.map(function (x) {
      return 'G' + x.group + ' le ' + x.date + ' — ' + x.need + ' × ' + x.agg +
        ' pour un plafond de ' + x.cap;
    }).join(' ; ') + '. Ces séances sont placées seules sur leur agrégat ; '
      + 'à valider manuellement (couverture à vérifier).');
  }
  return w;
}

/** Lit l'intention enregistrée (null pour les demandes antérieures au formulaire v2). */
function parseIntent_(txt) {
  if (!t_(txt)) return null;
  try { const o = JSON.parse(txt); return (o && o.format) ? o : null; } catch (e) { return null; }
}

/**
 * Traduit l'intention du manager en réglages du moteur.
 *   all    : une séance, tout le monde ensemble (aucune limite par agrégat)
 *   groups : chaque personne vient une fois ; nombre de groupes, par équipe, par site
 *            ou au choix du WFM ; option « un groupe par jour »
 *   series : parcours de N séances, un jour chacune ; tout le monde ensemble ou N groupes
 * Sans intention (anciennes demandes), on garde le comportement historique.
 */
function intentDefaults_(intent, n, reqGroupSize, params, legacySerie) {
  const d = { groupSize: reqGroupSize || 4, maxAgg: params.maxSameAggPerGroup,
              perDay: params.maxGroupsPerDay, groupBy: 'mix', serie: legacySerie, seriesDays: 90 };
  if (!intent) return d;
  n = Math.max(1, n);
  if (intent.format === 'all') {
    d.groupSize = n; d.maxAgg = n; d.serie = false;
    return d;
  }
  const by = intent.groupBy || 'wfm';
  if (by === 'count' && intent.groupCount > 0) {
    d.groupSize = Math.ceil(n / intent.groupCount); d.maxAgg = d.groupSize;
  } else if (by === 'team' || by === 'site') {
    d.groupBy = by; d.groupSize = n; d.maxAgg = n;
  } else if (by === 'all') {
    d.groupSize = n; d.maxAgg = n;
  }
  if (intent.format === 'groups') {
    d.serie = false;
    if (intent.onePerDay) d.perDay = 1;
  } else if (intent.format === 'series') {
    d.serie = true;
    if (intent.sessions > 0) d.seriesDays = intent.sessions;
  }
  return d;
}

/**
 * Groupes de travail. groupBy = 'team' ou 'site' : chaque équipe (ou site) forme
 * ses propres groupes, sans mélange ; sinon répartition équilibrée par agrégat.
 */
function makeGroups_(people, groupSize, maxAggPerGroup, groupBy) {
  if (groupBy === 'team' || groupBy === 'site') {
    const parts = {}, ordre = [];
    people.forEach(function (p) {
      const k = groupBy === 'team' ? p.site + ' / ' + p.team : p.site;
      if (!parts[k]) { parts[k] = []; ordre.push(k); }
      parts[k].push(p);
    });
    let tous = [];
    ordre.sort().forEach(function (k) { tous = tous.concat(makeGroupsMix_(parts[k], groupSize, maxAggPerGroup)); });
    tous.forEach(function (g, i) { g.index = i + 1; });
    return tous;
  }
  return makeGroupsMix_(people, groupSize, maxAggPerGroup);
}

function makeGroupsMix_(people, groupSize, maxAggPerGroup) {
  const byAgg = {};
  people.forEach(function (p) { (byAgg[p.agg] = byAgg[p.agg] || []).push(p); });

  let n = Math.ceil(people.length / groupSize);
  Object.keys(byAgg).forEach(function (a) {
    n = Math.max(n, Math.ceil(byAgg[a].length / maxAggPerGroup));
  });

  const groups = [];
  for (let i = 0; i < n; i++) groups.push({ index: i + 1, members: [], aggCount: {} });

  Object.keys(byAgg)
    .sort(function (a, b) { return byAgg[b].length - byAgg[a].length; })
    .forEach(function (a) {
      byAgg[a].forEach(function (p) {
        let best = null;
        for (let i = 0; i < groups.length; i++) {
          const g = groups[i];
          if (g.members.length >= groupSize) continue;
          if ((g.aggCount[a] || 0) >= maxAggPerGroup) continue;
          if (!best || g.members.length < best.members.length) best = g;
        }
        if (!best) { best = { index: groups.length + 1, members: [], aggCount: {} }; groups.push(best); }
        best.members.push(p);
        best.aggCount[a] = (best.aggCount[a] || 0) + 1;
      });
    });

  return groups.filter(function (g) { return g.members.length; });
}

/* own (facultatif) : séances déjà placées pour cette demande, à ne pas chevaucher. */
function findSlot_(group, cursor, rules, duration, perDay, booked, caps, hardStop, journal, own) {
  let date = new Date(cursor.date.getTime());
  let count = cursor.count;                                   // séances déjà placées ce jour-là
  let start = (cursor.next !== null && cursor.next !== undefined) ? cursor.next : rules.startMin;
  const jourSuivant = function () { date = nextDay_(date); count = 0; start = rules.startMin; };

  while (date <= hardStop) {
    // Avec un jour imposé par équipe, la limite par jour compte toutes les séances de la demande.
    if (own) count = ownGroupsOn_(own, fmtDateObj_(date));
    if (rules.days.indexOf(isoDow_(date)) === -1 || count >= perDay) { jourSuivant(); continue; }

    const blocs = blocksFor_(start, duration, rules.lunch);
    if (!blocs) { start = rules.lunch.end; continue; }        // on reprend après la pause
    const fin = blocs[blocs.length - 1].end;
    if (fin > rules.endMin) { jourSuivant(); continue; }

    const apres = own ? ownOverlapEnd_(own, fmtDateObj_(date), blocs) : 0;
    if (apres) { start = apres; continue; }                   // une séance de la demande occupe déjà ce créneau

    const test = fitsBlocks_(group, fmtDateObj_(date), blocs, booked, caps);
    if (test.ok) {
      return { date: date, start: blocs[0].start, blocks: blocs,
               cursor: { date: date, count: count + 1, next: fin } };
    }
    if (journal && journal.length < 12) {
      journal.push({ group: group.index, date: fmtDateObj_(date),
                     start: minToHhmm_(start), why: test.why });
    }
    start += duration;
  }
  return null;
}

/**
 * Ajoute au journal (12 entrées max) les créneaux écartés d'un groupe à jour imposé,
 * sans répéter un même créneau et un même motif déjà notés pour un autre groupe.
 */
function mergeJournal_(journal, extra) {
  extra.forEach(function (e) {
    if (journal.length >= 12) return;
    const deja = journal.some(function (x) {
      return x.date === e.date && x.start === e.start && x.why === e.why; });
    if (!deja) journal.push(e);
  });
}

/** Une séance de cette durée peut-elle tenir dans la plage, pause déjeuner comprise ? */
function windowFits_(win, duration, lunch) {
  let bl = blocksFor_(win.start, duration, lunch);
  if (!bl && lunch) bl = blocksFor_(Math.max(win.start, lunch.end), duration, lunch);
  return !!bl && bl[bl.length - 1].end <= win.end;
}

/** Nombre de séances (groupes distincts) de la demande déjà placées ce jour-là. */
function ownGroupsOn_(own, dateKey) {
  const g = {};
  own.forEach(function (s) { if (s.date === dateKey) g[s.group] = 1; });
  return Object.keys(g).length;
}

/**
 * Date de la première séance placée par le calcul automatique ('' si aucune) :
 * les séances des créneaux imposés (en tête) sont écartées, leur date est un choix du WFM.
 */
function premierLibre_(placed, nImposees) {
  if (!nImposees) return placed.length ? placed[0].date : '';
  return placed.slice(nImposees).map(function (s) { return s.date; }).sort()[0] || '';
}

/** Fin (minutes) de la dernière séance de la demande qui chevauche ces blocs ; 0 si aucune. */
function ownOverlapEnd_(own, dateKey, blocs) {
  let fin = 0;
  own.forEach(function (s) {
    if (s.date !== dateKey) return;
    const a = hhmmToMin_(s.start), b = hhmmToMin_(s.end);
    blocs.forEach(function (x) { if (a < x.end && x.start < b && b > fin) fin = b; });
  });
  return fin;
}

function fits_(group, dateKey, start, end, booked, caps) {
  const chevauche = function (b) {
    return b.dateKey === dateKey && b.start < end && start < b.end;
  };

  // 1. Disponibilité individuelle (par ID agent, repli sur le nom)
  const occupes = personIndex_(booked.filter(function (b) { return b.name && chevauche(b); }));
  const pris = group.members.filter(function (m) { return occupes.has(m); })
                            .map(function (m) { return m.name; });
  if (pris.length) {
    return { ok: false, why: pris.join(', ') + (pris.length > 1 ? ' sont' : ' est') +
      ' déjà en formation sur ce créneau' };
  }

  // 2. Plafond par agrégat, tous plannings confondus
  const need = {};
  group.members.forEach(function (m) { need[m.agg] = (need[m.agg] || 0) + 1; });
  const bloque = [];
  Object.keys(need).forEach(function (agg) {
    const cap = caps[agg] || 1;
    let busy = 0;
    booked.forEach(function (b) { if (b.agg === agg && chevauche(b)) busy++; });
    // Groupe plus gros que le plafond (intention « tous ensemble ») : il ne passe
    // que si personne d'autre de l'agrégat n'est en formation sur le créneau.
    // Le dépassement est signalé par capExceeded_, jamais absorbé en silence.
    if (need[agg] > cap) {
      if (busy > 0) {
        bloque.push(agg + ' : groupe de ' + need[agg] + ' au-delà du plafond ' + cap +
          ', placé seulement sur un créneau libre (' + busy + ' déjà en formation)');
      }
    } else if (busy + need[agg] > cap) {
      bloque.push(agg + ' : ' + busy + ' déjà en formation + ' + need[agg] +
        ' demandés, plafond ' + cap);
    }
  });
  if (bloque.length) return { ok: false, why: bloque.join(' ; ') };

  return { ok: true };
}

function loadBookedSessions_(excludeId) {
  const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
  if (sh.getLastRow() < 2) return [];

  const flo = fmtDateObj_(new Date(Date.now() - 864e5));
  const iId = sessionCol_(sh, 'ID agent');
  const iChg = sessionCol_(sh, CHG_COL);
  const out = [], enAttente = {};
  sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues()
    .forEach(function (r) {
      if (!r[0]) return;
      if (excludeId && r[1] === excludeId) return;
      if (sessionInactive_(r[11])) return;
      if (iChg !== -1 && t_(r[iChg])) (enAttente[t_(r[iChg])] = enAttente[t_(r[iChg])] || []).push(r);
      const d = fmtDate_(r[3]);
      if (d < flo) return;
      out.push({ dateKey: d, start: hhmmToMin_(hhmm_(r[4])),
        end: hhmmToMin_(hhmm_(r[5])), agg: t_(r[8]), name: t_(r[7]),
        id: iId === -1 ? '' : t_(r[iId]) });
    });
  // Nouvel horaire proposé au demandeur : réservé aussi, en plus de l'horaire actuel,
  // pour qu'aucune autre formation ne le prenne avant sa réponse.
  Object.keys(enAttente).forEach(function (cid) {
    const ch = changeGet_(cid);
    if (!ch || ch.state !== 'pending' || ch.to.date < flo || changeExpired_(ch)) return;
    enAttente[cid].forEach(function (r) {
      out.push({ dateKey: ch.to.date, start: hhmmToMin_(ch.to.start), end: hhmmToMin_(ch.to.end),
        agg: t_(r[8]), name: t_(r[7]), id: iId === -1 ? '' : t_(r[iId]),
        sessionId: String(r[0]), pending: cid });
    });
  });
  return out;
}

function buildWarnings_(groups, placed, unplaced, aggLoad, caps, maxAggGrp,
                        groupSize, nPeople, startMin, endMin, params,
                        premier, demande, serie, slots, planOn) {
  const w = [];
  const parTaille = Math.ceil(nPeople / groupSize);
  const biggest = Object.keys(aggLoad).sort(function (a, b) { return aggLoad[b] - aggLoad[a]; })[0];

  // Jours imposés par équipe : chaque créneau forme ses groupes, le calcul ci-dessous ne vaut plus.
  if (!planOn && biggest && groups.length > parTaille) {
    w.push('Le nombre de sessions (' + groups.length + ') dépasse le calcul par nombre ' +
      'd\'experts par groupe (' +
      parTaille + ') : ' + aggLoad[biggest] + ' participants appartiennent à l\'agrégat « ' +
      biggest + ' » et la règle en autorise ' + maxAggGrp + ' par session. ' +
      'Passer ce paramètre à ' + (maxAggGrp + 1) + ' ramènerait le besoin à ' +
      Math.max(parTaille, Math.ceil(aggLoad[biggest] / (maxAggGrp + 1))) + ' sessions.');
  }
  if (!serie && premier && demande && premier > demande) {
    const jours = Math.round((parseDate_(premier) - parseDate_(demande)) / 864e5);
    w.push((planOn ? 'Équipes sans jour imposé : première séance le ' : 'Première séance le ')
      + premier + ', soit ' + jours + ' jour(s) après la date '
      + 'demandée (' + demande + ') : les créneaux antérieurs étaient bloqués. '
      + 'Voir le détail des créneaux écartés ci-dessous.');
  }
  if (startMin < params.startMin || endMin > params.endMin) {
    w.push('Plage horaire hors standard : ' + minToHhmm_(startMin) + '–' + minToHhmm_(endMin) +
      ' (par défaut ' + minToHhmm_(params.startMin) + '–' + minToHhmm_(params.endMin) + ').');
  }
  if (slots && slots.length > 1 && placed.length) {
    w.push('Séance découpée en ' + slots.length + ' blocs : ' +
      slots.map(function (x) {
        return minToHhmm_(x.start) + '–' + minToHhmm_(x.end); }).join(' puis ') +
      '. Chaque groupe suit tous les blocs.');
  }
  if (serie && placed.length) {
    const jours = {};
    placed.forEach(function (p) { jours[p.date] = 1; });
    w.push('Mode série : la même séance est répétée sur ' + Object.keys(jours).length +
      ' jour(s), soit ' + placed.length + ' occurrence(s) au total.');
  }
  if (unplaced) {
    w.push(unplaced + ' groupe(s) non placés sur la période : d\'autres formations ' +
      'occupent déjà les créneaux, ou des participants y sont déjà convoqués. ' +
      'Élargis la période, ajoute des jours, ou relève le plafond d\'absences ' +
      'simultanées.');
  }
  const beyond = placed.filter(function (s) { return s.beyond; }).length;
  if (beyond) w.push(beyond + ' session(s) débordent de la période demandée.');

  Object.keys(aggLoad).forEach(function (a) {
    if (aggLoad[a] > (caps[a] || 1) * 3) {
      w.push('« ' + a + ' » : ' + aggLoad[a] + ' personnes à former pour un plafond de ' +
        caps[a] + ' en parallèle — la formation s\'étalera.');
    }
  });
  return w;
}

/* ===================== VALIDATION ===================== */

const SESSION_HEADERS = ['SessionID', 'RequestID', 'Formation', 'Date', 'Début', 'Fin',
  'Groupe', 'Participant', 'Agrégat', 'Site', 'Équipe', 'Statut',
  // Traçabilité : l'écart entre « Date » et « Déclaré le » révèle une
  // déclaration faite après coup plutôt qu'en temps réel.
  'Origine', 'Déclaré par', 'Déclaré le', 'Type', 'Conflit signalé',
  // Identité du participant (agent_id) : deux homonymes restent distincts.
  // Ajoutée en fin de liste : les index positionnels existants restent valides.
  'ID agent',
  // Changement d'horaire proposé au demandeur (identifiant) : la séance garde son
  // horaire confirmé tant qu'il n'a pas répondu. Voir requestSessionMove.
  'Changement en attente'];
const CHG_COL = 'Changement en attente';

/** Ajoute les colonnes manquantes à droite sans toucher aux lignes existantes. */
function ensureHeaders_(sh, headers) {
  const nCols = Math.max(1, sh.getLastColumn());
  const head = sh.getRange(1, 1, 1, nCols).getValues()[0]
    .map(function (h) { return String(h).trim(); });
  const manquantes = headers.filter(function (h) { return head.indexOf(h) === -1; });
  if (!manquantes.length) return head;
  if (!head.filter(Boolean).length) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
    return headers.slice();
  }
  sh.getRange(1, head.length + 1, 1, manquantes.length)
    .setValues([manquantes]).setFontWeight('bold');
  return head.concat(manquantes);
}

/**
 * Validation d'un planning par le WFM.
 * opts.mode    'ask' (défaut) : le demandeur reçoit la proposition et confirme
 *              'direct'       : planning confirmé tout de suite, sans accord du demandeur
 * opts.invites false = aucune invitation Google Agenda pour cette demande
 */
function approveProposal(id, proposal, note, opts) {
  assertAdmin_();
  opts = opts || {};
  const direct = opts.mode === 'direct';
  const avecInvit = opts.invites !== false;
  if (!proposal || !proposal.sessions || !proposal.sessions.length) {
    throw new Error('Rien à valider : aucune session.');
  }
  // Une réponse tardive peut afficher la proposition d'une autre demande à
  // l'écran : on refuse d'enregistrer le planning de A sous l'identifiant de B.
  if (String(proposal.id || '') !== String(id)) {
    throw new Error('La proposition affichée ne correspond pas à la demande ' + id +
      '. Recharge la page puis rouvre la demande.');
  }

  // Le planning peut avoir été édité à la main : on revalide chaque session.
  const sessions = [];
  proposal.sessions.forEach(function (s, i) {
    const date = fmtDate_(s.date);
    const start = hhmm_(s.start);
    const end = hhmm_(s.end);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new Error('Session ' + (i + 1) + ' : date invalide (' + s.date + ').');
    }
    if (!start || !end) {
      throw new Error('Session ' + (i + 1) + ' : horaire invalide.');
    }
    if (hhmmToMin_(end) <= hhmmToMin_(start)) {
      throw new Error('Session ' + (i + 1) + ' : la fin doit suivre le début.');
    }
    if (!s.members || !s.members.length) {
      throw new Error('Session ' + (i + 1) + ' : aucun participant.');
    }
    sessions.push({ group: s.group || ('G' + (i + 1)), date: date,
      start: start, end: end, members: withIds_(s.members, true) });
  });

  // Personne sur deux sessions qui se chevauchent (par ID agent, repli sur le nom).
  const vus = {}, noms = {};
  sessions.forEach(function (s) {
    s.members.forEach(function (m) {
      const k = personKey_(m);
      noms[k] = m.name;
      (vus[k] = vus[k] || []).push(s);
    });
  });
  Object.keys(vus).forEach(function (k) {
    const l = vus[k];
    for (let a = 0; a < l.length; a++) {
      for (let b = a + 1; b < l.length; b++) {
        if (l[a].date !== l[b].date) continue;
        if (hhmmToMin_(l[a].start) < hhmmToMin_(l[b].end) &&
            hhmmToMin_(l[b].start) < hhmmToMin_(l[a].end)) {
          throw new Error(noms[k] + ' est inscrit sur deux sessions qui se chevauchent le ' +
            l[a].date + '.');
        }
      }
    }
  });

  // Confrontation aux sessions des AUTRES demandes.
  const ailleurs = loadBookedSessions_(id);
  const conflits = [];
  sessions.forEach(function (s) {
    const a = hhmmToMin_(s.start), b = hhmmToMin_(s.end);
    s.members.forEach(function (m) {
      ailleurs.forEach(function (o) {
        if (o.dateKey !== s.date || !samePerson_(o, m)) return;
        if (o.start < b && a < o.end) {
          conflits.push(m.name + ' le ' + s.date + ' à ' + s.start +
            ' (déjà en formation de ' + minToHhmm_(o.start) + ' à ' + minToHhmm_(o.end) + ')');
        }
      });
    });
  });
  if (conflits.length) {
    throw new Error('Conflit avec un planning existant :\n• ' +
      conflits.slice(0, 6).join('\n• ') +
      (conflits.length > 6 ? '\n… et ' + (conflits.length - 6) + ' autres.' : ''));
  }

  const now = new Date();
  const objs = [];
  sessions.forEach(function (s) {
    s.members.forEach(function (m) {
      objs.push({
        'SessionID': id + '-' + String(s.group).replace(/\s+/g, ''), 'RequestID': id,
        'Formation': proposal.formation, 'Date': s.date, 'Début': s.start, 'Fin': s.end,
        'Groupe': s.group, 'Participant': m.name, 'Agrégat': m.agg,
        'Site': m.site, 'Équipe': m.team,
        'Statut': direct ? 'Confirmé' : 'Attente confirmation',
        'Origine': 'Planifié', 'Déclaré par': proposal.requester, 'Déclaré le': now,
        'Type': proposal.type || '', 'Conflit signalé': '', 'ID agent': m.id || '',
      });
    });
  });

  // Dates de l'ancienne version, relevées AVANT la purge : si la demande avait
  // déjà des événements agenda, ils doivent disparaître avec elle.
  const anciennesDates = {};
  sessionsOf_(id).forEach(function (s) { anciennesDates[s.date] = true; });

  // Purge de l'ancienne version puis écriture, en une seule section critique.
  withLock_(function () {
    const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
    const data = sh.getDataRange().getValues();
    for (let i = data.length - 1; i >= 1; i--) if (data[i][1] === id) sh.deleteRow(i + 1);
    writeSessions_(sh, objs);
  });

  // Événements de l'ancienne version : retirés (sans effet s'il n'y en avait pas).
  // AVANT le changement de statut : tant que la demande garde son ancien statut,
  // un vieux lien de confirmation ne peut pas créer d'événements que ce retrait
  // supprimerait aussitôt.
  Object.keys(anciennesDates).forEach(function (d) { removeEvents_(id, d, null); });

  // Statut, note et choix des invitations ensemble (un seul passage par le verrou,
  // attente plus longue : les séances sont déjà écrites).
  withLock_(function () {
    setRequestStatus_(id, direct ? 'Confirmé' : 'Attente confirmation');
    // Note d'accompagnement (la dernière validation fait foi) et choix des invitations.
    setRequestField_(id, 'Note WFM', t_(note));
    setRequestField_(id, 'Invitations agenda', avecInvit ? 'Oui' : 'Non');
  }, 60000);

  MEMO = {};
  const reqRow = getRequest_(id).values;
  const planning = sessionsOf_(id);
  const lienEl = reqField_(reqRow, 'Lien e-learning');
  let invitations = 0, invitError = '';

  if (direct) {
    // Pas d'accord demandé : invitations tout de suite (si voulues et hors mode test).
    if (avecInvit && invitesEnabled_()) {
      try { invitations = createInvitations_(id, planning, reqRow); }
      catch (e) {
        invitError = e.message;
        Logger.log('⚠️ Invitations non créées — ' + id + ' : ' + e.message);
      }
    }
    try {
      sendDirectConfirmationEmail_(id, proposal.formation, proposal.requester, planning,
        leadersOf_(reqRow), lienEl, t_(note), invitations);
    } catch (e) { Logger.log('⚠️ Email de confirmation non envoyé : ' + e.message); }
  } else {
    sendValidationEmail_(id, proposal.formation, proposal.requester, planning,
      leadersOf_(reqRow), lienEl, t_(note), avecInvit && invitesEnabled_());
  }

  addHistory_(id, { kind: direct ? 'Planning validé sans accord' : 'Proposition envoyée',
                    slots: creneauxTexte_(planning), msg: t_(note) });

  MEMO = {};
  return { ok: true, mode: direct ? 'direct' : 'ask', sessions: sessions.length,
           lines: objs.length, mailedTo: proposal.requester,
           invitations: invitations, invitError: invitError,
           testMode: !invitesEnabled_() };
}

/** Séance qui ne réserve plus rien (créneau et plafond libérés). */
function sessionInactive_(statut) {
  const st = String(statut || '').trim();
  return st === 'Annulé' || st.indexOf('Refusé') === 0;
}

/**
 * Refus d'une demande par le WFM, appliqué jusqu'au bout :
 *   1. événements Google Agenda de la demande retirés : Google prévient chaque invité ;
 *   2. séances de la demande (en attente ou confirmées) → « Refusé » : créneaux et
 *      plafonds libérés ;
 *   3. statut de la demande « Refusé — motif » ;
 *   4. demandeur prévenu par email (TL en copie) + trace Slack.
 * Ne touche qu'à la demande refusée. Les notifications sont non bloquantes.
 * Mode test (« Envoyer les invitations » = NON) : l'agenda n'est pas touché.
 */
function rejectRequest(id, reason) {
  assertAdmin_();
  const motif = t_(reason);
  if (!motif) throw new Error('Indique le motif du refus : il est envoyé au demandeur.');

  const req = getRequest_(id).values;
  if (reqField_(req, 'Statut').indexOf('Refusé') === 0) return { ok: true, already: true };

  // Relevé AVANT le changement de statut : sessionsOf_ ignore les séances inactives.
  const seances = sessionsOf_(id);
  const jours = {};
  seances.forEach(function (s) { jours[s.date] = true; });

  // Statuts d'abord : si le verrou est indisponible, rien n'a encore bougé.
  withLock_(function () {
    markSessions_(id, 'Refusé');
    setRequestStatus_(id, 'Refusé — ' + motif);
  });
  MEMO = {};

  let evenements = 0;
  Object.keys(jours).forEach(function (d) { evenements += removeEvents_(id, d, null); });

  const demandeur = t_(req[2]);
  let mailError = '';
  try {
    sendRejectionEmail_(id, t_(req[3]), demandeur, leadersOf_(req), motif, seances.length, evenements);
  } catch (e) {
    mailError = e.message;
    Logger.log('⚠️ Email de refus non envoyé — ' + id + ' : ' + e.message);
  }
  try { notifySlackRejection_(id, t_(req[3]), demandeur, motif, seances.length, evenements); }
  catch (e) { Logger.log('⚠️ Slack (refus) : ' + e.message); }

  addHistory_(id, { kind: 'Demande refusée par le WFM', msg: motif });

  return { ok: true, sessions: seances.length, events: evenements,
           testMode: !invitesEnabled_(),
           mailedTo: mailError ? '' : demandeur, mailError: mailError };
}

/**
 * Passe au statut donné les séances ENCORE ACTIVES d'une demande (en attente ou
 * confirmées). Les lignes déjà « Annulé » gardent leur historique. Lecture par
 * libellé de colonne. À appeler sous verrou.
 */
function markSessions_(id, statut) {
  const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
  if (sh.getLastRow() < 2) return 0;
  const head = ensureHeaders_(sh, SESSION_HEADERS);
  const n = sh.getLastRow() - 1;
  const cReq = head.indexOf('RequestID') + 1, cSt = head.indexOf('Statut') + 1;
  const ids = sh.getRange(2, cReq, n, 1).getValues();
  const col = sh.getRange(2, cSt, n, 1);
  const vals = col.getValues();
  let k = 0;
  for (let i = 0; i < n; i++) {
    if (ids[i][0] !== id || sessionInactive_(vals[i][0])) continue;
    vals[i][0] = statut; k++;
  }
  if (k) col.setValues(vals);
  return k;
}

/** Email au demandeur : le refus et son motif, TL en copie. */
function sendRejectionEmail_(id, formation, requester, leaders, motif, nbSeances, nbEvents) {
  if (!requester) throw new Error('demandeur inconnu');
  const cc = (leaders || []).filter(function (e) { return e && e !== requester; });
  MailApp.sendEmail({
    to: requester,
    cc: cc.join(','),
    subject: '❌ Demande non retenue — ' + formation,
    htmlBody:
      '<div style="font-family:system-ui,sans-serif;color:#1E1650;max-width:640px">'
      + '<p>Bonjour,</p><p>Le WFM n\'a pas pu retenir ta demande de planning pour <b>'
      + esc_(formation) + '</b>.</p>'
      + '<div style="background:#FFF4F2;border-left:3px solid #D64545;'
      + 'padding:12px 16px;margin:16px 0;font-size:14px;color:#7A1F1F">'
      + '<b>Motif</b><br>' + esc_(motif).replace(/\n/g, '<br>') + '</div>'
      + (nbSeances
          ? '<p style="font-size:14px">Les ' + nbSeances + ' séance(s) prévue(s) ont été retirées du planning.'
            + (nbEvents ? ' Les participants qui avaient reçu une invitation ont été prévenus par Google Agenda.' : '')
            + '</p>'
          : '')
      + '<p style="font-size:14px">Tu peux faire une nouvelle demande en tenant compte de ce motif'
      + ' (autres dates, groupe plus petit…), ou répondre à cet email pour en discuter.</p>'
      + '<p style="color:#6E6893;font-size:12px">Référence : ' + esc_(id)
      + (cc.length ? ' · En copie : ' + esc_(cc.join(', ')) : '') + '</p>'
      + '</div>',
    // Une réponse du demandeur arrive chez le WFM qui a refusé.
    replyTo: Session.getActiveUser().getEmail() || adminEmails_()[0] || '',
  });
}

/** Trace Slack du refus (même canal que les nouvelles demandes). */
function notifySlackRejection_(id, formation, requester, motif, nbSeances, nbEvents) {
  postSlack_({
    text: '❌ Demande refusée : ' + formation,
    blocks: [
      { type: 'section',
        text: { type: 'mrkdwn',
          text: '❌ *Demande refusée* — *' + formation + '*\npour ' + (requester || '—') } },
      { type: 'section', text: { type: 'mrkdwn', text: '> ' + String(motif).replace(/\n/g, '\n> ') } },
      { type: 'context', elements: [{ type: 'mrkdwn',
        text: nbSeances + ' séance(s) passée(s) en Refusé · ' + nbEvents + ' événement(s) agenda retiré(s) · '
          + 'demandeur prévenu par email · ' + id }] },
    ],
  });
}

/* ===================== SLACK ===================== */

function slackUrl_() { return t_(getParamsRaw_()['Webhook Slack']); }

/**
 * Envoi non bloquant. Renvoie false si Slack refuse le message (webhook
 * révoqué, mauvaise URL) : sans ce contrôle, un webhook mort passait pour OK.
 */
function postSlack_(payload) {
  const url = slackUrl_();
  if (!url) return false;
  try {
    const res = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    });
    const code = res.getResponseCode();
    if (code !== 200) {
      Logger.log('⚠️ Slack HTTP ' + code + ' : ' + res.getContentText());
      return false;
    }
    return true;
  } catch (e) {
    Logger.log('⚠️ Slack injoignable : ' + e.message);
    return false;
  }
}

/**
 * URL de PRODUCTION de la web app, utilisée dans tous les liens envoyés
 * (emails, Slack). ScriptApp.getService().getUrl() renvoie l'URL du
 * déploiement en cours d'utilisation : une validation faite depuis le
 * déploiement de test produisait des liens « /dev », que seuls les éditeurs du
 * script peuvent ouvrir — les destinataires tombaient sur « Demander l'accès ».
 * Surcharge possible sans toucher au code : propriété de script WEBAPP_URL.
 * ⚠️ À mettre à jour si le déploiement de production est remplacé (l'URL ne
 * change pas quand on publie une nouvelle version du même déploiement).
 */
const WEBAPP_URL_PROD = '';   // à renseigner : https://script.google.com/…/exec

function appUrl_() {
  let url = '';
  try { url = t_(PropertiesService.getScriptProperties().getProperty('WEBAPP_URL')); } catch (e) {}
  return url || WEBAPP_URL_PROD || ScriptApp.getService().getUrl();
}

function adminUrlFor_(id) {
  return appUrl_() + '?page=admin&req=' + encodeURIComponent(id);
}

/** Nouvelle demande → notification avec bouton vers l'écran de validation. */
function notifyNewRequest_(id, payload, aggs, sites) {
  const souhaits = [];
  if (payload.prefTime) souhaits.push('horaire souhaité *' + payload.prefTime + '*');
  if (payload.prefDays && payload.prefDays.length) {
    const N = ['', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
    souhaits.push('jours souhaités *' +
      payload.prefDays.map(function (d) { return N[d] || d; }).join(', ') + '*');
  }

  postSlack_({
    text: 'Nouvelle demande de formation : ' + payload.formation,
    blocks: [
      { type: 'header',
        text: { type: 'plain_text', text: '📋 Nouvelle demande de planning', emoji: true } },
      { type: 'section',
        text: { type: 'mrkdwn',
          text: '*' + payload.formation + '*\n_' + payload.type + '_' } },
      payload.summary
        ? { type: 'section', text: { type: 'mrkdwn', text: '> ' + t_(payload.summary) } }
        : { type: 'divider' },
      { type: 'section', fields: [
        { type: 'mrkdwn', text: '*Demandeur*\n' + (Session.getActiveUser().getEmail() || '—') },
        { type: 'mrkdwn', text: '*Participants*\n' + payload.experts.length + ' personnes' },
        { type: 'mrkdwn', text: '*Sites*\n' + (sites || '—') },
        { type: 'mrkdwn', text: '*Agrégats*\n' + (aggs || '—') },
        { type: 'mrkdwn', text: '*Période*\n' + payload.dateStart + ' → ' + payload.dateEnd },
        { type: 'mrkdwn', text: '*Séance*\n' + payload.duration + ' min · groupes de ' + payload.groupSize },
        { type: 'mrkdwn', text: '*Team leaders*\n' + ((payload.leaders || []).join(', ') || '—') },
      ] },
      souhaits.length
        ? { type: 'context', elements: [{ type: 'mrkdwn', text: '🕑 ' + souhaits.join(' · ') }] }
        : { type: 'context', elements: [{ type: 'mrkdwn', text: 'Aucune contrainte horaire exprimée.' }] },
      { type: 'actions', elements: [{
          type: 'button', style: 'primary',
          text: { type: 'plain_text', text: 'Ouvrir la proposition', emoji: true },
          url: adminUrlFor_(id),
        }] },
    ],
  });
}

/** Le manager a répondu → tu es prévenu sans ouvrir ta boîte mail. */
function notifySlackResponse_(id, formation, requester, accepte, detail) {
  postSlack_({
    text: (accepte ? '✅ ' : '🔄 ') + formation,
    blocks: [
      { type: 'section',
        text: { type: 'mrkdwn',
          text: (accepte ? '✅ *Planning confirmé* — ' : '🔄 *Ajustement demandé* — ')
            + '*' + formation + '*\npar ' + requester } },
      { type: 'section', text: { type: 'mrkdwn', text: detail } },
      { type: 'actions', elements: [{
          type: 'button',
          text: { type: 'plain_text', text: accepte ? 'Voir le calendrier' : 'Reprendre la demande',
                  emoji: true },
          url: accepte ? appUrl_() + '?page=admin' : adminUrlFor_(id),
        }] },
    ],
  });
}

/** Test de configuration : à lancer après avoir collé le webhook. */
function testSlack() {
  assertMaintenance_();
  if (!slackUrl_()) {
    Logger.log('❌ Aucun webhook dans l\'onglet Paramètres (ligne « Webhook Slack »).');
    return;
  }
  const ok = postSlack_({
    text: 'Test de connexion',
    blocks: [{ type: 'section', text: { type: 'mrkdwn',
      text: '🔌 *Planning formation* est bien connecté à ce canal.' } }],
  });
  Logger.log(ok ? '✅ Message accepté par Slack — vérifie le canal.'
                : '❌ Slack a refusé le message : lis la ligne « Slack HTTP » juste au-dessus.');
}

/** Nouvelle demande → email au WFM, avec lien direct vers la validation. */
function notifyAdminNewRequest_(id, payload, aggs, sites, requester) {
  const dest = adminEmails_();
  if (!dest.length) return;

  const lien = adminUrlFor_(id);
  const N = ['', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];

  const souhaits = [];
  if (payload.prefTime) souhaits.push('horaire souhaité <b>' + esc_(payload.prefTime) + '</b>');
  if (payload.prefDays && payload.prefDays.length) {
    souhaits.push('jours souhaités <b>' +
      payload.prefDays.map(function (d) { return N[d] || d; }).join(', ') + '</b>');
  }

  const ligne = function (k, v) {
    return '<tr><td style="padding:5px 16px 5px 0;color:#6E6893;white-space:nowrap">' + k +
      '</td><td style="padding:5px 0"><b>' + v + '</b></td></tr>';
  };

  MailApp.sendEmail({
    to: dest.join(','),
    subject: '📋 Nouvelle demande de formation — ' + payload.formation,
    htmlBody:
      '<div style="font-family:system-ui,sans-serif;color:#1E1650;max-width:620px">'
      + '<h2 style="margin:0 0 4px;font-size:19px">' + esc_(payload.formation) + '</h2>'
      + '<p style="margin:0 0 18px;color:#6E6893;font-size:14px">' + esc_(payload.type) + '</p>'
      + (payload.summary ? '<div style="background:#F5F2FF;border-left:3px solid #6B4EFF;'
          + 'padding:12px 16px;margin:0 0 18px;font-size:14px;color:#1E1650">'
          + '<b>Ce que le manager demande</b><br>' + esc_(payload.summary) + '</div>' : '')
      + '<table style="border-collapse:collapse;font-size:14px">'
      + ligne('Demandeur', esc_(requester))
      + ligne('Participants', payload.experts.length + ' personnes')
      + ligne('Sites', esc_(sites || '—'))
      + ligne('Agrégats', esc_(aggs || '—'))
      + ligne('Période', esc_(payload.dateStart) + ' → ' + esc_(payload.dateEnd))
      + ligne('Séance', payload.duration + ' min · groupes de ' + payload.groupSize)
      + ligne('Team leaders', esc_((payload.leaders || []).join(', ') || '—'))
      + '</table>'
      + (souhaits.length
          ? '<p style="font-size:13px;color:#3D2BA8">🕑 ' + souhaits.join(' · ') + '</p>' : '')
      + (payload.comment
          ? '<blockquote style="border-left:3px solid #6B4EFF;padding-left:12px;'
            + 'color:#3D2BA8;font-size:14px">' + esc_(payload.comment).replace(/\n/g, '<br>')
            + '</blockquote>' : '')
      + '<p style="margin-top:22px">'
      + '<a href="' + lien + '" style="background:#6B4EFF;color:#fff;padding:12px 22px;'
      + 'border-radius:9px;text-decoration:none;font-weight:600">Ouvrir la proposition</a></p>'
      + '<p style="color:#6E6893;font-size:12px">Le planning est déjà calculé : tu n\'as plus '
      + 'qu\'à ajuster les leviers et valider.</p></div>',
  });
}

/* ===================== CONFIRMATION & AGENDA ===================== */

/** Jeton par demande, stocké hors du Sheet. Le lien reçu ne vaut que pour SA demande. */
function tokenFor_(id, create) {
  const props = PropertiesService.getScriptProperties();
  let t = props.getProperty('tok_' + id);
  if (!t && create) {
    t = Utilities.getUuid().replace(/-/g, '').slice(0, 16);
    props.setProperty('tok_' + id, t);
  }
  return t;
}

function checkToken_(id, token) {
  const t = tokenFor_(id, false);
  if (!t) {
    throw new Error('Cette demande n\'existe plus (elle a été supprimée ou réinitialisée). ' +
      'Demande au WFM de relancer une proposition.');
  }
  if (t !== String(token || '').trim()) {
    throw new Error('Lien invalide. Ouvre-le directement depuis l\'email reçu.');
  }
}

/**
 * Personne qui agit sur le lien de confirmation : l'utilisateur connecté
 * (souvent un team leader en copie), suivi du demandeur s'il est différent.
 * Avant : le demandeur était toujours cité, même quand un autre avait cliqué.
 */
function auteur_(req) {
  const demandeur = t_(req[2]);
  const moi = t_(Session.getActiveUser().getEmail());
  if (!moi || moi.toLowerCase() === demandeur.toLowerCase()) return demandeur || moi;
  return moi + (demandeur ? ' (demande de ' + demandeur + ')' : '');
}

/** Team leaders d'une demande, sous forme de liste d'adresses. */
function leadersOf_(req) {
  return reqField_(req, 'Team leaders')
    .split(/[,;]/).map(function (x) { return x.trim(); }).filter(Boolean);
}

/** Agenda dédié aux séances (repli sur l'agenda personnel si le paramètre est vide). */
function targetCalendar_() {
  const id = t_(getParamsRaw_()['ID Calendrier']);
  if (!id) return CalendarApp.getDefaultCalendar();
  const cal = CalendarApp.getCalendarById(id);
  if (!cal) {
    throw new Error('Agenda « ' + id + ' » inaccessible. Vérifie l\'ID dans Paramètres ' +
      'et que le compte du script y a les droits d\'écriture.');
  }
  return cal;
}

/** Vérifie l'accès à l'agenda sans rien créer. À lancer depuis l'éditeur. */
function testCalendar() {
  assertMaintenance_();
  const id = t_(getParamsRaw_()['ID Calendrier']);
  Logger.log(id ? 'Agenda paramétré : ' + id : 'Aucun ID → agenda personnel.');
  try {
    const cal = targetCalendar_();
    Logger.log('✅ Accès confirmé : « ' + cal.getName() + ' »');
    Logger.log('   Droits d\'écriture : ' + (cal.isOwnedByMe() ? 'propriétaire' : 'partagé'));
  } catch (e) {
    Logger.log('❌ ' + e.message);
  }
}

/** Corrections manuelles nom → adresse, saisies une fois et réutilisées. */
function emailOverrides_() {
  if (MEMO.mails) return MEMO.mails;
  const sh = sheet_(CFG.SH_EMAILS, ['Nom', 'Email', 'Note']);
  const map = {};
  if (sh.getLastRow() > 1) {
    sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().forEach(function (r) {
      const n = t_(r[0]).toLowerCase(), e = t_(r[1]);
      if (n && e) map[n] = e;
    });
  }
  return (MEMO.mails = map);
}

/** Enregistre une correspondance nom → adresse (créée ou mise à jour). */
function saveEmailOverride_(nom, email) {
  const sh = sheet_(CFG.SH_EMAILS, ['Nom', 'Email', 'Note']);
  const cible = t_(nom).toLowerCase();
  const vals = sh.getLastRow() > 1
    ? sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues() : [];
  for (let i = 0; i < vals.length; i++) {
    if (t_(vals[i][0]).toLowerCase() === cible) {
      sh.getRange(i + 2, 2).setValue(safeCell_(email));
      return;
    }
  }
  sh.appendRow([safeCell_(nom), safeCell_(email), 'Corrigé le ' +
    Utilities.formatDate(new Date(), CFG.TZ, 'dd/MM/yyyy')]);
}

/**
 * Reconstruit une adresse à partir du gabarit paramétré.
 * Avec l'ID agent, prénom et nom viennent des champs séparés de la base WFM
 * (agent_firstname / agent_lastname) : « Marie Claire » + « Dupont » donne
 * marie-claire.dupont, au lieu de marie.clairedupont quand on découpe le nom
 * affiché au premier espace. Sans ID (anciennes lignes) : découpage historique.
 * L'onglet Emails reste prioritaire pour les exceptions.
 */
function emailFor_(fullName, id) {
  const over = emailOverrides_()[t_(fullName).toLowerCase()];
  if (over) return over;
  const gabarit = getParamsRaw_()['Format email'] || '{prenom}.{nom}@example.com';
  const clean = function (x) {
    return String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase().replace(/[^a-z\s-]/g, '').trim();
  };
  const fiche = t_(id) ? expertIdIndex_().byId[t_(id)] : null;
  let prenom = '', nom = '';
  if (fiche && t_(fiche.first) && t_(fiche.last)) {
    prenom = clean(fiche.first).split(/\s+/).filter(Boolean).join('-');
    nom = clean(fiche.last).split(/\s+/).filter(Boolean).join('');
  }
  if (!prenom || !nom) {
    const parts = clean(fullName).split(/\s+/).filter(Boolean);
    if (!parts.length) return '';
    prenom = parts[0];
    nom = parts.slice(1).join('') || parts[0];
  }
  return gabarit.replace('{prenom}', prenom).replace('{nom}', nom);
}

/** Diagnostic : adresses reconstruites pour tout l'effectif. */
function previewEmails() {
  assertMaintenance_();
  const rows = getExperts().map(function (p) { return p.name + '  →  ' + emailFor_(p.name, p.id); });
  Logger.log('Gabarit : ' + (getParamsRaw_()['Format email'] || '(défaut)'));
  Logger.log(rows.join('\n'));
  Logger.log('— ' + rows.length + ' adresses reconstruites. Vérifie les noms composés.');
}

/** Sessions d'une demande, regroupées (une entrée par créneau). */
function sessionsOf_(id) {
  const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
  if (sh.getLastRow() < 2) return [];
  const iId = sessionCol_(sh, 'ID agent');
  const byKey = {};
  sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues()
    .forEach(function (r) {
      if (r[1] !== id || sessionInactive_(r[11])) return;
      const k = r[6] + '|' + fmtDate_(r[3]) + '|' + hhmm_(r[4]);
      if (!byKey[k]) {
        byKey[k] = { group: r[6], date: fmtDate_(r[3]), start: hhmm_(r[4]),
                     end: hhmm_(r[5]), formation: r[2], members: [] };
      }
      byKey[k].members.push({ name: r[7], agg: r[8], site: r[9], team: r[10],
                              id: iId === -1 ? '' : t_(r[iId]) });
    });
  return Object.keys(byKey).sort().map(function (k) { return byKey[k]; });
}

/** Données affichées sur la page de confirmation du manager. */
function getConfirmData(id, token) {
  checkToken_(id, token);
  const req = getRequest_(id).values;
  return {
    id: id, formation: req[3], type: req[4], requester: req[2],
    status: reqField_(req, 'Statut'), sessions: sessionsOf_(id),
    note: reqField_(req, 'Note WFM'),
    invites: reqField_(req, 'Invitations agenda') !== 'Non' && invitesEnabled_(),
  };
}

/** Description d'un événement agenda (contient « Demande <id> » pour le retrouver). */
function eventDescription_(id, s, lien) {
  return 'Formation : ' + s.formation + '\n'
    + (lien ? '\n👉 Lien e-learning : ' + lien + '\n' : '')
    + '\nParticipants :\n' + s.members.map(function (m) {
        return '  • ' + m.name + ' (' + m.agg + ' — ' + m.site + '/' + m.team + ')';
      }).join('\n')
    + '\n\nDemande ' + id + ' — planifié par le WFM.';
}

/**
 * Le manager accepte : sessions confirmées + invitations agenda.
 *
 * Idempotent et « tout ou rien » :
 *   • un statut intermédiaire posé sous verrou empêche une double confirmation
 *     (double clic, email rouvert, deux onglets) ;
 *   • les événements existants de la demande sont purgés avant création ;
 *   • en cas d'échec, la demande revient « Attente confirmation » et le WFM
 *     est prévenu : un nouvel essai ne crée pas de doublon.
 */
function confirmAccept(id, token) {
  checkToken_(id, token);
  const sessions = sessionsOf_(id);
  if (!sessions.length) throw new Error('Aucune session à confirmer.');

  let etat = '';
  withLock_(function () {
    etat = reqField_(getRequest_(id).values, 'Statut');
    if (etat === 'Attente confirmation') setRequestStatus_(id, 'Confirmation en cours');
  });
  if (etat === 'Confirmé' || etat === 'Confirmation en cours') {
    return { ok: true, already: true, sessions: sessions.length, invitations: 0, envoyees: false };
  }
  if (etat !== 'Attente confirmation') {
    throw new Error('Cette proposition n\'est plus en attente de confirmation.');
  }

  const req = getRequest_(id).values;
  const choixWfm = reqField_(req, 'Invitations agenda') !== 'Non';
  const envoyer = choixWfm && invitesEnabled_();
  const raison = envoyer ? '' : (choixWfm ? 'Mode test : aucune invitation envoyée.'
                                          : 'Pas d\'invitation agenda pour cette formation.');
  // Qui a cliqué : souvent un team leader en copie, pas le demandeur lui-même.
  const demandeur = auteur_(req);
  const leaders = leadersOf_(req);

  let crees = 0;
  try {
    if (envoyer) crees = createInvitations_(id, sessions, req);
    // Les invitations sont parties : les deux statuts changent ensemble, avec une
    // attente plus longue pour ne pas échouer derrière une grosse suppression.
    withLock_(function () {
      setSessionsStatus_(id, 'Confirmé');
      setRequestStatus_(id, 'Confirmé');
    }, 60000);
  } catch (e) {
    try {
      withLock_(function () { setRequestStatus_(id, 'Attente confirmation'); }, 30000);
    } catch (x) {
      Logger.log('❌ ' + id + ' reste « Confirmation en cours » : ' + x.message);
    }
    Logger.log('❌ Confirmation échouée — ' + id + ' : ' + e.message);
    try { postSlack_({ text: '❌ Confirmation échouée — ' + id + ' : ' + e.message }); } catch (x) {}
    throw new Error('La confirmation n\'a pas abouti. Le WFM est prévenu, ' +
      'tu peux réessayer dans quelques minutes.');
  }

  // Récapitulatif : un échec ici ne remet pas en cause la confirmation.
  try {
    MailApp.sendEmail({
      to: adminEmails_().join(','),
      cc: leaders.join(','),
      subject: '✅ Planning confirmé — ' + req[3],
      htmlBody: '<p><b>' + esc_(demandeur) + '</b> a confirmé le planning « '
        + esc_(req[3]) + ' ».</p><p>' + sessions.length + ' session(s) · '
        + (envoyer ? crees + ' invitation(s) agenda envoyée(s).' : esc_(raison)) + '</p>',
    });
  } catch (e) { Logger.log('⚠️ Email de confirmation non envoyé : ' + e.message); }

  try {
    notifySlackResponse_(id, String(req[3]), demandeur, true,
      sessions.length + ' session(s) · ' +
      (envoyer ? crees + ' invitation(s) agenda envoyée(s).' : '_' + raison + '_'));
  } catch (e) {}

  addHistory_(id, { kind: 'Proposition confirmée', by: demandeur, slots: creneauxTexte_(sessions) });

  return { ok: true, sessions: sessions.length, invitations: crees, envoyees: envoyer,
           reason: raison };
}

/** Aperçu avant envoi : qui recevra quoi, avec l'adresse retenue et son origine. */
function getInvitePreview(id) {
  assertAdmin_();
  const sessions = sessionsOf_(id);
  const over = emailOverrides_();
  const gabarit = getParamsRaw_()['Format email'] || '{prenom}.{nom}@example.com';

  return {
    id: id,
    pattern: gabarit,
    sessions: sessions.map(function (s) {
      return {
        group: s.group, date: s.date, start: s.start, end: s.end,
        members: s.members.map(function (m) {
          const cor = over[t_(m.name).toLowerCase()];
          return {
            name: m.name, agg: m.agg, site: m.site, team: m.team,
            email: cor || emailFor_(m.name, m.id),
            manual: !!cor,
          };
        }),
      };
    }),
  };
}

/**
 * (Re)crée les événements agenda d'une demande.
 * Les événements existants de la demande sont d'abord purgés : aucun doublon.
 */
function resendInvitations(id, choix, extras) {
  assertAdmin_();
  choix = choix || {};   // { "Nom": {email, send} }

  const enPlus = (extras || []).map(function (e) { return t_(e); })
    .filter(function (e) { return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e); });

  const req = getRequest_(id).values;
  const sessions = sessionsOf_(id);
  if (!sessions.length) throw new Error('Aucune session pour cette demande.');

  // Les corrections d'adresse sont mémorisées pour les prochaines formations
  // (comparées à l'adresse calculée avec l'ID agent, comme dans l'aperçu).
  const idDe = {};
  sessions.forEach(function (s) {
    s.members.forEach(function (m) { if (m.id) idDe[m.name] = m.id; });
  });
  Object.keys(choix).forEach(function (n) {
    const e = t_(choix[n].email);
    if (e && e !== emailFor_(n, idDe[n])) saveEmailOverride_(n, e);
  });
  MEMO.mails = null;

  const params = getParamsRaw_();
  if (String(params['Envoyer les invitations'] || 'OUI').toUpperCase() === 'NON') {
    throw new Error('Le paramètre « Envoyer les invitations » est sur NON. ' +
      'Passe-le à OUI puis relance invalidateCache.');
  }

  const cal = targetCalendar_();
  const lien = reqField_(req, 'Lien e-learning');
  const lieu = lien || params['Lieu par défaut'] || 'Visio';

  const supprimes = purgeEvents_(cal, id, sessions);

  let crees = 0, ignores = 0;
  const sansEmail = [];

  sessions.forEach(function (s) {
    const invites = [];
    s.members.forEach(function (m) {
      const c = choix[m.name];
      if (c && c.send === false) { ignores++; return; }
      const e = (c && t_(c.email)) || emailFor_(m.name, m.id);
      if (e) invites.push(e); else sansEmail.push(m.name);
    });
    enPlus.forEach(function (e) { if (invites.indexOf(e) === -1) invites.push(e); });

    const ev = cal.createEvent(
      s.formation + ' — ' + s.group,
      new Date(s.date + 'T' + pad2_(s.start) + ':00'),
      new Date(s.date + 'T' + pad2_(s.end) + ':00'),
      { description: eventDescription_(id, s, lien), location: lieu,
        guests: invites.join(','), sendInvites: true }
    );
    ev.addPopupReminder(30);
    crees++;
  });

  MEMO.mails = null;
  return { ok: true, sessions: sessions.length, created: crees, skipped: ignores,
           removed: supprimes, calendar: cal.getName(), noEmail: sansEmail,
           extras: enPlus.length };
}

/** Le manager demande un ajustement : contre-proposition écrite. */
function confirmRefuse(id, token, message) {
  checkToken_(id, token);
  if (!t_(message)) throw new Error('Explique ce qui ne va pas pour que le WFM puisse ajuster.');

  const req = getRequest_(id).values;
  // Un lien d'email ouvert après un refus WFM ne doit pas ressusciter la demande.
  if (reqField_(req, 'Statut').indexOf('Refusé') === 0) {
    throw new Error('Cette demande a été refusée par le WFM. Fais une nouvelle demande si besoin.');
  }

  // Séances relevées sous le verrou, AVANT l'annulation (sessionsOf_ ignore les
  // séances annulées) : ce sont exactement celles qui vont être libérées. Le créneau
  // refusé est recopié dans la contre-proposition : sans lui, le WFM ne sait plus ce
  // que le demandeur a écarté quand il refait une proposition.
  const jours = {};
  let creneaux = '';

  // Statuts et contre-proposition en une seule section critique, AVANT de toucher
  // aux agendas : si le verrou est indisponible, rien n'a bougé et on peut réessayer.
  // Ligne relue sous verrou : elle ne peut pas être décalée avant l'écriture.
  let etat = 'Attente confirmation';
  withLock_(function () {
    // Statut relu sous verrou : un deuxième envoi (double clic, autre onglet) ou une
    // confirmation en cours ne doit pas annuler le planning une seconde fois.
    etat = reqField_(getRequest_(id).values, 'Statut');
    if (etat !== 'Attente confirmation') return;
    const refusees = sessionsOf_(id);
    refusees.forEach(function (s) { jours[s.date] = true; });
    creneaux = creneauxTexte_(refusees);
    setSessionsStatus_(id, 'Annulé');       // libère les créneaux réservés
    setRequestStatus_(id, 'À valider');     // revient dans ta file
    const sh = sheet_(CFG.SH_REQUESTS, REQ_HEADERS);
    const head = sh.getRange(1, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0]
      .map(function (h) { return String(h).trim(); });
    const col = head.indexOf('Commentaire');
    if (col === -1) return;
    const r = getRequest_(id).row;
    const avant = String(sh.getRange(r, col + 1).getValue() || '');
    sh.getRange(r, col + 1).setValue(safeCell_(
      (avant ? avant + '\n— — —\n' : '') +
      'Contre-proposition du ' + Utilities.formatDate(new Date(), CFG.TZ, 'dd/MM HH:mm') +
      ' (' + auteur_(req) + ')' + (creneaux ? ' — refusé : ' + creneaux : '') +
      ' : ' + String(message).slice(0, 2000)));
  });
  if (etat.indexOf('Refusé') === 0) {
    throw new Error('Cette demande a été refusée par le WFM. Fais une nouvelle demande si besoin.');
  }
  if (etat === 'Confirmé' || etat === 'Confirmation en cours') {
    throw new Error('Ce planning vient d\'être confirmé : contacte le WFM pour le modifier.');
  }
  if (etat !== 'Attente confirmation') {
    throw new Error('Ta demande d\'ajustement a déjà été transmise : une nouvelle proposition '
      + 't\'arrivera par email.');
  }

  // Fil des propositions : écrit dès que le refus est enregistré, avant l'agenda et
  // les notifications (un échec d'email ne doit pas faire perdre le créneau refusé).
  addHistory_(id, { kind: 'Proposition refusée', by: auteur_(req), slots: creneaux, msg: message });

  // Événements déjà envoyés pour cette demande : retirés des agendas, sinon
  // les participants garderaient des créneaux qui viennent d'être libérés.
  Object.keys(jours).forEach(function (d) { removeEvents_(id, d, null); });

  try {
    MailApp.sendEmail({
      to: adminEmails_().join(','),
      cc: leadersOf_(req).join(','),
      subject: '🔄 Ajustement demandé — ' + req[3],
      htmlBody: '<p><b>' + esc_(auteur_(req)) + '</b> demande un ajustement sur « '
        + esc_(req[3]) + ' ».</p>'
        + (creneaux ? '<p><b>Proposition refusée :</b> ' + esc_(creneaux) + '</p>' : '')
        + '<blockquote style="border-left:3px solid #6B4EFF;'
        + 'padding-left:12px;color:#3D2BA8">' + esc_(message).replace(/\n/g, '<br>')
        + '</blockquote><p>Les créneaux ont été libérés. La demande est de nouveau '
        + 'dans ta file de validation.</p>',
    });
  } catch (e) { Logger.log('⚠️ Email au WFM (ajustement) non envoyé — ' + id + ' : ' + e.message); }

  try {
    notifySlackResponse_(id, String(req[3]), auteur_(req), false,
      (creneaux ? '*Proposition refusée :* ' + slackEsc_(creneaux) + '\n' : '') +
      '> ' + slackEsc_(message).replace(/\n/g, '\n> ') +
      '\n\n_Les créneaux ont été libérés, la demande revient dans ta file._');
  } catch (e) {}

  return { ok: true };
}

/**
 * Fil d'une demande (colonne « Historique (JSON) » de Demandes) : chaque
 * proposition envoyée, mise à jour, refus avec son créneau, confirmation et
 * changement d'horaire, dans l'ordre. Le WFM voit ainsi ce qu'il a déjà
 * proposé et ce que le demandeur a écarté. Au plus 60 événements et 45 000
 * caractères (une cellule Sheets plafonne à 50 000) : les plus anciens partent.
 * Jamais bloquant : un échec d'écriture est seulement journalisé, l'action
 * principale (déjà faite) n'est pas remise en cause.
 */
const HIST_COL = 'Historique (JSON)';
const HIST_MAX = 60;
const HIST_MAX_CHARS = 45000;   // marge sous la limite de 50 000 caractères d'une cellule

function addHistory_(id, ev) {
  if (!/^REQ-/.test(String(id || ''))) return;
  try {
    withLock_(function () {
      const req = getRequest_(id).values;
      const brut = reqField_(req, HIST_COL);
      let liste = parseHistory_(brut);
      // Cellule modifiée à la main et devenue illisible : son texte est gardé en tête
      // du fil plutôt qu'écrasé.
      if (!liste.length && !/^'?\s*(\[\s*\])?\s*$/.test(brut)) {
        liste = [{ at: '', kind: 'Contenu précédent illisible', by: '', slots: '',
                   msg: String(brut).slice(0, 2000) }];
      }
      let moi = '';
      try { moi = Session.getActiveUser().getEmail() || ''; } catch (e) {}
      liste.push({
        at: Utilities.formatDate(new Date(), CFG.TZ, 'yyyy-MM-dd HH:mm'),
        kind: String(ev.kind || '').slice(0, 80),
        by: String(ev.by || moi).slice(0, 200),
        slots: String(ev.slots || '').slice(0, 800),
        msg: String(ev.msg || '').slice(0, 2000),
      });
      liste = liste.slice(-HIST_MAX);
      // Plafond en taille, pas seulement en nombre : les plus anciens partent d'abord.
      while (liste.length > 1 && JSON.stringify(liste).length > HIST_MAX_CHARS) liste.shift();
      setRequestField_(id, HIST_COL, JSON.stringify(liste));
    });
  } catch (e) {
    Logger.log('⚠️ Historique non enregistré — ' + id + ' : ' + e.message);
  }
}

/** Contenu de la colonne → liste d'événements ; [] si vide ou illisible. */
function parseHistory_(txt) {
  const s = t_(txt).replace(/^'/, '');
  if (!s) return [];
  try {
    const l = JSON.parse(s);
    return Array.isArray(l) ? l.filter(function (e) { return e && typeof e === 'object'; }) : [];
  } catch (e) { return []; }
}

/**
 * Créneaux d'une proposition, en une ligne lisible :
 * « jeudi 17 décembre, 15:15–16:00 » ou, à plusieurs séances,
 * « G1 jeudi 17 décembre, 15:15–16:00 ; G2 vendredi 18 décembre, 09:00–09:45 ».
 * Au-delà de 8 séances, la fin est résumée (« + 4 autres ») pour garder le
 * commentaire lisible. Chaîne vide si la demande n'avait aucune séance active.
 */
function creneauxTexte_(sessions) {
  const liste = (sessions || []).filter(function (s) { return s && s.date && s.start; })
    .slice().sort(function (a, b) {
      return (a.date + a.start).localeCompare(b.date + b.start);
    });
  if (!liste.length) return '';
  const plusieurs = liste.length > 1;
  const MAX = 8;
  const txt = liste.slice(0, MAX).map(function (s) {
    let jour;
    try { jour = frCreneau_(s); } catch (e) { jour = s.date + ', ' + s.start + '–' + s.end; }
    return (plusieurs && s.group ? s.group + ' ' : '') + jour;
  }).join(' ; ');
  return liste.length > MAX ? txt + ' ; + ' + (liste.length - MAX) + ' autres' : txt;
}

/** « 1 : jeudi 17 décembre, 15:15–16:00 → vendredi 18 décembre, 10:00–10:45 ». */
function deplacementTexte_(groupe, de, vers) {
  const f = function (c) {
    try { return frCreneau_(c); } catch (e) { return c.date + ', ' + c.start + '–' + c.end; }
  };
  if (!de || !vers || !de.date || !vers.date) return '';
  return (groupe ? groupe + ' : ' : '') + f(de) + ' → ' + f(vers);
}

/**
 * Statut de toutes les séances d'une demande. Sous verrou : la colonne entière
 * est réécrite, une lecture périmée restaurerait d'anciens statuts sur des
 * lignes décalées par une autre exécution.
 */
function setSessionsStatus_(id, statut) {
  withLock_(function () {
    const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
    if (sh.getLastRow() < 2) return;
    const n = sh.getLastRow() - 1;
    const ids = sh.getRange(2, 2, n, 1).getValues();
    const col = sh.getRange(2, 12, n, 1);
    const vals = col.getValues();
    let k = 0;
    for (let i = 0; i < n; i++) if (ids[i][0] === id) { vals[i][0] = statut; k++; }
    if (k) col.setValues(vals);
  });
}

function setRequestStatus_(id, statut) {
  withLock_(function () {
    const sh = sheet_(CFG.SH_REQUESTS, REQ_HEADERS);
    const head = sh.getRange(1, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0]
      .map(function (h) { return String(h).trim(); });
    const c = head.indexOf('Statut');
    if (c === -1) return;
    sh.getRange(getRequest_(id).row, c + 1).setValue(safeCell_(statut));
  });
}

/** Écrit un champ d'une demande par son libellé (colonne créée si absente). */
function setRequestField_(id, label, value) {
  withLock_(function () {
    const sh = sheet_(CFG.SH_REQUESTS, REQ_HEADERS);
    const head = sh.getRange(1, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0]
      .map(function (h) { return String(h).trim(); });
    let c = head.indexOf(label);
    if (c === -1) {
      c = head.length;
      // Une feuille neuve n'a que 26 colonnes (A à Z) : écrire au-delà échoue
      // (« coordonnées en dehors des dimensions »). On agrandit d'abord la grille.
      const max = sh.getMaxColumns();
      if (c + 1 > max) sh.insertColumnsAfter(max, c + 1 - max);
      sh.getRange(1, c + 1).setValue(label).setFontWeight('bold');
    }
    sh.getRange(getRequest_(id).row, c + 1).setValue(safeCell_(value));
  });
}

/** false = mode test global (paramètre « Envoyer les invitations » sur NON). */
function invitesEnabled_() {
  return String(getParamsRaw_()['Envoyer les invitations'] || 'OUI').toUpperCase() !== 'NON';
}

/**
 * Crée un événement par séance, avec les participants de CETTE séance en invités.
 * Les événements existants de la demande sont purgés avant : jamais de doublon.
 */
function createInvitations_(id, sessions, req) {
  const params = getParamsRaw_();
  const lien = reqField_(req, 'Lien e-learning');
  // Pour un e-learning, le lien EST le lieu : Google Calendar le rend cliquable.
  const lieu = lien || params['Lieu par défaut'] || 'Visio';
  const cal = targetCalendar_();
  purgeEvents_(cal, id, sessions);
  let n = 0;
  sessions.forEach(function (s) {
    const invites = s.members.map(function (m) { return emailFor_(m.name, m.id); }).filter(Boolean);
    const ev = cal.createEvent(
      s.formation + ' — ' + s.group,
      new Date(s.date + 'T' + pad2_(s.start) + ':00'),
      new Date(s.date + 'T' + pad2_(s.end) + ':00'),
      { description: eventDescription_(id, s, lien), location: lieu,
        guests: invites.join(','), sendInvites: true }
    );
    ev.addPopupReminder(30);
    n++;
  });
  return n;
}

/** Tableau HTML des séances, commun aux emails. */
function sessionsTableHtml_(sessions) {
  return '<table style="border-collapse:collapse;font-size:14px">' + sessions.map(function (s) {
    return '<tr><td style="padding:6px 12px 6px 0">' + esc_(s.date) + '</td>'
      + '<td style="padding:6px 12px 6px 0"><b>' + esc_(s.start) + '–' + esc_(s.end) + '</b></td>'
      + '<td style="padding:6px 12px 6px 0">' + esc_(s.group) + '</td>'
      + '<td style="padding:6px 0">' + s.members.map(function (m) { return esc_(m.name); }).join(', ')
      + '</td></tr>';
  }).join('') + '</table>';
}

/** Validation directe par le WFM : le demandeur est informé, rien à confirmer. */
function sendDirectConfirmationEmail_(id, formation, requester, sessions, leaders, elearning,
                                      note, invitations) {
  const cc = (leaders || []).filter(function (e) { return e && e !== requester; });
  MailApp.sendEmail({
    to: requester,
    cc: cc.join(','),
    subject: '✅ Planning confirmé — ' + formation,
    htmlBody:
      '<div style="font-family:system-ui,sans-serif;color:#1E1650;max-width:640px">'
      + '<p>Bonjour,</p><p>Le WFM a validé le planning de <b>' + esc_(formation) + '</b> ('
      + sessions.length + ' session' + (sessions.length > 1 ? 's' : '') + '). '
      + 'Tu n\'as rien à confirmer.</p>'
      + (note ? '<div style="background:#F5F2FF;border-left:3px solid #6B4EFF;'
          + 'padding:12px 16px;margin:16px 0;font-size:14px;color:#3D2BA8">'
          + '<b>Note du WFM</b><br>' + esc_(note).replace(/\n/g, '<br>') + '</div>' : '')
      + sessionsTableHtml_(sessions)
      + (elearning ? '<p style="font-size:14px">Lien e-learning : <a href="' + esc_(elearning)
          + '">' + esc_(elearning) + '</a></p>' : '')
      + '<p style="color:#6E6893;font-size:13px">'
      + (invitations ? invitations + ' invitation(s) agenda ont été envoyées aux participants.'
                     : 'Aucune invitation agenda n\'a été envoyée : pense à prévenir les participants.')
      + '</p>'
      + (cc.length ? '<p style="color:#6E6893;font-size:12px">En copie : '
          + esc_(cc.join(', ')) + '</p>' : '')
      + '</div>',
  });
}

/**
 * Renvoie l'email de proposition d'une demande en attente de confirmation.
 * Même jeton que le premier envoi, adresse de production : sert quand le
 * premier email était inutilisable (lien /dev) ou n'est jamais parti.
 * Ne touche ni au planning, ni aux statuts, ni aux agendas.
 */
function renvoyerProposition(id) {
  assertAdmin_();
  const req = getRequest_(id).values;
  const statut = reqField_(req, 'Statut');
  if (statut !== 'Attente confirmation') {
    throw new Error(id + ' : statut « ' + statut + ' », aucune proposition à renvoyer.');
  }
  const planning = sessionsOf_(id);
  if (!planning.length) throw new Error(id + ' : aucune séance active à proposer.');
  const demandeur = reqField_(req, 'Demandeur');
  sendValidationEmail_(id, reqField_(req, 'Formation'), demandeur, planning,
    leadersOf_(req), reqField_(req, 'Lien e-learning'), reqField_(req, 'Note WFM'),
    reqField_(req, 'Invitations agenda') !== 'Non' && invitesEnabled_(), true);
  addHistory_(id, { kind: 'Proposition renvoyée (même lien)', slots: creneauxTexte_(planning) });
  return { ok: true, id: id, to: demandeur, sessions: planning.length };
}

/**
 * Email envoyé au demandeur après ta validation.
 * renvoi = true : même proposition, renvoyée parce que le lien précédent ne marchait pas.
 */
function sendValidationEmail_(id, formation, requester, sessions, leaders, elearning, note,
                              avecInvit, renvoi) {
  const token = tokenFor_(id, true);
  const base = appUrl_();   // jamais l'URL /dev du déploiement de test
  const lien = base + '?page=confirm&id=' + encodeURIComponent(id) + '&token=' + token;

  const lignes = sessions.map(function (s) {
    return '<tr><td style="padding:6px 12px 6px 0">' + esc_(s.date) + '</td>'
      + '<td style="padding:6px 12px 6px 0"><b>' + esc_(s.start) + '–' + esc_(s.end) + '</b></td>'
      + '<td style="padding:6px 12px 6px 0">' + esc_(s.group) + '</td>'
      + '<td style="padding:6px 0">' + s.members.map(function (m) { return esc_(m.name); }).join(', ')
      + '</td></tr>';
  }).join('');

  const cc = (leaders || []).filter(function (e) { return e && e !== requester; });

  // Un renvoi porte la date dans l'objet : plusieurs propositions de la même
  // formation arrivent d'un coup et doivent rester faciles à distinguer.
  const jours = sessions.map(function (s) {
    const m = String(s.date).match(/^\d{4}-(\d{2})-(\d{2})$/);
    return m ? m[2] + '/' + m[1] : String(s.date);
  }).filter(function (d, i, a) { return a.indexOf(d) === i; });

  MailApp.sendEmail({
    to: requester,
    cc: cc.join(','),
    subject: typeof renvoi === 'string'
      ? 'Proposition de planning (mise à jour) — ' + formation + ' — ' + jours.join(', ')
      : renvoi
      ? 'Proposition de planning (nouveau lien) — ' + formation + ' — ' + jours.join(', ')
      : 'Proposition de planning — ' + formation,
    htmlBody:
      '<div style="font-family:system-ui,sans-serif;color:#1E1650;max-width:640px">'
      + (renvoi ? '<p style="background:#FFF6E5;border-left:3px solid #E8A33D;padding:10px 14px;'
          + 'font-size:14px">' + (typeof renvoi === 'string' ? esc_(renvoi)
          : 'Le lien de l\'email précédent ne fonctionnait pas '
          + '(ou l\'email n\'est jamais arrivé). Voici le planning à jour, '
          + 'avec des boutons qui marchent.') + '</p>' : '')
      + '<p>Bonjour,</p><p>Voici la proposition de planning pour <b>' + esc_(formation)
      + '</b> (' + sessions.length + ' session' + (sessions.length > 1 ? 's' : '') + ').</p>'
      + (note ? '<div style="background:#F5F2FF;border-left:3px solid #6B4EFF;'
          + 'padding:12px 16px;margin:16px 0;font-size:14px;color:#3D2BA8">'
          + '<b>Note du WFM</b><br>' + esc_(note).replace(/\n/g, '<br>') + '</div>' : '')
      + '<table style="border-collapse:collapse;font-size:14px">' + lignes + '</table>'
      + (elearning ? '<p style="font-size:14px">Lien e-learning : <a href="' + esc_(elearning)
          + '">' + esc_(elearning) + '</a><br><span style="color:#6E6893;font-size:13px">'
          + 'Il sera joint aux invitations agenda des participants.</span></p>' : '')
      + '<p style="margin-top:22px">'
      + '<a href="' + lien + '&a=ok" style="background:#6B4EFF;color:#fff;padding:12px 22px;'
      + 'border-radius:9px;text-decoration:none;font-weight:600">C\'est bon pour moi</a>'
      + '&nbsp;&nbsp;<a href="' + lien + '&a=no" style="color:#3D2BA8;padding:12px 8px">'
      + 'Je demande un ajustement</a></p>'
      + '<p style="color:#6E6893;font-size:13px">'
      + (avecInvit === false
          ? 'Aucune invitation agenda ne sera envoyée pour cette formation. '
          : 'Dès ta confirmation, les invitations agenda partent automatiquement aux participants. ')
      + 'Les créneaux restent réservés en attendant ta réponse.</p>'
      + (cc.length ? '<p style="color:#6E6893;font-size:12px">En copie : '
          + esc_(cc.join(', ')) + '</p>' : '')
      + '</div>',
  });
}

function pad2_(hhmm) {
  const m = String(hhmm).match(/(\d{1,2})[:hH](\d{2})/);
  return m ? (m[1].length === 1 ? '0' + m[1] : m[1]) + ':' + m[2] : '09:00';
}

function esc_(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* ============ SYNCHRONISATION AVEC L'AGENDA ============
 * Toute modification faite dans l'outil se répercute sur les événements.
 * Ces fonctions ne lèvent jamais d'erreur : une désynchronisation d'agenda
 * ne doit pas empêcher l'action demandée dans l'outil.
 */

/** Le calendrier cible, ou null si non configuré ou envoi désactivé. */
function calendarSafe_() {
  try {
    const p = getParamsRaw_();
    if (String(p['Envoyer les invitations'] || 'OUI').toUpperCase() === 'NON') return null;
    return targetCalendar_();
  } catch (e) {
    Logger.log('⚠️ Agenda indisponible : ' + e.message);
    return null;
  }
}

/** Événements d'une demande sur un jour (startHHMM = une séance précise, null = la journée). */
function findEvents_(cal, requestId, dateKey, startHHMM) {
  const jour = parseDate_(dateKey);
  const evs = cal.getEvents(jour, new Date(jour.getTime() + 864e5));
  const cible = startHHMM ? hhmmToMin_(startHHMM) : null;

  return evs.filter(function (ev) {
    if (String(ev.getDescription() || '').indexOf(requestId) === -1) return false;
    if (cible === null) return true;
    const d = ev.getStartTime();
    return (d.getHours() * 60 + d.getMinutes()) === cible;
  });
}

/** Supprime les événements d'une séance, ou de toute une journée d'une demande. */
function removeEvents_(requestId, dateKey, startHHMM) {
  const cal = calendarSafe_();
  if (!cal || !requestId) return 0;
  let n = 0;
  try {
    findEvents_(cal, requestId, dateKey, startHHMM).forEach(function (ev) {
      ev.deleteEvent();   // Google notifie automatiquement les invités
      n++;
    });
  } catch (e) { Logger.log('⚠️ Suppression agenda : ' + e.message); }
  return n;
}

/**
 * Supprime TOUS les événements d'une demande sur la plage de ses sessions.
 * Appelée avant toute création : c'est ce qui rend l'envoi rejouable sans doublon.
 */
function purgeEvents_(cal, id, sessions) {
  if (!sessions || !sessions.length) return 0;
  const dates = sessions.map(function (s) { return parseDate_(s.date).getTime(); });
  const debut = new Date(Math.min.apply(null, dates));
  const fin = new Date(Math.max.apply(null, dates) + 864e5);
  const marque = 'Demande ' + id + ' ';
  let n = 0;
  cal.getEvents(debut, fin).forEach(function (ev) {
    if (String(ev.getDescription() || '').indexOf(marque) !== -1) { ev.deleteEvent(); n++; }
  });
  return n;
}

/** Supprime une demande, ses sessions et son jeton. Irréversible. */
function deleteRequest(id) {
  assertAdmin_();
  if (!t_(id)) throw new Error('Identifiant manquant.');

  const shs = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
  const shr = sheet_(CFG.SH_REQUESTS, REQ_HEADERS);
  let nSessions = 0, evs = 0, trouve = false;
  const jours = {};

  // Lecture et suppression dans le même verrou : les numéros de ligne lus
  // ne peuvent pas être décalés par une autre exécution entre-temps.
  withLock_(function () {
    if (shs.getLastRow() > 1) {
      const head = ensureHeaders_(shs, SESSION_HEADERS);
      const iDate = head.indexOf('Date');
      const vals = shs.getRange(2, 1, shs.getLastRow() - 1, shs.getLastColumn()).getValues();
      for (let i = vals.length - 1; i >= 0; i--) {
        if (vals[i][1] !== id) continue;
        if (iDate !== -1) jours[fmtDate_(vals[i][iDate])] = true;
        shs.deleteRow(i + 2); nSessions++;
      }
    }
    const rows = shr.getDataRange().getValues();
    for (let i = rows.length - 1; i >= 1; i--) {
      if (rows[i][0] === id) { shr.deleteRow(i + 1); trouve = true; break; }
    }
  });

  Object.keys(jours).forEach(function (d) { evs += removeEvents_(id, d, null); });
  if (!trouve) throw new Error('Demande ' + id + ' introuvable.');

  const props = PropertiesService.getScriptProperties();
  props.deleteProperty('tok_' + id);
  props.getKeys().forEach(function (k) {
    if (k.indexOf('chg_') !== 0) return;
    const ch = changeGet_(k.slice(4));
    if (!ch || ch.id === id) props.deleteProperty(k);
  });
  MEMO = {};
  return { ok: true, sessions: nSessions, events: evs };
}

/** Écrit des lignes de session en suivant l'en-tête réel de l'onglet. */
function writeSessions_(sh, objs) {
  if (!objs.length) return;
  const head = ensureHeaders_(sh, SESSION_HEADERS);
  const rows = objs.map(function (o) {
    return head.map(function (h) { return o[h] === undefined ? '' : safeCell_(o[h]); });
  });
  const first = sh.getLastRow() + 1;
  const iDate = head.indexOf('Date');
  if (iDate !== -1) sh.getRange(first, iDate + 1, rows.length, 3).setNumberFormat('@');
  sh.getRange(first, 1, rows.length, head.length).setValues(rows);
}

/* ===================== CALENDRIER ===================== */

function getWeek(mondayIso) {
  assertAdmin_();
  const monday = parseDate_(mondayIso);
  const sunday = new Date(monday.getTime() + 6 * 864e5);
  const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
  const params = getParams();
  const raw = getParamsRaw_();

  // Bornes AFFICHÉES, indépendantes de la fenêtre de planification.
  let minStart = hhmmToMin_(raw['Calendrier — heure début'] || '08:00');
  let maxEnd = hhmmToMin_(raw['Calendrier — heure fin'] || '19:00');

  const byKey = {};
  const iChg = sessionCol_(sh, CHG_COL);
  const demandes = requestersMap_();
  const changes = {};
  if (sh.getLastRow() > 1) {
    sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues()
      .forEach(function (r) {
        if (!r[0]) return;
        const d = parseDate_(fmtDate_(r[3]));
        if (d < monday || d > sunday) return;
        if (sessionInactive_(r[11])) return;

        const k = r[0] + '|' + fmtDate_(r[3]) + '|' + hhmm_(r[4]);
        if (!byKey[k]) {
          const dem = demandes[r[1]] || {};
          byKey[k] = { key: k, sessionId: r[0], requestId: r[1],
            date: fmtDate_(r[3]), start: hhmm_(r[4]), end: hhmm_(r[5]),
            formation: r[2], group: r[6], status: String(r[11]).trim(),
            requester: dem.requester || '', reqStatus: dem.status || '', change: null,
            members: [], aggs: {}, sites: {} };
        }
        const cid = iChg === -1 ? '' : t_(r[iChg]);
        if (cid && !byKey[k].change) {
          if (!(cid in changes)) changes[cid] = changeGet_(cid);
          const ch = changes[cid];
          if (ch && ch.state === 'pending' && !changeExpired_(ch)) {
            byKey[k].change = { to: ch.to, at: ch.at, by: ch.by, note: ch.note || '' };
          }
        }
        byKey[k].members.push({ name: t_(r[7]), agg: t_(r[8]) || '—',
                                site: t_(r[9]), team: t_(r[10]) });
        byKey[k].aggs[t_(r[8]) || '—'] = (byKey[k].aggs[t_(r[8]) || '—'] || 0) + 1;
        const st = t_(r[9]) || '—';
        byKey[k].sites[st] = (byKey[k].sites[st] || 0) + 1;

        minStart = Math.min(minStart, hhmmToMin_(hhmm_(r[4])));
        maxEnd = Math.max(maxEnd, hhmmToMin_(hhmm_(r[5])));
      });
  }

  return {
    monday: mondayIso,
    days: [1, 2, 3, 4, 5, 6, 7],
    planningDays: params.days,
    startMin: minStart, endMin: maxEnd,
    standardStart: params.startMin, standardEnd: params.endMin,
    allSites: knownSites_(), allAggs: knownAggs_(),
    sessions: Object.keys(byKey).map(function (k) { return byKey[k]; }),
  };
}

/** Demandeur et statut de chaque demande : { id: { requester, status } }. */
function requestersMap_() {
  const sh = sheet_(CFG.SH_REQUESTS, REQ_HEADERS);
  const out = {};
  if (sh.getLastRow() < 2) return out;
  const iSt = REQ_HEADERS.indexOf('Statut');
  // Seuls Demandeur et Statut servent : pas besoin de lire les colonnes lourdes (JSON).
  sh.getRange(2, 1, sh.getLastRow() - 1, iSt + 1)
    .getValues().forEach(function (r) {
      if (r[0]) out[r[0]] = { requester: t_(r[2]), status: t_(r[iSt]) };
    });
  return out;
}

/** Création manuelle d'une séance depuis la console WFM (conflit signalé, pas bloqué). */
function createManualSession(p) {
  assertAdmin_();
  if (!t_(p.title)) throw new Error('Donne un intitulé à la séance.');
  if (!t_(p.date) || !t_(p.start)) throw new Error('Date et heure de début obligatoires.');

  const dur = Math.max(5, Number(p.duration) || 30);
  const startMin = hhmmToMin_(p.start);
  const endMin = startMin + dur;
  const dateKey = fmtDate_(p.date);

  const membres = (p.members && p.members.length) ? withIds_(p.members, true)
    : [{ name: '(bloc manuel)', agg: '—', site: '—', team: '—' }];

  const conflits = [];
  if (p.members && p.members.length) {
    const noms = personIndex_(membres);
    loadBookedSessions_(null).forEach(function (b) {
      if (!b.name || b.dateKey !== dateKey || !noms.has(b)) return;
      if (b.start < endMin && startMin < b.end) {
        conflits.push(b.name + ' (déjà pris de ' + minToHhmm_(b.start) +
          ' à ' + minToHhmm_(b.end) + ')');
      }
    });
    if (conflits.length && !p.force) return { ok: false, conflicts: conflits };
  }

  const id = newId_('MAN');
  const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
  const now = new Date();

  withLock_(function () {
    writeSessions_(sh, membres.map(function (m) {
      return {
        'SessionID': id + '-G1', 'RequestID': id, 'Formation': t_(p.title),
        'Date': dateKey, 'Début': minToHhmm_(startMin), 'Fin': minToHhmm_(endMin),
        'Groupe': 'Manuel', 'Participant': m.name, 'Agrégat': m.agg,
        'Site': m.site, 'Équipe': m.team, 'Statut': 'Confirmé',
        'Origine': 'Manuel WFM',
        'Déclaré par': Session.getActiveUser().getEmail() || '', 'Déclaré le': now,
        'Type': t_(p.type) || 'Bloc manuel',
        'Conflit signalé': conflits.length ? conflits.join(' | ') : '',
        'ID agent': m.id || '',
      };
    }));
  });

  MEMO = {};
  return { ok: true, id: id, count: membres.length, conflicts: conflits };
}

/**
 * Retrouve les lignes d'une séance précise : SessionID + date + heure.
 * En mode série, le même SessionID existe à plusieurs dates.
 */
function findSessionRows_(sh, head, key) {
  const at = function (r, h) { const i = head.indexOf(h); return i === -1 ? '' : r[i]; };
  const rows = [];
  if (sh.getLastRow() < 2) return rows;
  sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues()
    .forEach(function (r, i) {
      if (String(r[0]) !== String(key.sessionId)) return;
      if (fmtDate_(at(r, 'Date')) !== fmtDate_(key.date)) return;
      if (hhmm_(at(r, 'Début')) !== hhmm_(key.start)) return;
      rows.push({ line: i + 2, values: r });
    });
  return rows;
}

/** Déplace une séance (durée conservée). Conflits signalés, pas bloqués. */
function moveSession(key, newDate, newStart, force, quiet) {
  assertAdmin_();
  const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
  const head = ensureHeaders_(sh, SESSION_HEADERS);
  const lignes = findSessionRows_(sh, head, key);
  if (!lignes.length) throw new Error('Séance introuvable.');

  const at = function (r, h) { const i = head.indexOf(h); return i === -1 ? '' : r[i]; };
  const ref = lignes[0].values;
  const duree = hhmmToMin_(hhmm_(at(ref, 'Fin'))) - hhmmToMin_(hhmm_(at(ref, 'Début')));
  const debut = hhmmToMin_(newStart);
  const fin = debut + Math.max(5, duree);
  const dateKey = fmtDate_(newDate);

  const conflits = slotConflicts_(lignes, at, key, dateKey, debut, fin);
  if (conflits.length && !force) return { ok: false, conflicts: conflits };

  const iDate = head.indexOf('Date'), iDeb = head.indexOf('Début'), iFin = head.indexOf('Fin');
  const iChg = head.indexOf(CHG_COL);
  withLock_(function () {
    // Lignes relues sous verrou : celles lues plus haut ont pu être décalées.
    const aJour = findSessionRows_(sh, head, key);
    if (!aJour.length) throw new Error('Séance introuvable : elle vient d\'être modifiée. Recharge la page.');
    const remplaces = {};
    aJour.forEach(function (l) {
      sh.getRange(l.line, iDate + 1, 1, 3).setNumberFormat('@');
      sh.getRange(l.line, iDate + 1).setValue(safeCell_(dateKey));
      sh.getRange(l.line, iDeb + 1).setValue(minToHhmm_(debut));
      sh.getRange(l.line, iFin + 1).setValue(minToHhmm_(fin));
      // Déplacée directement : le nouvel horaire proposé au demandeur ne vaut plus.
      if (iChg !== -1 && t_(l.values[iChg])) {
        remplaces[t_(l.values[iChg])] = true;
        sh.getRange(l.line, iChg + 1).setValue('');
      }
    });
    Object.keys(remplaces).forEach(function (cid) { changeClose_(cid, 'superseded'); });
  });

  // L'événement suit la séance. setTime prévient automatiquement les invités.
  let evs = 0;
  const reqId = String(at(ref, 'RequestID') || '');
  const cal = calendarSafe_();
  if (cal && reqId) {
    try {
      findEvents_(cal, reqId, fmtDate_(key.date), hhmm_(key.start)).forEach(function (ev) {
        ev.setTime(new Date(dateKey + 'T' + pad2_(minToHhmm_(debut)) + ':00'),
                   new Date(dateKey + 'T' + pad2_(minToHhmm_(fin)) + ':00'));
        evs++;
      });
    } catch (e) { Logger.log('⚠️ Déplacement agenda : ' + e.message); }
  }

  // quiet : appel interne (requestSessionMove écrit lui-même le fil).
  if (!quiet && /^REQ-/.test(reqId)) {
    const avant = { date: fmtDate_(at(ref, 'Date')), start: hhmm_(at(ref, 'Début')),
                    end: hhmm_(at(ref, 'Fin')) };
    addHistory_(reqId, { kind: 'Séance déplacée sans accord',
      slots: deplacementTexte_(t_(at(ref, 'Groupe')), avant,
        { date: dateKey, start: minToHhmm_(debut), end: minToHhmm_(fin) }) });
  }

  MEMO = {};
  return { ok: true, moved: lignes.length, date: dateKey,
           start: minToHhmm_(debut), end: minToHhmm_(fin),
           conflicts: conflits, events: evs };
}

/**
 * Participants de la séance déjà pris ailleurs sur le créneau visé.
 * Ne compte ni la séance elle-même, ni le nouvel horaire qu'elle a déjà proposé.
 */
function slotConflicts_(lignes, at, key, dateKey, debut, fin) {
  const participants = personIndex_(lignes.map(function (l) {
    return { name: at(l.values, 'Participant'), id: at(l.values, 'ID agent') };
  }));
  // Seul le changement porté par CES lignes est ignoré : en série, une autre date
  // du même SessionID peut avoir proposé ce créneau.
  const propres = {};
  lignes.forEach(function (l) { const c = t_(at(l.values, CHG_COL)); if (c) propres[c] = true; });
  const conflits = [];
  loadBookedSessions_(null).forEach(function (b) {
    if (!b.name || b.dateKey !== dateKey || !participants.has(b)) return;
    if (b.dateKey === fmtDate_(key.date) &&
        b.start === hhmmToMin_(hhmm_(key.start))) return;   // c'est elle-même
    if (b.pending && propres[b.pending]) return;
    if (b.start < fin && debut < b.end) {
      conflits.push(b.name + ' (déjà pris de ' + minToHhmm_(b.start) +
        ' à ' + minToHhmm_(b.end) + ')');
    }
  });
  return conflits;
}

/* ============ CHANGEMENT D'HORAIRE SOUMIS AU DEMANDEUR ============
 * Le WFM glisse une séance confirmée vers un autre horaire et demande l'accord :
 *   • la séance GARDE son horaire confirmé (Sessions et agendas) ; le nouvel
 *     horaire est noté à part (propriété chg_<id>) et réservé (loadBookedSessions_) ;
 *   • le demandeur reçoit un email avec un lien propre à ce changement ;
 *   • il confirme → la séance et les invitations passent au nouvel horaire ;
 *     il refuse → rien à défaire, la séance reste où elle était.
 * Toute autre modification de la séance (déplacement direct, suppression,
 * nouvelle validation de la demande) rend le lien caduc.
 */

function changeGet_(cid) {
  const raw = PropertiesService.getScriptProperties().getProperty('chg_' + cid);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

function changePut_(ch) {
  PropertiesService.getScriptProperties().setProperty('chg_' + ch.cid, JSON.stringify(ch));
}

/** Clôt un changement encore en attente (sinon le laisse tel quel) et le renvoie. */
function changeClose_(cid, state, extra) {
  const ch = changeGet_(cid);
  if (!ch || ch.state !== 'pending') return ch;
  ch.state = state;
  ch.doneAt = new Date().toISOString();
  Object.keys(extra || {}).forEach(function (k) { ch[k] = extra[k]; });
  changePut_(ch);
  return ch;
}

/** Changements clos depuis plus de 60 jours : retirés des propriétés du script. */
function purgeOldChanges_() {
  const props = PropertiesService.getScriptProperties();
  const limite = Date.now() - 60 * 864e5;
  props.getKeys().forEach(function (k) {
    if (k.indexOf('chg_') !== 0) return;
    const ch = changeGet_(k.slice(4));
    if (!ch || (ch.state !== 'pending' && Date.parse(ch.doneAt || ch.at || 0) < limite)) {
      props.deleteProperty(k);
    }
  });
}

/** Lignes encore actives d'une séance qui porte ce changement. */
function changeRows_(sh, head, ch) {
  const iChg = head.indexOf(CHG_COL), iSt = head.indexOf('Statut');
  const out = [];
  if (iChg === -1 || sh.getLastRow() < 2) return out;
  sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues()
    .forEach(function (r, i) {
      if (String(r[0]) !== String(ch.sessionId) || t_(r[iChg]) !== ch.cid) return;
      if (sessionInactive_(r[iSt])) return;
      out.push({ line: i + 2, values: r });
    });
  return out;
}

function checkChange_(id, token, cid) {
  const ch = changeGet_(cid);
  if (!ch || ch.id !== id) {
    throw new Error('Ce lien ne correspond à aucun changement d\'horaire. ' +
      'Ouvre-le directement depuis l\'email reçu.');
  }
  if (ch.token !== String(token || '').trim()) {
    throw new Error('Lien invalide. Ouvre-le directement depuis l\'email reçu.');
  }
  return ch;
}

/** L'horaire actuel ou l'horaire proposé a déjà commencé : le changement ne s'applique plus. */
function changeExpired_(ch) {
  const maintenant = fmtDateObj_(new Date()) + ' ' + Utilities.formatDate(new Date(), CFG.TZ, 'HH:mm');
  return [ch.from, ch.to].some(function (c) { return c.date + ' ' + pad2_(c.start) <= maintenant; });
}

/** « mercredi 2 décembre » */
function frJour_(dateKey) {
  const J = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
  const M = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août',
             'septembre', 'octobre', 'novembre', 'décembre'];
  const d = parseDate_(dateKey);
  return J[d.getDay()] + ' ' + d.getDate() + ' ' + M[d.getMonth()];
}

function frCreneau_(c) { return frJour_(c.date) + ', ' + c.start + '–' + c.end; }

function hex_(n) {
  let s = '';
  while (s.length < n) s += Utilities.getUuid().replace(/-/g, '');
  return s.slice(0, n);
}

/**
 * Déplacement depuis le calendrier WFM avec l'accord du demandeur.
 *   demande « Confirmé »             → changement soumis au demandeur (voir plus haut) ;
 *   demande « Attente confirmation » → séance déplacée et proposition renvoyée à jour ;
 *   autre statut, séance manuelle    → refusé : utiliser moveSession (sans demander).
 * Conflits signalés comme pour moveSession ; force = passer outre.
 */
function requestSessionMove(key, newDate, newStart, force, note) {
  assertAdmin_();
  if (!key || typeof key !== 'object' || !key.sessionId) {
    throw new Error('Séance mal identifiée : recharge la page et réessaie.');
  }
  const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
  const head = ensureHeaders_(sh, SESSION_HEADERS);
  const lignes = findSessionRows_(sh, head, key);
  if (!lignes.length) throw new Error('Séance introuvable : recharge la page.');
  const at = function (r, h) { const i = head.indexOf(h); return i === -1 ? '' : r[i]; };
  const ref = lignes[0].values;

  const reqId = t_(at(ref, 'RequestID'));
  if (!/^REQ-/.test(reqId)) {
    throw new Error('Cette séance ne vient pas d\'une demande : il n\'y a personne à qui ' +
      'demander l\'accord. Déplace-la sans demander.');
  }
  const req = getRequest_(reqId).values;
  const statut = reqField_(req, 'Statut');
  const demandeur = t_(req[2]);
  if (!demandeur) throw new Error('Demande sans demandeur : déplace la séance sans demander.');

  const de = { date: fmtDate_(at(ref, 'Date')), start: hhmm_(at(ref, 'Début')),
               end: hhmm_(at(ref, 'Fin')) };
  const duree = hhmmToMin_(de.end) - hhmmToMin_(de.start);
  const debut = hhmmToMin_(newStart);
  const fin = debut + Math.max(5, duree);
  const vers = { date: fmtDate_(newDate), start: minToHhmm_(debut), end: minToHhmm_(fin) };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(vers.date) || !/^\d{1,2}[:hH]\d{2}$/.test(t_(newStart))) {
    throw new Error('Nouvel horaire invalide : recharge la page et réessaie.');
  }
  if (vers.date === de.date && vers.start === de.start) {
    throw new Error('La séance est déjà à cet horaire.');
  }
  if (vers.date < fmtDateObj_(new Date())) throw new Error('Ce jour est passé : choisis une autre date.');
  // En série, le même SessionID existe à d'autres dates : on ne pose pas une date sur une autre.
  if (findSessionRows_(sh, head, { sessionId: key.sessionId, date: vers.date, start: vers.start }).length) {
    throw new Error('Une autre date de cette série est déjà à cet horaire : choisis un autre créneau.');
  }
  const message = t_(note).slice(0, 2000);

  const conflits = slotConflicts_(lignes, at, key, vers.date, debut, fin);
  if (conflits.length && !force) return { ok: false, conflicts: conflits };

  // Proposition pas encore confirmée : on la met à jour et on la renvoie.
  if (statut === 'Attente confirmation') {
    moveSession(key, vers.date, vers.start, true, true);
    try {
      sendValidationEmail_(reqId, req[3], demandeur, sessionsOf_(reqId), leadersOf_(req),
        reqField_(req, 'Lien e-learning'), message || reqField_(req, 'Note WFM'),
        reqField_(req, 'Invitations agenda') !== 'Non' && invitesEnabled_(),
        'Le planning a changé : ' + (t_(at(ref, 'Groupe')) || 'une séance') + ' passe du '
          + frCreneau_(de) + ' au ' + frCreneau_(vers) + '. Voici la proposition à jour.');
    } catch (e) {
      MEMO = {};
      try {
        moveSession({ sessionId: key.sessionId, date: vers.date, start: vers.start }, de.date, de.start, true, true);
      } catch (x) {
        throw new Error('L\'email au demandeur n\'est pas parti (' + e.message + ') et la séance est '
          + 'restée au ' + frCreneau_(vers) + ' : recharge la page et vérifie.');
      }
      MEMO = {};
      throw new Error('L\'email au demandeur n\'est pas parti (' + e.message + ') : '
        + 'rien n\'a changé, réessaie.');
    }
    addHistory_(reqId, { kind: 'Proposition mise à jour',
      slots: deplacementTexte_(t_(at(ref, 'Groupe')), de, vers), msg: message });
    MEMO = {};
    return { ok: true, mode: 'proposal', to: vers, from: de, conflicts: conflits,
             requester: demandeur };
  }
  if (statut !== 'Confirmé') {
    throw new Error('La demande est « ' + (statut || 'sans statut') + ' » : il n\'y a pas de ' +
      'planning confirmé à faire valider. Déplace la séance sans demander.');
  }
  if (changeExpired_({ from: de, to: vers })) {
    throw new Error('Cette séance a déjà commencé, ou le nouvel horaire est déjà passé : le demandeur '
      + 'ne pourrait plus confirmer. Déplace-la sans demander si besoin.');
  }

  try { purgeOldChanges_(); } catch (e) { Logger.log('⚠️ Purge des changements : ' + e.message); }
  const ch = {
    cid: hex_(12), id: reqId, token: hex_(16), sessionId: String(key.sessionId),
    group: t_(at(ref, 'Groupe')), formation: t_(at(ref, 'Formation')) || t_(req[3]),
    from: de, to: vers, note: message, state: 'pending',
    by: Session.getActiveUser().getEmail() || '', at: new Date().toISOString(),
  };
  const iChg = head.indexOf(CHG_COL);
  let remplace = '';
  withLock_(function () {
    const aJour = findSessionRows_(sh, head, key);
    if (!aJour.length) throw new Error('Séance introuvable : elle vient d\'être modifiée. Recharge la page.');
    aJour.forEach(function (l) {
      const avant = t_(l.values[iChg]);
      if (avant) remplace = avant;
      sh.getRange(l.line, iChg + 1).setValue(ch.cid);
    });
    if (remplace) changeClose_(remplace, 'superseded');
    changePut_(ch);
  });

  try {
    sendChangeEmail_(ch, req, lignes.map(function (l) { return t_(at(l.values, 'Participant')); }));
  } catch (e) {
    // Sans email, personne ne peut répondre : le changement est retiré et celui
    // qu'il remplaçait (s'il y en avait un) redevient la demande en cours.
    withLock_(function () {
      const nos = changeRows_(sh, head, ch);
      nos.forEach(function (l) { sh.getRange(l.line, iChg + 1).setValue(remplace || ''); });
      changeClose_(ch.cid, 'cancelled');
      // Une demande plus récente a déjà pris la main : on ne rétablit rien.
      if (remplace && nos.length) {
        const avant = changeGet_(remplace);
        if (avant && avant.state === 'superseded') {
          avant.state = 'pending'; delete avant.doneAt;
          changePut_(avant);
        }
      }
    });
    throw new Error('L\'email au demandeur n\'est pas parti (' + e.message + ') : '
      + 'rien n\'a changé, réessaie.');
  }
  addHistory_(reqId, { kind: 'Changement d\'horaire proposé',
    slots: deplacementTexte_(ch.group, de, vers), msg: message });
  MEMO = {};
  return { ok: true, mode: 'change', to: vers, from: de, conflicts: conflits,
           requester: demandeur, replaced: !!remplace };
}

/** Email au demandeur (team leaders en copie) : nouvel horaire à confirmer. */
function sendChangeEmail_(ch, req, noms) {
  const demandeur = t_(req[2]);
  const cc = leadersOf_(req).filter(function (e) {
    return e && e.toLowerCase() !== demandeur.toLowerCase(); });
  const lien = appUrl_() + '?page=confirm&id=' + encodeURIComponent(ch.id)
    + '&token=' + ch.token + '&chg=' + ch.cid;
  const court = function (c) { return c.date.slice(8, 10) + '/' + c.date.slice(5, 7) + ' ' + c.start; };
  const invit = reqField_(req, 'Invitations agenda') !== 'Non' && invitesEnabled_();
  const ligne = function (titre, valeur) {
    return '<tr><td style="padding:6px 16px 6px 0;color:#6E6893;vertical-align:top">' + titre
      + '</td><td style="padding:6px 0">' + valeur + '</td></tr>';
  };
  MailApp.sendEmail({
    to: demandeur,
    cc: cc.join(','),
    subject: 'Changement d\'horaire à confirmer — ' + ch.formation + ' — '
      + (ch.group ? ch.group + ' : ' : '') + court(ch.from) + ' → ' + court(ch.to),
    htmlBody:
      '<div style="font-family:system-ui,sans-serif;color:#1E1650;max-width:640px">'
      + '<p>Bonjour,</p><p>Le WFM propose de déplacer une séance de <b>' + esc_(ch.formation)
      + '</b>' + (ch.group ? ' (' + esc_(ch.group) + ')' : '') + '.</p>'
      + '<table style="border-collapse:collapse;font-size:14px">'
      + ligne('Horaire actuel', '<s>' + esc_(frCreneau_(ch.from)) + '</s>')
      + ligne('Nouvel horaire', '<b>' + esc_(frCreneau_(ch.to)) + '</b>')
      + ligne('Participants', (noms || []).map(esc_).join(', '))
      + '</table>'
      + (ch.note ? '<div style="background:#F5F2FF;border-left:3px solid #6B4EFF;'
          + 'padding:12px 16px;margin:16px 0;font-size:14px;color:#3D2BA8">'
          + '<b>Message du WFM</b><br>' + esc_(ch.note).replace(/\n/g, '<br>') + '</div>' : '')
      + '<p style="margin-top:22px">'
      + '<a href="' + lien + '&a=ok" style="background:#6B4EFF;color:#fff;padding:12px 22px;'
      + 'border-radius:9px;text-decoration:none;font-weight:600">Je confirme le nouvel horaire</a>'
      + '&nbsp;&nbsp;<a href="' + lien + '&a=no" style="color:#3D2BA8;padding:12px 8px">'
      + 'Je garde l\'horaire actuel</a></p>'
      + '<p style="color:#6E6893;font-size:13px">Tant que tu n\'as pas répondu, la séance reste '
      + 'à l\'horaire actuel' + (invit ? ' dans l\'agenda des participants. Dès ta confirmation, '
      + 'leur invitation est déplacée automatiquement.' : '.') + '</p>'
      + (cc.length ? '<p style="color:#6E6893;font-size:12px">En copie : '
          + esc_(cc.join(', ')) + '</p>' : '')
      + '</div>',
  });
}

/** Données de la page de confirmation d'un changement d'horaire. */
function getChangeData(id, token, cid) {
  const ch = checkChange_(id, token, cid);
  const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
  const head = ensureHeaders_(sh, SESSION_HEADERS);
  const lignes = ch.state === 'pending' ? changeRows_(sh, head, ch) : [];
  const iNom = head.indexOf('Participant');
  let invit = invitesEnabled_();
  try { invit = invit && reqField_(getRequest_(id).values, 'Invitations agenda') !== 'Non'; } catch (e) {}
  return {
    id: id, formation: ch.formation, group: ch.group, from: ch.from, to: ch.to,
    note: ch.note || '',
    state: ch.state !== 'pending' ? ch.state
         : !lignes.length ? 'obsolete' : changeExpired_(ch) ? 'expired' : 'pending',
    members: lignes.map(function (l) { return t_(l.values[iNom]); }),
    invites: invit,
  };
}

/** Le demandeur accepte le nouvel horaire : séance et invitations déplacées. */
function confirmChange(id, token, cid) {
  checkChange_(id, token, cid);
  const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
  const head = ensureHeaders_(sh, SESSION_HEADERS);
  const iDate = head.indexOf('Date'), iDeb = head.indexOf('Début'), iFin = head.indexOf('Fin');
  const iChg = head.indexOf(CHG_COL);
  let ch = null, lignes = [], deja = false, conflits = [];
  withLock_(function () {
    ch = changeGet_(cid);
    if (ch.state !== 'pending') { deja = true; return; }
    lignes = changeRows_(sh, head, ch);
    const occupe = findSessionRows_(sh, head, { sessionId: ch.sessionId, date: ch.to.date, start: ch.to.start })
      .some(function (r) { return !lignes.some(function (l) { return l.line === r.line; }); });
    if (lignes.length && occupe) {
      lignes.forEach(function (l) { sh.getRange(l.line, iChg + 1).setValue(''); });
      lignes = [];
    }
    if (!lignes.length) { ch = changeClose_(cid, 'obsolete'); return; }
    if (changeExpired_(ch)) {
      lignes.forEach(function (l) { sh.getRange(l.line, iChg + 1).setValue(''); });
      ch = changeClose_(cid, 'expired');
      return;
    }
    // Conflits apparus depuis la proposition : signalés au WFM, sans bloquer.
    try {
      const at = function (r, h) { const i = head.indexOf(h); return i === -1 ? '' : r[i]; };
      conflits = slotConflicts_(lignes, at, { sessionId: ch.sessionId, date: ch.from.date, start: ch.from.start },
        ch.to.date, hhmmToMin_(ch.to.start), hhmmToMin_(ch.to.end));
    } catch (e) { conflits = []; }
    lignes.forEach(function (l) {
      sh.getRange(l.line, iDate + 1, 1, 3).setNumberFormat('@');
      sh.getRange(l.line, iDate + 1).setValue(safeCell_(ch.to.date));
      sh.getRange(l.line, iDeb + 1).setValue(ch.to.start);
      sh.getRange(l.line, iFin + 1).setValue(ch.to.end);
      sh.getRange(l.line, iChg + 1).setValue('');
    });
    ch = changeClose_(cid, 'accepted', { doneBy: Session.getActiveUser().getEmail() || '' });
  }, 60000);
  if (deja) return { ok: true, already: true, state: ch.state, to: ch.to, from: ch.from };
  if (ch.state === 'obsolete') {
    throw new Error('Ce changement n\'est plus d\'actualité : le WFM a modifié ou supprimé '
      + 'la séance entre-temps. Contacte-le si besoin.');
  }
  if (ch.state === 'expired') {
    const maintenant = fmtDateObj_(new Date()) + ' ' + Utilities.formatDate(new Date(), CFG.TZ, 'HH:mm');
    const commencee = ch.from.date + ' ' + pad2_(ch.from.start) <= maintenant;
    throw new Error('Trop tard : ' + (commencee ? 'la séance a déjà commencé ou eu lieu'
      : 'le nouvel horaire proposé est déjà passé') + '. Rien n\'a été changé ; contacte le WFM si besoin.');
  }

  // L'événement est encore à l'ancien horaire : il suit (Google prévient les invités).
  let evs = 0;
  const cal = calendarSafe_();
  if (cal) {
    try {
      findEvents_(cal, id, ch.from.date, ch.from.start).forEach(function (ev) {
        ev.setTime(new Date(ch.to.date + 'T' + pad2_(ch.to.start) + ':00'),
                   new Date(ch.to.date + 'T' + pad2_(ch.to.end) + ':00'));
        evs++;
      });
    } catch (e) { Logger.log('⚠️ Changement d\'horaire, agenda : ' + e.message); }
  }

  notifyChange_(ch, true, evs, conflits);
  addHistory_(id, { kind: 'Changement d\'horaire accepté', by: ch.doneBy,
    slots: deplacementTexte_(ch.group, ch.from, ch.to) });
  MEMO = {};
  return { ok: true, events: evs, to: ch.to, from: ch.from };
}

/** Le demandeur garde l'horaire actuel : rien ne bouge, le WFM est prévenu. */
function refuseChange(id, token, cid, message) {
  checkChange_(id, token, cid);
  const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
  const head = ensureHeaders_(sh, SESSION_HEADERS);
  const iChg = head.indexOf(CHG_COL);
  let ch = null, deja = false;
  withLock_(function () {
    ch = changeGet_(cid);
    if (ch.state !== 'pending') { deja = true; return; }
    const lignes = changeRows_(sh, head, ch);
    if (!lignes.length) { ch = changeClose_(cid, 'obsolete'); return; }
    lignes.forEach(function (l) { sh.getRange(l.line, iChg + 1).setValue(''); });
    ch = changeClose_(cid, 'refused', { doneBy: Session.getActiveUser().getEmail() || '',
                                        message: t_(message).slice(0, 2000) });
  });
  if (deja) return { ok: true, already: true, state: ch.state, to: ch.to, from: ch.from };
  if (ch.state === 'obsolete') {
    throw new Error('Ce changement n\'est plus d\'actualité : le WFM a modifié ou supprimé '
      + 'la séance entre-temps. Contacte-le si besoin.');
  }
  notifyChange_(ch, false, 0, []);
  addHistory_(id, { kind: 'Changement d\'horaire refusé', by: ch.doneBy,
    slots: deplacementTexte_(ch.group, ch.from, ch.to), msg: ch.message });
  MEMO = {};
  return { ok: true, from: ch.from, to: ch.to };
}

/** Le WFM retire un changement en attente (le lien du demandeur devient caduc). */
function cancelSessionChange(key) {
  assertAdmin_();
  const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
  const head = ensureHeaders_(sh, SESSION_HEADERS);
  const iChg = head.indexOf(CHG_COL);
  let n = 0;
  const annules = [];
  withLock_(function () {
    const lignes = findSessionRows_(sh, head, key);
    const cids = {};
    lignes.forEach(function (l) {
      const c = t_(l.values[iChg]);
      if (!c) return;
      cids[c] = true;
      sh.getRange(l.line, iChg + 1).setValue('');
      n++;
    });
    Object.keys(cids).forEach(function (c) {
      const avant = changeGet_(c);
      const fait = changeClose_(c, 'cancelled', { doneBy: Session.getActiveUser().getEmail() || '' });
      if (avant && avant.state === 'pending' && fait) annules.push(fait);
    });
  });
  if (!n) throw new Error('Aucun changement d\'horaire en attente sur cette séance.');
  annules.forEach(function (c) {
    if (c && c.id && c.from && c.to) {
      addHistory_(c.id, { kind: 'Changement d\'horaire retiré par le WFM',
        slots: deplacementTexte_(c.group, c.from, c.to) });
    }
  });
  MEMO = {};
  return { ok: true };
}

/** Réponse du demandeur : email au WFM (team leaders en copie) et Slack. */
function notifyChange_(ch, accepte, evs, conflits) {
  let req = null;
  try { req = getRequest_(ch.id).values; } catch (e) {}
  const qui = ch.doneBy || (req ? t_(req[2]) : '');
  const titre = (accepte ? '✅ Nouvel horaire confirmé — ' : '🔄 Horaire actuel conservé — ')
    + ch.formation + (ch.group ? ' — ' + ch.group : '');
  const corps = accepte
    ? '<p><b>' + esc_(qui) + '</b> a confirmé le nouvel horaire : <b>' + esc_(frCreneau_(ch.to))
      + '</b> (au lieu du ' + esc_(frCreneau_(ch.from)) + ').</p><p>' + evs
      + ' invitation(s) agenda déplacée(s).</p>'
      + (conflits.length ? '<p style="color:#A25B00">⚠️ Déjà pris sur ce créneau depuis la '
        + 'proposition : ' + esc_(conflits.join(', ')) + '.</p>' : '')
    : '<p><b>' + esc_(qui) + '</b> garde l\'horaire actuel : la séance reste le <b>'
      + esc_(frCreneau_(ch.from)) + '</b> (nouvel horaire proposé : ' + esc_(frCreneau_(ch.to)) + ').</p>'
      + (ch.message ? '<p><b>Son message :</b><br>' + esc_(ch.message).replace(/\n/g, '<br>') + '</p>' : '');
  try {
    MailApp.sendEmail({
      to: adminEmails_().join(','),
      cc: req ? leadersOf_(req).join(',') : '',
      subject: titre,
      htmlBody: '<div style="font-family:system-ui,sans-serif;color:#1E1650">' + corps
        + '<p><a href="' + adminUrlFor_(ch.id) + '">Ouvrir la demande</a></p></div>',
    });
  } catch (e) { Logger.log('⚠️ Email au WFM (changement) : ' + e.message); }
  try {
    postSlack_({ text: slackEsc_(titre) + (accepte ? '' : (ch.message ? ' — « ' + slackEsc_(ch.message) + ' »' : ''))
      + '\n' + (accepte ? 'Nouvel horaire : ' + frCreneau_(ch.to) : 'Reste le ' + frCreneau_(ch.from))
      + ' · par ' + slackEsc_(qui) });
  } catch (e) {}
}

/** Texte libre dans un message Slack : < > & neutralisés (pas de @channel ni de faux liens). */
function slackEsc_(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Remplace la liste des participants d'une séance (traçabilité conservée). */
function setSessionMembers(key, members, force) {
  assertAdmin_();
  if (!members || !members.length) {
    throw new Error('Une séance doit garder au moins un participant. ' +
      'Pour la retirer entièrement, utilise la suppression.');
  }

  const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
  const head = ensureHeaders_(sh, SESSION_HEADERS);
  const lignes = findSessionRows_(sh, head, key);
  if (!lignes.length) throw new Error('Séance introuvable.');

  const at = function (r, h) { const i = head.indexOf(h); return i === -1 ? '' : r[i]; };
  const ref = lignes[0].values;
  const dateKey = fmtDate_(at(ref, 'Date'));
  const debut = hhmm_(at(ref, 'Début'));
  const fin = hhmm_(at(ref, 'Fin'));

  // Le calendrier n'envoie pas toujours l'ID : on reprend celui déjà enregistré
  // sur la séance pour la même personne (site + équipe + nom, comme la master
  // list), sinon un agent sorti de la master list perdrait son ID à la moindre
  // modification. Un homonyme d'un autre site n'hérite pas de cet ID.
  const cleSeance = function (site, team, nom) { return t_(site) + '|' + t_(team) + '|' + nameKey_(nom); };
  const idsSeance = {};
  lignes.forEach(function (l) {
    const i = t_(at(l.values, 'ID agent'));
    const k = cleSeance(at(l.values, 'Site'), at(l.values, 'Équipe'), at(l.values, 'Participant'));
    if (i && nameKey_(at(l.values, 'Participant'))) (idsSeance[k] = idsSeance[k] || {})[i] = true;
  });
  members = withIds_(members.map(function (m) {
    if (!m || typeof m !== 'object' || t_(m.id)) return m;
    const ids = Object.keys(idsSeance[cleSeance(m.site, m.team, m.name)] || {});
    if (ids.length !== 1) return m;
    const o = {};
    Object.keys(m).forEach(function (k) { o[k] = m[k]; });
    o.id = ids[0];
    return o;
  }), true);
  const anciens = personIndex_(lignes.map(function (l) {
    return { name: at(l.values, 'Participant'), id: at(l.values, 'ID agent') };
  }));
  const nouveaux = members.filter(function (m) { return !anciens.has(m); });
  const conflits = [];
  if (nouveaux.length) {
    const a = hhmmToMin_(debut), b = hhmmToMin_(fin);
    const cible = personIndex_(nouveaux);
    loadBookedSessions_(null).forEach(function (x) {
      if (!x.name || x.dateKey !== dateKey || !cible.has(x)) return;
      if (x.start < b && a < x.end) {
        conflits.push(x.name + ' (déjà pris de ' + minToHhmm_(x.start) +
          ' à ' + minToHhmm_(x.end) + ')');
      }
    });
    if (conflits.length && !force) return { ok: false, conflicts: conflits };
  }

  const base = {};
  SESSION_HEADERS.forEach(function (h) { base[h] = at(ref, h); });

  withLock_(function () {
    // Lignes relues sous verrou : supprimer celles lues plus haut pourrait
    // effacer une autre séance si la feuille a bougé entre-temps.
    const aJour = findSessionRows_(sh, head, key);
    if (!aJour.length) throw new Error('Séance introuvable : elle vient d\'être modifiée. Recharge la page.');
    aJour.slice().reverse().forEach(function (l) { sh.deleteRow(l.line); });

    writeSessions_(sh, members.map(function (m) {
      const o = {};
      SESSION_HEADERS.forEach(function (h) { o[h] = base[h]; });
      o['Date'] = dateKey; o['Début'] = debut; o['Fin'] = fin;
      o['Participant'] = m.name; o['Agrégat'] = m.agg;
      o['Site'] = m.site; o['Équipe'] = m.team; o['ID agent'] = m.id || '';
      return o;
    }));
  });

  let evs = 0;
  const reqId = String(at(ref, 'RequestID') || '');
  const cal = calendarSafe_();
  if (cal && reqId) {
    try {
      const voulus = {};
      members.forEach(function (m) {
        const e = emailFor_(m.name, m.id);
        if (e) voulus[e.toLowerCase()] = true;
      });
      findEvents_(cal, reqId, dateKey, debut).forEach(function (ev) {
        const actuels = {};
        ev.getGuestList().forEach(function (g) {
          const e = g.getEmail().toLowerCase();
          actuels[e] = true;
          if (!voulus[e]) ev.removeGuest(e);
        });
        Object.keys(voulus).forEach(function (e) {
          if (!actuels[e]) ev.addGuest(e);
        });
        evs++;
      });
    } catch (e) { Logger.log('⚠️ Mise à jour invités : ' + e.message); }
  }

  MEMO = {};
  return { ok: true, count: members.length, conflicts: conflits, events: evs };
}

/**
 * Suppression d'UNE séance, agenda compris.
 * key = { sessionId, date, start } : en mode série ou en plages multiples,
 * le même SessionID existe à plusieurs dates — seule celle-ci disparaît.
 */
function deleteSession(key) {
  assertAdmin_();
  if (!key || typeof key !== 'object' || !key.sessionId) {
    throw new Error('Séance à supprimer mal identifiée : recharge la page et réessaie.');
  }
  const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
  if (sh.getLastRow() < 2) return { ok: true, removed: 0, events: 0 };
  const head = ensureHeaders_(sh, SESSION_HEADERS);

  let n = 0, reqId = '';
  const iChg = head.indexOf(CHG_COL);
  withLock_(function () {
    const lignes = findSessionRows_(sh, head, key);
    if (lignes.length) reqId = String(lignes[0].values[1]);
    const cids = {};
    lignes.forEach(function (l) { if (iChg !== -1 && t_(l.values[iChg])) cids[t_(l.values[iChg])] = true; });
    lignes.slice().reverse().forEach(function (l) { sh.deleteRow(l.line); n++; });
    Object.keys(cids).forEach(function (c) { changeClose_(c, 'cancelled'); });
  });

  const evs = reqId ? removeEvents_(reqId, fmtDate_(key.date), hhmm_(key.start)) : 0;
  MEMO = {};
  return { ok: true, removed: n, events: evs };
}

/**
 * Calendrier des site managers. Les noms ne sont renvoyés que pour les
 * demandes de l'utilisateur courant.
 */
function getWeekPublic(mondayIso) {
  const me = (Session.getActiveUser().getEmail() || '').toLowerCase();
  const monday = parseDate_(mondayIso);
  const sunday = new Date(monday.getTime() + 6 * 864e5);
  const params = getParams();
  const raw = getParamsRaw_();

  const owner = {};
  const shr = sheet_(CFG.SH_REQUESTS, REQ_HEADERS);
  if (shr.getLastRow() > 1) {
    const rows = shr.getDataRange().getValues();
    const head = rows[0].map(function (h) { return String(h).trim(); });
    const iId = head.indexOf('ID'), iWho = head.indexOf('Demandeur');
    if (iId !== -1 && iWho !== -1) {
      rows.slice(1).forEach(function (r) {
        if (r[iId]) owner[r[iId]] = String(r[iWho] || '').toLowerCase();
      });
    }
  }

  let minStart = hhmmToMin_(raw['Calendrier — heure début'] || '08:00');
  let maxEnd = hhmmToMin_(raw['Calendrier — heure fin'] || '19:00');

  const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
  const byKey = {};

  if (sh.getLastRow() > 1) {
    sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues()
      .forEach(function (r) {
        if (!r[0]) return;
        const d = parseDate_(fmtDate_(r[3]));
        if (d < monday || d > sunday) return;
        if (sessionInactive_(r[11])) return;

        const k = r[0] + '|' + fmtDate_(r[3]) + '|' + hhmm_(r[4]);
        if (!byKey[k]) {
          byKey[k] = {
            date: fmtDate_(r[3]), start: hhmm_(r[4]), end: hhmm_(r[5]),
            formation: r[2], group: r[6], status: String(r[11]).trim(),
            mine: (owner[r[1]] === me), count: 0, aggs: {}, sites: {}, members: [],
          };
        }
        byKey[k].count++;
        const agg = t_(r[8]) || '—';
        byKey[k].aggs[agg] = (byKey[k].aggs[agg] || 0) + 1;
        const st = t_(r[9]) || '—';
        byKey[k].sites[st] = (byKey[k].sites[st] || 0) + 1;
        if (byKey[k].mine) {
          byKey[k].members.push({ name: t_(r[7]), agg: agg,
                                  site: t_(r[9]), team: t_(r[10]) });
        }
        minStart = Math.min(minStart, hhmmToMin_(hhmm_(r[4])));
        maxEnd = Math.max(maxEnd, hhmmToMin_(hhmm_(r[5])));
      });
  }

  return {
    monday: mondayIso,
    days: [1, 2, 3, 4, 5, 6, 7],
    planningDays: params.days,
    startMin: minStart, endMin: maxEnd,
    standardStart: params.startMin, standardEnd: params.endMin,
    allSites: knownSites_(), allAggs: knownAggs_(),
    sessions: Object.keys(byKey).map(function (k) { return byKey[k]; }),
  };
}

/** Sites présents dans l'effectif — référence stable pour les filtres. */
function knownSites_() {
  const set = {};
  try { getExperts().forEach(function (p) { set[p.site] = true; }); } catch (e) {}
  return Object.keys(set).sort();
}

/** Agrégats présents dans l'effectif. */
function knownAggs_() {
  const set = {};
  try { getExperts().forEach(function (p) { set[p.agg] = true; }); } catch (e) {}
  return Object.keys(set).sort();
}

/* ===================== TEAM LEADERS ===================== */

/** Calendrier des team leaders : tout est visible, les noms sur leurs propres déclarations. */
function getWeekTL(mondayIso) {
  const me = (Session.getActiveUser().getEmail() || '').toLowerCase();
  const monday = parseDate_(mondayIso);
  const sunday = new Date(monday.getTime() + 6 * 864e5);
  const params = getParams();
  const raw = getParamsRaw_();

  let minStart = hhmmToMin_(raw['Calendrier — heure début'] || '08:00');
  let maxEnd = hhmmToMin_(raw['Calendrier — heure fin'] || '19:00');

  const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
  const head = ensureHeaders_(sh, SESSION_HEADERS);
  const at = function (r, label) {
    const i = head.indexOf(label);
    return i === -1 ? '' : r[i];
  };

  const byKey = {};
  if (sh.getLastRow() > 1) {
    sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues()
      .forEach(function (r) {
        if (!r[0]) return;
        if (sessionInactive_(at(r, 'Statut'))) return;
        const d = parseDate_(fmtDate_(at(r, 'Date')));
        if (d < monday || d > sunday) return;

        const k = r[0] + '|' + fmtDate_(at(r, 'Date')) + '|' + hhmm_(at(r, 'Début'));
        if (!byKey[k]) {
          byKey[k] = {
            sessionId: String(r[0]),
            date: fmtDate_(at(r, 'Date')),
            start: hhmm_(at(r, 'Début')), end: hhmm_(at(r, 'Fin')),
            formation: String(at(r, 'Formation')),
            group: String(at(r, 'Groupe')),
            status: String(at(r, 'Statut')).trim(),
            origin: String(at(r, 'Origine') || 'Planifié'),
            declaredBy: String(at(r, 'Déclaré par') || ''),
            mine: String(at(r, 'Déclaré par') || '').toLowerCase() === me,
            count: 0, aggs: {}, sites: {}, members: [],
          };
        }
        byKey[k].count++;
        const agg = t_(at(r, 'Agrégat')) || '—';
        const site = t_(at(r, 'Site')) || '—';
        byKey[k].aggs[agg] = (byKey[k].aggs[agg] || 0) + 1;
        byKey[k].sites[site] = (byKey[k].sites[site] || 0) + 1;
        if (byKey[k].mine) {
          byKey[k].members.push({ name: t_(at(r, 'Participant')), agg: agg,
                                  site: site, team: t_(at(r, 'Équipe')) });
        }
        minStart = Math.min(minStart, hhmmToMin_(hhmm_(at(r, 'Début'))));
        maxEnd = Math.max(maxEnd, hhmmToMin_(hhmm_(at(r, 'Fin'))));
      });
  }

  return {
    monday: mondayIso, days: [1, 2, 3, 4, 5, 6, 7],
    planningDays: params.days,
    startMin: minStart, endMin: maxEnd,
    standardStart: params.startMin, standardEnd: params.endMin,
    allSites: knownSites_(), allAggs: knownAggs_(),
    sessions: Object.keys(byKey).map(function (k) { return byKey[k]; }),
  };
}

/** Types de séance proposés aux team leaders. */
function getTLTypes() {
  return ['Brief flash', 'Coaching individuel', 'Formation produit',
          'Reprise de procédure', 'Retour qualité', 'Réunion d\'équipe',
          'Onboarding', 'Autre'];
}

/**
 * Déclaration d'une formation par un team leader.
 * Les conflits ne bloquent pas (la séance a réellement eu lieu) mais sont
 * signalés au déclarant puis consignés dans la ligne.
 */
function declareTraining(p) {
  const me = Session.getActiveUser().getEmail() || '';
  if (!me) throw new Error('Impossible d\'identifier ton compte.');
  if (!t_(p.title)) throw new Error('Donne un nom à la formation.');
  if (!t_(p.type)) throw new Error('Choisis un type de séance.');
  if (!t_(p.date) || !t_(p.start)) throw new Error('Date et heure de début obligatoires.');
  if (!p.members || !p.members.length) throw new Error('Sélectionne au moins un participant.');
  const long = tooLong_([['Nom de la formation', p.title, 200], ['Type de séance', p.type, 100]]);
  if (long) throw new Error(long);
  if (p.members.length > 500) throw new Error('Trop de participants (500 maximum).');
  // ID agent attribué côté serveur (écran ouvert à tout le domaine).
  p.members = withIds_(p.members, false);

  const dur = Math.max(5, Number(p.duration) || 30);
  const startMin = hhmmToMin_(p.start);
  const endMin = startMin + dur;
  const dateKey = fmtDate_(p.date);

  const booked = loadBookedSessions_(null);
  const noms = personIndex_(p.members);
  const conflits = [];
  booked.forEach(function (b) {
    if (!b.name || !noms.has(b)) return;
    if (b.dateKey !== dateKey) return;
    if (b.start < endMin && startMin < b.end) {
      conflits.push(b.name + ' (déjà pris de ' + minToHhmm_(b.start) +
        ' à ' + minToHhmm_(b.end) + ')');
    }
  });

  if (conflits.length && !p.force) {
    return { ok: false, conflicts: conflits };
  }

  const id = newId_('TL');
  const now = new Date();

  withLock_(function () {
    const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
    writeSessions_(sh, p.members.map(function (m) {
      return {
        'SessionID': id + '-G1', 'RequestID': id, 'Formation': t_(p.title),
        'Date': dateKey, 'Début': minToHhmm_(startMin), 'Fin': minToHhmm_(endMin),
        'Groupe': 'TL', 'Participant': m.name, 'Agrégat': m.agg,
        'Site': m.site, 'Équipe': m.team, 'Statut': 'Confirmé',
        'Origine': 'Déclaré TL', 'Déclaré par': me, 'Déclaré le': now,
        'Type': t_(p.type),
        'Conflit signalé': conflits.length ? conflits.join(' | ') : '',
        'ID agent': m.id || '',
      };
    }));
  });

  // Écart entre la fin de la formation et sa déclaration — l'indicateur de fraîcheur
  const fin = new Date(parseDate_(dateKey).getTime() + endMin * 60000);
  const retardH = Math.round((now.getTime() - fin.getTime()) / 36e5 * 10) / 10;

  try {
    notifyTLDeclaration_(id, p, me, conflits, retardH);
  } catch (e) { Logger.log('⚠️ Notification TL : ' + e.message); }

  MEMO = {};
  return { ok: true, id: id, count: p.members.length, lateHours: retardH,
           conflicts: conflits };
}

/** Le WFM est informé de chaque déclaration, avec le signal de fraîcheur. */
function notifyTLDeclaration_(id, p, me, conflits, retardH) {
  const fraicheur = retardH < 0
    ? 'déclarée <b>' + Math.abs(retardH) + ' h à l\'avance</b>'
    : (retardH <= 2 ? 'déclarée <b>en temps réel</b>'
                    : 'déclarée <b>' + retardH + ' h après la fin</b>');

  const corps =
    '<div style="font-family:system-ui,sans-serif;color:#1E1650;max-width:600px">'
    + '<h2 style="margin:0 0 4px;font-size:18px">' + esc_(p.title) + '</h2>'
    + '<p style="margin:0 0 16px;color:#6E6893;font-size:14px">' + esc_(p.type)
    + ' · ' + esc_(p.date) + ' ' + esc_(p.start) + ' · ' + p.duration + ' min</p>'
    + '<p style="font-size:14px">Déclarée par <b>' + esc_(me) + '</b> pour '
    + p.members.length + ' participant(s) — ' + fraicheur + '.</p>'
    + (conflits.length
        ? '<div style="background:#FFF4E0;color:#A25B00;padding:11px 14px;'
          + 'border-radius:9px;font-size:13px"><b>Chevauchement signalé</b><br>'
          + esc_(conflits.join(' · ')) + '</div>'
        : '')
    + '</div>';

  const dest = adminEmails_();
  if (dest.length) {
    MailApp.sendEmail({
      to: dest.join(','),
      subject: (conflits.length ? '⚠️ ' : '📝 ') + 'Formation déclarée — ' + p.title,
      htmlBody: corps,
    });
  }

  postSlack_({
    text: 'Formation déclarée : ' + p.title,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn',
        text: (conflits.length ? '⚠️ ' : '📝 ') + '*Formation déclarée* — *' + p.title + '*\n'
          + '_' + p.type + '_ · ' + p.date + ' ' + p.start + ' · ' + p.duration + ' min' } },
      { type: 'section', fields: [
        { type: 'mrkdwn', text: '*Déclarée par*\n' + me },
        { type: 'mrkdwn', text: '*Participants*\n' + p.members.length },
        { type: 'mrkdwn', text: '*Fraîcheur*\n' + fraicheur.replace(/<\/?b>/g, '') },
        { type: 'mrkdwn', text: '*Conflit*\n' + (conflits.length ? 'oui' : 'non') },
      ] },
    ],
  });
}

/* ===================== TABLEAU DE BORD ===================== */

/** Vue WFM : tout, y compris le suivi des déclarations team leaders. */
function trainingStats(fromIso, toIso, site) {
  assertAdmin_();
  return computeStats_(fromIso, toIso, site, true);
}

/** Vue site managers : mêmes volumes, sans le suivi nominatif des déclarants. */
function trainingStatsPublic(fromIso, toIso, site) {
  const r = computeStats_(fromIso, toIso, site, false);
  r.byDeclarer = [];
  r.byOrigin = [];
  r.kpi.freshRate = null;
  return r;
}

/**
 * Indicateurs du tableau de bord — définitions (à reporter dans le dictionnaire WFM) :
 *
 *   Population      séances « Confirmé » uniquement (ni en attente, ni annulées)
 *   Séances         créneaux distincts (SessionID + date + heure)
 *   Personnes       experts distincts ; « (bloc manuel) » n'est pas une personne
 *   Heures agent    Σ participants × durée : le temps réellement sorti de la production
 *   Capacité        effectif de l'agrégat (du site filtré) × 35 h × semaines de la période
 *   Mobilisation    heures agent de l'agrégat ÷ capacité
 *   Temps réel      part des séances DÉCLARÉES PAR UN TL enregistrées ≤ 2 h après la fin
 *   Comparaison     période précédente de même durée, mêmes filtres
 */
function computeStats_(fromIso, toIso, site, withDeclarers) {
  const sh = sheet_(CFG.SH_SESSIONS, SESSION_HEADERS);
  const today = parseDate_(fmtDateObj_(new Date()));
  const to = toIso ? parseDate_(toIso) : today;
  const from = fromIso ? parseDate_(fromIso) : addDays_(to, -90);
  const nbJours = Math.max(1, Math.round((to - from) / 864e5) + 1);
  const prevTo = addDays_(from, -1);
  const prevFrom = addDays_(prevTo, -(nbJours - 1));
  const grain = nbJours <= 31 ? 'day' : (nbJours <= 190 ? 'week' : 'month');
  const filtreSite = t_(site);

  const bucketOf = function (d) {
    if (grain === 'day') return fmtDateObj_(d);
    if (grain === 'month') return fmtDateObj_(new Date(d.getFullYear(), d.getMonth(), 1));
    return fmtDateObj_(addDays_(d, -(isoDow_(d) - 1)));
  };

  const vide = {
    from: fmtDateObj_(from), to: fmtDateObj_(to), site: filtreSite, sites: knownSites_(),
    days: nbJours, grain: grain,
    kpi: { sessions: 0, experts: 0, participations: 0, hours: 0,
           freshRate: null, tlSessions: 0, conflicts: 0 },
    prev: { sessions: 0, experts: 0, hours: 0 },
    timeline: [], bySite: [], byType: [], byAgg: [], byWeekday: [0, 0, 0, 0, 0, 0, 0],
    byOrigin: [], byDeclarer: [],
  };
  if (sh.getLastRow() < 2) return vide;

  const head = ensureHeaders_(sh, SESSION_HEADERS);
  const idx = {};
  SESSION_HEADERS.forEach(function (h) { idx[h] = head.indexOf(h); });
  const at = function (r, h) { return idx[h] === -1 ? '' : r[idx[h]]; };

  const add = function (o, k, f, v) {
    if (!o[k]) o[k] = {};
    o[k][f] = (o[k][f] || 0) + v;
  };

  const seen = {}, prevSeen = {}, experts = {}, prevExperts = {};
  const bySite = {}, byType = {}, byAgg = {}, byOrigin = {}, bucket = {}, decl = {};
  const byWeekday = [0, 0, 0, 0, 0, 0, 0];
  const prev = { sessions: 0, minutes: 0 };
  let nSessions = 0, nParticipations = 0, personMinutes = 0, nConflicts = 0;
  const tlDelays = [];

  const lignes = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();

  // Lignes sans ID dont la master list ne retrouve pas l'agent (parti, inactif) :
  // si ce nom n'a qu'un seul ID dans l'onglet, c'est la même personne. Sans cela,
  // un agent avec des lignes anciennes (sans ID) et récentes compterait deux fois.
  const idsParNom = {};
  lignes.forEach(function (r) {
    const i = t_(at(r, 'ID agent')), n = nameKey_(at(r, 'Participant'));
    if (i && n) (idsParNom[n] = idsParNom[n] || {})[i] = true;
  });
  const idUniqueDuNom = function (nom) {
    const ids = Object.keys(idsParNom[nameKey_(nom)] || {});
    return ids.length === 1 ? ids[0] : '';
  };

  lignes.forEach(function (r) {
    if (!r[0]) return;
    if (String(at(r, 'Statut')).trim() !== 'Confirmé') return;

    const dateKey = fmtDate_(at(r, 'Date'));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return;
    const d = parseDate_(dateKey);

    const st = t_(at(r, 'Site')) || '—';
    if (filtreSite && st !== filtreSite) return;

    const a = hhmmToMin_(hhmm_(at(r, 'Début')));
    const b = hhmmToMin_(hhmm_(at(r, 'Fin')));
    const dur = Math.max(0, b - a);
    const nom = t_(at(r, 'Participant'));
    const personne = !!nom && nom !== '(bloc manuel)';
    // Personnes distinctes : par ID agent (deux homonymes comptent pour deux) ;
    // lignes antérieures à l'ID : ID retrouvé dans la master list si possible.
    const membre = withIds_([{ id: at(r, 'ID agent'), name: nom,
      site: at(r, 'Site'), team: at(r, 'Équipe') }], true)[0];
    if (!membre.id && idUniqueDuNom(nom)) membre.id = idUniqueDuNom(nom);
    const qui = personKey_(membre);
    const key = r[0] + '|' + dateKey + '|' + hhmm_(at(r, 'Début'));

    /* ---- Période précédente : uniquement pour la comparaison ---- */
    if (d >= prevFrom && d <= prevTo) {
      if (personne) { prevExperts[qui] = true; prev.minutes += dur; }
      if (!prevSeen[key]) { prevSeen[key] = true; prev.sessions++; }
      return;
    }
    if (d < from || d > to) return;

    const agg = t_(at(r, 'Agrégat')) || '—';
    const type = String(at(r, 'Type') || '(non précisé)');
    const origin = String(at(r, 'Origine') || 'Planifié');

    /* ---- Niveau participant : le coût réel en temps agent ---- */
    if (personne) {
      nParticipations++;
      personMinutes += dur;
      experts[qui] = true;
      add(bySite, st, 'participants', 1); add(bySite, st, 'minutes', dur);
      add(byAgg, agg, 'participants', 1); add(byAgg, agg, 'minutes', dur);
      add(byType, type, 'participants', 1);
    }

    /* ---- Niveau séance : compté une seule fois ---- */
    if (seen[key]) return;
    seen[key] = true;

    nSessions++;
    add(bySite, st, 'sessions', 1);
    add(byType, type, 'sessions', 1);
    add(byOrigin, origin, 'sessions', 1);
    add(bucket, bucketOf(d), 'sessions', 1);
    byWeekday[isoDow_(d) - 1]++;

    if (origin === 'Déclaré TL') {
      const who = String(at(r, 'Déclaré par') || '(inconnu)').toLowerCase();
      if (!decl[who]) decl[who] = { sessions: 0, delays: [], conflicts: 0 };
      decl[who].sessions++;
      if (String(at(r, 'Conflit signalé'))) { decl[who].conflicts++; nConflicts++; }

      // Fraîcheur : heures entre la fin de la séance et sa déclaration
      const quand = at(r, 'Déclaré le');
      if (quand) {
        const ts = (quand instanceof Date) ? quand.getTime() : new Date(quand).getTime();
        if (!isNaN(ts)) {
          const ecart = Math.round((ts - (d.getTime() + b * 60000)) / 36e5 * 10) / 10;
          decl[who].delays.push(ecart);
          tlDelays.push(ecart);
        }
      }
    }
  });

  const h1 = function (m) { return Math.round(m / 60 * 10) / 10; };

  /* ---- Courbe continue sur toute la période, semaines vides comprises ---- */
  const timeline = [];
  const moisCourts = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août',
                      'sept.', 'oct.', 'nov.', 'déc.'];
  let cur = parseDate_(bucketOf(from));
  let garde = 0;
  while (cur <= to && garde++ < 400) {
    const k = fmtDateObj_(cur);
    timeline.push({
      key: k,
      label: grain === 'month'
        ? moisCourts[cur.getMonth()]
        : cur.getDate() + ' ' + moisCourts[cur.getMonth()],
      sessions: (bucket[k] && bucket[k].sessions) || 0,
    });
    if (grain === 'day') cur = addDays_(cur, 1);
    else if (grain === 'month') cur = new Date(cur.getFullYear(), cur.getMonth() + 1, 1);
    else cur = addDays_(cur, 7);
  }

  /* ---- Mobilisation par agrégat : le dénominateur suit le filtre site ---- */
  const effectif = {};
  try {
    getExperts().forEach(function (p) {
      if (filtreSite && p.site !== filtreSite) return;
      effectif[p.agg] = (effectif[p.agg] || 0) + 1;
    });
  } catch (e) {}
  const semaines = nbJours / 7;
  const byAggList = Object.keys(byAgg).map(function (k) {
    const eff = effectif[k] || 0;
    const capacite = eff * 35 * semaines;          // heures disponibles, ordre de grandeur
    const heures = h1(byAgg[k].minutes || 0);
    return {
      key: k, headcount: eff, participants: byAgg[k].participants || 0,
      hours: heures, capacity: Math.round(capacite),
      shrink: capacite ? Math.round(heures / capacite * 1000) / 10 : null,
    };
  }).sort(function (x, y) { return (y.shrink || 0) - (x.shrink || 0); });

  const list = function (o, sortField) {
    return Object.keys(o).map(function (k) {
      return { key: k, sessions: o[k].sessions || 0, participants: o[k].participants || 0,
               hours: h1(o[k].minutes || 0) };
    }).sort(function (x, y) { return y[sortField] - x[sortField]; });
  };

  const median = function (arr) {
    if (!arr.length) return null;
    const t = arr.slice().sort(function (x, y) { return x - y; });
    const m = Math.floor(t.length / 2);
    return t.length % 2 ? t[m] : Math.round((t[m - 1] + t[m]) / 2 * 10) / 10;
  };

  const byDeclarer = !withDeclarers ? [] : Object.keys(decl).map(function (k) {
    const o = decl[k];
    const frais = o.delays.filter(function (x) { return x <= 2; }).length;
    return {
      who: k, sessions: o.sessions, conflicts: o.conflicts,
      medianDelay: median(o.delays),
      freshShare: o.delays.length ? Math.round(frais / o.delays.length * 100) : null,
    };
  }).sort(function (x, y) { return y.sessions - x.sessions; });

  const fraisTotal = tlDelays.filter(function (x) { return x <= 2; }).length;
  const tlSessions = Object.keys(decl).reduce(function (s, k) { return s + decl[k].sessions; }, 0);

  return {
    from: fmtDateObj_(from), to: fmtDateObj_(to), site: filtreSite, sites: knownSites_(),
    days: nbJours, grain: grain,
    kpi: {
      sessions: nSessions,
      experts: Object.keys(experts).length,
      participations: nParticipations,
      hours: h1(personMinutes),
      freshRate: tlDelays.length ? Math.round(fraisTotal / tlDelays.length * 100) : null,
      tlSessions: tlSessions,
      conflicts: nConflicts,
    },
    prev: { sessions: prev.sessions, experts: Object.keys(prevExperts).length,
            hours: h1(prev.minutes) },
    timeline: timeline,
    bySite: list(bySite, 'participants'),
    byType: list(byType, 'sessions'),
    byAgg: byAggList,
    byWeekday: byWeekday,
    byOrigin: list(byOrigin, 'sessions'),
    byDeclarer: byDeclarer,
  };
}

/* ===================== UTILITAIRES ===================== */

function t_(v) { return v === null || v === undefined ? '' : String(v).trim(); }
function num_(v, d) { return (v === undefined || v === null || v === '' || isNaN(v)) ? d : Number(v); }

/** Renvoie toujours « HH:mm », que la cellule contienne du texte ou une valeur horaire. */
function hhmm_(v) {
  if (v instanceof Date) {
    return Utilities.formatDate(v, SpreadsheetApp.getActiveSpreadsheet()
      .getSpreadsheetTimeZone(), 'HH:mm');
  }
  const m = String(v == null ? '' : v).match(/(\d{1,2})[:hH](\d{2})/);
  return m ? (m[1].length === 1 ? '0' + m[1] : m[1]) + ':' + m[2] : '';
}

function hhmmToMin_(s) {
  const m = String(s).match(/(\d{1,2})[:hH](\d{2})/);
  return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : 0;
}
function minToHhmm_(m) {
  const h = Math.floor(m / 60), mm = m % 60;
  return (h < 10 ? '0' : '') + h + ':' + (mm < 10 ? '0' : '') + mm;
}
function isoDow_(d) { const n = d.getDay(); return n === 0 ? 7 : n; }
function nextDay_(d) { return new Date(d.getTime() + 864e5); }
/** Ajoute des jours calendaires (insensible aux changements d'heure). */
function addDays_(d, n) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); }
function parseDate_(s) {
  if (s instanceof Date) return new Date(s.getFullYear(), s.getMonth(), s.getDate());
  const p = String(s).split('-');
  return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
}
function fmtDateObj_(d) { return Utilities.formatDate(d, CFG.TZ, 'yyyy-MM-dd'); }
function fmtDate_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, CFG.TZ, 'yyyy-MM-dd');
  return String(v).trim();
}
