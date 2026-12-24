"""Stage approved leaf npm packages without copying the target repository into a build."""
import base64
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tarfile


def stage(manifest, lock, archive, target):
    if max(len(manifest), len(lock)) > 8 * 1024 * 1024:
        raise ValueError("project files exceed the workspace reader limit")
    key = "-".join(hashlib.sha256(data).hexdigest() for data in (manifest, lock))
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(archive).digest()).decode()
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as pack:
        files = {}
        for entry in pack:
            prefix, *parts = entry.name.split("/")
            if (prefix != "package" or not parts or not entry.isfile()
                    or any(not part or part.startswith(".") or "\\" in part for part in parts)
                    or entry.name in files):
                raise ValueError("unexpected npm archive entry")
            files[entry.name] = entry
        package = json.load(pack.extractfile(files["package/package.json"]))
        name, version = package["name"], package["version"]
        if (not re.fullmatch(r"[a-z0-9][a-z0-9._-]*", name)
                or not re.fullmatch(r"\d+\.\d+\.\d+", version)
                or any(package.get(k) for k in ("dependencies", "peerDependencies", "optionalDependencies", "os", "cpu"))):
            raise ValueError("only unscoped platform-independent leaf packages are supported")
        project = json.loads(manifest)
        pinned = {**project.get("devDependencies", {}), **project.get("dependencies", {})}
        stanza = f"\n  {name}@{version}:\n    resolution: {{integrity: {integrity}}}\n"
        if pinned.get(name) != version or stanza not in lock.decode():
            raise ValueError("package or integrity does not match the approved project")
        root = target / key / name
        root.mkdir(parents=True)
        for path, entry in files.items():
            dest = root / path.removeprefix("package/")
            dest.parent.mkdir(parents=True, exist_ok=True)
            with dest.open("xb") as output:
                output.write(pack.extractfile(entry).read())
    return key


if __name__ == "__main__":
    checkout, packs, out = map(Path, sys.argv[1:])
    def committed(name):
        return subprocess.check_output(["git", "-C", checkout, "show", revision + ":" + name])

    revision = subprocess.check_output(["git", "-C", checkout, "rev-parse", "--verify", "HEAD"], text=True).strip()
    manifest, lock = committed("package.json"), committed("pnpm-lock.yaml")
    archives = sorted(packs.glob("*.tgz"))
    if not archives:
        raise SystemExit("No reviewed npm packages found")
    for archive in archives:
        stage(manifest, lock, archive.read_bytes(), out)
    print("Prepared", len(archives), "locked npm packages for", revision)
