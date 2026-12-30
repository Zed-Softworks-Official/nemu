# QEMU for vm.sh. Nothing in here reaches an image.
FROM debian:trixie-slim
RUN apt-get update -q \
  && apt-get install -y -q --no-install-recommends \
    qemu-system-arm qemu-utils qemu-efi-aarch64 ipxe-qemu mtools fdisk jq procps xz-utils dnsmasq-base \
  && rm -rf /var/lib/apt/lists/*
# The guest resolves names through the container, which knows no Convex. A Home on
# the Canary channel registers with the address in the installed Release, whatever
# its .env says, so the settings in first-start.env can't keep it out.
CMD ["bash", "-euc", "echo nameserver 127.0.0.1 >/etc/resolv.conf; \
  exec dnsmasq --keep-in-foreground --user=root --no-resolv --no-hosts --listen-address=127.0.0.1 --bind-interfaces \
    --server=127.0.0.11 --address=/convex.site/ --address=/convex.cloud/"]
