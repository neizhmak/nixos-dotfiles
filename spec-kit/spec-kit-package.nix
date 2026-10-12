{ lib, pkgs }:
let
  py = pkgs.python313Packages;
  wheels = builtins.fromJSON (builtins.readFile ./spec-kit-python-wheels.json);
  # Private runtime dependencies; do not replace the host or kernel Python packages.
  wheel = name: dependencies: importName:
    let
      pin = wheels.${name};
      asset = if pin ? platforms then pin.platforms.${pkgs.stdenv.hostPlatform.system} else pin;
    in py.buildPythonPackage {
      pname = name;
      inherit (pin) version;
      format = "wheel";
      src = pkgs.fetchurl { inherit (asset) url hash; };
      inherit dependencies;
      pythonImportsCheck = [ importName ];
    };
  idna = wheel "idna" [] "idna";
  pydantic-core = wheel "pydantic-core" [ py.typing-extensions ] "pydantic_core";
  pydantic = wheel "pydantic" [
    py.annotated-types pydantic-core py.typing-extensions py.typing-inspection
  ] "pydantic";
  # These tests pull the old dependency graph. Keep runtime/import checks and
  # validate the combined application in the offline integration check instead.
  anyio = (py.anyio.override { inherit idna; }).overridePythonAttrs { doCheck = false; };
  starlette = (py.starlette.override { inherit anyio; }).overridePythonAttrs { doCheck = false; };
  sse-starlette = (py.sse-starlette.override { inherit anyio starlette; }).overridePythonAttrs {
    doCheck = false;
    dependencies = [ anyio starlette ];
  };
  # Upstream truststore has no runtime dependencies; Nixpkgs lists test clients here.
  truststore = py.truststore.overridePythonAttrs { dependencies = []; };
  httpcore2 = wheel "httpcore2" [ py.h11 truststore ] "httpcore2";
  httpx2 = wheel "httpx2" [ anyio httpcore2 idna truststore ] "httpx2";
  mcp-types = wheel "mcp-types" [ pydantic py.typing-extensions ] "mcp_types";
  mcp = wheel "mcp" ([
    anyio httpx2 py.jsonschema mcp-types py.opentelemetry-api
    pydantic py.pyjwt py.python-multipart sse-starlette starlette
    py.typing-extensions py.typing-inspection py.uvicorn
  ] ++ py.pyjwt.optional-dependencies.crypto) "mcp";
in py.buildPythonApplication rec {
  pname = "spec-kit";
  version = "1.1.3";
  pyproject = true;
  src = pkgs.fetchFromGitHub {
    owner = "github";
    repo = "spec-kit";
    tag = "v${version}";
    hash = "sha256-LJdDAcgcZfT85GFutVwKHoPTQ4f1hJP7DeFUUbM5PC0=";
  };
  build-system = [ py.hatchling ];
  dependencies = [
    py.typer py.click py.rich py.readchar py.pyyaml py.packaging py.pathspec
    py.json5 mcp pydantic
  ];
  pythonImportsCheck = [ "specify_cli" "specify_cli.mcp_server.server" ];
  meta = {
    description = "GitHub Spec Kit: spec-driven development and Specify CLI";
    homepage = "https://github.com/github/spec-kit";
    license = lib.licenses.mit;
    mainProgram = "specify";
    platforms = [ "x86_64-linux" "aarch64-linux" ];
  };
}
