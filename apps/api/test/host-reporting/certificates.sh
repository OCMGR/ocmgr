#!/bin/sh
# Called inside a unique private test directory. Nothing is installed into the host trust store.
set -eu
umask 077
# Use a config instead of req -addext (absent on older LibreSSL).
cat > ca.cnf <<'CONFIG'
[req]
distinguished_name=dn
x509_extensions=ca
[dn]
CN=LocalDatumTestCA
[ca]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
CONFIG
openssl req -config ca.cnf -x509 -newkey rsa:2048 -nodes -keyout ca-key.pem -out cert.pem -days 2 -subj /CN=LocalDatumTestCA
# Only the public CA is mounted into Outpost, which can run as a different uid.
chmod 644 cert.pem
openssl req -new -newkey rsa:2048 -nodes -keyout key.pem -out server.csr -subj /CN=localhost
printf 'subjectAltName=DNS:host.docker.internal,DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n' > cert.ext
openssl x509 -req -in server.csr -CA cert.pem -CAkey ca-key.pem -CAcreateserial -out leaf.pem -days 1 -extfile cert.ext
