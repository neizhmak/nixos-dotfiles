{ config, lib, pkgs, ... }:
let
  cfg = config.portable;
  ts = pkgs.tailscale;
  reconcile = pkgs.writeText "tailscale-funnel-reconcile.py" (builtins.readFile ../scripts/tailscale-services.py);
  enroll = pkgs.writeText "tailscale-initial-enroll.py" (builtins.readFile ../scripts/tailscale-enroll.py);
  openScienceRouteArg = lib.optionalString (cfg.openScienceFunnelPort != null)
    " --route http://127.0.0.1:${toString cfg.openScienceProxyPort} ${toString cfg.openScienceFunnelPort}";
  studioRouteArg = lib.optionalString (cfg.studioFunnelPort != null)
    " --route http://127.0.0.1:${toString cfg.studioProxyPort} ${toString cfg.studioFunnelPort}";
in {
  services.tailscale = { enable = true; package = ts; openFirewall = false; };

  systemd.services.tailscaled = {
    after = [ "network-online.target" ];
    wants = [ "network-online.target" ];
    environment = {
      TS_FORCE_NOISE_443 = "1";
    };
    postStart = ''
      ${pkgs.systemd}/bin/udevadm trigger --sysname-match=${config.services.tailscale.interfaceName} || true
    '';
  };

  # One exclusive node Funnel definition. No hardcoded tailnet/DNS/IP is stored.
  systemd.services.tailscale-funnel = {
    description = "Reconcile the declared public HTTPS Funnel for code-server, openscience and prime-agent-studio";
    wantedBy = [ "multi-user.target" ];
    wants = [ "tailscaled.service" "code-server.service" "openscience.service" "openscience-proxy.service" "prime-agent-studio.service" "prime-agent-studio-proxy.service" "tailscale-enroll.service" ];
    after = [ "tailscaled.service" "code-server.service" "openscience.service" "openscience-proxy.service" "prime-agent-studio.service" "prime-agent-studio-proxy.service" "tailscale-enroll.service" ];
    serviceConfig = {
      Type = "oneshot";
      Restart = "on-failure";
      RestartSec = "30s";
      TimeoutStartSec = 120;
      ExecStart = "${pkgs.python3}/bin/python3 ${reconcile} --tailscale ${lib.getExe ts} funnel --backend http://127.0.0.1:${toString cfg.codePort} --https-port ${toString cfg.funnelPort}${openScienceRouteArg}${studioRouteArg}";
    };
  };
  systemd.timers.tailscale-funnel = {
    wantedBy = [ "timers.target" ];
    timerConfig = { OnBootSec = "20s"; OnUnitInactiveSec = "1min"; AccuracySec = "5s"; Unit = "tailscale-funnel.service"; };
  };
  systemd.services.tailscale-enroll = {
    description = "Reuse an existing Tailscale node, or enroll a new one from a private auth key";
    wantedBy = [ "multi-user.target" ];
    wants = [ "tailscaled.service" ];
    after = [ "tailscaled.service" ];
    serviceConfig = {
      Type = "oneshot";
      TimeoutStartSec = 90;
      ExecStart = "${pkgs.python3}/bin/python3 ${enroll} --tailscale ${lib.getExe ts} --key-file ${lib.escapeShellArg cfg.tailscaleAuthKeyFile} --hostname ${lib.escapeShellArg cfg.hostname}";
    };
  };
  systemd.timers.tailscale-enroll = {
    wantedBy = [ "timers.target" ];
    timerConfig = { OnBootSec = "15s"; OnUnitInactiveSec = "1min"; AccuracySec = "5s"; Unit = "tailscale-enroll.service"; };
  };
}
