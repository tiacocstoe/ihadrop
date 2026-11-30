# Local test server for the FTP/FTPS transport: vsftpd with explicit TLS
# (self-signed certificate made at container start, so every container has a
# new one), TLS session reuse required on data connections, passive ports
# 21100-21110. User "test" (password "testpass") is chrooted to /home/test;
# the FTP path /www is /home/test/www. vsftpd (3.0.5) has no MLST, so stat
# goes through LIST; it announces UTF8. MAX_PER_IP limits connections per
# address (0 = no limit).
FROM alpine:3.22

RUN apk add --no-cache vsftpd openssl tini \
 && adduser -D -s /bin/sh test \
 && echo 'test:testpass' | chpasswd \
 && mkdir -p /home/test/www /etc/vsftpd \
 && chown -R test:test /home/test

COPY vsftpd.conf /etc/vsftpd/vsftpd.conf.in
COPY start.sh /start.sh
RUN chmod 755 /start.sh

EXPOSE 21 21100-21110
# vsftpd as PID 1 exits after its first sessions end; tini reaps for it.
CMD ["/sbin/tini", "--", "/start.sh"]
