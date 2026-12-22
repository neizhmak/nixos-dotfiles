final: prev:
let
  localPkg = final.callPackage ./pi-coding-agent {};
in
{
  pi-coding-agent =
    if prev ? pi-coding-agent && prev.lib.versionAtLeast prev.pi-coding-agent.version localPkg.version then
      prev.pi-coding-agent
    else
      localPkg;
}
