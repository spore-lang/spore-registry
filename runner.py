"""Private, single-threaded WSGI endpoint for the submission worker."""

import json
import os
import subprocess
import tempfile
from contextlib import chdir

import publish
from index import git, require
from publish import INDEX, MAIN, PUBLIC


def run(path, signature):
    _, action, prefix, namespace, name, release, oid = path.split("/")
    require(
        action in ("authorize", "publish")
        and prefix == "spore"
        and release.startswith("v"),
        "invalid request",
    )
    require(
        signature.startswith(b"-----BEGIN PGP SIGNATURE-----\n"),
        "expected a submission signature",
    )
    subject, version = f"{namespace}/{name}", release[1:]
    tag = f"spore/{subject}/{release}"
    refs = [f"{MAIN}:{MAIN}"]
    if action == "publish":
        refs.append(f"{INDEX}:{INDEX}")
    with tempfile.TemporaryDirectory() as directory, chdir(directory):
        publish.fetch(".", PUBLIC, *refs)
        publisher = publish.publisher(subject, version, oid, PUBLIC)
        intent = f"spore-submit-v1\nregistry {PUBLIC}\ntag {tag}\nobject {oid}\n"
        publish.verify(
            publisher.main,
            publisher.rule["publish"]["keys"],
            tag,
            intent.encode(),
            signature,
        )
        if action == "authorize":
            return
        commit = publish.process(publisher, version, oid, None, True)
        if commit == "published":
            return
        # Only this external writer can promote a single proposal. It must check
        # both remote tips under the policy lock before a fast-forward push.
        base = git(".", "rev-parse", f"{commit}^").decode().strip()
        subprocess.run(
            [os.environ["SPORE_INDEX_WRITER"], publisher.main, base, commit], check=True
        )


def application(environ, start_response):
    # Each process has its own bare repository as its working directory.
    if environ["wsgi.multithread"] or environ["REQUEST_METHOD"] != "POST":
        raise RuntimeError("expected a single-threaded POST runner")
    try:
        size = int(environ["CONTENT_LENGTH"])
        require(0 < size <= 16384, "invalid signature size")
        run(environ["PATH_INFO"], environ["wsgi.input"].read(size))
    except ValueError as error:
        start_response(
            "422 Unprocessable Content", [("Content-Type", "application/json")]
        )
        return [json.dumps({"message": str(error)[:256]}).encode()]
    start_response("204 No Content", [])
    return []
