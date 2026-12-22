function run(argv) {
  ObjC.import('Foundation');
  var rd = function(f){ return $.NSString.stringWithContentsOfFileEncodingError(f, $.NSUTF8StringEncoding, null).js; };
  var PEOPLE = JSON.stringify([
    ['Alpha','Support',4],['Bravo','Metier Client',10],['Charlie','Metier Client',3],['Charlie','Support',4],['Charlie','Pro Coach',1],
    ['Delta','Support',8],['Delta','Appli',1],['Echo','Metier sans rdv',11],['Foxtrot','Metier Client',8]
  ].reduce(function(acc, t){ for (var i = 0; i < t[2]; i++) acc.push({ site:'Site C', team:t[0], agg:t[1], name:t[0] + ' ' + t[1] + ' ' + i }); return acc; }, []));
  var stubs = [
    "var Session = { getScriptTimeZone: function(){ return 'Europe/Paris'; }, getActiveUser: function(){ return { getEmail: function(){ return 'x@example.com'; } }; } };",
    "var CacheService = { getScriptCache: function(){ return { get: function(){ return null; }, put: function(){} }; } };",
    "var Utilities = { formatDate: function(d, tz, f){ var p = function(n){ return (n < 10 ? '0' : '') + n; }; if (f === 'yyyy-MM-dd') return d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate()); if (f === 'HH:mm') return p(d.getHours()) + ':' + p(d.getMinutes()); return String(d); } };",
  ].join('\n');
  var after = [
    "var Logger = { log: function(){} };",
    "expertIdIndex_ = function(){ return { full:{}, byName:{} }; }; isAdmin_ = function(){ return true; }; assertAdmin_ = function(){};",
    "getParamsRaw_ = function(){ return { 'Jours autorisés (1=lun … 7=dim)':'2,3,4', 'Heure de début':'9:00', 'Heure de fin':'18:00', 'Max même agrégat / groupe':'1', 'Max groupes / jour (0 = auto)':'0', 'Concurrence agrégat — % effectif':'15', 'Concurrence agrégat — minimum':'1' }; };",
    "headcountByAgg_ = function(){ return { 'Support':40, 'Metier Client':45, 'Metier sans rdv':25, 'Appli':10, 'Pro Coach':12 }; };",
    "loadBookedSessions_ = function(){ return []; }; invitesEnabled_ = function(){ return true; };",
    "getRequest_ = function(){ var v = REQ_HEADERS.map(function(){ return ''; }); var set = function(k, x){ v[REQ_HEADERS.indexOf(k)] = x; };",
    "  set('Formation','Outil interne pas à pas learning'); set('Durée (min)', 30); set('Taille de groupe', 10); set('Date début souhaitée','2026-11-30'); set('Date fin souhaitée','2026-11-30');",
    "  set('Participants (JSON)', PEOPLE_JSON); set('Statut','À valider');",
    "  set('Intention (JSON)', JSON.stringify({ groupBy:'wfm', lunch:{ start:'12:30', end:'13:30' }, onePerDay:false, timeMode:'free', when:'date', date:'2026-11-30', format:'groups' }));",
    "  return { row: 40, values: v }; };"
  ].join('\n');
  var tests = [
    "var R = [], ok = function(n, c){ R.push((c ? 'PASS ' : 'FAIL ') + n); };",
    "var PLAN = { 'Site C / Echo': { date:'2026-11-30', part:'am', from:'10:00' }, 'Site C / Delta': { date:'2026-11-30', part:'pm' }, 'Site C / Bravo': { date:'2026-11-30', part:'pm' }, 'Site C / Foxtrot': { date:'2026-12-01', part:'day' }, 'Site C / Charlie': { date:'2026-12-01', part:'day' }, 'Site C / Inconnue': { date:'2026-12-01' }, 'Site C / Alpha': { date:'pas une date' } };",
    "var p = buildProposal('REQ-H', { maxSameAggPerGroup: 4, groupBy: 'mix', teamPlan: PLAN });",
    "var seen = {}, dup = 0; p.sessions.forEach(function(s){ s.members.forEach(function(m){ var k = m.name + '|' + s.group; if (!seen[m.name]) seen[m.name] = {}; seen[m.name][s.group] = 1; }); });",
    "var placedPeople = Object.keys(seen).length; Object.keys(seen).forEach(function(n){ if (Object.keys(seen[n]).length !== 1) dup++; });",
    "R.push('INFO ' + p.sessions.map(function(s){ var t = {}; s.members.forEach(function(m){ t[m.team] = (t[m.team]||0) + 1; }); return s.date.slice(5) + ' ' + s.start + '-' + s.end + ' G' + s.group + ' ' + JSON.stringify(t); }).join(' | '));",
    "R.push('INFO warnings: ' + p.warnings.join(' // '));",
    "ok('everyone placed once (50, pool empty)', placedPeople === 50 && dup === 0 && p.pool.length === 0);",
    "var of = function(team){ return p.sessions.filter(function(s){ return s.members.some(function(m){ return m.team === team; }); }); };",
    "ok('Echo only on 30/11 morning, not before 10:00, ends by 12:30', of('Echo').length > 0 && of('Echo').every(function(s){ return s.date === '2026-11-30' && s.start >= '10:00' && s.end <= '12:30'; }));",
    "ok('Delta + Bravo on 30/11 afternoon (after lunch)', of('Delta').concat(of('Bravo')).every(function(s){ return s.date === '2026-11-30' && s.start >= '13:30'; }));",
    "ok('Foxtrot + Charlie on 01/12 (beyond the requested period, flagged)', of('Foxtrot').concat(of('Charlie')).every(function(s){ return s.date === '2026-12-01' && s.beyond; }));",
    "ok('teams sharing a slot are mixed (Delta with Bravo)', p.sessions.some(function(s){ var t = {}; s.members.forEach(function(m){ t[m.team] = 1; }); return t.Delta && t.Bravo; }));",
    "ok('teams of different slots never share a session', p.sessions.every(function(s){ var t = {}; s.members.forEach(function(m){ t[m.team] = 1; }); return !(t.Echo && (t.Delta || t.Bravo || t.Foxtrot || t.Charlie)); }));",
    "ok('Alpha (bad date) dropped from plan, placed automatically and listed', !p.teamPlan['Site C / Alpha'] && of('Alpha').length > 0 && p.warnings.some(function(w){ return /Sans jour imposé.*Alpha \\(4\\)/.test(w); }));",
    "ok('unknown team dropped from plan', !p.teamPlan['Site C / Inconnue'] && p.teamPlanOn === true);",
    "ok('teams list with counts and aggregates', p.teams.length === 6 && p.teams.filter(function(t){ return t.team === 'Charlie'; })[0].n === 8 && p.teams.filter(function(t){ return t.team === 'Charlie'; })[0].aggs['Support'] === 4);",
    "ok('from normalised (10:00), part default day', p.teamPlan['Site C / Echo'].from === '10:00' && p.teamPlan['Site C / Foxtrot'].part === 'day' && p.teamPlan['Site C / Delta'].from === '');",
    "ok('aggregate cap respected inside the plan', p.sessions.every(function(s){ var a = {}; s.members.forEach(function(m){ a[m.agg] = (a[m.agg]||0) + 1; }); return Object.keys(a).every(function(k){ return a[k] <= 4; }); }));",
    "var ov = function(x){ var bad = 0; x.sessions.forEach(function(s, i){ x.sessions.forEach(function(t, j){ if (i < j && s.date === t.date && s.group !== t.group && s.start < t.end && t.start < s.end) bad++; }); }); return bad; };",
    "ok('no two sessions of the request overlap (plan + automatic teams)', ov(p) === 0);",
    "var mixPlan = { 'Site C / Echo': { date:'2026-12-01', part:'am' }, 'Site C / Charlie': { date:'2026-12-01', part:'day' }, 'Site C / Foxtrot': { date:'2026-12-01', part:'day', from:'09:15' } };",
    "var mp = buildProposal('REQ-H', { maxSameAggPerGroup: 4, teamPlan: mixPlan });",
    "R.push('INFO same-day buckets: ' + mp.sessions.filter(function(s){ return s.date === '2026-12-01'; }).map(function(s){ return s.start + '-' + s.end + ' G' + s.group; }).join(' '));",
    "ok('same-day buckets (am / day / from) never overlap', ov(mp) === 0 && mp.sessions.filter(function(s){ return s.members.some(function(m){ return m.team === 'Foxtrot'; }); }).every(function(s){ return s.start >= '09:15'; }));",
    "var q = buildProposal('REQ-H', { maxSameAggPerGroup: 4, groupBy: 'team', teamPlan: PLAN });",
    "ok('groupBy team: one team per session even in a shared slot', q.sessions.every(function(s){ var t = {}; s.members.forEach(function(m){ t[m.team] = 1; }); return Object.keys(t).length === 1; }));",
    "var tight = buildProposal('REQ-H', { maxSameAggPerGroup: 1, groupBy: 'mix', teamPlan: { 'Site C / Echo': { date:'2026-11-30', part:'am', from:'10:00' } } });",
    "R.push('INFO tight: pool=' + tight.pool.length + ' ; ' + tight.warnings.filter(function(w){ return /Echo/.test(w); }).join(' // '));",
    "ok('slot too small: leftovers go to the pool with a named warning, never spill to another day', tight.pool.length > 0 && tight.sessions.filter(function(s){ return s.members.some(function(m){ return m.team === 'Echo'; }); }).every(function(s){ return s.date === '2026-11-30' && s.end <= '12:30'; }) && tight.warnings.some(function(w){ return /^Echo \\(30\\/11 matin\\) : \\d+ groupe/.test(w); }));",
    "var late = buildProposal('REQ-H', { maxSameAggPerGroup: 4, teamPlan: { 'Site C / Echo': { date:'2026-12-03', part:'am' } } });",
    "R.push('INFO late: ' + late.warnings.filter(function(w){ return /^Première/.test(w); }).join(' // '));",
    "ok('first-session-late warning ignores imposed dates (no 03/12 claim)', !late.warnings.some(function(w){ return /première séance le 2026-12-03/i.test(w); }));",
    "var allPlan = {}; late.teams.forEach(function(t){ allPlan[t.key] = { date:'2026-12-02', part:'day' }; });",
    "var al = buildProposal('REQ-H', { maxSameAggPerGroup: 4, teamPlan: allPlan });",
    "ok('every team imposed later: no first-session-late warning', !al.warnings.some(function(w){ return /première séance/i.test(w); }) && al.pool.length === 0);",
    "var pd = buildProposal('REQ-H', { maxGroupsPerDay: 1, maxSameAggPerGroup: 11, teamPlan: { 'Site C / Echo': { date:'2026-12-01', part:'am' } } });",
    "var perDate = {}; pd.sessions.forEach(function(s){ (perDate[s.date] = perDate[s.date] || {})[s.group] = s.members[0].team; });",
    "R.push('INFO perDay=1: ' + Object.keys(perDate).sort().map(function(d){ return d.slice(5) + ':' + Object.keys(perDate[d]).length; }).join(' '));",
    "ok('max sessions per day also counts imposed sessions (free teams avoid 01/12, 1 per other day)', Object.keys(perDate).every(function(d){ var gs = Object.keys(perDate[d]); return d === '2026-12-01' ? gs.every(function(g){ return perDate[d][g] === 'Echo'; }) : gs.length <= 1; }));",
    "var tight2 = buildProposal('REQ-H', { maxSameAggPerGroup: 1, teamPlan: { 'Site C / Echo': { date:'2026-11-30', part:'am', from:'10:00' } } });",
    "ok('generic unplaced warning leaves out imposed groups (named instead)', !tight2.warnings.some(function(w){ return /non placés sur la période/.test(w); }) && tight2.warnings.some(function(w){ return /^Echo \\(30\\/11 matin\\)/.test(w); }));",
    "var empty = buildProposal('REQ-H', { maxSameAggPerGroup: 4, teamPlan: { 'Site C / Echo': { date:'2026-11-30', part:'am', from:'13:00' } } });",
    "ok('empty window: explicit warning, people kept in the pool', empty.warnings.some(function(w){ return /créneau vide, il commence à 13:00 et finit à 12:30/.test(w); }) && empty.pool.length === 11);",
    "var e0 = ''; try { buildProposal('REQ-H', { duration: 0 }); } catch (e) { e0 = e.message; }",
    "ok('duration 0 refused instead of looping', /durée/.test(e0));",
    "var busyOn = [{ dateKey:'2026-12-01', start:630, end:660, agg:'Metier sans rdv', name:'Echo Metier sans rdv 0', id:'' }];",
    "var saveLB = loadBookedSessions_; loadBookedSessions_ = function(){ return busyOn.slice(); };",
    "var bz = buildProposal('REQ-H', { maxSameAggPerGroup: 3, teamPlan: { 'Site C / Echo': { date:'2026-12-01', part:'am', from:'10:30' } } });",
    "loadBookedSessions_ = saveLB;",
    "var rq = bz.sessions.filter(function(s){ return s.members.some(function(m){ return m.team === 'Echo'; }); });",
    "R.push('INFO busy expert: ' + rq.map(function(s){ return s.start + ' G' + s.group; }).join(' ') + ' pool=' + bz.pool.length);",
    "ok('plan mode: sessions listed by date then time', bz.sessions.every(function(s, i, a){ return !i || (a[i-1].date + a[i-1].start) <= (s.date + s.start); }) && p.sessions.every(function(s, i, a){ return !i || (a[i-1].date + a[i-1].start) <= (s.date + s.start); }));",
    "ok('imposed slot: a group blocked at the start still lets the next ones use the free earlier slot (no one dropped)', bz.pool.length === 0 && rq.length === 4 && rq.every(function(s){ return s.date === '2026-12-01' && s.start >= '10:30' && s.end <= '12:30'; }) && ov(bz) === 0);",
    "var savePJ = PEOPLE_JSON; PEOPLE_JSON = JSON.stringify([['Site C','A','Support',3],['Lille','A','Support',4],['Lille','B','Metier Client',2]].reduce(function(acc, t){ for (var i = 0; i < t[3]; i++) acc.push({ site:t[0], team:t[1], agg:t[2], name:t[0] + t[1] + i }); return acc; }, []));",
    "var ms = buildProposal('REQ-H', { groupSize: 2, maxSameAggPerGroup: 1, teamPlan: { 'Site C / A': { date:'2026-12-01', part:'am', from:'11:30' } } });",
    "PEOPLE_JSON = savePJ;",
    "R.push('INFO multi-site: ' + ms.warnings.filter(function(w){ return /A/.test(w) && /\\(/.test(w); }).join(' // '));",
    "ok('multi-site: warnings name teams with their site', ms.warnings.some(function(w){ return /^Site C \\/ A \\(01\\/12 matin\\)/.test(w); }) && ms.warnings.some(function(w){ return /placées automatiquement : Lille \\/ A \\(4\\), Lille \\/ B \\(2\\)\\./.test(w); }));",
    "var short = buildProposal('REQ-H', { maxSameAggPerGroup: 4, teamPlan: { 'Site C / Echo': { date:'2026-11-30', part:'am', from:'12:15' } } });",
    "ok('window shorter than a session: explicit trop-court warning', short.warnings.some(function(w){ return /créneau trop court, une séance de 30 min ne tient pas entre 12:15 et 12:30\\. /.test(w); }) && short.pool.length === 11);",
    "var fakeG = { members: [{ site:'Site C', team:'Alpha', agg:'Support', name:'x' }] }, okG = { members: [{ site:'Site C', team:'Delta', agg:'Support', name:'y' }] };",
    "var tw = teamPlanWarnings_({ buckets: [], free: [fakeG, okG], label: function(m){ return m.team; } }, { k: 1 }, true, [fakeG], 30);",
    "ok('placed-automatically list leaves out free groups that stayed in the pool', tw.length === 1 && /placées automatiquement : Delta \\(1\\)\\.$/.test(tw[0]));",
    "var lateP = late.warnings.filter(function(w){ return /première séance le/i.test(w); });",
    "ok('plan mode: late-first-session warning says it is about the automatic teams', lateP.length === 1 && /^Équipes sans jour imposé : première séance le 2026-12-01/.test(lateP[0]));",
    "var lb = buildProposal('REQ-H', { duration: 300, maxSameAggPerGroup: 11, teamPlan: { 'Site C / Echo': { date:'2026-12-01', part:'day', from:'12:15' } } });",
    "R.push('INFO lunch-short: ' + lb.warnings.filter(function(w){ return /Echo/.test(w); }).join(' // '));",
    "ok('trop-court also when the lunch break makes the window too small', lb.warnings.some(function(w){ return /créneau trop court, une séance de 300 min ne tient pas entre 12:15 et 18:00 \\(pause déjeuner de 12:30 à 13:30 comprise\\)/.test(w); }));",
    "var full = [0,1,2,3].map(function(i){ return { dateKey:'2026-12-01', start:600, end:660, agg:'Metier sans rdv', name:'Autre ' + i, id:'' }; });",
    "loadBookedSessions_ = function(){ return full.slice(); };",
    "var jr = buildProposal('REQ-H', { maxSameAggPerGroup: 3, teamPlan: { 'Site C / Echo': { date:'2026-12-01', part:'am', from:'10:00' } } });",
    "loadBookedSessions_ = saveLB;",
    "var keys = jr.skipped.map(function(x){ return x.date + '|' + x.start + '|' + x.why; });",
    "R.push('INFO journal: ' + keys.length + ' entries, ' + jr.skipped.map(function(x){ return x.date.slice(5) + ' ' + x.start + ' G' + x.group; }).join(', '));",
    "ok('skipped list: one entry per blocked slot, not one per imposed group', keys.length > 0 && keys.every(function(k, i){ return keys.indexOf(k) === i; }));",
    "var sr = buildProposal('REQ-H', { repeat: true, teamPlan: PLAN });",
    "ok('series mode: plan ignored with a warning', sr.teamPlanOn === false && sr.warnings.some(function(w){ return /non appliqués/.test(w); }));",
    "var plain = buildProposal('REQ-H', { maxSameAggPerGroup: 4 });",
    "var plain2 = buildProposal('REQ-H', { maxSameAggPerGroup: 4, teamPlan: {} });",
    "R.push('PLAIN ' + JSON.stringify(plain.sessions) + JSON.stringify(plain.warnings));",
    "ok('empty plan = no plan', JSON.stringify(plain.sessions) === JSON.stringify(plain2.sessions) && plain2.teamPlanOn === false);",
    "R.join('\\n');"
  ].join('\n');
  var out = [];
  [argv[0], argv[1]].forEach(function(f, i){
    var code = stubs + '\n' + rd(f) + '\nvar PEOPLE_JSON = ' + JSON.stringify(PEOPLE) + ';\n' + after + '\n' +
      (i === 0 ? tests : "var R=[]; var plain = buildProposal('REQ-H', { maxSameAggPerGroup: 4 }); R.push('PLAIN ' + JSON.stringify(plain.sessions) + JSON.stringify(plain.warnings)); R.join('\\n');");
    try { out.push(eval(code)); } catch (e) { out.push('HARNESS ERROR ' + f + ': ' + e + ' line ' + e.line); }
  });
  var a = (out[0].match(/^PLAIN .*$/m) || [''])[0], b = (out[1].match(/^PLAIN .*$/m) || ['x'])[0];
  return out[0].replace(/^PLAIN .*$/m, '') + '\n' + ((a === b && a) ? 'PASS no plan: identical to the previous version' : 'FAIL no plan differs from previous version\n' + a.slice(0, 300) + '\n' + b.slice(0, 300));
}
