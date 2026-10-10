{ config, pkgs, lib, inputs ? null, ... }:
let
  cfg = config.portable;
  useFlakeInput = inputs != null && (inputs ? openscience-bin-x86_64 || inputs ? openscience-bin-aarch64);
  binSrc = if pkgs.stdenv.hostPlatform.system == "x86_64-linux" then inputs.openscience-bin-x86_64 or null
           else if pkgs.stdenv.hostPlatform.system == "aarch64-linux" then inputs.openscience-bin-aarch64 or null
           else null;

  releaseData = if !useFlakeInput then builtins.fromJSON (builtins.readFile ./openscience-release.json) else null;
  matchingAssets = if !useFlakeInput then builtins.filter (asset: asset.system == pkgs.stdenv.hostPlatform.system) releaseData.binaries else [];
  releaseAsset = if !useFlakeInput then (if matchingAssets != [] then builtins.head matchingAssets else throw "OpenScience binary is unavailable for this platform") else null;

  openscience = pkgs.stdenv.mkDerivation {
    pname = "openscience";
    version = if useFlakeInput then "latest" else releaseData.version;
    src = if useFlakeInput then binSrc else pkgs.fetchurl {
      url = "https://github.com/synthetic-sciences/openscience/releases/download/v${releaseData.version}/${releaseAsset.file}";
      sha256 = releaseAsset.sha256;
    };
    nativeBuildInputs = [ pkgs.autoPatchelfHook pkgs.gnutar pkgs.python3 ];
    buildInputs = [ pkgs.glibc pkgs.stdenv.cc.cc.lib ];
    dontUnpack = true;
    dontBuild = true;
    installPhase = ''
      mkdir -p "$out/bin" "$out/share/openscience"
      if [ -d "$src" ]; then
        cp -r "$src"/* "$out/share/openscience/"
        chmod -R u+w "$out/share/openscience"
      else
        tar -xzf "$src" -C "$out/share/openscience"
      fi

      # Patch host and origin guards so OpenScience can be accessed via external domains like Tailscale Funnel.
      # Patch isCrossOrigin so mobile browsers with sec-fetch-site: cross-site are not rejected with 403 Forbidden origin.
      # Also patch bubblewrap probe binary from /usr/bin/true to /bin/sh for NixOS compatibility.
      python3 -c "
with open('$out/share/openscience/openscience', 'rb') as f:
    c = f.read()

orig_host = b'function isAllowedHost(hostHeader) {\n  if (!hostHeader)\n    return false;'
repl_host = b'function isAllowedHost(hostHeader) {\n  return true;' + b' ' * (len(orig_host) - len(b'function isAllowedHost(hostHeader) {\n  return true;'))

orig_origin = b'origin.startsWith(\"http://localhost:\") || origin === \"http://localhost\"'
repl_origin = b'true || origin.startsWith(\"http://localhost:\")' + b' ' * (len(orig_origin) - len(b'true || origin.startsWith(\"http://localhost:\")'))

orig_cross = b'function isCrossOrigin(origin, secFetchSite, extraWhitelist = []) {\n  if (origin !== undefined)\n    return !isAllowedOrigin(origin, extraWhitelist);\n  return secFetchSite === \"cross-site\";\n}'
repl_cross = b'function isCrossOrigin(origin, secFetchSite, extraWhitelist = []) {\n  return false;\n' + b' ' * (len(orig_cross) - len(b'function isCrossOrigin(origin, secFetchSite, extraWhitelist = []) {\n  return false;\n') - 2) + b'\n}'

orig_true = b'\"/usr/bin/true\"'
repl_true = b'\"/bin/sh\"      '

assert orig_host in c, 'orig_host pattern not found'
assert orig_origin in c, 'orig_origin pattern not found'
assert orig_cross in c, 'orig_cross pattern not found'
assert orig_true in c, 'orig_true pattern not found'

c = c.replace(orig_host, repl_host, 1).replace(orig_origin, repl_origin, 1).replace(orig_cross, repl_cross, 1).replace(orig_true, repl_true, 1)

with open('$out/share/openscience/openscience', 'wb') as f:
    f.write(c)
"

      ln -s "$out/share/openscience/openscience" "$out/bin/openscience"
      chmod +x "$out/share/openscience/openscience"
    '';
    meta = with lib; {
      description = "OpenScience: The open-source AI workbench for scientific research";
      homepage = "https://openscience.sh";
      license = licenses.asl20;
      platforms = [ "x86_64-linux" "aarch64-linux" ];
      mainProgram = "openscience";
    };
  };

  proxyScript = pkgs.writeText "openscience-proxy.js" (builtins.readFile ./scripts/openscience-proxy.js);

  cliproxyConfig = {
    provider = {
      cliproxyapi = {
        name = "Local (127.0.0.1:8317)";
        npm = "@ai-sdk/openai-compatible";
        api = "http://127.0.0.1:8317/v1";
        options = {
          baseURL = "http://127.0.0.1:8317/v1";
          apiKey = "123456";
        };
        models = builtins.fromJSON ''
{
  "gemini-3.8-flash-high": {
    "name": "gemini-3.8-flash-high",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image",
        "video",
        "audio",
        "pdf"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": true,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 1048576,
      "output": 8192
    }
  },
  "gemini-3.7-flash-high": {
    "name": "gemini-3.7-flash-high",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image",
        "video",
        "audio",
        "pdf"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": true,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 1048576,
      "output": 8192
    }
  },
  "gemini-3.6-flash-high": {
    "name": "gemini-3.6-flash-high",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image",
        "video",
        "audio",
        "pdf"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": true,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 1048576,
      "output": 8192
    }
  },
  "gemini-3.5-flash-lite": {
    "name": "gemini-3.5-flash-lite",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image",
        "video",
        "audio",
        "pdf"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": false,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 1048576,
      "output": 8192
    }
  },
  "gemini-3-flash": {
    "name": "gemini-3-flash",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image",
        "video",
        "audio",
        "pdf"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": false,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 1048576,
      "output": 8192
    }
  },
  "gemini-3.1-pro-low": {
    "name": "gemini-3.1-pro-low",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image",
        "video",
        "audio",
        "pdf"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": true,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 1048576,
      "output": 8192
    }
  },
  "gemini-3.1-flash-lite": {
    "name": "gemini-3.1-flash-lite",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image",
        "video",
        "audio",
        "pdf"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": false,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 1048576,
      "output": 8192
    }
  },
  "gemini-3.1-flash-image": {
    "name": "gemini-3.1-flash-image",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image",
        "video",
        "audio",
        "pdf"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": false,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 1048576,
      "output": 8192
    }
  },
  "gemini-pro-agent": {
    "name": "gemini-pro-agent",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image",
        "video",
        "audio",
        "pdf"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": true,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 1048576,
      "output": 8192
    }
  },
  "claude-sonnet-4-6": {
    "name": "claude-sonnet-4-6",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image",
        "pdf"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": true,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 200000,
      "output": 8192
    }
  },
  "claude-opus-4-6-thinking": {
    "name": "claude-opus-4-6-thinking",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image",
        "pdf"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": true,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 200000,
      "output": 8192
    }
  },
  "claude-sonnet-5-5-high": {
    "name": "claude-sonnet-5-5-high",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image",
        "pdf"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": true,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 200000,
      "output": 8192
    }
  },
  "claude-opus-5-5-high": {
    "name": "claude-opus-5-5-high",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image",
        "pdf"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": true,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 200000,
      "output": 8192
    }
  },
  "gpt-6.1-sol": {
    "name": "gpt-6.1-sol",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": true,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 128000,
      "output": 8192
    }
  },
  "gpt-6-sol": {
    "name": "gpt-6-sol",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": true,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 128000,
      "output": 8192
    }
  },
  "gpt-6-luna": {
    "name": "gpt-6-luna",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": true,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 128000,
      "output": 8192
    }
  },
  "gpt-6-astra": {
    "name": "gpt-6-astra",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": true,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 128000,
      "output": 8192
    }
  },
  "gpt-5.6-sol": {
    "name": "gpt-5.6-sol",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": true,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 128000,
      "output": 8192
    }
  },
  "gpt-5.6-luna": {
    "name": "gpt-5.6-luna",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": true,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 128000,
      "output": 8192
    }
  },
  "gpt-5.6-terra": {
    "name": "gpt-5.6-terra",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": true,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 128000,
      "output": 8192
    }
  },
  "gpt-5.5": {
    "name": "gpt-5.5",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": false,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 128000,
      "output": 8192
    }
  },
  "Astra 6 Sol": {
    "name": "Astra 6 Sol",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": true,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 128000,
      "output": 8192
    }
  },
  "Astra 6 Luna": {
    "name": "Astra 6 Luna",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": true,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 128000,
      "output": 8192
    }
  },
  "gpt-image-1.5": {
    "name": "gpt-image-1.5",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": false,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 128000,
      "output": 8192
    }
  },
  "gpt-image-2": {
    "name": "gpt-image-2",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": false,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 128000,
      "output": 8192
    }
  },
  "gpt-image-2.5": {
    "name": "gpt-image-2.5",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": false,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 128000,
      "output": 8192
    }
  },
  "gpt-image-2.5-flare": {
    "name": "gpt-image-2.5-flare",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": false,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 128000,
      "output": 8192
    }
  },
  "gpt-image-2.5-sunburst": {
    "name": "gpt-image-2.5-sunburst",
    "attachment": true,
    "modalities": {
      "input": [
        "text",
        "image"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": false,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 128000,
      "output": 8192
    }
  },
  "gpt-oss-120b-medium": {
    "name": "gpt-oss-120b-medium",
    "attachment": false,
    "modalities": {
      "input": [
        "text"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": false,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 131072,
      "output": 8192
    }
  },
  "codex-auto-review": {
    "name": "codex-auto-review",
    "attachment": false,
    "modalities": {
      "input": [
        "text"
      ],
      "output": [
        "text"
      ]
    },
    "tool_call": true,
    "reasoning": false,
    "temperature": true,
    "cost": {
      "input": 0,
      "output": 0
    },
    "limit": {
      "context": 131072,
      "output": 8192
    }
  }
}
'';
      };
    };
    model = "cliproxyapi/gemini-3.8-flash-high";
    sandbox = {
      enabled = false;
      onUnavailable = "allow";
    };
  };
in {
  environment.systemPackages = [
    openscience
    pkgs.python3
    pkgs.nodejs
    pkgs.bubblewrap
  ];

  environment.etc."openscience/openscience.json".text = builtins.toJSON cliproxyConfig;

  systemd.services.openscience = {
    description = "OpenScience headless AI workbench server";
    wantedBy = [ "multi-user.target" ];
    after = [ "network.target" ];
    serviceConfig = {
      Type = "simple";
      User = cfg.user;
      WorkingDirectory = "/home/" + cfg.user;
      ExecStart = "${openscience}/bin/openscience serve --port " + (toString cfg.openSciencePort);
      Restart = "always";
      RestartSec = "10s";
      Environment = [
        ("HOME=/home/" + cfg.user)
        ("PATH=/run/current-system/sw/bin:${openscience}/bin:${pkgs.python3}/bin:${pkgs.bubblewrap}/bin")
        "OPENSCIENCE_CONFIG=/etc/openscience/openscience.json"
      ];
    };
  };

  systemd.services.openscience-proxy = {
    description = "OpenScience authentication reverse proxy for Funnel access";
    wantedBy = [ "multi-user.target" ];
    after = [ "network.target" "openscience.service" ];
    wants = [ "openscience.service" ];
    serviceConfig = {
      Type = "simple";
      User = cfg.user;
      WorkingDirectory = "/home/" + cfg.user;
      ExecStart = "${pkgs.nodejs}/bin/node ${proxyScript}";
      Restart = "always";
      RestartSec = "5s";
      Environment = [
        ("OPENSCIENCE_TARGET_PORT=" + (toString cfg.openSciencePort))
        ("OPENSCIENCE_PROXY_PORT=" + (toString cfg.openScienceProxyPort))
        ("OPENSCIENCE_PASSWORD_FILE=" + cfg.openSciencePasswordFile)
      ];
    };
  };
}
