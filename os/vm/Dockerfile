# QEMU for vm.sh. Nothing in here reaches an image.
FROM debian:trixie-slim
RUN apt-get update -q \
  && apt-get install -y -q --no-install-recommends \
    dnsmasq-base dosfstools exfatprogs fdisk jq mtools openssl procps python3 qemu-efi-aarch64 qemu-system-arm xz-utils \
  && rm -rf /var/lib/apt/lists/*
CMD ["/src/serve.sh"]
