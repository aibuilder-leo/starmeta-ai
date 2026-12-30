#!/usr/bin/env bash
# bash deploy/check-wps-meetings.sh KUBECONFIG WB_NAMESPACE WB_DEPLOYMENT WB_CONTAINER GW_NAMESPACE GW_DEPLOYMENT GW_CONTAINER [expected-host-count] [expected-role] [expected-app-id]
set -euo pipefail
[[ $# -ge 7 && $# -le 10 ]] || { head -n 2 "$0" >&2; exit 2; }
config=$1
expected=${8:-}
expected_role=${9:-}
expected_app=${10:-}
check() {
  kubectl --kubeconfig "$config" -n "$1" exec -i "deployment/$2" -c "$3" -- node --require tsx/cjs - "$expected" "$expected_role" "$expected_app" "$4" <<'NODE'
const env = process.env;
const { meetingConfig } = require('./apps/rd-server/src/wps-meeting-config.ts');
const { WpsPilot, WpsSharedApp, P1IntegrationId, requestHash } = require('node:module').createRequire(process.cwd() + '/apps/rd-server/package.json')('@starmeta-ai/contracts/rd');
const pilot = WpsPilot.parse(JSON.parse(env.STARMATE_WPS_PILOT));
const config = meetingConfig(env, pilot);
const role = WpsSharedApp.optional().parse(env.STARMATE_WPS_SHARED_APP);
const pin = P1IntegrationId.optional().parse(env.STARMATE_WPS_EXPECTED_APP_ID);
if (process.argv[4] && pin !== process.argv[4]) throw Error('unexpected WPS application');
if (pin !== undefined && ((process.argv[5]==='gateway' && env.STARMATE_WPS_APP_ID!==pin) ||
    (env.STARMATE_WPS_WEB_APP_ID && env.STARMATE_WPS_WEB_APP_ID!==pin))) throw Error('WPS application mismatch');
if (process.argv[3] && (role ?? 'standalone')!==process.argv[3]) throw Error('unexpected WPS shared app role');
const ids = [...new Set(config.meetingHosts ?? pilot.users.map(p => p.userId))].sort();
if (!config.meetings || ids.length !== Number(process.argv[2] || pilot.users.length)) throw Error('unexpected meeting scope');
console.error('WPS meetings enabled, hosts: ' + ids.length);
if (role==='secondary' && (env.STARMATE_WPS_WEB_ORIGIN || env.STARMATE_WPS_WEB_APP_ID)) throw Error('remove secondary WPS web OAuth configuration');
const origin = env.STARMATE_WPS_WEB_ORIGIN;
const webId = env.STARMATE_WPS_APP_ID || env.STARMATE_WPS_WEB_APP_ID;
if (origin && (!webId || !origin.startsWith('https://') || new URL(origin).origin !== origin))
  throw Error('invalid WPS web configuration');
console.log(requestHash([env.STARMATE_WPS_COMPANY_ID, origin || null, origin ? webId : null, pilot, ids, role, pin]));
NODE
}
# The gateway keeps no durable login state. Require a persistent workbench store.
kubectl --kubeconfig "$config" -n "$2" get deployment "$3" -o json |
  jq -e --arg container "$4" '
    .spec.template.spec as $pod |
    $pod.containers[] | select(.name==$container) |
    (.env[] | select(.name=="STARMATE_DATA_DIR") | .value) as $data |
    .volumeMounts[] | select(.mountPath==$data and .readOnly!=true) | .name as $volume |
    $pod.volumes[] | select(.name==$volume) | .persistentVolumeClaim.claimName | strings | length>0
  ' >/dev/null || { echo 'Missing persistent workbench data volume' >&2; exit 1; }
kubectl --kubeconfig "$config" -n "$2" exec "deployment/$3" -c "$4" -- node -e '
  const db=new (require("node:sqlite").DatabaseSync)(require("node:path").join(process.env.STARMATE_DATA_DIR,"starmate-chats.sqlite"),{readOnly:true});
  db.prepare("SELECT owner,blob,until_ms FROM wps_personal_grants LIMIT 0").all();
  db.close();
'
workbench=$(check "$2" "$3" "$4" workbench)
gateway=$(check "$5" "$6" "$7" gateway)
[[ -n $workbench && $workbench == "$gateway" ]] || { echo 'WPS pilot mismatch' >&2; exit 1; }
echo 'WPS meeting configuration matched'
