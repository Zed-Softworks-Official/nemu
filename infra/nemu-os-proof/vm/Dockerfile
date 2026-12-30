# QEMU for vm.sh. Nothing in here reaches an image.
FROM debian:trixie-slim
RUN apt-get update -q \
  && apt-get install -y -q --no-install-recommends \
    qemu-system-arm qemu-utils qemu-efi-aarch64 ipxe-qemu mtools fdisk jq procps xz-utils \
  && rm -rf /var/lib/apt/lists/*
