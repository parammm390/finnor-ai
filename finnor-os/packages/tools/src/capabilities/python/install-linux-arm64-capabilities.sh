#!/usr/bin/env bash
set -euo pipefail

python="$1"
requirements="$2"
build_requirements="$3"
test "$(uname -m)" = aarch64
test "$(uname -s)" = Linux

build_dir="$(mktemp -d)"
trap 'rm -rf -- "$build_dir"' EXIT

# The 0.17.0 sdist contains C generated against a newer NumPy C API.
# Regenerate each extension from its release-tag Cython source.
commit=f0fc2e7d39d20e1a9d9201233fb7945e88cab0cc
curl --fail --silent --show-error --location --retry 2 --max-time 120 \
  "https://codeload.github.com/py-why/EconML/tar.gz/$commit" --output "$build_dir/upstream.tar.gz"
curl --fail --silent --show-error --location --retry 2 --max-time 120 \
  https://files.pythonhosted.org/packages/2e/43/fa3f0bd1f0ee613f81f4442bab98dc39f486a28865d300b35124506c1ed7/econml-0.17.0.tar.gz \
  --output "$build_dir/econml-0.17.0.tar.gz"
(
  cd "$build_dir"
  printf '%s\n' \
    '83dd45891854fc87e7349faa0af9498312ed068fa304d0c7568f04032a3be5e8  upstream.tar.gz' \
    'b637b6166d290203775954c3af58c45a728a932315df3c334a625ab94e6e0b30  econml-0.17.0.tar.gz' \
    | sha256sum --check
  tar -xzf upstream.tar.gz
  tar -xzf econml-0.17.0.tar.gz
)

uv venv --python "$python" "$build_dir/builder"
uv pip sync --require-hashes --only-binary :all: --python "$build_dir/builder/bin/python" "$build_requirements"

source_dir="$build_dir/EconML-$commit"
package_dir="$build_dir/econml-0.17.0"
(
  cd "$package_dir"
  shopt -s nullglob globstar
  extensions=(econml/**/*.c)
  test "${#extensions[@]}" -gt 0
  for c_file in "${extensions[@]}"; do
    module="${c_file%.c}"
    "$build_dir/builder/bin/cython" -3 --module-name "${module//\//.}" -I "$source_dir" \
      -o "$c_file" "$source_dir/$module.pyx"
  done
)
uv build --offline --no-build-isolation --python "$build_dir/builder/bin/python" --wheel \
  --out-dir "$build_dir/wheels" "$package_dir"

shopt -s nullglob
wheels=("$build_dir"/wheels/econml-0.17.0-cp311-cp311-linux_aarch64.whl)
test "${#wheels[@]}" = 1
wheel="${wheels[0]}"
digest="$(sha256sum "$wheel" | cut -d' ' -f1)"
awk '/^[[:alnum:]_.-]+==/ { omit = /^econml==/ } !omit' "$requirements" > "$build_dir/requirements.lock"
printf 'econml @ file://%s --hash=sha256:%s\n' "$wheel" "$digest" >> "$build_dir/requirements.lock"
"$python" -m pip install --no-cache-dir --require-hashes --extra-index-url https://download.pytorch.org/whl/cpu \
  -r "$build_dir/requirements.lock"
