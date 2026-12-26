# Syndrom with everything a build needs: ghcr.io/aperturesyndicate/syndrom. It is made from the archive of a release,
# unpacked into ./syndrom: see .github/workflows/published.yml.
#   docker run --rm -v "$PWD:/src" ghcr.io/aperturesyndicate/syndrom synd test
FROM ubuntu:24.04
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates clang libc6-dev lld \
	&& rm -rf /var/lib/apt/lists/*
COPY syndrom /opt/syndrom
RUN ln -s /opt/syndrom/synd /usr/local/bin/synd
WORKDIR /src
CMD ["synd"]
