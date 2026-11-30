# Local test server for `ihadrop audit`: sshd (key-only login for user "test") plus PHP 7.3.
# Fallback when php:7.3-cli-alpine cannot be pulled: FROM alpine:3.22, replace the PHP part with
# `apk add --no-cache php83` and `ln -s /usr/bin/php83 /usr/local/bin/php` (then PHP 7
# compatibility is only covered by the syntax rules of the script, not by this container).
FROM php:7.3-cli-alpine

RUN apk add --no-cache openssh \
 && adduser -D -s /bin/sh test \
 && echo 'test:*' | chpasswd -e \
 && mkdir -p /home/test/www \
 && chown -R test:test /home/test \
 && ssh-keygen -A \
 && { printf '%s\n' \
    'PasswordAuthentication no' \
    'KbdInteractiveAuthentication no' \
    'PubkeyAuthentication yes' \
    'AuthorizedKeysFile /etc/ssh/test_authorized_keys' \
    'AllowUsers test' \
    'StrictModes no'; \
    cat /etc/ssh/sshd_config; } > /etc/ssh/sshd_config.new \
 && mv /etc/ssh/sshd_config.new /etc/ssh/sshd_config

EXPOSE 22
CMD ["/usr/sbin/sshd", "-D", "-e"]
