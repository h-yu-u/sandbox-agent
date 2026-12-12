# Sourced by RUN steps that use the network. Normally it does nothing.
#
# When the build runs behind a TLS-intercepting proxy, pass its CA as a
# BuildKit secret:  docker build --secret id=build_ca,src=/path/ca.crt ...
# Then this switches apt to HTTPS (many such proxies refuse plain HTTP) and
# points apt, curl, npm and pip at that CA for this RUN step only.
# build_net_cleanup undoes the apt changes so nothing stays in the image.

BUILD_CA=/run/secrets/build_ca
build_net_cleanup() {
  rm -f /etc/apt/apt.conf.d/99build-ca
  if [ -f /etc/apt/sources.list.d/ubuntu.sources.orig ]; then
    mv /etc/apt/sources.list.d/ubuntu.sources.orig /etc/apt/sources.list.d/ubuntu.sources
  fi
}
if [ -s "$BUILD_CA" ]; then
  export SSL_CERT_FILE="$BUILD_CA" CURL_CA_BUNDLE="$BUILD_CA" NODE_EXTRA_CA_CERTS="$BUILD_CA" \
         PIP_CERT="$BUILD_CA" REQUESTS_CA_BUNDLE="$BUILD_CA" npm_config_cafile="$BUILD_CA"
  echo "Acquire::https::CaInfo \"$BUILD_CA\";" > /etc/apt/apt.conf.d/99build-ca
  if [ -f /etc/apt/sources.list.d/ubuntu.sources ] && [ ! -f /etc/apt/sources.list.d/ubuntu.sources.orig ]; then
    cp /etc/apt/sources.list.d/ubuntu.sources /etc/apt/sources.list.d/ubuntu.sources.orig
    sed -i 's|http://|https://|g' /etc/apt/sources.list.d/ubuntu.sources
  fi
fi
