{
  lib,
  python312Packages,
}:

python312Packages.buildPythonApplication rec {
  pname = "freehand-ai";
  version = "0.2.0";
  pyproject = true;

  src = python312Packages.fetchPypi {
    pname = "freehand_ai";
    inherit version;
    hash = "sha256-dHGU3qes+EQbWw8jOSSyCCkSlQITJcpYE7XlHjDnxAk=";
  };

  nativeBuildInputs = [
    python312Packages.setuptools
    python312Packages.pythonRelaxDepsHook
  ];

  # Relax the optional Anthropic 1.x pin without editing upstream sources
  pythonRemoveDeps = [ "anthropic" ];

  # 1. On NixOS, `bin/freehand` lives in a different /nix/store path than `sys.executable` (python3),
  #    so `own_command()` would otherwise emit `/nix/store/.../python3 -m freehand` in `<mcp_servers>`.
  # 2. Auto-continue with "Продолжай" on transient Gemini AI Studio `content policy: OTHER` stream cuts
  #    while preserving the cached conversation prefix.
  # 3. Temporary workaround until upstream Freehand paginates/virtualizes web session history:
  #    trim older tool outputs and intermediate steps in the web UI response without touching
  #    model context (`agent.py` / `transcript.json`) or `/export`.
  postPatch = ''
    substituteInPlace src/freehand/session.py \
      --replace-fail \
        'if found and Path(found).resolve().parent == Path(sys.executable).parent:' \
        'if found and (Path(found).resolve().parent == Path(sys.executable).parent or str(Path(__file__).resolve()).startswith("/nix/store/")):'

    ${python312Packages.python.interpreter} ${./freehand-content-policy-continue.py} src/freehand/runtime/agent.py
    ${python312Packages.python.interpreter} ${./freehand-web-history-trim.py} src/freehand --version "${version}"
  '';

  # Ensure PYTHONPATH contains Freehand's site-packages so child processes find it
  makeWrapperArgs = [
    "--prefix" "PYTHONPATH" ":" (placeholder "out" + "/lib/python3.12/site-packages")
  ];

  dependencies = [
    python312Packages.prompt-toolkit
    python312Packages.rich
    python312Packages.pillow
  ];

  pythonImportsCheck = [ "freehand" ];

  meta = with lib; {
    description = "A model-directed coding agent harness";
    homepage = "https://github.com/microsoft/FreeHand";
    license = licenses.mit;
    mainProgram = "freehand";
    platforms = [ "x86_64-linux" ];
  };
}
