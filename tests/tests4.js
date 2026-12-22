function run(argv) {
  ObjC.import('Foundation');
  var src = $.NSString.stringWithContentsOfFileEncodingError(argv[0], $.NSUTF8StringEncoding, null).js;
  var harness = [
    "var Session = { getScriptTimeZone: function(){ return 'Europe/Paris'; }, getActiveUser: function(){ return { getEmail: function(){ return 'x@example.com'; } }; }, getEffectiveUser: function(){ return { getEmail: function(){ return 'owner@example.com'; } }; } };",
    "var CacheService = { getScriptCache: function(){ return { get: function(){ return null; }, put: function(){} }; } };",
    src,
    "var R = [], ok = function(n, c){ R.push((c ? 'PASS ' : 'FAIL ') + n); };",
    "var Logger = { log: function(){} };",
    "var pad = function(n){ return (n<10?'0':'')+n; };",
    "Utilities = { formatDate: function(d, tz, f){ return f==='yyyy-MM-dd' ? d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate()) : (f==='HH:mm' ? pad(d.getHours())+':'+pad(d.getMinutes()) : 'x'); }, getUuid: function(){ return 'abcd-ef'; } };",
    // ---- withLock_ wait parameter
    "var WAITS = []; LockService = { getScriptLock: function(){ return { tryLock: function(ms){ WAITS.push(ms); return true; }, releaseLock: function(){} }; } };",
    "withLock_(function(){}); withLock_(function(){}, 60000);",
    "ok('withLock_ default 20s, custom 60s', WAITS[0]===20000 && WAITS[1]===60000);",
    // ---- validateRequest_ link handling
    "var base = function(o){ var p = { formation:'F', type:'Formation', experts:[{name:'A'}], duration:30, groupSize:5, dateStart:'2099-01-01', dateEnd:'2099-01-02', leaders:['tl@example.com'], link:'' }; for (var k in o) p[k]=o[k]; return p; };",
    "var p1 = base({ link:'www.monlms.com/x' }); var e1 = validateRequest_(p1);",
    "ok('hidden invalid link dropped for Formation', e1===null && p1.link==='');",
    "var p2 = base({ link:'https://ok.example/x' }); ok('valid link kept for Formation', validateRequest_(p2)===null && p2.link==='https://ok.example/x');",
    "var p3 = base({ link:'https://x/'+'a'.repeat(600) }); ok('too-long hidden link dropped', validateRequest_(p3)===null && p3.link==='');",
    "ok('e-learning invalid link still refused', /http/.test(validateRequest_(base({ type:'E-learning', link:'www.x.com' })) || ''));",
    "ok('e-learning missing link refused', /lien/i.test(validateRequest_(base({ type:'E-learning', link:'' })) || ''));",
    "ok('javascript: link never stored', (function(){ var p = base({ link:'javascript:alert(1)' }); return validateRequest_(p)===null && p.link===''; })());",
    "ok('e-learning javascript: refused', /http/.test(validateRequest_(base({ type:'E-learning', link:'javascript:alert(1)' })) || ''));",
    // ---- confirmAccept: both statuses in one lock section, 60 s wait
    "var LOG = []; WAITS = [];",
    "checkToken_ = function(){}; sessionsOf_ = function(){ return [{date:'2026-12-03', start:'14:00', end:'14:45', group:'1', members:[]}]; };",
    "var STATUT = 'Attente confirmation';",
    "getRequest_ = function(){ var v = REQ_HEADERS.map(function(){ return ''; }); v[REQ_HEADERS.indexOf('Statut')] = STATUT; v[REQ_HEADERS.indexOf('Demandeur')] = 'manager.deux@example.com'; v[REQ_HEADERS.indexOf('Invitations agenda')] = 'Oui'; v[3] = 'Call Session'; return { row: 3, values: v }; };",
    "invitesEnabled_ = function(){ return true; }; createInvitations_ = function(){ LOG.push('invites@' + LOCK_DEPTH); return 5; };",
    "setSessionsStatus_ = function(id, s){ LOG.push('sess:' + s + '@' + LOCK_DEPTH); }; setRequestStatus_ = function(id, s){ LOG.push('req:' + s + '@' + LOCK_DEPTH); if (s === 'Attente confirmation') {} else STATUT = s; };",
    "MailApp = { sendEmail: function(){} }; postSlack_ = function(){}; notifySlackResponse_ = function(){}; adminEmails_ = function(){ return ['a@example.com']; };",
    "var r = confirmAccept('REQ-A', 't');",
    "ok('confirmAccept ok', r && r.ok && !r.already);",
    "ok('confirmAccept: invites outside lock, statuses together inside', LOG.join(',') === 'req:Confirmation en cours@1,invites@0,sess:Confirmé@1,req:Confirmé@1');",
    "ok('confirmAccept: final lock waits 60s (+ fil des propositions ensuite)', WAITS.join(',') === '20000,60000,20000');",
    // failure path: status write fails -> rollback under 60 s lock
    "LOG = []; WAITS = []; STATUT = 'Attente confirmation';",
    "setSessionsStatus_ = function(){ throw new Error('boom'); };",
    "var err = ''; try { confirmAccept('REQ-A','t'); } catch(e){ err = e.message; }",
    "ok('confirmAccept failure: user message', /pas abouti/.test(err));",
    "ok('confirmAccept failure: rollback with 30s lock', LOG[LOG.length-1] === 'req:Attente confirmation@1' && WAITS[WAITS.length-1] === 30000);",
    // ---- confirmRefuse: statuses + comment under one lock BEFORE removing events
    "LOG = []; WAITS = []; STATUT = 'Attente confirmation';",
    "setSessionsStatus_ = function(id, s){ LOG.push('sess:' + s + '@' + LOCK_DEPTH); };",
    "removeEvents_ = function(id, d){ LOG.push('rm:' + d + '@' + LOCK_DEPTH); return 1; };",
    "auteur_ = function(){ return 'manager'; }; leadersOf_ = function(){ return []; };",
    "var CELL = { v: '' }; sheet_ = function(){ return { getLastColumn: function(){ return REQ_HEADERS.length; }, getRange: function(r, c, nr, nc){ if (nr) return { getValues: function(){ return [REQ_HEADERS]; } }; return { getValue: function(){ return CELL.v; }, setValue: function(x){ CELL.v = x; LOG.push('comment@' + LOCK_DEPTH); } }; } }; };",
    "var vraiHist = addHistory_; addHistory_ = function(id, ev){ LOG.push('hist:' + ev.kind + '@' + LOCK_DEPTH); };",
    "confirmRefuse('REQ-A', 't', 'Plutôt 14h');",
    "ok('confirmRefuse: writes in one lock, then events removed', LOG.join(',') === 'sess:Annulé@1,req:À valider@1,comment@1,hist:Proposition refusée@0,rm:2026-12-03@0' && WAITS.length === 1);",
    "ok('confirmRefuse: comment written', /Contre-proposition/.test(CELL.v) && /Plutôt 14h/.test(CELL.v));",
    "LOG = []; LockService = { getScriptLock: function(){ return { tryLock: function(){ return false; }, releaseLock: function(){} }; } };",
    "err=''; try { confirmRefuse('REQ-A','t','x'); } catch(e){ err = e.message; }",
    "ok('confirmRefuse: busy lock -> nothing changed, no event removed', /occupé/.test(err) && LOG.length === 0);",
    "addHistory_ = vraiHist;",
    "LockService = { getScriptLock: function(){ return { tryLock: function(ms){ WAITS.push(ms); return true; }, releaseLock: function(){} }; } };",
    // ---- rejectRequest: statuses before events
    "LOG = []; isAdmin_ = function(){ return true; }; markSessions_ = function(id, s){ LOG.push('mark:' + s + '@' + LOCK_DEPTH); };",
    "sendRejectionEmail_ = function(){ LOG.push('mail'); };",
    "var rr = rejectRequest('REQ-A', 'Doublon');",
    "ok('rejectRequest: statuses under lock before events and mail', LOG.slice(0,4).join(',') === 'mark:Refusé@1,req:Refusé — Doublon@1,rm:2026-12-03@0,mail');",
    "R.join('\\n');"
  ].join('\n');
  try { return eval(harness); } catch (e) { return R.join('\n') + '\nHARNESS ERROR: ' + e + ' line ' + e.line; }
}
