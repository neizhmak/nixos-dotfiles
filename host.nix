# Machine-independent service settings. No passwords or private keys belong here.
{ ... }: {
  portable = {
    user = "nixos";
    hostname = "nixos";
    platform = "wsl";
    wslDistribution = "NixOS";
    sshPort = 2222;
    codePort = 18080;
    openSciencePort = 18090;
    funnelPort = 443;
    openScienceFunnelPort = 8443;
    studioPort = 18095;
    studioProxyPort = 18096;
    studioFunnelPort = 10000;
    sshAuthorizedKeys = [
      "ssh-ed25519 EXAMPLE_REMOVED_PUBLIC_KEY"
    ];
  };
}
