#!/usr/bin/env bash
# bash deploy/check-wps-meetings.sh KUBECONFIG WB_NAMESPACE WB_DEPLOYMENT WB_CONTAINER GW_NAMESPACE GW_DEPLOYMENT GW_CONTAINER [expected-host-count]
set -euo pipefail
[[ $# == 7 || $# == 8 ]] || { head -n 2 "$0" >&2; exit 2; }
config=$1
expected=${8:-}
check() {
  kubectl --kubeconfig "$config" -n "$1" exec -i "deployment/$2" -c "$3" -- node --require tsx/cjs - "$expected" <<'NODE'
const env = process.env;
const { meetingConfig } = require('./apps/rd-server/src/wps-meeting-config.ts');
const { WpsPilot, requestHash } = require('node:module').createRequire(process.cwd() + '/apps/rd-server/package.json')('@starmeta-ai/contracts/rd');
const pilot = WpsPilot.parse(JSON.parse(env.STARMATE_WPS_PILOT));
const config = meetingConfig(env, pilot);
const role = env.STARMATE_WPS_SHARED_APP;
const ids = [...new Set(config.meetingHosts ?? pilot.users.map(p => p.userId))].sort();
if (!config.meetings || ids.length !== Number(process.argv[2] || pilot.users.length)) throw Error('unexpected meeting scope');
console.error('WPS meetings enabled, hosts: ' + ids.length);
console.log(requestHash([env.STARMATE_WPS_COMPANY_ID, env.STARMATE_WPS_WEB_APP_ID || env.STARMATE_WPS_APP_ID, pilot, ids, role]));
NODE
}
workbench=$(check "$2" "$3" "$4")
gateway=$(check "$5" "$6" "$7")
[[ -n $workbench && $workbench == "$gateway" ]] || { echo 'WPS pilot mismatch' >&2; exit 1; }
echo 'WPS meeting configuration matched'
