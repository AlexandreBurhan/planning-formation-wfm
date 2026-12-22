#!/bin/sh
# Lance tous les tests (macOS, sans dépendance : osascript).
# Usage : sh tests/run.sh
cd "$(dirname "$0")/.." || exit 1
ALL="$(mktemp)"; trap 'rm -f "$ALL"' EXIT
cat src/Code.gs src/WebAppPlanning.gs > "$ALL"
osascript -l JavaScript tests/check.js "$ALL" || exit 1
echec=0
for t in tests tests3 tests4 tests5 tests6 tests7 tests8 tests10; do
  # tests7 compare deux versions du serveur : PREV=<ancienne version concaténée> (par défaut : la même).
  out="$(osascript -l JavaScript "tests/$t.js" "$ALL" "${PREV:-$ALL}" 2>&1)"
  ok=$(printf '%s\n' "$out" | grep -c '^PASS')
  ko=$(printf '%s\n' "$out" | grep -cE '^FAIL|HARNESS ERROR|execution error')
  echo "$t : $ok réussis, $ko en échec"
  [ "$ko" -eq 0 ] && [ "$ok" -gt 0 ] || { echec=1; printf '%s\n' "$out" | grep -E '^FAIL|HARNESS ERROR|execution error'; }
done
exit $echec
