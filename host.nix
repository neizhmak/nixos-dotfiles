# Machine-independent service settings. No passwords or private keys belong here.
{ ... }: {
  portable = {
    user = "nixos";
    hostname = "nixos";
    platform = "wsl";
    wslDistribution = "NixOS";
    sshPort = 2222;
    codePort = 18080;
    funnelPort = 443;
    sshAuthorizedKeys = [
      "ssh-ed25519 EXAMPLE_REMOVED_PUBLIC_KEY"
    ];
  };
}
