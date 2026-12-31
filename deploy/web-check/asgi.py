"""Start the candidate's real ASGI router in a disposable offline worker.

Use an empty local database when the application declares a compatible
SQLAlchemy async engine. No migrations, cloud startup hooks or remote fixtures.
"""
import asyncio
import importlib
import os
import re
import sys

sys.path.insert(0, sys.argv[1])
import uvicorn

sys.path.insert(0, os.getcwd())
app = importlib.import_module("app.main").app


def parent_tables(schema):
    """Only seed parents of keyed create/read/list/delete resources."""
    for path, verbs in schema["paths"].items():
        match = re.fullmatch(r"(.*/)?Create([A-Z]\w{0,39})", path)
        if not match or "post" not in verbs:
            continue
        prefix, name = match.groups()
        if not all("post" in schema["paths"].get(prefix + action, {}) for action in
                   ("Get" + name, "List" + name + "s", "Delete" + name)):
            continue
        body = verbs["post"].get("requestBody", {}).get("content", {}).get("application/json", {}).get("schema", {})
        if "$ref" in body:
            body = schema.get("components", {}).get("schemas", {}).get(body["$ref"].split("/")[-1], {})
        required = body.get("required", [])
        if name + "Id" in body.get("properties", {}) and len(required) == 1 and re.fullmatch(r"[A-Z]\w{0,39}Id", required[0]):
            yield required[0][:-2].lower() + "s"


async def prepare():
    db = sys.modules.get("app.core.database")
    engine = getattr(db, "engine", None)
    metadata = getattr(getattr(db, "Base", None), "metadata", None)
    if engine is None or metadata is None:
        return
    if str(engine.url) != os.environ["DATABASE_URL"]:
        raise RuntimeError("The app did not adopt the disposable database")
    async with engine.begin() as connection:
        await connection.run_sync(metadata.create_all)
        for name in sorted(set(parent_tables(app.openapi())))[:4]:
            table = metadata.tables.get(name)
            if table is None or "id" not in table.c or table.foreign_keys:
                continue
            # Only synthetic, local values. The native framework fixture keeps
            # the lifecycle in the control plane when there is no remote runtime.
            values = {"id": "fixture-1", "name": "sample", "account_id": "100000000000000000",
                      "region": "local", "framework": "openclaw", "artifact_type": "Container",
                      "artifact_path": "localhost/sample", "status": "RUNNING"}
            if any(c.name not in values and not (c.nullable or c.default or c.server_default) for c in table.c):
                continue
            await connection.execute(table.insert().values(**{k: v for k, v in values.items() if k in table.c}))


async def main():
    await prepare()
    config = uvicorn.Config(app, host="127.0.0.1", port=5173, lifespan="off",
                            proxy_headers=False, access_log=False, log_level="error")
    await uvicorn.Server(config).serve()


if __name__ == "__main__":
    asyncio.run(main())
