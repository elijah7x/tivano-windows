# Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
# Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
# Real mouse and keyboard input for scripts/visual/frame-checks.mjs. The
# window chrome (drag band, caption buttons, Alt) only reacts to input that
# comes from the system, not to events a page or Playwright synthesizes.
# Coordinates are physical screen pixels.
#   -Action click|dclick|move -X <x> -Y <y>
#   -Action drag -X <x> -Y <y> -DX <dx> -DY <dy>
#   -Action keys -Keys 18 | 17+65   (virtual-key codes, pressed in order)
param([string]$Action, [int]$X = 0, [int]$Y = 0, [int]$DX = 0, [int]$DY = 0, [string]$Keys = '')
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class TivanoInput {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint f, UIntPtr e);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint mapType);
  public static void Down() { mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero); }
  public static void Up() { mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero); }
  public static void Key(byte vk, bool up) { keybd_event(vk, (byte)MapVirtualKey(vk, 0), up ? 2u : 0u, UIntPtr.Zero); }
}
'@
[TivanoInput]::SetProcessDPIAware() | Out-Null
switch ($Action) {
  'move' {
    [TivanoInput]::SetCursorPos($X, $Y) | Out-Null; Start-Sleep -Milliseconds 120
  }
  'click' {
    [TivanoInput]::SetCursorPos($X, $Y) | Out-Null; Start-Sleep -Milliseconds 120
    [TivanoInput]::Down(); Start-Sleep -Milliseconds 60; [TivanoInput]::Up()
  }
  'dclick' {
    [TivanoInput]::SetCursorPos($X, $Y) | Out-Null; Start-Sleep -Milliseconds 120
    [TivanoInput]::Down(); [TivanoInput]::Up(); Start-Sleep -Milliseconds 70; [TivanoInput]::Down(); [TivanoInput]::Up()
  }
  'drag' {
    [TivanoInput]::SetCursorPos($X, $Y) | Out-Null; Start-Sleep -Milliseconds 150
    [TivanoInput]::Down(); Start-Sleep -Milliseconds 150
    for ($i = 1; $i -le 10; $i++) {
      [TivanoInput]::SetCursorPos($X + [int]($DX * $i / 10), $Y + [int]($DY * $i / 10)) | Out-Null
      Start-Sleep -Milliseconds 40
    }
    Start-Sleep -Milliseconds 150; [TivanoInput]::Up()
  }
  'keys' {
    $vks = @($Keys.Split('+') | ForEach-Object { [byte][int]$_ })
    foreach ($k in $vks) { [TivanoInput]::Key($k, $false); Start-Sleep -Milliseconds 40 }
    [array]::Reverse($vks)
    foreach ($k in $vks) { [TivanoInput]::Key($k, $true); Start-Sleep -Milliseconds 40 }
  }
  default { throw "unknown action $Action" }
}
