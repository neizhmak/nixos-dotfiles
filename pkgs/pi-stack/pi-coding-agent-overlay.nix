# Always use the local npm-based recipe instead of nixpkgs' lagging monorepo build
# so pi stays current and preserves the @earendil-works/pi-coding-agent layout.
final: prev: {
  pi-coding-agent = final.callPackage ./pi-coding-agent {};
}
