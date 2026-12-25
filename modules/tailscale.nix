{ config, lib, pkgs, ... }:
let
  cfg = config.portable;
  ts = pkgs.tailscale;
  reconcile = pkgs.writeText "tailscale-funnel-reconcile.py" (builtins.readFile ../scripts/tailscale-services.py);
  enroll = pkgs.writeText "tailscale-initial-enroll.py" (builtins.readFile ../scripts/tailscale-enroll.py);
in {
  services.tailscale = { enable = true; package = ts; openFirewall = false; };

  systemd.services.tailscaled = {
    after = [ "network-online.target" ];
    wants = [ "network-online.target" ];
    environment = {
      TS_FORCE_NOISE_443 = "1";
    };
    serviceConfig = {
      ExecStartPre = pkgs.writeShellScript "tailscaled-proxy-probe" ''
        set -eu
        env_file="/run/tailscale/proxy.env"
        ${pkgs.coreutils}/bin/mkdir -p /run/tailscale
        ${pkgs.coreutils}/bin/rm -f "$env_file"
        # Prefer direct Tailscale connectivity; fall back to local HTTP proxy only when direct fails and proxy passes TLS.
        if ${pkgs.curl}/bin/curl -sf --max-time 3 --noproxy '*' https://controlplane.tailscale.com/key?v=152 >/dev/null 2>&1; then
          exit 0
        fi
        ${lib.optionalString (cfg.proxyUrl != null)  ''
        if ${pkgs.curl}/bin/curl -sf --max-time 4 -x ${lib.escapeShellArg cfg.proxyUrl} https://controlplane.tailscale.com/key?v=152 >/dev/null 2>&1; then
          ${pkgs.coreutils}/bin/cat > "$env_file" <<'EOF'
HTTPS_PROXY=${cfg.proxyUrl}
HTTP_PROXY=${cfg.proxyUrl}
NO_PROXY=localhost,127.0.0.1,::1,100.*
EOF
        fi
        ''}
      '';
      EnvironmentFile = "-/run/tailscale/proxy.env";
    };
    postStart = ''
      ${pkgs.systemd}/bin/udevadm trigger --sysname-match=${config.services.tailscale.interfaceName} || true
    '';
  };

  # One exclusive node Funnel definition. No hardcoded tailnet/DNS/IP is stored.
  systemd.services.tailscale-funnel = {
    description = "Reconcile the declared public HTTPS Funnel for code-server";
    # Existing boot/retry timer starts this optional network task.
    wantedBy = [];
    wants = [ "tailscaled.service" "code-server.service" "tailscale-enroll.service" ];
    after = [ "tailscaled.service" "code-server.service" "tailscale-enroll.service" ];
    serviceConfig = {
      Type = "oneshot";
      Restart = "on-failure";
      RestartSec = "30s";
      TimeoutStartSec = 120;
      ExecStart = "${pkgs.python3}/bin/python3 ${reconcile} --tailscale ${lib.getExe ts} funnel --backend http://127.0.0.1:${toString cfg.codePort} --https-port ${toString cfg.funnelPort} --route http://127.0.0.1:${toString cfg.easycliproxyapi.webPort} 10000 --route http://127.0.0.1:8765 8443";
    };
  };
  systemd.timers.tailscale-funnel = {
    wantedBy = [ "timers.target" ];
    timerConfig = { OnBootSec = "20s"; OnUnitInactiveSec = "15min"; AccuracySec = "1min"; Unit = "tailscale-funnel.service"; };
  };
  systemd.services.tailscale-enroll = {
    description = "Reuse an existing Tailscale node, or enroll a new one from a private auth key";
    # Existing boot/retry timer starts this optional network task.
    wantedBy = [];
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
    timerConfig = { OnBootSec = "15s"; OnUnitInactiveSec = "15min"; AccuracySec = "1min"; Unit = "tailscale-enroll.service"; };
  };
}
