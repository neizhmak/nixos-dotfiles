{ config, lib, pkgs, inputs ? null, ... }:
let
  cfg = config.portable;
  userHome = config.users.users.${cfg.user}.home;
  python = pkgs.python3.withPackages (p: [
    p.pyyaml
  ]);
  credentials = pkgs.writeText "nixos-credentials.py" (builtins.readFile ../scripts/credentials.py);
  settingsHelper = pkgs.writeText "code-server-settings.py" (builtins.readFile ../scripts/code-server-settings.py);
  keybindingsHelper = pkgs.writeText "code-server-keybindings.py" (builtins.readFile ../scripts/code-server-keybindings.py);
  managedKeybindings = pkgs.writeText "code-server-no-fn-keybindings.json" (builtins.readFile ./code-server-keybindings.json);
  secretsCLI = pkgs.writeShellScriptBin "nixos-secrets" ''
    exec ${python}/bin/python3 ${credentials} --config ${lib.escapeShellArg cfg.codeConfigFile} --key-file ${lib.escapeShellArg cfg.tailscaleAuthKeyFile} --port ${toString cfg.codePort} "$@"
  '';

  monoFont = "'JetBrains Mono', 'IBM Plex Mono', ui-monospace, 'SFMono-Regular', Menlo, Consolas, 'Liberation Mono', monospace";

  darkWorkbench = {
    foreground = "#ededef";
    disabledForeground = "#52525b";
    descriptionForeground = "#8a8a93";
    "icon.foreground" = "#9b9ba4";
    focusBorder = "#52525b";
    "widget.shadow" = "#00000000";
    "widget.border" = "#27272d";
    "scrollbar.shadow" = "#00000000";
    "scrollbarSlider.background" = "#52525b33";
    "scrollbarSlider.hoverBackground" = "#71717a55";
    "scrollbarSlider.activeBackground" = "#a1a1aa77";
    "progressBar.background" = "#a1a1aa";
    "badge.background" = "#27272d";
    "badge.foreground" = "#ededef";
    "textLink.foreground" = "#d4d4d8";
    "textLink.activeForeground" = "#ffffff";
    "textBlockQuote.background" = "#141417";
    "textBlockQuote.border" = "#27272d";
    "textCodeBlock.background" = "#141417";
    "textPreformat.background" = "#18181c";
    "textPreformat.foreground" = "#d4d4d8";
    "textSeparator.foreground" = "#27272d";
    "button.background" = "#ededef";
    "button.foreground" = "#0f0f11";
    "button.hoverBackground" = "#d4d4d8";
    "button.border" = "#27272d";
    "button.secondaryBackground" = "#18181c";
    "button.secondaryForeground" = "#ededef";
    "button.secondaryHoverBackground" = "#27272d";
    "checkbox.background" = "#141417";
    "checkbox.border" = "#27272d";
    "checkbox.foreground" = "#ededef";
    "dropdown.background" = "#141417";
    "dropdown.border" = "#27272d";
    "dropdown.foreground" = "#ededef";
    "dropdown.listBackground" = "#18181c";
    "input.background" = "#141417";
    "input.border" = "#27272d";
    "input.foreground" = "#ededef";
    "input.placeholderForeground" = "#6b6b75";
    "inputOption.activeBackground" = "#27272d";
    "inputOption.activeForeground" = "#ededef";
    "inputOption.activeBorder" = "#52525b";
    "list.activeSelectionBackground" = "#27272d";
    "list.activeSelectionForeground" = "#ededef";
    "list.inactiveSelectionBackground" = "#1c1c20";
    "list.inactiveSelectionForeground" = "#d4d4d8";
    "list.hoverBackground" = "#ffffff0d";
    "list.hoverForeground" = "#ededef";
    "list.dropBackground" = "#27272d";
    "list.focusBackground" = "#27272d";
    "list.focusForeground" = "#ededef";
    "list.focusOutline" = "#52525b";
    "list.highlightForeground" = "#ededef";
    "activityBar.background" = "#141417";
    "activityBar.foreground" = "#ededef";
    "activityBar.inactiveForeground" = "#71717a";
    "activityBar.border" = "#27272d";
    "activityBar.activeBorder" = "#ededef";
    "activityBar.activeFocusBorder" = "#52525b";
    "activityBarTop.activeBorder" = "#ededef";
    "activityBarBadge.background" = "#ededef";
    "activityBarBadge.foreground" = "#0f0f11";
    "sideBar.background" = "#141417";
    "sideBar.foreground" = "#d4d4d8";
    "sideBar.border" = "#27272d";
    "sideBarTitle.foreground" = "#ededef";
    "sideBarSectionHeader.background" = "#141417";
    "sideBarSectionHeader.foreground" = "#9b9ba4";
    "sideBarSectionHeader.border" = "#27272d";
    "sideBarStickyScroll.shadow" = "#00000000";
    "titleBar.activeBackground" = "#141417";
    "titleBar.activeForeground" = "#9b9ba4";
    "titleBar.inactiveBackground" = "#141417";
    "titleBar.inactiveForeground" = "#6b6b75";
    "titleBar.border" = "#27272d";
    "menubar.selectionBackground" = "#27272d";
    "menubar.selectionForeground" = "#ededef";
    "menu.background" = "#18181c";
    "menu.foreground" = "#ededef";
    "menu.selectionBackground" = "#27272d";
    "menu.selectionForeground" = "#ededef";
    "menu.separatorBackground" = "#27272d";
    "menu.border" = "#27272d";
    "commandCenter.background" = "#141417";
    "commandCenter.foreground" = "#d4d4d8";
    "commandCenter.activeBackground" = "#18181c";
    "commandCenter.activeForeground" = "#ededef";
    "commandCenter.border" = "#27272d";
    "commandCenter.activeBorder" = "#52525b";
    "editor.background" = "#0f0f11";
    "editor.foreground" = "#e4e4e7";
    "editorGutter.background" = "#0f0f11";
    "editorLineNumber.foreground" = "#52525b";
    "editorLineNumber.activeForeground" = "#d4d4d8";
    "editorCursor.foreground" = "#ededef";
    "editor.selectionBackground" = "#3f3f4699";
    "editor.inactiveSelectionBackground" = "#27272d99";
    "editor.selectionHighlightBackground" = "#27272d66";
    "editor.wordHighlightBackground" = "#27272d88";
    "editor.wordHighlightStrongBackground" = "#3f3f4688";
    "editor.findMatchBackground" = "#52525b88";
    "editor.findMatchHighlightBackground" = "#3f3f4655";
    "editor.lineHighlightBackground" = "#141417";
    "editorBracketMatch.background" = "#27272d99";
    "editorBracketMatch.border" = "#52525b";
    "editorIndentGuide.background" = "#27272d";
    "editorIndentGuide.activeBackground" = "#3f3f46";
    "editorOverviewRuler.border" = "#00000000";
    "editorOverviewRuler.findMatchForeground" = "#a1a1aa66";
    "editorStickyScroll.background" = "#0f0f11";
    "editorStickyScroll.border" = "#27272d";
    "editorStickyScroll.shadow" = "#00000000";
    "editorWidget.background" = "#18181c";
    "editorWidget.border" = "#27272d";
    "editorWidget.foreground" = "#ededef";
    "editorSuggestWidget.background" = "#18181c";
    "editorSuggestWidget.border" = "#27272d";
    "editorSuggestWidget.foreground" = "#d4d4d8";
    "editorSuggestWidget.highlightForeground" = "#ededef";
    "editorSuggestWidget.selectedBackground" = "#27272d";
    "editorHoverWidget.background" = "#18181c";
    "editorHoverWidget.border" = "#27272d";
    "peekView.border" = "#27272d";
    "peekViewEditor.background" = "#141417";
    "peekViewResult.background" = "#141417";
    "peekViewResult.selectionBackground" = "#27272d";
    "peekViewTitle.background" = "#18181c";
    "panel.background" = "#141417";
    "panel.border" = "#27272d";
    "panelStickyScroll.shadow" = "#00000000";
    "panelTitle.activeBorder" = "#ededef";
    "panelTitle.activeForeground" = "#ededef";
    "panelTitle.inactiveForeground" = "#71717a";
    "statusBar.background" = "#141417";
    "statusBar.foreground" = "#8a8a93";
    "statusBar.border" = "#27272d";
    "statusBar.focusBorder" = "#52525b";
    "statusBar.debuggingBackground" = "#27272d";
    "statusBar.debuggingForeground" = "#ededef";
    "statusBar.noFolderBackground" = "#141417";
    "statusBar.noFolderForeground" = "#8a8a93";
    "statusBarItem.activeBackground" = "#27272d";
    "statusBarItem.hoverBackground" = "#1c1c20";
    "statusBarItem.focusBorder" = "#52525b";
    "statusBarItem.prominentBackground" = "#27272d";
    "statusBarItem.prominentForeground" = "#ededef";
    "statusBarItem.prominentHoverBackground" = "#3f3f46";
    "tab.activeBackground" = "#0f0f11";
    "tab.activeForeground" = "#ededef";
    "tab.activeBorder" = "#0f0f11";
    "tab.activeBorderTop" = "#ededef";
    "tab.inactiveBackground" = "#141417";
    "tab.inactiveForeground" = "#71717a";
    "tab.unfocusedActiveBackground" = "#0f0f11";
    "tab.unfocusedActiveForeground" = "#a1a1aa";
    "tab.unfocusedInactiveBackground" = "#141417";
    "tab.unfocusedInactiveForeground" = "#52525b";
    "tab.hoverBackground" = "#0f0f11";
    "tab.hoverForeground" = "#ededef";
    "tab.border" = "#27272d";
    "tab.lastPinnedBorder" = "#27272d";
    "editorGroupHeader.tabsBackground" = "#141417";
    "editorGroupHeader.tabsBorder" = "#27272d";
    "editorGroup.border" = "#27272d";
    "breadcrumb.background" = "#0f0f11";
    "breadcrumb.foreground" = "#71717a";
    "breadcrumb.focusForeground" = "#ededef";
    "breadcrumb.activeSelectionForeground" = "#ededef";
    "breadcrumbPicker.background" = "#18181c";
    "notificationCenter.border" = "#27272d";
    "notificationCenterHeader.background" = "#18181c";
    "notificationCenterHeader.foreground" = "#ededef";
    "notificationToast.border" = "#27272d";
    "notifications.background" = "#18181c";
    "notifications.border" = "#27272d";
    "notifications.foreground" = "#ededef";
    "notificationLink.foreground" = "#d4d4d8";
    "pickerGroup.border" = "#27272d";
    "pickerGroup.foreground" = "#9b9ba4";
    "quickInput.background" = "#18181c";
    "quickInput.border" = "#27272d";
    "quickInput.foreground" = "#ededef";
    "quickInputTitle.background" = "#18181c";
    "quickInputList.focusBackground" = "#27272d";
    "quickInputList.focusForeground" = "#ededef";
    "quickInputList.focusIconForeground" = "#ededef";
    "quickInputList.hoverBackground" = "#1c1c20";
    "terminal.background" = "#141417";
    "terminal.foreground" = "#e4e4e7";
    "terminal.border" = "#27272d";
    "terminal.selectionBackground" = "#3f3f4699";
    "terminal.tab.activeBorder" = "#ededef";
    "terminalCursor.foreground" = "#ededef";
    "terminalCursor.background" = "#141417";
    "toolbar.hoverBackground" = "#ffffff10";
  };

  lightWorkbench = {
    foreground = "#18181b";
    disabledForeground = "#a1a1aa";
    descriptionForeground = "#71717a";
    "icon.foreground" = "#5b5b61";
    focusBorder = "#a1a1aa";
    "widget.shadow" = "#00000000";
    "widget.border" = "#e4e4e7";
    "scrollbar.shadow" = "#00000000";
    "scrollbarSlider.background" = "#a1a1aa33";
    "scrollbarSlider.hoverBackground" = "#71717a55";
    "scrollbarSlider.activeBackground" = "#52525b77";
    "progressBar.background" = "#52525b";
    "badge.background" = "#e4e4e7";
    "badge.foreground" = "#18181b";
    "textLink.foreground" = "#27272a";
    "textLink.activeForeground" = "#000000";
    "textBlockQuote.background" = "#f7f7f8";
    "textBlockQuote.border" = "#e4e4e7";
    "textCodeBlock.background" = "#f7f7f8";
    "textPreformat.background" = "#f4f4f5";
    "textPreformat.foreground" = "#3f3f46";
    "textSeparator.foreground" = "#e4e4e7";
    "button.background" = "#18181b";
    "button.foreground" = "#ffffff";
    "button.hoverBackground" = "#27272a";
    "button.border" = "#18181b";
    "button.secondaryBackground" = "#f4f4f5";
    "button.secondaryForeground" = "#18181b";
    "button.secondaryHoverBackground" = "#e4e4e7";
    "checkbox.background" = "#f7f7f8";
    "checkbox.border" = "#e4e4e7";
    "checkbox.foreground" = "#18181b";
    "dropdown.background" = "#ffffff";
    "dropdown.border" = "#e4e4e7";
    "dropdown.foreground" = "#18181b";
    "dropdown.listBackground" = "#ffffff";
    "input.background" = "#ffffff";
    "input.border" = "#e4e4e7";
    "input.foreground" = "#18181b";
    "input.placeholderForeground" = "#a1a1aa";
    "inputOption.activeBackground" = "#e4e4e7";
    "inputOption.activeForeground" = "#18181b";
    "inputOption.activeBorder" = "#a1a1aa";
    "list.activeSelectionBackground" = "#e4e4e7";
    "list.activeSelectionForeground" = "#18181b";
    "list.inactiveSelectionBackground" = "#f0f0f2";
    "list.inactiveSelectionForeground" = "#18181b";
    "list.hoverBackground" = "#18181b0d";
    "list.hoverForeground" = "#18181b";
    "list.dropBackground" = "#e4e4e7";
    "list.focusBackground" = "#e4e4e7";
    "list.focusForeground" = "#18181b";
    "list.focusOutline" = "#a1a1aa";
    "list.highlightForeground" = "#18181b";
    "activityBar.background" = "#f7f7f8";
    "activityBar.foreground" = "#18181b";
    "activityBar.inactiveForeground" = "#71717a";
    "activityBar.border" = "#e4e4e7";
    "activityBar.activeBorder" = "#18181b";
    "activityBar.activeFocusBorder" = "#a1a1aa";
    "activityBarTop.activeBorder" = "#18181b";
    "activityBarBadge.background" = "#18181b";
    "activityBarBadge.foreground" = "#ffffff";
    "sideBar.background" = "#f7f7f8";
    "sideBar.foreground" = "#3f3f46";
    "sideBar.border" = "#e4e4e7";
    "sideBarTitle.foreground" = "#18181b";
    "sideBarSectionHeader.background" = "#f7f7f8";
    "sideBarSectionHeader.foreground" = "#71717a";
    "sideBarSectionHeader.border" = "#e4e4e7";
    "sideBarStickyScroll.shadow" = "#00000000";
    "titleBar.activeBackground" = "#f7f7f8";
    "titleBar.activeForeground" = "#71717a";
    "titleBar.inactiveBackground" = "#f7f7f8";
    "titleBar.inactiveForeground" = "#a1a1aa";
    "titleBar.border" = "#e4e4e7";
    "menubar.selectionBackground" = "#f0f0f2";
    "menubar.selectionForeground" = "#18181b";
    "menu.background" = "#ffffff";
    "menu.foreground" = "#18181b";
    "menu.selectionBackground" = "#f0f0f2";
    "menu.selectionForeground" = "#18181b";
    "menu.separatorBackground" = "#e4e4e7";
    "menu.border" = "#e4e4e7";
    "commandCenter.background" = "#ffffff";
    "commandCenter.foreground" = "#18181b";
    "commandCenter.activeBackground" = "#f0f0f2";
    "commandCenter.activeForeground" = "#18181b";
    "commandCenter.border" = "#e4e4e7";
    "commandCenter.activeBorder" = "#a1a1aa";
    "editor.background" = "#ffffff";
    "editor.foreground" = "#18181b";
    "editorGutter.background" = "#ffffff";
    "editorLineNumber.foreground" = "#a1a1aa";
    "editorLineNumber.activeForeground" = "#18181b";
    "editorCursor.foreground" = "#18181b";
    "editor.selectionBackground" = "#d4d4d888";
    "editor.inactiveSelectionBackground" = "#e4e4e788";
    "editor.selectionHighlightBackground" = "#d4d4d855";
    "editor.wordHighlightBackground" = "#e4e4e788";
    "editor.wordHighlightStrongBackground" = "#d4d4d888";
    "editor.findMatchBackground" = "#a1a1aa66";
    "editor.findMatchHighlightBackground" = "#d4d4d855";
    "editor.lineHighlightBackground" = "#f7f7f8";
    "editorBracketMatch.background" = "#e4e4e799";
    "editorBracketMatch.border" = "#a1a1aa";
    "editorIndentGuide.background" = "#f0f0f2";
    "editorIndentGuide.activeBackground" = "#d4d4d8";
    "editorOverviewRuler.border" = "#00000000";
    "editorOverviewRuler.findMatchForeground" = "#71717a66";
    "editorStickyScroll.background" = "#ffffff";
    "editorStickyScroll.border" = "#e4e4e7";
    "editorStickyScroll.shadow" = "#00000000";
    "editorWidget.background" = "#ffffff";
    "editorWidget.border" = "#e4e4e7";
    "editorWidget.foreground" = "#18181b";
    "editorSuggestWidget.background" = "#ffffff";
    "editorSuggestWidget.border" = "#e4e4e7";
    "editorSuggestWidget.foreground" = "#3f3f46";
    "editorSuggestWidget.highlightForeground" = "#18181b";
    "editorSuggestWidget.selectedBackground" = "#f0f0f2";
    "editorHoverWidget.background" = "#ffffff";
    "editorHoverWidget.border" = "#e4e4e7";
    "peekView.border" = "#e4e4e7";
    "peekViewEditor.background" = "#f7f7f8";
    "peekViewResult.background" = "#f7f7f8";
    "peekViewResult.selectionBackground" = "#e4e4e7";
    "peekViewTitle.background" = "#f7f7f8";
    "panel.background" = "#f7f7f8";
    "panel.border" = "#e4e4e7";
    "panelStickyScroll.shadow" = "#00000000";
    "panelTitle.activeBorder" = "#18181b";
    "panelTitle.activeForeground" = "#18181b";
    "panelTitle.inactiveForeground" = "#71717a";
    "statusBar.background" = "#f7f7f8";
    "statusBar.foreground" = "#71717a";
    "statusBar.border" = "#e4e4e7";
    "statusBar.focusBorder" = "#a1a1aa";
    "statusBar.debuggingBackground" = "#e4e4e7";
    "statusBar.debuggingForeground" = "#18181b";
    "statusBar.noFolderBackground" = "#f7f7f8";
    "statusBar.noFolderForeground" = "#71717a";
    "statusBarItem.activeBackground" = "#e4e4e7";
    "statusBarItem.hoverBackground" = "#f0f0f2";
    "statusBarItem.focusBorder" = "#a1a1aa";
    "statusBarItem.prominentBackground" = "#e4e4e7";
    "statusBarItem.prominentForeground" = "#18181b";
    "statusBarItem.prominentHoverBackground" = "#d4d4d8";
    "statusBarItem.prominentHoverForeground" = "#18181b";
    "tab.activeBackground" = "#ffffff";
    "tab.activeForeground" = "#18181b";
    "tab.activeBorder" = "#ffffff";
    "tab.activeBorderTop" = "#18181b";
    "tab.inactiveBackground" = "#f7f7f8";
    "tab.inactiveForeground" = "#71717a";
    "tab.unfocusedActiveBackground" = "#f7f7f8";
    "tab.unfocusedActiveForeground" = "#5b5b61";
    "tab.unfocusedInactiveBackground" = "#f7f7f8";
    "tab.unfocusedInactiveForeground" = "#a1a1aa";
    "editorGroupHeader.tabsBackground" = "#f7f7f8";
    "editorGroupHeader.tabsBorder" = "#e4e4e7";
    "editorGroup.border" = "#e4e4e7";
    "breadcrumb.background" = "#ffffff";
    "breadcrumb.foreground" = "#71717a";
    "breadcrumb.focusForeground" = "#18181b";
    "breadcrumb.activeSelectionForeground" = "#18181b";
    "breadcrumbPicker.background" = "#ffffff";
    "notificationCenter.border" = "#e4e4e7";
    "notificationCenterHeader.background" = "#f7f7f8";
    "notificationCenterHeader.foreground" = "#18181b";
    "notificationToast.border" = "#e4e4e7";
    "notifications.background" = "#f7f7f8";
    "notifications.border" = "#e4e4e7";
    "notifications.foreground" = "#18181b";
    "notificationLink.foreground" = "#27272a";
    "pickerGroup.border" = "#e4e4e7";
    "pickerGroup.foreground" = "#71717a";
    "quickInput.background" = "#ffffff";
    "quickInput.border" = "#e4e4e7";
    "quickInput.foreground" = "#18181b";
    "quickInputTitle.background" = "#f7f7f8";
    "quickInputList.focusBackground" = "#e4e4e7";
    "quickInputList.focusForeground" = "#18181b";
    "quickInputList.focusIconForeground" = "#18181b";
    "quickInputList.hoverBackground" = "#f0f0f2";
    "terminal.background" = "#f7f7f8";
    "terminal.foreground" = "#18181b";
    "terminal.border" = "#e4e4e7";
    "terminal.selectionBackground" = "#d4d4d888";
    "terminal.tab.activeBorder" = "#18181b";
    "terminalCursor.foreground" = "#18181b";
    "terminalCursor.background" = "#f7f7f8";
    "toolbar.hoverBackground" = "#18181b0d";
  };

  managedSettings = pkgs.writeText "code-server-minimal-settings.json" (builtins.toJSON {
    "window.autoDetectColorScheme" = true;
    "workbench.preferredDarkColorTheme" = "Dark 2026";
    "workbench.preferredLightColorTheme" = "Light 2026";
    "workbench.iconTheme" = "vs-minimal";
    "workbench.activityBar.location" = "hidden";
    "workbench.statusBar.visible" = false;
    "workbench.layoutControl.enabled" = false;
    "window.commandCenter" = false;
    "window.menuBarVisibility" = "compact";
    "workbench.startupEditor" = "none";
    "workbench.tips.enabled" = false;
    "workbench.editor.empty.hint" = "hidden";
    "workbench.editor.showTabs" = "multiple";
    "workbench.editor.tabActionCloseVisibility" = false;
    "workbench.editor.editorActionsLocation" = "hidden";
    "workbench.tree.renderIndentGuides" = "none";
    "workbench.tree.indent" = 12;
    "explorer.compactFolders" = true;
    "explorer.decorations.colors" = false;
    "explorer.decorations.badges" = false;
    "problems.decorations.enabled" = false;
    "breadcrumbs.enabled" = false;
    "editor.minimap.enabled" = false;
    "editor.stickyScroll.enabled" = false;
    "editor.renderLineHighlight" = "none";
    "editor.renderWhitespace" = "selection";
    "editor.guides.indentation" = false;
    "editor.guides.bracketPairs" = false;
    "editor.bracketPairColorization.enabled" = false;
    "editor.occurrencesHighlight" = "off";
    "editor.selectionHighlight" = false;
    "editor.glyphMargin" = false;
    "editor.showFoldingControls" = "mouseover";
    "editor.overviewRulerBorder" = false;
    "editor.hideCursorInOverviewRuler" = true;
    "editor.roundedSelection" = false;
    "editor.fontFamily" = monoFont;
    "editor.fontLigatures" = false;
    "editor.lineHeight" = 1.55;
    "editor.padding.top" = 12;
    "editor.padding.bottom" = 12;
    "editor.cursorBlinking" = "solid";
    "editor.scrollbar.verticalScrollbarSize" = 6;
    "editor.scrollbar.horizontalScrollbarSize" = 6;
    "terminal.integrated.fontFamily" = monoFont;
    "terminal.integrated.lineHeight" = 1.35;
    "terminal.integrated.cursorStyle" = "underline";
    "terminal.integrated.cursorBlinking" = false;
    "terminal.integrated.localEchoEnabled" = "on";
    "terminal.integrated.localEchoLatencyThreshold" = 0;
    "terminal.integrated.localEchoStyle" = "dim";
    "workbench.colorCustomizations" = {
      "[Dark 2026]" = darkWorkbench;
      "[Light 2026]" = lightWorkbench;
    };
    "editor.tokenColorCustomizations" = {
      "[Dark 2026]" = {
        comments = "#6b6b75";
        keywords = "#e5a0cb";
        strings = "#8bc7a3";
        numbers = "#d7b87a";
        functions = "#baa7ed";
        types = "#89bddd";
        variables = "#e4e4e7";
      };
      "[Light 2026]" = {
        comments = "#71717a";
        keywords = "#a33b75";
        strings = "#26734d";
        numbers = "#956218";
        functions = "#6550ad";
        types = "#28618b";
        variables = "#18181b";
      };
    };
    "editor.semanticTokenColorCustomizations" = {
      "[Dark 2026]" = { enabled = false; };
      "[Light 2026]" = { enabled = false; };
    };
  });

  globalCss = pkgs.writeText "code-server-minimal-global.css" ''
    :root {
      --bg: #ffffff;
      --surface: #f7f7f8;
      --ink: #18181b;
      --muted: #71717a;
      --rule: #e4e4e7;
      --focus: #a1a1aa;
      --btn-bg: #18181b;
      --btn-ink: #ffffff;
      --btn-hover: #27272a;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "Inter", "Helvetica Neue", sans-serif;
      --mono: "JetBrains Mono", "IBM Plex Mono", ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
      color-scheme: light;
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f0f11;
        --surface: #141417;
        --ink: #ededef;
        --muted: #8a8a93;
        --rule: #27272d;
        --focus: #52525b;
        --btn-bg: #ededef;
        --btn-ink: #0f0f11;
        --btn-hover: #d4d4d8;
        color-scheme: dark;
      }
    }

    * {
      box-sizing: border-box;
    }

    html,
    body,
    #root {
      height: 100%;
      width: 100%;
      margin: 0;
    }

    body {
      background: var(--bg);
      color: var(--ink);
      font: 14px/1.55 var(--sans);
      -webkit-font-smoothing: antialiased;
      overflow: hidden;
    }

    input,
    button {
      font: inherit;
      line-height: 1.2;
    }

    .-button {
      background: var(--btn-bg);
      border: 1px solid var(--btn-bg);
      border-radius: 6px;
      color: var(--btn-ink);
      cursor: pointer;
      font-size: 13px;
      font-weight: 500;
      padding: 11px 16px;
      text-decoration: none;
      transition: background 0.12s ease, border-color 0.12s ease;
    }

    .-button:hover {
      background: var(--btn-hover);
      border-color: var(--btn-hover);
    }

    .-button:focus-visible {
      outline: 2px solid var(--focus);
      outline-offset: 2px;
    }

    .center-container {
      align-items: center;
      display: flex;
      flex-direction: column;
      justify-content: center;
      min-height: 100%;
      padding: 24px;
      width: 100%;
    }

    .card-box {
      background: var(--surface);
      border: 1px solid var(--rule);
      border-radius: 8px;
      box-shadow: none;
      max-width: 420px;
      width: 100%;
    }

    .card-box > .header {
      border-bottom: 1px solid var(--rule);
      padding: 22px 24px 18px;
    }

    .card-box > .header > .main {
      color: var(--ink);
      font: 500 15px/1.35 var(--mono);
      letter-spacing: -0.01em;
      margin: 0;
    }

    .card-box > .header > .sub {
      color: var(--muted);
      font-size: 13px;
      margin-top: 6px;
    }

    .card-box > .content {
      padding: 20px 24px 24px;
    }

    .card-box > .content > .none {
      margin: 2px 0;
    }

    .card-box + .card-box {
      margin-top: 20px;
    }

    canvas {
      top: 0;
      left: 0;
    }
  '';

  loginCss = pkgs.writeText "code-server-minimal-login.css" ''
    body {
      min-height: 480px;
      min-width: 300px;
      overflow: auto;
    }

    .login-form {
      display: flex;
      flex-direction: column;
      flex: 1;
      justify-content: center;
    }

    .login-form > .field {
      display: flex;
      flex-direction: row;
      gap: 10px;
      width: 100%;
    }

    @media (max-width: 480px) {
      .login-form > .field {
        flex-direction: column;
      }
    }

    .login-form > .error {
      border-top: 1px solid var(--rule);
      color: #dc2626;
      font: 12px/1.4 var(--mono);
      margin-top: 14px;
      padding-top: 12px;
    }

    @media (prefers-color-scheme: dark) {
      .login-form > .error {
        color: #f87171;
      }
    }

    .login-form > .field > .password {
      background: var(--bg);
      border: 1px solid var(--rule);
      border-radius: 6px;
      color: var(--ink);
      flex: 1;
      font: 13px/1.2 var(--mono);
      min-width: 0;
      padding: 11px 12px;
    }

    .login-form > .field > .password::placeholder {
      color: var(--muted);
    }

    .login-form > .field > .password:focus {
      border-color: var(--focus);
      outline: none;
    }

    .login-form > .user {
      display: none;
    }

    .login-form > .field > .submit {
      font-family: var(--mono);
      text-transform: lowercase;
      white-space: nowrap;
    }

    input {
      -webkit-appearance: none;
    }
  '';

  errorCss = pkgs.writeText "code-server-minimal-error.css" ''
    .error-display {
      max-width: 420px;
      padding: 24px;
      text-align: center;
    }

    .error-display > .header {
      color: var(--ink);
      font: 500 4rem/1 var(--mono);
      letter-spacing: -0.04em;
      margin: 0;
    }

    .error-display > .body {
      color: var(--muted);
      font-size: 14px;
      margin-top: 12px;
    }

    .error-display > .links {
      margin-top: 20px;
    }

    .error-display > .links > .link {
      border: 1px solid var(--rule);
      border-radius: 6px;
      color: var(--ink);
      display: inline-block;
      font: 12px/1 var(--mono);
      padding: 8px 14px;
      text-decoration: none;
    }

    .error-display > .links > .link:hover {
      background: var(--surface);
    }

    .error-display .success {
      color: var(--ink);
    }
  '';

  baseCodeServer = if (inputs != null && inputs ? nixpkgs-stable)
    then inputs.nixpkgs-stable.legacyPackages.${pkgs.stdenv.hostPlatform.system}.code-server
    else pkgs.code-server;

  minimalCodeServer = pkgs.runCommand "code-server-minimal-${baseCodeServer.version}" {
    meta = (baseCodeServer.meta or {}) // { mainProgram = "code-server"; };
  } ''
    mkdir -p "$out/bin" "$out/libexec/code-server"
    for item in "${baseCodeServer}/libexec/code-server"/*; do
      name="$(basename "$item")"
      if [ "$name" = "out" ] || [ "$name" = "src" ]; then
        cp -r "$item" "$out/libexec/code-server/$name"
        chmod -R u+w "$out/libexec/code-server/$name"
      else
        ln -s "$item" "$out/libexec/code-server/$name"
      fi
    done

    cp -f ${globalCss} "$out/libexec/code-server/src/browser/pages/global.css"
    cp -f ${loginCss} "$out/libexec/code-server/src/browser/pages/login.css"
    cp -f ${errorCss} "$out/libexec/code-server/src/browser/pages/error.css"

    sed "s|${baseCodeServer}/libexec/code-server|$out/libexec/code-server|g" \
      "${baseCodeServer}/bin/code-server" > "$out/bin/code-server"
    chmod +x "$out/bin/code-server"
  '';
in {
  environment.systemPackages = [ secretsCLI ];
  services.code-server = {
    enable = true;
    package = minimalCodeServer;
    user = cfg.user;
    group = "users";
    host = "127.0.0.1";
    port = cfg.codePort;
    auth = "password";
    # A runtime string: the secret is NOT read into /nix/store.
    extraArguments = [ "--config" cfg.codeConfigFile ];
    disableTelemetry = true;
    disableUpdateCheck = true;
  };
  systemd.services.code-server.environment = {
    NODE_OPTIONS = "--max-old-space-size=512";
  };
  systemd.services.code-server.restartTriggers = [ managedSettings managedKeybindings ];
  systemd.services.code-server.preStart = ''
    ${python}/bin/python3 ${credentials} --config ${lib.escapeShellArg cfg.codeConfigFile} --key-file ${lib.escapeShellArg cfg.tailscaleAuthKeyFile} --port ${toString cfg.codePort} ensure-code
    ${python}/bin/python3 ${settingsHelper} --path ${lib.escapeShellArg "${userHome}/.local/share/code-server/User/settings.json"} --managed ${managedSettings}
    ${python}/bin/python3 ${keybindingsHelper} --path ${lib.escapeShellArg "${userHome}/.local/share/code-server/User/keybindings.json"} --managed ${managedKeybindings}
  '';
}
