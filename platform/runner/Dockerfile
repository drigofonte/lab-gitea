# Image every pipeline job runs in. Rootless BuildKit plus the few tools the
# pipeline needs. No Docker, no Node: the pipeline uses plain shell steps.
ARG BUILDKIT_VERSION
FROM moby/buildkit:${BUILDKIT_VERSION}-rootless
USER root
RUN apk add --no-cache bash git curl jq yq tar coreutils
USER 1000:1000
ENV HOME=/home/user \
    BUILDKITD_FLAGS=--oci-worker-no-process-sandbox
ENTRYPOINT []
CMD ["sleep", "infinity"]
