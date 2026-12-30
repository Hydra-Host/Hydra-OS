#!/bin/sh
set -eu

commit=19d78782d795d0cf4ceefe655f616210c9143e62
patches=$(cd "$(dirname "$0")" && pwd)

apk add --no-cache autoconf=~2 automake=~1.18 build-base=~0 git=~2.54 libtool=~2.6 linux-headers=~7.0 \
  ncurses-dev=~6.6 openssl-dev=~3.5 readline-dev=~8.3

work=$(mktemp -d)
cd "$work"
git init -q .
git fetch -q --depth 1 https://github.com/ipmitool/ipmitool.git "$commit"
git checkout -q FETCH_HEAD
test "$(git rev-parse HEAD)" = "$commit"
rm -rf .git

for patch in "$patches"/*.patch; do
  patch -p1 -F0 <"$patch"
done

autoreconf -fi
./configure \
  --prefix=/usr \
  --sysconfdir=/etc \
  --localstatedir=/var \
  --bindir=/usr/sbin \
  --disable-ipmievd \
  --enable-ipmishell \
  --enable-intf-lan \
  --enable-intf-lanplus \
  --enable-intf-open \
  --disable-intf-free \
  --disable-intf-imb \
  --disable-intf-lipmi \
  --disable-intf-bmc \
  --disable-internal-md5
make -C lib -j"$(nproc)"
make -C src/plugins -j"$(nproc)"
make -C src -j"$(nproc)" ipmitool
install -D -m 755 src/ipmitool /out/ipmitool
strip /out/ipmitool
install -m 644 COPYING /out/COPYING
/out/ipmitool -V
