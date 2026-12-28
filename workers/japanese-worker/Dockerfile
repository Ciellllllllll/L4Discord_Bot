# syntax=docker/dockerfile:1
FROM golang:1.26-bookworm AS build

WORKDIR /worker
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod \
  go mod download
COPY . .

ARG TARGETOS
ARG TARGETARCH
RUN --mount=type=cache,target=/go/pkg/mod \
  --mount=type=cache,target=/root/.cache/go-build \
  CGO_ENABLED=0 GOOS="${TARGETOS:-linux}" GOARCH="${TARGETARCH:-amd64}" \
  go build -trimpath -ldflags='-s -w' -o /out/japanese-worker .

FROM gcr.io/distroless/static-debian12:nonroot

COPY --from=build /out/japanese-worker /japanese-worker
ENV JAPANESE_WORKER_ADDR=0.0.0.0:8787
ENV JAPANESE_WORKER_ALLOW_NON_LOOPBACK=1
ENV GOMEMLIMIT=580MiB
EXPOSE 8787
ENTRYPOINT ["/japanese-worker"]
