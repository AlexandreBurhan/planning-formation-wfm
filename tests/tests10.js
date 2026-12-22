// Contre-proposition : le créneau refusé est recopié dans le commentaire, l'email et Slack.
// Lancer : osascript -l JavaScript tests/tests10.js <Code.gs + WebAppPlanning.gs concaténés>
function run(argv) {
  ObjC.import('Foundation');
  var src = $.NSString.stringWithContentsOfFileEncodingError(argv[0], $.NSUTF8StringEncoding, null).js;
  var harness = [
    "var Session = { getScriptTimeZone: function(){ return 'Europe/Paris'; }, getActiveUser: function(){ return { getEmail: function(){ return 'x@example.com'; } }; }, getEffectiveUser: function(){ return { getEmail: function(){ return 'owner@example.com'; } }; } };",
    "var CacheService = { getScriptCache: function(){ return { get: function(){ return null; }, put: function(){} }; } };",
    src,
    "var REAL_SRF = setRequestField_, REAL_SHEET = sheet_, REAL_GETREQ = getRequest_;",
    "var R = [], ok = function(n, c){ R.push((c ? 'PASS ' : 'FAIL ') + n); };",
    "var Logger = { log: function(){} };",
    "var pad = function(n){ return (n<10?'0':'')+n; };",
    "Utilities = { formatDate: function(d, tz, f){ return f==='yyyy-MM-dd' ? d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate()) : (f==='HH:mm' ? pad(d.getHours())+':'+pad(d.getMinutes()) : (f==='dd/MM HH:mm' ? '11/12 09:10' : 'x')); }, getUuid: function(){ return 'abcd-ef'; } };",
    "LockService = { getScriptLock: function(){ return { tryLock: function(){ return true; }, releaseLock: function(){} }; } };",

    // ---- creneauxTexte_ : format
    "ok('une séance : jour et horaire, sans groupe', creneauxTexte_([{group:'1', date:'2026-12-17', start:'15:15', end:'16:00'}]) === 'jeudi 17 décembre, 15:15–16:00');",
    "var deux = creneauxTexte_([{group:'2', date:'2026-12-18', start:'09:00', end:'09:45'}, {group:'1', date:'2026-12-17', start:'15:15', end:'16:00'}]);",
    "ok('deux séances : triées par date, groupe affiché', deux === '1 jeudi 17 décembre, 15:15–16:00 ; 2 vendredi 18 décembre, 09:00–09:45');",
    "ok('aucune séance : chaîne vide', creneauxTexte_([]) === '' && creneauxTexte_(null) === '' && creneauxTexte_(undefined) === '');",
    "ok('séance sans date ignorée', creneauxTexte_([{group:'1', date:'', start:'', end:''}]) === '');",
    "var dix = []; for (var i = 0; i < 10; i++) dix.push({group:'G'+i, date:'2026-12-'+(10+i), start:'09:00', end:'09:45'});",
    "var t10 = creneauxTexte_(dix);",
    "ok('plus de 8 séances : résumé + 2 autres', /\\+ 2 autres$/.test(t10) && t10.split(' ; ').length === 9);",
    "ok('même jour, deux horaires : ordre horaire', creneauxTexte_([{group:'2', date:'2026-12-17', start:'14:00', end:'14:45'}, {group:'1', date:'2026-12-17', start:'09:00', end:'09:45'}]).indexOf('1 jeudi 17 décembre, 09:00') === 0);",
    "var entree = [{group:'2', date:'2026-12-18', start:'09:00', end:'09:45'}, {group:'1', date:'2026-12-17', start:'15:15', end:'16:00'}]; creneauxTexte_(entree);",
    "ok('la liste reçue n\\'est pas modifiée', entree[0].group === '2');",

    // ---- confirmRefuse : commentaire, email, Slack
    "checkToken_ = function(){};",
    "var SESS = [{date:'2026-12-17', start:'15:15', end:'16:00', group:'1', members:[]}];",
    "sessionsOf_ = function(){ return SESS; };",
    "var STATUT = 'Attente confirmation';",
    "var HIST = ''; setRequestField_ = function(id, l, v){ if (l === HIST_COL) HIST = v; };",
    "getRequest_ = function(){ var v = REQ_HEADERS.map(function(){ return ''; }); v[REQ_HEADERS.indexOf('Statut')] = STATUT; v[REQ_HEADERS.indexOf('Demandeur')] = 'manager.un@example.com'; v[REQ_HEADERS.indexOf('Historique (JSON)')] = HIST; v[3] = 'Call Session'; return { row: 3, values: v }; };",
    "setSessionsStatus_ = function(){}; setRequestStatus_ = function(){}; removeEvents_ = function(){ return 1; };",
    "auteur_ = function(){ return 'manager.un@example.com'; }; leadersOf_ = function(){ return ['tl@example.com']; }; adminEmails_ = function(){ return ['wfm@example.com']; };",
    "var MAILS = []; MailApp = { sendEmail: function(o){ MAILS.push(o); } };",
    "var SLACK = []; notifySlackResponse_ = function(id, f, r, a, detail){ SLACK.push(detail); };",
    "var CELL = { v: '' }; sheet_ = function(){ return { getLastColumn: function(){ return REQ_HEADERS.length; }, getRange: function(r, c, nr, nc){ if (nr) return { getValues: function(){ return [REQ_HEADERS]; } }; return { getValue: function(){ return CELL.v; }, setValue: function(x){ CELL.v = x; } }; } }; };",
    "confirmRefuse('REQ-A', 't', 'Plus tard dans l\\'après-midi');",
    "ok('commentaire : créneau refusé avant le message', CELL.v === 'Contre-proposition du 11/12 09:10 (manager.un@example.com) — refusé : jeudi 17 décembre, 15:15–16:00 : Plus tard dans l\\'après-midi');",
    "ok('email WFM : proposition refusée affichée', /Proposition refusée :<\\/b> jeudi 17 décembre, 15:15–16:00/.test(MAILS[0].htmlBody));",
    "ok('Slack : proposition refusée affichée', /^\\*Proposition refusée :\\* jeudi 17 décembre, 15:15–16:00\\n> Plus tard/.test(SLACK[0]));",

    // deuxième contre-proposition : l'historique s'empile, chaque refus garde son créneau
    "SESS = [{date:'2026-12-18', start:'10:00', end:'10:45', group:'1', members:[]}];",
    "confirmRefuse('REQ-A', 't', 'Semaine d\\'après ?');",
    "var blocs = CELL.v.split('\\n— — —\\n');",
    "ok('deux refus : deux blocs, chacun avec son créneau', blocs.length === 2 && /refusé : jeudi 17 décembre, 15:15–16:00/.test(blocs[0]) && /refusé : vendredi 18 décembre, 10:00–10:45 : Semaine/.test(blocs[1]));",

    // pas de séance active (ex. séances déjà annulées) : ancien format, sans « refusé »
    "SESS = []; CELL.v = ''; MAILS = []; SLACK = [];",
    "confirmRefuse('REQ-A', 't', 'Autre jour');",
    "ok('sans séance : ancien format conservé', CELL.v === 'Contre-proposition du 11/12 09:10 (manager.un@example.com) : Autre jour');",
    "ok('sans séance : email sans ligne vide', !/Proposition refusée/.test(MAILS[0].htmlBody));",
    "ok('sans séance : Slack sans ligne vide', SLACK[0].indexOf('> Autre jour') === 0);",

    // texte libre : neutralisé dans Slack et dans l'email, formule neutralisée dans la cellule
    "SESS = [{date:'2026-12-17', start:'15:15', end:'16:00', group:'1', members:[]}]; CELL.v = ''; MAILS = []; SLACK = [];",
    "confirmRefuse('REQ-A', 't', '<!channel> <b>x</b>');",
    "ok('Slack : <!channel> neutralisé', SLACK[0].indexOf('<!channel>') === -1 && SLACK[0].indexOf('&lt;!channel&gt;') !== -1);",
    "ok('email : HTML échappé', MAILS[0].htmlBody.indexOf('<b>x</b>') === -1);",
    "ok('cellule : ne commence jamais par =', CELL.v.charAt(0) !== '=');",

    // statut relu sous verrou : pas de second refus, pas de refus d'un planning confirmé
    "var SAVE_H = HIST, SAVE_C = CELL.v;",
    "STATUT = 'À valider'; CELL.v = 'avant'; HIST = ''; var errA = ''; try { confirmRefuse('REQ-A', 't', 'encore'); } catch (e) { errA = e.message; }",
    "ok('déjà refusée (À valider) : message clair, rien écrit', /déjà été transmise/.test(errA) && CELL.v === 'avant' && HIST === '');",
    "STATUT = 'Confirmation en cours'; var errC = ''; try { confirmRefuse('REQ-A', 't', 'x'); } catch (e) { errC = e.message; }",
    "ok('confirmation en cours : refus impossible, rien écrit', /vient d.être confirmé/.test(errC) && CELL.v === 'avant' && HIST === '');",
    "STATUT = 'Confirmé'; errC = ''; try { confirmRefuse('REQ-A', 't', 'x'); } catch (e) { errC = e.message; }",
    "ok('planning confirmé : refus impossible', /vient d.être confirmé/.test(errC) && HIST === '');",
    // email au WFM en échec : le refus reste valide et le fil garde le créneau
    "STATUT = 'Attente confirmation'; HIST = ''; CELL.v = ''; MailApp = { sendEmail: function(){ throw new Error('quota'); } };",
    "var errM = ''; var rM; try { rM = confirmRefuse('REQ-A', 't', 'msg'); } catch (e) { errM = e.message; }",
    "ok('email en échec : pas d\\'erreur pour le demandeur', errM === '' && rM && rM.ok);",
    "ok('email en échec : créneau refusé quand même dans le fil', parseHistory_(HIST).length === 1 && parseHistory_(HIST)[0].slots === 'jeudi 17 décembre, 15:15–16:00');",
    "MailApp = { sendEmail: function(o){ MAILS.push(o); } };",
    "HIST = SAVE_H; CELL.v = SAVE_C;",
    // demande refusée par le WFM : rien n'est écrit
    "STATUT = 'Refusé — doublon'; CELL.v = ''; var err = ''; try { confirmRefuse('REQ-A', 't', 'x'); } catch (e) { err = e.message; }",
    "ok('demande refusée par le WFM : erreur, rien écrit', /refusée par le WFM/.test(err) && CELL.v === '');",
    // ---- fil des propositions (colonne « Historique (JSON) »)
    "ok('colonne Historique en fin d\\'en-tête', REQ_HEADERS[REQ_HEADERS.length - 1] === 'Historique (JSON)' && HIST_COL === 'Historique (JSON)');",
    "var H = parseHistory_(HIST);",
    "ok('fil : les refus valides sont enregistrés', H.length === 4);",
    "ok('fil : premier refus avec créneau, auteur et message', H[0].kind === 'Proposition refusée' && H[0].slots === 'jeudi 17 décembre, 15:15–16:00' && H[0].by === 'manager.un@example.com' && /Plus tard/.test(H[0].msg));",
    "ok('fil : deuxième refus avec son propre créneau', H[1].slots === 'vendredi 18 décembre, 10:00–10:45' && /Semaine/.test(H[1].msg));",
    "ok('fil : refus sans séance, créneau vide', H[2].slots === '' && H[2].msg === 'Autre jour');",
    "ok('fil : date et heure de Paris au format AAAA-MM-JJ HH:MM', /^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$/.test(H[0].at) || H[0].at === 'x');",
    "ok('fil : demande refusée par le WFM, aucun ajout', H.length === 4);",
    "HIST = '';",
    // addHistory_ seul
    "HIST = ''; addHistory_('TL-1', { kind: 'x' }); addHistory_('MAN-1', { kind: 'x' }); addHistory_('', { kind: 'x' });",
    "ok('addHistory_ : déclarations TL et séances manuelles ignorées', HIST === '');",
    "HIST = ''; for (var j = 0; j < 65; j++) addHistory_('REQ-A', { kind: 'Proposition envoyée', slots: 'n' + j });",
    "var H2 = parseHistory_(HIST);",
    "ok('addHistory_ : 60 derniers gardés, dans l\\'ordre', H2.length === 60 && H2[0].slots === 'n5' && H2[59].slots === 'n64');",
    "HIST = 'pas du json'; addHistory_('REQ-A', { kind: 'Proposition envoyée' });",
    "var H4 = parseHistory_(HIST);",
    "ok('addHistory_ : contenu illisible gardé en tête, puis le nouvel événement', H4.length === 2 && H4[0].kind === 'Contenu précédent illisible' && H4[0].msg === 'pas du json' && H4[1].kind === 'Proposition envoyée');",
    "HIST = '[]'; addHistory_('REQ-A', { kind: 'k' }); ok('addHistory_ : tableau vide = fil neuf, sans entrée illisible', parseHistory_(HIST).length === 1);",
    "HIST = ''; for (var q = 0; q < 40; q++) addHistory_('REQ-A', { kind: 'k', slots: 's'.repeat(800), msg: 'm'.repeat(2000) });",
    "ok('addHistory_ : plafond de 45 000 caractères respecté, plus récents gardés', HIST.length <= 45000 && parseHistory_(HIST).length >= 10 && parseHistory_(HIST).length < 40);",
    "HIST = ''; addHistory_('REQ-A', { kind: 'k', slots: 's'.repeat(2000), msg: 'm'.repeat(5000) });",
    "var H3 = parseHistory_(HIST)[0];",
    "ok('addHistory_ : longueurs plafonnées', H3.slots.length === 800 && H3.msg.length === 2000);",
    "ok('addHistory_ : auteur par défaut = utilisateur connecté', H3.by === 'x@example.com');",
    "var vieux = setRequestField_; setRequestField_ = function(){ throw new Error('quota'); };",
    "var err2 = ''; try { addHistory_('REQ-A', { kind: 'k' }); } catch (e) { err2 = e.message; }",
    "ok('addHistory_ : un échec d\\'écriture ne casse jamais l\\'action', err2 === '');",
    "setRequestField_ = vieux;",
    "ok('parseHistory_ : apostrophe de protection retirée', parseHistory_(\"'[{\\\"kind\\\":\\\"a\\\"}]\").length === 1);",
    "ok('parseHistory_ : objet non tableau rejeté', parseHistory_('{\\\"a\\\":1}').length === 0 && parseHistory_('[1,null,{\\\"k\\\":1}]').length === 1);",
    // deplacementTexte_
    "ok('deplacementTexte_ : groupe, ancien → nouveau', deplacementTexte_('1', {date:'2026-12-09', start:'14:00', end:'14:45'}, {date:'2026-12-11', start:'14:00', end:'14:45'}) === '1 : mercredi 9 décembre, 14:00–14:45 → vendredi 11 décembre, 14:00–14:45');",
    "ok('deplacementTexte_ : sans groupe, données manquantes = vide', deplacementTexte_('', {date:'2026-12-09', start:'14:00', end:'14:45'}, {date:'2026-12-11', start:'14:00', end:'14:45'}).indexOf('mercredi') === 0 && deplacementTexte_('1', null, {}) === '');",
    // setRequestField_ : nouvelle colonne au-delà de Z → la grille est agrandie d'abord
    "var GRID = { max: 26, last: 26, cells: {}, ins: [] };",
    "var head26 = []; for (var hc = 0; hc < 26; hc++) head26.push('H' + hc);",
    "var fakeSh = { getLastColumn: function(){ return GRID.last; }, getMaxColumns: function(){ return GRID.max; },",
    "  insertColumnsAfter: function(after, n){ GRID.ins.push(after + ':' + n); GRID.max += n; },",
    "  getRange: function(r, c, nr, nc){ if (c + (nc || 1) - 1 > GRID.max) throw new Error('hors dimensions'); return {",
    "    getValues: function(){ return [head26.slice(0, nc)]; },",
    "    setValue: function(v){ GRID.cells[r + ',' + c] = v; if (r === 1) { head26[c - 1] = v; GRID.last = Math.max(GRID.last, c); } return this; },",
    "    setFontWeight: function(){ return this; } }; } };",
    "sheet_ = function(){ return fakeSh; }; getRequest_ = function(){ return { row: 46, values: [] }; };",
    "var errG = ''; try { REAL_SRF('REQ-A', 'Historique (JSON)', '[]'); } catch (e) { errG = e.message; }",
    "ok('setRequestField_ : feuille pleine (A–Z) agrandie puis colonne AA créée', errG === '' && GRID.ins.join() === '26:1' && GRID.cells['1,27'] === 'Historique (JSON)' && GRID.cells['46,27'] === '[]');",
    "GRID.ins = []; REAL_SRF('REQ-A', 'Historique (JSON)', '[1]');",
    "ok('setRequestField_ : colonne existante, pas de nouvel agrandissement', GRID.ins.length === 0 && GRID.cells['46,27'] === '[1]');",
    "GRID.max = 40; GRID.ins = []; REAL_SRF('REQ-A', 'Autre', 'x');",
    "ok('setRequestField_ : grille déjà assez large, rien inséré', GRID.ins.length === 0 && GRID.cells['1,28'] === 'Autre');",
    "sheet_ = REAL_SHEET; getRequest_ = REAL_GETREQ;",
    "R.join('\\n');"
  ].join('\n');
  try { return eval(harness); } catch (e) { return R.join('\n') + '\nHARNESS ERROR: ' + e + ' line ' + e.line; }
}
