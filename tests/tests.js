function run(argv) {
  ObjC.import('Foundation');
  var src = $.NSString.stringWithContentsOfFileEncodingError(argv[0], $.NSUTF8StringEncoding, null).js;
  var harness = [
    "var Session = { getScriptTimeZone: function(){ return 'Europe/Paris'; } };",
    "var CacheService = { getScriptCache: function(){ return { get: function(){ return null; }, put: function(){} }; } };",
    src,
    "readExperts_ = function(){ return [",
    " {site:'Site C',team:'A',agg:'X',name:'Marie Claire Dupont',id:'E1',first:'Marie Claire',last:'Dupont'},",
    " {site:'Site C',team:'A',agg:'X',name:'Jean Martin',id:'E2',first:'Jean',last:'Martin'},",
    " {site:'Site B',team:'B',agg:'Y',name:'Jean Martin',id:'E3',first:'Jean',last:'Martin'},",
    " {site:'Site B',team:'B',agg:'Y',name:'Ana Garcia Lopez',id:'E4',first:'Ana',last:'Garcia Lopez'} ]; };",
    "emailOverrides_ = function(){ return {}; };",
    "getParamsRaw_ = function(){ return {}; };",
    "var R = [], ok = function(n, c){ R.push((c ? 'PASS ' : 'FAIL ') + n); };",
    // safeCell_
    "ok('safeCell = formula', safeCell_('=IMAGE(1)') === \"'=IMAGE(1)\");",
    "ok('safeCell + - @', safeCell_('+1')[0]===\"'\" && safeCell_('-x')[0]===\"'\" && safeCell_('@a')[0]===\"'\");",
    "ok('safeCell keeps text/number/date', safeCell_('Formation Excel')==='Formation Excel' && safeCell_(12)===12 && safeCell_('—')==='—' && safeCell_('[{\"a\":1}]')[0]==='[');",
    // samePerson_
    "ok('same id', samePerson_({id:'E2',name:'Jean Martin'},{id:'E2',name:'J. Martin'}));",
    "ok('homonyms with ids differ', !samePerson_({id:'E2',name:'Jean Martin'},{id:'E3',name:'Jean Martin'}));",
    "ok('legacy row (no id) matches by name', samePerson_({name:'jean  martin'},{id:'E3',name:'Jean Martin'}));",
    "ok('empty names never match', !samePerson_({name:''},{name:''}));",
    // personIndex_
    "var ix = personIndex_([{name:'Jean Martin',id:'E2'}]);",
    "ok('index: homonym E3 not busy', !ix.has({name:'Jean Martin',id:'E3'}));",
    "ok('index: E2 busy', ix.has({name:'Jean Martin',id:'E2'}));",
    "ok('index: no-id member matches by name', ix.has({name:'Jean Martin'}));",
    "var ix2 = personIndex_([{name:'Jean Martin'}]);",
    "ok('index: legacy no-id booking blocks E3 (conservative)', ix2.has({name:'Jean Martin',id:'E3'}));",
    // withIds_
    "MEMO = {};",
    "var w = withIds_([{site:'Site B',team:'B',name:'Jean Martin',agg:'Y'},{site:'?',team:'?',name:'Ana Garcia Lopez'},{site:'?',team:'?',name:'Jean Martin'},{name:'Inconnu'}], false);",
    "ok('withIds: site+team resolves homonym', w[0].id==='E3');",
    "ok('withIds: unique name fallback', w[1].id==='E4');",
    "ok('withIds: ambiguous name -> no id', w[2].id===undefined);",
    "ok('withIds: unknown -> no id', w[3].id===undefined);",
    "ok('withIds: keeps fields', w[0].agg==='Y' && w[0].site==='Site B');",
    "var f = withIds_([{site:'Site C',team:'A',name:'Jean Martin',id:'FAKE'}], false);",
    "ok('withIds keepIds=false ignores client id', f[0].id==='E2');",
    "var k = withIds_([{name:'Zed',id:'K9'}], true);",
    "ok('withIds keepIds=true keeps id', k[0].id==='K9');",
    // emailFor_
    "ok('email composite first name', emailFor_('Marie Claire Dupont','E1')==='marie-claire.dupont@example.com');",
    "ok('email double last name', emailFor_('Ana Garcia Lopez','E4')==='ana.garcialopez@example.com');",
    "ok('email legacy split unchanged', emailFor_('Marie Claire Dupont')==='marie.clairedupont@example.com');",
    "ok('email simple', emailFor_('Jean Martin','E2')==='jean.martin@example.com');",
    // fits_ homonyms
    "var booked=[{dateKey:'2026-12-01',start:540,end:600,agg:'Y',name:'Jean Martin',id:'E3'}];",
    "var t1 = fits_({members:[{name:'Jean Martin',id:'E2',agg:'X'}]}, '2026-12-01', 540, 600, booked, {X:5,Y:5});",
    "ok('fits_: homonym not blocked', t1.ok);",
    "var t2 = fits_({members:[{name:'Jean Martin',id:'E3',agg:'Y'}]}, '2026-12-01', 540, 600, booked, {X:5,Y:5});",
    "ok('fits_: same person blocked', !t2.ok);",
    // tooLong_
    "ok('tooLong_', tooLong_([['Nom','x'.repeat(201),200]])!==null && tooLong_([['Nom','abc',200]])===null);",
    // withLock_ reentrancy with stub lock
    "var acquired=0; LockService = { getScriptLock: function(){ return { tryLock: function(){ acquired++; return true; }, releaseLock: function(){} }; } };",
    "var r = withLock_(function(){ return withLock_(function(){ return 42; }); });",
    "ok('withLock_ reentrant, single acquisition', r===42 && acquired===1 && LOCK_DEPTH===0);",
    "try { withLock_(function(){ throw new Error('x'); }); } catch(e) {}",
    "ok('withLock_ depth reset after throw', LOCK_DEPTH===0);",
    "R.join('\\n');"
  ].join('\n');
  try { return eval(harness); } catch (e) { return 'HARNESS ERROR: ' + e + ' line ' + e.line; }
}
