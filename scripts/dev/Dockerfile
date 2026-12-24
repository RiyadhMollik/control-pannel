# Disposable Ubuntu 24.04 "server" with systemd, used to test install.sh and the panel.
FROM ubuntu:24.04
ENV container=docker DEBIAN_FRONTEND=noninteractive
RUN echo 'postfix postfix/main_mailer_type select Internet Site' | debconf-set-selections \
    && echo 'postfix postfix/mailname string server.cp.test' | debconf-set-selections \
    && echo 'roundcube-core roundcube/dbconfig-install boolean false' | debconf-set-selections \
    && apt-get update -q && apt-get install -y -q --no-install-recommends systemd systemd-sysv dbus ca-certificates curl \
    && apt-get install -y -q --no-install-recommends \
       nginx apache2 libapache2-mod-fcgid php-fpm php-cli php-mysql php-curl php-gd php-mbstring php-xml php-zip php-intl php-bcmath php-imagick \
       mysql-server openssl xz-utils acl quota zip unzip tar gzip bzip2 rsync cron procps psmisc util-linux dnsutils \
       logrotate openssh-server sudo nftables gnupg whois traceroute python3 python3-venv python3-pip \
       libapache2-mod-security2 modsecurity-crs clamav clamav-freshclam \
       pure-ftpd imagemagick git apache2-utils lftp bind9 bind9-utils certbot pebble \
       postfix dovecot-imapd dovecot-pop3d dovecot-lmtpd dovecot-sieve dovecot-managesieved opendkim opendkim-tools \
       spamassassin spamd spamc spamass-milter roundcube-core roundcube-sqlite3 roundcube-plugins python3-radicale php-sqlite3 swaks \
    && echo 'phpmyadmin phpmyadmin/dbconfig-install boolean false' | debconf-set-selections \
    && echo 'phpmyadmin phpmyadmin/reconfigure-webserver multiselect' | debconf-set-selections \
    && apt-get install -y -q --no-install-recommends phpmyadmin \
    && rm -rf /var/lib/apt/lists/* \
    && rm -f /lib/systemd/system/multi-user.target.wants/* /etc/systemd/system/*.wants/getty* \
       /lib/systemd/system/local-fs.target.wants/* /lib/systemd/system/sockets.target.wants/*udev* \
       /lib/systemd/system/sockets.target.wants/*initctl*
# Lifts the "system is booting up" login block (/run/nologin); its link was removed above.
RUN ln -s /lib/systemd/system/systemd-user-sessions.service /etc/systemd/system/multi-user.target.wants/systemd-user-sessions.service
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
