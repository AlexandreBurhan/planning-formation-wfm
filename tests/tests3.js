function run(argv) {
  ObjC.import('Foundation');
  var src = $.NSString.stringWithContentsOfFileEncodingError(argv[0], $.NSUTF8StringEncoding, null).js;
  var harness = [
    "var ScriptApp = { getService: function(){ return { getUrl: function(){ return 'https://script.example/exec'; } }; } };",
    "var Session = { getScriptTimeZone: function(){ return 'Europe/Paris'; }, getActiveUser: function(){ return { getEmail: function(){ return 'wfm.admin@example.com'; } }; } };",
    "var CacheService = { getScriptCache: function(){ return { get: function(){ return null; }, put: function(){} }; } };",
    src,
    "var R = [], ok = function(n, c){ R.push((c ? 'PASS ' : 'FAIL ') + n); };",
    "var SENT = []; MailApp = { sendEmail: function(o){ SENT.push(o); } };",
    "var Logger = { log: function(){} };",
    "PropertiesService = { getScriptProperties: function(){ return { getProperty: function(k){ return /^tok_/.test(k) ? 'b2bb65372f134d28' : null; }, setProperty: function(){ throw new Error('should reuse token'); } }; } };",
    "isAdmin_ = function(){ return true; }; invitesEnabled_ = function(){ return true; };",
    "function mkReq(statut){ var v = REQ_HEADERS.map(function(){ return ''; }); var set = function(k,x){ v[REQ_HEADERS.indexOf(k)] = x; };",
    "  set('ID','REQ-A'); set('Demandeur','manager.deux@example.com'); set('Formation','Call Session'); set('Statut', statut);",
    "  set('Team leaders','manager.un@example.com, manager.deux@example.com, lead.trois@example.com'); set('Invitations agenda','Oui'); set('Note WFM','');",
    "  return { row: 5, values: v }; }",
    "var STATUT = 'Attente confirmation'; getRequest_ = function(id){ return mkReq(STATUT); };",
    "var PLAN = [{group:'1', date:'2026-12-03', start:'14:00', end:'14:45', members:[{name:'Jean <b>Martin'}]}]; sessionsOf_ = function(){ return PLAN; };",
    "var r = renvoyerProposition('REQ-A');",
    "var m = SENT[0];",
    "ok('renvoi: one email', SENT.length === 1 && r.ok && r.sessions === 1);",
    "ok('renvoi: to requester', m.to === 'manager.deux@example.com');",
    "ok('renvoi: cc leaders without requester', m.cc === 'manager.un@example.com,lead.trois@example.com');",
    "ok('renvoi: subject has date', m.subject === 'Proposition de planning (nouveau lien) — Call Session — 03/12');",
    "ok('renvoi: /exec link with existing token', m.htmlBody.indexOf(WEBAPP_URL_PROD + '?page=confirm&id=REQ-A&token=b2bb65372f134d28&a=ok') > 0);",
    "ok('renvoi: no /dev anywhere', m.htmlBody.indexOf('/dev') === -1);",
    "ok('renvoi: banner', m.htmlBody.indexOf('ne fonctionnait pas') > 0);",
    "ok('renvoi: names escaped', m.htmlBody.indexOf('Jean &lt;b&gt;Martin') > 0);",
    "ok('renvoi: invitations wording', m.htmlBody.indexOf('les invitations agenda partent') > 0);",
    "STATUT = 'Confirmé'; var err=''; try { renvoyerProposition('REQ-A'); } catch(e){ err = e.message; }",
    "ok('renvoi refused if not pending', /aucune proposition/.test(err) && SENT.length === 1);",
    "STATUT = 'Attente confirmation'; PLAN = []; err=''; try { renvoyerProposition('REQ-A'); } catch(e){ err = e.message; }",
    "ok('renvoi refused if no active session', /aucune séance/.test(err) && SENT.length === 1);",
    "isAdmin_ = function(){ return false; }; err=''; try { renvoyerProposition('REQ-A'); } catch(e){ err = e.message; }",
    "ok('renvoi admin only', /réservé au WFM/.test(err));",
    "isAdmin_ = function(){ return true; }; PLAN = [{group:'1', date:'2026-12-15', start:'11:00', end:'11:45', members:[{name:'A'}]},{group:'2', date:'2026-12-15', start:'14:00', end:'14:45', members:[{name:'B'}]}];",
    "SENT = []; sendValidationEmail_('REQ-A','Call Session','p@x',PLAN,[], '', '', true);",
    "ok('normal email unchanged subject, no banner', SENT[0].subject === 'Proposition de planning — Call Session' && SENT[0].htmlBody.indexOf('ne fonctionnait pas') === -1);",
    "R.join('\\n');"
  ].join('\n');
  try { return eval(harness); } catch (e) { return 'HARNESS ERROR: ' + e + ' line ' + e.line; }
}
