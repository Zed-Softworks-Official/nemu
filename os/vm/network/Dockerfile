# The access points of network-test.sh. Nothing in here reaches an image.
FROM alpine:3.22
# A test helper, so it takes what Alpine has.
# hadolint ignore=DL3018
RUN apk add --no-cache bash dnsmasq hostapd iproute2 iw
COPY access-points.sh /
CMD ["bash", "/access-points.sh"]
