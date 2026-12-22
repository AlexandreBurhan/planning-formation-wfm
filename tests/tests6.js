function run(argv) {
  ObjC.import('Foundation');
  var src = $.NSString.stringWithContentsOfFileEncodingError(argv[0], $.NSUTF8StringEncoding, null).js;
  var harness = [
    "var Session = { getScriptTimeZone: function(){ return 'Europe/Paris'; }, getActiveUser: function(){ return { getEmail: function(){ return 'x@example.com'; } }; } };",
    "var CacheService = { getScriptCache: function(){ return { get: function(){ return null; }, put: function(){} }; } };",
    src,
    "var R = [], ok = function(n, c){ R.push((c ? 'PASS ' : 'FAIL ') + n); };",
    "var Logger = { log: function(){} };",
    "var WAITS = []; LockService = { getScriptLock: function(){ return { tryLock: function(ms){ WAITS.push(ms); return true; }, releaseLock: function(){} }; } };",
    "expertIdIndex_ = function(){ return { full:{}, byName:{} }; }; isAdmin_ = function(){ return true; };",
    "var LOG = []; var DATA = [SESSION_HEADERS, ['old','REQ-A'], ['other','REQ-B']];",
    "sheet_ = function(){ return { getDataRange: function(){ return { getValues: function(){ return DATA; } }; }, deleteRow: function(i){ LOG.push('del:' + i + '@' + LOCK_DEPTH); } }; };",
    "writeSessions_ = function(sh, objs){ LOG.push('write:' + objs.length + '@' + LOCK_DEPTH); };",
    "sessionsOf_ = function(){ return [{ date:'2026-12-01', start:'10:00', end:'11:00', group:'1', members:[{name:'A'}] }]; };",
    "loadBookedSessions_ = function(){ return []; }; removeEvents_ = function(id, d){ LOG.push('rm:' + d + '@' + LOCK_DEPTH); return 0; };",
    "setRequestStatus_ = function(id, s){ LOG.push('status:' + s + '@' + LOCK_DEPTH); }; setRequestField_ = function(id, k, v){ LOG.push('field:' + k + '@' + LOCK_DEPTH); };",
    "getRequest_ = function(){ var v = REQ_HEADERS.map(function(){ return ''; }); return { row: 2, values: v }; };",
    "invitesEnabled_ = function(){ return true; }; sendValidationEmail_ = function(){ LOG.push('mail@' + LOCK_DEPTH); };",
    "var prop = { id:'REQ-A', formation:'Call Session', requester:'p@example.com', type:'Formation', sessions:[{ date:'2026-12-03', start:'14:00', end:'14:45', group:'1', members:[{ name:'Jean', agg:'A', site:'S', team:'T' }] }] };",
    "var r = approveProposal('REQ-A', prop, 'note', { mode:'ask', invites:true });",
    "R.push('INFO ' + LOG.join(','));",
    "ok('approve: purge+write locked, old events removed, then status+fields in one 60s lock', LOG.slice(0,6).join(',') === 'del:2@1,write:1@1,rm:2026-12-01@0,status:Attente confirmation@1,field:Note WFM@1,field:Invitations agenda@1' && WAITS.join(',') === '20000,60000,20000');  // 3e verrou : fil des propositions (après l'email)",
    "ok('approve: email last, outside the lock', LOG.slice(6).join(',') === 'mail@0');",
    "ok('approve: result', r.ok && r.mode === 'ask' && r.sessions === 1);",
    "var err=''; try { approveProposal('REQ-A', { id:'REQ-B', sessions: prop.sessions }, '', {}); } catch(e){ err = e.message; }",
    "ok('approve: mismatched proposal refused', /ne correspond pas/.test(err));",
    "R.join('\\n');"
  ].join('\n');
  try { return eval(harness); } catch (e) { return R.join('\n') + '\nHARNESS ERROR: ' + e + ' line ' + e.line; }
}
