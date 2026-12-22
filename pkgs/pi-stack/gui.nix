{ lib
, stdenv
, pkg-config
, wrapGAppsHook3
, gtk3
, webkitgtk_4_1
, glib
, curl
}:

stdenv.mkDerivation {
  pname = "pi-stack-gui";
  version = "0.1.0";

  src = ./gui;

  nativeBuildInputs = [ pkg-config wrapGAppsHook3 ];
  buildInputs = [ gtk3 webkitgtk_4_1 glib ];

  buildPhase = ''
    $CC -O2 main.c $(pkg-config --cflags --libs gtk+-3.0 webkit2gtk-4.1) -o pi-stack-webview
  '';

  installPhase = ''
    mkdir -p $out/bin $out/share/applications $out/share/icons/hicolor/scalable/apps

    # Install native webview binary
    cp pi-stack-webview $out/bin/pi-stack-webview

    # Install icon
    cp optchat.svg $out/share/icons/hicolor/scalable/apps/optchat.svg

    # Install desktop entry
    cat << 'EOF' > $out/share/applications/optchat.desktop
[Desktop Entry]
Name=OptChat
GenericName=AI Agent Assistant
Comment=OptChat AI Agent with Pi-Web interface
Exec=optchat-app %U
Icon=optchat
Terminal=false
Type=Application
Categories=Utility;Development;Network;
StartupWMClass=optchat
Keywords=AI;Chat;OptChat;Agent;Coding;
EOF

    # Install app launcher script from template
    substitute optchat-app.sh $out/bin/optchat-app \
      --replace-fail "@curlBin@" "${curl}/bin/curl" \
      --replace-fail "@iconPath@" "$out/share/icons/hicolor/scalable/apps/optchat.svg" \
      --replace-fail "@webviewBin@" "$out/bin/pi-stack-webview"

    chmod +x $out/bin/optchat-app
    ln -sfn optchat-app $out/bin/pi-stack-gui
  '';

  meta = with lib; {
    description = "OptChat native WebKitGTK desktop GUI application";
    license = licenses.mit;
    platforms = [ "x86_64-linux" ];
    mainProgram = "optchat-app";
  };
}
