"""Adapt one bounded Container exec stream to the private WSGI application."""

import io
import os
import resource
import sys

import runner


def main(path, size):
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    os.environ.clear()
    os.environ.update(
        HOME="/srv",
        PATH="/usr/bin:/bin",
        LC_ALL="C.UTF-8",
        SPORE_INDEX_WRITER="/srv/launch",
    )
    if not 0 < size <= 16384:
        sys.exit(1)
    proof = sys.stdin.buffer.read(size)
    if len(proof) != size:
        sys.exit(1)
    status = []
    body = runner.application(
        {
            "REQUEST_METHOD": "POST",
            "PATH_INFO": path,
            "CONTENT_LENGTH": str(size),
            "wsgi.input": io.BytesIO(proof),
            "wsgi.multithread": False,
        },
        lambda code, _: status.append(code[:3].encode()),
    )
    sys.stdout.buffer.write(status[0] + b"".join(body))


if __name__ == "__main__":
    main(sys.argv[1], int(sys.argv[2]))
