#!/usr/bin/env bash
# Runs the Log module's test subset (the PetBox.Tests.Kql namespace) on linux-arm64, in a container
# under emulation, from any host. This is where the ARM binary of the vendored sqlean `regexp` extension
# actually gets LOADED and EXECUTED (SqleanRegexpProbeTests runs `regexp_like` over SQLite), so it is the
# one check that an arm64 image works — the host gate cannot see it, and a wrong-architecture binary only
# fails on the FIRST LogDb connection at runtime (a green /health hides it).
#
# This is NOT the merge gate. The gate is `./build.ps1 -Target Test` on the host (see AGENTS.md); this
# script is the extra, slow, platform-specific run.
#
# Under QEMU expect 20–40 minutes. Build artifacts go to a gitignored cache dir so a second run is
# incremental, and nothing is written into the tree's own bin/obj (a Windows-built obj/ inside the
# container is meaningless).
#
# Usage:   scripts/test-linux-arm64.sh
# Env:     FILTER   VSTest filter expression      (default: the PetBox.Tests.Kql namespace)
#          IMAGE    SDK container image           (default: mcr.microsoft.com/dotnet/sdk:10.0.103)
#          PLATFORM container platform            (default: linux/arm64)
#          LOG      log file                      (default: .tmp/linux-arm64.log)
# Exits with the `dotnet test` exit code (0 = green), 1 for an unusable docker setup.
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$REPO_ROOT"

IMAGE=${IMAGE:-mcr.microsoft.com/dotnet/sdk:10.0.103}
PLATFORM=${PLATFORM:-linux/arm64}
LOG=${LOG:-.tmp/linux-arm64.log}
ARTIFACTS_DIR=${ARTIFACTS_DIR:-.tmp/linux-arm64-artifacts}
LOG_DIR=$(dirname "$LOG")

# Git Bash/MSYS rewrites every argument that LOOKS like a POSIX path: `--entrypoint /bin/sh` arrives at
# docker as `C:/Program Files/Git/usr/bin/sh`, and `-w /src` would arrive as `C:\src`. Container paths
# must reach docker verbatim, so the rewrite is off; HOST paths are converted explicitly by host_path(),
# which is what that helper exists for.
export MSYS_NO_PATHCONV=1
export MSYS2_ARG_CONV_EXCL='*'

fail() {
	printf 'test-linux-arm64: %s\n' "$*" >&2
	exit 1
}

command -v docker >/dev/null 2>&1 \
	|| fail "docker is not on PATH. Install Docker (Desktop) to run the arm64 subset; without it the host gate (./build.ps1 -Target Test) is still the merge gate, you just lose the arm64 load check."

docker info >/dev/null 2>&1 \
	|| fail "the docker daemon is not reachable. Start Docker Desktop (or the docker service) and re-run."

mkdir -p "$LOG_DIR" "$ARTIFACTS_DIR" "$HOME/.nuget/packages"

# PetBox.Tests.Kql is the Log module's SQL surface (the KQL translator, its SQLite/DuckDB substrate and
# SqleanRegexpProbeTests, which EXECUTES regexp_like — 1059 tests, ~16 s on an x64 host). Deliberately NOT
# `FullyQualifiedName~Log`: that also matches ~700 Tasks/Mcp/Web tests whose xunit fixtures drive a live MCP
# server, and under QEMU their 60 s handshake budget expires before the handshake finishes — measured, the
# failure is the emulator, not the code. No `PetBox.Tests.Log` namespace exists.
FILTER=${FILTER:-FullyQualifiedName~PetBox.Tests.Kql}

# Git Bash/MSYS would hand docker a POSIX path that a Windows docker CLI cannot mount; everywhere else
# cygpath does not exist and the path is already right.
host_path() {
	if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s' "$1"; fi
}

# Fetch the image BEFORE probing. A cold machine has no image yet, and a probe that doubles as the pull
# merges docker's progress output into the value it then compares — on a first run the guard below fired
# with "emulation is not actually active" over an image that was merely still downloading. Pull is its own
# step, its own failure, and its own message.
echo "test-linux-arm64: pulling $IMAGE for $PLATFORM (silent unless it fails — a cold pull is ~1 GB)..."
pull_err="$LOG_DIR/linux-arm64-pull.err"
if ! docker pull --platform "$PLATFORM" "$IMAGE" >/dev/null 2>"$pull_err"; then
	fail "cannot pull $IMAGE for $PLATFORM:
$(cat "$pull_err")
That is a registry/daemon problem, not emulation: check the docker daemon, network access and 'docker login'. If the text above says the platform or manifest is unavailable, the tag has no $PLATFORM image."
fi

echo "test-linux-arm64: probing $PLATFORM emulation (image is local now, so anything on stderr is real)..."
# stderr goes to a file, NOT into $probe: the guard compares $probe against aarch64, and any docker warning
# mixed into it would read as "wrong architecture". The file is printed only when the guard trips, so no
# diagnostic is lost.
probe_err="$LOG_DIR/linux-arm64-probe.err"
probe_status=0
probe=$(docker run --rm --platform "$PLATFORM" --entrypoint /bin/sh "$IMAGE" -c 'uname -m' 2>"$probe_err") \
	|| probe_status=$?
if [ "$probe_status" -ne 0 ]; then
	fail "cannot start a $PLATFORM container (exit $probe_status):
$(cat "$probe_err")
arm64 emulation is missing: Docker Desktop bundles QEMU (Settings -> General); on a Linux host install qemu-user-static and its binfmt handler (docker run --privileged --rm tonistiigi/binfmt --install arm64)."
fi
if [ "$probe" != "aarch64" ] && [ "$probe" != "arm64" ]; then
	if [ -s "$probe_err" ]; then
		fail "container reports '$probe' for $PLATFORM, not aarch64 — emulation is not actually active, so a green run here would mean nothing. docker said on stderr:
$(cat "$probe_err")"
	fi
	fail "container reports '$probe' for $PLATFORM, not aarch64 — emulation is not actually active, so a green run here would mean nothing."
fi

echo "test-linux-arm64: running 'dotnet test' under $PLATFORM (under emulation; log: $LOG)"
echo "test-linux-arm64: filter: $FILTER"

# --artifacts-path points INSIDE the mounted tree, not at a separate /artifacts volume: several tests locate
# the repo root by walking up from their own bin directory (RepoRoot() looks for src/PetBox.Web), and a
# bin under a bare /artifacts makes them fail with DirectoryNotFoundException — 141 spurious failures,
# measured. It is still not the tree's own bin/obj: .tmp/ is gitignored, and a Windows-built obj/ would be
# meaningless inside the container.
docker run --rm \
	--platform "$PLATFORM" \
	-v "$(host_path "$REPO_ROOT"):/src" \
	-v "$(host_path "$HOME/.nuget/packages"):/root/.nuget/packages" \
	-w /src \
	-e DOTNET_CLI_TELEMETRY_OPTOUT=1 \
	-e DOTNET_NOLOGO=1 \
	"$IMAGE" \
	dotnet test tests/PetBox.Tests/PetBox.Tests.csproj \
	--artifacts-path "/src/$ARTIFACTS_DIR" \
	--filter "$FILTER" \
	2>&1 | tee "$LOG"
# Not $?: after a pipeline $? is tee's status, never dotnet's — PIPESTATUS[0] is the producer. Under
# `set -e` + `pipefail` a RED run never reaches this line: the failing pipeline already exited the script
# with dotnet's status, which is the intended path and is why the message below only ever reports green.
# The explicit exit still stays, so the script's status does not depend on the last echo succeeding.
status=${PIPESTATUS[0]}

echo "test-linux-arm64: dotnet test exited $status; full log at $LOG"
exit "$status"
