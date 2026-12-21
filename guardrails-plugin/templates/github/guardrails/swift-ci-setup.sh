#!/usr/bin/env bash
# Seeded once by `guardrails init`; yours to edit from here.
#
# The macOS CI job's Swift toolchain: the Xcode your Swift stack is gated
# with, and each tool at its exact pin. `.github/workflows/guardrails.yml`
# runs this before `gate --mode=ci --stack=swift`.
#
# A hosted macOS image keeps each Xcode at `/Applications/Xcode_<version>.app`,
# and its default Xcode moves when the image does, so the version is chosen
# here by its path and handed to later steps as `DEVELOPER_DIR`. The image
# also carries some of the tools at whatever version it was built with. The
# gate fails on any version but the pin, so each tool already on PATH at its
# pin is left alone, and every other one is downloaded from its own release,
# checked against the checksum recorded here, and put first on PATH.
#
# THE PINS ARE WRITTEN TWICE: here, and under the stack's `tools` in
# `guardrails.config.json`, which is what the gate holds the machine to.
# Moving a pin means changing both, and this table's checksum with it
# (`shasum -a 256` of the release archive). A pin moved in one place only
# fails the gate on the pin check; it never passes on the wrong version.
# A tool your stack does not pin can be taken out of the table.
#
# Usage: swift-ci-setup.sh <directory to install into>
#   SWIFT_TOOLS_FORCE=1 installs every tool even when PATH has it at its pin.
set -euo pipefail

XCODE_VERSION='26.6'

# name | pin | version arguments | release archive | sha256 | directory of the
# binary inside the archive (`.` for its top)
tools='
swiftlint|0.65.1|version|https://github.com/realm/SwiftLint/releases/download/0.65.1/portable_swiftlint.zip|c1e429b0599cf1b516f369a2d9ec04eaf0e436f3c12b637df8851fa52ff694d0|.
swiftformat|0.64.7|--version|https://github.com/nicklockwood/SwiftFormat/releases/download/0.64.7/swiftformat.zip|e82e224325cbd3403fc7b68caf6c917926dc106de3af875fca4b87e3c4634038|.
ast-grep|0.51.3|--version|https://github.com/ast-grep/ast-grep/releases/download/0.51.3/app-aarch64-apple-darwin.zip|7954eab1e2803d1485f263377be7f359db6d3915312b5d773cd575eb009330b1|.
periphery|3.8.0|version|https://github.com/peripheryapp/periphery/releases/download/3.8.0/periphery-3.8.0.zip|07d4e286e31dd79164df39097e0b59f533c94badbe18158464a455ea88a166d7|.
xcodegen|2.49.0|--version|https://github.com/yonaskolb/XcodeGen/releases/download/2.49.0/xcodegen.zip|ae5598b33a19ad1e23e775d6648f97375c3529c970905f489358a21055b65e53|xcodegen/bin
xcbeautify|3.2.1|--version|https://github.com/cpisciotta/xcbeautify/releases/download/3.2.1/xcbeautify-3.2.1-arm64-apple-macosx.zip|ed32972e41bc3aa19588f8b0f4a0209ef70c663ad60bbf4ad84a2de73355d637|.
'

destination="${1:?usage: swift-ci-setup.sh <directory to install into>}"
mkdir -p "$destination"
destination="$(cd "$destination" && pwd)"

# The Xcode, by its versioned path. Later steps see it through GITHUB_ENV.
applications="${XCODE_APPLICATIONS:-/Applications}"
developer_dir="$applications/Xcode_${XCODE_VERSION}.app/Contents/Developer"
if [ ! -d "$developer_dir" ]; then
  echo "Xcode $XCODE_VERSION is not on this runner at $developer_dir. It has:" >&2
  ls -d "$applications"/Xcode*.app >&2 || true
  exit 1
fi
# Each version is read whole before it is matched: grep -q stops reading at
# its match, and xcodebuild aborts on the broken pipe if it is still writing.
xcode_version="$(DEVELOPER_DIR="$developer_dir" xcodebuild -version)"
if ! grep -Eq "^Xcode ${XCODE_VERSION//./\\.}(\$|[^0-9.])" <<<"$xcode_version"; then
  echo "$developer_dir does not report Xcode $XCODE_VERSION" >&2
  exit 1
fi
if [ -n "${GITHUB_ENV:-}" ]; then
  echo "DEVELOPER_DIR=$developer_dir" >>"$GITHUB_ENV"
fi
echo "Xcode $XCODE_VERSION: $developer_dir"

# Does the tool on PATH print exactly its pin as a whole word?
is_at_pin() {
  local name="$1" pin="$2" version_arguments="$3"
  command -v "$name" >/dev/null 2>&1 || return 1
  local reported
  # shellcheck disable=SC2086 # the arguments are one word or two, by design
  reported="$("$name" $version_arguments 2>&1)" || return 1
  grep -Eq "(^|[^0-9.])${pin//./\\.}([^0-9.]|\$)" <<<"$reported"
}

while IFS='|' read -r name pin version_arguments archive checksum inside; do
  [ -n "$name" ] || continue
  if [ "${SWIFT_TOOLS_FORCE:-}" != 1 ] && is_at_pin "$name" "$pin" "$version_arguments"; then
    echo "$name $pin: already on PATH"
    continue
  fi
  home="$destination/$name"
  rm -rf "$home"
  mkdir -p "$home"
  curl --fail --silent --show-error --location --output "$home/archive.zip" "$archive"
  found="$(shasum -a 256 "$home/archive.zip" | cut -d' ' -f1)"
  if [ "$found" != "$checksum" ]; then
    echo "$name $pin: the archive at $archive has checksum $found, not the recorded $checksum" >&2
    exit 1
  fi
  unzip -q "$home/archive.zip" -d "$home"
  rm "$home/archive.zip"
  bin="$home/$inside"
  # Later steps see it through GITHUB_PATH; the check below, through PATH.
  if [ -n "${GITHUB_PATH:-}" ]; then
    echo "$bin" >>"$GITHUB_PATH"
  fi
  PATH="$bin:$PATH"
  if ! is_at_pin "$name" "$pin" "$version_arguments"; then
    echo "$name: installed from $archive, and it does not report $pin" >&2
    exit 1
  fi
  echo "$name $pin: installed to $bin"
done <<<"$tools"
