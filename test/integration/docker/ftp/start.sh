#!/bin/sh
# Container entrypoint (test image only): a new self-signed certificate per
# container, then vsftpd in the foreground.
set -e
openssl req -x509 -newkey rsa:2048 -nodes -days 30 \
  -subj "/CN=ftp-test.example.com" \
  -keyout /etc/vsftpd/key.pem -out /etc/vsftpd/cert.pem 2>/dev/null
sed "s/@MAX_PER_IP@/${MAX_PER_IP:-0}/" /etc/vsftpd/vsftpd.conf.in > /etc/vsftpd/vsftpd.conf
exec /usr/sbin/vsftpd /etc/vsftpd/vsftpd.conf
