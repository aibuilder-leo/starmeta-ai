#!/usr/bin/env bash
# This is a separate, explicit operation. No token is read from a command-line argument.
set -euo pipefail
set +x
umask 077
if [[ $# -lt 4 || $# -gt 5 ]]; then
  echo 'usage: secret.sh CONTEXT NAMESPACE NEW_SECRET PRIVATE_DIRECTORY [--apply]' >&2
  exit 2
fi
context=$1
namespace=$2
secret=$3
dir=$4
case "${5:-}" in
  '') dry=(--dry-run=server) ;;
  --apply) dry=(--dry-run=none) ;;
  *) exit 2 ;;
esac
python3 - "$dir" "$secret" <<'PY' | kubectl --context "$context" -n "$namespace" create -f - "${dry[@]}" -o name
import base64, json, os, pathlib, stat, sys
folder = pathlib.Path(sys.argv[1])
def check(ok):
    if not ok:
        raise SystemExit('Invalid private configuration. Check owner, permissions, file shape and scope.')
data = {}
try:
    for key in ['projects.json','galaxy.json','ezone.env']:
        file = folder/key
        info = file.lstat()
        check(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077)
        check(0 < info.st_size <= 65536)
        data[key] = file.read_bytes()
    profiles = json.loads(data['projects.json'])
    check(isinstance(profiles,list) and len(profiles)==1)
    profile = profiles[0]
    auth = json.loads(data['galaxy.json'])
    check(set(auth)=={'origin','token'} and auth['origin']==profile['galaxy']['origin'] and auth['token'].startswith('glx_'))
    fields = dict(s.split('=',1) for s in data['ezone.env'].decode().splitlines() if s.strip())
    check(set(fields)=={'EZONE_BASE_URL','EZONE_COMPANY_NAME','EZONE_REPOSITORY','EZONE_ACCESS_TOKEN'})
    check(bool(fields['EZONE_ACCESS_TOKEN']) and fields['EZONE_BASE_URL']==profile['ezone']['origin'])
    check(fields['EZONE_REPOSITORY']==profile['ezone']['repository'] and fields['EZONE_COMPANY_NAME']==profile['ezone']['company'])
except (KeyError, TypeError, OSError, ValueError, AttributeError):
    check(False)
print(json.dumps(dict(apiVersion='v1',kind='Secret',type='Opaque',metadata=dict(name=sys.argv[2]),
                      immutable=True,data={k:base64.b64encode(v).decode() for k,v in data.items()})))
PY
