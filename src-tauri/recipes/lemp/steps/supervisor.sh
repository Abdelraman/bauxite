apt-get install -y supervisor
systemctl enable --now supervisor
supervisord --version
