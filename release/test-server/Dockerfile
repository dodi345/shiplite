# A new Ubuntu 24.04 server for the installation tests, as a container with its own systemd. ../test-server.sh builds and
# starts it. What Shiplite installs itself (Node, Caddy, ufw, fail2ban, unattended-upgrades, needrestart, PHP, databases)
# must not be added here: the tests would no longer notice when Shiplite forgets it.
FROM ubuntu:24.04

# The image of Ubuntu is made for containers: it does not start services after an installation, throws away the lists and
# packages of apt, and leaves out documentation. A server does none of that.
RUN rm -f /usr/sbin/policy-rc.d /etc/apt/apt.conf.d/docker-* /etc/dpkg/dpkg.cfg.d/excludes

# The first two lines are on every Ubuntu server, and so is python3-yaml, a part of cloud-init. The tests need it, git and jq.
RUN apt-get update -q \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends \
      ca-certificates cron curl dbus iproute2 iputils-ping kmod libpam-systemd logrotate lsb-release openssh-client \
      openssh-server procps psmisc python3 sudo systemd systemd-sysv tzdata wget \
      git jq python3-yaml \
 && rm -rf /var/lib/apt/lists/*

# The kernel belongs to the machine around the container. These units would change it: programs for foreign file formats
# (on WSL that breaks starting Windows programs), kernel parameters, modules, devices and its consoles.
RUN systemctl mask systemd-binfmt.service proc-sys-fs-binfmt_misc.automount proc-sys-fs-binfmt_misc.mount \
      systemd-sysctl.service systemd-modules-load.service systemd-udevd.service systemd-udev-trigger.service \
      systemd-udevd-control.socket systemd-udevd-kernel.socket getty.target console-getty.service \
 && systemctl set-default multi-user.target

# Every server has an identity and host keys of its own; test-server.sh makes the keys, systemd the identity. The journal
# is kept on disk. The language is that of Ubuntu's cloud images.
RUN rm -f /etc/ssh/ssh_host_* /var/lib/dbus/machine-id \
 && : > /etc/machine-id \
 && mkdir -p /var/log/journal \
 && echo LANG=C.UTF-8 > /etc/default/locale

# The owner of the server: the same number as the user outside, because folders are shared.
ARG OWNER_ID
RUN userdel -r ubuntu 2> /dev/null; \
    useradd --create-home --uid "$OWNER_ID" --shell /bin/bash --groups sudo runner \
 && echo 'runner ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/90-runner \
 && chmod 440 /etc/sudoers.d/90-runner

STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
