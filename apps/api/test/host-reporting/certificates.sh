#!/bin/sh
# Called inside a unique private test directory. Nothing is installed into the host trust store.
set -eu
umask 077
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca-key.pem -out cert.pem -days 2 -subj /CN=LocalDatumTestCA -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' 2>/dev/null
openssl req -new -newkey rsa:2048 -nodes -keyout key.pem -out server.csr -subj /CN=localhost 2>/dev/null
printf 'subjectAltName=DNS:host.docker.internal,DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n' > cert.ext
openssl x509 -req -in server.csr -CA cert.pem -CAkey ca-key.pem -CAcreateserial -out leaf.pem -days 1 -extfile cert.ext
