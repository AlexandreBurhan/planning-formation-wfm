/************************************************************************
 * WFM — PIPELINE « PLANNING FORMATION » v4.1
 *
 * v4.1 (audit) :
 *   • Dates texte au format français (jj/mm/aaaa) lues correctement
 *   • Anomalies signalées : dates illisibles, homonymes
 *   • Master list écrite sans fenêtre vide (écrasement puis nettoyage)
 *   • Le formulaire legacy ne peut plus faire échouer le job quotidien
 *   • Cache de la web app vidé après chaque import
 *   • Fonctions de maintenance réservées au WFM (assertMaintenance_)
 *
 * ─── FONCTIONS À EXÉCUTER ─────────────────────────────────────────────
 *   1. auditData()            → rapport de contrôle, n'écrit rien
 *   2. dailyUpdate()          → import + synchronisation du formulaire
 *   3. installDailyPipeline() → planifie dailyUpdate() (une seule fois)
 ************************************************************************/

const CONFIG = {
  // ---- Source unique : la base des directeurs de site ----
  // ⚠️ On lit la BASE, pas le miroir IMPORTRANGE (qui ne se recalcule que
  // lorsque quelqu'un ouvre le classeur).
  SOURCE: {
    id: 'ID_DU_CLASSEUR_SOURCE',   // à remplacer : classeur qui contient l'onglet ci-dessous
    tab: 'Experts',
    headers: {
      date: 'date',
      status: 'status',
      special: 'special_status',
      id: 'agent_id',
      first: 'agent_firstname',
      last: 'agent_lastname',
      site: 'agent_site',
      team: 'agent_team',
      activity: 'agent_activity',
    },
  },

  SHEET_NAME: 'Experts',
  OVERRIDES_SHEET: 'Overrides',
  FORM_TITLE: 'Demande de planning formation — Interne',
  SITES_ORDER: ['Site A', 'Site B', 'Site C', 'Site distant'],
  PROP_FORM_ID: 'PLANNING_FORM_ID',

  DAILY_HOUR: 7,

  // Nombre de personnes actives en dessous duquel on refuse d'écraser la master list.
  MIN_ACTIVE: 50,

  STATUS_IN_SCOPE: ['ACTIVE'],
  ABSENCE_STATUSES: ['LONG LEAVE', 'MATERNITY LEAVE', 'PARENTAL LEAVE', 'SABBATICAL'],
  NON_AGGREGATE_ACTIVITIES: ['UNPLANNED', 'OTHER'],
};

/* ===================== 1. AUDIT (sans écriture) ===================== */

function auditData() {
  assertMaintenance_();
  const r = readSource_();
  const bySite = {}, byAgg = {}, inactifs = {};

  r.people.forEach(function (p) {
    const k = p.site + ' — ' + p.team;
    bySite[k] = (bySite[k] || 0) + 1;
    if (p.active) byAgg[p.agg] = (byAgg[p.agg] || 0) + 1;
    else inactifs[p.reason] = (inactifs[p.reason] || 0) + 1;
  });

  Logger.log('=== SOURCE ===');
  Logger.log('  Fichier : ' + SpreadsheetApp.openById(CONFIG.SOURCE.id).getName() +
    ' › ' + CONFIG.SOURCE.tab);
  Logger.log('  Dernier mouvement enregistré : ' + (r.lastMove || 'inconnu'));
  Logger.log('  Lignes lues : ' + r.rawRows + ' · agents distincts : ' + r.people.length);
  Logger.log('  Actifs formables : ' + r.people.filter(function (p) { return p.active; }).length);

  Logger.log('=== ÉQUIPES ===');
  Object.keys(bySite).sort().forEach(function (k) { Logger.log('  ' + k + ' : ' + bySite[k]); });

  Logger.log('=== AGRÉGATS (actifs) ===');
  Object.keys(byAgg).sort().forEach(function (a) { Logger.log('  ' + a + ' : ' + byAgg[a]); });

  Logger.log('=== MASQUÉS DU FORMULAIRE ===');
  Object.keys(inactifs).sort().forEach(function (k) { Logger.log('  ' + k + ' : ' + inactifs[k]); });

  if (r.anomalies.length) {
    Logger.log('=== ANOMALIES ===');
    r.anomalies.forEach(function (a) { Logger.log('  ⚠️ ' + a); });
  } else {
    Logger.log('=== ANOMALIES === aucune');
  }
}

/* ===================== 2. JOB QUOTIDIEN ===================== */

function dailyUpdate() {
  assertMaintenance_();
  const r = readSource_();
  const actifs = r.people.filter(function (p) { return p.active; });

  // Garde-fou : base inaccessible, onglet vidé, filtre trop large…
  if (actifs.length < CONFIG.MIN_ACTIVE) {
    throw new Error('Import suspect : ' + actifs.length + ' actifs seulement (minimum ' +
      CONFIG.MIN_ACTIVE + '). Master list préservée.');
  }

  applyOverrides_(r.people);
  writeExperts_(r.people);

  Logger.log('📥 ' + r.people.length + ' agents · ' +
    r.people.filter(function (p) { return p.active; }).length + ' formables. ' +
    'Dernier mouvement en base : ' + (r.lastMove || 'inconnu') + '.');
  r.anomalies.slice(0, 15).forEach(function (a) { Logger.log('⚠️ ' + a); });
  if (r.anomalies.length > 15) Logger.log('… et ' + (r.anomalies.length - 15) + ' autres anomalies.');

  // La web app garde l'effectif 15 min en cache : on le vide pour qu'elle
  // affiche tout de suite le nouvel import.
  try { invalidateCache(); } catch (e) { Logger.log('ℹ️ Cache non vidé : ' + e.message); }

  // Formulaire legacy : son absence ne doit pas faire échouer le job,
  // la master list est déjà à jour à ce stade.
  try {
    const form = getOrCreateForm_(false);
    const diff = structureDiff_(form);
    if (diff.changed) {
      Logger.log('🔀 Structure modifiée — ajoutées : [' + diff.added.join(' | ') +
        '] · retirées : [' + diff.removed.join(' | ') + ']');
      rebuildForm();
    } else {
      syncChoices();
    }
  } catch (e) {
    Logger.log('ℹ️ Formulaire legacy non synchronisé : ' + e.message);
  }
}

function installDailyPipeline() {
  assertMaintenance_();
  ScriptApp.getProjectTriggers().forEach(function (t) {
    const f = t.getHandlerFunction();
    if (f === 'syncChoices' || f === 'dailyUpdate') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('dailyUpdate').timeBased().everyDays(1).atHour(CONFIG.DAILY_HOUR).create();
  Logger.log('✅ dailyUpdate() planifié chaque jour à ' + CONFIG.DAILY_HOUR + 'h.');
}

/* ===================== 3. LECTURE DE LA BASE ===================== */

/**
 * Lit la base et reconstruit l'état courant de chaque agent.
 * La base est un journal : une ligne par changement. L'état courant d'un
 * agent est sa ligne la plus récente (logique du SORTN des managers).
 */
function readSource_() {
  let ss;
  try {
    ss = SpreadsheetApp.openById(CONFIG.SOURCE.id);
  } catch (e) {
    throw new Error('Base « WFM Tool - Sites Directors use » inaccessible. ' +
      'Vérifie l\'ID et les droits de partage.');
  }
  const sh = ss.getSheetByName(CONFIG.SOURCE.tab);
  if (!sh) throw new Error('Onglet « ' + CONFIG.SOURCE.tab + ' » introuvable dans la base.');

  // Un miroir IMPORTRANGE lu par un script sert des données périmées sans
  // erreur : mieux vaut échouer bruyamment.
  const f = String(sh.getRange(1, 1).getFormula() || '');
  if (f.toUpperCase().indexOf('IMPORTRANGE') !== -1) {
    throw new Error('« ' + CONFIG.SOURCE.tab + ' » est un miroir IMPORTRANGE, pas la base. ' +
      'Pointer CONFIG.SOURCE vers le fichier source réel.');
  }

  const data = sh.getDataRange().getValues();
  const col = findHeaders_(data, CONFIG.SOURCE.headers);
  const anomalies = [];
  const latest = {};   // agent_id → ligne la plus récente

  let rawRows = 0, lastMoveTs = 0, undated = 0;

  for (let i = col.row + 1; i < data.length; i++) {
    const row = data[i];
    const id = t_(row[col.cols.id]);
    if (!id) continue;
    rawRows++;

    const when = toTime_(row[col.cols.date]);
    if (!when) undated++;
    if (when > lastMoveTs) lastMoveTs = when;
    if (!latest[id] || when >= latest[id].when) {
      latest[id] = { when: when, row: row };
    }
  }

  if (undated) {
    anomalies.push(undated + ' ligne(s) sans date lisible — état courant non fiable pour ces agents');
  }

  const people = [];

  Object.keys(latest).forEach(function (id) {
    const row = latest[id].row;

    const status = norm_(row[col.cols.status]);
    const special = norm_(row[col.cols.special]);
    const site = t_(row[col.cols.site]);
    const team = t_(row[col.cols.team]);
    const activity = t_(row[col.cols.activity]);
    const first = t_(row[col.cols.first]);
    const last = t_(row[col.cols.last]);

    // Sorti des effectifs → hors périmètre.
    if (CONFIG.STATUS_IN_SCOPE.indexOf(status) === -1) return;

    if (!site || !team) {
      anomalies.push(id + ' : site ou équipe manquant — ignoré');
      return;
    }

    const display = (first + ' ' + last).replace(/\s+/g, ' ').trim() || id;

    let active = true, reason = '';
    if (CONFIG.ABSENCE_STATUSES.indexOf(special) !== -1) {
      active = false; reason = special;
    } else if (!activity) {
      active = false; reason = 'Agrégat vide';
      anomalies.push(display + ' (' + site + '/' + team + ') : agrégat vide');
    } else if (CONFIG.NON_AGGREGATE_ACTIVITIES.indexOf(norm_(activity)) !== -1) {
      active = false; reason = activity;
    }

    people.push({
      id: id, site: site, team: team,
      agg: activity || '—', name: display,
      first: first, last: last,
      active: active, reason: reason || 'Available',
    });
  });

  // Homonymes dans une même équipe : la web app distingue désormais les
  // personnes par ID agent, mais les écrans les affichent sous le même nom.
  const seen = {};
  people.forEach(function (p) {
    const k = p.site + '|' + p.team + '|' + p.name.toLowerCase();
    if (seen[k]) anomalies.push('Homonyme : ' + p.name + ' (' + p.site + '/' + p.team + ')');
    seen[k] = true;
  });

  if (!people.length) throw new Error('Aucun agent en périmètre dans « ' + CONFIG.SOURCE.tab + ' ».');

  people.sort(function (a, b) {
    return a.site.localeCompare(b.site) || a.team.localeCompare(b.team)
        || a.name.localeCompare(b.name, 'fr');
  });

  return {
    people: people, rawRows: rawRows, anomalies: anomalies,
    lastMove: lastMoveTs ? Utilities.formatDate(new Date(lastMoveTs),
      Session.getScriptTimeZone(), 'yyyy-MM-dd') : '',
  };
}

/** Repère la ligne d'en-tête et la position de chaque colonne attendue. */
function findHeaders_(data, wanted) {
  const keys = Object.keys(wanted);
  for (let i = 0; i < Math.min(data.length, 20); i++) {
    const cols = {};
    data[i].forEach(function (v, j) {
      const cell = norm_(v).replace(/\s+/g, '_');
      keys.forEach(function (k) {
        if (cols[k] === undefined && cell === norm_(wanted[k]).replace(/\s+/g, '_')) cols[k] = j;
      });
    });
    const found = keys.filter(function (k) { return cols[k] !== undefined; });
    if (found.length === keys.length) return { row: i, cols: cols };
  }
  throw new Error('En-têtes introuvables dans « ' + CONFIG.SOURCE.tab + ' ». ' +
    'Attendus : ' + keys.map(function (k) { return wanted[k]; }).join(', '));
}

/* ===================== 4. ÉCRITURE ===================== */

/**
 * Master list : A Site · B Équipe · C Agrégat · D Nom · E Actif ·
 * F ID agent · G Statut · H Prénom · I Nom de famille.
 * WebAppPlanning.gs lit A→F, et H/I pour reconstruire les adresses email.
 *
 * On écrase puis on nettoie le surplus : la liste n'est jamais vide,
 * même quelques secondes, et un échec d'écriture laisse l'ancienne version.
 */
function writeExperts_(people) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(CONFIG.SHEET_NAME);
  if (!sh) sh = ss.insertSheet(CONFIG.SHEET_NAME);

  const NB_COL = 9;
  const values = [['Site', 'Équipe', 'Agrégat', 'Nom', 'Actif', 'ID agent', 'Statut',
                   'Prénom', 'Nom de famille']]
    .concat(people.map(function (p) {
      // safeCell_ : une valeur « =… » de la base ne doit pas devenir une formule.
      return [p.site, p.team, p.agg, p.name, p.active ? 'TRUE' : 'FALSE', p.id, p.reason,
              p.first || '', p.last || ''].map(safeCell_);
    }));

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    sh.getRange(1, 1, values.length, NB_COL).setValues(values);
    const extra = sh.getLastRow() - values.length;
    if (extra > 0) sh.getRange(values.length + 1, 1, extra, NB_COL).clearContent();
    sh.setFrozenRows(1);
  } finally {
    lock.releaseLock();
  }
}

/**
 * Corrections manuelles, réappliquées après chaque import.
 * Onglet « Overrides » : colonne A = ID agent (ou nom), colonne B = TRUE/FALSE.
 */
function applyOverrides_(people) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CONFIG.OVERRIDES_SHEET);
  if (!sh) return people;

  const map = {};
  sh.getDataRange().getValues().slice(1).forEach(function (r) {
    const k = t_(r[0]).toLowerCase();
    if (!k) return;
    map[k] = !(r[1] === false || String(r[1]).trim().toUpperCase() === 'FALSE');
  });

  let n = 0;
  people.forEach(function (p) {
    const byId = p.id.toLowerCase(), byName = p.name.toLowerCase();
    if (byId in map) { p.active = map[byId]; p.reason = 'Override'; n++; }
    else if (byName in map) { p.active = map[byName]; p.reason = 'Override'; n++; }
  });
  if (n) Logger.log('🖐️ ' + n + ' override(s) appliqué(s).');
  return people;
}

/* ===================== 5. FORMULAIRE (legacy) ===================== */

function rebuildForm() {
  assertMaintenance_();
  const tree = readTree_();
  const form = getOrCreateForm_(true);
  form.getItems().forEach(function (it) { form.deleteItem(it); });
  buildForm_(form, tree);
  Logger.log('✅ Formulaire reconstruit — ' + form.getPublishedUrl());
}

function syncChoices() {
  assertMaintenance_();
  const tree = readTree_();
  const form = getOrCreateForm_(false);
  const boxes = form.getItems(FormApp.ItemType.CHECKBOX).map(function (i) { return i.asCheckboxItem(); });
  Object.keys(tree).forEach(function (site) {
    Object.keys(tree[site]).forEach(function (team) {
      const it = boxes.find(function (b) { return b.getTitle() === expertsTitle_(site, team); });
      if (it) it.setChoiceValues(tree[site][team].slice().sort());
    });
  });
  Logger.log('🔁 Listes synchronisées.');
}

function structureDiff_(form) {
  const tree = readTree_(), wanted = {}, have = {};
  Object.keys(tree).forEach(function (s) {
    Object.keys(tree[s]).forEach(function (t) { wanted[expertsTitle_(s, t)] = true; });
  });
  form.getItems(FormApp.ItemType.CHECKBOX).forEach(function (i) { have[i.getTitle()] = true; });
  const added = Object.keys(wanted).filter(function (k) { return !have[k]; });
  const removed = Object.keys(have).filter(function (k) {
    return k.indexOf('Experts participants — ') === 0 && !wanted[k];
  });
  return { added: added, removed: removed, changed: added.length + removed.length > 0 };
}

function buildForm_(form, tree) {
  form.setTitle(CONFIG.FORM_TITLE).setProgressBar(true);
  try { form.setEmailCollectionType(FormApp.EmailCollectionType.VERIFIED); }
  catch (e) { form.setCollectEmail(true); }

  form.addTextItem().setTitle('Nom de la formation').setRequired(true);
  const siteItem = form.addMultipleChoiceItem().setTitle('Site').setRequired(true);
  const sites = sortedSites_(tree), sitePages = {}, teamPages = {};

  sites.forEach(function (site) {
    const page = form.addPageBreakItem().setTitle('Site : ' + site);
    const teamItem = form.addMultipleChoiceItem().setTitle('Équipe — ' + site).setRequired(true);
    sitePages[site] = { page: page, teamItem: teamItem };
  });
  sites.forEach(function (site) {
    Object.keys(tree[site]).sort().forEach(function (team) {
      const page = form.addPageBreakItem().setTitle(site + ' — ' + team);
      form.addCheckboxItem().setTitle(expertsTitle_(site, team))
          .setChoiceValues(tree[site][team].slice().sort()).setRequired(true);
      teamPages[site + '||' + team] = page;
    });
  });

  const params = form.addPageBreakItem().setTitle('⚙️ Paramètres');
  addNumberItem_(form, 'Taille de groupe (max pers.)', 1);
  addNumberItem_(form, 'Durée séance (min)', 5);
  form.addDateItem().setTitle('Période — début').setRequired(true);
  form.addDateItem().setTitle('Période — fin').setRequired(true);

  siteItem.setChoices(sites.map(function (s) { return siteItem.createChoice(s, sitePages[s].page); }));
  sites.forEach(function (site) {
    const ti = sitePages[site].teamItem;
    ti.setChoices(Object.keys(tree[site]).sort().map(function (t) {
      return ti.createChoice(t, teamPages[site + '||' + t]);
    }));
  });
  Object.keys(teamPages).forEach(function (k) { teamPages[k].setGoToPage(params); });
}

/* ===================== UTILITAIRES ===================== */
/* t_() est défini dans WebApp.gs (fonction partagée par tout le projet). */

function readTree_() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CONFIG.SHEET_NAME);
  if (!sh) throw new Error('Onglet « ' + CONFIG.SHEET_NAME + ' » introuvable. Lance dailyUpdate().');
  const tree = {};
  sh.getDataRange().getValues().slice(1).forEach(function (r) {
    const site = t_(r[0]), team = t_(r[1]), name = t_(r[3]);
    const act = String(r[4]).trim().toUpperCase();
    if (!site || !team || !name) return;
    if (r[4] === false || act === 'FALSE' || act === 'NON') return;
    if (!tree[site]) tree[site] = {};
    if (!tree[site][team]) tree[site][team] = [];
    tree[site][team].push(name);
  });
  if (!Object.keys(tree).length) throw new Error('Aucun expert actif dans la master list.');
  return tree;
}

function getOrCreateForm_(createIfMissing) {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty(CONFIG.PROP_FORM_ID);
  if (id) { try { return FormApp.openById(id); } catch (e) {} }
  if (!createIfMissing) throw new Error('Aucun formulaire lié. Lance rebuildForm().');
  const form = FormApp.create(CONFIG.FORM_TITLE);
  props.setProperty(CONFIG.PROP_FORM_ID, form.getId());
  form.setDestination(FormApp.DestinationType.SPREADSHEET,
    SpreadsheetApp.getActiveSpreadsheet().getId());
  return form;
}

function addNumberItem_(form, title, min) {
  form.addTextItem().setTitle(title).setRequired(true).setValidation(
    FormApp.createTextValidation().setHelpText('Nombre ≥ ' + min)
      .requireNumberGreaterThanOrEqualTo(min).build());
}

function expertsTitle_(site, team) { return 'Experts participants — ' + site + ' / ' + team; }

function norm_(v) {
  return t_(v).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ');
}

/**
 * Les dates de la base peuvent être des Date, des numéros de série ou du texte.
 * Le texte français (jj/mm/aaaa [hh:mm]) est lu explicitement : new Date()
 * l'interpréterait au format américain et inverserait jour et mois.
 */
function toTime_(v) {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return new Date(1899, 11, 30).getTime() + v * 864e5;
  const s = t_(v);
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (m) return new Date(+m[3], +m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0)).getTime();
  const d = new Date(s);
  return isNaN(d.getTime()) ? 0 : d.getTime();
}

/** Sites déduits de la donnée : un nouveau site apparaît sans modification du code. */
function sortedSites_(tree) {
  return Object.keys(tree).sort(function (a, b) {
    const ia = CONFIG.SITES_ORDER.indexOf(a), ib = CONFIG.SITES_ORDER.indexOf(b);
    if (ia === -1 && ib === -1) return a.localeCompare(b);
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
}
