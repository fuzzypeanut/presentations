FROM rust@sha256:c0a38f5662afdb298898da1d70b909af4bda4e0acff2dc52aea6360a9b9c6956 AS build
ENV CARGO_BUILD_JOBS=4
RUN apt-get update && apt-get install -y --no-install-recommends musl-tools=1.2.5-3.1~deb13u1 && rm -rf /var/lib/apt/lists/*
# Embed the locked runtime crate inventory in the stripped binary for Trivy.
RUN cargo install --locked cargo-auditable@0.7.8
WORKDIR /src/components/presentations
COPY Cargo.toml Cargo.lock ./
COPY backend backend
COPY migrations migrations
RUN target="$(uname -m)-unknown-linux-musl" && rustup target add "$target" && \
    CC=musl-gcc cargo auditable build --target "$target" --locked --release && \
    install -m 0555 "target/$target/release/fp-presentations" /fp-presentations

FROM build AS test
RUN target="$(uname -m)-unknown-linux-musl" && CC=musl-gcc cargo test --target "$target" --locked --release

FROM scratch
COPY LICENSE NOTICE /usr/share/licenses/fp-presentations/
COPY --from=build /fp-presentations /usr/local/bin/fp-presentations
USER 999:999
ENTRYPOINT ["/usr/local/bin/fp-presentations"]
