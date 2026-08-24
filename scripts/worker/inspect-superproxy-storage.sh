#!/usr/bin/env bash
# Lists Super Proxy preference key names without printing stored values.

set -euo pipefail

container=${OMNI_CONTAINER:-omni-device-1}
package=${OMNI_PACKAGE:-com.scheler.superproxy}
root="/data/user/0/$package/shared_prefs"

for file in FlutterSharedPreferences.xml FlutterSecureStorage.xml FlutterSecureKeyStorage.xml; do
  path="$root/$file"
  echo "FILE=$file"
  if ! docker exec "$container" test -f "$path"; then
    echo "PRESENT=false"
    continue
  fi
  echo "PRESENT=true"
  docker exec "$container" sh -c "grep -o 'name=\"[^\"]*\"' '$path'" \
    | sed -E 's/^name="/KEY=/; s/"$//' \
    | sort -u
done

echo "INSPECT_RESULT=ok"
