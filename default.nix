let
  lock = builtins.fromJSON (builtins.readFile ./flake.lock);
  node = lock.nodes.${lock.nodes.root.inputs.flake-compat}.locked;
  flakeCompat = fetchTarball {
    url = "https://github.com/${node.owner}/${node.repo}/archive/${node.rev}.tar.gz";
    sha256 = node.narHash;
  };
in
(import flakeCompat { src = ./.; }).defaultNix
