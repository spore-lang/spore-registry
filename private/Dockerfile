FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git gpg gpgconf python3 tini && rm -rf /var/lib/apt/lists/*
WORKDIR /srv
RUN git config --file .gitconfig user.name 'Spore Registry Writer' && \
    git config --file .gitconfig user.email 'spore-registry-writer[bot]@users.noreply.github.com' && \
    git config --file .gitconfig http.followRedirects false && touch index.lock
COPY --chmod=644 index.py policy.py publish.py runner.py writer.py private/verify.py ./
COPY --chmod=755 private/launch private/askpass ./
USER nobody:nogroup
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/bin/sleep", "infinity"]
