{ config, lib, pkgs, inputs ? null, ... }:
let
  cfg = config.portable;
  userHome = config.users.users.${cfg.user}.home;
  python = pkgs.python3.withPackages (p: [
    p.pyyaml
  ]);
  credentials = pkgs.writeText "nixos-credentials.py" (builtins.readFile ../scripts/credentials.py);
  settingsHelper = pkgs.writeText "code-server-settings.py" (builtins.readFile ../scripts/code-server-settings.py);
  secretsCLI = pkgs.writeShellScriptBin "nixos-secrets" ''
    exec ${python}/bin/python3 ${credentials} --config ${lib.escapeShellArg cfg.codeConfigFile} --key-file ${lib.escapeShellArg cfg.tailscaleAuthKeyFile} --port ${toString cfg.codePort} "$@"
  '';

  monoFont = "'JetBrains Mono', ui-monospace, 'SFMono-Regular', Menlo, Consolas, 'Liberation Mono', monospace";

  fontFacesCss = ''
    @font-face {
      font-family: "JetBrains Mono";
      font-style: normal;
      font-weight: 400;
      font-display: swap;
      src: url("../media/fonts/JetBrainsMono-Regular.ttf") format("truetype");
    }
    @font-face {
      font-family: "JetBrains Mono";
      font-style: italic;
      font-weight: 400;
      font-display: swap;
      src: url("../media/fonts/JetBrainsMono-Italic.ttf") format("truetype");
    }
    @font-face {
      font-family: "JetBrains Mono";
      font-style: normal;
      font-weight: 500;
      font-display: swap;
      src: url("../media/fonts/JetBrainsMono-Medium.ttf") format("truetype");
    }
    @font-face {
      font-family: "JetBrains Mono";
      font-style: normal;
      font-weight: 600;
      font-display: swap;
      src: url("../media/fonts/JetBrainsMono-SemiBold.ttf") format("truetype");
    }
    @font-face {
      font-family: "JetBrains Mono";
      font-style: normal;
      font-weight: 700;
      font-display: swap;
      src: url("../media/fonts/JetBrainsMono-Bold.ttf") format("truetype");
    }
    @font-face {
      font-family: "JetBrains Mono";
      font-style: italic;
      font-weight: 700;
      font-display: swap;
      src: url("../media/fonts/JetBrainsMono-BoldItalic.ttf") format("truetype");
    }
  '';

  darkWorkbench = {
    foreground = "#f4f4f5";
    disabledForeground = "#52525b";
    descriptionForeground = "#a1a1a8";
    errorForeground = "#d98c8c";
    "icon.foreground" = "#a1a1a8";
    focusBorder = "#52525b";
    "widget.shadow" = "#00000000";
    "widget.border" = "#26262a";
    "scrollbar.shadow" = "#00000000";
    "scrollbarSlider.background" = "#52525b33";
    "scrollbarSlider.hoverBackground" = "#71717a55";
    "scrollbarSlider.activeBackground" = "#a1a1a877";
    "progressBar.background" = "#f4f4f5";
    "badge.background" = "#26262a";
    "badge.foreground" = "#f4f4f5";
    "textLink.foreground" = "#e4e4e7";
    "textLink.activeForeground" = "#ffffff";
    "textBlockQuote.background" = "#111113";
    "textBlockQuote.border" = "#26262a";
    "textCodeBlock.background" = "#111113";
    "textPreformat.background" = "#141417";
    "textPreformat.foreground" = "#e4e4e7";
    "textSeparator.foreground" = "#26262a";
    "button.background" = "#f4f4f5";
    "button.foreground" = "#0b0b0c";
    "button.hoverBackground" = "#d4d4d8";
    "button.border" = "#f4f4f5";
    "button.secondaryBackground" = "#141417";
    "button.secondaryForeground" = "#f4f4f5";
    "button.secondaryHoverBackground" = "#26262a";
    "checkbox.background" = "#111113";
    "checkbox.border" = "#26262a";
    "checkbox.foreground" = "#f4f4f5";
    "dropdown.background" = "#111113";
    "dropdown.border" = "#26262a";
    "dropdown.foreground" = "#f4f4f5";
    "dropdown.listBackground" = "#141417";
    "input.background" = "#0b0b0c";
    "input.border" = "#26262a";
    "input.foreground" = "#f4f4f5";
    "input.placeholderForeground" = "#6e6e77";
    "inputOption.activeBackground" = "#26262a";
    "inputOption.activeForeground" = "#f4f4f5";
    "inputOption.activeBorder" = "#52525b";
    "list.activeSelectionBackground" = "#26262a";
    "list.activeSelectionForeground" = "#f4f4f5";
    "list.inactiveSelectionBackground" = "#18181b";
    "list.inactiveSelectionForeground" = "#d4d4d8";
    "list.hoverBackground" = "#ffffff0a";
    "list.hoverForeground" = "#f4f4f5";
    "list.dropBackground" = "#26262a";
    "list.focusBackground" = "#26262a";
    "list.focusForeground" = "#f4f4f5";
    "list.focusOutline" = "#52525b";
    "list.highlightForeground" = "#ffffff";
    "list.errorForeground" = "#d98c8c";
    "list.warningForeground" = "#cbb88a";
    "activityBar.background" = "#111113";
    "activityBar.foreground" = "#f4f4f5";
    "activityBar.inactiveForeground" = "#6e6e77";
    "activityBar.border" = "#26262a";
    "activityBar.activeBorder" = "#f4f4f5";
    "activityBar.activeFocusBorder" = "#52525b";
    "activityBarTop.foreground" = "#f4f4f5";
    "activityBarTop.inactiveForeground" = "#6e6e77";
    "activityBarTop.activeBorder" = "#f4f4f5";
    "activityBarTop.background" = "#111113";
    "activityBarBadge.background" = "#f4f4f5";
    "activityBarBadge.foreground" = "#0b0b0c";
    "sideBar.background" = "#111113";
    "sideBar.foreground" = "#d4d4d8";
    "sideBar.border" = "#26262a";
    "sideBarTitle.foreground" = "#f4f4f5";
    "sideBarSectionHeader.background" = "#111113";
    "sideBarSectionHeader.foreground" = "#a1a1a8";
    "sideBarSectionHeader.border" = "#26262a";
    "sideBarStickyScroll.shadow" = "#00000000";
    "titleBar.activeBackground" = "#111113";
    "titleBar.activeForeground" = "#a1a1a8";
    "titleBar.inactiveBackground" = "#111113";
    "titleBar.inactiveForeground" = "#6e6e77";
    "titleBar.border" = "#26262a";
    "menubar.selectionBackground" = "#26262a";
    "menubar.selectionForeground" = "#f4f4f5";
    "menu.background" = "#141417";
    "menu.foreground" = "#f4f4f5";
    "menu.selectionBackground" = "#26262a";
    "menu.selectionForeground" = "#f4f4f5";
    "menu.separatorBackground" = "#26262a";
    "menu.border" = "#26262a";
    "commandCenter.background" = "#111113";
    "commandCenter.foreground" = "#d4d4d8";
    "commandCenter.activeBackground" = "#141417";
    "commandCenter.activeForeground" = "#f4f4f5";
    "commandCenter.border" = "#26262a";
    "commandCenter.activeBorder" = "#52525b";
    "editor.background" = "#0b0b0c";
    "editor.foreground" = "#e4e4e7";
    "editorGutter.background" = "#0b0b0c";
    "editorGutter.addedBackground" = "#8fb59b";
    "editorGutter.modifiedBackground" = "#cbb88a";
    "editorGutter.deletedBackground" = "#d98c8c";
    "editorLineNumber.foreground" = "#52525b";
    "editorLineNumber.activeForeground" = "#e4e4e7";
    "editorCursor.foreground" = "#f4f4f5";
    "editor.selectionBackground" = "#2e2e34cc";
    "editor.inactiveSelectionBackground" = "#26262a99";
    "editor.selectionHighlightBackground" = "#26262a66";
    "editor.wordHighlightBackground" = "#26262a88";
    "editor.wordHighlightStrongBackground" = "#3f3f4688";
    "editor.findMatchBackground" = "#52525b99";
    "editor.findMatchHighlightBackground" = "#3f3f4655";
    "editor.lineHighlightBackground" = "#111113";
    "editorError.foreground" = "#d98c8c";
    "editorWarning.foreground" = "#cbb88a";
    "editorInfo.foreground" = "#a1a1a8";
    "editorBracketMatch.background" = "#26262a99";
    "editorBracketMatch.border" = "#52525b";
    "editorIndentGuide.background" = "#26262a";
    "editorIndentGuide.activeBackground" = "#3f3f46";
    "editorOverviewRuler.border" = "#00000000";
    "editorOverviewRuler.findMatchForeground" = "#a1a1a866";
    "editorStickyScroll.background" = "#0b0b0c";
    "editorStickyScroll.border" = "#26262a";
    "editorStickyScroll.shadow" = "#00000000";
    "editorWidget.background" = "#141417";
    "editorWidget.border" = "#26262a";
    "editorWidget.foreground" = "#f4f4f5";
    "editorSuggestWidget.background" = "#141417";
    "editorSuggestWidget.border" = "#26262a";
    "editorSuggestWidget.foreground" = "#d4d4d8";
    "editorSuggestWidget.highlightForeground" = "#ffffff";
    "editorSuggestWidget.selectedBackground" = "#26262a";
    "editorHoverWidget.background" = "#141417";
    "editorHoverWidget.border" = "#26262a";
    "diffEditor.insertedLineBackground" = "#1f2a2288";
    "diffEditor.insertedTextBackground" = "#8fb59b33";
    "diffEditor.removedLineBackground" = "#2c1d1d88";
    "diffEditor.removedTextBackground" = "#d98c8c33";
    "gitDecoration.addedResourceForeground" = "#8fb59b";
    "gitDecoration.untrackedResourceForeground" = "#8fb59b";
    "gitDecoration.modifiedResourceForeground" = "#cbb88a";
    "gitDecoration.stageModifiedResourceForeground" = "#cbb88a";
    "gitDecoration.deletedResourceForeground" = "#d98c8c";
    "gitDecoration.stageDeletedResourceForeground" = "#d98c8c";
    "gitDecoration.conflictingResourceForeground" = "#d98c8c";
    "gitDecoration.ignoredResourceForeground" = "#6e6e77";
    "peekView.border" = "#26262a";
    "peekViewEditor.background" = "#111113";
    "peekViewResult.background" = "#111113";
    "peekViewResult.selectionBackground" = "#26262a";
    "peekViewTitle.background" = "#141417";
    "panel.background" = "#111113";
    "panel.border" = "#26262a";
    "panelStickyScroll.shadow" = "#00000000";
    "panelTitle.activeBorder" = "#f4f4f5";
    "panelTitle.activeForeground" = "#f4f4f5";
    "panelTitle.inactiveForeground" = "#6e6e77";
    "statusBar.background" = "#111113";
    "statusBar.foreground" = "#a1a1a8";
    "statusBar.border" = "#26262a";
    "statusBar.focusBorder" = "#52525b";
    "statusBar.debuggingBackground" = "#26262a";
    "statusBar.debuggingForeground" = "#f4f4f5";
    "statusBar.noFolderBackground" = "#111113";
    "statusBar.noFolderForeground" = "#a1a1a8";
    "statusBarItem.activeBackground" = "#26262a";
    "statusBarItem.hoverBackground" = "#1c1c20";
    "statusBarItem.focusBorder" = "#52525b";
    "statusBarItem.prominentBackground" = "#26262a";
    "statusBarItem.prominentForeground" = "#f4f4f5";
    "statusBarItem.prominentHoverBackground" = "#3f3f46";
    "tab.activeBackground" = "#0b0b0c";
    "tab.activeForeground" = "#f4f4f5";
    "tab.activeBorder" = "#0b0b0c";
    "tab.activeBorderTop" = "#f4f4f5";
    "tab.inactiveBackground" = "#111113";
    "tab.inactiveForeground" = "#6e6e77";
    "tab.unfocusedActiveBackground" = "#0b0b0c";
    "tab.unfocusedActiveForeground" = "#a1a1a8";
    "tab.unfocusedActiveBorderTop" = "#26262a";
    "tab.unfocusedInactiveBackground" = "#111113";
    "tab.unfocusedInactiveForeground" = "#52525b";
    "tab.hoverBackground" = "#0b0b0c";
    "tab.hoverForeground" = "#f4f4f5";
    "tab.border" = "#26262a";
    "tab.lastPinnedBorder" = "#26262a";
    "editorGroupHeader.tabsBackground" = "#111113";
    "editorGroupHeader.tabsBorder" = "#26262a";
    "editorGroup.border" = "#26262a";
    "breadcrumb.background" = "#0b0b0c";
    "breadcrumb.foreground" = "#6e6e77";
    "breadcrumb.focusForeground" = "#f4f4f5";
    "breadcrumb.activeSelectionForeground" = "#f4f4f5";
    "breadcrumbPicker.background" = "#141417";
    "notificationCenter.border" = "#26262a";
    "notificationCenterHeader.background" = "#141417";
    "notificationCenterHeader.foreground" = "#f4f4f5";
    "notificationToast.border" = "#26262a";
    "notifications.background" = "#141417";
    "notifications.border" = "#26262a";
    "notifications.foreground" = "#f4f4f5";
    "notificationLink.foreground" = "#e4e4e7";
    "pickerGroup.border" = "#26262a";
    "pickerGroup.foreground" = "#a1a1a8";
    "quickInput.background" = "#141417";
    "quickInput.border" = "#26262a";
    "quickInput.foreground" = "#f4f4f5";
    "quickInputTitle.background" = "#141417";
    "quickInputList.focusBackground" = "#26262a";
    "quickInputList.focusForeground" = "#f4f4f5";
    "quickInputList.focusIconForeground" = "#f4f4f5";
    "quickInputList.hoverBackground" = "#1c1c20";
    "terminal.background" = "#111113";
    "terminal.foreground" = "#e4e4e7";
    "terminal.border" = "#26262a";
    "terminal.selectionBackground" = "#2e2e34cc";
    "terminal.tab.activeBorder" = "#f4f4f5";
    "terminalCursor.foreground" = "#f4f4f5";
    "terminalCursor.background" = "#111113";
    "terminal.ansiBlack" = "#26262a";
    "terminal.ansiRed" = "#d98c8c";
    "terminal.ansiGreen" = "#8fb59b";
    "terminal.ansiYellow" = "#cbb88a";
    "terminal.ansiBlue" = "#a8b5c2";
    "terminal.ansiMagenta" = "#beb2c4";
    "terminal.ansiCyan" = "#9bb8b8";
    "terminal.ansiWhite" = "#d4d4d8";
    "terminal.ansiBrightBlack" = "#6e6e77";
    "terminal.ansiBrightRed" = "#e6a1a1";
    "terminal.ansiBrightGreen" = "#a7ccb2";
    "terminal.ansiBrightYellow" = "#dfd0a6";
    "terminal.ansiBrightBlue" = "#c4cfd9";
    "terminal.ansiBrightMagenta" = "#d6ccd9";
    "terminal.ansiBrightCyan" = "#b6cfcf";
    "terminal.ansiBrightWhite" = "#f4f4f5";
    "toolbar.hoverBackground" = "#ffffff0d";
  };

  lightWorkbench = {
    foreground = "#0b0b0c";
    disabledForeground = "#a1a1a8";
    descriptionForeground = "#5b5b61";
    errorForeground = "#8f3b3b";
    "icon.foreground" = "#5b5b61";
    focusBorder = "#a1a1a8";
    "widget.shadow" = "#00000000";
    "widget.border" = "#e3e3e6";
    "scrollbar.shadow" = "#00000000";
    "scrollbarSlider.background" = "#a1a1a833";
    "scrollbarSlider.hoverBackground" = "#71717a55";
    "scrollbarSlider.activeBackground" = "#52525b77";
    "progressBar.background" = "#0b0b0c";
    "badge.background" = "#e3e3e6";
    "badge.foreground" = "#0b0b0c";
    "textLink.foreground" = "#26262a";
    "textLink.activeForeground" = "#000000";
    "textBlockQuote.background" = "#f7f7f8";
    "textBlockQuote.border" = "#e3e3e6";
    "textCodeBlock.background" = "#f7f7f8";
    "textPreformat.background" = "#f4f4f5";
    "textPreformat.foreground" = "#26262a";
    "textSeparator.foreground" = "#e3e3e6";
    "button.background" = "#0b0b0c";
    "button.foreground" = "#ffffff";
    "button.hoverBackground" = "#26262a";
    "button.border" = "#0b0b0c";
    "button.secondaryBackground" = "#f4f4f5";
    "button.secondaryForeground" = "#0b0b0c";
    "button.secondaryHoverBackground" = "#e3e3e6";
    "checkbox.background" = "#f7f7f8";
    "checkbox.border" = "#e3e3e6";
    "checkbox.foreground" = "#0b0b0c";
    "dropdown.background" = "#ffffff";
    "dropdown.border" = "#e3e3e6";
    "dropdown.foreground" = "#0b0b0c";
    "dropdown.listBackground" = "#ffffff";
    "input.background" = "#ffffff";
    "input.border" = "#e3e3e6";
    "input.foreground" = "#0b0b0c";
    "input.placeholderForeground" = "#8e8e95";
    "inputOption.activeBackground" = "#e3e3e6";
    "inputOption.activeForeground" = "#0b0b0c";
    "inputOption.activeBorder" = "#a1a1a8";
    "list.activeSelectionBackground" = "#e3e3e6";
    "list.activeSelectionForeground" = "#0b0b0c";
    "list.inactiveSelectionBackground" = "#f0f0f2";
    "list.inactiveSelectionForeground" = "#0b0b0c";
    "list.hoverBackground" = "#0b0b0c0a";
    "list.hoverForeground" = "#0b0b0c";
    "list.dropBackground" = "#e3e3e6";
    "list.focusBackground" = "#e3e3e6";
    "list.focusForeground" = "#0b0b0c";
    "list.focusOutline" = "#a1a1a8";
    "list.highlightForeground" = "#0b0b0c";
    "list.errorForeground" = "#8f3b3b";
    "list.warningForeground" = "#7a642c";
    "activityBar.background" = "#f7f7f8";
    "activityBar.foreground" = "#0b0b0c";
    "activityBar.inactiveForeground" = "#5b5b61";
    "activityBar.border" = "#e3e3e6";
    "activityBar.activeBorder" = "#0b0b0c";
    "activityBar.activeFocusBorder" = "#a1a1a8";
    "activityBarTop.foreground" = "#0b0b0c";
    "activityBarTop.inactiveForeground" = "#5b5b61";
    "activityBarTop.activeBorder" = "#0b0b0c";
    "activityBarTop.background" = "#f7f7f8";
    "activityBarBadge.background" = "#0b0b0c";
    "activityBarBadge.foreground" = "#ffffff";
    "sideBar.background" = "#f7f7f8";
    "sideBar.foreground" = "#26262a";
    "sideBar.border" = "#e3e3e6";
    "sideBarTitle.foreground" = "#0b0b0c";
    "sideBarSectionHeader.background" = "#f7f7f8";
    "sideBarSectionHeader.foreground" = "#5b5b61";
    "sideBarSectionHeader.border" = "#e3e3e6";
    "sideBarStickyScroll.shadow" = "#00000000";
    "titleBar.activeBackground" = "#f7f7f8";
    "titleBar.activeForeground" = "#5b5b61";
    "titleBar.inactiveBackground" = "#f7f7f8";
    "titleBar.inactiveForeground" = "#8e8e95";
    "titleBar.border" = "#e3e3e6";
    "menubar.selectionBackground" = "#f0f0f2";
    "menubar.selectionForeground" = "#0b0b0c";
    "menu.background" = "#ffffff";
    "menu.foreground" = "#0b0b0c";
    "menu.selectionBackground" = "#f0f0f2";
    "menu.selectionForeground" = "#0b0b0c";
    "menu.separatorBackground" = "#e3e3e6";
    "menu.border" = "#e3e3e6";
    "commandCenter.background" = "#ffffff";
    "commandCenter.foreground" = "#0b0b0c";
    "commandCenter.activeBackground" = "#f0f0f2";
    "commandCenter.activeForeground" = "#0b0b0c";
    "commandCenter.border" = "#e3e3e6";
    "commandCenter.activeBorder" = "#a1a1a8";
    "editor.background" = "#ffffff";
    "editor.foreground" = "#26262a";
    "editorGutter.background" = "#ffffff";
    "editorGutter.addedBackground" = "#356648";
    "editorGutter.modifiedBackground" = "#7a642c";
    "editorGutter.deletedBackground" = "#8f3b3b";
    "editorLineNumber.foreground" = "#a1a1a8";
    "editorLineNumber.activeForeground" = "#0b0b0c";
    "editorCursor.foreground" = "#0b0b0c";
    "editor.selectionBackground" = "#e3e3e6aa";
    "editor.inactiveSelectionBackground" = "#f0f0f2aa";
    "editor.selectionHighlightBackground" = "#e3e3e655";
    "editor.wordHighlightBackground" = "#f0f0f2aa";
    "editor.wordHighlightStrongBackground" = "#e3e3e6aa";
    "editor.findMatchBackground" = "#a1a1a866";
    "editor.findMatchHighlightBackground" = "#e3e3e655";
    "editor.lineHighlightBackground" = "#f7f7f8";
    "editorError.foreground" = "#8f3b3b";
    "editorWarning.foreground" = "#7a642c";
    "editorInfo.foreground" = "#5b5b61";
    "editorBracketMatch.background" = "#e3e3e699";
    "editorBracketMatch.border" = "#a1a1a8";
    "editorIndentGuide.background" = "#f0f0f2";
    "editorIndentGuide.activeBackground" = "#d4d4d8";
    "editorOverviewRuler.border" = "#00000000";
    "editorOverviewRuler.findMatchForeground" = "#5b5b6166";
    "editorStickyScroll.background" = "#ffffff";
    "editorStickyScroll.border" = "#e3e3e6";
    "editorStickyScroll.shadow" = "#00000000";
    "editorWidget.background" = "#ffffff";
    "editorWidget.border" = "#e3e3e6";
    "editorWidget.foreground" = "#0b0b0c";
    "editorSuggestWidget.background" = "#ffffff";
    "editorSuggestWidget.border" = "#e3e3e6";
    "editorSuggestWidget.foreground" = "#26262a";
    "editorSuggestWidget.highlightForeground" = "#0b0b0c";
    "editorSuggestWidget.selectedBackground" = "#f0f0f2";
    "editorHoverWidget.background" = "#ffffff";
    "editorHoverWidget.border" = "#e3e3e6";
    "diffEditor.insertedLineBackground" = "#eaf2ec99";
    "diffEditor.insertedTextBackground" = "#35664826";
    "diffEditor.removedLineBackground" = "#f5ecec99";
    "diffEditor.removedTextBackground" = "#8f3b3b26";
    "gitDecoration.addedResourceForeground" = "#356648";
    "gitDecoration.untrackedResourceForeground" = "#356648";
    "gitDecoration.modifiedResourceForeground" = "#7a642c";
    "gitDecoration.stageModifiedResourceForeground" = "#7a642c";
    "gitDecoration.deletedResourceForeground" = "#8f3b3b";
    "gitDecoration.stageDeletedResourceForeground" = "#8f3b3b";
    "gitDecoration.conflictingResourceForeground" = "#8f3b3b";
    "gitDecoration.ignoredResourceForeground" = "#8e8e95";
    "peekView.border" = "#e3e3e6";
    "peekViewEditor.background" = "#f7f7f8";
    "peekViewResult.background" = "#f7f7f8";
    "peekViewResult.selectionBackground" = "#e3e3e6";
    "peekViewTitle.background" = "#f7f7f8";
    "panel.background" = "#f7f7f8";
    "panel.border" = "#e3e3e6";
    "panelStickyScroll.shadow" = "#00000000";
    "panelTitle.activeBorder" = "#0b0b0c";
    "panelTitle.activeForeground" = "#0b0b0c";
    "panelTitle.inactiveForeground" = "#5b5b61";
    "statusBar.background" = "#f7f7f8";
    "statusBar.foreground" = "#5b5b61";
    "statusBar.border" = "#e3e3e6";
    "statusBar.focusBorder" = "#a1a1a8";
    "statusBar.debuggingBackground" = "#e3e3e6";
    "statusBar.debuggingForeground" = "#0b0b0c";
    "statusBar.noFolderBackground" = "#f7f7f8";
    "statusBar.noFolderForeground" = "#5b5b61";
    "statusBarItem.activeBackground" = "#e3e3e6";
    "statusBarItem.hoverBackground" = "#f0f0f2";
    "statusBarItem.focusBorder" = "#a1a1a8";
    "statusBarItem.prominentBackground" = "#e3e3e6";
    "statusBarItem.prominentForeground" = "#0b0b0c";
    "statusBarItem.prominentHoverBackground" = "#d4d4d8";
    "statusBarItem.prominentHoverForeground" = "#0b0b0c";
    "tab.activeBackground" = "#ffffff";
    "tab.activeForeground" = "#0b0b0c";
    "tab.activeBorder" = "#ffffff";
    "tab.activeBorderTop" = "#0b0b0c";
    "tab.inactiveBackground" = "#f7f7f8";
    "tab.inactiveForeground" = "#5b5b61";
    "tab.unfocusedActiveBackground" = "#f7f7f8";
    "tab.unfocusedActiveForeground" = "#5b5b61";
    "tab.unfocusedActiveBorderTop" = "#e3e3e6";
    "tab.unfocusedInactiveBackground" = "#f7f7f8";
    "tab.unfocusedInactiveForeground" = "#8e8e95";
    "tab.hoverBackground" = "#ffffff";
    "tab.hoverForeground" = "#0b0b0c";
    "tab.border" = "#e3e3e6";
    "tab.lastPinnedBorder" = "#e3e3e6";
    "editorGroupHeader.tabsBackground" = "#f7f7f8";
    "editorGroupHeader.tabsBorder" = "#e3e3e6";
    "editorGroup.border" = "#e3e3e6";
    "breadcrumb.background" = "#ffffff";
    "breadcrumb.foreground" = "#5b5b61";
    "breadcrumb.focusForeground" = "#0b0b0c";
    "breadcrumb.activeSelectionForeground" = "#0b0b0c";
    "breadcrumbPicker.background" = "#ffffff";
    "notificationCenter.border" = "#e3e3e6";
    "notificationCenterHeader.background" = "#f7f7f8";
    "notificationCenterHeader.foreground" = "#0b0b0c";
    "notificationToast.border" = "#e3e3e6";
    "notifications.background" = "#f7f7f8";
    "notifications.border" = "#e3e3e6";
    "notifications.foreground" = "#0b0b0c";
    "notificationLink.foreground" = "#26262a";
    "pickerGroup.border" = "#e3e3e6";
    "pickerGroup.foreground" = "#5b5b61";
    "quickInput.background" = "#ffffff";
    "quickInput.border" = "#e3e3e6";
    "quickInput.foreground" = "#0b0b0c";
    "quickInputTitle.background" = "#f7f7f8";
    "quickInputList.focusBackground" = "#e3e3e6";
    "quickInputList.focusForeground" = "#0b0b0c";
    "quickInputList.focusIconForeground" = "#0b0b0c";
    "quickInputList.hoverBackground" = "#f0f0f2";
    "terminal.background" = "#f7f7f8";
    "terminal.foreground" = "#0b0b0c";
    "terminal.border" = "#e3e3e6";
    "terminal.selectionBackground" = "#e3e3e6aa";
    "terminal.tab.activeBorder" = "#0b0b0c";
    "terminalCursor.foreground" = "#0b0b0c";
    "terminalCursor.background" = "#f7f7f8";
    "terminal.ansiBlack" = "#0b0b0c";
    "terminal.ansiRed" = "#8f3b3b";
    "terminal.ansiGreen" = "#356648";
    "terminal.ansiYellow" = "#7a642c";
    "terminal.ansiBlue" = "#3f5161";
    "terminal.ansiMagenta" = "#5c4a63";
    "terminal.ansiCyan" = "#355c5c";
    "terminal.ansiWhite" = "#5b5b61";
    "terminal.ansiBrightBlack" = "#8e8e95";
    "terminal.ansiBrightRed" = "#8f3b3b";
    "terminal.ansiBrightGreen" = "#356648";
    "terminal.ansiBrightYellow" = "#7a642c";
    "terminal.ansiBrightBlue" = "#3f5161";
    "terminal.ansiBrightMagenta" = "#5c4a63";
    "terminal.ansiBrightCyan" = "#355c5c";
    "terminal.ansiBrightWhite" = "#0b0b0c";
    "toolbar.hoverBackground" = "#0b0b0c0a";
  };

  darkTokens = {
    comments = "#6b6b74";
    keywords = "#f4f4f5";
    strings = "#b4b4bc";
    numbers = "#e4e4e7";
    functions = "#f4f4f5";
    types = "#d4d4d8";
    variables = "#d4d4d8";
    textMateRules = [
      {
        scope = [ "comment" "punctuation.definition.comment" "string.comment" ];
        settings = { foreground = "#6b6b74"; fontStyle = "italic"; };
      }
      {
        scope = [ "keyword" "storage" "storage.type" "punctuation.section.embedded" ];
        settings = { foreground = "#f4f4f5"; fontStyle = "bold"; };
      }
      {
        scope = [ "storage.modifier.package" "storage.modifier.import" "storage.type.java" ];
        settings = { foreground = "#a1a1a8"; fontStyle = ""; };
      }
      {
        scope = [ "entity.name.function" "entity.name.tag" "support.class.component" ];
        settings = { foreground = "#fafafa"; fontStyle = ""; };
      }
      {
        scope = [ "entity.name" "meta.export.default" "meta.definition.variable" "support" "meta.property-name" "support.type.property-name.json" "meta.module-reference" ];
        settings = { foreground = "#e4e4e7"; fontStyle = ""; };
      }
      {
        scope = [ "constant" "entity.name.constant" "variable.other.constant" "variable.other.enummember" "variable.language" "entity" "constant.other.placeholder" "constant.character" "support.constant" "support.variable" ];
        settings = { foreground = "#e4e4e7"; fontStyle = ""; };
      }
      {
        scope = [ "variable" "variable.other" "variable.parameter.function" "meta.jsx.children" "meta.block" "meta.tag.attributes" "meta.object.member" "meta.embedded.expression" ];
        settings = { foreground = "#d4d4d8"; fontStyle = ""; };
      }
      {
        scope = [ "string" "string punctuation.section.embedded source" "source.regexp" "string.regexp" "string.regexp.character-class" "string.regexp constant.character.escape" "string.regexp source.ruby.embedded" "string.regexp string.regexp.arbitrary-repitition" "string variable" "constant.other.reference.link" "string.other.link" ];
        settings = { foreground = "#b4b4bc"; fontStyle = ""; };
      }
      {
        scope = [ "punctuation" "meta.brace" "keyword.operator" ];
        settings = { foreground = "#8e8e98"; fontStyle = ""; };
      }
      {
        scope = [ "brackethighlighter.tag" "brackethighlighter.curly" "brackethighlighter.round" "brackethighlighter.square" "brackethighlighter.angle" "brackethighlighter.quote" ];
        settings = { foreground = "#6b6b74"; };
      }
      {
        scope = [ "markup.heading" "markup.heading entity.name" "meta.separator" "meta.diff.range" ];
        settings = { foreground = "#f4f4f5"; fontStyle = "bold"; };
      }
      {
        scope = [ "markup.quote" "markup.inline.raw" "meta.diff.header" "meta.output" "punctuation.definition.list.begin.markdown" ];
        settings = { foreground = "#a1a1a8"; fontStyle = ""; };
      }
      {
        scope = [ "markup.italic" ];
        settings = { foreground = "#d4d4d8"; fontStyle = "italic"; };
      }
      {
        scope = [ "markup.bold" ];
        settings = { foreground = "#f4f4f5"; fontStyle = "bold"; };
      }
      {
        scope = [ "invalid.broken" "invalid.deprecated" "invalid.illegal" "invalid.unimplemented" "message.error" "brackethighlighter.unmatched" "token.error-token" ];
        settings = { foreground = "#d98c8c"; fontStyle = "italic"; };
      }
      {
        scope = [ "token.warn-token" ];
        settings = { foreground = "#cbb88a"; };
      }
      {
        scope = [ "token.info-token" ];
        settings = { foreground = "#a1a1a8"; };
      }
      {
        scope = [ "token.debug-token" ];
        settings = { foreground = "#8e8e98"; };
      }
      {
        scope = [ "markup.deleted" "meta.diff.header.from-file" "punctuation.definition.deleted" ];
        settings = { foreground = "#d98c8c"; background = "#2c1d1d"; };
      }
      {
        scope = [ "markup.inserted" "meta.diff.header.to-file" "punctuation.definition.inserted" ];
        settings = { foreground = "#8fb59b"; background = "#1f2a22"; };
      }
      {
        scope = [ "markup.changed" "punctuation.definition.changed" ];
        settings = { foreground = "#cbb88a"; background = "#2a2518"; };
      }
      {
        scope = [ "markup.ignored" "markup.untracked" ];
        settings = { foreground = "#0b0b0c"; background = "#a1a1a8"; };
      }
      {
        scope = [ "carriage-return" ];
        settings = { foreground = "#f4f4f5"; background = "#6e2c2c"; fontStyle = "italic underline"; };
      }
    ];
  };

  lightTokens = {
    comments = "#7a7a82";
    keywords = "#0b0b0c";
    strings = "#4a4a52";
    numbers = "#18181b";
    functions = "#0b0b0c";
    types = "#26262a";
    variables = "#26262a";
    textMateRules = [
      {
        scope = [ "comment" "punctuation.definition.comment" "string.comment" ];
        settings = { foreground = "#7a7a82"; fontStyle = "italic"; };
      }
      {
        scope = [ "keyword" "storage" "storage.type" "punctuation.section.embedded" ];
        settings = { foreground = "#0b0b0c"; fontStyle = "bold"; };
      }
      {
        scope = [ "storage.modifier.package" "storage.modifier.import" "storage.type.java" ];
        settings = { foreground = "#5b5b61"; fontStyle = ""; };
      }
      {
        scope = [ "entity.name.function" "entity.name.tag" "support.class.component" ];
        settings = { foreground = "#0b0b0c"; fontStyle = ""; };
      }
      {
        scope = [ "entity.name" "meta.export.default" "meta.definition.variable" "support" "meta.property-name" "support.type.property-name.json" "meta.module-reference" ];
        settings = { foreground = "#18181b"; fontStyle = ""; };
      }
      {
        scope = [ "constant" "entity.name.constant" "variable.other.constant" "variable.other.enummember" "variable.language" "entity" "constant.other.placeholder" "constant.character" "support.constant" "support.variable" ];
        settings = { foreground = "#18181b"; fontStyle = ""; };
      }
      {
        scope = [ "variable" "variable.other" "variable.parameter.function" "meta.jsx.children" "meta.block" "meta.tag.attributes" "meta.object.member" "meta.embedded.expression" ];
        settings = { foreground = "#26262a"; fontStyle = ""; };
      }
      {
        scope = [ "string" "string punctuation.section.embedded source" "source.regexp" "string.regexp" "string.regexp.character-class" "string.regexp constant.character.escape" "string.regexp source.ruby.embedded" "string.regexp string.regexp.arbitrary-repitition" "string variable" "constant.other.reference.link" "string.other.link" ];
        settings = { foreground = "#4a4a52"; fontStyle = ""; };
      }
      {
        scope = [ "punctuation" "meta.brace" "keyword.operator" ];
        settings = { foreground = "#5b5b61"; fontStyle = ""; };
      }
      {
        scope = [ "brackethighlighter.tag" "brackethighlighter.curly" "brackethighlighter.round" "brackethighlighter.square" "brackethighlighter.angle" "brackethighlighter.quote" ];
        settings = { foreground = "#7a7a82"; };
      }
      {
        scope = [ "markup.heading" "markup.heading entity.name" "meta.separator" "meta.diff.range" ];
        settings = { foreground = "#0b0b0c"; fontStyle = "bold"; };
      }
      {
        scope = [ "markup.quote" "markup.inline.raw" "meta.diff.header" "meta.output" "punctuation.definition.list.begin.markdown" ];
        settings = { foreground = "#5b5b61"; fontStyle = ""; };
      }
      {
        scope = [ "markup.italic" ];
        settings = { foreground = "#26262a"; fontStyle = "italic"; };
      }
      {
        scope = [ "markup.bold" ];
        settings = { foreground = "#0b0b0c"; fontStyle = "bold"; };
      }
      {
        scope = [ "invalid.broken" "invalid.deprecated" "invalid.illegal" "invalid.unimplemented" "message.error" "brackethighlighter.unmatched" "token.error-token" ];
        settings = { foreground = "#8f3b3b"; fontStyle = "italic"; };
      }
      {
        scope = [ "token.warn-token" ];
        settings = { foreground = "#7a642c"; };
      }
      {
        scope = [ "token.info-token" ];
        settings = { foreground = "#5b5b61"; };
      }
      {
        scope = [ "token.debug-token" ];
        settings = { foreground = "#7a7a82"; };
      }
      {
        scope = [ "markup.deleted" "meta.diff.header.from-file" "punctuation.definition.deleted" ];
        settings = { foreground = "#8f3b3b"; background = "#f5ecec"; };
      }
      {
        scope = [ "markup.inserted" "meta.diff.header.to-file" "punctuation.definition.inserted" ];
        settings = { foreground = "#356648"; background = "#eaf2ec"; };
      }
      {
        scope = [ "markup.changed" "punctuation.definition.changed" ];
        settings = { foreground = "#7a642c"; background = "#f5f1e4"; };
      }
      {
        scope = [ "markup.ignored" "markup.untracked" ];
        settings = { foreground = "#ffffff"; background = "#5b5b61"; };
      }
      {
        scope = [ "carriage-return" ];
        settings = { foreground = "#ffffff"; background = "#8f3b3b"; fontStyle = "italic underline"; };
      }
    ];
  };

  managedSettings = pkgs.writeText "code-server-minimal-settings.json" (builtins.toJSON {
    "window.autoDetectColorScheme" = true;
    "workbench.preferredDarkColorTheme" = "Dark 2026";
    "workbench.preferredLightColorTheme" = "Light 2026";
    "workbench.iconTheme" = "vs-minimal";
    "workbench.activityBar.location" = "top";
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
      "[Dark 2026]" = darkTokens;
      "[Light 2026]" = lightTokens;
    };
    "editor.semanticTokenColorCustomizations" = {
      "[Dark 2026]" = { enabled = false; };
      "[Light 2026]" = { enabled = false; };
    };
  });

  globalCss = pkgs.writeText "code-server-minimal-global.css" ''
    ${fontFacesCss}

    :root {
      --bg: #ffffff;
      --surface: #f7f7f8;
      --ink: #0b0b0c;
      --muted: #5b5b61;
      --rule: #e3e3e6;
      --focus: #0b0b0c;
      --btn-bg: #0b0b0c;
      --btn-ink: #ffffff;
      --btn-hover: #26262a;
      --mono: "JetBrains Mono", ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
      color-scheme: light;
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b0b0c;
        --surface: #111113;
        --ink: #f4f4f5;
        --muted: #a1a1a8;
        --rule: #26262a;
        --focus: #f4f4f5;
        --btn-bg: #f4f4f5;
        --btn-ink: #0b0b0c;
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
      font: 13px/1.55 var(--mono);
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
      border-radius: 2px;
      color: var(--btn-ink);
      cursor: pointer;
      font-size: 12px;
      font-weight: 500;
      letter-spacing: 0.04em;
      padding: 10px 16px;
      text-decoration: none;
      transition: background 0.12s ease, border-color 0.12s ease;
    }

    .-button:hover {
      background: var(--btn-hover);
      border-color: var(--btn-hover);
    }

    .-button:focus-visible {
      outline: 1px solid var(--focus);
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
      border-radius: 2px;
      box-shadow: none;
      max-width: 420px;
      width: 100%;
    }

    .card-box > .header {
      border-bottom: 1px solid var(--rule);
      padding: 20px 22px 16px;
    }

    .card-box > .header > .main {
      color: var(--ink);
      font: 600 13px/1.35 var(--mono);
      letter-spacing: 0.02em;
      margin: 0;
    }

    .card-box > .header > .sub {
      color: var(--muted);
      font: 400 12px/1.5 var(--mono);
      margin-top: 6px;
    }

    .card-box > .content {
      padding: 20px 22px 22px;
    }

    .card-box > .content > .none {
      margin: 2px 0;
    }

    .card-box + .card-box {
      margin-top: 16px;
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
      gap: 8px;
      width: 100%;
    }

    @media (max-width: 480px) {
      .login-form > .field {
        flex-direction: column;
      }
    }

    .login-form > .error {
      border-top: 1px solid var(--rule);
      color: #8f3b3b;
      font: 12px/1.4 var(--mono);
      margin-top: 14px;
      padding-top: 12px;
    }

    @media (prefers-color-scheme: dark) {
      .login-form > .error {
        color: #d98c8c;
      }
    }

    .login-form > .field > .password {
      background: var(--bg);
      border: 1px solid var(--rule);
      border-radius: 2px;
      color: var(--ink);
      flex: 1;
      font: 12px/1.2 var(--mono);
      min-width: 0;
      padding: 10px 12px;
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
      font: 500 3.75rem/1 var(--mono);
      letter-spacing: -0.04em;
      margin: 0;
    }

    .error-display > .body {
      color: var(--muted);
      font: 400 13px/1.5 var(--mono);
      margin-top: 12px;
    }

    .error-display > .links {
      margin-top: 20px;
    }

    .error-display > .links > .link {
      border: 1px solid var(--rule);
      border-radius: 2px;
      color: var(--ink);
      display: inline-block;
      font: 500 12px/1 var(--mono);
      letter-spacing: 0.04em;
      padding: 8px 14px;
      text-decoration: none;
    }

    .error-display > .links > .link:hover {
      background: var(--surface);
      border-color: var(--focus);
    }

    .error-display .success {
      color: var(--ink);
    }
  '';

  workbenchMinimalCss = pkgs.writeText "code-server-minimal-workbench.css" ''
    ${fontFacesCss}

    /* Strict monochrome editorial styling for code-server workbench */
    .monaco-workbench,
    .monaco-workbench.linux,
    .monaco-workbench.mac,
    .monaco-workbench.windows {
      --monaco-monospace-font: "JetBrains Mono", ui-monospace, "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace;
      --vscode-font-family: "JetBrains Mono", ui-monospace, "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace;
      --vscode-cornerRadius-small: 0px;
      --vscode-cornerRadius-medium: 2px;
      --vscode-cornerRadius-large: 2px;
      --vscode-cornerRadius-xLarge: 4px;
      --vscode-shadow-sm: none;
      --vscode-shadow-md: none;
      --vscode-shadow-lg: none;
      --vscode-shadow-xl: none;
      --vscode-shadow-hover: none;
      --vscode-shadow-active-tab: none;
      --vscode-shadow-depth-x: 0 0 0 0 transparent;
      --vscode-shadow-depth-y: 0 0 0 0 transparent;
      font-family: "JetBrains Mono", ui-monospace, "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace;
      -webkit-font-smoothing: antialiased;
    }

    /* Keep codicon glyph font untouched */
    .codicon,
    [class*="codicon-"] {
      font-family: codicon;
    }

    /* Strip decorative shadows & inset glows */
    .monaco-workbench .part.titlebar,
    .monaco-workbench .part.activitybar,
    .monaco-workbench .part.editor > .content .editor-group-container > .title .tabs-container > .tab.active,
    .monaco-workbench .part.editor > .content .editor-group-container > .title .tabs-container > .tab:hover:not(.active),
    .monaco-workbench .quick-input-widget,
    .monaco-workbench .suggest-widget,
    .monaco-workbench .find-widget,
    .monaco-workbench > .notifications-center,
    .monaco-workbench > .notifications-toasts .notifications-list-container,
    .monaco-editor .scroll-decoration,
    .monaco-workbench.vs .part.editor:after {
      box-shadow: none !important;
    }

    /* Sharp 1px hairline rules & compact radii */
    .monaco-workbench .quick-input-widget {
      border: 1px solid var(--vscode-widget-border);
      border-radius: 4px;
    }

    .monaco-workbench .suggest-widget,
    .monaco-workbench > .notifications-center,
    .monaco-workbench > .notifications-toasts .notifications-list-container {
      border-radius: 2px;
    }

    .monaco-workbench .monaco-text-button,
    .monaco-workbench .monaco-inputbox,
    .monaco-workbench .monaco-keybinding > .monaco-keybinding-key {
      border-radius: 2px;
    }

    .monaco-workbench .monaco-list-row {
      border-radius: 0px;
    }

    .monaco-workbench .monaco-scrollable-element > .scrollbar > .slider {
      border-radius: 0px;
    }

    /* Thin 1px active tab & panel indicators */
    .monaco-workbench .part.editor > .content .editor-group-container > .title .tabs-container > .tab.active.tab-border-top > .tab-border-top-container,
    .monaco-workbench .part.editor > .content .editor-group-container > .title .tabs-container > .tab.selected.tab-border-top > .tab-border-top-container {
      height: 1px !important;
    }

    .monaco-workbench .pane-composite-part > .header-or-footer > .composite-bar-container > .composite-bar > .monaco-action-bar .action-item.checked .active-item-indicator:before,
    .monaco-workbench .part.panel > .title > .composite-bar-container > .composite-bar > .monaco-action-bar .action-item.checked .active-item-indicator:before {
      border-top-width: 1px !important;
      bottom: 0 !important;
    }

    /* Calm editorial typography on sidebar / panel / top composite headers */
    .monaco-workbench .part.sidebar > .title > .title-label h2,
    .monaco-workbench .pane-composite-part > .header-or-footer > .composite-bar-container > .composite-bar > .monaco-action-bar .action-item,
    .monaco-workbench .pane > .pane-header h3.title {
      font-size: 10.5px;
      font-weight: 500;
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }

    /* Quiet empty editor state (remove VS Code letterpress logo) */
    .monaco-workbench .part.editor > .content .editor-group-container > .editor-group-watermark .letterpress {
      display: none !important;
    }

    .monaco-workbench .part.editor > .content .editor-group-container > .editor-group-watermark > .watermark-container {
      gap: 0;
    }

    .monaco-workbench .part.editor > .content .editor-group-container > .editor-group-watermark .shortcuts dl {
      font-size: 11px;
      margin: 5px 0;
    }

    .monaco-workbench .part.editor > .content .editor-group-container > .editor-group-watermark .monaco-keybinding > .monaco-keybinding-key {
      font-size: 10px;
      padding: 2px 5px;
    }
  '';

  baseCodeServer = if (inputs != null && inputs ? nixpkgs-stable)
    then inputs.nixpkgs-stable.legacyPackages.${pkgs.stdenv.hostPlatform.system}.code-server
    else pkgs.code-server;

  jetbrainsMono = if (inputs != null && inputs ? nixpkgs-stable)
    then inputs.nixpkgs-stable.legacyPackages.${pkgs.stdenv.hostPlatform.system}.jetbrains-mono
    else pkgs.jetbrains-mono;

  minimalCodeServer = pkgs.runCommand "code-server-minimal-${baseCodeServer.version}" {
    meta = (baseCodeServer.meta or {}) // { mainProgram = "code-server"; };
  } ''
    mkdir -p "$out/bin" "$out/libexec/code-server"
    for item in "${baseCodeServer}/libexec/code-server"/*; do
      name="$(basename "$item")"
      if [ "$name" = "out" ] || [ "$name" = "src" ]; then
        cp -r "$item" "$out/libexec/code-server/$name"
        chmod -R u+w "$out/libexec/code-server/$name"
      elif [ "$name" = "lib" ]; then
        mkdir -p "$out/libexec/code-server/lib"
      else
        ln -s "$item" "$out/libexec/code-server/$name"
      fi
    done

    # Mirror lib/vscode selectively so server-main.js runs from $out and serves patched workbench.html
    # without duplicating the ~214 MiB of static workbench JS/maps in the Nix store.
    for item in "${baseCodeServer}/libexec/code-server/lib"/*; do
      name="$(basename "$item")"
      if [ "$name" != "vscode" ]; then
        ln -s "$item" "$out/libexec/code-server/lib/$name"
      fi
    done
    mkdir -p "$out/libexec/code-server/lib/vscode"
    for item in "${baseCodeServer}/libexec/code-server/lib/vscode"/*; do
      name="$(basename "$item")"
      if [ "$name" != "out" ]; then
        ln -s "$item" "$out/libexec/code-server/lib/vscode/$name"
      fi
    done
    mkdir -p "$out/libexec/code-server/lib/vscode/out"
    for item in "${baseCodeServer}/libexec/code-server/lib/vscode/out"/*; do
      name="$(basename "$item")"
      if [ "$name" = "server-main.js" ]; then
        cp "$item" "$out/libexec/code-server/lib/vscode/out/$name"
        chmod u+w "$out/libexec/code-server/lib/vscode/out/$name"
      elif [ "$name" != "vs" ]; then
        ln -s "$item" "$out/libexec/code-server/lib/vscode/out/$name"
      fi
    done
    mkdir -p "$out/libexec/code-server/lib/vscode/out/vs"
    for item in "${baseCodeServer}/libexec/code-server/lib/vscode/out/vs"/*; do
      name="$(basename "$item")"
      if [ "$name" != "code" ]; then
        ln -s "$item" "$out/libexec/code-server/lib/vscode/out/vs/$name"
      fi
    done
    mkdir -p "$out/libexec/code-server/lib/vscode/out/vs/code"
    for item in "${baseCodeServer}/libexec/code-server/lib/vscode/out/vs/code"/*; do
      name="$(basename "$item")"
      if [ "$name" != "browser" ]; then
        ln -s "$item" "$out/libexec/code-server/lib/vscode/out/vs/code/$name"
      fi
    done
    mkdir -p "$out/libexec/code-server/lib/vscode/out/vs/code/browser"
    for item in "${baseCodeServer}/libexec/code-server/lib/vscode/out/vs/code/browser"/*; do
      name="$(basename "$item")"
      if [ "$name" != "workbench" ]; then
        ln -s "$item" "$out/libexec/code-server/lib/vscode/out/vs/code/browser/$name"
      fi
    done
    mkdir -p "$out/libexec/code-server/lib/vscode/out/vs/code/browser/workbench"
    for item in "${baseCodeServer}/libexec/code-server/lib/vscode/out/vs/code/browser/workbench"/*; do
      name="$(basename "$item")"
      if [ "$name" = "workbench.html" ]; then
        cp "$item" "$out/libexec/code-server/lib/vscode/out/vs/code/browser/workbench/$name"
        chmod u+w "$out/libexec/code-server/lib/vscode/out/vs/code/browser/workbench/$name"
      else
        ln -s "$item" "$out/libexec/code-server/lib/vscode/out/vs/code/browser/workbench/$name"
      fi
    done

    mkdir -p "$out/libexec/code-server/src/browser/media/fonts"
    for font in \
      JetBrainsMono-Regular.ttf \
      JetBrainsMono-Italic.ttf \
      JetBrainsMono-Medium.ttf \
      JetBrainsMono-SemiBold.ttf \
      JetBrainsMono-Bold.ttf \
      JetBrainsMono-BoldItalic.ttf; do
      cp "${jetbrainsMono}/share/fonts/truetype/$font" "$out/libexec/code-server/src/browser/media/fonts/$font"
    done

    cp -f ${globalCss} "$out/libexec/code-server/src/browser/pages/global.css"
    cp -f ${loginCss} "$out/libexec/code-server/src/browser/pages/login.css"
    cp -f ${errorCss} "$out/libexec/code-server/src/browser/pages/error.css"
    cp -f ${workbenchMinimalCss} "$out/libexec/code-server/src/browser/pages/workbench-minimal.css"

    wbHtml="$out/libexec/code-server/lib/vscode/out/vs/code/browser/workbench/workbench.html"
    grep -q 'workbench.css">' "$wbHtml"
    sed -i 's|\(<link rel="stylesheet" href="{{WORKBENCH_WEB_BASE_URL}}/out/vs/code/browser/workbench/workbench.css">\)|\1\n\t\t<link rel="stylesheet" href="{{BASE}}/_static/src/browser/pages/workbench-minimal.css">|' "$wbHtml"
    grep -q 'workbench-minimal.css' "$wbHtml"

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
  systemd.services.code-server.restartTriggers = [ managedSettings ];
  systemd.services.code-server.preStart = ''
    ${python}/bin/python3 ${credentials} --config ${lib.escapeShellArg cfg.codeConfigFile} --key-file ${lib.escapeShellArg cfg.tailscaleAuthKeyFile} --port ${toString cfg.codePort} ensure-code
    ${python}/bin/python3 ${settingsHelper} --path ${lib.escapeShellArg "${userHome}/.local/share/code-server/User/settings.json"} --managed ${managedSettings}
  '';
}
