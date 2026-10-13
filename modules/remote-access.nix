{ config, lib, pkgs, ... }:
let cfg = config.portable;
in {
  services.openssh = {
    enable = true;
    startWhenNeeded = true;
    ports = [ cfg.sshPort ];
    openFirewall = false;
    settings = {
      PermitRootLogin = "no";
      PasswordAuthentication = false;
      KbdInteractiveAuthentication = false;
      PubkeyAuthentication = true;
      AllowUsers = [ cfg.user ];
    };
  };
  # A wildcard socket is restricted at kernel level to this virtual interface.
  # No current Tailscale IP is copied into a future machine's configuration.
  systemd.sockets.sshd = {
    unitConfig = { DefaultDependencies = false; JobTimeoutSec = "15s"; };
    requires = [ "sysinit.target" "tailscaled.service" ];
    after = [ "sysinit.target" "tailscaled.service" ];
    before = [ "shutdown.target" ];
    conflicts = [ "shutdown.target" ];
    wantedBy = lib.mkForce [ "multi-user.target" "tailscaled.service" ];
    socketConfig = {
      BindToDevice = config.services.tailscale.interfaceName;
      BindIPv6Only = "both";
      FreeBind = false;
      MaxConnections = 64;
      MaxConnectionsPerSource = 8;
    };
  };
  systemd.services.sshd-socket-recover = {
    description = "Re-arm the interface-restricted SSH socket after a late Tailscale start";
    after = [ "tailscaled.service" ];
    unitConfig.ConditionPathExists = "/sys/class/net/${config.services.tailscale.interfaceName}";
    serviceConfig.Type = "oneshot";
    script = ''
      if ${config.systemd.package}/bin/systemctl is-active --quiet tailscaled.service; then
        ${pkgs.systemd}/bin/udevadm trigger --sysname-match=${config.services.tailscale.interfaceName} || true
        if ! ${config.systemd.package}/bin/systemctl is-active --quiet sshd.socket; then
          ${config.systemd.package}/bin/systemctl reset-failed sshd.socket || true
          ${config.systemd.package}/bin/systemctl start --no-block sshd.socket
        fi
      elif ${config.systemd.package}/bin/systemctl is-active --quiet sshd.socket; then
        ${config.systemd.package}/bin/systemctl stop sshd.socket
      fi
    '';
  };
  systemd.timers.sshd-socket-recover = {
    wantedBy = [ "timers.target" ];
    timerConfig = { OnBootSec = "30s"; OnUnitInactiveSec = "15min"; AccuracySec = "1min"; };
  };
}
