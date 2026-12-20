# The archive URL selects a historical package set. APT verifies its signature
# and package hashes. Pin the signed index as well, before installing anything.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN rm -f /etc/apt/sources.list.d/debian.sources && \
  echo 'deb [check-valid-until=no signed-by=/usr/share/keyrings/debian-archive-keyring.pgp] http://snapshot.debian.org/archive/debian/20261215T000000Z/ trixie main' > /etc/apt/sources.list && \
  apt-get -o Acquire::Retries=2 update --error-on=any && \
  echo bfacad4ca61899ce20d4a0d439f29339f66541561b67506364efb88e27dee870 /var/lib/apt/lists/*_InRelease | sha256sum -c - && \
  DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=2 install -y --no-install-recommends \
    git make g++ perl patch libssl-dev zlib1g-dev liblmdb-dev libflatbuffers-dev \
    flatbuffers-compiler libsecp256k1-dev libzstd-dev && \
  rm -rf /var/lib/apt/lists/*

# The schema generator iterates Perl hashes. Keep its output deterministic.
ENV LC_ALL=C TZ=UTC PERL_HASH_SEED=0 PERL_PERTURB_KEYS=0
# Static linking requires libssl before libcrypto on Debian.
CMD ["make", "-j2", "NPROC=2", "APPS=dbutils relay", \
     "OPT=-O2 -g0 -ffile-prefix-map=/source=.", "LDFLAGS=-static -Wl,--build-id=sha1", \
     "LDLIBS=golpe/external/uWebSockets/libuWS.a -llmdb -lssl -lcrypto -lz -ldl -pthread -lsecp256k1 -lzstd"]
