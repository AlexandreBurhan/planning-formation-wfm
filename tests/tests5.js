function run(argv) {
  ObjC.import('Foundation');
  var src = $.NSString.stringWithContentsOfFileEncodingError(argv[0], $.NSUTF8StringEncoding, null).js;
  var harness = [
    "var Session = { getScriptTimeZone: function(){ return 'Europe/Paris'; }, getActiveUser: function(){ return { getEmail: function(){ return 'x@example.com'; } }; } };",
    "var CacheService = { getScriptCache: function(){ return { get: function(){ return null; }, put: function(){} }; } };",
    src,
    "var R = [], ok = function(n, c){ R.push((c ? 'PASS ' : 'FAIL ') + n); };",
    "var Logger = { log: function(){} };",
    "var pad = function(n){ return (n<10?'0':'')+n; };",
    "Utilities = { formatDate: function(d, tz, f){ return f==='yyyy-MM-dd' ? d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate()) : (f==='HH:mm' ? pad(d.getHours())+':'+pad(d.getMinutes()) : 'x'); } };",
    "LockService = { getScriptLock: function(){ return { tryLock: function(){ return true; }, releaseLock: function(){} }; } };",
    "var EXPERTS = { full:{}, byName:{} }; expertIdIndex_ = function(){ return EXPERTS; }; knownSites_ = function(){ return []; };",
    "ensureHeaders_ = function(){ return SESSION_HEADERS.slice(); };",
    "var row = function(o){ return SESSION_HEADERS.map(function(h){ return o[h] === undefined ? '' : o[h]; }); };",
    "var mk = function(sid, nom, id, date, st){ return row({ SessionID: sid, RequestID: 'R', Formation: 'F', Date: date, 'Début': '10:00', Fin: '11:00', Groupe: '1', Participant: nom, 'Agrégat': 'A', Site: 'Site C', 'Équipe': 'T', Statut: st || 'Confirmé', Origine: 'Planifié', 'ID agent': id }); };",
    "var ROWS = [ mk('S1','Paul Dupont','','2026-11-10'), mk('S2','Paul Dupont','X','2026-11-20'), mk('S3','Jean Martin','E2','2026-11-12'), mk('S4','Jean Martin','E3','2026-11-13'), mk('S5','Jean Martin','','2026-11-14'), mk('S6','Ana Lopez','','2026-11-15') ];",
    "sheet_ = function(){ return { getLastRow: function(){ return ROWS.length + 1; }, getLastColumn: function(){ return SESSION_HEADERS.length; }, getRange: function(){ return { getValues: function(){ return ROWS; } }; } }; };",
    "var st = computeStats_('2026-11-01', '2026-11-30', '', false);",
    "R.push('INFO experts=' + st.kpi.experts + ' sessions=' + st.kpi.sessions);",
    "ok('stats: legacy + new rows of an inactive agent count once', st.kpi.experts === 5);",
    "ROWS = [ mk('S1','Paul Dupont','','2026-11-10'), mk('S2','Paul Dupont','X','2026-11-20') ]; st = computeStats_('2026-11-01', '2026-11-30', '', false);",
    "ok('stats: Paul alone = 1 person', st.kpi.experts === 1);",
    "EXPERTS = { full: { 'Site C|T|paul dupont': 'Z' }, byName: { 'paul dupont': ['Z'] } }; st = computeStats_('2026-11-01', '2026-11-30', '', false);",
    "ok('stats: master list still wins when it resolves the row', st.kpi.experts === 2);",
    "EXPERTS = { full:{}, byName:{} };",
    // ---- setSessionMembers keeps stored IDs
    "isAdmin_ = function(){ return true; }; MEMO = {};",
    "var LIGNES = [ { line: 2, values: mk('S1','Paul Dupont','X','2026-12-01','Attente confirmation') }, { line: 3, values: mk('S1','Jean Martin','E2','2026-12-01','Attente confirmation') } ];",
    "findSessionRows_ = function(){ return LIGNES; };",
    "var WRITTEN = []; writeSessions_ = function(sh, objs){ WRITTEN = objs; };",
    "sheet_ = function(){ return { deleteRow: function(){} }; }; calendarSafe_ = function(){ return null; }; loadBookedSessions_ = function(){ return []; };",
    "var res = setSessionMembers('S1|2026-12-01|10:00', [ { name:'Paul Dupont', site:'Site C', team:'T', agg:'A' }, { name:'Jean Martin', site:'Site C', team:'T', agg:'A' } ], false);",
    "R.push('INFO res=' + JSON.stringify(res).slice(0,120));",
    "ok('members: inactive agent keeps stored ID', WRITTEN.length === 2 && WRITTEN[0]['ID agent'] === 'X');",
    "ok('members: second member keeps stored ID', WRITTEN[1]['ID agent'] === 'E2');",
    "ok('members: unchanged members are not new (no conflict check)', !res || res.ok !== false);",
    "WRITTEN = []; setSessionMembers('S1|2026-12-01|10:00', [ { name:'Paul Dupont', id:'X', site:'Site C', team:'T', agg:'A' }, { name:'Nouveau Venu', site:'Site C', team:'T', agg:'A' } ], true);",
    "ok('members: explicit id kept, unknown new member without id', WRITTEN[0]['ID agent'] === 'X' && WRITTEN[1]['ID agent'] === '');",
    "WRITTEN = []; setSessionMembers('S1|2026-12-01|10:00', [ { name:'Paul Dupont', site:'Site A', team:'B', agg:'A' } ], true);",
    "ok('members: homonym from another site does not inherit the stored ID', WRITTEN.length === 1 && WRITTEN[0]['ID agent'] === '');",
    "R.join('\\n');"
  ].join('\n');
  try { return eval(harness); } catch (e) { return R.join('\n') + '\nHARNESS ERROR: ' + e + ' line ' + e.line; }
}
