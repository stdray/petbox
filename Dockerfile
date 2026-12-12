# syntax=docker/dockerfile:1.7
# Pinned to the exact SDK in global.json, not the floating `10.0` tag: that tag shipped
# 10.0.201 while CI installed 10.0.202 and a dev box ran 10.0.301 — three SDKs on one commit,
# and `dotnet format` disagrees across feature bands, so the format gate's verdict depended on
# where it ran. Bump this and global.json together.
#
# --platform=$BUILDPLATFORM: this stage always runs on the BUILDER's architecture, natively,
# whoever the target is — only the final stage is picked by TARGETPLATFORM. Without it an arm64
# host emulates the whole SDK stage (Rosetta/QEMU) just to produce bytes it could compile natively.
FROM --platform=$BUILDPLATFORM mcr.microsoft.com/dotnet/sdk:10.0.103 AS build
# The RID follows the TARGET architecture instead of being pinned to linux-x64. Both base images
# are multi-arch (amd64/arm/v7/arm64), so on an arm64 host an unpinned `docker build` used to pick
# the arm64 bases while `-r linux-x64` dropped an x64 ELF inside them: the container died at start
# with "exec format error", invisible until it ran because the build itself was green. `amd64` maps
# to the RID this file always produced, so the prod/x64 path stays byte-for-byte unchanged.
#
# NO DEFAULT ON THIS ARG, deliberately: `ARG TARGETARCH=amd64` makes BuildKit use the default and
# DISCARD the automatic target value, so an arm64 build would cache-hit and republish an x64 image
# (measured: with the default, `--platform linux/arm64` still expanded to TARGETARCH=amd64). The
# fallback for a builder that never defines it lives in `${TARGETARCH:-amd64}` on the RUN lines.
ARG TARGETARCH
RUN apt-get update \
	&& apt-get install -y --no-install-recommends curl unzip \
	&& rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://bun.sh/install | bash
ENV PATH="/root/.bun/bin:$PATH"

WORKDIR /src
# BannedSymbols.txt rides with the build props that reference it (AdditionalFiles). Leave it out and
# the image build dies at CSC with "Source file '/src/BannedSymbols.txt' could not be found" — while
# every local gate stays green, because they build the whole tree and this COPY is a curated subset.
COPY global.json Directory.Build.props Directory.Packages.props Directory.Build.targets BannedSymbols.txt ./
COPY src/PetBox.Core/PetBox.Core.csproj ./src/PetBox.Core/
COPY src/PetBox.Config/PetBox.Config.csproj ./src/PetBox.Config/
COPY src/PetBox.Log.Core/PetBox.Log.Core.csproj ./src/PetBox.Log.Core/
COPY src/PetBox.Data/PetBox.Data.csproj ./src/PetBox.Data/
COPY src/PetBox.Dashboard/PetBox.Dashboard.csproj ./src/PetBox.Dashboard/
COPY src/PetBox.Tasks.Engine/PetBox.Tasks.Engine.csproj ./src/PetBox.Tasks.Engine/
COPY src/PetBox.Tasks/PetBox.Tasks.csproj ./src/PetBox.Tasks/
COPY src/PetBox.Memory/PetBox.Memory.csproj ./src/PetBox.Memory/
COPY src/PetBox.Sessions/PetBox.Sessions.csproj ./src/PetBox.Sessions/
COPY src/PetBox.Deploy/PetBox.Deploy.csproj ./src/PetBox.Deploy/
COPY src/PetBox.LlmRouter.Contract/PetBox.LlmRouter.Contract.csproj ./src/PetBox.LlmRouter.Contract/
COPY src/PetBox.LlmRouter/PetBox.LlmRouter.csproj ./src/PetBox.LlmRouter/
COPY src/PetBox.Web/PetBox.Web.csproj ./src/PetBox.Web/
COPY src/PetBox.Web/package.json src/PetBox.Web/bun.lock ./src/PetBox.Web/
# src/common holds cross-language canonical data (default-agents.json), which PetBox.Core.csproj
# <EmbeddedResource>s from OUTSIDE its own directory. Same trap as BannedSymbols.txt above: leave it
# out and only the image build dies (at CSC, "could not be found"), while every local gate stays
# green because they build the whole tree.
COPY src/common/ ./src/common/
# TARGETARCH -> dotnet RID. Repeated in the publish step below because a Dockerfile ARG cannot be
# computed from another ARG; an unknown architecture must FAIL the build, never quietly publish for
# a RID nobody asked for.
#
# NB: this mapping decides what gets COMPILED, nothing else. Vendored native assets are a separate
# axis and are NOT architecture-checked here — an arm64 image is only as good as the binaries it
# ships. sqlean's `regexp` extension is vendored per RID (win-x64/linux-x64/linux-arm64/osx-arm64),
# and a wrong-arch ELF only fails at the FIRST LogDb connection, which a green /health hides — that
# is exactly why the `arm64` tag's CI job runs SqleanRegexpProbeTests natively BEFORE pushing an
# arm64 image (`.github/workflows/ci.yml`, job `publish-arm64`). musl is not supported: sqlean
# publishes glibc assets only.
RUN case "${TARGETARCH:-amd64}" in \
		amd64) RID=linux-x64 ;; \
		arm64) RID=linux-arm64 ;; \
		*) echo "unsupported TARGETARCH=${TARGETARCH:-amd64}: this image builds for amd64 and arm64 only" >&2; exit 1 ;; \
	esac \
	&& dotnet restore src/PetBox.Web/PetBox.Web.csproj -r "$RID"

COPY src/PetBox.Core/ ./src/PetBox.Core/
COPY src/PetBox.Config/ ./src/PetBox.Config/
COPY src/PetBox.Log.Core/ ./src/PetBox.Log.Core/
COPY src/PetBox.Data/ ./src/PetBox.Data/
COPY src/PetBox.Dashboard/ ./src/PetBox.Dashboard/
COPY src/PetBox.Tasks.Engine/ ./src/PetBox.Tasks.Engine/
COPY src/PetBox.Tasks/ ./src/PetBox.Tasks/
COPY src/PetBox.Memory/ ./src/PetBox.Memory/
COPY src/PetBox.Sessions/ ./src/PetBox.Sessions/
COPY src/PetBox.Deploy/ ./src/PetBox.Deploy/
COPY src/PetBox.LlmRouter.Contract/ ./src/PetBox.LlmRouter.Contract/
COPY src/PetBox.LlmRouter/ ./src/PetBox.LlmRouter/
COPY src/PetBox.Web/ ./src/PetBox.Web/
RUN case "${TARGETARCH:-amd64}" in \
		amd64) RID=linux-x64 ;; \
		arm64) RID=linux-arm64 ;; \
		*) echo "unsupported TARGETARCH=${TARGETARCH:-amd64}: this image builds for amd64 and arm64 only" >&2; exit 1 ;; \
	esac \
	&& dotnet publish src/PetBox.Web/PetBox.Web.csproj \
		-c Release \
		-r "$RID" \
		--self-contained \
		--no-restore \
		-o /app/publish

RUN mkdir -p /app/publish/data

FROM mcr.microsoft.com/dotnet/nightly/runtime-deps:10.0-noble-chiseled AS final
ARG APP_VERSION
ARG GIT_SHORT_SHA
ARG GIT_COMMIT_DATE
ENV APP_VERSION=$APP_VERSION
ENV GIT_SHORT_SHA=$GIT_SHORT_SHA
ENV GIT_COMMIT_DATE=$GIT_COMMIT_DATE
ENV ASPNETCORE_URLS=http://+:8080
# Persist ASP.NET DataProtection keys on the mounted data volume so cookies and
# antiforgery tokens survive container restarts. The keys dir sits alongside the
# SQLite file under /app/data (chowned to app:app via the COPY --chown below).
# Locally or in tests — env unset → default in-memory keyring kicks in, no file I/O.
ENV DataProtection__KeysDirectory=/app/data/keys
WORKDIR /app
COPY --from=build --chown=app:app /app/publish .
# `data/` holds the SQLite file (Workspaces, Projects, Services, ApiKeys, etc.) +
# DataProtection keys + per-project Log/Config/Data DB files. In prod mount a host
# volume here: `docker run ... -v /opt/petbox/data:/app/data ...` so state survives
# container restarts.
VOLUME ["/app/data"]
EXPOSE 8080
# `docker ps` STATUS is not proof of liveness here: a hung/thrashing process keeps its PID
# and its container id (a restart does NOT get a new container id), so `Up` alone has already
# been seen with an empty `docker top` and, separately, with a process that stayed "Up" for
# hours while its own request/log throughput had collapsed to near zero. This image is
# self-contained chiseled with no shell, no curl/wget, no `dotnet` CLI — `./PetBox.Web
# --healthcheck` (see Program.cs) is the only executable HEALTHCHECK CMD can call. interval
# 30s / timeout 5s / retries 3 -> ~90-125s from first bad probe to `unhealthy`, deliberately
# tight: the failure mode this guards is a process that stays running but degraded for HOURS,
# so a lenient healthcheck would just watch it happen. start-period 20s covers Kestrel bind +
# first-request JIT/warmup, well under the app's own startup path.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
	CMD ["./PetBox.Web", "--healthcheck"]
ENTRYPOINT ["./PetBox.Web"]
