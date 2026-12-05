#!/usr/bin/env bash
set -euo pipefail

root=/opt/r3-arm64-build
python=/opt/r3-runtime/bin/python
test "$(uname -m)" = aarch64
mkdir "$root"
cd "$root"

# These are the same SCIP 10.0.0 ARM library and PySCIPOpt 6.0.0 source
# used by the upstream Linux wheel recipe.
curl --fail --silent --show-error --location --retry 2 --max-time 120 \
  https://github.com/scipopt/scipoptsuite-deploy/releases/download/v0.10.0/libscip-linux-arm.zip \
  --output scip.zip
curl --fail --silent --show-error --location --retry 2 --max-time 120 \
  https://files.pythonhosted.org/packages/c9/65/a34970ed5d1e7f9f547963ede9f802d97cdec36baa0d7a4ed5d8c2a646ff/pyscipopt-6.0.0.tar.gz \
  --output pyscipopt-6.0.0.tar.gz
printf '%s\n' \
  'f75773f67e065121424ccaf73b3bb1e66fe0911338664648d1d7599073dae6b6  scip.zip' \
  '93cfb230b60a69046fc175e9760546665004be8a8ed1507769df243af838426b  pyscipopt-6.0.0.tar.gz' \
  | sha256sum --check

unzip -q scip.zip
tar -xzf pyscipopt-6.0.0.tar.gz
uv venv --python "$python" builder
uv pip sync --require-hashes --only-binary :all: --python builder/bin/python /locks/arm64-wheel-build.lock
SCIPOPTDIR="$root/scip_install" LD_LIBRARY_PATH="$root/scip_install/lib" RELEASE=true \
  uv build --no-build-isolation --offline --python "$root/builder/bin/python" --wheel \
  --out-dir "$root/unrepaired" "$root/pyscipopt-6.0.0"
LD_LIBRARY_PATH="$root/scip_install/lib" builder/bin/auditwheel repair \
  --plat manylinux_2_36_aarch64 --wheel-dir "$root/wheels" "$root"/unrepaired/*.whl

# The source archives and build environment are pinned above. Record the
# resulting wheel digest and keep the existing hash checks for NumPy.
shopt -s nullglob
wheels=("$root"/wheels/pyscipopt-6.0.0-cp311-cp311-*_aarch64.whl)
test "${#wheels[@]}" = 1
wheel="${wheels[0]}"
digest="$(sha256sum "$wheel" | cut -d' ' -f1)"
awk '/^[[:alnum:]_.-]+==/ { omit = /^pyscipopt==/ } !omit' /locks/requirements.lock > "$root/requirements.lock"
printf 'pyscipopt @ file://%s --hash=sha256:%s\n' "$wheel" "$digest" >> "$root/requirements.lock"
uv pip sync --require-hashes --only-binary :all: --python "$python" "$root/requirements.lock"
printf '%s  %s\n' "$digest" "${wheel##*/}" > /opt/r3-runtime/pyscipopt-wheel.sha256
rm -rf "$root"
