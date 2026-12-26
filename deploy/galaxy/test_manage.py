"""Offline tests. No cluster credentials or registry required."""
import base64
import copy
import hashlib
import io
from pathlib import Path
import tarfile
import tempfile
from types import SimpleNamespace
import unittest

from manage import SB_IMAGE, by_name, check_manifest, check_schema, plan, target_schema
from offline import stage


class OfflinePackageTests(unittest.TestCase):
    def test_only_package_files_from_a_pinned_archive(self):
        manifest = b'{"dependencies":{"example":"1.0.0"}}'
        for name in ("package/index.js", "package/../untrusted"):
            blob = io.BytesIO()
            with tarfile.open(fileobj=blob, mode="w:gz") as pack:
                for path, data in (("package/package.json", b'{"name":"example","version":"1.0.0"}'), (name, b"ok")):
                    entry = tarfile.TarInfo(path)
                    entry.size = len(data)
                    pack.addfile(entry, io.BytesIO(data))
            archive = blob.getvalue()
            digest = base64.b64encode(hashlib.sha512(archive).digest())
            lock = b"packages:\n  example@1.0.0:\n    resolution: {integrity: sha512-" + digest + b"}\n"
            with tempfile.TemporaryDirectory() as folder:
                target = Path(folder)
                if name == "package/index.js":
                    with self.assertRaises(ValueError):
                        stage(manifest, lock.replace(digest, b"wrong"), archive, target)
                    with self.assertRaises(ValueError):
                        stage(b"{}", lock, archive, target)
                    key = stage(manifest, lock, archive, target)
                    self.assertEqual((target/key/"example/index.js").read_bytes(), b"ok")
                    self.assertEqual(len([p for p in target.rglob("*") if p.is_file()]), 2)
                else:
                    with self.assertRaises(ValueError):
                        stage(manifest, lock, archive, target)
                    self.assertEqual(list(target.iterdir()), [])


def image(ch):
    return "registry.example.test/rd/runtime@sha256:" + ch * 64


class RolloutTests(unittest.TestCase):
    def setUp(self):
        self.args = SimpleNamespace(
            generation=7, origin="https://workbench.example.test", repair_ms=2700000,
            install_secret="intake-v1", ezone_origin="https://ezone.example.test", retire_enrollment=False)
        self.release = dict(image=image("b"), sandbox=image("c"), revision="1"*40, tree="2"*64)
        container = dict(name="workbench", image=image("a"), securityContext={"readOnlyRootFilesystem":True},
                         env=[dict(name="UNRELATED",value="keep")], envFrom=[{"secretRef":{"name":"login"}}],
                         volumeMounts=[dict(name="data",mountPath="/data")])
        spec = dict(containers=[container], securityContext={"fsGroup":10000}, nodeSelector={"pool":"internal"},
                    volumes=[{"name":"data","persistentVolumeClaim":{"claimName":"private-pvc"}}])
        self.d = dict(metadata=dict(generation=7, uid="deployment",resourceVersion="456"),
                      spec=dict(replicas=1,strategy={"type":"Recreate"},template=dict(metadata={},spec=spec)),
                      status=dict(readyReplicas=1))

    def test_rejects_unknown_schemas_and_older_images_after_migration(self):
        current = (Path(__file__).resolve().parents[2] / "apps/rd-server/src/p1/migrations.ts").read_bytes()
        self.assertEqual(target_schema(current), 20)
        self.assertEqual(target_schema(b"if (applied < 10 || applied > 18) throw Error()"), 18)
        with self.assertRaises(SystemExit):
            target_schema(b"// unsupported")
        for release in (self.release, {**self.release, "schema": 18}):
            check_schema(18, release)
            with self.assertRaises(SystemExit):
                check_schema(19, release)
        release = {**self.release, "schema": 19}
        check_schema(18, release)
        check_schema(19, release)
        with self.assertRaises(SystemExit):
            check_schema(20, release)
        release = {**self.release, "schema": 20}
        for old in [18, 19, 20]:
            check_schema(old, release)
        for unsupported in [17, 21, "19", None]:
            with self.assertRaises(SystemExit):
                check_schema(unsupported, release)
            with self.assertRaises(SystemExit):
                check_manifest({**release, "schema": unsupported})

    def test_pin_and_upgrade_keep_environment_and_ownership(self):
        before = copy.deepcopy(self.d)
        check_manifest(self.release)
        ops, root = plan(self.d,self.release,self.args,"3"*64)
        self.assertEqual(before,self.d)
        self.assertTrue(root.endswith("-g7"))
        self.assertIn("/metadata/resourceVersion",[op["path"] for op in ops if op["op"]=="test"])
        template=ops[-1]["value"]
        spec=template["spec"]
        main=spec["containers"][0]
        self.assertEqual(spec["nodeSelector"],{"pool":"internal"})
        self.assertEqual(main["envFrom"],[{"secretRef":{"name":"login"}}])
        self.assertEqual(by_name(main["env"],"UNRELATED")["value"],"keep")
        self.assertEqual(by_name(main["env"],SB_IMAGE)["value"],image("c"))
        self.assertNotIn("intake-keys",[v["name"] for v in main["volumeMounts"]])
        self.assertTrue(by_name(main["volumeMounts"],"intake-private")["readOnly"])
        verify, snapshot, credentials = spec["initContainers"]
        self.assertEqual((verify["image"],snapshot["image"],credentials["image"]),(image("b"), image("a"),image("b")))
        self.assertFalse(any(i.get("envFrom") for i in spec["initContainers"]))
        self.d["spec"]["template"]=template
        self.args.install_secret=None
        self.args.ezone_origin=None
        again=plan(self.d,self.release,self.args,"4"*64)[0][-1]["value"]["spec"]
        self.assertEqual(again["containers"],spec["containers"])
        self.assertEqual(again["volumes"],spec["volumes"])
        self.assertEqual(len(again["initContainers"]),3)

    def test_rejects_unpinned_images_wrong_generation_or_concurrent_consumers(self):
        for bad in [dict(image="tag:latest"),dict(sandbox=self.release["image"])]:
            with self.assertRaises(SystemExit):
                check_manifest({**self.release,**bad})
        for key,value in [("replicas",2),("strategy",{"type":"RollingUpdate"})]:
            with self.assertRaises(SystemExit):
                plan({**self.d,"spec":{**self.d["spec"],key:value}},self.release,self.args,"3"*64)
        self.args.generation=6
        with self.assertRaises(SystemExit):
            plan(self.d,self.release,self.args,"3"*64)


if __name__=="__main__":
    unittest.main()
