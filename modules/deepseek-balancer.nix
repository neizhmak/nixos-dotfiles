{ config, pkgs, lib, ... }:
let
  cfg = config.portable;
  balancerScript = ../scripts/deepseek-balancer.mjs;
in {
  options.portable.deepseekBalancer = {
    enable = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Enable the local OpenAI-compatible load balancer that spreads DeepSeek 4.1 Flash across several providers.";
    };
    port = lib.mkOption {
      type = lib.types.port;
      default = 18990;
      description = "Loopback port of the DeepSeek balancer (OpenAI-compatible /v1).";
    };
    upstreams = lib.mkOption {
      type = lib.types.str;
      default = "new-provider:deepseek-v4-1-flash,new-provider-1:deepseek/deepseek-v4.1-flash:free";
      description = ''
        Comma separated "provider:model-id" list. The provider keys are looked up
        in ~/.pi/agent/models.json, so API keys are never stored in the Nix store.
      '';
    };
  };

  config = lib.mkIf (cfg.deepseekBalancer.enable or true) {
    systemd.services.deepseek-balancer = {
      description = "Local DeepSeek 4.1 Flash load balancer (OpenAI-compatible)";
      wantedBy = [ "multi-user.target" ];
      after = [ "network.target" ];
      path = [ pkgs.nodejs ];
      serviceConfig = {
        ExecStart = "${pkgs.nodejs}/bin/node ${balancerScript}";
        Restart = "always";
        RestartSec = 3;
        User = cfg.user;
        Group = "users";
        WorkingDirectory = "/home/${cfg.user}";
      };
      environment = {
        HOME = "/home/${cfg.user}";
        USER = cfg.user;
        LB_PORT = toString (cfg.deepseekBalancer.port or 18990);
        LB_HOST = "127.0.0.1";
        LB_UPSTREAMS = cfg.deepseekBalancer.upstreams or "new-provider:deepseek-v4-1-flash,new-provider-1:deepseek/deepseek-v4.1-flash:free";
        PI_CODING_AGENT_DIR = "/home/${cfg.user}/.pi/agent";
        NO_PROXY = "localhost,127.0.0.1,::1";
      };
    };
  };
}
