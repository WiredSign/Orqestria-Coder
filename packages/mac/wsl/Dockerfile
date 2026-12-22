# The Windows app's own WSL distribution (Windows design, section 4): pinned Debian 13 with Node 24,
# Git, Bash and Chromium. The app adds its non-root user, /etc/wsl.conf and the runtime after import.
# No Nix and no project stack: the app leaves an empty /nix of that user, and the runtime installs
# Nix there only at the first project need the image's own tools cannot meet.
ARG DEBIAN_DIGEST=sha256:62bd423aeee912639ca8ee681c2b762cb3e25137e0a92b20be455898a9f034ad
FROM debian:trixie-slim@${DEBIAN_DIGEST}

ARG NODE_VERSION=24.22.1
ARG NODE_SHA256_X64=6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6
ARG NODE_SHA256_ARM64=dbabf7a1cbf947e6059ffad2c27b80041db97dea1e553b62afdee7f13fca336e
ARG TARGETARCH

RUN set -eu; \
    apt-get update; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bash ca-certificates curl git openssh-client tar gzip xz-utils passwd chromium fonts-liberation \
      xvfb xdotool x11-apps; \
    case "$TARGETARCH" in \
      amd64) arch=x64; sum="$NODE_SHA256_X64" ;; \
      arm64) arch=arm64; sum="$NODE_SHA256_ARM64" ;; \
      *) echo "unsupported arch $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    file="node-v${NODE_VERSION}-linux-${arch}.tar.xz"; \
    curl -fsSLo "/tmp/$file" "https://nodejs.org/dist/v${NODE_VERSION}/$file"; \
    echo "$sum  /tmp/$file" | sha256sum -c -; \
    tar -xJf "/tmp/$file" -C /usr/local --strip-components=1 --exclude='*/include' --exclude='*/share/doc'; \
    ln -sf /usr/local/bin/node /usr/bin/node; \
    rm -f "/tmp/$file"; \
    apt-get clean; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/*; \
    node --version
