#!/usr/bin/env python3
"""Pin and roll out Galaxy intake on an existing, writable StarMate workbench."""
import argparse
import copy
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tarfile
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
NODE = ["node", "--disable-warning=ExperimentalWarning", "--input-type=module"]
SECRET_DIR = "/run/starmate-intake"
PROFILE = SECRET_DIR + "/projects.json"
AA = "container.apparmor.security.beta.kubernetes.io/"
SB_IMAGE = "STARMATE_K8S_SANDBOX_IMAGE"
IMAGE = r"[a-z0-9][a-z0-9./:_-]*@sha256:[0-9a-f]{64}"


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def run(cmd, data=None, timeout=120):
    # Never print a kubectl response or its rendered manifest on failure.
    proc = subprocess.run(cmd, input=data, capture_output=True, timeout=timeout)
    if proc.returncode:
        raise SystemExit(f"{cmd[0]} failed ({proc.returncode}). Check context, RBAC, events and init status.")
    return proc.stdout


def script(name, *args, tsx=False):
    return NODE + (["--import", "tsx"] if tsx else []) + ["-e", (HERE / (name + ".mjs")).read_text(), *args]


def target_schema(source):
    marker = re.search(rb"^export const P1_SCHEMA_VERSION = (\d+);", source, re.M)
    if marker:
        return int(marker.group(1))
    # Before v19, the batch runner used a literal upper bound.
    require(b"if (applied < 10 || applied > 18)" in source, "Cannot identify the writable schema.")
    return 18


def check_schema(current, release):
    target = release.get("schema", 18)
    require(type(current) is int and current in (18, 19, 20) and current <= target,
            "Unsupported schema or downgrade. Check the paired backup and restoration plan.")


def pin(args):
    git = ["git", "-C", str(HERE.parent.parent)]
    rev = run([*git, "rev-parse", "--verify", args.revision + "^{commit}"]).decode().strip()
    paths = ["apps/rd-server/src", "packages/contracts/src", "apps/rd-server/package.json",
             "pnpm-lock.yaml", "deploy/entrypoint.sh"]
    tree = run([*git, "archive", rev, "--", *paths])
    with tarfile.open(fileobj=io.BytesIO(tree)) as tar:
        hashes = {e.name: hashlib.sha256(tar.extractfile(e).read()).hexdigest() for e in tar if e.isfile()}
        schema = target_schema(tar.extractfile("apps/rd-server/src/p1/migrations.ts").read())
    source = "".join(f"{name} {hashes[name]}\n" for name in sorted(hashes)).encode()
    manifest = dict(revision=rev, schema=schema, image=args.image, sandbox=args.sandbox, tree=hashlib.sha256(source).hexdigest())
    check_manifest(manifest)
    print(json.dumps(manifest, indent=2))


def check_manifest(m):
    for key, regex in [("revision", r"[a-f0-9]{40}"), ("tree", r"[a-f0-9]{64}"),
                       ("image", IMAGE), ("sandbox", IMAGE)]:
        require(re.fullmatch(regex, m.get(key, "")), f"Invalid {key}. Pin images by digest.")
    require(m["image"] != m["sandbox"], "Use separate control and sandbox images.")
    schema = m.get("schema", 18)
    require(type(schema) is int and schema in (18, 19, 20), "Unsupported target schema.")


def by_name(items, name):
    found = [i for i in items if i.get("name") == name]
    require(len(found) <= 1, f"Duplicate {name}")
    return found[0] if found else {}


def put(items, new):
    old = by_name(items, new["name"])
    if old:
        items[items.index(old)] = new
    else:
        items.append(new)


def set_env(env, name, value):
    put(env, {"name": name, "value": value})


def mount(name, path, readonly=False):
    return {"name": name, "mountPath": path, "readOnly": readonly}


def credentials(spec, container, args):
    env, volumes = container["env"], spec["volumes"]
    profile = by_name(env, "STARMATE_INTAKE_FILE").get("value")
    ezone = by_name(env, "STARMATE_EZONE_ORIGIN").get("value")
    if args.install_secret:
        require(not profile or profile == PROFILE, "Refusing to overwrite a PVC registration.")
        require(args.ezone_origin and urlsplit(args.ezone_origin).scheme == "https"
                and (not ezone or args.ezone_origin == ezone), "Provide the matching HTTPS EzOne origin.")
        require(spec["securityContext"].get("fsGroup"), "Secret projection requires fsGroup.")
        ezone, profile = args.ezone_origin, PROFILE
        set_env(env, "STARMATE_INTAKE_FILE", profile)
        set_env(env, "STARMATE_EZONE_ORIGIN", ezone)
        put(volumes, dict(name="intake-keys", secret=dict(secretName=args.install_secret, defaultMode=0o440)))
        put(volumes, dict(name="intake-private", emptyDir=dict(medium="Memory", sizeLimit="2Mi")))
        put(container["volumeMounts"], mount("intake-private", SECRET_DIR, True))
    require(profile and ezone, "No existing intake. First install requires --install-secret and --ezone-origin.")
    require(by_name(volumes, "intake-keys").get("secret", {}).get("secretName")
            and by_name(volumes, "intake-private").get("emptyDir", {}).get("medium") == "Memory"
            and by_name(container["volumeMounts"], "intake-private").get("readOnly"),
            "Expected a private, read-only tmpfs and Secret mount.")
    return script("credentials", "profile" if profile == PROFILE else "existing", args.origin, ezone, tsx=True)


def plan(deployment, release, args, signature):
    meta, d = deployment["metadata"], deployment["spec"]
    require(meta["generation"] == args.generation, "Deployment generation changed. Review before retrying.")
    require(d["replicas"] == 1 and d["strategy"]["type"] == "Recreate"
            and deployment["status"].get("readyReplicas") == 1, "Expected one ready Recreate replica.")
    template = copy.deepcopy(d["template"])
    spec = template["spec"]
    volumes = spec["volumes"]
    previous = spec.get("initContainers", [])
    main = by_name(spec["containers"], "workbench")
    require(main and len(spec["containers"]) == 1 and by_name(volumes, "data").get("persistentVolumeClaim")
            and by_name(main["volumeMounts"], "data").get("mountPath") == "/data",
            "Expected one workbench container with a /data PVC.")
    old = main["image"]
    require(re.fullmatch(IMAGE, old), "Pin the previous workbench image before upgrading.")
    rev, image = release["revision"], release["image"]
    backup = f"/data/backups/galaxy-{rev[:12]}-g{args.generation}"
    main["image"] = image
    set_env(main["env"], SB_IMAGE, release["sandbox"])
    set_env(main["env"], "STARMATE_INTAKE_EXECUTE_TIMEOUT_MS", str(args.repair_ms))
    copy_keys = credentials(spec, main, args)
    annotations = template["metadata"].setdefault("annotations", {})
    if by_name(previous, "intake-enroll"):
        require(by_name(volumes, "intake-setup").get("configMap") and args.retire_enrollment,
                "Check persisted enrollment and use --retire-enrollment once.")
        previous.remove(by_name(previous, "intake-enroll"))
        volumes.remove(by_name(volumes, "intake-setup"))
        annotations.pop(AA+"intake-enroll", None)

    def init(name, img, command, mounts):
        existing = by_name(previous, name)
        job = dict(name=name, image=img, imagePullPolicy="IfNotPresent", command=command,
                   securityContext=existing.get("securityContext", main["securityContext"]), volumeMounts=mounts)
        if existing.get("resources"):
            job["resources"] = existing["resources"]
        return job

    if not by_name(volumes, "snapshot-temp"):
        volumes.append({"name":"snapshot-temp","emptyDir":{}})
    tmp = mount("snapshot-temp", "/tmp")
    jobs = [
        init("verify-release", image, script("verify", release["tree"], rev, str(release.get("schema", 18))), []),
        init("snapshot-before-upgrade", old, script("snapshot", "snapshot", backup, signature, tsx=True),
             [mount("data", "/data"), tmp]),
        init("intake-credentials", image, copy_keys,
             [mount("intake-keys", "/run/credentials", True), mount("intake-private", SECRET_DIR), tmp]),
    ]
    require(all(i["name"] in [j["name"] for j in jobs] for i in previous),
            "Unexpected init containers. Preserve custom startup ordering before rollout.")
    spec["initContainers"] = jobs
    labels = {"starmate.ai/source-revision": rev, "starmate.ai/intake-owner": "online",
              "starmate.ai/image-digest": image.split("@")[1]}
    annotations.update(labels)
    tests = [dict(op="test",path="/metadata/"+k,value=meta[k]) for k in ["uid","generation","resourceVersion"]]
    ops = tests + [dict(op="test",path="/spec/template/spec/containers/0/image",value=old),
                   dict(op="add",path="/metadata/annotations",value={**meta.get("annotations",{}), **labels}),
                   dict(op="replace",path="/spec/template",value=template)]
    return ops, backup


def rollout(args):
    release = json.loads(args.release.read_text())
    check_manifest(release)
    require(0 < args.repair_ms <= 2147483647, "Invalid repair timeout")
    base = ["kubectl","--context",args.context,"--namespace",args.namespace]
    resource = "deployment/"+args.deployment

    def get():
        return json.loads(run(base + ["get",resource,"-o","json"]))

    def remote(command):
        return run(base+["exec",resource,"-c","workbench","--",*command]).decode().strip()

    def inspect():
        state = json.loads(remote(script("snapshot","status",tsx=True)))
        require(state.get("origin") == args.origin and state.get("mode") == "1" and state.get("runtime") == "dsh",
                "Wrong workbench origin, image mode or runtime.")
        require(state.get("pod"), "Configure the real Pod provider first.")
        require(not state.get("savedImage") or state["savedImage"] == release["sandbox"],
                "The persisted sandbox image overrides the Pod environment. Update it in platform settings first.")
        if args.install_secret and state.get("ezone"):
            require(state["ezone"] == args.ezone_origin, "Refusing to change the existing EzOne origin.")
        if state.get("registered"):
            require(by_name(before["spec"]["template"]["spec"]["containers"][0]["env"],
                            "STARMATE_INTAKE_FILE").get("value"), "Check the existing envFrom registration first.")
        check_schema(state["schema"], release)
        busy = {k:v for k,v in state["busy"].items() if v}
        require(not busy, "Work in progress. Wait before rolling out: " + json.dumps(busy))
        return state["signature"]

    before = get()
    signature = inspect()
    if args.retire_enrollment:
        check = ("const f=require('fs'),p=process.env.STARMATE_INTAKE_FILE;"
                 "if(!p?.startsWith('/data/')||!JSON.parse(f.readFileSync(p,'utf8')).length)process.exit(4);"
                 "const db=new (require('node:sqlite').DatabaseSync)('/data/starmate.sqlite',{readOnly:true});"
                 "if(!db.prepare('SELECT 1 FROM intake_bindings WHERE enabled=1 AND version>0').get())process.exit(5)")
        remote(["node","-e",check])
    ops, backup = plan(before, release, args, signature)
    payload = json.dumps(ops, separators=(",",":")).encode()

    def patch(dry):
        updated = json.loads(run(base+["patch",resource,"--type=json","--patch-file=/dev/stdin","-o","json"]
                                 + (["--dry-run=server"] if dry else []), payload))
        after = updated["spec"]["template"]["spec"]
        require(after["containers"] == ops[-1]["value"]["spec"]["containers"]
                and after.get("nodeSelector") == before["spec"]["template"]["spec"].get("nodeSelector"),
                "Unexpected admission changes. Check deployment before retrying.")
        return updated["metadata"]["generation"]

    patch(True)
    previous = before["metadata"].get("annotations",{}).get("deployment.kubernetes.io/revision")
    print("server dry-run OK", args.namespace, resource, "generation", args.generation,
          "previous rollout", previous, "target",release["revision"], "backup",backup,flush=True)
    if not args.apply:
        return
    require(inspect()==signature,"New work observed. Rerun preflight.")
    generation = patch(False)
    print("applied generation",generation,flush=True)
    run(base+["rollout","status",resource,"--timeout=8m"],timeout=510)
    current = get()
    spec = current["spec"]["template"]["spec"]
    main = by_name(spec["containers"],"workbench")
    require(current["metadata"]["generation"] == generation and current["status"].get("readyReplicas")==1
            and main["image"] == release["image"] and by_name(main["env"],SB_IMAGE)["value"]==release["sandbox"],
            "Unexpected running revision.")
    target = release.get("schema", 18)
    remote(script("verify",release["tree"],release["revision"],str(target)))
    require(json.loads(remote(script("snapshot","status",tsx=True)))["schema"] == target,
            "Unexpected schema after rollout. Check startup and migration logs.")
    ready = ("const f=require('fs');const receipt=JSON.parse(f.readFileSync(process.argv[1]+'/receipt.json','utf8'));"
             "if(!receipt.drill||receipt.signature!==process.argv[2])process.exit(3);"
             "fetch('http://127.0.0.1:'+(process.env.STARMATE_PORT||4010)+'/readyz').then(r=>{if(!r.ok)process.exit(4)})")
    remote(["node","-e",ready,backup,signature])
    print("readyz, source, images and restore drill verified. Check the public UI and live poll separately.")


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    sub = cli.add_subparsers(required=True)
    p = sub.add_parser("pin",help="Generate release.json from committed source and pushed images")
    p.add_argument("--revision",default="HEAD")
    p.add_argument("--image",required=True)
    p.add_argument("--sandbox",required=True)
    p.set_defaults(func=pin)
    p = sub.add_parser("rollout",help="Dry-run first. Add --apply for a controlled restart.")
    p.add_argument("--release",required=True,type=Path)
    p.add_argument("--context",required=True)
    p.add_argument("--namespace",required=True)
    p.add_argument("--deployment",required=True)
    p.add_argument("--origin",required=True)
    p.add_argument("--generation",required=True,type=int)
    p.add_argument("--repair-ms",type=int,default=2700000)
    p.add_argument("--install-secret")
    p.add_argument("--ezone-origin")
    p.add_argument("--retire-enrollment",action="store_true")
    p.add_argument("--apply",action="store_true")
    p.set_defaults(func=rollout)
    args=cli.parse_args()
    args.func(args)


if __name__=="__main__":
    try:
        main()
    except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError) as exc:
        sys.exit(f"Release interrupted ({type(exc).__name__}). Recheck the live generation and Pods before retrying.")
