# QEMU for vm.sh. Nothing in here reaches an image.
FROM debian:trixie-slim
RUN apt-get update -q \
  && apt-get install -y -q --no-install-recommends \
    fdisk jq procps python3 qemu-efi-aarch64 qemu-system-arm xz-utils \
  && rm -rf /var/lib/apt/lists/*
CMD ["python3", "-m", "http.server", "--bind", "127.0.0.1", "--directory", "/out", "8000"]
