{ config, pkgs, lib, ... }:
let
  cfg = config.portable;
  ecfg = cfg.easycliproxyapi;
  relayDomainsCsv = lib.concatStringsSep "," (cfg.antigravityRelay.domains or []);
  ecpaPkg = pkgs.callPackage ../pkgs/easycliproxyapi-web {};
  proxyScript = ../scripts/easycliproxyapi-proxy.mjs;
  supervisorScript = ../scripts/zero-downtime-proxy-supervisor.mjs;
  rolloverScript = ../scripts/easycliproxyapi-rollover.py;

  proxySpecJson = builtins.toJSON {
    nodeBin = "${pkgs.nodejs_22}/bin/node";
    script = "${proxyScript}";
    env = {
      ECPA_PROXY_HOST = "127.0.0.1";
      ECPA_PROXY_CORE_PORT = toString ecfg.corePort;
      ECPA_BACKEND_CORE_PORT = toString ecfg.backendCorePort;
      ECPA_PROXY_WEB_PORT = toString ecfg.webPort;
      ECPA_BACKEND_WEB_PORT = toString ecfg.backendWebPort;
      ECPA_PROXY_CONTROL_PORT = toString ecfg.controlPort;
    };
  };

  ecpaPassword = pkgs.writeShellScriptBin "easycliproxyapi-password" ''
    set -eu
    pass_file=${lib.escapeShellArg ecfg.passwordFile}
    if [ "''${1:-}" = "--set" ]; then
      if [ -n "''${2:-}" ]; then
        new_pass="$2"
      else
        read -r -s -p "New EasyCLIProxyAPI WebUI password: " new_pass
        echo
      fi
      if [ -z "$new_pass" ]; then
        echo "Password cannot be empty" >&2
        exit 1
      fi
      mkdir -p "$(dirname "$pass_file")"
      chmod 0700 "$(dirname "$pass_file")"
      printf '%s' "$new_pass" > "$pass_file"
      chmod 0600 "$pass_file"
      echo "Password updated in $pass_file."
      # Reset password hash marker and perform zero-downtime rollover if active
      rm -f ${lib.escapeShellArg ecfg.dataDir}/.password-applied-hash ${lib.escapeShellArg ecfg.dataDir}/.running-unit-id 2>/dev/null || true
      if systemctl is-active --quiet easycliproxyapi.service 2>/dev/null; then
        sudo systemctl start easycliproxyapi-rollover.service
      fi
    else
      if [ -f "$pass_file" ]; then
        cat "$pass_file"
        echo
      else
        echo "Password file not found at $pass_file" >&2
        exit 1
      fi
    fi
  '';

  ecpaStart = pkgs.writeShellScript "easycliproxyapi-web-start" ''
    set -euo pipefail
    data_dir=${lib.escapeShellArg ecfg.dataDir}
    pass_file=${lib.escapeShellArg ecfg.passwordFile}
    pkg_share="${ecpaPkg}/share/easycliproxyapi-web"
    backend_core_port="${toString ecfg.backendCorePort}"
    backend_web_port="${toString ecfg.backendWebPort}"

    mkdir -p "$data_dir" "$data_dir/cpa-core/plugins/linux/amd64"
    chmod 0700 "$data_dir"

    # Keep bundled CLIProxyAPI core archive and native Linux plugins synchronized with Nix store
    for tar_src in "$pkg_share/cpa-core"/CLIProxyAPI_*_linux_amd64.tar.gz; do
      [ -e "$tar_src" ] || continue
      base_tar="$(basename "$tar_src")"
      for old_tar in "$data_dir/cpa-core"/CLIProxyAPI_*_linux_amd64.tar.gz; do
        [ -e "$old_tar" ] || continue
        if [ "$(basename "$old_tar")" != "$base_tar" ]; then
          rm -f "$old_tar"
        fi
      done
      if [ ! -f "$data_dir/cpa-core/$base_tar" ] || ! cmp -s "$tar_src" "$data_dir/cpa-core/$base_tar"; then
        cp -f "$tar_src" "$data_dir/cpa-core/$base_tar"
        chmod 0644 "$data_dir/cpa-core/$base_tar"
      fi
    done

    for so_src in "$pkg_share/plugins/linux/amd64"/*.so; do
      [ -e "$so_src" ] || continue
      base_so="$(basename "$so_src")"
      prefix="''${base_so%%-v[0-9]*}"
      if [ -n "$prefix" ] && [ "$prefix" != "$base_so" ]; then
        for old_so in "$data_dir/cpa-core/plugins/linux/amd64/$prefix"-v*.so; do
          [ -e "$old_so" ] || continue
          if [ "$(basename "$old_so")" != "$base_so" ]; then
            rm -f "$old_so"
          fi
        done
      fi
      so_dst="$data_dir/cpa-core/plugins/linux/amd64/$base_so"
      if [ ! -f "$so_dst" ] || ! cmp -s "$so_src" "$so_dst"; then
        cp -f "$so_src" "$so_dst"
        chmod 0755 "$so_dst"
      fi
    done

    # Ensure core binds internal backendCorePort so zero-downtime proxy keeps public corePort
    ${pkgs.python3}/bin/python3 - "$data_dir" "$backend_core_port" << 'PY_PORT'
import os, re, sys
from pathlib import Path

data_dir = Path(sys.argv[1])
port = int(sys.argv[2])

toml_p = data_dir / "config.toml"
if toml_p.is_file():
    raw = toml_p.read_text(encoding="utf-8")
    upd = re.sub(r"(?m)^(\s*port\s*=\s*)\d+", rf"\g<1>{port}", raw)
    if upd != raw:
        tmp = toml_p.with_name(f".config.toml.tmp.{os.getpid()}")
        tmp.write_text(upd, encoding="utf-8")
        os.chmod(tmp, 0o600)
        os.replace(tmp, toml_p)

installed_plugins = {}
plugins_dir = data_dir / "cpa-core" / "plugins" / "linux" / "amd64"
if plugins_dir.is_dir():
    for so_f in sorted(plugins_dir.glob("*-v*.so")):
        m_so = re.match(r"^([a-zA-Z0-9_-]+)-v([0-9][0-9A-Za-z._-]*)\.so$", so_f.name)
        if m_so:
            installed_plugins[m_so.group(1)] = m_so.group(2)

yaml_p = data_dir / "cpa-core" / "config.yaml"
if yaml_p.is_file():
    lines = yaml_p.read_text(encoding="utf-8").splitlines()
    out = []
    in_server = False
    in_plugins = False
    in_configs = False
    cur_plugin = None
    in_store = False
    changed = False
    for line in lines:
        if line and not line.lstrip().startswith("#"):
            indent = len(line) - len(line.lstrip(" "))
            if indent == 0:
                in_server = line.startswith("server:")
                in_plugins = line.startswith("plugins:")
                in_configs = False
                cur_plugin = None
                in_store = False
            elif in_plugins:
                if indent == 2:
                    in_configs = line.startswith("  configs:")
                    cur_plugin = None
                    in_store = False
                elif in_configs:
                    if indent == 4:
                        m_pid = re.match(r"^    ([a-zA-Z0-9_-]+):\s*(?:#.*)?$", line)
                        cur_plugin = m_pid.group(1) if m_pid else None
                        in_store = False
                    elif cur_plugin and indent == 6:
                        in_store = line.startswith("      store:")
        if in_server and re.match(r"^\s{2}port:\s*\d+", line):
            new_line = re.sub(r"^(\s{2}port:\s*)\d+", rf"\g<1>{port}", line)
            if new_line != line:
                changed = True
            out.append(new_line)
        elif in_plugins and in_configs and cur_plugin in installed_plugins and in_store and re.match(r"^\s{8}version:\s*", line):
            new_line = f"        version: {installed_plugins[cur_plugin]}"
            if new_line != line:
                changed = True
            out.append(new_line)
        elif in_plugins and in_configs and cur_plugin in installed_plugins and in_store and re.match(r"^\s{8}release-tag:\s*", line):
            new_line = f"        release-tag: v{installed_plugins[cur_plugin]}"
            if new_line != line:
                changed = True
            out.append(new_line)
        else:
            out.append(line)
    if changed:
        mode = yaml_p.stat().st_mode & 0o777
        tmp = yaml_p.with_name(f".config.yaml.tmp.{os.getpid()}")
        tmp.write_text("\n".join(out) + "\n", encoding="utf-8")
        os.chmod(tmp, mode)
        os.replace(tmp, yaml_p)
PY_PORT

    # Ensure WebUI password exists and apply --password only when needed so active sessions survive restarts
    if [ ! -s "$pass_file" ]; then
      mkdir -p "$(dirname "$pass_file")"
      chmod 0700 "$(dirname "$pass_file")"
      ${pkgs.coreutils}/bin/tr -dc 'a-zA-Z0-9' < /dev/urandom | ${pkgs.coreutils}/bin/head -c 20 > "$pass_file"
      chmod 0600 "$pass_file"
    fi

    pass_val="$(tr -d '\r\n' < "$pass_file")"
    pass_hash="$(printf '%s' "$pass_val" | ${pkgs.coreutils}/bin/sha256sum | awk '{print $1}')"
    marker_file="$data_dir/.password-applied-hash"
    applied_hash="$(cat "$marker_file" 2>/dev/null || true)"

    extra_args=()
    if [ ! -f "$data_dir/config.toml" ] || ! grep -q '^password-hash\s*=' "$data_dir/config.toml" 2>/dev/null || [ "$pass_hash" != "$applied_hash" ]; then
      extra_args+=(--password "$pass_val")
      printf '%s' "$pass_hash" > "$marker_file"
      chmod 0600 "$marker_file"
    fi

    if [ -f /etc/easycliproxyapi/desired-unit-id ]; then
      cp -f /etc/easycliproxyapi/desired-unit-id "$data_dir/.running-unit-id"
      chmod 0600 "$data_dir/.running-unit-id"
    fi

    exec "${ecpaPkg}/bin/easycliproxyapi-web" \
      --host 127.0.0.1 \
      --port "$backend_web_port" \
      --data-dir "$data_dir" \
      --trust-proxy \
      "''${extra_args[@]}"
  '';

  desiredUnitId = "${ecpaPkg}
${ecpaStart}
";
in
{
  options.portable.easycliproxyapi = {
    enable = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Enable EasyCLIProxyAPI Headless WebUI and bundled CLIProxyAPI core in Linux.";
    };
    corePort = lib.mkOption {
      type = lib.types.port;
      default = 8317;
      description = "Public loopback port exposed via zero-downtime proxy for CLIProxyAPI inference.";
    };
    backendCorePort = lib.mkOption {
      type = lib.types.port;
      default = 18317;
      description = "Internal loopback port bound by the managed cli-proxy-api backend.";
    };
    webPort = lib.mkOption {
      type = lib.types.port;
      default = 9317;
      description = "Public loopback port exposed via zero-downtime proxy for EasyCLIProxyAPI Headless WebUI.";
    };
    backendWebPort = lib.mkOption {
      type = lib.types.port;
      default = 19317;
      description = "Internal loopback port bound by the managed EasyCLIProxyAPI-web backend.";
    };
    controlPort = lib.mkOption {
      type = lib.types.port;
      default = 19318;
      description = "Internal loopback control port for zero-downtime proxy rollover orchestration.";
    };
    dataDir = lib.mkOption {
      type = lib.types.str;
      default = "/var/lib/easycliproxyapi";
      description = "Persistent state directory for EasyCLIProxyAPI config, OAuth credentials, plugins and usage DB.";
    };
    passwordFile = lib.mkOption {
      type = lib.types.str;
      default = "/home/${cfg.user}/.config/easycliproxyapi/web-password";
      description = "Path to plaintext password file used to initialize or reset EasyCLIProxyAPI WebUI login.";
    };
  };

  config = lib.mkIf ecfg.enable {
    environment.systemPackages = [
      ecpaPkg
      ecpaPassword
    ];

    environment.etc."easycliproxyapi/desired-unit-id".text = desiredUnitId;
    environment.etc."easycliproxyapi/proxy-spec.json".text = proxySpecJson;

    system.activationScripts.easycliproxyapiSetup = {
      deps = [ "users" ];
      text = ''
        home=${lib.escapeShellArg config.users.users.${cfg.user}.home}
        ${pkgs.coreutils}/bin/install -d -m 0700 -o ${lib.escapeShellArg cfg.user} -g users \
          ${lib.escapeShellArg ecfg.dataDir} "$home/.config/easycliproxyapi"
      '';
    };

    systemd.sockets.easycliproxyapi-proxy = {
      description = "EasyCLIProxyAPI Proxy Listening Sockets";
      wantedBy = [ "sockets.target" ];
      listenStreams = [
        "127.0.0.1:${toString ecfg.corePort}"
        "127.0.0.1:${toString ecfg.webPort}"
        "127.0.0.1:${toString ecfg.controlPort}"
      ];
      socketConfig = {
        ReusePort = true;
        Backlog = 4096;
      };
    };

    systemd.services.easycliproxyapi-proxy = {
      description = "EasyCLIProxyAPI Zero-Downtime Hold-and-Forward Proxy";
      wantedBy = [ "multi-user.target" ];
      requires = [ "easycliproxyapi-proxy.socket" ];
      after = [ "network.target" "easycliproxyapi-proxy.socket" ];
      wants = [ "easycliproxyapi.service" ];
      reloadIfChanged = true;
      restartTriggers = [ proxySpecJson ];
      serviceConfig = {
        Type = "simple";
        User = cfg.user;
        Group = "users";
        WorkingDirectory = "/home/${cfg.user}";
        RuntimeDirectory = "easycliproxyapi-proxy";
        RuntimeDirectoryMode = "0700";
        Restart = "always";
        RestartSec = 2;
        OOMPolicy = "continue";
        ExecStart = "${pkgs.nodejs_22}/bin/node ${supervisorScript} --spec /etc/easycliproxyapi/proxy-spec.json --control-sock /run/easycliproxyapi-proxy/supervisor.sock";
        ExecReload = "${pkgs.nodejs_22}/bin/node ${supervisorScript} --reload /run/easycliproxyapi-proxy/supervisor.sock";
      };
    };

    systemd.services.easycliproxyapi = {
      description = "EasyCLIProxyAPI Headless WebUI & Proxy Core";
      wantedBy = [ "multi-user.target" ];
      after = [ "network.target" "antigravity-relay.service" ];
      wants = [ "antigravity-relay.service" ];
      reloadIfChanged = true;
      restartTriggers = [ ecpaPkg ecpaStart ];
      path = [
        pkgs.coreutils
        pkgs.gnugrep
        pkgs.gawk
        pkgs.diffutils
        pkgs.gnutar
        pkgs.gzip
        pkgs.python3
      ];
      environment = {
        HOME = "/home/${cfg.user}";
        USER = cfg.user;
        ECPA_DATA_DIR = ecfg.dataDir;
        ECPA_WEB_HOST = "127.0.0.1";
        ECPA_WEB_PORT = toString ecfg.backendWebPort;
        ECPA_WEB_TRUST_PROXY = "1";
        HTTP_PROXY = "http://127.0.0.1:10809";
        HTTPS_PROXY = "http://127.0.0.1:10809";
        NO_PROXY = "localhost,127.0.0.1,::1,100.*,192.168.*,${relayDomainsCsv}";
        http_proxy = "http://127.0.0.1:10809";
        https_proxy = "http://127.0.0.1:10809";
        no_proxy = "localhost,127.0.0.1,::1,100.*,192.168.*,${relayDomainsCsv}";
        SSL_CERT_FILE = "/etc/ssl/certs/ca-bundle.crt";
      };
      serviceConfig = {
        Type = "simple";
        User = cfg.user;
        Group = "users";
        WorkingDirectory = ecfg.dataDir;
        Restart = "always";
        RestartSec = 3;
        OOMPolicy = "continue";
        ExecStart = "${ecpaStart}";
        ExecReload = "+${pkgs.systemd}/bin/systemctl start --no-block easycliproxyapi-rollover.service";
      };
    };

    systemd.services.easycliproxyapi-rollover = {
      description = "Zero-downtime rollover reconciler for EasyCLIProxyAPI";
      after = [ "easycliproxyapi.service" "easycliproxyapi-proxy.service" ];
      serviceConfig = {
        Type = "oneshot";
        OOMPolicy = "continue";
        ExecStart = "${pkgs.python3}/bin/python3 ${rolloverScript} --unit easycliproxyapi.service --desired-id-file /etc/easycliproxyapi/desired-unit-id --running-id-file ${lib.escapeShellArg ecfg.dataDir}/.running-unit-id --data-dir ${lib.escapeShellArg ecfg.dataDir} --control-port ${toString ecfg.controlPort} --core-port ${toString ecfg.backendCorePort} --web-port ${toString ecfg.backendWebPort}";
      };
    };

    systemd.timers.easycliproxyapi-rollover = {
      description = "Periodic zero-downtime rollover check for EasyCLIProxyAPI";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnBootSec = "1min";
        OnUnitInactiveSec = "1min";
        AccuracySec = "10s";
        Unit = "easycliproxyapi-rollover.service";
      };
    };


    system.activationScripts.easycliproxyapiProxySocketMigration = {
      deps = [ "etc" ];
      supportsDryActivation = false;
      text = ''
        # One-time migration from legacy non-socket-activated easycliproxyapi-proxy
        if [ "''${NIXOS_ACTION:-}" = switch ] \
           && ! ${pkgs.systemd}/bin/systemctl is-active --quiet easycliproxyapi-proxy.socket 2>/dev/null \
           && ${pkgs.systemd}/bin/systemctl is-active --quiet easycliproxyapi-proxy.service 2>/dev/null; then
          for _i in $(seq 1 20); do
            if ${pkgs.curl}/bin/curl -sf --max-time 1 http://127.0.0.1:${toString ecfg.controlPort}/status | ${pkgs.jq}/bin/jq -e '.activeCoreRequests == 0 and .activeWebMutatingRequests == 0' >/dev/null 2>&1; then
              break
            fi
            sleep 0.5
          done
          ${pkgs.systemd}/bin/systemctl stop easycliproxyapi-proxy.service || true
        fi
      '';
    };

    system.activationScripts.easycliproxyapiRollover = {
      deps = [ "etc" ];
      supportsDryActivation = false;
      text = ''
        if [ "''${NIXOS_ACTION:-}" = switch ] && ${pkgs.systemd}/bin/systemctl is-active --quiet easycliproxyapi.service 2>/dev/null; then
          ${pkgs.systemd}/bin/systemd-run --quiet --collect --no-block \
            --unit="ecpa-rollover-$(${pkgs.coreutils}/bin/date +%s%N)" \
            ${pkgs.systemd}/bin/systemctl start easycliproxyapi-rollover.service || true
        fi
      '';
    };
  };
}
