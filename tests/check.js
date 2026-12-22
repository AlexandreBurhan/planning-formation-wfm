function run(argv) {
  ObjC.import('Foundation');
  var out = [];
  for (var i = 0; i < argv.length; i++) {
    var s = $.NSString.stringWithContentsOfFileEncodingError(argv[i], $.NSUTF8StringEncoding, null).js;
    try { new Function(s); out.push('OK  ' + argv[i].split('/').pop()); }
    catch (e) { out.push('ERR ' + argv[i].split('/').pop() + ' : ' + e); }
  }
  return out.join('\n');
}
