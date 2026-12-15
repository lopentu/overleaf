# syntax=docker/dockerfile:1-labs
# ---------------------------------------------
# Overleaf Community Edition (overleaf/overleaf)
# ---------------------------------------------

ARG OVERLEAF_BASE_TAG=sharelatex/sharelatex-base:latest
FROM $OVERLEAF_BASE_TAG

WORKDIR /overleaf

# Add required source files for yarn install
# -------------------------------------------
COPY --parents libraries/*/package.json .yarn/patches/ services/*/package.json tools/migrations/ package.json yarn.lock .yarnrc.yml .pnp.register.mjs /overleaf/
COPY --parents services/web/vendor/pdfjs-dist-lope-actualtext-6e0c4dd.tgz tools/lope/verify_pdfjs_vendor.py tools/lope/pdfjs-vendor.json /overleaf/
RUN --network=none python3 -IB tools/lope/verify_pdfjs_vendor.py
COPY server-ce/genScript.js server-ce/services.js /overleaf/

# Pre-install yarn via corepack so it is available at runtime for all users
# -------------------------------------------------------------------------
# Corepack setup, shared between all the images.
ENV COREPACK_HOME=/opt/corepack
RUN corepack enable && corepack install -g yarn@4.18.0
ENV COREPACK_ENABLE_NETWORK=0

# Git dependencies may bootstrap with Yarn Classic concurrently. A relative
# cache path isolates each checkout and stays excluded from package archives.
ENV npm_config_cache_folder=node_modules/.cache/lope-yarn-v1

# Install yarn dependencies
# -------------------------
RUN --mount=type=cache,target=/root/.cache \
    --mount=type=cache,target=/root/.yarn/berry/cache,id=server-ce-yarn-cache \
    --mount=type=cache,target=/usr/local/share/.cache/yarn,id=server-ce-yarn-fallback-cache \
    --mount=type=tmpfs,target=/tmp node genScript install | bash

# Add the actual source files
# ---------------------------
COPY --parents libraries/ services/ tools/migrations/ /overleaf/
RUN --mount=type=cache,target=/root/.cache \
    --mount=type=cache,target=/root/.yarn/berry/cache,id=server-ce-yarn-cache \
    --mount=type=cache,target=/usr/local/share/.cache/yarn,id=server-ce-yarn-fallback-cache \
    --mount=type=cache,target=/overleaf/services/web/.cache,id=server-ce-webpack-cache \
    --mount=type=tmpfs,target=/tmp \
    node genScript compile | bash

# Re-resolve unused compiler injection after native and frontend builds.
# This image-only step preserves the normal developer lock and build graph.
RUN --network=none \
    --mount=type=bind,source=server-ce/runtime-dependencies.cjs,target=/run/overleaf-runtime-dependencies.cjs,readonly \
    OVERLEAF_FINAL_RUNTIME_BUILD=1 corepack yarn node /run/overleaf-runtime-dependencies.cjs --final-image-build

# Enable Yarn PnP resolution for all Node.js processes
# -----------------------------------------------------
ENV NODE_OPTIONS="--require /overleaf/.pnp.cjs --import /overleaf/.pnp.register.mjs"

# The image contains public code/dependencies, never runtime secrets or state.
# COPY parents and dependency installers can create root-only directories.
# Keep the complete runtime readable, immutable to non-root users, and tested.
RUN chmod -R a+rX,go-w /overleaf


# Copy runit service startup scripts to its location
# --------------------------------------------------
COPY --chmod=0755 server-ce/runit/ /etc/service/

# Copy runit global settings to its location
# ------------------------------------------
COPY --chmod=0644 server-ce/config/env.sh /etc/overleaf/env.sh

# Configure nginx
# ---------------
ADD server-ce/nginx/nginx.conf.template /etc/nginx/templates/nginx.conf.template
ADD server-ce/nginx/overleaf.conf.template /etc/nginx/templates/overleaf.conf.template
ADD server-ce/nginx/overleaf-embedded-clsi.conf /etc/nginx/templates/overleaf-embedded-clsi.conf
ADD server-ce/nginx/clsi-nginx.conf /etc/nginx/templates/clsi-nginx.conf
COPY server-ce/nginx/prepare-filestore-socket.cjs /usr/local/lib/overleaf/prepare-filestore-socket.cjs


# Configure log rotation
# ----------------------
ADD server-ce/logrotate/overleaf /etc/logrotate.d/overleaf
RUN chmod 644 /etc/logrotate.d/overleaf

# Configure cron tasks
# ----------------------
ADD server-ce/cron /overleaf/cron
ADD server-ce/config/crontab-history /etc/cron.d/crontab-history
RUN chmod 600 /etc/cron.d/crontab-history
ADD server-ce/config/crontab-deletion /etc/cron.d/crontab-deletion
RUN chmod 600 /etc/cron.d/crontab-deletion

# Copy Phusion Image startup and shutdown scripts to their locations
# ------------------------------------------------------------------
COPY server-ce/init_scripts/ /etc/my_init.d/
COPY server-ce/init_preshutdown_scripts/ /etc/my_init.pre_shutdown.d/

# Pinned Phusion init reports successful normal SIGTERM only after all
# required Overleaf flush hooks and process shutdown complete.
RUN --network=none \
    --mount=type=bind,source=server-ce/qualify-my-init-shutdown.py,target=/run/qualify-my-init-shutdown.py,readonly \
    --mount=type=bind,source=server-ce/test_my_init_shutdown.py,target=/run/test_my_init_shutdown.py,readonly \
    /usr/bin/python3 -EsB /run/test_my_init_shutdown.py \
    && /usr/bin/python3 -EsB /run/qualify-my-init-shutdown.py

# Copy app settings files
# -----------------------
COPY --chmod=0644 server-ce/config/settings.js /etc/overleaf/settings.js

# Copy history-v1 files
# -----------------------
COPY --chmod=0644 server-ce/config/production.json /overleaf/services/history-v1/config/production.json
COPY --chmod=0644 server-ce/config/custom-environment-variables.json /overleaf/services/history-v1/config/custom-environment-variables.json

# Copy grunt thin wrapper
# -----------------------
ADD server-ce/bin/grunt /usr/local/bin/grunt
RUN chmod +x /usr/local/bin/grunt

# Copy history helper scripts
# ---------------------------
ADD server-ce/bin/flush-history-queues /overleaf/bin/flush-history-queues
RUN chmod +x /overleaf/bin/flush-history-queues
ADD server-ce/bin/force-history-resyncs /overleaf/bin/force-history-resyncs
RUN chmod +x /overleaf/bin/force-history-resyncs

# Copy Latexmkrc
# -----------------------
COPY --chmod=0644 server-ce/config/latexmkrc /usr/local/share/latexmk/LatexMk

# File that controls open|closed status of the site
# -------------------------------------------------
ENV SITE_MAINTENANCE_FILE="/etc/overleaf/site_status"
# COPY --chmod can also set the mode of a destination directory it creates.
RUN chmod 0755 /etc/overleaf /usr/local/share/latexmk \
    && touch "$SITE_MAINTENANCE_FILE"

# Set Environment Variables
# --------------------------------
ENV OVERLEAF_CONFIG=/etc/overleaf/settings.js

ENV WEB_API_USER="overleaf"
ENV ADMIN_PRIVILEGE_AVAILABLE="true"

ENV OVERLEAF_APP_NAME="Overleaf Community Edition"

ENV OPTIMISE_PDF="true"

ENV REQ_VALIDATION_MODE=enforce-log

# Phusion Image timeouts before sending SIGKILL to processes
# ----------------------------------------------------------
ENV KILL_PROCESS_TIMEOUT=55
ENV KILL_ALL_PROCESSES_TIMEOUT=55
ENV GRACEFUL_SHUTDOWN_DELAY_SECONDS=1

ENV NODE_ENV="production"
ENV LOG_LEVEL="info"

ENV GIT_BRIDGE_HOST=git-bridge
ENV GIT_BRIDGE_PORT=8000
ENV GIT_BRIDGE_REPOSTORE_MAX_FILE_SIZE=52428800
# Remove reviewed build-only headers/C++ development tools and global npm only
# after compilation. The guarded helper is a temporary read-only context mount.
RUN --network=none \
    --mount=type=bind,source=server-ce/runtime-cleanup.cjs,target=/run/overleaf-runtime-cleanup.cjs,readonly \
    OVERLEAF_FINAL_RUNTIME_BUILD=1 /usr/bin/node /run/overleaf-runtime-cleanup.cjs --final-image-build

# Verify the final configuration with the account used by the services.
RUN --network=none runuser -u www-data -- /bin/sh -ec '\
    test -r /etc/overleaf/env.sh; \
    test -r /usr/local/share/latexmk/LatexMk; \
    test -x /etc/service/web-overleaf; \
    cd /overleaf/services/history-v1; \
    test -r config/production.json; \
    test -r config/custom-environment-variables.json; \
    node -e "require(\"config\")"; \
    cd /overleaf/services/web; \
    node -e "require(\"@overleaf/settings\"); require(\"bcrypt\")"'

EXPOSE 80

ENTRYPOINT ["/sbin/my_init"]
