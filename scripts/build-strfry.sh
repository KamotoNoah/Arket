#!/bin/sh
# Runs only inside the pinned builder; /work and /source are external-disk mounts.
set -eu
apk --root /work/root --no-logfile --no-cache --no-network --allow-untrusted \
  add --initdb --no-scripts /work/apks/*.apk
mkdir -p /work/root/dev /work/root/tmp
test -e /work/root/dev/null || mknod -m 666 /work/root/dev/null c 1 3
chroot /work/root /bin/busybox --install -s
for dependency in lmdb secp256k1; do
  mkdir -p "/work/root/deps/$dependency"
  tar -xzf "/work/$dependency.tar.gz" --strip-components=1 -C "/work/root/deps/$dependency"
done
chroot /work/root /bin/sh -c '
  set -eu
  mkdir -p /usr/local/lib
  rm -rf /deps/secp-build
  rm -f /deps/lmdb/libraries/liblmdb/mdb.o /deps/lmdb/libraries/liblmdb/midl.o /deps/lmdb/libraries/liblmdb/liblmdb.a
  make -j2 -C /deps/lmdb/libraries/liblmdb CFLAGS="-O2 -g0 -fPIC" liblmdb.a
  cmake -S /deps/secp256k1 -B /deps/secp-build \
    -DBUILD_SHARED_LIBS=OFF -DCMAKE_BUILD_TYPE=Release \
    -DSECP256K1_BUILD_BENCHMARK=OFF -DSECP256K1_BUILD_TESTS=OFF \
    -DSECP256K1_BUILD_EXHAUSTIVE_TESTS=OFF -DSECP256K1_BUILD_CTIME_TESTS=OFF
  cmake --build /deps/secp-build -j2
  cp /deps/lmdb/libraries/liblmdb/liblmdb.a /usr/local/lib/
  cp /deps/secp-build/src/libsecp256k1.a /usr/local/lib/
  cd /source
  export LC_ALL=C TZ=UTC GIT_CONFIG_COUNT=1
  export GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="*"
  # The stock schema generator iterates Perl hashes. Fix their order so clean
  # builds retain identical generated C++ and executable bytes.
  export PERL_HASH_SEED=0 PERL_PERTURB_KEYS=0
  make -j2 NPROC=2 APPS="dbutils relay" \
    OPT="-O2 -g0 -ffile-prefix-map=/source=." \
    LDFLAGS="-static -L/usr/local/lib -Wl,--build-id=sha1"
'
chown -R "$BUILD_UID:$BUILD_GID" /work/root/source
