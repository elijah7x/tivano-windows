# Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-11-25.
# Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
# Usage: .\Start-DevinAutopilot.ps1 (-Kickoff | -Watch | -Register | -Unregister) [-Root <state root>] [-Workspace <repo checkout>] [-Repo <owner/name>] [-Label <label>] [-IdleMinutes <min>] [-ApprovalMinutes <min>] [-ApprovalRecoveryAttempts <n>] [-StalePrHours <h>] [-StalePrGateRuns <n>] [-AutoParkStale <0|1>] [-HydrogenLaneRoot <dir>] [-UserIdleSeconds <sec>] [-IntervalMinutes <min>] [-SessionIdleRotateMinutes <min>] [-SessionMaxMinutes <min>] [-StrayApps <names>] [-OrphanMinutes <min>] [-ReapOrphanedTestApps <0|1>] [-SyncSource <audit tool clone>] [-SyncTarget <pr-bot scripts dir>]
# Launches and watches a single Devin Desktop autopilot chat following autopilot.md.

param(
  [switch]$Kickoff,
  [switch]$Watch,
  [switch]$Register,
  [switch]$Unregister,
  [string]$Root = 'C:\tivano\dev-loop',
  [string]$Workspace = 'C:\tivano\dev-loop\repo',
  [string]$Repo = 'elijah7x/tivano-windows',
  [ValidatePattern('^[A-Za-z0-9_.-]+$')][string]$Label = 'nyx-auto',
  [ValidateRange(5, 240)][int]$IdleMinutes = 25,
  [ValidateRange(1, 240)][int]$ApprovalMinutes = 3,
  [ValidateRange(1, 20)][int]$ApprovalRecoveryAttempts = 3,
  [ValidateRange(1, 720)][int]$StalePrHours = 48,
  [ValidateRange(1, 100)][int]$StalePrGateRuns = 3,
  [ValidateSet(0, 1)][int]$AutoParkStale = 1,
  [string]$HydrogenLaneRoot = '',
  [ValidateRange(0, 3600)][int]$UserIdleSeconds = 120,
  [ValidateRange(1, 1440)][int]$IntervalMinutes = 15,
  [ValidateRange(5, 1440)][int]$SessionIdleRotateMinutes = 45,
  [ValidateRange(15, 2880)][int]$SessionMaxMinutes = 180,
  [string[]]$StrayApps = @('ZCode', 'msedge'),
  [ValidateRange(1, 10080)][int]$OrphanMinutes = 120,
  [ValidateSet(0, 1)][int]$ReapOrphanedTestApps = 1,
  [string]$SyncSource = 'C:\tivano\audit\tool',
  [string]$SyncTarget = 'C:\tivano\pr-bot\tool\scripts',
  [ValidateSet('desktop', 'cli')][string]$DevinMode = 'cli',
  [string]$DevinCliPath = '',
  [ValidatePattern('^[A-Za-z0-9._-]+$')][string]$DevinModel = 'swe-2-1-max',
  [ValidateRange(15, 480)][int]$CliMaxRunMinutes = 240,
  [string]$CliMissionPath = '',
  [int]$CloudWeeklyCap = 4,
  [ValidateRange(0, 100)][int]$CloudMaxOpenPrs = 6,
  [ValidateRange(15, 720)][int]$CloudMaxRunMinutes = 240,
  [string]$CloudMissionPath = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:TaskPath = '\TivanoDevLoop\'
$script:TaskName = 'autopilot'
$script:PromptPath = Join-Path $PSScriptRoot 'autopilot.md'
$script:AcceptanceRepo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..')).TrimEnd('\')
$script:PowerShellExe = Join-Path ([Environment]::GetFolderPath('System')) 'WindowsPowerShell\v1.0\powershell.exe'

$script:WorkRoot = $null
$script:WorkspacePath = $null
$script:LogsDir = $null
$script:LogPath = $null
$script:AutopilotDir = $null
$script:StateDir = $null
$script:StopPath = $null
$script:ProgressPath = $null
$script:WatchdogPath = $null
$script:GhPath = $null
$script:GitPath = $null
$script:RobocopyPath = $null
$script:DevinPath = $null
$script:Redactions = @()
$script:GuiTypesLoaded = $false
$script:LastFreshSessionDeferred = $false
$script:AutoMergeDailyCap = 150
$script:IdentifiedTaskPattern = 'Invoke-AutopilotGate|Invoke-PrReview|Invoke-GlmReview|package-windows|packaged-smoke'
$script:AttributionLinePattern = '(?i)co-authored-by|generated (with|by) \[?devin|devin\.ai'

function Write-Text {
  param([string]$Path, [AllowEmptyString()][string]$Text)
  [IO.File]::WriteAllText($Path, $Text, (New-Object Text.UTF8Encoding($false)))
}

function Read-Text {
  param([string]$Path)
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
  return [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8)
}

function Read-TextShared {
  param([string]$Path)
  if ([string]::IsNullOrWhiteSpace($Path) -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
  try {
    $fs = New-Object IO.FileStream($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
    try {
      $sr = New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8, $true)
      try {
        return $sr.ReadToEnd()
      } finally {
        $sr.Dispose()
      }
    } finally {
      $fs.Dispose()
    }
  } catch {
    return $null
  }
}

function Quote-Argument {
  param([AllowEmptyString()][string]$Value)
  return '"' + $Value + '"'
}

function Write-Log {
  param([string]$Message)
  if (-not $script:LogPath) { return }
  $line = [DateTime]::Now.ToString('yyyy-MM-ddTHH:mm:ss') + ' ' + $Message + "`r`n"
  try { [IO.File]::AppendAllText($script:LogPath, $line, (New-Object Text.UTF8Encoding($false))) } catch { }
}

function Get-AcceptancePath {
  param([string]$Path)
  if ([string]::IsNullOrWhiteSpace($Path)) { throw 'A non-empty path is required.' }
  $providerInfo = $null
  $driveInfo = $null
  $full = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path, [ref]$providerInfo, [ref]$driveInfo)
  if ($providerInfo.Name -ne 'FileSystem') { throw 'A filesystem path is required.' }
  $full = [IO.Path]::GetFullPath($full)
  if ($full.StartsWith('\\') -or $full -match '~[0-9]' -or $full.Substring(2).Contains(':')) {
    throw 'Use a local filesystem path without device paths, short-name aliases or alternate streams.'
  }
  $part = $full
  while ($part) {
    if (Test-Path -LiteralPath $part) {
      $item = Get-Item -LiteralPath $part -Force
      if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw 'Paths through symbolic links or junctions are not supported.'
      }
    }
    $parent = Split-Path -Parent $part
    if ($parent -eq $part) { break }
    $part = $parent
  }
  if ($full -eq [IO.Path]::GetPathRoot($full)) { return $full }
  return $full.TrimEnd('\')
}

function Assert-OutsideGitCheckout {
  param([string]$Path)
  $part = $Path
  while ($part) {
    if (Test-Path -LiteralPath (Join-Path $part '.git')) {
      throw "$Path is inside a git checkout ($part). Keep autopilot state and logs outside any checkout."
    }
    $parent = Split-Path -Parent $part
    if (-not $parent -or $parent -eq $part) { break }
    $part = $parent
  }
}

function Assert-AcceptanceOutsideRepo {
  param([string]$Path, [string[]]$Repositories = @($script:AcceptanceRepo))
  foreach ($repository in $Repositories) {
    $repoFull = Get-AcceptancePath $repository
    if ($Path.Equals($repoFull, [StringComparison]::OrdinalIgnoreCase) -or
        $Path.StartsWith($repoFull + '\', [StringComparison]::OrdinalIgnoreCase)) {
      throw 'Autopilot state and logs must be outside the repository.'
    }
  }
}

function ConvertTo-SingleLine {
  param([AllowEmptyString()][string]$Text, [int]$Limit)
  if ($null -eq $Text) { return '' }
  $line = [regex]::Replace($Text, '[\x00-\x1f\x7f]+', ' ')
  $line = [regex]::Replace($line, '\s+', ' ').Trim()
  $line = $line.Replace('"', "'").TrimEnd('\')
  if ($line.Length -gt $Limit) { $line = $line.Substring(0, $Limit).Trim() }
  return $line
}

function Get-ErrorSummary {
  param($Result)
  $text = [string]$Result.error
  if ([string]::IsNullOrWhiteSpace($text)) { $text = [string]$Result.text }
  $text = $text.Trim()
  if ($text.Length -gt 300) { $text = $text.Substring(0, 300) }
  return $text
}

function Read-JsonFile {
  param([string]$Path)
  $text = Read-Text $Path
  if ([string]::IsNullOrWhiteSpace($text)) { return $null }
  try { return ($text | ConvertFrom-Json) } catch { return $null }
}

function Get-JsonProp {
  param($Object, [string]$Name)
  if ($null -eq $Object) { return $null }
  if ($Object -is [Collections.IDictionary]) {
    if ($Object.Contains($Name)) { return $Object[$Name] }
    return $null
  }
  if ($Object.PSObject.Properties[$Name]) { return $Object.$Name }
  return $null
}

function Get-LabelNames {
  param($Labels)
  if ($null -eq $Labels) { return @() }
  return @($Labels | ForEach-Object { [string](Get-JsonProp $_ 'name') } | Where-Object { $_ })
}

function Protect-PublicText {
  param([AllowEmptyString()][string]$Text)
  if ([string]::IsNullOrEmpty($Text)) { return '' }
  $result = $Text
  foreach ($secret in $script:Redactions) {
    $result = [regex]::Replace($result, [regex]::Escape($secret), '<redacted>', [Text.RegularExpressions.RegexOptions]::IgnoreCase)
  }
  return $result
}

function Test-Stop {
  return ($null -ne $script:StopPath -and (Test-Path -LiteralPath $script:StopPath))
}

function Test-HydrogenPaused {
  $hLane = $HydrogenLaneRoot
  if ([string]::IsNullOrWhiteSpace($hLane)) {
    if ([string]::IsNullOrWhiteSpace($script:WorkRoot)) { return $false }
    $hLane = Join-Path $script:WorkRoot 'hydrogen'
  }
  return (Test-Path -LiteralPath (Join-Path $hLane 'STOP') -PathType Leaf)
}

# Raw-byte redirection: gh writes UTF-8, which PowerShell 5.1 would otherwise decode with the console code page.
function Invoke-Tool {
  param([string]$FilePath, [string]$Arguments, [string]$OutPath, [string]$ErrPath, [string]$WorkingDirectory)
  $parameters = @{
    FilePath = $FilePath; ArgumentList = $Arguments; RedirectStandardOutput = $OutPath
    RedirectStandardError = $ErrPath; WindowStyle = 'Hidden'; Wait = $true; PassThru = $true
  }
  if ($WorkingDirectory) { $parameters['WorkingDirectory'] = $WorkingDirectory }
  $process = Start-Process @parameters
  return $process.ExitCode
}

function Test-NetworkFailure {
  param([string]$Text)
  if ([string]::IsNullOrWhiteSpace($Text)) { return $false }
  return ($Text -match '(?i)\bEOF\b|handshake|schannel|Could not resolve host|Failed to connect|connection (was )?(reset|refused|closed)|i/o timeout|TLS|unable to access|error connecting to|no such host')
}

# Runs from the state root, which is never a git checkout, so gh never reads repository context from the cwd.
function Invoke-Gh {
  param([string]$Arguments)
  $out = Join-Path $script:AutopilotDir '.gh.out.tmp'
  $err = Join-Path $script:AutopilotDir '.gh.err.tmp'
  for ($try = 1; ; $try++) {
    $code = Invoke-Tool $script:GhPath $Arguments $out $err $script:WorkRoot
    $result = [pscustomobject]@{ exitCode = $code; text = (Read-Text $out); error = (Read-Text $err) }
    if ($code -eq 0 -or $try -ge 4 -or -not (Test-NetworkFailure $result.error)) { return $result }
    Write-Log ('gh network failure, retry ' + $try + '/3: ' + (ConvertTo-SingleLine ([string]$result.error) 160))
    Start-Sleep -Seconds (20 * $try)
  }
}

function Invoke-Git {
  param([string]$Arguments)
  $out = Join-Path $script:AutopilotDir '.git.out.tmp'
  $err = Join-Path $script:AutopilotDir '.git.err.tmp'
  for ($try = 1; ; $try++) {
    $code = Invoke-Tool $script:GitPath $Arguments $out $err $script:WorkRoot
    $result = [pscustomobject]@{ exitCode = $code; text = (Read-Text $out); error = (Read-Text $err) }
    $combined = [string]$result.error + "`n" + [string]$result.text
    if ($code -eq 0 -or $try -ge 4 -or -not (Test-NetworkFailure $combined)) { return $result }
    Write-Log ('git network failure, retry ' + $try + '/3: ' + (ConvertTo-SingleLine $combined 160))
    Start-Sleep -Seconds (20 * $try)
  }
}

function Invoke-SelfSync {
  param($State)
  if ([string]::IsNullOrWhiteSpace($SyncSource) -or [string]::IsNullOrWhiteSpace($SyncTarget)) { return }
  if (-not (Test-Path -LiteralPath $SyncSource -PathType Container)) {
    Write-Log ('self-sync skipped: source clone missing at ' + $SyncSource)
    return
  }
  if (-not $script:GitPath) {
    $git = Get-Command -Name 'git' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $git) {
      Write-Log 'self-sync skipped: git was not found on PATH'
      return
    }
    $script:GitPath = $git.Source
  }
  if (-not $script:RobocopyPath) {
    $rc = Join-Path ([Environment]::GetFolderPath('System')) 'robocopy.exe'
    if (-not (Test-Path -LiteralPath $rc -PathType Leaf)) {
      $rcCmd = Get-Command -Name 'robocopy' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($rcCmd) { $rc = $rcCmd.Source } else { $rc = $null }
    }
    if (-not $rc) {
      Write-Log 'self-sync skipped: robocopy was not found'
      return
    }
    $script:RobocopyPath = $rc
  }

  $pull = Invoke-Git ('-C ' + (Quote-Argument $SyncSource) + ' pull --ff-only origin main')
  if ($pull.exitCode -ne 0) {
    $pullDiag = [string]$pull.error + ' ' + [string]$pull.text
    $resetOk = $false
    if ($pullDiag -match '(?i)Not possible to fast-forward|divergent branches|unrelated histories') {
      $status = Invoke-Git ('-C ' + (Quote-Argument $SyncSource) + ' status --porcelain')
      if ($status.exitCode -eq 0 -and [string]::IsNullOrWhiteSpace([string]$status.text)) {
        $fetch = Invoke-Git ('-C ' + (Quote-Argument $SyncSource) + ' fetch origin main')
        if ($fetch.exitCode -eq 0) {
          $mbCheck = Invoke-Git ('-C ' + (Quote-Argument $SyncSource) + ' merge-base HEAD origin/main')
          if ($mbCheck.exitCode -eq 0) {
            Write-Log 'self-sync: local checkout diverged from origin/main with shared history; refusing automatic reset to preserve local commits'
          } else {
            $oldHeadRes = Invoke-Git ('-C ' + (Quote-Argument $SyncSource) + ' rev-parse HEAD')
            $oldHead = ([string]$oldHeadRes.text).Trim()
            if ($oldHeadRes.exitCode -eq 0 -and $oldHead -match '^[0-9a-fA-F]{40}$') {
              $backupRef = 'refs/backups/pre-squash-sync-' + [DateTime]::UtcNow.ToString('yyyyMMddTHHmmss') + '-' + $oldHead.Substring(0, 7)
              $saveRef = Invoke-Git ('-C ' + (Quote-Argument $SyncSource) + ' update-ref ' + $backupRef + ' ' + $oldHead)
              if ($saveRef.exitCode -eq 0) {
                $reset = Invoke-Git ('-C ' + (Quote-Argument $SyncSource) + ' reset --hard origin/main')
                if ($reset.exitCode -eq 0) {
                  Write-Log ('self-sync: reset clean checkout to squashed origin/main (saved prior HEAD at ' + $backupRef + ')')
                  $resetOk = $true
                } else {
                  Write-Log ('self-sync: git reset --hard origin/main failed (exit ' + $reset.exitCode + '): ' + (ConvertTo-SingleLine (Get-ErrorSummary $reset) 200))
                }
              } else {
                Write-Log ('self-sync: could not save backup ref ' + $backupRef + ' before reset: ' + (ConvertTo-SingleLine (Get-ErrorSummary $saveRef) 200))
              }
            } else {
              Write-Log 'self-sync: could not resolve prior HEAD SHA before reset; skipping reset'
            }
          }
        } else {
          Write-Log ('self-sync: git fetch origin main failed (exit ' + $fetch.exitCode + '): ' + (ConvertTo-SingleLine (Get-ErrorSummary $fetch) 200))
        }
      } else {
        Write-Log ('self-sync: git pull failed (exit ' + $pull.exitCode + ') and checkout is not clean (status exit ' + $status.exitCode + '): ' + (ConvertTo-SingleLine (Get-ErrorSummary $pull) 200))
      }
    } else {
      Write-Log ('self-sync: git pull failed (exit ' + $pull.exitCode + '): ' + (ConvertTo-SingleLine (Get-ErrorSummary $pull) 200))
    }
    if (-not $resetOk) { return }
  }

  $rev = Invoke-Git ('-C ' + (Quote-Argument $SyncSource) + ' rev-parse HEAD')
  if ($rev.exitCode -ne 0 -or [string]::IsNullOrWhiteSpace([string]$rev.text)) {
    Write-Log ('self-sync: git rev-parse HEAD failed: ' + (ConvertTo-SingleLine (Get-ErrorSummary $rev) 200))
    return
  }
  $sha = ([string]$rev.text).Trim()
  $folders = @('dev-loop', 'pr-review')
  $allTargetsExist = $true
  foreach ($folder in $folders) {
    $dstCheck = Join-Path $SyncTarget $folder
    if (-not (Test-Path -LiteralPath $dstCheck -PathType Container)) {
      $allTargetsExist = $false
      break
    }
  }
  if ($sha -eq [string]$State['lastSyncedSha'] -and $allTargetsExist) {
    Write-Log ('self-sync: SHA ' + $sha + ' unchanged; skipping mirror')
    return
  }

  $rcOut = Join-Path $script:AutopilotDir '.robocopy.out.tmp'
  $rcErr = Join-Path $script:AutopilotDir '.robocopy.err.tmp'
  $mirrorOk = $true
  foreach ($folder in $folders) {
    $srcDir = Join-Path (Join-Path $SyncSource 'scripts') $folder
    $dstDir = Join-Path $SyncTarget $folder
    if (-not (Test-Path -LiteralPath $srcDir -PathType Container)) {
      Write-Log ('self-sync: source folder missing: ' + $srcDir)
      $mirrorOk = $false
      break
    }
    [IO.Directory]::CreateDirectory($dstDir) | Out-Null
    $rcArgs = (Quote-Argument $srcDir) + ' ' + (Quote-Argument $dstDir) + ' /MIR /R:2 /W:3 /NFL /NDL /NJH /NJS /NP'
    $rcCode = Invoke-Tool $script:RobocopyPath $rcArgs $rcOut $rcErr $script:WorkRoot
    if ($rcCode -lt 0 -or $rcCode -ge 8) {
      $rcMsg = ConvertTo-SingleLine ([string](Read-Text $rcErr) + ' ' + [string](Read-Text $rcOut)) 200
      Write-Log ('self-sync: robocopy failed for scripts\' + $folder + ' (exit ' + $rcCode + '): ' + $rcMsg)
      $mirrorOk = $false
      break
    }
  }

  if ($mirrorOk) {
    $State['lastSyncedSha'] = $sha
    Save-WatchdogState $State
    Write-Log ('self-sync: synced SHA ' + $sha + ' (mirrored scripts\dev-loop and scripts\pr-review)')
  }
}

function Initialize-GuiTypes {
  if ($script:GuiTypesLoaded) { return }
  Add-Type -AssemblyName System.Windows.Forms
  if ($null -eq ('DevLoopWindows' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class DevLoopWindows {
  public sealed class WindowInfo {
    public IntPtr Handle { get; set; }
    public string Title { get; set; }
    public int Rank { get; set; }
  }
  public sealed class ForegroundInfo {
    public IntPtr Handle { get; set; }
    public string ClassName { get; set; }
    public string ProcessName { get; set; }
    public bool HasShellFlyoutOpen { get; set; }
  }
  public sealed class HealthWindowCounts {
    public int HungWindows { get; set; }
    public int NotRespondingDialogs { get; set; }
  }
  delegate bool EnumProc(IntPtr h, IntPtr p);
  [StructLayout(LayoutKind.Sequential)]
  struct LASTINPUTINFO {
    public uint cbSize;
    public uint dwTime;
  }
  const uint GW_OWNER = 4;
  const int DWMWA_CLOAKED = 14;
  public const uint WM_CLOSE = 0x0010;
  static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
  const uint SWP_NOSIZE = 0x0001;
  const uint SWP_NOMOVE = 0x0002;
  const uint SWP_SHOWWINDOW = 0x0040;
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsHungAppWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  // True when the top-level window under screen point (x, y) is h, so a click there lands on h.
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr wParam, IntPtr lParam);
  // Answers "Don't Save" on the native save prompt (#32770) owned by window h; true when a button was clicked.
  public static bool DismissSavePrompt(IntPtr h) {
    IntPtr dialog = IntPtr.Zero;
    EnumWindows((w, p) => {
      if (IsWindowVisible(w) && GetWindow(w, GW_OWNER) == h && GetWindowClass(w) == "#32770") { dialog = w; return false; }
      return true;
    }, IntPtr.Zero);
    if (dialog == IntPtr.Zero) return false;
    IntPtr button = IntPtr.Zero;
    EnumChildWindows(dialog, (c, p) => {
      string t = GetWindowTitle(c).Replace("&", "");
      if (GetWindowClass(c) == "Button" && (t == "Don't Save" || t == "Don\u2019t Save" || t == "\u4e0d\u4fdd\u5b58")) { button = c; return false; }
      return true;
    }, IntPtr.Zero);
    if (button == IntPtr.Zero) return false;
    SendMessage(button, 0x00F5, IntPtr.Zero, IntPtr.Zero);
    return true;
  }
  public static bool IsPointOnWindow(IntPtr h, int x, int y) {
    var pt = new POINT { X = x, Y = y };
    IntPtr hit = WindowFromPoint(pt);
    if (hit == IntPtr.Zero) return false;
    return GetAncestor(hit, 2) == h;
  }
  // Raises or unpins a window in the topmost Z-order band without taking foreground rights.
  public static bool SetTopmost(IntPtr h, bool on) {
    if (h == IntPtr.Zero) return false;
    return SetWindowPos(h, on ? HWND_TOPMOST : HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
  }
  static string GetWindowTitle(IntPtr h) {
    var sb = new StringBuilder(1024);
    int len = GetWindowText(h, sb, sb.Capacity);
    return len > 0 ? sb.ToString() : "";
  }
  static string GetWindowClass(IntPtr h) {
    var sb = new StringBuilder(256);
    int len = GetClassName(h, sb, sb.Capacity);
    return len > 0 ? sb.ToString() : "";
  }
  static string GetProcessName(IntPtr h) {
    uint pid = 0;
    GetWindowThreadProcessId(h, out pid);
    if (pid == 0) return "";
    try {
      using (var proc = Process.GetProcessById((int)pid)) {
        return proc.ProcessName ?? "";
      }
    } catch {
      return "";
    }
  }
  static bool IsWindowCloaked(IntPtr h) {
    try {
      int cloaked = 0;
      return DwmGetWindowAttribute(h, DWMWA_CLOAKED, out cloaked, sizeof(int)) == 0 && cloaked != 0;
    } catch {
      return false;
    }
  }
  // Returns 2 for a clean Agents/workspace title (no open editor prefix/suffix or dirty marker),
  // 1 when an open editor file is indicated in the title, and 0 when the title does not match.
  static int GetBareMatchQuality(string title, string bare) {
    bool isDirty = title.IndexOf('\u25CF') >= 0;
    string tail = " " + bare;
    if (title.Equals(bare, StringComparison.OrdinalIgnoreCase)) {
      return isDirty ? 1 : 2;
    }
    if (title.EndsWith(tail, StringComparison.OrdinalIgnoreCase)) {
      bool hasEditorPrefix = title.EndsWith(" - " + bare, StringComparison.OrdinalIgnoreCase);
      return (isDirty || hasEditorPrefix) ? 1 : 2;
    }
    if (title.StartsWith(bare + " - ", StringComparison.OrdinalIgnoreCase) ||
        title.IndexOf(tail + " - ", StringComparison.OrdinalIgnoreCase) >= 0) {
      return 1;
    }
    return 0;
  }
  static int GetWindowRank(string title, string folder) {
    if (string.IsNullOrEmpty(folder) || string.IsNullOrEmpty(title)) return 0;
    int wsQuality = GetBareMatchQuality(title, folder + " (Workspace) - Devin");
    if (wsQuality == 2) return 4;
    int plainQuality = GetBareMatchQuality(title, folder + " - Devin");
    if (plainQuality == 2) return 3;
    if (wsQuality == 1) return 2;
    if (plainQuality == 1) return 1;
    return 0;
  }
  static bool HasVisibleShellFlyout() {
    bool found = false;
    EnumWindows((h, p) => {
      if (!IsWindowVisible(h) || IsWindowCloaked(h)) return true;
      RECT r;
      if (!GetWindowRect(h, out r) || (r.Right - r.Left) <= 0 || (r.Bottom - r.Top) <= 0) return true;
      string cls = GetWindowClass(h);
      string proc = GetProcessName(h);
      if (string.Equals(cls, "ControlCenterWindow", StringComparison.OrdinalIgnoreCase) ||
          string.Equals(cls, "NotifyIconOverflowWindow", StringComparison.OrdinalIgnoreCase) ||
          string.Equals(cls, "TopLevelWindowForOverflowXamlIsland", StringComparison.OrdinalIgnoreCase) ||
          (string.Equals(cls, "Xaml_WindowedPopupClass", StringComparison.OrdinalIgnoreCase) && (r.Right - r.Left) >= 100 && (r.Bottom - r.Top) >= 100) ||
          string.Equals(proc, "ShellHost", StringComparison.OrdinalIgnoreCase) ||
          string.Equals(proc, "ShellExperienceHost", StringComparison.OrdinalIgnoreCase) ||
          string.Equals(proc, "StartMenuExperienceHost", StringComparison.OrdinalIgnoreCase) ||
          string.Equals(proc, "SearchHost", StringComparison.OrdinalIgnoreCase)) {
        found = true;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static ForegroundInfo GetForegroundInfo() {
    IntPtr h = GetForegroundWindow();
    var info = new ForegroundInfo { Handle = h, ClassName = "", ProcessName = "", HasShellFlyoutOpen = false };
    if (h == IntPtr.Zero) return info;
    info.ClassName = GetWindowClass(h);
    info.ProcessName = GetProcessName(h);
    if (string.Equals(info.ClassName, "Shell_TrayWnd", StringComparison.OrdinalIgnoreCase)) {
      info.HasShellFlyoutOpen = HasVisibleShellFlyout();
    }
    return info;
  }
  public static bool CloseWindow(IntPtr h) {
    if (h == IntPtr.Zero) return false;
    return PostMessage(h, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
  }
  // Devin Desktop titles a window "<folder> - Devin", "<folder> (Workspace) - Devin", or
  // "<session title> <folder> ... - Devin", plus " - <open editor>" when a file is open.
  public static WindowInfo[] FindAll(string folder) {
    var list = new List<WindowInfo>();
    var order = new Dictionary<IntPtr, int>();
    int idx = 0;
    EnumWindows((h, p) => {
      if (!IsWindowVisible(h)) return true;
      if (GetWindow(h, GW_OWNER) != IntPtr.Zero) return true;
      string title = GetWindowTitle(h);
      if (string.IsNullOrWhiteSpace(title)) return true;
      string proc = GetProcessName(h);
      if (!string.Equals(proc, "Devin", StringComparison.OrdinalIgnoreCase)) return true;
      var item = new WindowInfo {
        Handle = h,
        Title = title,
        Rank = GetWindowRank(title, folder)
      };
      order[h] = idx++;
      list.Add(item);
      return true;
    }, IntPtr.Zero);
    list.Sort((a, b) => {
      int cmp = b.Rank.CompareTo(a.Rank);
      if (cmp != 0) return cmp;
      return order[a.Handle].CompareTo(order[b.Handle]);
    });
    return list.ToArray();
  }
  public static IntPtr Find(string folder) {
    WindowInfo[] all = FindAll(folder);
    if (all.Length > 0 && all[0].Rank > 0) return all[0].Handle;
    return IntPtr.Zero;
  }
  public static HealthWindowCounts GetHealthWindowCounts(int[] pids) {
    var counts = new HealthWindowCounts { HungWindows = 0, NotRespondingDialogs = 0 };
    if (pids == null || pids.Length == 0) return counts;
    var pidSet = new Dictionary<uint, bool>();
    for (int i = 0; i < pids.Length; i++) {
      if (pids[i] > 0) pidSet[(uint)pids[i]] = true;
    }
    if (pidSet.Count == 0) return counts;
    EnumWindows((h, p) => {
      if (!IsWindowVisible(h)) return true;
      uint pid = 0;
      GetWindowThreadProcessId(h, out pid);
      if (pid == 0 || !pidSet.ContainsKey(pid)) return true;
      if (IsHungAppWindow(h)) counts.HungWindows++;
      if (GetWindowClass(h) == "#32770" && GetWindowTitle(h) == "Devin") counts.NotRespondingDialogs++;
      return true;
    }, IntPtr.Zero);
    return counts;
  }
  public static double GetUserIdleSeconds() {
    var info = new LASTINPUTINFO();
    info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
    if (!GetLastInputInfo(ref info)) return 0.0;
    uint now = unchecked((uint)Environment.TickCount);
    uint elapsedMs = unchecked(now - info.dwTime);
    return elapsedMs / 1000.0;
  }
}
'@
  }
  $script:GuiTypesLoaded = $true
}

function Test-DevinForeground {
  param([IntPtr]$Window)
  return ($Window -ne [IntPtr]::Zero -and [DevLoopWindows]::GetForegroundWindow() -eq $Window)
}

function Test-ShellFlyoutForeground {
  param($Foreground)
  if ($null -eq $Foreground) { return $false }
  $cls = [string]$Foreground.ClassName
  $proc = [string]$Foreground.ProcessName
  if ($cls -ieq 'ControlCenterWindow') { return $true }
  if (@('ShellHost', 'ShellExperienceHost', 'StartMenuExperienceHost', 'SearchHost') -contains $proc) { return $true }
  if ($cls -ieq 'Shell_TrayWnd' -and [bool]$Foreground.HasShellFlyoutOpen) { return $true }
  return $false
}

function Close-ExtraDevinWindows {
  param([string]$Folder)
  $all = @([DevLoopWindows]::FindAll($Folder))
  if ($all.Count -le 1) { return 0 }
  $preferred = [IntPtr]::Zero
  if ($all[0].Rank -gt 0) {
    $preferred = $all[0].Handle
  }
  # Close only what is provably ours: duplicate windows for this workspace, and empty
  # folderless chats ("Devin - <untitled or /bypass>") left by failed kickoffs. Sessions in other
  # folders are kept, and nothing is closed while no window matches this workspace.
  if ($preferred -eq [IntPtr]::Zero) {
    # Still answer save prompts left on folderless windows; their buffers only hold kickoff text.
    foreach ($win in $all) {
      if ([string]$win.Title -match '^Devin( - |$)' -and [DevLoopWindows]::DismissSavePrompt($win.Handle)) {
        Write-Log 'discarded a save prompt on a folderless Devin window'
      }
    }
    return 0
  }
  $closed = 0
  foreach ($win in $all) {
    if ($win.Handle -eq $preferred) { continue }
    if (-not ($win.Rank -gt 0 -or [string]$win.Title -match '^Devin( - |$)')) { continue }
    # A dirty editor (title carries the U+25CF marker) answers WM_CLOSE with a save prompt. In a
    # folderless window the buffer only ever holds text a failed kickoff pasted (such as "/bypass"),
    # so the prompt is answered "Don't Save"; a dirty duplicate of the workspace window is left alone.
    $isDirty = (([string]$win.Title).IndexOf([char]0x25CF) -ge 0)
    $isFolderless = ([string]$win.Title -match '^Devin( - |$)')
    if ($isDirty -and -not $isFolderless) { continue }
    $null = [DevLoopWindows]::DismissSavePrompt($win.Handle)
    if ([DevLoopWindows]::CloseWindow($win.Handle)) {
      if ($isDirty) {
        Start-Sleep -Milliseconds 1500
        if ([DevLoopWindows]::DismissSavePrompt($win.Handle)) {
          Write-Log 'discarded an unsaved folderless Devin buffer left by an earlier kickoff'
        }
      }
      $closed++
    }
  }
  if ($closed -gt 0) {
    if ($preferred -ne [IntPtr]::Zero) {
      Write-Log ('closed ' + $closed + ' extra Devin Desktop window(s) (kept "' + (ConvertTo-SingleLine $all[0].Title 120) + '")')
    } else {
      Write-Log ('closed ' + $closed + ' extra non-matching Devin Desktop window(s) (none matched "' + $Folder + '")')
    }
    Start-Sleep -Milliseconds 500
  }
  return $closed
}

function Set-DevinForeground {
  param([IntPtr]$Window)
  if ($Window -eq [IntPtr]::Zero) { return $false }
  $fg = [DevLoopWindows]::GetForegroundInfo()
  if (Test-ShellFlyoutForeground $fg) {
    [DevLoopWindows]::keybd_event(0x1B, 0, 0, [UIntPtr]::Zero)
    [DevLoopWindows]::keybd_event(0x1B, 0, 2, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 500
    Write-Log ('dismissed shell flyout (class=' + $fg.ClassName + ', process=' + $fg.ProcessName + ')')
  }
  for ($attempt = 0; $attempt -lt 2; $attempt++) {
    [DevLoopWindows]::ShowWindow($Window, 9) | Out-Null
    # A tap of Alt lets a background process take the foreground.
    [DevLoopWindows]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [DevLoopWindows]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
    [DevLoopWindows]::SetForegroundWindow($Window) | Out-Null
    Start-Sleep -Milliseconds 800
    if (Test-DevinForeground $Window) { return $true }
    if ($attempt -eq 1) {
      # On Nyx every SetForegroundWindow variant (Alt tap, AttachThreadInput, SwitchToThisWindow,
      # a zero foreground-lock timeout) is refused for the scheduled-task process, but a real click
      # activates the window. Restore if minimized, maximize, temporarily lift topmost above
      # covering non-topmost windows, and click the chat input point only when that point is on
      # the Devin window itself.
      if ([DevLoopWindows]::IsIconic($Window)) {
        [DevLoopWindows]::ShowWindow($Window, 9) | Out-Null
        Start-Sleep -Milliseconds 300
      }
      [DevLoopWindows]::ShowWindow($Window, 3) | Out-Null
      Start-Sleep -Milliseconds 800
      try {
        [DevLoopWindows]::SetTopmost($Window, $true) | Out-Null
        Start-Sleep -Milliseconds 300
        $rect = New-Object DevLoopWindows+RECT
        if ([DevLoopWindows]::GetWindowRect($Window, [ref]$rect)) {
          $width = $rect.Right - $rect.Left
          $height = $rect.Bottom - $rect.Top
          $x = [int]($rect.Left + $width * 0.60)
          $y = [int]($rect.Bottom - $height * 0.11)
          if ([DevLoopWindows]::IsPointOnWindow($Window, $x, $y)) {
            [DevLoopWindows]::SetCursorPos($x, $y) | Out-Null
            Start-Sleep -Milliseconds 200
            [DevLoopWindows]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
            [DevLoopWindows]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 800
            if (Test-DevinForeground $Window) {
              Write-Log 'focused Devin window by clicking its chat input (SetForegroundWindow refused)'
              return $true
            }
          } else {
            Write-Log 'focus click skipped: another window covers the Devin chat input'
          }
        }
      } finally {
        [DevLoopWindows]::SetTopmost($Window, $false) | Out-Null
      }
    }
    if ($attempt -eq 0) {
      $fgRetry = [DevLoopWindows]::GetForegroundInfo()
      if (Test-ShellFlyoutForeground $fgRetry) {
        [DevLoopWindows]::keybd_event(0x1B, 0, 0, [UIntPtr]::Zero)
        [DevLoopWindows]::keybd_event(0x1B, 0, 2, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 500
        Write-Log ('dismissed shell flyout on focus retry (class=' + $fgRetry.ClassName + ', process=' + $fgRetry.ProcessName + ')')
      }
    }
  }
  return $false
}

# Keyboard shortcuts toggle the chat panel or land in an open editor depending on what had focus, so the
# chat input is clicked instead: maximized, it is the box at the bottom of the right-hand Devin panel.
# No Ctrl+A/Delete afterwards: if the click ever lands in an editor, a paste is recoverable, a wipe is not.
# Finds Devin's chat composer (the Slate editor exposed as an Edit control named Prompt) through UI
# Automation, so the click lands in the chat in both the Agents view and the IDE view's side panel.
# Chromium builds its accessibility tree only after a first UIA query, so one wake-up pass runs per script run.
function Find-DevinPromptElement {
  param([IntPtr]$Window)
  try {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes -ErrorAction Stop
    $root = [Windows.Automation.AutomationElement]::FromHandle($Window)
    if ($null -eq $root) { return $null }
    $cond = New-Object Windows.Automation.AndCondition(
      (New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Edit)),
      (New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::NameProperty, 'Prompt')))
    $found = $root.FindAll([Windows.Automation.TreeScope]::Descendants, $cond)
    if ($found.Count -eq 0 -and -not $script:DevinUiaWoken) {
      $script:DevinUiaWoken = $true
      $null = $root.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition).Count
      Start-Sleep -Seconds 4
      $found = $root.FindAll([Windows.Automation.TreeScope]::Descendants, $cond)
    }
    $best = $null
    $bestBottom = [double]::MinValue
    foreach ($el in $found) {
      try {
        if ($el.Current.IsOffscreen) { continue }
        $r = $el.Current.BoundingRectangle
        if ($r.IsEmpty) { continue }
        if ([double]::IsInfinity($r.X) -or [double]::IsNaN($r.X) -or [double]::IsInfinity($r.Y) -or [double]::IsNaN($r.Y)) { continue }
        if ($r.Width -le 0 -or $r.Height -le 0) { continue }
        $bottom = $r.Y + $r.Height
        if ($bottom -gt $bestBottom) { $bestBottom = $bottom; $best = $el }
      } catch { continue }
    }
    return $best
  } catch {
    return $null
  }
}

function Focus-DevinChatInput {
  param([IntPtr]$Window)
  if (-not (Set-DevinForeground $Window)) { return $false }
  if ([DevLoopWindows]::IsIconic($Window)) {
    [DevLoopWindows]::ShowWindow($Window, 9) | Out-Null
    Start-Sleep -Milliseconds 300
  }
  [DevLoopWindows]::ShowWindow($Window, 3) | Out-Null
  Start-Sleep -Milliseconds 800
  # A briefly flashing console from another scheduled task can take the foreground; log who holds it and retry the click focus.
  for ($focusTry = 1; -not (Test-DevinForeground $Window); $focusTry++) {
    $holder = [DevLoopWindows]::GetForegroundInfo()
    if ($null -ne $holder) {
      Write-Log ('chat input focus lost (try ' + $focusTry + '/3) to class=' + [string]$holder.ClassName + ' process=' + [string]$holder.ProcessName)
    } else {
      Write-Log ('chat input focus lost (try ' + $focusTry + '/3) to an unknown window')
    }
    if ($focusTry -ge 3) { return $false }
    Start-Sleep -Seconds 3
    if (-not (Set-DevinForeground $Window)) { continue }
    Start-Sleep -Milliseconds 500
  }
  try {
    [DevLoopWindows]::SetTopmost($Window, $true) | Out-Null
    Start-Sleep -Milliseconds 300
    $prompt = Find-DevinPromptElement $Window
    if ($null -ne $prompt) {
      # UI Automation reports physical pixels, while this (DPI-unaware) process clicks in scaled
      # coordinates, so map the Prompt box through the window's UIA rectangle onto GetWindowRect.
      $pr = $prompt.Current.BoundingRectangle
      $rr = [Windows.Automation.AutomationElement]::FromHandle($Window).Current.BoundingRectangle
      $wr = New-Object DevLoopWindows+RECT
      if (-not [DevLoopWindows]::GetWindowRect($Window, [ref]$wr) -or $rr.Width -le 0 -or $rr.Height -le 0) { return $false }
      $sx = ($wr.Right - $wr.Left) / $rr.Width
      $sy = ($wr.Bottom - $wr.Top) / $rr.Height
      $px = [int]($wr.Left + ($pr.X + $pr.Width / 2 - $rr.X) * $sx)
      $py = [int]($wr.Top + ($pr.Y + $pr.Height / 2 - $rr.Y) * $sy)
      if (-not [DevLoopWindows]::IsPointOnWindow($Window, $px, $py)) {
        Write-Log 'chat input click skipped: another window covers the Devin Prompt box'
        return $false
      }
      [DevLoopWindows]::SetCursorPos($px, $py) | Out-Null
      Start-Sleep -Milliseconds 200
      [DevLoopWindows]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
      [DevLoopWindows]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 600
      return (Test-DevinForeground $Window)
    }
    Write-Log 'chat input: UI Automation found no Prompt box; using the fixed click point'
    $rect = New-Object DevLoopWindows+RECT
    if (-not [DevLoopWindows]::GetWindowRect($Window, [ref]$rect)) { return $false }
    $width = $rect.Right - $rect.Left
    $height = $rect.Bottom - $rect.Top
    # Fallback only: aimed at the Agents view with its right-hand panel hidden (maximized window);
    # in the IDE view this point is the editor, which is why the UI Automation path comes first.
    # The input box is centred in the chat column; a "N files changed" strip above it pushes it down,
    # so aim low (11% from the bottom) and at 60% of the width, inside the box with or without the strip.
    $x = [int]($rect.Left + $width * 0.60)
    $y = [int]($rect.Bottom - $height * 0.11)
    if (-not [DevLoopWindows]::IsPointOnWindow($Window, $x, $y)) {
      Write-Log 'chat input click skipped: another window covers the Devin chat input'
      return $false
    }
    [DevLoopWindows]::SetCursorPos($x, $y) | Out-Null
    Start-Sleep -Milliseconds 200
    [DevLoopWindows]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    [DevLoopWindows]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 600
    return (Test-DevinForeground $Window)
  } finally {
    [DevLoopWindows]::SetTopmost($Window, $false) | Out-Null
  }
}

function Send-DevinKeysSafe {
  param([IntPtr]$Window, [string]$Keys)
  if (-not (Test-DevinForeground $Window)) { return $false }
  [Windows.Forms.SendKeys]::SendWait($Keys)
  return $true
}

function Send-DevinTextSafe {
  param([IntPtr]$Window, [string]$Text)
  if (-not (Test-DevinForeground $Window)) { return $false }
  [Windows.Forms.Clipboard]::SetText($Text)
  Start-Sleep -Milliseconds 300
  if (-not (Test-DevinForeground $Window)) { return $false }
  [Windows.Forms.SendKeys]::SendWait('^v')
  Start-Sleep -Milliseconds 800
  if (-not (Test-DevinForeground $Window)) { return $false }
  [Windows.Forms.SendKeys]::SendWait('{ENTER}')
  return $true
}

function Read-LogLinesShared {
  param([string]$Path)
  $lines = New-Object Collections.Generic.List[string]
  $stream = $null
  $reader = $null
  try {
    $share = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
    $stream = New-Object IO.FileStream($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, $share)
    $reader = New-Object IO.StreamReader($stream, [Text.Encoding]::UTF8, $true)
    while ($null -ne ($line = $reader.ReadLine())) {
      $null = $lines.Add($line)
    }
  } catch {
    return @()
  } finally {
    if ($reader) { $reader.Dispose() }
    elseif ($stream) { $stream.Dispose() }
  }
  return $lines.ToArray()
}

# Windows does not refresh LastWriteTime while Devin holds a log open for appending, so logs are picked
# by creation time (a desktop session can run for days) and activity is read from the line timestamps.
function Get-DevinLogFiles {
  param([string]$Logs)
  $cutoff = [DateTime]::Now.AddDays(-7)
  return @(Get-ChildItem -LiteralPath $Logs -Filter 'devin_*.log' -File -ErrorAction SilentlyContinue |
    Where-Object { $_.CreationTime -ge $cutoff })
}

function Wait-DevinBypass {
  param([DateTime]$Since, [int]$Seconds)
  $logs = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'Devin\cli\logs'
  $deadline = [DateTime]::Now.AddSeconds($Seconds)
  $styles = [Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal
  $sinceUtc = $Since.ToUniversalTime().AddSeconds(-1)
  while ([DateTime]::Now -lt $deadline) {
    Start-Sleep -Seconds 2
    if (-not (Test-Path -LiteralPath $logs -PathType Container)) { continue }
    $files = Get-DevinLogFiles $logs
    foreach ($file in $files) {
      foreach ($line in (Read-LogLinesShared $file.FullName)) {
        if ($line -notmatch 'handle_slash_command_on_chain:apply_mode_change|ModeChange\(Bypass\)') { continue }
        if ($line -notmatch '^(\S+Z)(?:\s|$)') { continue }
        $parsed = [DateTime]::MinValue
        if ([DateTime]::TryParse($Matches[1], [Globalization.CultureInfo]::InvariantCulture, $styles, [ref]$parsed)) {
          if ($parsed -ge $sinceUtc) { return $true }
        }
      }
    }
  }
  return $false
}

function Send-DevinBypassCommandSafe {
  param([IntPtr]$Window)
  if (-not (Set-DevinForeground $Window)) { return $false }
  if (-not (Focus-DevinChatInput $Window)) { return $false }
  $modeSince = [DateTime]::Now
  if (-not (Send-DevinTextSafe $Window '/bypass')) { return $false }
  if (-not (Send-DevinKeysSafe $Window '{ENTER}')) { return $false }
  return (Wait-DevinBypass $modeSince 20)
}

function Wait-DevinSessionNew {
  param([DateTime]$Since, [int]$Seconds)
  $logs = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'Devin\cli\logs'
  $deadline = [DateTime]::Now.AddSeconds($Seconds)
  $styles = [Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal
  $sinceUtc = $Since.ToUniversalTime().AddSeconds(-1)
  while ($true) {
    if (Test-Stop) { return $false }
    if (Test-Path -LiteralPath $logs -PathType Container) {
      $files = @(Get-DevinLogFiles $logs)
      foreach ($file in $files) {
        foreach ($line in (Read-LogLinesShared $file.FullName)) {
          # session/new when Ctrl+N created a backend session; session/prompt when the mission reached a chat
          # whose session already existed (an empty IDE-view side chat logs no session/new).
          if ($line -notmatch '(?i)method="session/(new|prompt)"') { continue }
          if ($line -notmatch '^(\S+Z)(?:\s|$)') { continue }
          $parsed = [DateTime]::MinValue
          if ([DateTime]::TryParse($Matches[1], [Globalization.CultureInfo]::InvariantCulture, $styles, [ref]$parsed)) {
            if ($parsed -ge $sinceUtc) { return $true }
          }
        }
      }
    }
    if ([DateTime]::Now -ge $deadline) { break }
    Start-Sleep -Seconds 2
  }
  return $false
}

function Get-AutopilotMessage {
  param(
    [switch]$Nudge,
    [switch]$FreshSession
  )
  $soloPlan = Join-Path $PSScriptRoot 'solo-v3.md'
  $soloStatePath = Join-Path $script:AutopilotDir 'solo-v3.json'
  $soloState = Read-JsonFile $soloStatePath
  $soloPhase = ''
  if ($soloState) { $soloPhase = ([string](Get-JsonProp $soloState 'phase')).Trim().ToLowerInvariant() }
  $hPausedNote = 'skip nyx/h- PRs and lane-hydrogen issues while Hydrogen is active (adopt them under C:\tivano\dev-loop\hydrogen\claims\issue-<n>.lock when C:\tivano\dev-loop\hydrogen\STOP exists)'
  if ($soloState -and (Test-Path -LiteralPath $soloPlan) -and $soloPhase -ne 'done') {
    $message = 'Continue the mission: first re-read ' + $soloPlan + ' and ' + $script:PromptPath + ', then check open nyx/ PRs on GitHub, ' + $script:ProgressPath + ', and ' + $soloStatePath + '. Never merge PRs yourself: the watchdog merges any PR whose gate passed and nyx/audit is success on the exact head. Keep working through every phase, milestone, and polling cycle without waiting for a person. Do not end your turn with a checkpoint while work remains. Drain all actionable open nyx/(h-)?<n>-* PRs whose issue #<n> is open and labelled ' + $Label + ' without parked (' + $hPausedNote + '; treat gate-passed PRs with nyx/audit success, pending, absent, or arbitration pending as waiting) before starting any new issue; label a new issue lane-devin when you start it.'
  } elseif ($Nudge) {
    $message = 'Continue the autopilot task: first re-read ' + $script:PromptPath + ', then check open nyx/ PRs on GitHub and ' + $script:ProgressPath + '. Never merge PRs yourself: the watchdog merges any PR whose gate passed and nyx/audit is success on the exact head. Keep going (queue, parked revisits, hands-on milestone, and 30-minute polling). Drain all actionable open nyx/(h-)?<n>-* PRs whose issue #<n> is open and labelled ' + $Label + ' without parked (' + $hPausedNote + '; treat gate-passed PRs with nyx/audit success, pending, absent, or arbitration pending as waiting) before starting any new issue; label a new issue lane-devin when you start it.'
  } else {
    $message = 'First re-read ' + $script:PromptPath + ' and carry it out exactly as written. Then check open nyx/ PRs on GitHub and ' + $script:ProgressPath + '. Never merge PRs yourself: the watchdog merges any PR whose gate passed and nyx/audit is success on the exact head. Work through the whole queue, parked revisits, hands-on milestone, and 30-minute polling loop without asking questions or waiting for a person. Re-read ' + $script:PromptPath + ' after every issue. Use these values wherever the file names its defaults: repository ' + $Repo + ', label ' + $Label + ', root folder ' + $script:WorkRoot + ' (progress.json and parked.json in its autopilot subfolder, STOP in its state subfolder). Drain all actionable open nyx/(h-)?<n>-* PRs whose issue #<n> is open and labelled ' + $Label + ' without parked (' + $hPausedNote + '; treat gate-passed PRs with nyx/audit success, pending, absent, or arbitration pending as waiting) before starting any new issue; label a new issue lane-devin when you start it.'
  }
  if ($FreshSession) {
    $message = $message + ' This is a fresh session started by the watchdog to keep Devin Desktop responsive. The previous session may have left uncommitted edits in ' + $script:WorkspacePath + ' on the current branch: inspect git status and git diff first, then finish or discard them deliberately.'
  }
  return $message
}

function Start-FreshDevinSession {
  param([IntPtr]$Window, [string]$Reason)
  $script:LastFreshSessionDeferred = $false
    if (Test-Stop) {
    $script:LastFreshSessionDeferred = $true
    return $false
  }
  Initialize-GuiTypes
  $idleSec = [DevLoopWindows]::GetUserIdleSeconds()
  if ($idleSec -lt $UserIdleSeconds) {
    Write-Log ('user active, deferred fresh session (idle ' + [Math]::Round($idleSec, 1) + 's < ' + $UserIdleSeconds + 's)')
    $script:LastFreshSessionDeferred = $true
    return $false
  }

  $folder = Split-Path -Leaf $script:WorkspacePath
  $preferred = [DevLoopWindows]::Find($folder)
  if ($preferred -ne [IntPtr]::Zero) { $Window = $preferred }
  if ($Window -eq [IntPtr]::Zero) {
    Write-Log ('session rotation unconfirmed (' + $Reason + ')')
    return $false
  }
  if (-not (Set-DevinForeground $Window)) {
    Write-Log ('session rotation unconfirmed (' + $Reason + ')')
    return $false
  }
  if (Test-Stop) {
    $script:LastFreshSessionDeferred = $true
    return $false
  }

  # Ctrl+N opens a new chat only while the chat has focus. In the IDE view (what `devin desktop <folder>`
  # opens after a restart) it otherwise opens an Untitled editor tab, so focus the chat input first.
  if (-not (Focus-DevinChatInput $Window)) {
    Write-Log ('session rotation unconfirmed (' + $Reason + '; chat input not focused before Ctrl+N)')
    return $false
  }
  $pressSince = [DateTime]::Now
  if (-not (Send-DevinKeysSafe $Window '^n')) {
    Write-Log ('session rotation unconfirmed (' + $Reason + '; Ctrl+N not sent)')
    return $false
  }
  Start-Sleep -Seconds 3
  if (Test-Stop) {
    $script:LastFreshSessionDeferred = $true
    return $false
  }
  # New Devin Desktop sessions already open in Bypass Permissions, and current clients no longer log a
  # mode change for /bypass, so the mission goes out directly. Only session/new in the log afterwards
  # counts as a rotation; without it the caller falls back to its normal path.
  if (-not (Set-DevinForeground $Window) -or -not (Focus-DevinChatInput $Window)) {
    Write-Log ('session rotation unconfirmed (' + $Reason + '; focus lost before mission)')
    return $false
  }
  if (Test-Stop) {
    $script:LastFreshSessionDeferred = $true
    return $false
  }
  $freshMessage = Get-AutopilotMessage -FreshSession
  if (-not (Send-DevinTextSafe $Window $freshMessage)) {
    Write-Log ('session rotation unconfirmed (' + $Reason + '; mission paste failed)')
    return $false
  }
  if (-not (Wait-DevinSessionNew $pressSince 30)) {
    Write-Log ('session rotation unconfirmed (' + $Reason + '; mission sent but no session/new or session/prompt in log within 30s)')
    return $false
  }

  $state = Read-WatchdogState
  $state['sessionStartedUtc'] = [DateTime]::UtcNow.ToString('o')
  $state['sessionRotations'] = [int]$state['sessionRotations'] + 1
  Save-WatchdogState $state
  Write-Log ('session rotated (' + $Reason + ')')
  return $true
}

function Get-DevinLogActivity {
  param([DateTime]$SinceUtc)
  $logs = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'Devin\cli\logs'
  $newestWriteUtc = $null
  $oldestPendingUtc = $null
  if (-not (Test-Path -LiteralPath $logs -PathType Container)) {
    return [pscustomobject]@{ newestWriteUtc = $null; pendingApprovalUtc = $null }
  }
  $files = Get-DevinLogFiles $logs
  $styles = [Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal
  foreach ($file in $files) {
    $filePendingUtc = $null
    foreach ($line in (Read-LogLinesShared $file.FullName)) {
      if ($line -notmatch '^(\S+Z)(?:\s|$)') { continue }
      $parsed = [DateTime]::MinValue
      if (-not [DateTime]::TryParse($Matches[1], [Globalization.CultureInfo]::InvariantCulture, $styles, [ref]$parsed)) { continue }
      if ($parsed -lt $SinceUtc) { continue }
      # Devin Desktop logs housekeeping every minute with no agent turn running (session database
      # jobs, session/list, remote config, seat status, analytics), so only model calls, tool runs and
      # trajectory/message writes count as agent work.
      $agentWork = ($line -match 'GetChatMessage|RecordTrajectorySegmentEvents|^\S+Z\s+\w+\s+toolbox|message_forest|store_message_node')
      if ($agentWork -and ($null -eq $newestWriteUtc -or $parsed -gt $newestWriteUtc)) { $newestWriteUtc = $parsed }
      if ($line -match 'Permission decision for tool \S+: prompting user') {
        $filePendingUtc = $parsed
      } elseif ($null -ne $filePendingUtc -and $line -match 'User approved tool permission|User denied tool permission|auto-decided') {
        $filePendingUtc = $null
      } elseif ($null -ne $filePendingUtc -and $agentWork -and $parsed -gt $filePendingUtc) {
        # The same session did agent work after the prompt, so the prompt is no longer what it waits on.
        $filePendingUtc = $null
      }
    }
    if ($null -ne $filePendingUtc -and ($null -eq $oldestPendingUtc -or $filePendingUtc -lt $oldestPendingUtc)) {
      $oldestPendingUtc = $filePendingUtc
    }
  }
  return [pscustomobject]@{ newestWriteUtc = $newestWriteUtc; pendingApprovalUtc = $oldestPendingUtc }
}

function Read-WatchdogState {
  $state = [ordered]@{
    trackingIssue = 0
    lastSyncedSha = ''
    lastKickoffUtc = ''
    lastKickoffOutcome = ''
    lastKickoffAttemptUtc = ''
    kickoffFailures = 0
    firstSeenUtc = ''
    lastSeenLogWriteUtc = ''
    lastNudgeUtc = ''
    lastNudgeReason = ''
    lastNudgeLogWriteUtc = ''
    consecutiveNudges = 0
    totalNudges = 0
    stuckNotified = $false
    nudges = @()
    approvalPendingKey = ''
    approvalFailures = 0
    sessionStartedUtc = ''
    sessionRotations = 0
    hungStreak = 0
  }
  $data = Read-JsonFile $script:WatchdogPath
  if (-not $data) { return $state }
  foreach ($key in @('lastSyncedSha', 'lastKickoffUtc', 'lastKickoffOutcome', 'lastKickoffAttemptUtc', 'firstSeenUtc', 'lastSeenLogWriteUtc', 'lastNudgeUtc', 'lastNudgeReason', 'lastNudgeLogWriteUtc', 'approvalPendingKey', 'sessionStartedUtc')) {
    $val = Get-JsonProp $data $key
    if ($null -ne $val) { $state[$key] = [string]$val }
  }
  foreach ($key in @('trackingIssue', 'kickoffFailures', 'consecutiveNudges', 'totalNudges', 'approvalFailures', 'sessionRotations', 'hungStreak')) {
    $val = Get-JsonProp $data $key
    if ($null -ne $val) { $state[$key] = [int]$val }
  }
  $stuckVal = Get-JsonProp $data 'stuckNotified'
  if ($null -ne $stuckVal) { $state['stuckNotified'] = [bool]$stuckVal }
  $nudgesVal = Get-JsonProp $data 'nudges'
  if ($null -ne $nudgesVal) { $state['nudges'] = @($nudgesVal | ForEach-Object { $_ }) }
  return $state
}

function Save-WatchdogState {
  param($State)
  $temporary = $script:WatchdogPath + '.tmp'
  Write-Text $temporary ((ConvertTo-Json -InputObject $State -Depth 6) + "`n")
  for ($attempt = 1; $attempt -le 8; $attempt++) {
    try {
      if (Test-Path -LiteralPath $script:WatchdogPath -PathType Leaf) {
        # PowerShell turns $null into an empty string for a string parameter; File.Replace needs a real null.
        [IO.File]::Replace($temporary, $script:WatchdogPath, [NullString]::Value)
      } else {
        [IO.File]::Move($temporary, $script:WatchdogPath)
      }
      return
    } catch {
      if ($attempt -lt 8) {
        Start-Sleep -Milliseconds (250 * $attempt)
      }
    }
  }
  try {
    [IO.File]::Copy($temporary, $script:WatchdogPath, $true)
    try {
      if (Test-Path -LiteralPath $temporary -PathType Leaf) {
        [IO.File]::Delete($temporary)
      }
    } catch { }
    return
  } catch {
    $fallbackErr = $_
    try {
      if (Test-Path -LiteralPath $temporary -PathType Leaf) {
        [IO.File]::Delete($temporary)
      }
    } catch { }
    throw $fallbackErr
  }
}

function Parse-UtcTimestamp {
  param([AllowEmptyString()][string]$Value)
  if ([string]::IsNullOrWhiteSpace($Value)) { return $null }
  $styles = [Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal
  $parsed = [DateTime]::MinValue
  if ([DateTime]::TryParse($Value, [Globalization.CultureInfo]::InvariantCulture, $styles, [ref]$parsed)) {
    return $parsed
  }
  return $null
}

function Test-WorkRemains {
  $result = Invoke-Gh ('issue list -R ' + $Repo + ' --state open --label ' + $Label + ' --limit 200 --json number,labels')
  if ($result.exitCode -ne 0) {
    Write-Log ('gh issue list failed: ' + (Get-ErrorSummary $result))
    return $null
  }
  if ([string]::IsNullOrWhiteSpace($result.text)) { return $false }
  try {
    $issues = @($result.text | ConvertFrom-Json | ForEach-Object { $_ })
  } catch {
    Write-Log ('could not parse gh issue list JSON: ' + $_.Exception.Message)
    return $null
  }
  foreach ($issue in $issues) {
    $names = @(Get-LabelNames (Get-JsonProp $issue 'labels'))
    if ($names -notcontains 'parked') { return $true }
  }
  return $false
}

function Resolve-TrackingIssue {
  param($State)
  $cached = [int]$State['trackingIssue']
  if ($cached -gt 0) {
    $view = Invoke-Gh ('issue view ' + $cached + ' -R ' + $Repo + ' --json number,state')
    if ($view.exitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($view.text)) {
      try {
        $parsedView = $view.text | ConvertFrom-Json
        if ([string](Get-JsonProp $parsedView 'state') -eq 'OPEN') { return $cached }
      } catch { }
    }
    $State['trackingIssue'] = 0
    Save-WatchdogState $State
  }

  $title = 'Automated dev loop: progress log'
  $search = Invoke-Gh ('issue list -R ' + $Repo + ' --state open --search ' + (Quote-Argument ($title + ' in:title')) + ' --limit 20 --json number,title')
  if ($search.exitCode -ne 0) {
    Write-Log ('could not search tracking issue: ' + (Get-ErrorSummary $search))
    return 0
  }
  $number = 0
  if (-not [string]::IsNullOrWhiteSpace($search.text)) {
    try {
      $items = @($search.text | ConvertFrom-Json | ForEach-Object { $_ })
      $exact = @($items | Where-Object { [string](Get-JsonProp $_ 'title') -ceq $title } | Sort-Object { [int](Get-JsonProp $_ 'number') })
      if ($exact.Count -gt 0) { $number = [int](Get-JsonProp $exact[0] 'number') }
    } catch { }
  }
  if ($number -gt 0) {
    $State['trackingIssue'] = $number
    Save-WatchdogState $State
  }
  return $number
}

function Send-StuckTrackingComment {
  param($State)
  $issueNo = Resolve-TrackingIssue $State
  if ($issueNo -le 0) {
    Write-Log 'could not locate open tracking issue to report stuck autopilot'
    return $false
  }
  $stamp = [DateTime]::Now.ToString('yyyy-MM-ddTHH:mm:ssK')
  $message = 'Autopilot chat looks unresponsive after 6 consecutive nudges with no new agent log activity; restarting Devin Desktop automatically.'
  $clean = ConvertTo-SingleLine (Protect-PublicText $message) 500
  $bodyPath = Join-Path $script:AutopilotDir ('tracking-stuck-' + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.md')
  try {
    Write-Text $bodyPath ($stamp + ' ' + $clean + "`n")
    $result = Invoke-Gh ('issue comment ' + $issueNo + ' -R ' + $Repo + ' --body-file ' + (Quote-Argument $bodyPath))
    if ($result.exitCode -ne 0) {
      Write-Log ('could not comment on tracking issue #' + $issueNo + ': ' + (Get-ErrorSummary $result))
      return $false
    }
    Write-Log ('posted restart notification to tracking issue #' + $issueNo)
    return $true
  } finally {
    Remove-Item -LiteralPath $bodyPath -Force -ErrorAction SilentlyContinue
  }
}

function Register-WatchdogNudge {
  param($State, [string]$Reason, $LogWriteUtc, [DateTime]$NowUtc)
  $State['consecutiveNudges'] = [int]$State['consecutiveNudges'] + 1
  $State['totalNudges'] = [int]$State['totalNudges'] + 1
  $State['lastNudgeUtc'] = $NowUtc.ToString('o')
  $State['lastNudgeReason'] = $Reason
  $logWriteText = if ($null -ne $LogWriteUtc) { $LogWriteUtc.ToString('o') } else { '' }
  $State['lastNudgeLogWriteUtc'] = $logWriteText
  $history = New-Object Collections.Generic.List[object]
  foreach ($item in @($State['nudges'])) { $null = $history.Add($item) }
  $null = $history.Add([ordered]@{ atUtc = $NowUtc.ToString('o'); reason = $Reason; logWriteUtc = $logWriteText })
  if ($history.Count -gt 50) {
    $State['nudges'] = $history.GetRange($history.Count - 50, 50).ToArray()
  } else {
    $State['nudges'] = $history.ToArray()
  }
  Save-WatchdogState $State
}

function Resolve-DevinLauncher {
  if ($script:DevinPath) { return $script:DevinPath }
  $devin = Get-Command -Name 'devin' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $devin) { throw 'Devin CLI was not found on PATH; install it and sign in as the operating account.' }
  $script:DevinPath = $devin.Source
  return $script:DevinPath
}

function Set-KickoffOutcome {
  param([string]$Outcome)
  $nowUtc = [DateTime]::UtcNow
  $watchdog = Read-WatchdogState
  $watchdog['lastKickoffAttemptUtc'] = $nowUtc.ToString('o')
  $watchdog['lastKickoffOutcome'] = $Outcome
  if ($Outcome -eq 'ok') {
    $watchdog['lastKickoffUtc'] = $nowUtc.ToString('o')
    $watchdog['kickoffFailures'] = 0
    $watchdog['consecutiveNudges'] = 0
    $watchdog['stuckNotified'] = $false
  } elseif ($Outcome -eq 'failed') {
    $watchdog['kickoffFailures'] = [int]$watchdog['kickoffFailures'] + 1
  }
  Save-WatchdogState $watchdog
}

function Get-DevinDesktopProcesses {
  # Select only Devin Desktop's own root processes; exclude the Devin CLI (bin\devin.exe) used by
  # the PR reviewer, the audit arbiter and the cloud lane, and exclude Electron child/helper processes.
  $allProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  $cloudIds = Get-CloudProcessTreeIds $allProcs
  return @($allProcs | Where-Object {
    [string]$_.Name -ieq 'Devin.exe' -and
    (-not $cloudIds.Contains([int]$_.ProcessId)) -and
    $_.ExecutablePath -and
    $_.ExecutablePath -notmatch '\\bin\\devin\.exe$' -and
    [string]$_.CommandLine -notmatch '(?i)(?:^|\s)--cloud(?:\s|$)' -and
    [string]$_.CommandLine -notmatch '--type=' -and
    [string]$_.CommandLine -notmatch '--require='
  })
}

function Invoke-TaskkillTreeSafe {
  param([int]$ProcessId)
  if ($ProcessId -le 0 -or $ProcessId -eq $PID) { return 1 }
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $code = 1
  try {
    $tk = Join-Path ([Environment]::GetFolderPath('System')) 'taskkill.exe'
    $null = & $tk /T /F /PID $ProcessId 2>&1
    $code = [int]$LASTEXITCODE
  } catch {
    $code = 1
  } finally {
    $ErrorActionPreference = $prevEap
  }
  return $code
}

function Stop-DevinDesktop {
  # Stop only Devin Desktop's own process trees; the Devin CLI (bin\devin.exe) used by the
  # PR reviewer, the audit arbiter and the cloud lane must keep running.
  $cloudIds = Get-CloudProcessTreeIds
  $procs = @(Get-DevinDesktopProcesses)
  $stopped = 0
  foreach ($desk in $procs) {
    $deskPid = [int]$desk.ProcessId
    if ($deskPid -le 0 -or $cloudIds.Contains($deskPid)) { continue }
    $null = Invoke-TaskkillTreeSafe $deskPid
    $stopped++
  }
  if ($stopped -gt 0) {
    Write-Log ('stopped ' + $stopped + ' Devin Desktop process tree(s)')
    Start-Sleep -Seconds 3
  }
  return $stopped
}

function Stop-StrayApps {
  # -File passes a list as one comma-joined string; 'none' disables the cleanup.
  $strayNames = @(@($StrayApps) | ForEach-Object { ([string]$_) -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ -and $_ -ine 'none' })
  if ($strayNames.Count -eq 0) { return }
  $allProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  if ($allProcs.Count -eq 0) { return }
  $protectedIds = Get-ProtectedProcessIds $allProcs
  foreach ($rawName in $strayNames) {
    if ([string]::IsNullOrWhiteSpace([string]$rawName)) { continue }
    $baseName = ([string]$rawName).Trim()
    if ($baseName.EndsWith('.exe', [StringComparison]::OrdinalIgnoreCase)) {
      $baseName = $baseName.Substring(0, $baseName.Length - 4)
    }
    if ([string]::IsNullOrWhiteSpace($baseName)) { continue }
    if ($baseName -ieq 'msedgewebview2') { continue }
    $exeName = $baseName + '.exe'

    $sameNamePids = New-Object 'Collections.Generic.HashSet[int]'
    foreach ($p in $allProcs) {
      if ([string]$p.Name -ieq $exeName) {
        $null = $sameNamePids.Add([int]$p.ProcessId)
      }
    }
    if ($sameNamePids.Count -eq 0) { continue }

    $roots = @($allProcs | Where-Object {
      $cmd = [string]$_.CommandLine
      $isRoot = (
        [string]$_.Name -ieq $exeName -and
        $cmd -notmatch '--type=' -and
        $cmd -notmatch '(?i)zcode\.cjs' -and
        -not $sameNamePids.Contains([int]$_.ParentProcessId)
      )
      if (-not $isRoot) {
        $false
      } elseif ($baseName -ieq 'ZCode') {
        $cmd -match '(?i)--updated'
      } elseif ($baseName -ieq 'msedge') {
        ($cmd -match '(?i)--no-startup-window') -and ($cmd -notmatch '(?i)--headless|--remote-debugging-(?:port|pipe)')
      } else {
        $false
      }
    })
    foreach ($root in $roots) {
      $rootId = [int]$root.ProcessId
      if ($rootId -le 0) { continue }
      $treeIds = New-Object 'Collections.Generic.HashSet[int]'
      $null = $treeIds.Add($rootId)
      $grew = $true
      while ($grew) {
        $grew = $false
        foreach ($cp in $allProcs) {
          if ($treeIds.Contains([int]$cp.ParentProcessId) -and $treeIds.Add([int]$cp.ProcessId)) {
            $grew = $true
          }
        }
      }
      $protected = $false
      $wsBytes = 0.0
      foreach ($cp in $allProcs) {
        if (-not $treeIds.Contains([int]$cp.ProcessId)) { continue }
        if ($protectedIds.Contains([int]$cp.ProcessId) -or [string]$cp.CommandLine -match '(?i)C:\\tivano\\' -or [string]$cp.Name -ieq 'msedgewebview2.exe' -or [string]$cp.CommandLine -match '(?i)--headless|--remote-debugging-(?:port|pipe)') {
          $protected = $true
          break
        }
        if ($null -ne $cp.WorkingSetSize) { $wsBytes += [double]$cp.WorkingSetSize }
      }
      if ($protected) { continue }
      if ($baseName -ieq 'msedge') {
        $hasVisibleWindow = $false
        try {
          $treePidList = [int[]]@($treeIds)
          foreach ($lp in @(Get-Process -Id $treePidList -ErrorAction SilentlyContinue)) {
            if ($null -eq $lp) { continue }
            $h = $lp.MainWindowHandle
            if ($null -ne $h) {
              $hVal = if ($h -is [IntPtr]) { $h.ToInt64() } else { [int64]$h }
              if ($hVal -ne 0) {
                $hasVisibleWindow = $true
                break
              }
            }
          }
        } catch {
          $hasVisibleWindow = $true
        }
        if ($hasVisibleWindow) { continue }
      }
      $mb = [int][Math]::Round($wsBytes / 1048576.0)
      $killCode = Invoke-TaskkillTreeSafe $rootId
      if ($killCode -eq 0) {
        Write-Log ('stray app closed: ' + $baseName + ' (' + $mb + ' MB)')
      }
    }
  }
}

function Invoke-StrayAppCleanupIfIdle {
  $userIdleSec = $null
  try {
    Initialize-GuiTypes
    $userIdleSec = [DevLoopWindows]::GetUserIdleSeconds()
  } catch {
    return
  }
  if ($null -eq $userIdleSec -or $userIdleSec -lt 600) { return }
  try {
    Stop-StrayApps
  } catch {
    $strayErr = Protect-PublicText ([string]$_.Exception.Message)
    $strayErr = [regex]::Replace($strayErr, '(?i)[A-Za-z]:\\Users\\[^\\\s''"]+', '<user-path>')
    if (-not [string]::IsNullOrWhiteSpace($env:USERNAME)) {
      $strayErr = [regex]::Replace($strayErr, [regex]::Escape($env:USERNAME), '<user>', [Text.RegularExpressions.RegexOptions]::IgnoreCase)
    }
    if (-not [string]::IsNullOrWhiteSpace($env:COMPUTERNAME)) {
      $strayErr = [regex]::Replace($strayErr, [regex]::Escape($env:COMPUTERNAME), '<host>', [Text.RegularExpressions.RegexOptions]::IgnoreCase)
    }
    Write-Log ('stray-app cleanup error: ' + (ConvertTo-SingleLine $strayErr 160))
  }
}

function Get-ProtectedProcessIds {
  param($AllProcs)
  $parentByPid = @{}
  foreach ($p in @($AllProcs)) {
    if ($null -eq $p -or $null -eq $p.ProcessId) { continue }
    $id = [int]$p.ProcessId
    if ($id -gt 0) {
      $ppid = 0
      if ($null -ne $p.ParentProcessId) { $ppid = [int]$p.ParentProcessId }
      $parentByPid[$id] = $ppid
    }
  }
  $protectedIds = New-Object 'Collections.Generic.HashSet[int]'
  $walkPid = [int]$PID
  while ($walkPid -gt 0 -and $protectedIds.Add($walkPid)) {
    if ($parentByPid.ContainsKey($walkPid)) {
      $walkPid = [int]$parentByPid[$walkPid]
    } else {
      break
    }
  }
  # Live headless Devin CLI and cloud runs (wrapper, devin.exe and everything under them) outlive
  # the tick that started them; they must never be reaped as orphans or killed by stray cleanup.
  $trackedRoots = New-Object Collections.Generic.List[int]
  foreach ($r in @(Get-CliTrackedPids)) {
    if ([int]$r -gt 0) { $null = $trackedRoots.Add([int]$r) }
  }
  foreach ($r in @(Get-CloudTrackedPids)) {
    if ([int]$r -gt 0) { $null = $trackedRoots.Add([int]$r) }
  }
  if ($trackedRoots.Count -gt 0) {
    $trackedSet = New-Object 'Collections.Generic.HashSet[int]'
    foreach ($r in $trackedRoots.ToArray()) { if ($parentByPid.ContainsKey([int]$r)) { $null = $trackedSet.Add([int]$r) } }
    $grew = $true
    while ($grew) {
      $grew = $false
      foreach ($k in @($parentByPid.Keys)) {
        if (-not $trackedSet.Contains([int]$k) -and $trackedSet.Contains([int]$parentByPid[$k])) { $null = $trackedSet.Add([int]$k); $grew = $true }
      }
    }
    foreach ($id in $trackedSet) { $null = $protectedIds.Add([int]$id) }
  }
  return ,$protectedIds
}

function Get-OrphanedLoopRoots {
  param($AllProcs = $null)
  if ($null -eq $AllProcs) {
    $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  } else {
    $all = @($AllProcs)
  }
  if ($all.Count -eq 0) { return @() }

  $livePids = New-Object 'Collections.Generic.HashSet[int]'
  foreach ($p in $all) {
    if ($null -eq $p -or $null -eq $p.ProcessId) { continue }
    $id = [int]$p.ProcessId
    if ($id -gt 0) { $null = $livePids.Add($id) }
  }

  $protectedIds = Get-ProtectedProcessIds $all
  $nowLocal = [DateTime]::Now
  $targetNames = @('node.exe', 'electron.exe', 'esbuild.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe')
  $results = New-Object Collections.Generic.List[object]

  foreach ($p in $all) {
    if ($null -eq $p -or $null -eq $p.ProcessId) { continue }
    $procId = [int]$p.ProcessId
    if ($procId -le 0 -or $protectedIds.Contains($procId)) { continue }
    $parentId = 0
    if ($null -ne $p.ParentProcessId) { $parentId = [int]$p.ParentProcessId }
    if ($parentId -le 0 -or $livePids.Contains($parentId)) { continue }

    $nameLower = ([string]$p.Name).Trim().ToLowerInvariant()
    $exe = [string]$p.ExecutablePath
    $cmd = [string]$p.CommandLine

    $isTarget = $false
    $displayName = ''
    if ($targetNames -contains $nameLower) {
      $isTarget = $true
      $displayName = [IO.Path]::GetFileNameWithoutExtension($nameLower)
    } elseif ($nameLower -like 'npm*.exe' -or $nameLower -like 'npx*.exe') {
      $isTarget = $true
      $displayName = [IO.Path]::GetFileNameWithoutExtension($nameLower)
    } elseif ($nameLower -eq 'devin.exe' -and ($exe -match '(?i)\\bin\\devin\.exe$' -or $cmd -match '(?i)\\bin\\devin\.exe')) {
      $isTarget = $true
      $displayName = 'devin-cli'
    }
    if (-not $isTarget) { continue }

    $inLoopPath = (
      $cmd.IndexOf('C:\tivano', [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
      $exe.IndexOf('C:\tivano', [StringComparison]::OrdinalIgnoreCase) -ge 0
    )
    if (-not $inLoopPath -and -not [string]::IsNullOrWhiteSpace($HydrogenLaneRoot)) {
      $hRootClean = $HydrogenLaneRoot.TrimEnd('\')
      $inLoopPath = (
        $cmd.IndexOf($hRootClean, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
        $exe.IndexOf($hRootClean, [StringComparison]::OrdinalIgnoreCase) -ge 0
      )
    }
    if (-not $inLoopPath) { continue }
    # An identified task (gate, reviews, packaging, smoke) keeps its busy protection even after its
    # launcher exits, so its tree is never treated as orphaned while it runs.
    if ($cmd -match $script:IdentifiedTaskPattern) { continue }

    $created = $p.CreationDate
    if ($null -eq $created -or -not ($created -is [DateTime])) { continue }
    $createdDt = [DateTime]$created
    if ($createdDt.Kind -eq [DateTimeKind]::Utc) { $createdDt = $createdDt.ToLocalTime() }
    $ageMinutes = ($nowLocal - $createdDt).TotalMinutes
    if ($ageMinutes -le [double]$OrphanMinutes) { continue }
    $ageHours = $ageMinutes / 60.0

    $ws = 0.0
    if ($null -ne $p.WorkingSetSize) { $ws = [double]$p.WorkingSetSize }
    $null = $results.Add([pscustomobject]@{
      name = $displayName
      processName = $nameLower
      processId = $procId
      ageHours = [Math]::Round($ageHours, 1)
      workingSetBytes = $ws
      executablePath = $exe
      commandLine = $cmd
    })
  }

  return @($results.ToArray())
}

function Get-OrphanedLoopTrees {
  param($AllProcs = $null)
  $treeIds = New-Object 'Collections.Generic.HashSet[int]'
  if ($null -eq $AllProcs) {
    $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  } else {
    $all = @($AllProcs)
  }
  if ($all.Count -eq 0) { return ,$treeIds }

  $protectedIds = Get-ProtectedProcessIds $all
  $roots = @(Get-OrphanedLoopRoots $all)
  if ($roots.Count -eq 0) { return ,$treeIds }

  foreach ($r in $roots) {
    $rid = [int]$r.processId
    if ($rid -gt 0 -and -not $protectedIds.Contains($rid)) {
      $null = $treeIds.Add($rid)
    }
  }

  $grew = $true
  while ($grew) {
    $grew = $false
    foreach ($cp in $all) {
      if ($null -eq $cp -or $null -eq $cp.ProcessId -or $null -eq $cp.ParentProcessId) { continue }
      $childId = [int]$cp.ProcessId
      $childParentId = [int]$cp.ParentProcessId
      if ($childId -le 0 -or $protectedIds.Contains($childId)) { continue }
      if ($treeIds.Contains($childParentId) -and $treeIds.Add($childId)) {
        $grew = $true
      }
    }
  }

  return ,$treeIds
}

function Get-OrphanCandidates {
  param($AllProcs = $null)
  $roots = @(Get-OrphanedLoopRoots $AllProcs)
  if ($roots.Count -eq 0) { return @() }
  $results = New-Object Collections.Generic.List[object]
  foreach ($r in $roots) {
    $null = $results.Add([pscustomobject]@{
      name = $r.name
      processId = [int]$r.processId
      ageHours = [double]$r.ageHours
      workingSetBytes = [double]$r.workingSetBytes
    })
  }
  return @($results.ToArray())
}

function Stop-OrphanedTestApps {
  param($AllProcs = $null)
  if ($ReapOrphanedTestApps -ne 1) { return }
  if ($null -eq $AllProcs) {
    $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  } else {
    $all = @($AllProcs)
  }
  if ($all.Count -eq 0) { return }

  $protectedIds = Get-ProtectedProcessIds $all
  $roots = @(Get-OrphanedLoopRoots $all)
  if ($roots.Count -eq 0) { return }

  # Only test app instances started from the loop's own worktrees (Devin's <Root>\work and the
  # Hydrogen lane), and only while the user is away, so an app someone opened by hand is left alone.
  if ([DevLoopWindows]::GetUserIdleSeconds() -lt 600) { return }
  $loopRoots = @((Join-Path $script:WorkRoot 'work'), (Join-Path $script:WorkRoot 'hydrogen'))
  if (-not [string]::IsNullOrWhiteSpace($HydrogenLaneRoot)) { $loopRoots += $HydrogenLaneRoot }
  $rootAlt = (@($loopRoots | ForEach-Object { [regex]::Escape($_.TrimEnd('\')) }) -join '|')
  $testElectronPattern = '(?i)(?:' + $rootAlt + ')\\[^:"\r\n]*\\node_modules\\electron\\dist\\electron\.exe'
  foreach ($root in $roots) {
    if ([string]$root.processName -ne 'electron.exe') { continue }
    $exe = [string]$root.executablePath
    $cmd = [string]$root.commandLine
    if ($exe -notmatch $testElectronPattern -and $cmd -notmatch $testElectronPattern) { continue }

    $rootId = [int]$root.processId
    if ($rootId -le 0 -or $protectedIds.Contains($rootId)) { continue }

    $treeIds = New-Object 'Collections.Generic.HashSet[int]'
    $null = $treeIds.Add($rootId)
    $grew = $true
    while ($grew) {
      $grew = $false
      foreach ($cp in $all) {
        if ($null -eq $cp -or $null -eq $cp.ProcessId -or $null -eq $cp.ParentProcessId) { continue }
        $cid = [int]$cp.ProcessId
        if ($cid -le 0) { continue }
        if ($treeIds.Contains([int]$cp.ParentProcessId) -and $treeIds.Add($cid)) {
          $grew = $true
        }
      }
    }

    $touchesProtected = $false
    $wsBytes = 0.0
    foreach ($cp in $all) {
      if ($null -eq $cp -or $null -eq $cp.ProcessId) { continue }
      $cid = [int]$cp.ProcessId
      if (-not $treeIds.Contains($cid)) { continue }
      if ($protectedIds.Contains($cid)) {
        $touchesProtected = $true
        break
      }
      if ($null -ne $cp.WorkingSetSize) { $wsBytes += [double]$cp.WorkingSetSize }
    }
    if ($touchesProtected) { continue }

    $mb = [int][Math]::Round($wsBytes / 1048576.0)
    $ageText = ([Math]::Round([double]$root.ageHours, 1)).ToString('0.#', [Globalization.CultureInfo]::InvariantCulture)
    $killCode = Invoke-TaskkillTreeSafe $rootId
    if ($killCode -eq 0) {
      Write-Log ('orphaned test app closed: electron pid ' + $rootId + ' (' + $ageText + 'h, ' + $mb + ' MB)')
    }
  }
}

function Write-HealthSample {
  try {
    Initialize-GuiTypes

    $freeRamMB = 0
    $commitPct = 0
    $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
    if ($null -ne $os) {
      $freeRamMB = [int][Math]::Round(([double]$os.FreePhysicalMemory) / 1024.0)
      $totalVirtKb = [double]$os.TotalVirtualMemorySize
      $freeVirtKb = [double]$os.FreeVirtualMemory
      if ($totalVirtKb -gt 0) {
        $usedVirtKb = $totalVirtKb - $freeVirtKb
        if ($usedVirtKb -lt 0) { $usedVirtKb = 0.0 }
        $commitPct = [int][Math]::Round(($usedVirtKb / $totalVirtKb) * 100.0)
      }
    }

    $desktopProcs = @(Get-DevinDesktopProcesses)
    $pidList = New-Object Collections.Generic.List[int]
    foreach ($proc in $desktopProcs) {
      $procId = [int]$proc.ProcessId
      if ($procId -gt 0) { $null = $pidList.Add($procId) }
    }
    # Electron keeps most of its memory in renderer/GPU/utility children, so sum each
    # desktop root's whole process tree (children of children included).
    $wsBytes = 0.0
    $allProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    $treeIds = New-Object 'Collections.Generic.HashSet[int]'
    foreach ($rootId in $pidList) { $null = $treeIds.Add([int]$rootId) }
    $grew = $true
    while ($grew) {
      $grew = $false
      foreach ($cp in $allProcs) {
        if ($treeIds.Contains([int]$cp.ParentProcessId) -and $treeIds.Add([int]$cp.ProcessId)) { $grew = $true }
      }
    }
    foreach ($cp in $allProcs) {
      if ($treeIds.Contains([int]$cp.ProcessId) -and $null -ne $cp.WorkingSetSize) { $wsBytes += [double]$cp.WorkingSetSize }
    }
    $desktopMB = [int][Math]::Round($wsBytes / 1048576.0)

    $hungWindows = 0
    $notRespondingDialogs = 0
    if ($treeIds.Count -gt 0) {
      [int[]]$pidArr = @($treeIds)
      $counts = [DevLoopWindows]::GetHealthWindowCounts($pidArr)
      if ($null -ne $counts) {
        $hungWindows = [int]$counts.HungWindows
        $notRespondingDialogs = [int]$counts.NotRespondingDialogs
      }
    }

    $orphans = @(Get-OrphanCandidates $allProcs)
    $orphanCandidates = $orphans.Count
    $orphanBytes = 0.0
    foreach ($orp in $orphans) {
      $orphanBytes += [double]$orp.workingSetBytes
    }
    $orphanMB = [int][Math]::Round($orphanBytes / 1048576.0)

    $sample = [ordered]@{
      utc = [DateTime]::UtcNow.ToString('o')
      freeRamMB = $freeRamMB
      commitPct = $commitPct
      desktopMB = $desktopMB
      hungWindows = $hungWindows
      notRespondingDialogs = $notRespondingDialogs
      orphanCandidates = $orphanCandidates
      orphanMB = $orphanMB
    }
    $jsonLine = ConvertTo-Json -InputObject $sample -Compress -Depth 3

    $stateDir = $script:StateDir
    if ([string]::IsNullOrWhiteSpace($stateDir) -and -not [string]::IsNullOrWhiteSpace($script:WorkRoot)) {
      $stateDir = Join-Path $script:WorkRoot 'state'
    }
    if (-not [string]::IsNullOrWhiteSpace($stateDir)) {
      [IO.Directory]::CreateDirectory($stateDir) | Out-Null
      $healthPath = Join-Path $stateDir 'health.jsonl'
      $utf8NoBom = New-Object Text.UTF8Encoding($false)
      [IO.File]::AppendAllText($healthPath, ($jsonLine + "`n"), $utf8NoBom)

      $fi = New-Object IO.FileInfo($healthPath)
      if ($fi.Exists -and $fi.Length -gt 2097152) {
        $raw = [IO.File]::ReadAllText($healthPath, [Text.Encoding]::UTF8)
        $allLines = @($raw -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        if ($allLines.Count -gt 5000) {
          $kept = @($allLines[($allLines.Count - 5000)..($allLines.Count - 1)])
          $trimmed = ($kept -join "`n") + "`n"
          $tmpPath = $healthPath + '.tmp'
          try {
            [IO.File]::WriteAllText($tmpPath, $trimmed, $utf8NoBom)
            try {
              [IO.File]::Replace($tmpPath, $healthPath, [NullString]::Value)
            } catch {
              [IO.File]::Copy($tmpPath, $healthPath, $true)
            }
          } finally {
            try {
              if (Test-Path -LiteralPath $tmpPath -PathType Leaf) { [IO.File]::Delete($tmpPath) }
            } catch { }
          }
        }
      }
    }

    Write-Log ('health: freeRamMB=' + $freeRamMB + ' commitPct=' + $commitPct + ' desktopMB=' + $desktopMB + ' hung=' + $hungWindows + ' dialog=' + $notRespondingDialogs + ' orphans=' + $orphanCandidates + ' orphanMB=' + $orphanMB)
    if ($orphanCandidates -gt 0) {
      $topOrphans = @($orphans | Sort-Object @{ Expression = { [double]$_.ageHours }; Descending = $true } | Select-Object -First 8)
      $orphanParts = @($topOrphans | ForEach-Object {
        $ageText = ([Math]::Round([double]$_.ageHours, 1)).ToString('0.#', [Globalization.CultureInfo]::InvariantCulture)
        $_.name + ':' + $_.processId + ':' + $ageText + 'h'
      })
      Write-Log ('orphan candidates: ' + $orphanCandidates + ' (' + ($orphanParts -join ', ') + ')')
    }
    return $sample
  } catch {
    $msg = ''
    try { $msg = [string]$_.Exception.Message } catch { $msg = 'unknown error' }
    $msg = Protect-PublicText $msg
    $msg = [regex]::Replace($msg, '(?i)[A-Za-z]:\\Users\\[^\\\s''"]+', '<user-path>')
    if (-not [string]::IsNullOrWhiteSpace($env:USERNAME)) {
      $msg = [regex]::Replace($msg, [regex]::Escape($env:USERNAME), '<user>', [Text.RegularExpressions.RegexOptions]::IgnoreCase)
    }
    if (-not [string]::IsNullOrWhiteSpace($env:COMPUTERNAME)) {
      $msg = [regex]::Replace($msg, [regex]::Escape($env:COMPUTERNAME), '<host>', [Text.RegularExpressions.RegexOptions]::IgnoreCase)
    }
    $msg = ConvertTo-SingleLine $msg 160
    if ([string]::IsNullOrWhiteSpace($msg)) { $msg = 'unknown error' }
    Write-Log ('health: sample failed (' + $msg + ')')
    return $null
  }
}

function Restart-StuckDevin {
  param($Watchdog, [string]$Reason)
  $busyOnRestart = @(Get-BusyAutopilotProcesses)
  if ($busyOnRestart.Count -gt 0) {
    Write-Log ($Reason + ', but ' + $busyOnRestart.Count + ' task process(es) are running; not restarting')
    return
  }
  if (-not [bool]$Watchdog['stuckNotified']) {
    if (Send-StuckTrackingComment $Watchdog) {
      $Watchdog['stuckNotified'] = $true
      Save-WatchdogState $Watchdog
    }
  }
  Write-Log ($Reason + '; restarting Devin Desktop')
  $null = Stop-DevinDesktop
  $Watchdog['consecutiveNudges'] = 0
  $Watchdog['stuckNotified'] = $false
  $Watchdog['approvalFailures'] = 0
  $Watchdog['approvalPendingKey'] = ''
  $Watchdog['hungStreak'] = 0
  Save-WatchdogState $Watchdog
  $null = Invoke-Kickoff -WaitForIdle $false
}

function Invoke-Kickoff {
  param([bool]$WaitForIdle)
  if (-not (Test-Path -LiteralPath $script:PromptPath -PathType Leaf)) { throw 'autopilot.md is missing next to this script.' }
  if (-not (Test-Path -LiteralPath $script:WorkspacePath -PathType Container)) { throw '-Workspace does not exist.' }
  if (Test-Stop) { Write-Log 'STOP file present; kickoff exiting'; return 'deferred' }
  Initialize-GuiTypes

  $folder = Split-Path -Leaf $script:WorkspacePath
  if (-not $WaitForIdle) {
    $null = Close-ExtraDevinWindows $folder
  }
  $window = [DevLoopWindows]::Find($folder)
  $openedNow = $false
  if ($window -eq [IntPtr]::Zero -and (Get-Process -Name 'Devin' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })) {
    # Another Devin window is open (a renamed title the matcher missed, or a
    # session in another folder). A second window would steal the running
    # session's lock, so skip launching another this tick.
    Write-Log ('gui: a Devin Desktop window is open but none matches ' + $folder + '; not launching another')
    Set-KickoffOutcome 'failed'
    return 'failed'
  }
  if ($window -eq [IntPtr]::Zero) {
    $devinExe = Resolve-DevinLauncher
    Write-Log ('launching Devin Desktop for ' + $folder)
    $null = Start-Process -FilePath $devinExe -ArgumentList ('desktop ' + (Quote-Argument $script:WorkspacePath)) -WindowStyle Hidden
    for ($i = 0; $i -lt 90 -and $window -eq [IntPtr]::Zero; $i++) {
      Start-Sleep -Seconds 1
      $window = [DevLoopWindows]::Find($folder)
    }
    if ($window -eq [IntPtr]::Zero) {
      Write-Log ('gui: no Devin Desktop window for ' + $folder + ' within 90s')
      Set-KickoffOutcome 'failed'
      return 'failed'
    }
    $openedNow = $true
  }

  if ($WaitForIdle) {
    $idleDeadline = [DateTime]::UtcNow.AddMinutes(30)
    while ([DevLoopWindows]::GetUserIdleSeconds() -lt $UserIdleSeconds) {
      if (Test-Stop) { Write-Log 'STOP file present; kickoff exiting'; return 'deferred' }
      if ([DateTime]::UtcNow -ge $idleDeadline) {
        Write-Log ('user active for 30m (need ' + $UserIdleSeconds + 's idle); kickoff exiting')
        return 'deferred'
      }
      Start-Sleep -Seconds 5
    }
  }

  if ($openedNow) { Start-Sleep -Seconds 8 }
  if ($WaitForIdle -or $openedNow) { $null = Close-ExtraDevinWindows $folder }
  $window = [DevLoopWindows]::Find($folder)
  if ($window -eq [IntPtr]::Zero) {
    Write-Log ('gui: Devin Desktop window for ' + $folder + ' disappeared before send')
    Set-KickoffOutcome 'failed'
    return 'failed'
  }

  if (Start-FreshDevinSession $window 'kickoff') {
    Set-KickoffOutcome 'ok'
    Write-Log ('kickoff sent autopilot prompt to Devin Desktop window "' + $folder + '"')
    return 'ok'
  }
  if ($script:LastFreshSessionDeferred -or (Test-Stop)) {
    Write-Log 'kickoff deferred after fresh-session check'
    return 'deferred'
  }

  $message = Get-AutopilotMessage
  $sent = $false
  for ($try = 0; $try -lt 3 -and -not $sent; $try++) {
    $window = [DevLoopWindows]::Find($folder)
    if ($window -eq [IntPtr]::Zero) { Start-Sleep -Seconds 2; continue }
    if (-not (Set-DevinForeground $window)) {
      Write-Log ('kickoff try ' + ($try + 1) + '/3: could not focus Devin window')
      Start-Sleep -Seconds 2
      continue
    }
    if (Test-Stop) { Write-Log 'STOP file present; kickoff exiting'; return 'deferred' }
    # Bypass is the default for new sessions and current clients do not log /bypass, so an
    # unconfirmed /bypass no longer blocks the prompt (it used to fail every kickoff and reset Devin).
    if (-not (Send-DevinBypassCommandSafe $window)) {
      Write-Log ('kickoff try ' + ($try + 1) + '/3: /bypass not confirmed; sending prompt anyway')
    }
    if (-not (Set-DevinForeground $window)) {
      Write-Log ('kickoff try ' + ($try + 1) + '/3: lost focus after /bypass')
      Start-Sleep -Seconds 2
      continue
    }
    if (-not (Focus-DevinChatInput $window)) {
      Write-Log ('kickoff try ' + ($try + 1) + '/3: focus changed before clearing input')
      Start-Sleep -Seconds 2
      continue
    }
    if (-not (Send-DevinTextSafe $window $message)) {
      Write-Log ('kickoff try ' + ($try + 1) + '/3: focus changed before pasting prompt')
      Start-Sleep -Seconds 2
      continue
    }
    $sent = $true
  }

  if (-not $sent) {
    Write-Log 'kickoff failed: focus changed before the prompt was sent'
    Set-KickoffOutcome 'failed'
    return 'failed'
  }

  Set-KickoffOutcome 'ok'
  Write-Log ('kickoff sent autopilot prompt to Devin Desktop window "' + $folder + '"')
  return 'ok'
}

function Get-BusyAutopilotProcesses {
  param($AllProcs = $null)
  if ($null -eq $AllProcs) {
    $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  } else {
    $all = @($AllProcs)
  }
  if ($all.Count -eq 0) { return @() }
  $orphanedIds = Get-OrphanedLoopTrees $all
  $workDir = Join-Path $script:WorkRoot 'work'
  return @($all | Where-Object {
    $null -ne $_ -and
    $null -ne $_.ProcessId -and
    (-not $orphanedIds.Contains([int]$_.ProcessId)) -and
    $_.CommandLine -and (
      $_.CommandLine -like ('*' + $workDir + '*') -or
      $_.CommandLine -match $script:IdentifiedTaskPattern
    )
  })
}

function Quote-Win32Argument {
  param([AllowEmptyString()][string]$Value)
  if ($null -eq $Value) { return '""' }
  $escaped = [regex]::Replace($Value, '(\\*)"', '$1$1\"')
  $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
  return '"' + $escaped + '"'
}

function Remove-AttributionLines {
  param([AllowEmptyString()][string]$Text)
  if ([string]::IsNullOrEmpty($Text)) { return '' }
  $kept = New-Object Collections.Generic.List[string]
  foreach ($line in ($Text -split "`r?`n")) {
    if ($line -match $script:AttributionLinePattern) { continue }
    $null = $kept.Add($line)
  }
  return (($kept.ToArray() -join "`n").TrimEnd())
}

function Get-LatestPrGateSummary {
  param([int]$PrNumber)
  $gateRoot = Join-Path $script:AutopilotDir 'gate'
  if (-not (Test-Path -LiteralPath $gateRoot -PathType Container)) { return $null }
  $prefix = 'pr-' + $PrNumber + '-'
  $dirs = @(Get-ChildItem -LiteralPath $gateRoot -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) })
  if ($dirs.Count -eq 0) { return $null }
  # A newer gate run that has not written summary.json yet is still in progress; never fall back
  # to an older passing summary while it runs.
  $newestDir = @($dirs | Sort-Object @{ Expression = { $_.CreationTimeUtc }; Descending = $true }, @{ Expression = { $_.Name }; Descending = $true })[0]
  if (-not (Test-Path -LiteralPath (Join-Path $newestDir.FullName 'summary.json') -PathType Leaf)) {
    return [pscustomobject]@{ path = ''; data = [pscustomobject]@{ verdict = 'pending'; headSha = '' } }
  }

  $summaryFiles = New-Object Collections.Generic.List[object]
  foreach ($dir in $dirs) {
    $candidate = Join-Path $dir.FullName 'summary.json'
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
      $item = Get-Item -LiteralPath $candidate -ErrorAction SilentlyContinue
      if ($null -ne $item) { $null = $summaryFiles.Add($item) }
    }
  }
  $arr = @($summaryFiles.ToArray())
  if ($arr.Count -eq 0) { return $null }

  $ordered = @($arr | Sort-Object `
    @{ Expression = { $_.LastWriteTimeUtc }; Descending = $true }, `
    @{ Expression = { $_.Directory.Name }; Descending = $true })
  $newest = $ordered[0]
  $data = Read-JsonFile $newest.FullName
  return [pscustomobject]@{
    path = $newest.FullName
    data = $data
  }
}

function Get-TodayMergedNyxPrCount {
  $today = [DateTime]::Now.ToString('yyyy-MM-dd')
  $sinceUtc = ([DateTime]::Today).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ', [Globalization.CultureInfo]::InvariantCulture)
  $res = Invoke-Gh ('pr list -R ' + $Repo + ' --state merged --search ' + (Quote-Argument ('merged:>=' + $sinceUtc)) + ' --limit 500 --json number,headRefName,mergedAt')
  if ($res.exitCode -ne 0) {
    Write-Log ('auto-merge: gh pr list --state merged failed: ' + (ConvertTo-SingleLine (Get-ErrorSummary $res) 200))
    return $null
  }
  if ([string]::IsNullOrWhiteSpace([string]$res.text)) { return 0 }
  $items = @()
  try {
    $parsed = $res.text | ConvertFrom-Json
    if ($null -ne $parsed) {
      $items = @($parsed | Where-Object { $null -ne $_ })
    }
  } catch {
    Write-Log ('auto-merge: could not parse merged PR list JSON: ' + (ConvertTo-SingleLine $_.Exception.Message 200))
    return $null
  }
  $count = 0
  foreach ($item in $items) {
    $headRef = [string](Get-JsonProp $item 'headRefName')
    if (-not $headRef.StartsWith('nyx/', [StringComparison]::Ordinal)) { continue }
    if ($headRef -like 'nyx/parity-sync-*') { continue }
    $mergedAt = [string](Get-JsonProp $item 'mergedAt')
    if ([string]::IsNullOrWhiteSpace($mergedAt)) { continue }
    $parsedDto = [DateTimeOffset]::MinValue
    if ([DateTimeOffset]::TryParse($mergedAt, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeUniversal, [ref]$parsedDto)) {
      if ($parsedDto.LocalDateTime.ToString('yyyy-MM-dd') -eq $today) {
        $count++
      }
    }
  }
  return $count
}

function Add-AuditLogComment {
  param([string]$Message)
  $logTitle = 'Audit log'
  $issueNo = 0
  $search = Invoke-Gh ('issue list -R ' + $Repo + ' --state open --label audit-log --limit 20 --json number,title')
  if ($search.exitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace([string]$search.text)) {
    try {
      $items = @($search.text | ConvertFrom-Json | Where-Object { $null -ne $_ })
      $exact = @($items | Where-Object { ([string](Get-JsonProp $_ 'title')).Trim() -ceq $logTitle } | Sort-Object { [int](Get-JsonProp $_ 'number') })
      if ($exact.Count -gt 0) { $issueNo = [int](Get-JsonProp $exact[0] 'number') }
    } catch { }
  }
  if ($issueNo -le 0) {
    $fallback = Invoke-Gh ('issue list -R ' + $Repo + ' --state open --search ' + (Quote-Argument ($logTitle + ' in:title')) + ' --limit 20 --json number,title')
    if ($fallback.exitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace([string]$fallback.text)) {
      try {
        $items = @($fallback.text | ConvertFrom-Json | Where-Object { $null -ne $_ })
        $exact = @($items | Where-Object { ([string](Get-JsonProp $_ 'title')).Trim() -ceq $logTitle } | Sort-Object { [int](Get-JsonProp $_ 'number') })
        if ($exact.Count -gt 0) { $issueNo = [int](Get-JsonProp $exact[0] 'number') }
      } catch { }
    }
  }
  if ($issueNo -le 0) {
    Write-Log 'auto-merge: could not locate open Audit log issue to record alert'
    return $false
  }
  $stamp = [DateTime]::Now.ToString('yyyy-MM-ddTHH:mm:ssK')
  $clean = ConvertTo-SingleLine (Protect-PublicText $Message) 500
  $bodyPath = Join-Path $script:AutopilotDir ('audit-log-' + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.md')
  try {
    Write-Text $bodyPath ($stamp + ' ' + $clean + "`n")
    $commentRes = Invoke-Gh ('issue comment ' + $issueNo + ' -R ' + $Repo + ' --body-file ' + (Quote-Argument $bodyPath))
    if ($commentRes.exitCode -ne 0) {
      Write-Log ('auto-merge: failed to comment on Audit log issue #' + $issueNo + ': ' + (ConvertTo-SingleLine (Get-ErrorSummary $commentRes) 200))
      return $false
    }
    Write-Log ('auto-merge: appended alert to Audit log issue #' + $issueNo)
    return $true
  } finally {
    Remove-Item -LiteralPath $bodyPath -Force -ErrorAction SilentlyContinue
  }
}

function Read-JsonFileChecked {
  param([string]$Path)
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    return [pscustomobject]@{ ok = $true; exists = $false; data = $null; error = '' }
  }
  $text = $null
  try {
    $text = Read-Text $Path
  } catch {
    return [pscustomobject]@{ ok = $false; exists = $true; data = $null; error = $_.Exception.Message }
  }
  if ([string]::IsNullOrWhiteSpace($text)) {
    return [pscustomobject]@{ ok = $true; exists = $true; data = $null; error = '' }
  }
  try {
    $parsed = $text.TrimStart([char]0xFEFF) | ConvertFrom-Json
    return [pscustomobject]@{ ok = $true; exists = $true; data = $parsed; error = '' }
  } catch {
    return [pscustomobject]@{ ok = $false; exists = $true; data = $null; error = $_.Exception.Message }
  }
}

function Save-JsonAtomic {
  param(
    [string]$Path,
    $Object,
    [int]$Depth = 8
  )
  $parentDir = Split-Path -Parent $Path
  if (-not [string]::IsNullOrWhiteSpace($parentDir)) {
    [IO.Directory]::CreateDirectory($parentDir) | Out-Null
  }
  $temporary = $Path + '.' + $PID + '.' + [Guid]::NewGuid().ToString('N').Substring(0, 6) + '.tmp'
  $json = ConvertTo-Json -InputObject $Object -Depth $Depth
  Write-Text $temporary ($json + "`n")
  for ($attempt = 1; $attempt -le 8; $attempt++) {
    try {
      if (Test-Path -LiteralPath $Path -PathType Leaf) {
        # PowerShell turns $null into an empty string for a string parameter; File.Replace needs a real null.
        [IO.File]::Replace($temporary, $Path, [NullString]::Value)
      } else {
        [IO.File]::Move($temporary, $Path)
      }
      return
    } catch {
      if ($attempt -lt 8) {
        Start-Sleep -Milliseconds (250 * $attempt)
      }
    }
  }
  try {
    [IO.File]::Copy($temporary, $Path, $true)
    try {
      if (Test-Path -LiteralPath $temporary -PathType Leaf) {
        [IO.File]::Delete($temporary)
      }
    } catch { }
    return
  } catch {
    $fallbackErr = $_
    try {
      if (Test-Path -LiteralPath $temporary -PathType Leaf) {
        [IO.File]::Delete($temporary)
      }
    } catch { }
    throw $fallbackErr
  }
}

function Get-StalePrLinkedIssue {
  # Returns the issue the stale PR closes, or 0. The branch encodes its issue (nyx/<n>-slug or
  # nyx/h-<n>-slug); the PR must also reference that same issue as a closing reference, so a PR that
  # closes several issues or an unrelated nyx/ PR never parks the wrong one.
  param(
    [int]$PrNumber,
    [AllowEmptyString()][string]$PrBody,
    [AllowEmptyString()][string]$Branch
  )
  $branchIssue = 0
  $bm = [regex]::Match([string]$Branch, '^nyx/(?:h-)?([0-9]+)-')
  if ($bm.Success) { $branchIssue = [int]$bm.Groups[1].Value }
  if ($branchIssue -le 0) {
    Write-Log ('auto-park PR #' + $PrNumber + ': branch does not encode an issue number')
    return 0
  }
  $candidates = New-Object 'Collections.Generic.HashSet[int]'
  $viewRes = Invoke-Gh ('pr view ' + $PrNumber + ' -R ' + $Repo + ' --json closingIssuesReferences')
  if ($viewRes.exitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace([string]$viewRes.text)) {
    try {
      $obj = $viewRes.text | ConvertFrom-Json
      foreach ($ref in @(Get-JsonProp $obj 'closingIssuesReferences')) {
        if ($null -eq $ref) { continue }
        $rawNum = Get-JsonProp $ref 'number'
        if ($null -ne $rawNum) { try { $null = $candidates.Add([int]$rawNum) } catch { } }
      }
    } catch {
      Write-Log ('auto-park PR #' + $PrNumber + ': could not parse closingIssuesReferences JSON: ' + (ConvertTo-SingleLine $_.Exception.Message 160))
    }
  } elseif ($viewRes.exitCode -ne 0) {
    Write-Log ('auto-park PR #' + $PrNumber + ': gh pr view closingIssuesReferences failed: ' + (ConvertTo-SingleLine (Get-ErrorSummary $viewRes) 160))
  }
  if (-not [string]::IsNullOrWhiteSpace($PrBody)) {
    $closingPattern = '(?i)\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*(?:' + [regex]::Escape($Repo) + ')?#([0-9]+)\b'
    foreach ($m in [regex]::Matches($PrBody, $closingPattern)) { try { $null = $candidates.Add([int]$m.Groups[1].Value) } catch { } }
  }
  if ($candidates.Contains($branchIssue)) { return $branchIssue }
  Write-Log ('auto-park PR #' + $PrNumber + ': closing references do not include branch issue #' + $branchIssue)
  return 0
}

function Get-DevinParkedEntry {
  param($ParkedData, [int]$IssueNumber)
  if ($null -eq $ParkedData -or $IssueNumber -le 0) { return $null }
  foreach ($entry in @($ParkedData)) {
    if ($null -eq $entry) { continue }
    $rawIssue = Get-JsonProp $entry 'issue'
    if ($null -ne $rawIssue) {
      $pi = 0
      try { $pi = [int]$rawIssue } catch { $pi = 0 }
      if ($pi -eq $IssueNumber) { return $entry }
    }
  }
  return $null
}

function Test-DevinParkedIssue {
  param(
    $ParkedData,
    [int]$IssueNumber
  )
  if ($null -eq $ParkedData -or $IssueNumber -le 0) { return $false }
  foreach ($entry in @($ParkedData)) {
    if ($null -eq $entry) { continue }
    $rawIssue = Get-JsonProp $entry 'issue'
    if ($null -ne $rawIssue) {
      $pi = 0
      try { $pi = [int]$rawIssue } catch { $pi = 0 }
      if ($pi -eq $IssueNumber) { return $true }
    }
  }
  return $false
}

function Test-HydrogenParkedEntry {
  param(
    $ParkedEntries,
    [int]$IssueNumber,
    [int]$PrNumber,
    [AllowEmptyString()][string]$HeadSha
  )
  if ($null -eq $ParkedEntries) { return $false }
  foreach ($entry in @($ParkedEntries)) {
    if ($null -eq $entry) { continue }
    if ($entry -is [int] -or $entry -is [long]) {
      if ($IssueNumber -gt 0 -and [int]$entry -eq $IssueNumber) { return $true }
      continue
    }
    $pi = 0
    $rawIssue = Get-JsonProp $entry 'issue'
    if ($null -ne $rawIssue) {
      try { $pi = [int]$rawIssue } catch { $pi = 0 }
    }
    if ($IssueNumber -gt 0 -and $pi -eq $IssueNumber) { return $true }
    $pp = 0
    $rawPr = Get-JsonProp $entry 'pr'
    if ($null -ne $rawPr) {
      try { $pp = [int]$rawPr } catch { $pp = 0 }
    }
    if ($PrNumber -gt 0 -and $pp -eq $PrNumber) {
      $psha = ''
      $rawSha = Get-JsonProp $entry 'headSha'
      if ($null -ne $rawSha) { $psha = ([string]$rawSha).Trim() }
      if ([string]::IsNullOrWhiteSpace($psha) -or
          ([string]::IsNullOrWhiteSpace($HeadSha) -or $psha.Equals($HeadSha, [StringComparison]::OrdinalIgnoreCase))) {
        return $true
      }
    }
  }
  return $false
}

function Remove-IssueFromProgressAwaitingAudit {
  param(
    [int]$IssueNumber,
    [int]$PrNumber
  )
  try {
    $progRead = Read-JsonFileChecked $script:ProgressPath
    if (-not $progRead.exists) { return }
    if (-not $progRead.ok) {
      Write-Log ('auto-park PR #' + $PrNumber + ' (issue #' + $IssueNumber + '): could not parse progress.json to update awaitingAudit: ' + (ConvertTo-SingleLine $progRead.error 160))
      return
    }
    if ($null -eq $progRead.data -or -not ($progRead.data -is [pscustomobject])) { return }
    $awaitProp = $progRead.data.PSObject.Properties['awaitingAudit']
    if ($null -eq $awaitProp -or $null -eq $awaitProp.Value) { return }
    $kept = New-Object Collections.Generic.List[object]
    $removed = $false
    foreach ($entry in @($awaitProp.Value)) {
      if ($null -eq $entry) { continue }
      $ei = 0
      $rawEi = Get-JsonProp $entry 'issue'
      if ($null -ne $rawEi) {
        try { $ei = [int]$rawEi } catch { $ei = 0 }
      }
      $ep = 0
      $rawEp = Get-JsonProp $entry 'pr'
      if ($null -ne $rawEp) {
        try { $ep = [int]$rawEp } catch { $ep = 0 }
      }
      if (($IssueNumber -gt 0 -and $ei -eq $IssueNumber) -or ($PrNumber -gt 0 -and $ep -eq $PrNumber)) {
        $removed = $true
        continue
      }
      $null = $kept.Add($entry)
    }
    if ($removed) {
      Add-Member -InputObject $progRead.data -MemberType NoteProperty -Name 'awaitingAudit' -Value ([object[]]$kept.ToArray()) -Force
      Save-JsonAtomic -Path $script:ProgressPath -Object $progRead.data -Depth 8
    }
  } catch {
    Write-Log ('auto-park PR #' + $PrNumber + ' (issue #' + $IssueNumber + '): failed to remove issue from progress.json awaitingAudit: ' + (ConvertTo-SingleLine $_.Exception.Message 160))
  }
}

function Set-DevinParkedNotified {
  param([string]$ParkedPath, [int]$IssueNumber)
  try {
    $r = Read-JsonFileChecked $ParkedPath
    if (-not $r.ok -or $null -eq $r.data) { return }
    $list = New-Object Collections.Generic.List[object]
    foreach ($e in @($r.data)) {
      if ($null -eq $e) { continue }
      $ei = 0
      try { $ei = [int](Get-JsonProp $e 'issue') } catch { $ei = 0 }
      if ($ei -eq $IssueNumber) { Add-Member -InputObject $e -MemberType NoteProperty -Name 'notified' -Value $true -Force }
      $null = $list.Add($e)
    }
    Save-JsonAtomic -Path $ParkedPath -Object ([object[]]$list.ToArray()) -Depth 6
  } catch {
    Write-Log ('auto-park issue #' + $IssueNumber + ': could not record notified flag: ' + (ConvertTo-SingleLine $_.Exception.Message 160))
  }
}

function Send-AutoParkTrackingComment {
  param(
    $Watchdog,
    [int]$IssueNumber,
    [AllowEmptyString()][string]$IssueTitle,
    [int]$PrNumber,
    [int]$AgeHours,
    [int]$GateRuns,
    [int]$Attempt = 0
  )
  $state = $Watchdog
  if ($null -eq $state) { $state = Read-WatchdogState }
  $trackingNo = Resolve-TrackingIssue $state
  if ($trackingNo -le 0) {
    Write-Log ('auto-park PR #' + $PrNumber + ': could not locate open tracking issue to post park comment')
    return $false
  }
  $safeTitle = Protect-PublicText ([string]$IssueTitle)
  $safeTitle = [regex]::Replace($safeTitle, '(?i)[A-Za-z]:\\[^\s''"]+', '<redacted>')
  $safeTitle = [regex]::Replace($safeTitle, '\\\\[^\s''"]+', '<redacted>')
  if (-not [string]::IsNullOrWhiteSpace($env:USERNAME) -and $env:USERNAME.Length -ge 6) {
    $safeTitle = [regex]::Replace($safeTitle, [regex]::Escape($env:USERNAME), '<redacted>', [Text.RegularExpressions.RegexOptions]::IgnoreCase)
  }
  $safeTitle = ConvertTo-SingleLine $safeTitle 200
  if ([string]::IsNullOrWhiteSpace($safeTitle)) { $safeTitle = 'issue' }
  $stamp = [DateTime]::Now.ToString('yyyy-MM-ddTHH:mm:ssK')
  $message = '#' + $IssueNumber + ' ' + $safeTitle + ': parked (attempt ' + $Attempt + '): long-running PR #' + $PrNumber + ' (' + $AgeHours + 'h, ' + $GateRuns + ' gate runs), auto-parked by the watchdog'
  $clean = ConvertTo-SingleLine (Protect-PublicText $message) 500
  $bodyPath = Join-Path $script:AutopilotDir ('tracking-autopark-' + $PrNumber + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.md')
  try {
    Write-Text $bodyPath ($stamp + ' ' + $clean + "`n")
    $result = Invoke-Gh ('issue comment ' + $trackingNo + ' -R ' + $Repo + ' --body-file ' + (Quote-Argument $bodyPath))
    if ($result.exitCode -ne 0) {
      Write-Log ('auto-park PR #' + $PrNumber + ': failed to comment on tracking issue #' + $trackingNo + ': ' + (ConvertTo-SingleLine (Get-ErrorSummary $result) 180))
      return $false
    }
    return $true
  } finally {
    Remove-Item -LiteralPath $bodyPath -Force -ErrorAction SilentlyContinue
  }
}

function Resolve-HydrogenProgressPath {
  param(
    [string]$HydrogenRoot,
    [int]$IssueNumber,
    [string]$Branch = ''
  )
  $legacyPath = Join-Path (Join-Path $HydrogenRoot 'state') 'progress-hydrogen.json'
  $lockIssueNum = $IssueNumber
  if ($lockIssueNum -le 0 -and -not [string]::IsNullOrWhiteSpace($Branch)) {
    $bm = [regex]::Match($Branch, '^nyx/h-([0-9]+)-')
    if ($bm.Success) {
      try { $lockIssueNum = [int]$bm.Groups[1].Value } catch { $lockIssueNum = 0 }
    }
  }
  if ($lockIssueNum -le 0) { return $legacyPath }

  $lockPath = Join-Path (Join-Path $HydrogenRoot 'claims') ('issue-' + $lockIssueNum + '.lock')
  if (-not (Test-Path -LiteralPath $lockPath -PathType Leaf)) {
    return $legacyPath
  }
  $lockRead = Read-JsonFileChecked $lockPath
  if (-not $lockRead.ok -or $null -eq $lockRead.data) {
    return $legacyPath
  }
  $laneId = ([string](Get-JsonProp $lockRead.data 'laneId')).Trim()
  if ([string]::IsNullOrWhiteSpace($laneId) -or $laneId -cnotmatch '^[a-z0-9][a-z0-9_-]{0,15}$') {
    return $legacyPath
  }
  return (Join-Path (Join-Path (Join-Path (Join-Path $HydrogenRoot 'lanes') $laneId) 'state') 'progress-hydrogen.json')
}

function Get-PrGateSummaryInfo {
  param([string]$SummaryPath)
  if (-not (Test-Path -LiteralPath $SummaryPath -PathType Leaf)) { return $null }
  $read = Read-JsonFileChecked $SummaryPath
  if (-not $read.ok -or $null -eq $read.data) { return $null }
  $verdict = ([string](Get-JsonProp $read.data 'verdict')).Trim().ToLowerInvariant()
  $headSha = ([string](Get-JsonProp $read.data 'headSha')).Trim()
  $mtimeUtc = $null
  try { $mtimeUtc = (Get-Item -LiteralPath $SummaryPath -ErrorAction Stop).LastWriteTimeUtc } catch { $mtimeUtc = $null }
  return [pscustomobject]@{
    verdict = $verdict
    headSha = $headSha
    lastWriteUtc = $mtimeUtc
  }
}

function Test-PrHasActiveGate {
  param(
    [int]$PrNumber,
    $BusyProcs = @(),
    [switch]$SkipScheduledTaskCheck
  )
  if ($PrNumber -le 0) { return $false }
  $prPat = '(?i)(?:-PrNumber[\s:"]+' + $PrNumber + '\b|\bpr-' + $PrNumber + '-)'
  $dirPat = '(?i)(?:\\|/)gate(?:\\|/)pr-' + $PrNumber + '-|(?:\\|/)runs(?:\\|/)pr-' + $PrNumber + '-'
  foreach ($p in @($BusyProcs)) {
    if ($null -eq $p) { continue }
    $cmd = [string](Get-JsonProp $p 'CommandLine')
    if ([string]::IsNullOrWhiteSpace($cmd)) { continue }
    if (($cmd -match $script:IdentifiedTaskPattern -and $cmd -match $prPat) -or ($cmd -match $dirPat)) {
      return $true
    }
  }
  if (-not $SkipScheduledTaskCheck) {
    try {
      $runningTasks = @(Get-ScheduledTask -TaskPath '\TivanoDevLoop\' -ErrorAction SilentlyContinue |
        Where-Object { $_.TaskName -like ('gate-pr-' + $PrNumber + '-*') -and ([string]$_.State) -eq 'Running' })
      if ($runningTasks.Count -gt 0) { return $true }
    } catch { }
  }
  return $false
}

function Write-StalePrReport {
  # Lists open nyx/ PRs whose head commit is at least $StalePrHours hours old and that have used
  # at least $StalePrGateRuns failing gate runs, in <autopilot>\stale-prs.json, and returns the list
  # for Invoke-AutoParkStale; the report itself changes nothing.
  param($OpenPrs)
  $gateRoot = Join-Path $script:AutopilotDir 'gate'
  $parkedPath = Join-Path $script:AutopilotDir 'parked.json'
  $parkedEntries = @()
  if (Test-Path -LiteralPath $parkedPath -PathType Leaf) {
    $parkedRead = Read-JsonFileChecked $parkedPath
    if ($parkedRead.ok -and $null -ne $parkedRead.data) {
      $parkedEntries = @($parkedRead.data)
    }
  }
  $busyProcs = @()
  try { $busyProcs = @(Get-BusyAutopilotProcesses) } catch { $busyProcs = @() }
  $forceStaleMinAgeHours = 2.0
  $nowUtc = [DateTime]::UtcNow
  $stale = New-Object Collections.Generic.List[object]
  $backfill = New-Object Collections.Generic.List[object]
  foreach ($pr in @($OpenPrs)) {
    if ($null -eq $pr) { continue }
    $head = [string](Get-JsonProp $pr 'headRefName')
    if (-not $head.StartsWith('nyx/')) { continue }
    if ($head -like 'nyx/parity-sync-*') { continue }
    $num = [int](Get-JsonProp $pr 'number')
    $failedSummaries = New-Object Collections.Generic.List[object]
    if (Test-Path -LiteralPath $gateRoot -PathType Container) {
      foreach ($rd in @(Get-ChildItem -LiteralPath $gateRoot -Directory -Filter ('pr-' + $num + '-*') -ErrorAction SilentlyContinue)) {
        $info = Get-PrGateSummaryInfo -SummaryPath (Join-Path $rd.FullName 'summary.json')
        if ($null -ne $info -and $info.verdict -eq 'fail') {
          $null = $failedSummaries.Add($info)
        }
      }
    }
    $runs = $failedSummaries.Count
    if ($runs -lt $StalePrGateRuns) { continue }
    if (Test-PrHasActiveGate -PrNumber $num -BusyProcs $busyProcs) { continue }
    $headSha = ([string](Get-JsonProp $pr 'headRefOid')).Trim()
    $skipParked = $false
    $forceStale = $false
    foreach ($pEntry in $parkedEntries) {
      if ($null -eq $pEntry) { continue }
      $pPr = 0
      $rawPPr = Get-JsonProp $pEntry 'pr'
      if ($null -ne $rawPPr) {
        try { $pPr = [int]$rawPPr } catch { $pPr = 0 }
      }
      if ($pPr -le 0 -or $pPr -ne $num) { continue }
      $pSha = ([string](Get-JsonProp $pEntry 'headSha')).Trim()
      if ([string]::IsNullOrWhiteSpace($pSha) -and -not [string]::IsNullOrWhiteSpace($headSha)) {
        # Entry written without a head (e.g. by Devin): record the current head as the parked head.
        $null = $backfill.Add([pscustomobject]@{ pr = $num; headSha = $headSha })
      }
      if ([string]::IsNullOrWhiteSpace($pSha) -or
          (-not [string]::IsNullOrWhiteSpace($headSha) -and $pSha.Equals($headSha, [StringComparison]::OrdinalIgnoreCase))) {
        $skipParked = $true
        break
      }
      # Reworked parked PR (new head): stale again once it has accumulated $StalePrGateRuns
      # failing gate runs since it was parked (excluding pass/unavailable) and the latest commit
      # is past the grace window with no active gate running.
      $parkedAt = Parse-UtcTimestamp ([string](Get-JsonProp $pEntry 'parkedAtUtc'))
      $reworkRuns = 0
      foreach ($fs in $failedSummaries) {
        if ($null -ne $parkedAt) {
          if ($null -ne $fs.lastWriteUtc -and $fs.lastWriteUtc -gt $parkedAt) { $reworkRuns++ }
        } else {
          if (-not [string]::IsNullOrWhiteSpace($fs.headSha) -and -not $fs.headSha.Equals($pSha, [StringComparison]::OrdinalIgnoreCase)) { $reworkRuns++ }
        }
      }
      if ($reworkRuns -ge $StalePrGateRuns) {
        $latestGate = Get-LatestPrGateSummary -PrNumber $num
        $latestPass = $false
        if ($null -ne $latestGate -and $null -ne $latestGate.data) {
          $lgVerdict = ([string](Get-JsonProp $latestGate.data 'verdict')).Trim().ToLowerInvariant()
          $lgSha = ([string](Get-JsonProp $latestGate.data 'headSha')).Trim()
          $latestPass = ($lgVerdict -eq 'pass' -and $lgSha.Equals($headSha, [StringComparison]::OrdinalIgnoreCase))
        }
        if (-not $latestPass) { $forceStale = $true }
      }
    }
    if ($skipParked) { continue }
    $lastCommit = $null
    if (-not [string]::IsNullOrWhiteSpace($headSha)) {
      $commitRes = Invoke-Gh ('api repos/' + $Repo + '/commits/' + $headSha)
      if ($commitRes.exitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace([string]$commitRes.text)) {
        try {
          $commitObj = $commitRes.text | ConvertFrom-Json
          $commitInner = Get-JsonProp $commitObj 'commit'
          $committerObj = Get-JsonProp $commitInner 'committer'
          $lastCommit = Parse-UtcTimestamp ([string](Get-JsonProp $committerObj 'date'))
          if ($null -eq $lastCommit) {
            $authorObj = Get-JsonProp $commitInner 'author'
            $lastCommit = Parse-UtcTimestamp ([string](Get-JsonProp $authorObj 'date'))
          }
        } catch {
          $lastCommit = $null
        }
      }
    }
    # Without the head commit date (lookup failed) make no stale decision this tick.
    if ($null -eq $lastCommit) { continue }
    $ageHours = ($nowUtc - $lastCommit).TotalHours
    if ($forceStale) {
      if ($ageHours -lt $forceStaleMinAgeHours) { continue }
    } elseif ($ageHours -lt $StalePrHours) {
      continue
    }
    $lane = 'devin'
    if ($head.StartsWith('nyx/h-')) { $lane = 'hydrogen' }
    $null = $stale.Add([ordered]@{
      pr = $num
      branch = $head
      lane = $lane
      ageHours = [Math]::Round($ageHours, 1)
      gateRuns = $runs
      lastCommitUtc = $lastCommit.ToString('o')
    })
  }
  if ($backfill.Count -gt 0) {
    try {
      $bfRead = Read-JsonFileChecked $parkedPath
      if ($bfRead.ok -and $null -ne $bfRead.data -and (($bfRead.data -is [Array]) -or ($bfRead.data -is [pscustomobject]))) {
        $bfList = New-Object Collections.Generic.List[object]
        $bfChanged = 0
        foreach ($be in @($bfRead.data)) {
          if ($null -eq $be) { continue }
          $bePr = 0
          try { $bePr = [int](Get-JsonProp $be 'pr') } catch { $bePr = 0 }
          $beSha = ([string](Get-JsonProp $be 'headSha')).Trim()
          if ($bePr -gt 0 -and [string]::IsNullOrWhiteSpace($beSha)) {
            foreach ($bf in $backfill.ToArray()) {
              if ($bf.pr -eq $bePr) {
                Add-Member -InputObject $be -MemberType NoteProperty -Name 'headSha' -Value $bf.headSha -Force
                Add-Member -InputObject $be -MemberType NoteProperty -Name 'parkedAtUtc' -Value $nowUtc.ToString('o') -Force
                $bfChanged++
                break
              }
            }
          }
          $null = $bfList.Add($be)
        }
        if ($bfChanged -gt 0 -and $bfList.Count -gt 0) {
          Save-JsonAtomic -Path $parkedPath -Object ([object[]]$bfList.ToArray()) -Depth 6
          Write-Log ('parked.json: recorded the parked head for ' + $bfChanged + ' entry(s)')
        }
      }
    } catch {
      Write-Log ('parked.json head backfill failed: ' + (ConvertTo-SingleLine $_.Exception.Message 160))
    }
  }
  $report = [ordered]@{ generatedUtc = $nowUtc.ToString('o'); thresholdHours = $StalePrHours; thresholdGateRuns = $StalePrGateRuns; prs = $stale.ToArray() }
  Write-Text (Join-Path $script:AutopilotDir 'stale-prs.json') ((ConvertTo-Json -InputObject $report -Depth 4) + "`n")
  if ($stale.Count -gt 0) {
    $names = @($stale.ToArray() | ForEach-Object { '#' + $_.pr + ' (' + $_.gateRuns + ' runs, ' + [int]$_.ageHours + 'h)' })
    Write-Log ('stale PRs to park: ' + ($names -join ', '))
  }
  return @($stale.ToArray())
}

function Invoke-AutoParkStale {
  param(
    $StalePrs,
    $OpenPrs = @(),
    $Watchdog = $null
  )
  $staleList = @($StalePrs | Where-Object { $null -ne $_ })
  if ($staleList.Count -eq 0) { return }

  $openPrByNum = @{}
  foreach ($pr in @($OpenPrs)) {
    if ($null -eq $pr) { continue }
    $rawNum = Get-JsonProp $pr 'number'
    if ($null -ne $rawNum) {
      $n = 0
      try { $n = [int]$rawNum } catch { $n = 0 }
      if ($n -gt 0) { $openPrByNum[$n] = $pr }
    }
  }

  $parkedPath = Join-Path $script:AutopilotDir 'parked.json'
  $hLane = $HydrogenLaneRoot
  if ([string]::IsNullOrWhiteSpace($hLane)) { $hLane = Join-Path $script:WorkRoot 'hydrogen' }
  $hydrogenPaused = Test-HydrogenPaused
  $maxPerTick = 5
  $parkedThisTick = 0

  foreach ($staleItem in $staleList) {
    if (Test-Stop) {
      Write-Log 'auto-park: STOP file present; stopping'
      break
    }
    if ($parkedThisTick -ge $maxPerTick) {
      Write-Log ('auto-park: reached cap of ' + $maxPerTick + ' PRs this tick; deferring remaining stale PRs')
      break
    }

    $prNum = 0
    $rawPr = Get-JsonProp $staleItem 'pr'
    if ($null -ne $rawPr) {
      try { $prNum = [int]$rawPr } catch { $prNum = 0 }
    }
    $branch = [string](Get-JsonProp $staleItem 'branch')
    if ($prNum -le 0 -or [string]::IsNullOrWhiteSpace($branch)) { continue }
    if ($branch -like 'nyx/parity-sync-*') { continue }

    $isHydrogen = $branch.StartsWith('nyx/h-', [StringComparison]::Ordinal)
    $isDevin = $branch.StartsWith('nyx/', [StringComparison]::Ordinal) -and (-not $isHydrogen)
    if (-not $isDevin -and -not $isHydrogen) { continue }
    if ($hydrogenPaused -and $isHydrogen) {
      $isDevin = $true
      $isHydrogen = $false
    }

    $hoursInt = 0
    $rawHours = Get-JsonProp $staleItem 'ageHours'
    if ($null -ne $rawHours) {
      try { $hoursInt = [int]$rawHours } catch { $hoursInt = 0 }
    }
    $runsInt = 0
    $rawRuns = Get-JsonProp $staleItem 'gateRuns'
    if ($null -ne $rawRuns) {
      try { $runsInt = [int]$rawRuns } catch { $runsInt = 0 }
    }

    try {
      $prObj = $null
      if ($openPrByNum.ContainsKey($prNum)) { $prObj = $openPrByNum[$prNum] }
      $prBody = ''
      $headSha = ''
      $prLabels = @()
      if ($null -ne $prObj) {
        $prBody = [string](Get-JsonProp $prObj 'body')
        $headSha = ([string](Get-JsonProp $prObj 'headRefOid')).Trim()
        $prLabels = @(Get-LabelNames (Get-JsonProp $prObj 'labels'))
      }

      $issueNum = Get-StalePrLinkedIssue -PrNumber $prNum -PrBody $prBody -Branch $branch
      if ($issueNum -le 0) {
        Write-Log ('auto-park PR #' + $prNum + ': skipped (no linked issue found)')
        continue
      }

      # A cloud handoff PR belongs to the lane named by its issue's lane label, not to its branch prefix.
      # When Hydrogen is paused, route lane-hydrogen cloud PRs to Devin as well so SWE2 reworks them.
      if ($branch -match '^nyx/[0-9]+-cloud-' -and (-not $hydrogenPaused)) {
        $cloudLblRes = Invoke-Gh ('issue view ' + $issueNum + ' -R ' + $Repo + ' --json labels')
        $cloudLabels = $null
        if ($cloudLblRes.exitCode -eq 0) {
          try { $cloudLabels = @(Get-LabelNames (Get-JsonProp ($cloudLblRes.text | ConvertFrom-Json) 'labels')) } catch { $cloudLabels = $null }
        }
        if ($null -eq $cloudLabels) {
          Write-Log ('auto-park PR #' + $prNum + ' (issue #' + $issueNum + '): skipped (issue labels unavailable)')
          continue
        }
        if ($cloudLabels -contains 'lane-hydrogen' -and -not ($cloudLabels -contains 'lane-devin')) {
          $isHydrogen = $true
          $isDevin = $false
        }
      }

      if ($isHydrogen) {
        if ($prLabels -contains 'parked' -or $prLabels -contains 'audit-parked') { continue }
      }

      $reason = 'stale PR: no new head commit for ' + $hoursInt + 'h with ' + $runsInt + ' gate runs; rework in place or restart from main as a smaller change'

      if ($isDevin) {
        $preRead = Read-JsonFileChecked $parkedPath
        if ($preRead.exists -and -not $preRead.ok) {
          Write-Log ('auto-park PR #' + $prNum + ' (issue #' + $issueNum + '): skipped (unreadable parked.json: ' + (ConvertTo-SingleLine $preRead.error 160) + ')')
          continue
        }
        if ($null -ne $preRead.data -and -not ($preRead.data -is [Array]) -and -not ($preRead.data -is [pscustomobject])) {
          Write-Log ('auto-park PR #' + $prNum + ' (issue #' + $issueNum + '): skipped (unexpected parked.json structure)')
          continue
        }
        $existingEntry = Get-DevinParkedEntry -ParkedData $preRead.data -IssueNumber $issueNum
        $newAttempt = 0
        $newRework = 0
        $newStatus = 'rework'
        $isReworkUpdate = $false
        if ($null -ne $existingEntry) {
          $existingPr = 0
          try { $existingPr = [int](Get-JsonProp $existingEntry 'pr') } catch { $existingPr = 0 }
          if ($existingPr -eq $prNum) {
            $existingSha = ([string](Get-JsonProp $existingEntry 'headSha')).Trim()
            $existingStatus = ([string](Get-JsonProp $existingEntry 'status')).Trim().ToLowerInvariant()
            if ([string]::IsNullOrWhiteSpace($existingStatus)) { $existingStatus = 'rework' }
            if ([string]::IsNullOrWhiteSpace($existingSha)) {
              if (-not [string]::IsNullOrWhiteSpace($headSha)) {
                $patchRead = Read-JsonFileChecked $parkedPath
                if ($patchRead.ok -and $null -ne $patchRead.data) {
                  $patchedList = New-Object Collections.Generic.List[object]
                  foreach ($pe in @($patchRead.data)) {
                    if ($null -eq $pe) { continue }
                    $pei = 0; $pep = 0
                    try { $pei = [int](Get-JsonProp $pe 'issue') } catch { $pei = 0 }
                    try { $pep = [int](Get-JsonProp $pe 'pr') } catch { $pep = 0 }
                    if ($pei -eq $issueNum -and $pep -eq $prNum) {
                      Add-Member -InputObject $pe -MemberType NoteProperty -Name 'headSha' -Value $headSha -Force
                    }
                    $null = $patchedList.Add($pe)
                  }
                  Save-JsonAtomic -Path $parkedPath -Object ([object[]]$patchedList.ToArray()) -Depth 6
                }
              }
              # Already parked for this PR: retry any step that failed on an earlier tick.
              Remove-IssueFromProgressAwaitingAudit -IssueNumber $issueNum -PrNumber $prNum
              if ([string](Get-JsonProp $existingEntry 'notified') -eq 'False') {
                $retryIssue = Invoke-Gh ('issue view ' + $issueNum + ' -R ' + $Repo + ' --json title')
                $retryTitle = ''
                if ($retryIssue.exitCode -eq 0) {
                  try {
                    $retryObj = $retryIssue.text | ConvertFrom-Json
                    $retryTitle = [string](Get-JsonProp $retryObj 'title')
                  } catch { }
                }
                if (Send-AutoParkTrackingComment -Watchdog $Watchdog -IssueNumber $issueNum -IssueTitle $retryTitle -PrNumber $prNum -AgeHours $hoursInt -GateRuns $runsInt) {
                  Set-DevinParkedNotified -ParkedPath $parkedPath -IssueNumber $issueNum
                }
              }
              continue
            }
            if ($existingStatus -eq 'permanent' -or
                [string]::IsNullOrWhiteSpace($headSha) -or
                $existingSha.Equals($headSha, [StringComparison]::OrdinalIgnoreCase)) {
              # Already parked for this PR head (or permanently): retry any step that failed on an earlier tick.
              Remove-IssueFromProgressAwaitingAudit -IssueNumber $issueNum -PrNumber $prNum
              if ([string](Get-JsonProp $existingEntry 'notified') -eq 'False') {
                $retryIssue = Invoke-Gh ('issue view ' + $issueNum + ' -R ' + $Repo + ' --json title')
                $retryTitle = ''
                if ($retryIssue.exitCode -eq 0) {
                  try {
                    $retryObj = $retryIssue.text | ConvertFrom-Json
                    $retryTitle = [string](Get-JsonProp $retryObj 'title')
                  } catch { }
                }
                if (Send-AutoParkTrackingComment -Watchdog $Watchdog -IssueNumber $issueNum -IssueTitle $retryTitle -PrNumber $prNum -AgeHours $hoursInt -GateRuns $runsInt) {
                  Set-DevinParkedNotified -ParkedPath $parkedPath -IssueNumber $issueNum
                }
              }
              continue
            }
            # Same PR was reworked (new headSha) and went stale again.
            $existingRework = 0
            $rawRework = Get-JsonProp $existingEntry 'rework'
            if ($null -ne $rawRework) {
              try { $existingRework = [int]$rawRework } catch { $existingRework = 0 }
            }
            try { $newAttempt = [int](Get-JsonProp $existingEntry 'attempt') } catch { $newAttempt = 0 }
            $newRework = $existingRework + 1
            $reason = 'stale again after rework ' + $newRework + ': no new head commit for ' + $hoursInt + 'h with ' + $runsInt + ' gate runs'
            if ($newRework -ge 2) { $newStatus = 'permanent' }
            $isReworkUpdate = $true
          } else {
            # A revisit PR (different from the recorded one) went stale: count it as a failed revisit.
            $oldAttempt = 0
            try { $oldAttempt = [int](Get-JsonProp $existingEntry 'attempt') } catch { $oldAttempt = 0 }
            if ($oldAttempt -ge 2) { continue }
            $newAttempt = $oldAttempt + 1
            if ($newAttempt -ge 2) { $newStatus = 'permanent' }
          }
        }

        $issueRes = Invoke-Gh ('issue view ' + $issueNum + ' -R ' + $Repo + ' --json number,title,labels')
        if ($issueRes.exitCode -ne 0 -or [string]::IsNullOrWhiteSpace([string]$issueRes.text)) {
          Write-Log ('auto-park PR #' + $prNum + ' (issue #' + $issueNum + '): skipped (gh issue view failed: ' + (ConvertTo-SingleLine (Get-ErrorSummary $issueRes) 180) + ')')
          continue
        }
        $issueObj = $null
        try {
          $issueObj = $issueRes.text | ConvertFrom-Json
        } catch {
          Write-Log ('auto-park PR #' + $prNum + ' (issue #' + $issueNum + '): skipped (could not parse gh issue view JSON: ' + (ConvertTo-SingleLine $_.Exception.Message 160) + ')')
          continue
        }
        $issueLabels = @(Get-LabelNames (Get-JsonProp $issueObj 'labels'))
        if ($issueLabels -contains 'parked' -or $issueLabels -contains 'needs-human') { continue }
        $issueTitle = [string](Get-JsonProp $issueObj 'title')

        # Read-modify-write right before saving to keep the race window with Devin small.
        $saveRead = Read-JsonFileChecked $parkedPath
        if ($saveRead.exists -and -not $saveRead.ok) {
          Write-Log ('auto-park PR #' + $prNum + ' (issue #' + $issueNum + '): skipped (unreadable parked.json: ' + (ConvertTo-SingleLine $saveRead.error 160) + ')')
          continue
        }
        if ($null -ne $saveRead.data -and -not ($saveRead.data -is [Array]) -and -not ($saveRead.data -is [pscustomobject])) {
          Write-Log ('auto-park PR #' + $prNum + ' (issue #' + $issueNum + '): skipped (unexpected parked.json structure)')
          continue
        }
        $parkedList = New-Object Collections.Generic.List[object]
        if ($null -ne $saveRead.data) {
          foreach ($existing in @($saveRead.data)) {
            if ($null -eq $existing) { continue }
            $ei = 0
            try { $ei = [int](Get-JsonProp $existing 'issue') } catch { $ei = 0 }
            if ($ei -eq $issueNum) {
              $ep = 0
              try { $ep = [int](Get-JsonProp $existing 'pr') } catch { $ep = 0 }
              if ($ep -eq $prNum) {
                if (-not $isReworkUpdate) { $parkedList = $null; break }
                $curSha = ([string](Get-JsonProp $existing 'headSha')).Trim()
                $curStatus = ([string](Get-JsonProp $existing 'status')).Trim().ToLowerInvariant()
                if ($curStatus -eq 'permanent' -or (-not [string]::IsNullOrWhiteSpace($headSha) -and $curSha.Equals($headSha, [StringComparison]::OrdinalIgnoreCase))) {
                  $parkedList = $null
                  break
                }
              }
              continue
            }
            $null = $parkedList.Add($existing)
          }
        }
        if ($null -eq $parkedList) { continue }
        $null = $parkedList.Add([ordered]@{
          issue = $issueNum
          pr = $prNum
          reason = $reason
          attempt = $newAttempt
          notified = $false
          headSha = $headSha
          rework = $newRework
          status = $newStatus
          parkedAtUtc = [DateTime]::UtcNow.ToString('o')
        })
        Save-JsonAtomic -Path $parkedPath -Object ([object[]]$parkedList.ToArray()) -Depth 6
        if ($newAttempt -ge 2 -or $newStatus -eq 'permanent') {
          $labelRes = Invoke-Gh ('issue edit ' + $issueNum + ' -R ' + $Repo + ' --add-label parked')
          if ($labelRes.exitCode -ne 0) { Write-Log ('auto-park PR #' + $prNum + ' (issue #' + $issueNum + '): could not add parked label: ' + (ConvertTo-SingleLine (Get-ErrorSummary $labelRes) 160)) }
        }

        Remove-IssueFromProgressAwaitingAudit -IssueNumber $issueNum -PrNumber $prNum
        if (Send-AutoParkTrackingComment -Watchdog $Watchdog -IssueNumber $issueNum -IssueTitle $issueTitle -PrNumber $prNum -AgeHours $hoursInt -GateRuns $runsInt -Attempt $newAttempt) {
          Set-DevinParkedNotified -ParkedPath $parkedPath -IssueNumber $issueNum
        }
        Write-Log ('auto-parked PR #' + $prNum + ' (issue #' + $issueNum + ', attempt ' + $newAttempt + ', rework ' + $newRework + ', status ' + $newStatus + '): ' + $hoursInt + 'h, ' + $runsInt + ' gate runs')
        $parkedThisTick++
      } elseif ($isHydrogen) {
        $hydrogenProgressPath = Resolve-HydrogenProgressPath -HydrogenRoot $hLane -IssueNumber $issueNum -Branch $branch
        if (-not (Test-Path -LiteralPath $hydrogenProgressPath -PathType Leaf)) {
          Write-Log ('auto-park PR #' + $prNum + ' (issue #' + $issueNum + '): skipped (no Hydrogen progress file under the lane root; set -HydrogenLaneRoot)')
          continue
        }
        $hPreRead = Read-JsonFileChecked $hydrogenProgressPath
        if ($hPreRead.exists -and -not $hPreRead.ok) {
          Write-Log ('auto-park PR #' + $prNum + ' (issue #' + $issueNum + '): skipped (unreadable progress-hydrogen.json: ' + (ConvertTo-SingleLine $hPreRead.error 160) + ')')
          continue
        }
        if ($null -ne $hPreRead.data -and -not ($hPreRead.data -is [pscustomobject])) {
          Write-Log ('auto-park PR #' + $prNum + ' (issue #' + $issueNum + '): skipped (unexpected progress-hydrogen.json structure)')
          continue
        }
        if ($null -ne $hPreRead.data) {
          $preParked = Get-JsonProp $hPreRead.data 'parked'
          if (Test-HydrogenParkedEntry -ParkedEntries $preParked -IssueNumber $issueNum -PrNumber $prNum -HeadSha $headSha) { continue }
        }

        $issueRes = Invoke-Gh ('issue view ' + $issueNum + ' -R ' + $Repo + ' --json number,title,labels')
        if ($issueRes.exitCode -ne 0 -or [string]::IsNullOrWhiteSpace([string]$issueRes.text)) {
          Write-Log ('auto-park PR #' + $prNum + ' (issue #' + $issueNum + '): skipped (gh issue view failed: ' + (ConvertTo-SingleLine (Get-ErrorSummary $issueRes) 180) + ')')
          continue
        }
        $issueObj = $null
        try {
          $issueObj = $issueRes.text | ConvertFrom-Json
        } catch {
          Write-Log ('auto-park PR #' + $prNum + ' (issue #' + $issueNum + '): skipped (could not parse gh issue view JSON: ' + (ConvertTo-SingleLine $_.Exception.Message 160) + ')')
          continue
        }
        $issueLabels = @(Get-LabelNames (Get-JsonProp $issueObj 'labels'))
        if ($issueLabels -contains 'parked' -or $issueLabels -contains 'needs-human') { continue }
        $issueTitle = [string](Get-JsonProp $issueObj 'title')

        # Read-modify-write right before saving to keep the race window with Hydrogen small.
        $hSaveRead = Read-JsonFileChecked $hydrogenProgressPath
        if ($hSaveRead.exists -and -not $hSaveRead.ok) {
          Write-Log ('auto-park PR #' + $prNum + ' (issue #' + $issueNum + '): skipped (unreadable progress-hydrogen.json: ' + (ConvertTo-SingleLine $hSaveRead.error 160) + ')')
          continue
        }
        if ($null -ne $hSaveRead.data -and -not ($hSaveRead.data -is [pscustomobject])) {
          Write-Log ('auto-park PR #' + $prNum + ' (issue #' + $issueNum + '): skipped (unexpected progress-hydrogen.json structure)')
          continue
        }

        $newHydrogenEntry = [ordered]@{
          issue = $issueNum
          pr = $prNum
          headSha = $headSha
          reason = $reason
          at = [DateTime]::UtcNow.ToString('o')
        }
        if ($null -ne $hSaveRead.data) {
          $curParked = Get-JsonProp $hSaveRead.data 'parked'
          if (Test-HydrogenParkedEntry -ParkedEntries $curParked -IssueNumber $issueNum -PrNumber $prNum -HeadSha $headSha) { continue }
          $hParkedList = New-Object Collections.Generic.List[object]
          if ($null -ne $curParked) {
            foreach ($existing in @($curParked)) {
              if ($null -ne $existing) { $null = $hParkedList.Add($existing) }
            }
          }
          $null = $hParkedList.Add($newHydrogenEntry)
          Add-Member -InputObject $hSaveRead.data -MemberType NoteProperty -Name 'parked' -Value ([object[]]$hParkedList.ToArray()) -Force
          Save-JsonAtomic -Path $hydrogenProgressPath -Object $hSaveRead.data -Depth 8
        } else {
          Write-Log ('auto-park PR #' + $prNum + ' (issue #' + $issueNum + '): skipped (empty Hydrogen progress file)')
          continue
        }

        $null = Send-AutoParkTrackingComment -Watchdog $Watchdog -IssueNumber $issueNum -IssueTitle $issueTitle -PrNumber $prNum -AgeHours $hoursInt -GateRuns $runsInt
        Write-Log ('auto-parked PR #' + $prNum + ' (issue #' + $issueNum + '): ' + $hoursInt + 'h, ' + $runsInt + ' gate runs')
        $parkedThisTick++
      }
    } catch {
      Write-Log ('auto-park PR #' + $prNum + ': skipped (unexpected error: ' + (ConvertTo-SingleLine $_.Exception.Message 180) + ')')
    }
  }
}

function Normalize-ParityPendingStatus {
  param([AllowEmptyString()][string]$Status)
  $trimmed = ([string]$Status).Trim()
  if ($trimmed -match '(?i)^partial$') { return 'partial' }
  if ($trimmed -match '(?i)^not\s+started$') { return 'not started' }
  $bm = [regex]::Match($trimmed, '(?i)^blocked\s*(\([^)\r\n]+\))$')
  if ($bm.Success) { return ('blocked ' + $bm.Groups[1].Value.Trim()) }
  $nm = [regex]::Match($trimmed, '(?i)^n/a\s*(\([^)\r\n]+\))$')
  if ($nm.Success) { return ('n/a ' + $nm.Groups[1].Value.Trim()) }
  return $trimmed
}

function Get-ParityPendingEntriesFromPrBody {
  param(
    [AllowEmptyString()][string]$PrBody,
    [int]$PrNumber,
    [AllowEmptyString()][string]$MergeSha
  )
  $entries = New-Object Collections.Generic.List[object]
  if ([string]::IsNullOrWhiteSpace($PrBody)) { return @() }
  $allowedPattern = '(?i)^Parity:\s*(P\d+-\d+|W-\d+)\s*->\s*(partial|not started|blocked\s*\([^)\r\n]+\)|n/a\s*\([^)\r\n]+\))\s*$'
  $anyParityPattern = '(?i)^Parity:\s*(P\d+-\d+|W-\d+)\s*->\s*(.+?)\s*$'
  $notesPattern = '(?i)^Parity-Notes:\s*(.+?)\s*$'
  $mergedAtUtc = [DateTime]::UtcNow.ToString('o')
  $lastEntry = $null

  foreach ($rawLine in ($PrBody -split "`r?`n")) {
    $line = $rawLine.TrimEnd("`r")
    $anyMatch = [regex]::Match($line, $anyParityPattern)
    if ($anyMatch.Success) {
      $id = $anyMatch.Groups[1].Value.Trim().ToUpperInvariant()
      $rawStatus = $anyMatch.Groups[2].Value.Trim()
      if ($rawStatus -match '(?i)^(?:done|deferred)\b') {
        Write-Log ('auto-merge PR #' + $PrNumber + ': warning: rejecting Parity line for ' + $id + ' with disallowed status "' + (ConvertTo-SingleLine $rawStatus 80) + '"')
        $lastEntry = $null
        continue
      }
      $okMatch = [regex]::Match($line, $allowedPattern)
      if (-not $okMatch.Success) {
        Write-Log ('auto-merge PR #' + $PrNumber + ': warning: ignoring Parity line for ' + $id + ' with unsupported status "' + (ConvertTo-SingleLine $rawStatus 80) + '"')
        $lastEntry = $null
        continue
      }
      $normStatus = Normalize-ParityPendingStatus $okMatch.Groups[2].Value
      $entry = [ordered]@{
        pr = $PrNumber
        sha = ([string]$MergeSha).Trim()
        id = $id
        status = $normStatus
        notes = ''
        mergedAtUtc = $mergedAtUtc
      }
      $null = $entries.Add($entry)
      $lastEntry = $entry
      continue
    }

    $notesMatch = [regex]::Match($line, $notesPattern)
    if ($notesMatch.Success -and $null -ne $lastEntry) {
      $noteText = $notesMatch.Groups[1].Value.Trim()
      if (-not [string]::IsNullOrWhiteSpace($noteText)) {
        if ([string]::IsNullOrWhiteSpace([string]$lastEntry['notes'])) {
          $lastEntry['notes'] = $noteText
        } else {
          $lastEntry['notes'] = ([string]$lastEntry['notes']) + ' ' + $noteText
        }
      }
    }
  }

  return @($entries.ToArray())
}

function Add-ParityPendingEntries {
  param($Entries)
  $toAdd = @($Entries | Where-Object { $null -ne $_ })
  if ($toAdd.Count -eq 0) { return }
  $pendingPath = Join-Path $script:AutopilotDir 'parity-pending.json'
  $read = Read-JsonFileChecked $pendingPath
  if ($read.exists -and -not $read.ok) {
    Write-Log ('auto-merge: warning: unreadable parity-pending.json; cannot append entries: ' + (ConvertTo-SingleLine $read.error 160))
    return
  }
  $list = New-Object Collections.Generic.List[object]
  $seen = @{}
  if ($null -ne $read.data) {
    foreach ($existing in @($read.data | Where-Object { $null -ne $_ })) {
      $null = $list.Add($existing)
      $ePr = 0
      try { $ePr = [int](Get-JsonProp $existing 'pr') } catch { $ePr = 0 }
      $eId = ([string](Get-JsonProp $existing 'id')).Trim().ToUpperInvariant()
      if ($ePr -gt 0 -and -not [string]::IsNullOrWhiteSpace($eId)) {
        $seen[($ePr.ToString() + '|' + $eId)] = $true
      }
    }
  }
  foreach ($item in $toAdd) {
    $nPr = [int](Get-JsonProp $item 'pr')
    $nId = ([string](Get-JsonProp $item 'id')).Trim().ToUpperInvariant()
    $dedupeKey = $nPr.ToString() + '|' + $nId
    if ($nPr -gt 0 -and -not [string]::IsNullOrWhiteSpace($nId) -and $seen.ContainsKey($dedupeKey)) {
      continue
    }
    $seen[$dedupeKey] = $true
    $null = $list.Add($item)
  }
  Save-JsonAtomic -Path $pendingPath -Object ([object[]]$list.ToArray()) -Depth 6
}

function Remove-ParityPendingEntriesBySyncPr {
  param([int]$SyncPr)
  if ($SyncPr -le 0) { return }
  $pendingPath = Join-Path $script:AutopilotDir 'parity-pending.json'
  $read = Read-JsonFileChecked $pendingPath
  if (-not $read.exists -or $null -eq $read.data) { return }
  if (-not $read.ok) {
    Write-Log ('auto-merge: warning: unreadable parity-pending.json; cannot prune syncPr #' + $SyncPr + ': ' + (ConvertTo-SingleLine $read.error 160))
    return
  }
  $kept = New-Object Collections.Generic.List[object]
  $removed = 0
  foreach ($existing in @($read.data | Where-Object { $null -ne $_ })) {
    $sp = 0
    $rawSp = Get-JsonProp $existing 'syncPr'
    if ($null -ne $rawSp) {
      try { $sp = [int]$rawSp } catch { $sp = 0 }
    }
    if ($sp -eq $SyncPr) {
      $removed++
      continue
    }
    $null = $kept.Add($existing)
  }
  if ($removed -gt 0) {
    Save-JsonAtomic -Path $pendingPath -Object ([object[]]$kept.ToArray()) -Depth 6
    Write-Log ('auto-merge PR #' + $SyncPr + ': removed ' + $removed + ' synced entry(s) from parity-pending.json')
  }
}

function Invoke-AutoMerge {
  param(
    [switch]$DryRun,
    $Watchdog = $null
  )
  $whatIfVar = Get-Variable -Name 'WhatIfPreference' -ErrorAction SilentlyContinue
  $isDryRun = [bool]$DryRun
  if ($null -ne $whatIfVar -and [bool]$whatIfVar.Value) { $isDryRun = $true }

  if (-not $script:GhPath) {
    $ghCmd = Get-Command -Name 'gh' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $ghCmd) {
      Write-Log 'auto-merge: skipped (gh was not found on PATH)'
      return
    }
    $script:GhPath = $ghCmd.Source
  }

  $listRes = Invoke-Gh ('pr list -R ' + $Repo + ' --state open --limit 100 --json number,headRefName,headRefOid,title,body,labels,author,baseRefName,isCrossRepository,createdAt')
  if ($listRes.exitCode -ne 0) {
    Write-Log ('auto-merge: skipped (gh pr list failed: ' + (ConvertTo-SingleLine (Get-ErrorSummary $listRes) 200) + ')')
    return
  }
  if ([string]::IsNullOrWhiteSpace([string]$listRes.text)) { return }

  $openPrs = @()
  try {
    $parsedPrs = $listRes.text | ConvertFrom-Json
    if ($null -ne $parsedPrs) {
      $openPrs = @($parsedPrs | Where-Object { $null -ne $_ } | Sort-Object { [int](Get-JsonProp $_ 'number') })
    }
  } catch {
    Write-Log ('auto-merge: skipped (could not parse gh pr list JSON: ' + (ConvertTo-SingleLine $_.Exception.Message 200) + ')')
    return
  }

  $stalePrs = @()
  try {
    $stalePrs = @(Write-StalePrReport $openPrs)
  } catch {
    Write-Log ('stale-pr report error: ' + (ConvertTo-SingleLine $_.Exception.Message 200))
  }
  if ($AutoParkStale -eq 1 -and -not $isDryRun -and @($stalePrs).Count -gt 0) {
    try {
      Invoke-AutoParkStale -StalePrs $stalePrs -OpenPrs $openPrs -Watchdog $Watchdog
    } catch {
      Write-Log ('auto-park error: ' + (ConvertTo-SingleLine $_.Exception.Message 200))
    }
  }

  $mergedTodayLoaded = $false
  $mergedToday = $null

  foreach ($pr in $openPrs) {
    if (Test-Stop) {
      Write-Log 'auto-merge: STOP file present; stopping'
      break
    }

    $prNum = 0
    $rawNum = Get-JsonProp $pr 'number'
    if ($null -ne $rawNum) { $prNum = [int]$rawNum }
    $headRef = [string](Get-JsonProp $pr 'headRefName')
    if ($prNum -le 0 -or -not $headRef.StartsWith('nyx/', [StringComparison]::Ordinal)) { continue }

    try {
      $labels = @(Get-LabelNames (Get-JsonProp $pr 'labels'))
      if ($labels -contains 'audit-parked') {
        Write-Log ('auto-merge PR #' + $prNum + ': skipped (labelled audit-parked)')
        continue
      }
      # Only the repository owner's own same-repo PRs into main are in scope.
      $ownerLogin = ($Repo -split '/')[0]
      $authorLogin = [string](Get-JsonProp (Get-JsonProp $pr 'author') 'login')
      $isCross = [bool](Get-JsonProp $pr 'isCrossRepository')
      $baseRef = [string](Get-JsonProp $pr 'baseRefName')
      if ($isCross -or $authorLogin -ne $ownerLogin -or $baseRef -ne 'main') {
        Write-Log ('auto-merge PR #' + $prNum + ': skipped (not an owner same-repo PR into main)')
        continue
      }

      $headSha = ([string](Get-JsonProp $pr 'headRefOid')).Trim()
      if ([string]::IsNullOrWhiteSpace($headSha)) {
        Write-Log ('auto-merge PR #' + $prNum + ': skipped (missing headRefOid)')
        continue
      }
      $sha7 = $headSha
      if ($sha7.Length -gt 7) { $sha7 = $sha7.Substring(0, 7) }

      $isRebaselinePr = ($headRef -like 'nyx/rebaseline-v*')
      $isParitySyncPr = ($headRef -like 'nyx/parity-sync-*')

      # (a) Newest gate summary.json has verdict 'pass' and headSha equal to live headRefOid.
      # Parity-sync PRs edit only docs/parity.md and skip the gate-summary check.
      if (-not $isParitySyncPr) {
      $gateSummary = Get-LatestPrGateSummary -PrNumber $prNum
      if ($null -eq $gateSummary) {
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (no gate summary.json found)')
        continue
      }
      if ($null -eq $gateSummary.data) {
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (newest gate summary.json unreadable)')
        continue
      }
      $gateVerdict = ([string](Get-JsonProp $gateSummary.data 'verdict')).Trim().ToLowerInvariant()
      $gateSha = ([string](Get-JsonProp $gateSummary.data 'headSha')).Trim()
      if ($gateVerdict -ne 'pass') {
        $shownVerdict = $gateVerdict
        if (-not $shownVerdict) { $shownVerdict = 'empty' }
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (gate verdict is ' + $shownVerdict + ', need pass)')
        continue
      }
      if (-not $gateSha.Equals($headSha, [StringComparison]::OrdinalIgnoreCase)) {
        $gateSha7 = $gateSha
        if ($gateSha7.Length -gt 7) { $gateSha7 = $gateSha7.Substring(0, 7) }
        if (-not $gateSha7) { $gateSha7 = 'empty' }
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (gate headSha ' + $gateSha7 + ' does not match live head ' + $sha7 + ')')
        continue
      }
      }

      # (c) PR body contains a closing keyword for the issue number parsed from nyx/<n>-...
      # Parity re-baseline PRs (nyx/rebaseline-v*) and parity-sync PRs (nyx/parity-sync-*)
      # have no linked issue and skip the linked-issue checks.
      $prBody = [string](Get-JsonProp $pr 'body')
      $issueNum = 0
      $closingPattern = ''
      if (-not $isRebaselinePr -and -not $isParitySyncPr) {
      $branchMatch = [regex]::Match($headRef, '^nyx/(?:h-)?([0-9]+)-')
      if (-not $branchMatch.Success) {
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (branch ' + $headRef + ' does not match nyx/<issue>-...)')
        continue
      }
      $issueNum = [int]$branchMatch.Groups[1].Value
      if ($issueNum -le 0) {
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (invalid issue number in branch ' + $headRef + ')')
        continue
      }
      $closingPattern = '(?i)\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*(?:' + [regex]::Escape($Repo) + ')?#' + $issueNum + '\b'
      if ([string]::IsNullOrWhiteSpace($prBody) -or ($prBody -notmatch $closingPattern)) {
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (PR body missing closing keyword for #' + $issueNum + ')')
        continue
      }
      # The linked issue must be in the autopilot queue (label) and not parked (label or parked.json).
      $issueRes = Invoke-Gh ('issue view ' + $issueNum + ' -R ' + $Repo + ' --json labels,state')
      if ($issueRes.exitCode -ne 0) {
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (gh issue view #' + $issueNum + ' failed)')
        continue
      }
      $issueLabels = @()
      try { $issueLabels = @(Get-LabelNames (Get-JsonProp ($issueRes.text | ConvertFrom-Json) 'labels')) } catch { $issueLabels = @() }
      if ($issueLabels -notcontains $Label) {
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (issue #' + $issueNum + ' is not labelled ' + $Label + ')')
        continue
      }
      if ($issueLabels -contains 'parked') {
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (issue #' + $issueNum + ' is labelled parked)')
        continue
      }
      $parkedPath = Join-Path $script:AutopilotDir 'parked.json'
      $parkedHit = $false
      if (Test-Path -LiteralPath $parkedPath -PathType Leaf) {
        $parkedRead = Read-JsonFileChecked $parkedPath
        if ($parkedRead.ok -and $null -ne $parkedRead.data) {
          foreach ($entry in @($parkedRead.data)) {
            if ($null -eq $entry) { continue }
            $pi = 0; $pp = 0
            try { $pi = [int](Get-JsonProp $entry 'issue') } catch { }
            try { $pp = [int](Get-JsonProp $entry 'pr') } catch { }
            if (($pi -gt 0 -and $pi -eq $issueNum) -or ($pp -gt 0 -and $pp -eq $prNum)) {
              $entryStatus = ([string](Get-JsonProp $entry 'status')).Trim().ToLowerInvariant()
              $entryHeadSha = ([string](Get-JsonProp $entry 'headSha')).Trim()
              # A rework entry does not block: the gate pass on this exact head and nyx/audit success checked
              # below decide. Only a permanent park blocks the merge.
              if ($entryStatus -eq 'permanent') {
                $parkedHit = $true
              }
            }
          }
        }
      }
      if ($parkedHit) {
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (recorded in parked.json)')
        continue
      }
      }

      # (b) Combined commit status context 'nyx/audit' on that SHA is 'success'.
      $statusRes = Invoke-Gh ('api repos/' + $Repo + '/commits/' + $headSha + '/status')
      if ($statusRes.exitCode -ne 0 -or [string]::IsNullOrWhiteSpace([string]$statusRes.text)) {
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (gh api commit status failed: ' + (ConvertTo-SingleLine (Get-ErrorSummary $statusRes) 180) + ')')
        continue
      }
      $statusObj = $null
      try {
        $statusObj = $statusRes.text | ConvertFrom-Json
      } catch {
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (could not parse commit status JSON: ' + (ConvertTo-SingleLine $_.Exception.Message 160) + ')')
        continue
      }
      $statusesRaw = Get-JsonProp $statusObj 'statuses'
      $statuses = @()
      if ($null -ne $statusesRaw) {
        $statuses = @($statusesRaw | Where-Object { $null -ne $_ })
      }
      $auditState = ''
      foreach ($st in $statuses) {
        if ([string](Get-JsonProp $st 'context') -ceq 'nyx/audit') {
          $auditState = ([string](Get-JsonProp $st 'state')).Trim().ToLowerInvariant()
          break
        }
      }
      if ($auditState -ne 'success') {
        $shownAudit = $auditState
        if (-not $shownAudit) { $shownAudit = 'missing' }
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (nyx/audit status is ' + $shownAudit + ', need success)')
        continue
      }

      # (d) mergeable is MERGEABLE and mergeStateStatus is not DIRTY (plus files == @('docs/parity.md') for parity-sync).
      $viewFields = 'mergeable,mergeStateStatus'
      if ($isParitySyncPr) { $viewFields = 'mergeable,mergeStateStatus,files' }
      $viewRes = Invoke-Gh ('pr view ' + $prNum + ' -R ' + $Repo + ' --json ' + $viewFields)
      if ($viewRes.exitCode -ne 0 -or [string]::IsNullOrWhiteSpace([string]$viewRes.text)) {
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (gh pr view failed: ' + (ConvertTo-SingleLine (Get-ErrorSummary $viewRes) 180) + ')')
        continue
      }
      $viewObj = $null
      try {
        $viewObj = $viewRes.text | ConvertFrom-Json
      } catch {
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (could not parse gh pr view JSON: ' + (ConvertTo-SingleLine $_.Exception.Message 160) + ')')
        continue
      }
      $mergeable = ([string](Get-JsonProp $viewObj 'mergeable')).Trim().ToUpperInvariant()
      $mergeState = ([string](Get-JsonProp $viewObj 'mergeStateStatus')).Trim().ToUpperInvariant()
      if ($mergeable -ne 'MERGEABLE') {
        $shownMergeable = $mergeable
        if (-not $shownMergeable) { $shownMergeable = 'empty' }
        $shownState = $mergeState
        if (-not $shownState) { $shownState = 'empty' }
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (mergeable is ' + $shownMergeable + ', mergeStateStatus is ' + $shownState + ')')
        continue
      }
      if ($mergeState -eq 'DIRTY') {
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (mergeStateStatus is DIRTY)')
        continue
      }
      if ($isParitySyncPr) {
        $filesRaw = Get-JsonProp $viewObj 'files'
        $changedPaths = @()
        if ($null -ne $filesRaw) {
          $changedPaths = @($filesRaw | Where-Object { $null -ne $_ } | ForEach-Object { ([string](Get-JsonProp $_ 'path')).Replace('\', '/').Trim() } | Where-Object { $_ })
        }
        if ($changedPaths.Count -ne 1 -or $changedPaths[0] -cne 'docs/parity.md') {
          Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (parity-sync PR changed files must be exactly docs/parity.md; got: ' + ($changedPaths -join ', ') + ')')
          continue
        }
      }

      # (e) Today's merges are under the daily cap (150); parity-sync PRs are excluded from the daily cap.
      if (-not $isParitySyncPr) {
        if (-not $mergedTodayLoaded) {
          $mergedToday = Get-TodayMergedNyxPrCount
          $mergedTodayLoaded = $true
        }
        if ($null -eq $mergedToday) {
          Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (could not count today merged nyx/ PRs)')
          continue
        }
        if ($mergedToday -ge $script:AutoMergeDailyCap) {
          Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (daily merge cap reached: ' + $mergedToday + '/' + $script:AutoMergeDailyCap + ')')
          continue
        }
      }

      $prTitle = [regex]::Replace(([string](Get-JsonProp $pr 'title')), '[\r\n]+', ' ').Trim()
      if ([string]::IsNullOrWhiteSpace($prTitle)) { $prTitle = 'PR' }
      $subject = $prTitle + ' (#' + $prNum + ')'
      $cleanBody = Remove-AttributionLines $prBody
      $cleanBody = [regex]::Replace($cleanBody, '(?ms)^##\s+Coding agent use\b.*?(?=^##\s+|\z)', '', [Text.RegularExpressions.RegexOptions]::IgnoreCase)
      $cleanBody = [regex]::Replace($cleanBody, "`n{3,}", "`n`n").Trim()
      if ($issueNum -le 0) {
        if ([string]::IsNullOrWhiteSpace($cleanBody)) { $cleanBody = $prTitle }
      } elseif ([string]::IsNullOrWhiteSpace($cleanBody)) {
        $cleanBody = 'Closes #' + $issueNum
      } elseif ($cleanBody -notmatch $closingPattern) {
        $cleanBody = $cleanBody + "`n`nCloses #" + $issueNum
      }

      if ($isDryRun) {
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (dry-run; would merge issue #' + $issueNum + ')')
        continue
      }

      $bodyPath = Join-Path $script:AutopilotDir ('automerge-body-' + $prNum + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.md')
      $mergeRes = $null
      try {
        Write-Text $bodyPath ($cleanBody + "`n")
        $mergeArgs = 'pr merge ' + $prNum + ' -R ' + $Repo + ' --squash --match-head-commit ' + $headSha +
          ' --subject ' + (Quote-Win32Argument $subject) + ' --body-file ' + (Quote-Argument $bodyPath)
        $mergeRes = Invoke-Gh $mergeArgs
      } finally {
        Remove-Item -LiteralPath $bodyPath -Force -ErrorAction SilentlyContinue
      }

      if ($null -eq $mergeRes -or $mergeRes.exitCode -ne 0) {
        $errMsg = 'unknown error'
        if ($null -ne $mergeRes) { $errMsg = ConvertTo-SingleLine (Get-ErrorSummary $mergeRes) 200 }
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): skipped (gh pr merge failed: ' + $errMsg + ')')
        continue
      }

      if (-not $isParitySyncPr) {
        $mergedToday++
      }

      # Verify the merge commit message on main contains no agent attribution line.
      $mergeSha = ''
      for ($poll = 0; $poll -lt 2; $poll++) {
        $pullRes = Invoke-Gh ('api repos/' + $Repo + '/pulls/' + $prNum)
        if ($pullRes.exitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace([string]$pullRes.text)) {
          try {
            $pullObj = $pullRes.text | ConvertFrom-Json
            $mergeSha = ([string](Get-JsonProp $pullObj 'merge_commit_sha')).Trim()
          } catch { }
        }
        if (-not [string]::IsNullOrWhiteSpace($mergeSha)) { break }
        if ($poll -eq 0) { Start-Sleep -Seconds 2 }
      }
      $mergeSha7 = 'unknown'
      if (-not [string]::IsNullOrWhiteSpace($mergeSha)) {
        $mergeSha7 = $mergeSha
        if ($mergeSha7.Length -gt 7) { $mergeSha7 = $mergeSha7.Substring(0, 7) }
        $commitRes = Invoke-Gh ('api repos/' + $Repo + '/commits/' + $mergeSha)
        if ($commitRes.exitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace([string]$commitRes.text)) {
          try {
            $commitObj = $commitRes.text | ConvertFrom-Json
            $commitInner = Get-JsonProp $commitObj 'commit'
            $commitMsg = [string](Get-JsonProp $commitInner 'message')
            $badLine = ''
            foreach ($msgLine in ($commitMsg -split "`r?`n")) {
              if ($msgLine -match $script:AttributionLinePattern) {
                $badLine = $msgLine.Trim()
                break
              }
            }
            if (-not [string]::IsNullOrWhiteSpace($badLine)) {
              $alert = 'ALERT: auto-merge of PR #' + $prNum + ' produced merge commit ' + $mergeSha7 + ' on main with agent attribution line: ' + (ConvertTo-SingleLine $badLine 160)
              Write-Log $alert
              $null = Add-AuditLogComment $alert
            }
          } catch {
            Write-Log ('auto-merge PR #' + $prNum + ': warning: could not parse merge commit JSON for ' + $mergeSha7 + ': ' + (ConvertTo-SingleLine $_.Exception.Message 160))
          }
        } else {
          Write-Log ('auto-merge PR #' + $prNum + ': warning: could not fetch merge commit ' + $mergeSha7 + ' to verify message: ' + (ConvertTo-SingleLine (Get-ErrorSummary $commitRes) 160))
        }
      } else {
        Write-Log ('auto-merge PR #' + $prNum + ': warning: merge_commit_sha unavailable after merge; could not verify commit message on main')
      }

      if ($isParitySyncPr) {
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): merged (parity-sync, mergeCommit ' + $mergeSha7 + ')')
        try {
          Remove-ParityPendingEntriesBySyncPr -SyncPr $prNum
        } catch {
          Write-Log ('auto-merge PR #' + $prNum + ': warning: failed to prune parity-pending.json: ' + (ConvertTo-SingleLine $_.Exception.Message 180))
        }
      } else {
        Write-Log ('auto-merge PR #' + $prNum + ' (' + $sha7 + '): merged (issue #' + $issueNum + ', mergeCommit ' + $mergeSha7 + ', today ' + $mergedToday + '/' + $script:AutoMergeDailyCap + ')')
        try {
          $parityEntries = @(Get-ParityPendingEntriesFromPrBody -PrBody $prBody -PrNumber $prNum -MergeSha $mergeSha)
          if ($parityEntries.Count -gt 0) {
            Add-ParityPendingEntries -Entries $parityEntries
            Write-Log ('auto-merge PR #' + $prNum + ': recorded ' + $parityEntries.Count + ' parity pending entry(s)')
          }
        } catch {
          Write-Log ('auto-merge PR #' + $prNum + ': warning: failed to record parity pending entries: ' + (ConvertTo-SingleLine $_.Exception.Message 180))
        }
        try {
          $mergedParkedPath = Join-Path $script:AutopilotDir 'parked.json'
          if (Test-Path -LiteralPath $mergedParkedPath -PathType Leaf) {
            $mergedParkedRead = Read-JsonFileChecked $mergedParkedPath
            if ($mergedParkedRead.ok -and $null -ne $mergedParkedRead.data -and
                (($mergedParkedRead.data -is [Array]) -or ($mergedParkedRead.data -is [pscustomobject]))) {
              $keptParked = New-Object Collections.Generic.List[object]
              $removedParked = 0
              foreach ($mpEntry in @($mergedParkedRead.data)) {
                if ($null -eq $mpEntry) { continue }
                $mpi = 0; $mpp = 0
                try { $mpi = [int](Get-JsonProp $mpEntry 'issue') } catch { }
                try { $mpp = [int](Get-JsonProp $mpEntry 'pr') } catch { }
                if (($mpp -gt 0 -and $mpp -eq $prNum) -or ($issueNum -gt 0 -and $mpi -gt 0 -and $mpi -eq $issueNum)) {
                  $removedParked++
                  continue
                }
                $null = $keptParked.Add($mpEntry)
              }
              if ($removedParked -gt 0) {
                Save-JsonAtomic -Path $mergedParkedPath -Object ([object[]]$keptParked.ToArray()) -Depth 6
                Write-Log ('auto-merge PR #' + $prNum + ': removed ' + $removedParked + ' entry(s) from parked.json')
              }
            }
          }
        } catch {
          Write-Log ('auto-merge PR #' + $prNum + ': warning: failed to prune parked.json: ' + (ConvertTo-SingleLine $_.Exception.Message 180))
        }
      }

      # Close the linked issue with a comment if it is still open (re-baseline and parity-sync PRs have none).
      if ($issueNum -le 0) { continue }
      $issueViewRes = Invoke-Gh ('issue view ' + $issueNum + ' -R ' + $Repo + ' --json state')
      if ($issueViewRes.exitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace([string]$issueViewRes.text)) {
        try {
          $issueObj = $issueViewRes.text | ConvertFrom-Json
          $issueState = ([string](Get-JsonProp $issueObj 'state')).Trim().ToUpperInvariant()
          if ($issueState -eq 'OPEN') {
            $closeRes = Invoke-Gh ('issue close ' + $issueNum + ' -R ' + $Repo + ' --comment ' + (Quote-Argument ('Closed by #' + $prNum + '.')))
            if ($closeRes.exitCode -ne 0) {
              Write-Log ('auto-merge PR #' + $prNum + ': warning: failed to close linked issue #' + $issueNum + ': ' + (ConvertTo-SingleLine (Get-ErrorSummary $closeRes) 180))
            } else {
              Write-Log ('auto-merge PR #' + $prNum + ': closed linked issue #' + $issueNum)
            }
          }
        } catch {
          Write-Log ('auto-merge PR #' + $prNum + ': warning: could not parse issue #' + $issueNum + ' state: ' + (ConvertTo-SingleLine $_.Exception.Message 160))
        }
      } else {
        Write-Log ('auto-merge PR #' + $prNum + ': warning: could not check linked issue #' + $issueNum + ' state: ' + (ConvertTo-SingleLine (Get-ErrorSummary $issueViewRes) 180))
      }
    } catch {
      Write-Log ('auto-merge PR #' + $prNum + ': skipped (unexpected error: ' + (ConvertTo-SingleLine $_.Exception.Message 180) + ')')
    }
  }
}

function Get-CliStatePath { return (Join-Path $script:AutopilotDir 'cli-state.json') }

function Read-CliState {
  $state = [ordered]@{
    runDir = ''; wrapperPid = 0; wrapperStartUtc = ''; devinPid = 0; startedAtUtc = ''
    finalized = $true; endReason = ''; lastActivityUtc = ''; runs = 0; consecutiveFastExits = 0
    backoffUntilUtc = ''; desktopStopped = $false
  }
  if ($null -eq $script:AutopilotDir) { return $state }
  $data = Read-JsonFile (Get-CliStatePath)
  if (-not $data) { return $state }
  foreach ($key in @('runDir', 'wrapperStartUtc', 'startedAtUtc', 'endReason', 'lastActivityUtc', 'backoffUntilUtc')) {
    $val = Get-JsonProp $data $key
    if ($null -ne $val) { $state[$key] = [string]$val }
  }
  foreach ($key in @('wrapperPid', 'devinPid', 'runs', 'consecutiveFastExits')) {
    $val = Get-JsonProp $data $key
    if ($null -ne $val) { try { $state[$key] = [int]$val } catch { } }
  }
  foreach ($key in @('finalized', 'desktopStopped')) {
    $val = Get-JsonProp $data $key
    if ($null -ne $val) { $state[$key] = [bool]$val }
  }
  return $state
}

function Save-CliState {
  param($State)
  $path = Get-CliStatePath
  $tmp = $path + '.' + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.tmp'
  Write-Text $tmp ((ConvertTo-Json -InputObject $State -Depth 4) + "`n")
  if (Test-Path -LiteralPath $path -PathType Leaf) {
    [IO.File]::Replace($tmp, $path, [NullString]::Value)
  } else {
    [IO.File]::Move($tmp, $path)
  }
}

function Get-CliTrackedPids {
  try {
    $st = Read-CliState
    if ([bool]$st['finalized']) { return @() }
    $ids = @()
    if ([int]$st['wrapperPid'] -gt 0) { $ids += [int]$st['wrapperPid'] }
    if ([int]$st['devinPid'] -gt 0) { $ids += [int]$st['devinPid'] }
    return $ids
  } catch { return @() }
}

function Resolve-DevinCliPath {
  if (-not [string]::IsNullOrWhiteSpace($DevinCliPath)) {
    if (Test-Path -LiteralPath $DevinCliPath -PathType Leaf) { return $DevinCliPath }
    throw '-DevinCliPath does not exist'
  }
  $candidate = Join-Path $env:LOCALAPPDATA 'Programs\Devin\resources\app\extensions\windsurf\devin\bin\devin.exe'
  if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
  $cmd = Get-Command -Name 'devin' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd) { return $cmd.Source }
  throw 'Devin CLI (devin.exe) was not found.'
}

function Test-CliRunAlive {
  param($State)
  $wp = [int]$State['wrapperPid']
  if ($wp -le 0) { return $false }
  $proc = Get-Process -Id $wp -ErrorAction SilentlyContinue
  if ($null -eq $proc) { return $false }
  $expected = Parse-UtcTimestamp ([string]$State['wrapperStartUtc'])
  if ($null -ne $expected) {
    try {
      $actual = $proc.StartTime.ToUniversalTime()
      if ([Math]::Abs(($actual - $expected).TotalSeconds) -gt 5) { return $false }
    } catch { }
  }
  return $true
}

function Get-CliRunActivityUtc {
  param($State)
  $started = Parse-UtcTimestamp ([string]$State['startedAtUtc'])
  $newest = $started
  $runDir = [string]$State['runDir']
  if ($runDir -and (Test-Path -LiteralPath $runDir -PathType Container)) {
    foreach ($c in @(Get-ChildItem -LiteralPath $runDir -File -ErrorAction SilentlyContinue)) {
      if ($c.Name -in @('meta.json', 'prompt.md', 'wrapper.ps1')) { continue }
      if ($c.Length -le 0) { continue }
      $t = $c.LastWriteTimeUtc
      if ($null -eq $newest -or $t -gt $newest) { $newest = $t }
    }
  }
  if ($script:ProgressPath -and (Test-Path -LiteralPath $script:ProgressPath -PathType Leaf)) {
    try {
      $progItem = Get-Item -LiteralPath $script:ProgressPath -ErrorAction SilentlyContinue
      if ($null -ne $progItem -and ($null -eq $started -or $progItem.LastWriteTimeUtc -gt $started)) {
        if ($null -eq $newest -or $progItem.LastWriteTimeUtc -gt $newest) { $newest = $progItem.LastWriteTimeUtc }
      }
    } catch { }
  }
  # The agent works in a child 'devin.exe acp' process with its own log. NTFS updates an open
  # file's directory timestamp lazily, so read the timestamp of the last real agent-work log line instead.
  $dp = [int]$State['devinPid']
  if ($dp -gt 0 -and $env:APPDATA) {
    $logDir = Join-Path $env:APPDATA 'Devin\cli\logs'
    if (Test-Path -LiteralPath $logDir -PathType Container) {
      $treeIds = New-Object 'Collections.Generic.HashSet[int]'
      $null = $treeIds.Add($dp)
      try {
        $allProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
        $grew = $true
        while ($grew) {
          $grew = $false
          foreach ($cp in $allProcs) {
            if ($null -eq $cp -or $null -eq $cp.ProcessId -or $null -eq $cp.ParentProcessId) { continue }
            $cid = [int]$cp.ProcessId
            $ppid = [int]$cp.ParentProcessId
            if (-not $treeIds.Contains($ppid) -or $treeIds.Contains($cid)) { continue }
            if ($null -ne $started -and $cp.CreationDate) {
              try {
                $createdUtc = [Management.ManagementDateTimeConverter]::ToDateTime([string]$cp.CreationDate).ToUniversalTime()
                if ($createdUtc -lt $started.AddSeconds(-15)) { continue }
              } catch { }
            }
            if ($treeIds.Add($cid)) { $grew = $true }
          }
        }
      } catch { }
      foreach ($id in @($treeIds)) {
        foreach ($log in @(Get-ChildItem -LiteralPath $logDir -Filter ('devin_*_' + $id + '.log') -File -ErrorAction SilentlyContinue)) {
          $t = Get-LogTailTimestampUtc $log.FullName
          if ($null -ne $t -and ($null -eq $newest -or $t -gt $newest)) { $newest = $t }
        }
      }
    }
  }
  return $newest
}

function Get-CliTreeCpuMs {
  param($State)
  $cpuMs = [double]0
  $started = Parse-UtcTimestamp ([string]$State['startedAtUtc'])
  $treeIds = New-Object 'Collections.Generic.HashSet[int]'
  foreach ($k in @('wrapperPid', 'devinPid')) {
    $rootId = [int]$State[$k]
    if ($rootId -gt 0) { $null = $treeIds.Add($rootId) }
  }
  if ($treeIds.Count -eq 0) { return $cpuMs }
  try {
    $allProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    $grew = $true
    while ($grew) {
      $grew = $false
      foreach ($cp in $allProcs) {
        if ($null -eq $cp -or $null -eq $cp.ProcessId -or $null -eq $cp.ParentProcessId) { continue }
        $cid = [int]$cp.ProcessId
        $ppid = [int]$cp.ParentProcessId
        if (-not $treeIds.Contains($ppid) -or $treeIds.Contains($cid)) { continue }
        if ($null -ne $started -and $cp.CreationDate) {
          try {
            $createdUtc = [Management.ManagementDateTimeConverter]::ToDateTime([string]$cp.CreationDate).ToUniversalTime()
            if ($createdUtc -lt $started.AddSeconds(-15)) { continue }
          } catch { }
        }
        if ($treeIds.Add($cid)) { $grew = $true }
      }
    }
  } catch { }
  foreach ($id in @($treeIds)) {
    try {
      $p = Get-Process -Id $id -ErrorAction SilentlyContinue
      if ($null -ne $p) { $cpuMs += [double]$p.TotalProcessorTime.TotalMilliseconds }
    } catch { }
  }
  return $cpuMs
}

function Get-LogTailTimestampUtc {
  param([string]$Path)
  try {
    $fs = New-Object IO.FileStream($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
    try {
      $len = $fs.Length
      if ($len -le 0) { return $null }
      $take = [int][Math]::Min([long]65536, $len)
      $null = $fs.Seek($len - $take, [IO.SeekOrigin]::Begin)
      $buf = New-Object byte[] $take
      $read = $fs.Read($buf, 0, [int]$take)
      $text = [Text.Encoding]::UTF8.GetString($buf, 0, $read)
    } finally { $fs.Dispose() }
    # Ignore background 60s housekeeping (remote_config, analytics, skills scan, local_overflow, 0-node saves);
    # only model calls, tool executions, and persisted message nodes count as agent progress.
    $latest = $null
    foreach ($line in ($text -split "`r?`n")) {
      if ($line -notmatch '^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s') { continue }
      $tsText = $Matches[1]
      if ($line -notmatch 'GetChatMessage|RecordTrajectorySegmentEvents|^\S+Z\s+\w+\s+toolbox(?:::|_core::)tools::|message_forest|store_message_node|Permission decision for tool|Saved [1-9]\d* message nodes') { continue }
      $parsed = Parse-UtcTimestamp $tsText
      if ($null -ne $parsed -and ($null -eq $latest -or $parsed -gt $latest)) { $latest = $parsed }
    }
    return $latest
  } catch { return $null }
}

function Complete-CliRun {
  param($State, [string]$Reason)
  $runDir = [string]$State['runDir']
  $exitCode = ''
  $minutes = 0
  try {
    $started = Parse-UtcTimestamp ([string]$State['startedAtUtc'])
    if ($null -ne $started) { $minutes = [Math]::Round(([DateTime]::UtcNow - $started).TotalMinutes, 1) }
  } catch { $minutes = 0 }
  $tail = ''
  try {
    if ($runDir) {
      $ex = Read-JsonFile (Join-Path $runDir 'exit.json')
      if ($ex) { $exitCode = [string](Get-JsonProp $ex 'exitCode') }
      $outText = Read-TextShared (Join-Path $runDir 'stdout.log')
      if ($outText) {
        $m = [regex]::Matches($outText, '(?m)^RESULT:.*$')
        if ($m.Count -gt 0) { $tail = $m[$m.Count - 1].Value } else { $tail = $outText.Substring([Math]::Max(0, $outText.Length - 200)) }
      }
    }
    Write-Log ('devin cli run ended (' + $Reason + ', exit ' + $exitCode + ', ' + $minutes + ' min): ' + (ConvertTo-SingleLine (Protect-PublicText $tail) 200))
  } catch {
    try { Write-Log ('devin cli run ended (' + $Reason + ', ' + $minutes + ' min, finalize read error: ' + (ConvertTo-SingleLine $_.Exception.Message 160) + ')') } catch { }
  }
  $State['finalized'] = $true
  $State['endReason'] = $Reason
  if ($minutes -lt 3) {
    $State['consecutiveFastExits'] = [int]$State['consecutiveFastExits'] + 1
    if ([int]$State['consecutiveFastExits'] -ge 3) {
      $State['backoffUntilUtc'] = [DateTime]::UtcNow.AddMinutes(30).ToString('o')
      Write-Log ('devin cli: ' + $State['consecutiveFastExits'] + ' runs in a row ended within 3 minutes; backing off 30 minutes')
    }
  } else {
    $State['consecutiveFastExits'] = 0
  }
  $workDir = Join-Path $script:WorkRoot 'work'
  try {
    $allCliProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    $cloudIds = Get-CloudProcessTreeIds $allCliProcs
    $alivePids = New-Object 'Collections.Generic.HashSet[int]'
    $procByPid = @{}
    foreach ($cp in $allCliProcs) {
      if ($null -ne $cp -and $null -ne $cp.ProcessId) {
        $cpId = [int]$cp.ProcessId
        if ($cpId -gt 0) {
          $null = $alivePids.Add($cpId)
          $procByPid[$cpId] = $cp
        }
      }
    }
    $metaStartedUtc = $null
    if ($runDir) {
      $metaObj = Read-JsonFile (Join-Path $runDir 'meta.json')
      if ($metaObj) {
        $metaStartedUtc = Parse-UtcTimestamp ([string](Get-JsonProp $metaObj 'startedAtUtc'))
      }
    }
    $stateStartedUtc = Parse-UtcTimestamp ([string]$State['startedAtUtc'])
    $wrapperExpectedUtc = Parse-UtcTimestamp ([string]$State['wrapperStartUtc'])
    $devinExpectedUtc = if ($null -ne $metaStartedUtc) { $metaStartedUtc } else { $stateStartedUtc }
    $killedPids = New-Object 'Collections.Generic.HashSet[int]'
    foreach ($pidKey in @('wrapperPid', 'devinPid')) {
      $tp = 0
      if ($State.Contains($pidKey) -and $null -ne $State[$pidKey]) {
        try { $tp = [int]$State[$pidKey] } catch { $tp = 0 }
      }
      if ($tp -le 0 -or $tp -eq $PID -or (-not $procByPid.ContainsKey($tp)) -or $cloudIds.Contains($tp) -or $killedPids.Contains($tp)) {
        continue
      }
      $targetProc = $procByPid[$tp]
      $targetName = [string]$targetProc.Name
      $targetCmd = [string]$targetProc.CommandLine
      $actualCreatedUtc = $null
      if ($targetProc.CreationDate) {
        try {
          $actualCreatedUtc = [Management.ManagementDateTimeConverter]::ToDateTime([string]$targetProc.CreationDate).ToUniversalTime()
        } catch { $actualCreatedUtc = $null }
      }
      $identityMatches = $false
      if ($pidKey -eq 'wrapperPid') {
        $nameOk = ($targetName -match '^(?i)(powershell|pwsh)\.exe$')
        $cmdOk = ([string]::IsNullOrWhiteSpace($runDir) -or ($targetCmd.IndexOf($runDir, [StringComparison]::OrdinalIgnoreCase) -ge 0))
        $timeOk = ($null -eq $wrapperExpectedUtc -or ($null -ne $actualCreatedUtc -and [Math]::Abs(($actualCreatedUtc - $wrapperExpectedUtc).TotalSeconds) -le 15))
        $identityMatches = ($nameOk -and $cmdOk -and $timeOk)
      } else {
        $nameOk = ($targetName -match '^(?i)devin\.exe$')
        $cmdOk = ([string]::IsNullOrWhiteSpace($runDir) -or ($targetCmd.IndexOf($runDir, [StringComparison]::OrdinalIgnoreCase) -ge 0))
        $timeOk = ($null -eq $devinExpectedUtc -or ($null -ne $actualCreatedUtc -and ($actualCreatedUtc - $devinExpectedUtc).TotalSeconds -ge -15 -and $actualCreatedUtc -le [DateTime]::UtcNow.AddSeconds(15)))
        $identityMatches = ($nameOk -and $cmdOk -and $timeOk)
      }
      if ($identityMatches -and $killedPids.Add($tp)) {
        $null = Invoke-TaskkillTreeSafe $tp
      }
    }
    foreach ($leftover in $allCliProcs) {
      if ($null -eq $leftover -or $null -eq $leftover.ProcessId) { continue }
      $lpId = [int]$leftover.ProcessId
      if ($lpId -le 0 -or $lpId -eq $PID -or $cloudIds.Contains($lpId) -or $killedPids.Contains($lpId)) { continue }
      $cmd = [string]$leftover.CommandLine
      if ([string]::IsNullOrWhiteSpace($cmd)) { continue }
      if ($cmd -match $script:IdentifiedTaskPattern) { continue }
      $isWorkLeftover = ($cmd.IndexOf($workDir, [StringComparison]::OrdinalIgnoreCase) -ge 0)
      $isOrphanTempNode = $false
      if (-not $isWorkLeftover -and $leftover.Name -and ([string]$leftover.Name).Equals('node.exe', [StringComparison]::OrdinalIgnoreCase)) {
        $ppid = 0
        if ($null -ne $leftover.ParentProcessId) {
          try { $ppid = [int]$leftover.ParentProcessId } catch { $ppid = 0 }
        }
        $parentDead = ($ppid -le 0 -or (-not $alivePids.Contains($ppid)))
        if ($parentDead -and ($cmd -match '(?i)\\Temp\\tivano-')) {
          $isOrphanTempNode = $true
        }
      }
      if ($isWorkLeftover -or $isOrphanTempNode) {
        $null = $killedPids.Add($lpId)
        $null = Invoke-TaskkillTreeSafe $lpId
      }
    }
  } catch { }
}

function ConvertTo-PsLiteral {
  param([AllowEmptyString()][string]$Value)
  return ("'" + ([string]$Value).Replace("'", "''") + "'")
}

function Start-CliRun {
  param($State)
  $cli = Resolve-DevinCliPath
  $mission = $CliMissionPath
  if ([string]::IsNullOrWhiteSpace($mission)) { $mission = Join-Path $PSScriptRoot 'devin-cli-mission.md' }
  if (-not (Test-Path -LiteralPath $mission -PathType Leaf)) { throw 'devin-cli-mission.md is missing next to this script.' }
  $runsRoot = Join-Path $script:AutopilotDir 'cli-runs'
  $stamp = [DateTime]::Now.ToString('yyyyMMddTHHmmss')
  $runDir = Join-Path $runsRoot $stamp
  [IO.Directory]::CreateDirectory($runDir) | Out-Null
  $promptPath = Join-Path $runDir 'prompt.md'
  $header = '# Devin lane run ' + $stamp + "`n`n" +
    'You are the Devin lane on a Windows test machine, running headless with no human present. ' +
    'This is one bounded run (at most ' + $CliMaxRunMinutes + ' minutes): do one unit of work as the mission below describes, then end.' + "`n`n"
  Write-Text $promptPath ($header + (Read-Text $mission))
  $exportPath = Join-Path $runDir 'export.json'
  $lines = New-Object Collections.Generic.List[string]
  $null = $lines.Add('$ErrorActionPreference = ' + (ConvertTo-PsLiteral 'Continue'))
  $null = $lines.Add('$env:GIT_TERMINAL_PROMPT = ' + (ConvertTo-PsLiteral '0') + '; $env:GH_PROMPT_DISABLED = ' + (ConvertTo-PsLiteral '1') + '; $env:GIT_EDITOR = ' + (ConvertTo-PsLiteral 'true') + '; $env:CI = ' + (ConvertTo-PsLiteral '1') + '; $env:npm_config_yes = ' + (ConvertTo-PsLiteral 'true'))
  $null = $lines.Add('$runDir = ' + (ConvertTo-PsLiteral $runDir))
  $null = $lines.Add('$argsList = @(' + ((@('-p', '--prompt-file', ('"' + $promptPath + '"'), '--permission-mode', 'dangerous', '--respect-workspace-trust', 'false', '--model', $DevinModel, '--export', ('"' + $exportPath + '"')) | ForEach-Object { ConvertTo-PsLiteral $_ }) -join ', ') + ')')
  $null = $lines.Add('$p = Start-Process -FilePath ' + (ConvertTo-PsLiteral $cli) + ' -ArgumentList $argsList -WorkingDirectory ' + (ConvertTo-PsLiteral $script:WorkspacePath) + ' -RedirectStandardOutput (Join-Path $runDir ' + (ConvertTo-PsLiteral 'stdout.log') + ') -RedirectStandardError (Join-Path $runDir ' + (ConvertTo-PsLiteral 'stderr.log') + ') -WindowStyle Hidden -PassThru')
  $null = $lines.Add('$null = $p.Handle')
  $null = $lines.Add('[IO.File]::WriteAllText((Join-Path $runDir ' + (ConvertTo-PsLiteral 'meta.json') + '), (ConvertTo-Json @{ devinPid = $p.Id; startedAtUtc = [DateTime]::UtcNow.ToString(' + (ConvertTo-PsLiteral 'o') + ') }))')
  $null = $lines.Add('$p.WaitForExit()')
  $null = $lines.Add('[IO.File]::WriteAllText((Join-Path $runDir ' + (ConvertTo-PsLiteral 'exit.json') + '), (ConvertTo-Json @{ exitCode = $p.ExitCode; endedAtUtc = [DateTime]::UtcNow.ToString(' + (ConvertTo-PsLiteral 'o') + ') }))')
  $null = $lines.Add('try { Start-ScheduledTask -TaskPath ' + (ConvertTo-PsLiteral '\TivanoDevLoop\') + ' -TaskName ' + (ConvertTo-PsLiteral 'autopilot') + ' -ErrorAction SilentlyContinue } catch { }')
  $wrapperPath = Join-Path $runDir 'wrapper.ps1'
  Write-Text $wrapperPath (($lines.ToArray() -join "`r`n") + "`r`n")
  $proc = Start-Process -FilePath $script:PowerShellExe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ('"' + $wrapperPath + '"')) -WorkingDirectory $script:WorkspacePath -WindowStyle Hidden -PassThru
  $State['runDir'] = $runDir
  $State['wrapperPid'] = [int]$proc.Id
  $wStart = [DateTime]::UtcNow
  try { $wStart = $proc.StartTime.ToUniversalTime() } catch { }
  $State['wrapperStartUtc'] = $wStart.ToString('o')
  $State['devinPid'] = 0
  $State['startedAtUtc'] = [DateTime]::UtcNow.ToString('o')
  $State['lastActivityUtc'] = $State['startedAtUtc']
  $State['finalized'] = $false
  $State['endReason'] = ''
  $State['runs'] = [int]$State['runs'] + 1
  Write-Log ('devin cli run started: ' + $stamp + ' model=' + $DevinModel + ' wrapperPid=' + $proc.Id)
}

function Invoke-CliTick {
  $state = Read-CliState
  if (-not [bool]$state['desktopStopped']) {
    try { $null = Stop-DevinDesktop } catch { Write-Log ('devin cli: could not stop Devin Desktop: ' + (ConvertTo-SingleLine $_.Exception.Message 160)) }
    $state['desktopStopped'] = $true
    Save-CliState $state
  }
  $nowUtc = [DateTime]::UtcNow
  if (-not [bool]$state['finalized']) {
    if ([int]$state['devinPid'] -le 0 -and $state['runDir']) {
      $meta = Read-JsonFile (Join-Path ([string]$state['runDir']) 'meta.json')
      if ($meta) { try { $state['devinPid'] = [int](Get-JsonProp $meta 'devinPid') } catch { } }
    }
    if (Test-CliRunAlive $state) {
      $activity = Get-CliRunActivityUtc $state
      if ($null -ne $activity) { $state['lastActivityUtc'] = $activity.ToString('o') }
      $started = Parse-UtcTimestamp ([string]$state['startedAtUtc'])
      $ageMin = 0
      if ($null -ne $started) { $ageMin = ($nowUtc - $started).TotalMinutes }
      $idleMin = 0
      if ($null -ne $activity) { $idleMin = ($nowUtc - $activity).TotalMinutes }
      $busyProcs = @(Get-BusyAutopilotProcesses)
      $hasIdentifiedTask = @($busyProcs | Where-Object { [string]$_.CommandLine -match $script:IdentifiedTaskPattern }).Count -gt 0
      $postStartWork = ($null -ne $activity -and $null -ne $started -and ($activity - $started).TotalSeconds -gt 15)
      $reason = ''
      if ($ageMin -ge ($CliMaxRunMinutes + 60)) {
        $reason = 'timeout'
      } elseif ($ageMin -ge $CliMaxRunMinutes) {
        if ($hasIdentifiedTask) {
          Write-Log ('devin cli: run age ' + [Math]::Round($ageMin, 1) + ' min >= ' + $CliMaxRunMinutes + ' min, but an identified gate/package task is active; deferring timeout')
        } else {
          $reason = 'timeout'
        }
      } elseif ($ageMin -ge 8 -and (-not $postStartWork) -and $busyProcs.Count -eq 0 -and (Get-CliTreeCpuMs $state) -lt 5000.0) {
        $reason = 'cold-start-idle'
      } elseif ($idleMin -ge $IdleMinutes -and $busyProcs.Count -eq 0) {
        $reason = 'idle'
      }
      if (-not $reason) {
        Save-CliState $state
        return
      }
      $cloudIds = Get-CloudProcessTreeIds
      $killWrapperPid = [int]$state['wrapperPid']
      if ($killWrapperPid -gt 0 -and (-not $cloudIds.Contains($killWrapperPid))) {
        $null = Invoke-TaskkillTreeSafe $killWrapperPid
      }
      Start-Sleep -Seconds 2
      Complete-CliRun -State $state -Reason $reason
    } else {
      Complete-CliRun -State $state -Reason 'exited'
    }
    Save-CliState $state
  }
  if (Test-Stop) { return }
  $backoff = Parse-UtcTimestamp ([string]$state['backoffUntilUtc'])
  if ($null -ne $backoff -and $backoff -gt $nowUtc) { return }
  $merged = Get-TodayMergedNyxPrCount
  if ($null -ne $merged -and $merged -ge $script:AutoMergeDailyCap) {
    Write-Log ('devin cli: daily merge cap reached (' + $merged + '); not starting a run')
    return
  }
  Start-CliRun -State $state
  Save-CliState $state
}

function Get-CloudStatePath { return (Join-Path $script:AutopilotDir 'cloud-state.json') }

function Read-CloudState {
  $state = [ordered]@{
    runs = @()
  }
  if ($null -eq $script:AutopilotDir) { return $state }
  $data = Read-JsonFile (Get-CloudStatePath)
  if (-not $data) { return $state }
  $rawRuns = Get-JsonProp $data 'runs'
  if ($null -eq $rawRuns) { return $state }
  $list = New-Object Collections.Generic.List[object]
  foreach ($item in @($rawRuns)) {
    if ($null -eq $item) { continue }
    $issVal = 0
    $rawIss = Get-JsonProp $item 'issue'
    if ($null -ne $rawIss) { try { $issVal = [int]$rawIss } catch { $issVal = 0 } }
    $pidVal = 0
    $rawPid = Get-JsonProp $item 'pid'
    if ($null -ne $rawPid) { try { $pidVal = [int]$rawPid } catch { $pidVal = 0 } }
    $prVal = 0
    $rawPr = Get-JsonProp $item 'prNumber'
    if ($null -ne $rawPr) { try { $prVal = [int]$rawPr } catch { $prVal = 0 } }
    $exitVal = $null
    $rawExit = Get-JsonProp $item 'exitCode'
    if ($null -ne $rawExit -and -not [string]::IsNullOrWhiteSpace([string]$rawExit)) {
      try { $exitVal = [int]$rawExit } catch { $exitVal = $null }
    }
    $null = $list.Add([ordered]@{
      issue = $issVal
      branch = [string](Get-JsonProp $item 'branch')
      runDir = [string](Get-JsonProp $item 'runDir')
      pid = $pidVal
      startedUtc = [string](Get-JsonProp $item 'startedUtc')
      endedUtc = [string](Get-JsonProp $item 'endedUtc')
      exitCode = $exitVal
      result = [string](Get-JsonProp $item 'result')
      prNumber = $prVal
    })
  }
  $state['runs'] = [object[]]$list.ToArray()
  return $state
}

function Save-CloudState {
  param($State)
  $path = Get-CloudStatePath
  Save-JsonAtomic -Path $path -Object $State -Depth 6
}

function Get-CloudWrapperMetaPath {
  param([AllowEmptyString()][string]$RunDir)
  if ([string]::IsNullOrWhiteSpace($RunDir)) { return '' }
  return (Join-Path $RunDir 'wrapper-meta.json')
}

function Get-CloudTrackedPids {
  try {
    $st = Read-CloudState
    $ids = New-Object Collections.Generic.List[int]
    foreach ($run in @($st['runs'])) {
      if ($null -eq $run) { continue }
      $ended = ([string]$run['endedUtc']).Trim()
      $dp = 0
      try { $dp = [int]$run['pid'] } catch { $dp = 0 }
      $isActive = [string]::IsNullOrWhiteSpace($ended)
      if (-not $isActive -and $dp -gt 0) {
        if (Test-CloudRunAlive $run) { $isActive = $true }
      }
      if (-not $isActive) { continue }
      if ($dp -gt 0) { $null = $ids.Add($dp) }
      $runDir = [string]$run['runDir']
      if (-not [string]::IsNullOrWhiteSpace($runDir)) {
        $meta = Read-JsonFile (Join-Path $runDir 'meta.json')
        if ($null -ne $meta) {
          $mp = 0
          try { $mp = [int](Get-JsonProp $meta 'devinPid') } catch { $mp = 0 }
          if ($mp -gt 0 -and (-not $ids.Contains($mp))) { $null = $ids.Add($mp) }
        }
        $wmeta = Read-JsonFile (Get-CloudWrapperMetaPath $runDir)
        if ($null -ne $wmeta) {
          $wp = 0
          try { $wp = [int](Get-JsonProp $wmeta 'wrapperPid') } catch { $wp = 0 }
          if ($wp -gt 0 -and (-not $ids.Contains($wp))) { $null = $ids.Add($wp) }
        }
      }
    }
    return [int[]]$ids.ToArray()
  } catch { return @() }
}

function Get-CloudProcessTreeIds {
  param($AllProcs = $null)
  $treeIds = New-Object 'Collections.Generic.HashSet[int]'
  $roots = @(Get-CloudTrackedPids)
  if ($roots.Count -eq 0) { return ,$treeIds }
  if ($null -eq $AllProcs) {
    $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  } else {
    $all = @($AllProcs)
  }
  $parentByPid = @{}
  foreach ($p in $all) {
    if ($null -eq $p -or $null -eq $p.ProcessId) { continue }
    $id = [int]$p.ProcessId
    if ($id -gt 0) {
      $ppid = 0
      if ($null -ne $p.ParentProcessId) { $ppid = [int]$p.ParentProcessId }
      $parentByPid[$id] = $ppid
    }
  }
  foreach ($r in $roots) {
    $rid = [int]$r
    if ($rid -gt 0) { $null = $treeIds.Add($rid) }
  }
  $grew = $true
  while ($grew) {
    $grew = $false
    foreach ($k in @($parentByPid.Keys)) {
      $kid = [int]$k
      if (-not $treeIds.Contains($kid) -and $treeIds.Contains([int]$parentByPid[$kid])) {
        $null = $treeIds.Add($kid)
        $grew = $true
      }
    }
  }
  return ,$treeIds
}

function Get-CloudClaimsDir {
  $hLane = $HydrogenLaneRoot
  if ([string]::IsNullOrWhiteSpace($hLane)) { $hLane = Join-Path $script:WorkRoot 'hydrogen' }
  return (Join-Path $hLane 'claims')
}

function Get-CloudClaimLockPath {
  param([int]$IssueNumber)
  return (Join-Path (Get-CloudClaimsDir) ('issue-' + $IssueNumber + '.lock'))
}

function Read-CloudClaimLock {
  param(
    [string]$Path = '',
    [int]$IssueNumber = 0
  )
  $lockPath = $Path
  if ([string]::IsNullOrWhiteSpace($lockPath)) {
    if ($IssueNumber -le 0) { return $null }
    $lockPath = Get-CloudClaimLockPath -IssueNumber $IssueNumber
  }
  if (-not (Test-Path -LiteralPath $lockPath -PathType Leaf)) { return $null }
  $text = $null
  for ($attempt = 1; $attempt -le 4; $attempt++) {
    try {
      $text = [IO.File]::ReadAllText($lockPath, [Text.Encoding]::UTF8)
      break
    } catch [IO.FileNotFoundException] {
      return $null
    } catch [IO.DirectoryNotFoundException] {
      return $null
    } catch [IO.IOException] {
      if ($attempt -lt 4) { Start-Sleep -Milliseconds 50 }
    }
  }
  if ([string]::IsNullOrWhiteSpace($text)) {
    return [pscustomobject]@{
      path = $lockPath
      valid = $false
      laneId = ''
      issue = $IssueNumber
      pr = 0
      claimedAtUtc = ''
      lastActiveUtc = ''
      workerPid = 0
    }
  }
  try {
    $obj = $text.TrimStart([char]0xFEFF) | ConvertFrom-Json
    $laneVal = ([string](Get-JsonProp $obj 'laneId')).Trim()
    $issVal = 0
    $rawIss = Get-JsonProp $obj 'issue'
    if ($null -ne $rawIss) { try { $issVal = [int]$rawIss } catch { $issVal = 0 } }
    $prVal = 0
    $rawPr = Get-JsonProp $obj 'pr'
    if ($null -ne $rawPr) { try { $prVal = [int]$rawPr } catch { $prVal = 0 } }
    $wpidVal = 0
    $rawWpid = Get-JsonProp $obj 'workerPid'
    if ($null -ne $rawWpid) { try { $wpidVal = [int]$rawWpid } catch { $wpidVal = 0 } }
    return [pscustomobject]@{
      path = $lockPath
      valid = (-not [string]::IsNullOrWhiteSpace($laneVal))
      laneId = $laneVal
      issue = $issVal
      pr = $prVal
      claimedAtUtc = ([string](Get-JsonProp $obj 'claimedAtUtc')).Trim()
      lastActiveUtc = ([string](Get-JsonProp $obj 'lastActiveUtc')).Trim()
      workerPid = $wpidVal
    }
  } catch {
    return [pscustomobject]@{
      path = $lockPath
      valid = $false
      laneId = ''
      issue = $IssueNumber
      pr = 0
      claimedAtUtc = ''
      lastActiveUtc = ''
      workerPid = 0
    }
  }
}

function Remove-CloudClaimLockIfUnchanged {
  param(
    [string]$Path,
    [string]$ExpectedLaneId,
    [string]$ExpectedClaimedAt,
    [string]$ExpectedLastActive
  )
  $cur = Read-CloudClaimLock -Path $Path
  if ($null -eq $cur) { return $false }
  if ([bool]$cur.valid) {
    if (-not $cur.laneId.Equals($ExpectedLaneId, [StringComparison]::OrdinalIgnoreCase)) { return $false }
    if ($cur.claimedAtUtc -ne $ExpectedClaimedAt -or $cur.lastActiveUtc -ne $ExpectedLastActive) { return $false }
  }
  try {
    [IO.File]::Delete($Path)
    return $true
  } catch {
    return $false
  }
}

function Test-CloudClaimLockLive {
  # Mirrors Start-HydrogenWorker.ps1 Sweep-ClaimLocks stale rules (4h threshold, open non-parked PR
  # and live owner-lane process protection) and sweeps stale locks so a fresh claim can succeed.
  param(
    [int]$IssueNumber,
    $OpenPrs = @()
  )
  if ($IssueNumber -le 0) { return $false }
  $lockPath = Get-CloudClaimLockPath -IssueNumber $IssueNumber
  if (-not (Test-Path -LiteralPath $lockPath -PathType Leaf)) { return $false }
  $fileInfo = Get-Item -LiteralPath $lockPath -ErrorAction SilentlyContinue
  if ($null -eq $fileInfo) { return $false }
  $lock = Read-CloudClaimLock -Path $lockPath -IssueNumber $IssueNumber
  if ($null -eq $lock) { return $false }

  $nowUtc = [DateTime]::UtcNow
  if (-not [bool]$lock.valid) {
    $corruptAgeHours = ($nowUtc - $fileInfo.LastWriteTimeUtc).TotalHours
    if ($corruptAgeHours -le 4.0) { return $true }
    try {
      [IO.File]::Delete($lockPath)
      Write-Log ('cloud lane: swept corrupt claim lock ' + $fileInfo.Name + ' (age ' + [Math]::Round($corruptAgeHours, 1) + 'h)')
    } catch { return $true }
    return $false
  }

  $lastActiveDt = Parse-UtcTimestamp $lock.lastActiveUtc
  if ($null -eq $lastActiveDt) { $lastActiveDt = Parse-UtcTimestamp $lock.claimedAtUtc }
  if ($null -eq $lastActiveDt) { $lastActiveDt = $fileInfo.LastWriteTimeUtc }
  $ageHours = ($nowUtc - $lastActiveDt).TotalHours
  if ($ageHours -le 4.0) { return $true }

  $issueBranchPattern = '^nyx/(?:h-)?' + $IssueNumber + '-'
  foreach ($pr in @($OpenPrs)) {
    if ($null -eq $pr) { continue }
    $prNum = 0
    try { $prNum = [int](Get-JsonProp $pr 'number') } catch { $prNum = 0 }
    $headRef = [string](Get-JsonProp $pr 'headRefName')
    $prLabels = @(Get-LabelNames (Get-JsonProp $pr 'labels'))
    $isParked = ($prLabels -contains 'parked' -or $prLabels -contains 'audit-parked')
    if ($isParked) { continue }
    if (($lock.pr -gt 0 -and $prNum -eq $lock.pr) -or ($headRef -match $issueBranchPattern)) {
      return $true
    }
  }

  $ownerLane = [string]$lock.laneId
  if ($ownerLane.Equals('cloud', [StringComparison]::OrdinalIgnoreCase)) {
    if ($lock.workerPid -gt 0) {
      $cProc = Get-Process -Id $lock.workerPid -ErrorAction SilentlyContinue
      if ($null -ne $cProc) {
        $cExited = $false
        try { $cExited = [bool]$cProc.HasExited } catch { $cExited = $false }
        if (-not $cExited -and ([string]$cProc.ProcessName -ieq 'devin')) { return $true }
      }
    }
  } elseif ($ownerLane -match '^[a-z0-9][a-z0-9_-]{0,15}$') {
    $hLane = $HydrogenLaneRoot
    if ([string]::IsNullOrWhiteSpace($hLane)) { $hLane = Join-Path $script:WorkRoot 'hydrogen' }
    $ownerWorkerPath = Join-Path (Join-Path (Join-Path (Join-Path $hLane 'lanes') $ownerLane) 'state') 'worker.json'
    if (Test-Path -LiteralPath $ownerWorkerPath -PathType Leaf) {
      $wData = Read-JsonFile $ownerWorkerPath
      $sess = Get-JsonProp $wData 'activeSession'
      if ($null -ne $sess -and (-not [bool](Get-JsonProp $sess 'finalized'))) {
        $sessIssue = 0
        try { $sessIssue = [int](Get-JsonProp $sess 'issue') } catch { $sessIssue = 0 }
        $sessPr = 0
        try { $sessPr = [int](Get-JsonProp $sess 'pr') } catch { $sessPr = 0 }
        if (($sessIssue -eq $IssueNumber) -or ($lock.pr -gt 0 -and $sessPr -eq $lock.pr)) {
          $sessPid = 0
          try { $sessPid = [int](Get-JsonProp $sess 'pid') } catch { $sessPid = 0 }
          if ($sessPid -gt 0) {
            $hProc = Get-Process -Id $sessPid -ErrorAction SilentlyContinue
            if ($null -ne $hProc) {
              $hExited = $false
              try { $hExited = [bool]$hProc.HasExited } catch { $hExited = $false }
              if (-not $hExited) {
                $expDt = Parse-UtcTimestamp ([string](Get-JsonProp $sess 'processStartUtc'))
                if ($null -ne $expDt) {
                  try {
                    if ([Math]::Abs(($hProc.StartTime.ToUniversalTime() - $expDt).TotalSeconds) -le 5.0) { return $true }
                  } catch {
                    if ([string]$hProc.ProcessName -match '(?i)^agy') { return $true }
                  }
                } elseif ([string]$hProc.ProcessName -match '(?i)^agy') {
                  return $true
                }
              }
            }
          }
        }
      }
    }
  }

  if (Remove-CloudClaimLockIfUnchanged -Path $lockPath -ExpectedLaneId $ownerLane -ExpectedClaimedAt $lock.claimedAtUtc -ExpectedLastActive $lock.lastActiveUtc) {
    Write-Log ('cloud lane: swept stale claim lock for issue #' + $IssueNumber + ' (owner ' + $ownerLane + ', lastActive ' + [Math]::Round($ageHours, 1) + 'h ago)')
    return $false
  }
  return $true
}

function Try-AcquireCloudClaimLock {
  param(
    [int]$IssueNumber,
    [int]$WorkerPid = 0
  )
  if ($IssueNumber -le 0) { return $false }
  $claimsDir = Get-CloudClaimsDir
  [IO.Directory]::CreateDirectory($claimsDir) | Out-Null
  $lockPath = Get-CloudClaimLockPath -IssueNumber $IssueNumber
  $nowIso = [DateTime]::UtcNow.ToString('o')
  $wp = $WorkerPid
  if ($wp -le 0) { $wp = [int]$PID }
  $payload = [ordered]@{
    laneId = 'cloud'
    issue = [int]$IssueNumber
    pr = 0
    claimedAtUtc = $nowIso
    lastActiveUtc = $nowIso
    workerPid = [int]$wp
  }
  $jsonText = (ConvertTo-Json -InputObject $payload -Depth 4) + "`n"
  $bytes = (New-Object Text.UTF8Encoding($false)).GetBytes($jsonText)
  $fs = $null
  $created = $false
  try {
    $fs = [IO.File]::Open($lockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    $created = $true
    $fs.Write($bytes, 0, $bytes.Length)
    $fs.Flush()
    return $true
  } catch [IO.IOException] {
    if ($created) {
      if ($null -ne $fs) {
        try { $fs.Dispose() } catch { }
        $fs = $null
      }
      try { [IO.File]::Delete($lockPath) } catch { }
    }
    return $false
  } finally {
    if ($null -ne $fs) {
      try { $fs.Dispose() } catch { }
    }
  }
}

function Update-CloudClaimLock {
  param(
    [int]$IssueNumber,
    [int]$WorkerPid = 0,
    [int]$PrNumber = 0
  )
  if ($IssueNumber -le 0) { return $false }
  $claimsDir = Get-CloudClaimsDir
  [IO.Directory]::CreateDirectory($claimsDir) | Out-Null
  $lockPath = Get-CloudClaimLockPath -IssueNumber $IssueNumber
  $existing = Read-CloudClaimLock -Path $lockPath -IssueNumber $IssueNumber
  if ($null -ne $existing -and [bool]$existing.valid -and (-not $existing.laneId.Equals('cloud', [StringComparison]::OrdinalIgnoreCase))) {
    return $false
  }
  $nowIso = [DateTime]::UtcNow.ToString('o')
  $claimedAt = $nowIso
  $resolvedPr = 0
  $resolvedPid = 0
  if ($null -ne $existing -and [bool]$existing.valid) {
    if (-not [string]::IsNullOrWhiteSpace($existing.claimedAtUtc)) { $claimedAt = $existing.claimedAtUtc }
    $resolvedPr = [int]$existing.pr
    $resolvedPid = [int]$existing.workerPid
  }
  if ($PrNumber -gt 0) { $resolvedPr = $PrNumber }
  if ($WorkerPid -gt 0) { $resolvedPid = $WorkerPid }
  $payload = [ordered]@{
    laneId = 'cloud'
    issue = [int]$IssueNumber
    pr = [int]$resolvedPr
    claimedAtUtc = $claimedAt
    lastActiveUtc = $nowIso
    workerPid = [int]$resolvedPid
  }
  try {
    Save-JsonAtomic -Path $lockPath -Object $payload -Depth 4
    return $true
  } catch {
    Write-Log ('cloud lane: failed to update claim lock for issue #' + $IssueNumber + ': ' + (ConvertTo-SingleLine $_.Exception.Message 160))
    return $false
  }
}

function Remove-CloudClaimLock {
  param([int]$IssueNumber)
  if ($IssueNumber -le 0) { return }
  $lockPath = Get-CloudClaimLockPath -IssueNumber $IssueNumber
  if (-not (Test-Path -LiteralPath $lockPath -PathType Leaf)) { return }
  $existing = Read-CloudClaimLock -Path $lockPath -IssueNumber $IssueNumber
  if ($null -ne $existing -and [bool]$existing.valid -and (-not $existing.laneId.Equals('cloud', [StringComparison]::OrdinalIgnoreCase))) {
    return
  }
  try { [IO.File]::Delete($lockPath) } catch { }
}

function ConvertTo-CloudBranchSlug {
  param([AllowEmptyString()][string]$Title)
  $s = ([string]$Title).ToLowerInvariant()
  $s = [regex]::Replace($s, '[^a-z0-9]+', '-')
  $s = $s.Trim('-')
  if ($s.Length -gt 40) { $s = $s.Substring(0, 40).TrimEnd('-') }
  if ([string]::IsNullOrWhiteSpace($s)) { $s = 'work' }
  return $s
}

function Get-CurrentWeekStartLocal {
  $today = [DateTime]::Today
  $daysSinceMonday = (([int]$today.DayOfWeek) + 6) % 7
  return $today.AddDays(-$daysSinceMonday)
}

function Test-CloudWrapperAlive {
  param($Run)
  if ($null -eq $Run) { return $false }
  $wmetaPath = Get-CloudWrapperMetaPath ([string]$Run['runDir'])
  if ([string]::IsNullOrWhiteSpace($wmetaPath)) { return $false }
  $wmeta = Read-JsonFile $wmetaPath
  if ($null -eq $wmeta) { return $false }
  $wp = 0
  try { $wp = [int](Get-JsonProp $wmeta 'wrapperPid') } catch { $wp = 0 }
  if ($wp -le 0) { return $false }
  $proc = Get-Process -Id $wp -ErrorAction SilentlyContinue
  if ($null -eq $proc) { return $false }
  try {
    if ($proc.HasExited) { return $false }
  } catch { }
  $expected = Parse-UtcTimestamp ([string](Get-JsonProp $wmeta 'wrapperStartUtc'))
  if ($null -ne $expected) {
    try {
      if ([Math]::Abs(($proc.StartTime.ToUniversalTime() - $expected).TotalSeconds) -gt 5) { return $false }
    } catch { }
  }
  return $true
}

function Test-CloudRunAlive {
  param($Run)
  if ($null -eq $Run) { return $false }
  $dp = 0
  try { $dp = [int]$Run['pid'] } catch { $dp = 0 }
  if ($dp -le 0) { return $false }
  $proc = Get-Process -Id $dp -ErrorAction SilentlyContinue
  if ($null -eq $proc) { return $false }
  try {
    if ($proc.HasExited) { return $false }
  } catch { }
  if ([string]$proc.ProcessName -ine 'devin') { return $false }
  $expected = $null
  $runDir = [string]$Run['runDir']
  if (-not [string]::IsNullOrWhiteSpace($runDir)) {
    $meta = Read-JsonFile (Join-Path $runDir 'meta.json')
    if ($null -ne $meta) {
      $expected = Parse-UtcTimestamp ([string](Get-JsonProp $meta 'startedAtUtc'))
    }
  }
  if ($null -eq $expected) {
    $expected = Parse-UtcTimestamp ([string]$Run['startedUtc'])
  }
  if ($null -ne $expected) {
    try {
      if ([Math]::Abs(($proc.StartTime.ToUniversalTime() - $expected).TotalSeconds) -gt 120) { return $false }
    } catch { }
  }
  return $true
}

function Build-CloudFallbackPrBody {
  param([int]$IssueNumber)
  $lines = @(
    '## Summary',
    '',
    'Cloud run produced no PR body; the Devin lane must complete it before the gate.',
    '',
    '## Related',
    '',
    ('Closes #' + $IssueNumber),
    '',
    '## Verification',
    '',
    'Report each category separately with the result, or `NOT RUN`. One category never substitutes for another. Do not paste real credentials or production data.',
    '',
    '- [x] Synthetic replay: NOT RUN (agent self-tested; the assigned lane must verify before the gate)',
    '- [x] Real Windows: NOT RUN',
    '- [x] Real provider: NOT RUN',
    '- [x] Desktop interaction: NOT RUN',
    '- [x] Install/update: NOT RUN',
    '',
    'Tick a box once you have written its result, including `NOT RUN`. Results here are contributor self-tested until a Windows maintainer has reviewed them.',
    '',
    '## Screenshots',
    '',
    'None attached; cloud run produced no PR body and the assigned lane must complete verification before the gate.',
    '',
    '## Coding agent use',
    '',
    '- [ ] No coding agent was used.',
    '- [x] A coding agent was used and followed AGENTS.md.',
    '',
    'Implemented on the cloud lane; no person has reviewed it yet.',
    '',
    '## Product design (optional)',
    '',
    '- [ ] This PR changes user-visible product design beyond platform adaptation (product owner input requested).',
    '',
    '## Checklist',
    '',
    '- [ ] I included a "Parity: <ID> -> <status>" line under Related (or this change has no parity row) and did not edit docs/parity.md.',
    '- [ ] New user-visible strings have English and Simplified Chinese.',
    '- [ ] New dependencies, images, fonts or other assets have had their licenses checked, or there are none.'
  )
  return ($lines -join "`n")
}

function Ensure-CloudToolPaths {
  if (-not $script:GhPath) {
    $ghCmd = Get-Command -Name 'gh' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($ghCmd) { $script:GhPath = $ghCmd.Source }
  }
  if (-not $script:GitPath) {
    $gitCmd = Get-Command -Name 'git' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($gitCmd) { $script:GitPath = $gitCmd.Source }
  }
  return ($null -ne $script:GhPath -and $null -ne $script:GitPath)
}

function Send-CloudIssueComment {
  param(
    [int]$IssueNumber,
    [string]$BodyText
  )
  if ($IssueNumber -le 0 -or [string]::IsNullOrWhiteSpace($BodyText)) { return $false }
  $commentPath = Join-Path $script:AutopilotDir ('cloud-comment-' + $IssueNumber + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.md')
  try {
    Write-Text $commentPath ($BodyText.TrimEnd() + "`n")
    $res = Invoke-Gh ('issue comment ' + $IssueNumber + ' -R ' + $Repo + ' --body-file ' + (Quote-Argument $commentPath))
    if ($res.exitCode -ne 0) {
      Write-Log ('cloud lane: failed to comment on issue #' + $IssueNumber + ': ' + (ConvertTo-SingleLine (Get-ErrorSummary $res) 180))
      return $false
    }
    return $true
  } finally {
    Remove-Item -LiteralPath $commentPath -Force -ErrorAction SilentlyContinue
  }
}

function Complete-CloudRun {
  param(
    $Run,
    [switch]$TimedOut
  )
  if (-not (Ensure-CloudToolPaths)) {
    Write-Log 'cloud lane: deferring run finalization (gh or git not found on PATH)'
    return $false
  }

  $issueNum = [int]$Run['issue']
  $branch = [string]$Run['branch']
  $runDir = [string]$Run['runDir']

  # Wait briefly if the wrapper is still flushing exit.json after devin.exe exited.
  for ($w = 0; $w -lt 10; $w++) {
    if (-not (Test-CloudWrapperAlive $Run)) { break }
    if (-not [string]::IsNullOrWhiteSpace($runDir) -and (Test-Path -LiteralPath (Join-Path $runDir 'exit.json') -PathType Leaf)) { break }
    Start-Sleep -Milliseconds 500
  }

  $exitCode = $null
  $endedUtc = [DateTime]::UtcNow.ToString('o')
  if (-not [string]::IsNullOrWhiteSpace($runDir)) {
    $ex = Read-JsonFile (Join-Path $runDir 'exit.json')
    if ($null -ne $ex) {
      $rawExit = Get-JsonProp $ex 'exitCode'
      if ($null -ne $rawExit -and -not [string]::IsNullOrWhiteSpace([string]$rawExit)) {
        try { $exitCode = [int]$rawExit } catch { $exitCode = $null }
      }
      $rawEnded = ([string](Get-JsonProp $ex 'endedAtUtc')).Trim()
      if (-not [string]::IsNullOrWhiteSpace($rawEnded)) { $endedUtc = $rawEnded }
    }
  }

  $outText = ''
  if (-not [string]::IsNullOrWhiteSpace($runDir)) {
    $rawOut = Read-TextShared (Join-Path $runDir 'stdout.log')
    if ($null -ne $rawOut) { $outText = $rawOut }
  }

  $prBodyPath = ''
  if (-not [string]::IsNullOrWhiteSpace($runDir)) {
    [IO.Directory]::CreateDirectory($runDir) | Out-Null
    $prBodyPath = Join-Path $runDir 'pr-body.md'
  }
  $extractedBody = ''
  if (-not [string]::IsNullOrWhiteSpace($outText)) {
    $bm = [regex]::Matches($outText, '(?ms)^[ \t]*===PR-BODY-BEGIN===[ \t]*\r?\n(.*?)\r?\n[ \t]*===PR-BODY-END===[ \t]*$')
    if ($bm.Count -gt 0) {
      $extractedBody = Remove-AttributionLines ($bm[$bm.Count - 1].Groups[1].Value.Trim())
      if (-not [string]::IsNullOrWhiteSpace($extractedBody) -and -not [string]::IsNullOrWhiteSpace($prBodyPath)) {
        Write-Text $prBodyPath ($extractedBody + "`n")
      }
    }
  }

  $resultLine = ''
  if ($TimedOut -or ([string]$Run['result'] -eq 'timeout')) {
    $resultLine = 'timeout'
  } else {
    if (-not [string]::IsNullOrWhiteSpace($outText)) {
      $rm = [regex]::Matches($outText, '(?m)^[ \t]*RESULT:.*$')
      if ($rm.Count -gt 0) {
        $resultLine = $rm[$rm.Count - 1].Value.Trim()
      }
    }
    if ([string]::IsNullOrWhiteSpace($resultLine)) {
      if ($null -ne $exitCode) {
        $resultLine = 'exit ' + $exitCode
      } else {
        $resultLine = 'no RESULT line'
      }
    }
  }

  $lsRes = Invoke-Git ('-C ' + (Quote-Argument $script:WorkspacePath) + ' ls-remote origin ' + (Quote-Argument ('refs/heads/' + $branch)))
  if ($lsRes.exitCode -ne 0) {
    Write-Log ('cloud lane: git ls-remote failed for ' + $branch + ' (will retry next tick): ' + (ConvertTo-SingleLine (Get-ErrorSummary $lsRes) 180))
    return $false
  }
  $branchExists = (-not [string]::IsNullOrWhiteSpace([string]$lsRes.text)) -and ([string]$lsRes.text -match ('refs/heads/' + [regex]::Escape($branch) + '(?:\s|$)'))

  $noCommitsAhead = $false
  if ($branchExists) {
    $prListRes = Invoke-Gh ('pr list -R ' + $Repo + ' --head ' + (Quote-Argument $branch) + ' --state all --limit 5 --json number,state')
    if ($prListRes.exitCode -ne 0) {
      Write-Log ('cloud lane: gh pr list failed for ' + $branch + ' (will retry next tick): ' + (ConvertTo-SingleLine (Get-ErrorSummary $prListRes) 180))
      return $false
    }
    $prNumber = 0
    if (-not [string]::IsNullOrWhiteSpace([string]$prListRes.text)) {
      try {
        $existingPrs = @($prListRes.text | ConvertFrom-Json | Where-Object { $null -ne $_ -and ([string](Get-JsonProp $_ 'state')).Equals('OPEN', [StringComparison]::OrdinalIgnoreCase) })
        if ($existingPrs.Count -gt 0) {
          $prNumber = [int](Get-JsonProp $existingPrs[0] 'number')
        }
      } catch {
        Write-Log ('cloud lane: could not parse gh pr list JSON for ' + $branch + ': ' + (ConvertTo-SingleLine $_.Exception.Message 160))
        return $false
      }
    }

    $issueTitle = 'Issue #' + $issueNum
    $issueLabels = @()
    $issueLabelsOk = $false
    $issRes = Invoke-Gh ('issue view ' + $issueNum + ' -R ' + $Repo + ' --json title,labels')
    if ($issRes.exitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace([string]$issRes.text)) {
      try {
        $issObj = $issRes.text | ConvertFrom-Json
        $t = [regex]::Replace(([string](Get-JsonProp $issObj 'title')), '[\r\n]+', ' ').Trim()
        if (-not [string]::IsNullOrWhiteSpace($t)) { $issueTitle = $t }
        $issueLabels = @(Get-LabelNames (Get-JsonProp $issObj 'labels'))
        $issueLabelsOk = $true
      } catch { $issueLabelsOk = $false }
    }
    if (-not $issueLabelsOk) {
      Write-Log ('cloud lane: could not read labels of issue #' + $issueNum + ' (handoff retried next tick)')
      return $false
    }

    $createdPr = $false
    if ($prNumber -le 0) {
      $finalBody = ''
      if (-not [string]::IsNullOrWhiteSpace($prBodyPath) -and (Test-Path -LiteralPath $prBodyPath -PathType Leaf)) {
        $diskBody = Read-Text $prBodyPath
        if (-not [string]::IsNullOrWhiteSpace($diskBody) -and ($diskBody -match '(?m)^Parity:\s*\S+')) {
          $finalBody = Remove-AttributionLines $diskBody
          $closingPattern = '(?i)\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*(?:' + [regex]::Escape($Repo) + ')?#' + $issueNum + '\b'
          if ($finalBody -notmatch $closingPattern) {
            $finalBody = $finalBody + "`n`nCloses #" + $issueNum
          }
        }
      }
      if ([string]::IsNullOrWhiteSpace($finalBody)) {
        $finalBody = Build-CloudFallbackPrBody -IssueNumber $issueNum
      }
      $finalBody = Remove-AttributionLines $finalBody
      if ([string]::IsNullOrWhiteSpace($prBodyPath)) {
        $prBodyPath = Join-Path $script:AutopilotDir ('cloud-pr-body-' + $issueNum + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.md')
      }
      Write-Text $prBodyPath ($finalBody + "`n")

      $prTitle = $issueTitle + ' (#' + $issueNum + ')'
      $createRes = Invoke-Gh ('pr create -R ' + $Repo + ' --base main --head ' + (Quote-Argument $branch) + ' --title ' + (Quote-Win32Argument $prTitle) + ' --body-file ' + (Quote-Argument $prBodyPath))
      if ($createRes.exitCode -ne 0) {
        $createErr = Get-ErrorSummary $createRes
        if ($createErr -match '(?i)No commits between') {
          Write-Log ('cloud lane: branch ' + $branch + ' has no commits ahead of main; treating as no branch')
          $noCommitsAhead = $true
          $resultLine = 'no commits ahead of main'
        } else {
          Write-Log ('cloud lane: gh pr create failed for ' + $branch + ' (will retry next tick): ' + (ConvertTo-SingleLine $createErr 200))
          return $false
        }
      } else {
        $urlMatch = [regex]::Match([string]$createRes.text, '/pull/([0-9]+)')
        if ($urlMatch.Success) {
          $prNumber = [int]$urlMatch.Groups[1].Value
        } else {
          $recheckPr = Invoke-Gh ('pr list -R ' + $Repo + ' --head ' + (Quote-Argument $branch) + ' --state all --limit 1 --json number')
          if ($recheckPr.exitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace([string]$recheckPr.text)) {
            try {
              $rePrs = @($recheckPr.text | ConvertFrom-Json | Where-Object { $null -ne $_ })
              if ($rePrs.Count -gt 0) { $prNumber = [int](Get-JsonProp $rePrs[0] 'number') }
            } catch { }
          }
        }
        $createdPr = $true
      }
    }

    if (-not $noCommitsAhead) {
      $hasDevinLabel = ($issueLabels -contains 'lane-devin')
      $hasHydrogenLabel = ($issueLabels -contains 'lane-hydrogen')
      $hydrogenPausedNow = (Test-HydrogenPaused)
      $reroutedFromHydrogen = ($hydrogenPausedNow -and $hasHydrogenLabel -and (-not $hasDevinLabel))
      $alreadyHandedOff = if ($hydrogenPausedNow) { $hasDevinLabel } else { ($hasDevinLabel -or $hasHydrogenLabel) }
      $handoffLabel = ''
      if ($hasDevinLabel) {
        $handoffLabel = 'lane-devin'
      } elseif ($hydrogenPausedNow) {
        $handoffLabel = 'lane-devin'
      } elseif ($hasHydrogenLabel) {
        $handoffLabel = 'lane-hydrogen'
      } else {
        $openPrsRes = Invoke-Gh ('pr list -R ' + $Repo + ' --state open --limit 200 --json number,headRefName')
        if ($openPrsRes.exitCode -ne 0) {
          Write-Log ('cloud lane: failed to list open PRs for handoff routing on issue #' + $issueNum + ' (handoff retried next tick): ' + (ConvertTo-SingleLine (Get-ErrorSummary $openPrsRes) 160))
          return $false
        }
        $openPrItems = @()
        if (-not [string]::IsNullOrWhiteSpace([string]$openPrsRes.text)) {
          try {
            $parsedOpenPrs = $openPrsRes.text | ConvertFrom-Json
            if ($null -ne $parsedOpenPrs) {
              $openPrItems = @($parsedOpenPrs | Where-Object { $null -ne $_ })
            }
          } catch {
            Write-Log ('cloud lane: could not parse open PR list JSON for handoff routing on issue #' + $issueNum + ' (handoff retried next tick): ' + (ConvertTo-SingleLine $_.Exception.Message 160))
            return $false
          }
        }
        if (Test-HydrogenPaused) {
          $handoffLabel = 'lane-devin'
        } else {
          $devinCloudPrCount = 0
          $checkedCloudIssues = @{}
          foreach ($openPr in $openPrItems) {
            $openPrNum = 0
            try { $openPrNum = [int](Get-JsonProp $openPr 'number') } catch { $openPrNum = 0 }
            $openHead = [string](Get-JsonProp $openPr 'headRefName')
            if ($prNumber -gt 0 -and $openPrNum -eq $prNumber) { continue }
            if ($openHead.Equals($branch, [StringComparison]::OrdinalIgnoreCase)) { continue }
            $cloudMatch = [regex]::Match($openHead, '^nyx/([0-9]+)-cloud-')
            if (-not $cloudMatch.Success) { continue }
            $otherIssueNum = [int]$cloudMatch.Groups[1].Value
            if (-not $checkedCloudIssues.ContainsKey($otherIssueNum)) {
              $otherIssRes = Invoke-Gh ('issue view ' + $otherIssueNum + ' -R ' + $Repo + ' --json labels')
              if ($otherIssRes.exitCode -ne 0 -or [string]::IsNullOrWhiteSpace([string]$otherIssRes.text)) {
                Write-Log ('cloud lane: failed to check labels on issue #' + $otherIssueNum + ' for handoff routing (handoff retried next tick): ' + (ConvertTo-SingleLine (Get-ErrorSummary $otherIssRes) 160))
                return $false
              }
              try {
                $otherIssObj = $otherIssRes.text | ConvertFrom-Json
                $otherLabels = @(Get-LabelNames (Get-JsonProp $otherIssObj 'labels'))
                $checkedCloudIssues[$otherIssueNum] = ($otherLabels -contains 'lane-devin')
              } catch {
                Write-Log ('cloud lane: could not parse labels JSON for issue #' + $otherIssueNum + ' (handoff retried next tick): ' + (ConvertTo-SingleLine $_.Exception.Message 160))
                return $false
              }
            }
            if ($checkedCloudIssues[$otherIssueNum]) {
              $devinCloudPrCount++
            }
          }
          if ($devinCloudPrCount -eq 0) {
            $handoffLabel = 'lane-devin'
          } else {
            $handoffLabel = 'lane-hydrogen'
          }
        }
      }
      if ($handoffLabel -eq 'lane-hydrogen') {
        $handoffColor = '1D76DB'
        $handoffDesc = 'Claimed by Gemini Hydrogen lane'
        $handoffLaneName = 'Hydrogen'
      } else {
        $handoffColor = '0E8A16'
        $handoffDesc = 'Owned by local Devin lane'
        $handoffLaneName = 'local Devin'
      }
      $addLblRes = Invoke-Gh ('issue edit ' + $issueNum + ' -R ' + $Repo + ' --add-label ' + $handoffLabel)
      if ($addLblRes.exitCode -ne 0) {
        $null = Invoke-Gh ('label create ' + $handoffLabel + ' -R ' + $Repo + ' --color ' + $handoffColor + ' --description ' + (Quote-Argument $handoffDesc))
        $addLblRes = Invoke-Gh ('issue edit ' + $issueNum + ' -R ' + $Repo + ' --add-label ' + $handoffLabel)
        if ($addLblRes.exitCode -ne 0) {
          Write-Log ('cloud lane: failed to add ' + $handoffLabel + ' to issue #' + $issueNum + ' (handoff retried next tick): ' + (ConvertTo-SingleLine (Get-ErrorSummary $addLblRes) 160))
          return $false
        }
      }
      if ($handoffLabel -eq 'lane-devin' -and $hasHydrogenLabel) {
        $rmHydroRes = Invoke-Gh ('issue edit ' + $issueNum + ' -R ' + $Repo + ' --remove-label lane-hydrogen')
        if ($rmHydroRes.exitCode -ne 0) {
          Write-Log ('cloud lane: failed to remove stale lane-hydrogen from issue #' + $issueNum + ' while Hydrogen is paused (handoff retried next tick): ' + (ConvertTo-SingleLine (Get-ErrorSummary $rmHydroRes) 160))
          return $false
        }
      }
      if ($createdPr -or (-not $alreadyHandedOff) -or $reroutedFromHydrogen) {
        $handoffMsg = 'Cloud lane pushed ' + $branch + ', PR #' + $prNumber + ' opened; the ' + $handoffLaneName + ' lane runs the self-check and gate.'
        $null = Send-CloudIssueComment -IssueNumber $issueNum -BodyText $handoffMsg
      }
      Remove-CloudClaimLock -IssueNumber $issueNum
      $Run['endedUtc'] = $endedUtc
      $Run['exitCode'] = $exitCode
      $Run['result'] = $resultLine
      $Run['prNumber'] = [int]$prNumber
      Write-Log ('cloud lane run finalized: issue #' + $issueNum + ' branch=' + $branch + ' PR #' + $prNumber + ' handoff=' + $handoffLabel + ' exit=' + [string]$exitCode + ' result=' + (ConvertTo-SingleLine (Protect-PublicText $resultLine) 180))
      return $true
    }
  }

  # Branch does not exist (or had no commits ahead of main).
  Remove-CloudClaimLock -IssueNumber $issueNum
  $rmLblRes = Invoke-Gh ('issue edit ' + $issueNum + ' -R ' + $Repo + ' --remove-label lane-cloud')
  if ($rmLblRes.exitCode -ne 0) {
    Write-Log ('cloud lane: warning: failed to remove lane-cloud from issue #' + $issueNum + ': ' + (ConvertTo-SingleLine (Get-ErrorSummary $rmLblRes) 160))
  }
  $safeResult = ConvertTo-SingleLine (Protect-PublicText $resultLine) 300
  if ([string]::IsNullOrWhiteSpace($safeResult)) { $safeResult = 'unknown' }
  $null = Send-CloudIssueComment -IssueNumber $issueNum -BodyText ('Cloud run ended without a branch: ' + $safeResult)
  $Run['endedUtc'] = $endedUtc
  $Run['exitCode'] = $exitCode
  $Run['result'] = $resultLine
  $Run['prNumber'] = 0
  Write-Log ('cloud lane run ended without branch: issue #' + $issueNum + ' exit=' + [string]$exitCode + ' result=' + $safeResult)
  return $true
}

function Start-CloudRun {
  param(
    [int]$IssueNumber,
    [string]$Branch,
    [string]$RunDir
  )
  $cli = Resolve-DevinCliPath
  $mission = $CloudMissionPath
  if ([string]::IsNullOrWhiteSpace($mission)) { $mission = Join-Path $PSScriptRoot 'devin-cloud-mission.md' }
  if (-not (Test-Path -LiteralPath $mission -PathType Leaf)) { throw 'devin-cloud-mission.md is missing next to this script.' }

  $runDir = $RunDir
  if ([string]::IsNullOrWhiteSpace($runDir)) {
    $runDir = Join-Path (Join-Path $script:AutopilotDir 'cloud-runs') ([DateTime]::Now.ToString('yyyyMMdd-HHmmss') + '-' + $IssueNumber)
  }
  $stamp = Split-Path -Leaf $runDir
  [IO.Directory]::CreateDirectory($runDir) | Out-Null

  $templateText = Read-Text $mission
  $promptText = $templateText.Replace('{{ISSUE}}', [string]$IssueNumber).Replace('{{BRANCH}}', $Branch).Replace('{{REPO}}', $Repo)
  $promptPath = Join-Path $runDir 'prompt.md'
  Write-Text $promptPath $promptText

  $lines = New-Object Collections.Generic.List[string]
  $null = $lines.Add('$ErrorActionPreference = ' + (ConvertTo-PsLiteral 'Continue'))
  $null = $lines.Add('$env:GIT_TERMINAL_PROMPT = ' + (ConvertTo-PsLiteral '0') + '; $env:GH_PROMPT_DISABLED = ' + (ConvertTo-PsLiteral '1') + '; $env:GIT_EDITOR = ' + (ConvertTo-PsLiteral 'true') + '; $env:CI = ' + (ConvertTo-PsLiteral '1') + '; $env:npm_config_yes = ' + (ConvertTo-PsLiteral 'true'))
  $null = $lines.Add('$runDir = ' + (ConvertTo-PsLiteral $runDir))
  $null = $lines.Add('$argsList = @(' + ((@('-p', '--cloud', '--prompt-file', ('"' + $promptPath + '"'), '--permission-mode', 'dangerous') | ForEach-Object { ConvertTo-PsLiteral $_ }) -join ', ') + ')')
  $null = $lines.Add('$p = Start-Process -FilePath ' + (ConvertTo-PsLiteral $cli) + ' -ArgumentList $argsList -WorkingDirectory ' + (ConvertTo-PsLiteral $script:WorkRoot) + ' -RedirectStandardOutput (Join-Path $runDir ' + (ConvertTo-PsLiteral 'stdout.log') + ') -RedirectStandardError (Join-Path $runDir ' + (ConvertTo-PsLiteral 'stderr.log') + ') -WindowStyle Hidden -PassThru')
  $null = $lines.Add('$null = $p.Handle')
  $null = $lines.Add('[IO.File]::WriteAllText((Join-Path $runDir ' + (ConvertTo-PsLiteral 'meta.json') + '), (ConvertTo-Json @{ devinPid = $p.Id; startedAtUtc = [DateTime]::UtcNow.ToString(' + (ConvertTo-PsLiteral 'o') + ') }))')
  $null = $lines.Add('$p.WaitForExit()')
  $null = $lines.Add('[IO.File]::WriteAllText((Join-Path $runDir ' + (ConvertTo-PsLiteral 'exit.json') + '), (ConvertTo-Json @{ exitCode = $p.ExitCode; endedAtUtc = [DateTime]::UtcNow.ToString(' + (ConvertTo-PsLiteral 'o') + ') }))')
  $wrapperPath = Join-Path $runDir 'wrapper.ps1'
  Write-Text $wrapperPath (($lines.ToArray() -join "`r`n") + "`r`n")

  $startedUtc = [DateTime]::UtcNow.ToString('o')
  $proc = Start-Process -FilePath $script:PowerShellExe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ('"' + $wrapperPath + '"')) -WorkingDirectory $script:WorkRoot -WindowStyle Hidden -PassThru
  $wStart = [DateTime]::UtcNow
  try { $wStart = $proc.StartTime.ToUniversalTime() } catch { }
  Save-JsonAtomic -Path (Get-CloudWrapperMetaPath $runDir) -Object ([ordered]@{
    wrapperPid = [int]$proc.Id
    wrapperStartUtc = $wStart.ToString('o')
  }) -Depth 4

  # Wait briefly for wrapper.ps1 to write meta.json so we record the real devin.exe PID right away.
  $devinPid = 0
  $metaPath = Join-Path $runDir 'meta.json'
  $exitPath = Join-Path $runDir 'exit.json'
  for ($i = 0; $i -lt 40; $i++) {
    if (Test-Path -LiteralPath $metaPath -PathType Leaf) {
      $meta = Read-JsonFile $metaPath
      if ($null -ne $meta) {
        try { $devinPid = [int](Get-JsonProp $meta 'devinPid') } catch { $devinPid = 0 }
        if ($devinPid -gt 0) { break }
      }
    }
    if (Test-Path -LiteralPath $exitPath -PathType Leaf) { break }
    try { if ($proc.HasExited) { break } } catch { }
    Start-Sleep -Milliseconds 250
  }

  $lockPid = $devinPid
  if ($lockPid -le 0) { $lockPid = [int]$proc.Id }
  $null = Update-CloudClaimLock -IssueNumber $IssueNumber -WorkerPid $lockPid

  Write-Log ('cloud lane run started: issue #' + $IssueNumber + ' branch=' + $Branch + ' devinPid=' + $devinPid + ' wrapperPid=' + $proc.Id + ' runDir=' + $stamp)
  return [ordered]@{
    issue = [int]$IssueNumber
    branch = $Branch
    runDir = $runDir
    pid = [int]$devinPid
    startedUtc = $startedUtc
    endedUtc = ''
    exitCode = $null
    result = ''
    prNumber = 0
  }
}

function Invoke-CloudTick {
  # (a) Respect STOP. A disabled weekly cap only stops new launches; existing runs are still monitored below.
  if (Test-Stop) { return }

  $state = Read-CloudState
  $runs = @($state['runs'])
  $nowUtc = [DateTime]::UtcNow

  # (b) Check if any un-ended cloud run is still alive.
  foreach ($run in $runs) {
    if ($null -eq $run) { continue }
    if (-not [string]::IsNullOrWhiteSpace([string]$run['endedUtc'])) { continue }

    $runDir = [string]$run['runDir']
    if ([int]$run['pid'] -le 0 -and (-not [string]::IsNullOrWhiteSpace($runDir))) {
      $meta = Read-JsonFile (Join-Path $runDir 'meta.json')
      if ($null -ne $meta) {
        $mp = 0
        try { $mp = [int](Get-JsonProp $meta 'devinPid') } catch { $mp = 0 }
        if ($mp -gt 0) {
          $run['pid'] = $mp
          $null = Update-CloudClaimLock -IssueNumber ([int]$run['issue']) -WorkerPid $mp
          Save-CloudState $state
        }
      }
    }

    $isAlive = (Test-CloudRunAlive $run)
    $isStarting = (-not $isAlive) -and ([int]$run['pid'] -le 0) -and (Test-CloudWrapperAlive $run)
    if ($isAlive -or $isStarting) {
      $null = Update-CloudClaimLock -IssueNumber ([int]$run['issue']) -WorkerPid ([int]$run['pid'])
      $started = Parse-UtcTimestamp ([string]$run['startedUtc'])
      $ageMin = 0.0
      if ($null -ne $started) { $ageMin = ($nowUtc - $started).TotalMinutes }
      if ($ageMin -ge $CloudMaxRunMinutes) {
        Write-Log ('cloud lane: issue #' + [int]$run['issue'] + ' pid=' + [int]$run['pid'] + ' exceeded ' + $CloudMaxRunMinutes + 'm (' + [Math]::Round($ageMin, 1) + 'm); killing process tree')
        if ([int]$run['pid'] -gt 0) {
          $null = Invoke-TaskkillTreeSafe ([int]$run['pid'])
        }
        $wmeta = Read-JsonFile (Get-CloudWrapperMetaPath $runDir)
        if ($null -ne $wmeta) {
          $wp = 0
          try { $wp = [int](Get-JsonProp $wmeta 'wrapperPid') } catch { $wp = 0 }
          if ($wp -gt 0 -and (Test-CloudWrapperAlive $run)) {
            $null = Invoke-TaskkillTreeSafe $wp
          }
        }
        Start-Sleep -Seconds 2
        $run['result'] = 'timeout'
        Save-CloudState $state
        $null = Complete-CloudRun -Run $run -TimedOut
        Save-CloudState $state
      }
      return
    }
  }

  # (c) Finalize any exited run that has no endedUtc yet.
  $anyDeferred = $false
  $stateChanged = $false
  foreach ($run in $runs) {
    if ($null -eq $run) { continue }
    if (-not [string]::IsNullOrWhiteSpace([string]$run['endedUtc'])) { continue }
    $ok = Complete-CloudRun -Run $run
    $stateChanged = $true
    if (-not $ok) { $anyDeferred = $true }
  }
  if ($stateChanged) { Save-CloudState $state }
  if ($anyDeferred) { return }

  # (d) Enforce weekly quota (Monday 00:00 local time).
  $weekStartLocal = Get-CurrentWeekStartLocal
  $weekCount = 0
  foreach ($run in $runs) {
    if ($null -eq $run) { continue }
    $stDt = Parse-UtcTimestamp ([string]$run['startedUtc'])
    if ($null -ne $stDt -and $stDt.ToLocalTime() -ge $weekStartLocal) {
      $weekCount++
    }
  }
  if ($CloudWeeklyCap -le 0 -or $weekCount -ge $CloudWeeklyCap) { return }

  if (-not (Ensure-CloudToolPaths)) {
    Write-Log 'cloud lane: skipped (gh or git not found on PATH)'
    return
  }

  # (e) Pick the oldest open eligible issue labelled lane-cloud.
  $issListRes = Invoke-Gh ('issue list -R ' + $Repo + ' --state open --label lane-cloud --label ' + $Label + ' --limit 100 --json number,title,labels,createdAt')
  if ($issListRes.exitCode -ne 0) {
    Write-Log ('cloud lane: gh issue list failed: ' + (ConvertTo-SingleLine (Get-ErrorSummary $issListRes) 180))
    return
  }
  if ([string]::IsNullOrWhiteSpace([string]$issListRes.text)) { return }
  $cloudIssues = @()
  try {
    $parsedIss = $issListRes.text | ConvertFrom-Json
    if ($null -ne $parsedIss) {
      $cloudIssues = @($parsedIss | Where-Object { $null -ne $_ } | Sort-Object `
        @{ Expression = { [string](Get-JsonProp $_ 'createdAt') } }, `
        @{ Expression = { [int](Get-JsonProp $_ 'number') } })
    }
  } catch {
    Write-Log ('cloud lane: could not parse gh issue list JSON: ' + (ConvertTo-SingleLine $_.Exception.Message 160))
    return
  }
  if ($cloudIssues.Count -eq 0) { return }

  $prListRes = Invoke-Gh ('pr list -R ' + $Repo + ' --state open --limit 200 --json number,headRefName,labels,body')
  if ($prListRes.exitCode -ne 0) {
    Write-Log ('cloud lane: gh pr list failed: ' + (ConvertTo-SingleLine (Get-ErrorSummary $prListRes) 180))
    return
  }
  $openPrs = @()
  if (-not [string]::IsNullOrWhiteSpace([string]$prListRes.text)) {
    try {
      $parsedPrs = $prListRes.text | ConvertFrom-Json
      if ($null -ne $parsedPrs) {
        $openPrs = @($parsedPrs | Where-Object { $null -ne $_ })
      }
    } catch {
      Write-Log ('cloud lane: could not parse gh pr list JSON: ' + (ConvertTo-SingleLine $_.Exception.Message 160))
      return
    }
  }

  $backlogCandidates = New-Object Collections.Generic.List[object]
  foreach ($pr in $openPrs) {
    $headRef = [string](Get-JsonProp $pr 'headRefName')
    if (-not $headRef.StartsWith('nyx/', [StringComparison]::OrdinalIgnoreCase)) { continue }
    if ($headRef -like 'nyx/parity-sync-*') { continue }
    $null = $backlogCandidates.Add($pr)
  }
  $deferAtCount = if ($CloudMaxOpenPrs -le 0) { 1 } else { $CloudMaxOpenPrs }
  if ($backlogCandidates.Count -ge $deferAtCount) {
    $eligibleIssueNums = New-Object 'Collections.Generic.HashSet[int]'
    $eligRes = Invoke-Gh ('issue list -R ' + $Repo + ' --state open --label ' + (Quote-Argument $Label) + ' --limit 200 --json number,labels')
    if ($eligRes.exitCode -ne 0) {
      Write-Log ('cloud lane: gh issue list (' + $Label + ') failed; deferring launch while ' + $backlogCandidates.Count + ' open nyx/ PR(s) exist: ' + (ConvertTo-SingleLine (Get-ErrorSummary $eligRes) 160))
      return
    }
    if (-not [string]::IsNullOrWhiteSpace([string]$eligRes.text)) {
      try {
        $parsedElig = $eligRes.text | ConvertFrom-Json
        if ($null -ne $parsedElig) {
          foreach ($ei in @($parsedElig | Where-Object { $null -ne $_ })) {
            $eNum = 0
            try { $eNum = [int](Get-JsonProp $ei 'number') } catch { $eNum = 0 }
            $eLabels = @(Get-LabelNames (Get-JsonProp $ei 'labels'))
            if ($eNum -gt 0 -and ($eLabels -notcontains 'parked')) {
              $null = $eligibleIssueNums.Add($eNum)
            }
          }
        }
      } catch {
        Write-Log ('cloud lane: could not parse eligible issue list JSON; deferring launch: ' + (ConvertTo-SingleLine $_.Exception.Message 160))
        return
      }
    }
    $activeBacklog = New-Object Collections.Generic.List[string]
    foreach ($pr in $backlogCandidates) {
      $headRef = [string](Get-JsonProp $pr 'headRefName')
      if ($headRef -like 'nyx/rebaseline-v*') { continue }
      $bm = [regex]::Match($headRef, '^nyx/(?:h-)?([0-9]+)-')
      if (-not $bm.Success) { continue }
      $linkedIssue = [int]$bm.Groups[1].Value
      if ($linkedIssue -le 0 -or (-not $eligibleIssueNums.Contains($linkedIssue))) { continue }
      $prNumStr = [string](Get-JsonProp $pr 'number')
      $null = $activeBacklog.Add('#' + $prNumStr)
    }
    if ($activeBacklog.Count -ge $deferAtCount) {
      Write-Log ('cloud lane: launch deferred while open nyx/ PR count (' + $activeBacklog.Count + ') >= limit (' + $deferAtCount + '): ' + (($activeBacklog.ToArray() | Select-Object -First 10) -join ', '))
      return
    }
  }

  $remoteRes = Invoke-Git ('-C ' + (Quote-Argument $script:WorkspacePath) + ' ls-remote --heads origin')
  if ($remoteRes.exitCode -ne 0) {
    Write-Log ('cloud lane: git ls-remote --heads origin failed: ' + (ConvertTo-SingleLine (Get-ErrorSummary $remoteRes) 180))
    return
  }
  $remoteHeads = New-Object Collections.Generic.List[string]
  if (-not [string]::IsNullOrWhiteSpace([string]$remoteRes.text)) {
    foreach ($line in ([string]$remoteRes.text -split "`r?`n")) {
      $m = [regex]::Match($line, '\trefs/heads/(.+)$')
      if ($m.Success) { $null = $remoteHeads.Add($m.Groups[1].Value.Trim()) }
    }
  }
  $remoteHeadArr = [string[]]$remoteHeads.ToArray()

  $excludedLabels = @('lane-devin', 'lane-hydrogen', 'parked', 'nyx-blocked', 'needs-human', 'audit-parked')
  $selectedIssue = $null
  foreach ($iss in $cloudIssues) {
    $candNum = 0
    try { $candNum = [int](Get-JsonProp $iss 'number') } catch { $candNum = 0 }
    if ($candNum -le 0) { continue }
    $candLabels = @(Get-LabelNames (Get-JsonProp $iss 'labels'))
    $skipLabel = $false
    foreach ($lbl in $candLabels) {
      foreach ($ex in $excludedLabels) {
        if ($lbl.Equals($ex, [StringComparison]::OrdinalIgnoreCase)) { $skipLabel = $true; break }
      }
      if ($skipLabel) { break }
    }
    if ($skipLabel) { continue }

    $devinPrefix = 'nyx/' + $candNum + '-'
    $hydroPrefix = 'nyx/h-' + $candNum + '-'
    $hasOpenPr = $false
    foreach ($pr in $openPrs) {
      $headRef = [string](Get-JsonProp $pr 'headRefName')
      if ($headRef.StartsWith($devinPrefix, [StringComparison]::OrdinalIgnoreCase) -or
          $headRef.StartsWith($hydroPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        $hasOpenPr = $true
        break
      }
    }
    if ($hasOpenPr) { continue }

    $cloudPrefix = 'nyx/' + $candNum + '-cloud-'
    $hasCloudBranch = $false
    foreach ($rh in $remoteHeadArr) {
      if ($rh.StartsWith($cloudPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        $hasCloudBranch = $true
        break
      }
    }
    if ($hasCloudBranch) { continue }

    if (Test-CloudClaimLockLive -IssueNumber $candNum -OpenPrs $openPrs) { continue }
    if (-not (Try-AcquireCloudClaimLock -IssueNumber $candNum -WorkerPid ([int]$PID))) { continue }

    $selectedIssue = $iss
    break
  }

  if ($null -eq $selectedIssue) { return }

  # (f)-(g) Launch the cloud run and record it.
  $selNum = [int](Get-JsonProp $selectedIssue 'number')
  $selTitle = [string](Get-JsonProp $selectedIssue 'title')
  $slug = ConvertTo-CloudBranchSlug $selTitle
  $branch = 'nyx/' + $selNum + '-cloud-' + $slug
  # Persist a recoverable launch record before the process starts, so a watchdog exit in between
  # still leaves a run that counts toward the weekly cap and is monitored (via runDir\meta.json) and finalized.
  $runDir = Join-Path (Join-Path $script:AutopilotDir 'cloud-runs') ([DateTime]::Now.ToString('yyyyMMdd-HHmmss') + '-' + $selNum)
  $launchRun = [ordered]@{
    issue = [int]$selNum
    branch = $branch
    runDir = $runDir
    pid = 0
    startedUtc = [DateTime]::UtcNow.ToString('o')
    endedUtc = ''
    exitCode = $null
    result = ''
    prNumber = 0
  }
  $updatedRuns = New-Object Collections.Generic.List[object]
  foreach ($r in $runs) {
    if ($null -ne $r) { $null = $updatedRuns.Add($r) }
  }
  $null = $updatedRuns.Add($launchRun)
  $state['runs'] = [object[]]$updatedRuns.ToArray()
  Save-CloudState $state

  try {
    $newRun = Start-CloudRun -IssueNumber $selNum -Branch $branch -RunDir $runDir
  } catch {
    $launchRun['endedUtc'] = [DateTime]::UtcNow.ToString('o')
    $launchRun['result'] = 'launch failed: ' + (ConvertTo-SingleLine (Protect-PublicText ([string]$_.Exception.Message)) 160)
    Save-CloudState $state
    Remove-CloudClaimLock -IssueNumber $selNum
    throw
  }
  $launchRun['pid'] = [int]$newRun['pid']
  Save-CloudState $state
}

function Invoke-WatchTick {
  try { Initialize-GuiTypes } catch { }
  $healthSample = Write-HealthSample
  if (Test-Stop) { return }
  if ($ReapOrphanedTestApps -eq 1) {
    try {
      Stop-OrphanedTestApps
    } catch {
      $reapErr = Protect-PublicText ([string]$_.Exception.Message)
      $reapErr = [regex]::Replace($reapErr, '(?i)[A-Za-z]:\\Users\\[^\\\s''"]+', '<user-path>')
      if (-not [string]::IsNullOrWhiteSpace($env:USERNAME)) {
        $reapErr = [regex]::Replace($reapErr, [regex]::Escape($env:USERNAME), '<user>', [Text.RegularExpressions.RegexOptions]::IgnoreCase)
      }
      if (-not [string]::IsNullOrWhiteSpace($env:COMPUTERNAME)) {
        $reapErr = [regex]::Replace($reapErr, [regex]::Escape($env:COMPUTERNAME), '<host>', [Text.RegularExpressions.RegexOptions]::IgnoreCase)
      }
      Write-Log ('orphaned test app cleanup error: ' + (ConvertTo-SingleLine $reapErr 160))
    }
  }

  $env:GH_PROMPT_DISABLED = '1'
  $env:GH_NO_UPDATE_NOTIFIER = '1'
  $env:GIT_TERMINAL_PROMPT = '0'
  $env:GCM_INTERACTIVE = 'never'

  $watchdog = Read-WatchdogState
  if ($null -ne $healthSample) {
    if ([int]$healthSample['hungWindows'] -gt 0 -or [int]$healthSample['notRespondingDialogs'] -gt 0) {
      $watchdog['hungStreak'] = [int]$watchdog['hungStreak'] + 1
    } else {
      $watchdog['hungStreak'] = 0
    }
  }
  Invoke-SelfSync $watchdog

  $gh = Get-Command -Name 'gh' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($gh) { $script:GhPath = $gh.Source }
  try {
    Invoke-CloudTick
  } catch {
    Write-Log ('cloud lane error: ' + (ConvertTo-SingleLine $_.Exception.Message 200))
  }
  if ($script:GhPath) {
    try {
      Invoke-AutoMerge -Watchdog $watchdog
    } catch {
      Write-Log ('auto-merge error: ' + (ConvertTo-SingleLine $_.Exception.Message 200))
    }
    if (-not (Test-Stop)) {
      $syncScript = Join-Path $PSScriptRoot 'Sync-ParityChecklist.ps1'
      if (Test-Path -LiteralPath $syncScript -PathType Leaf) {
        try {
          $syncOut = Join-Path $script:AutopilotDir '.parity-sync.out.tmp'
          $syncErr = Join-Path $script:AutopilotDir '.parity-sync.err.tmp'
          $syncArgs = '-NoProfile -ExecutionPolicy Bypass -File ' + (Quote-Argument $syncScript) +
            ' -Repo ' + (Quote-Argument $Repo) +
            ' -Root ' + (Quote-Argument $script:WorkRoot)
          $syncCode = Invoke-Tool $script:PowerShellExe $syncArgs $syncOut $syncErr $script:WorkRoot
          if ($syncCode -ne 0) {
            $syncErrText = ConvertTo-SingleLine (Get-ErrorSummary ([pscustomobject]@{ text = (Read-Text $syncOut); error = (Read-Text $syncErr) })) 200
            if ([string]::IsNullOrWhiteSpace($syncErrText)) {
              Write-Log ('parity-sync exited with code ' + $syncCode)
            } else {
              Write-Log ('parity-sync exited with code ' + $syncCode + ': ' + $syncErrText)
            }
          }
        } catch {
          Write-Log ('parity-sync error: ' + (ConvertTo-SingleLine $_.Exception.Message 200))
        }
      }
    }
  } else {
    Write-Log 'auto-merge: skipped (gh was not found on PATH)'
  }

  if (-not (Test-Path -LiteralPath $script:PromptPath -PathType Leaf)) { throw 'autopilot.md is missing next to this script.' }
  if (-not (Test-Path -LiteralPath $script:WorkspacePath -PathType Container)) { throw '-Workspace does not exist.' }
  if (-not $script:GhPath) { throw 'GitHub CLI (gh) was not found on PATH.' }

  if (-not (Test-Stop)) {
    Invoke-StrayAppCleanupIfIdle
  }

  if ($DevinMode -eq 'cli') {
    Save-WatchdogState $watchdog
    Invoke-CliTick
    return
  }

  $nowUtc = [DateTime]::UtcNow
  $sinceUtc = Parse-UtcTimestamp ([string]$watchdog['lastKickoffUtc'])
  if ($null -eq $sinceUtc) { $sinceUtc = $nowUtc.AddHours(-24) }

  $activity = Get-DevinLogActivity $sinceUtc
  $lastNudgeLogUtc = Parse-UtcTimestamp ([string]$watchdog['lastNudgeLogWriteUtc'])
  $lastNudgeUtc = Parse-UtcTimestamp ([string]$watchdog['lastNudgeUtc'])
  $activityResumed = $false
  if ($null -ne $activity.newestWriteUtc) {
    if ($null -ne $lastNudgeLogUtc) {
      if ($activity.newestWriteUtc -gt $lastNudgeLogUtc) { $activityResumed = $true }
    } elseif ($null -ne $lastNudgeUtc) {
      if ($activity.newestWriteUtc -gt $lastNudgeUtc) { $activityResumed = $true }
    }
    $watchdog['lastSeenLogWriteUtc'] = $activity.newestWriteUtc.ToString('o')
  }
  if ($activityResumed) {
    Write-Log 'Devin log activity resumed; resetting watchdog nudge counter'
    $watchdog['consecutiveNudges'] = 0
    $watchdog['stuckNotified'] = $false
  }
  if ([string]::IsNullOrWhiteSpace([string]$watchdog['firstSeenUtc'])) {
    $watchdog['firstSeenUtc'] = $nowUtc.ToString('o')
  }
  Save-WatchdogState $watchdog

  Initialize-GuiTypes
  $userIdleSec = [DevLoopWindows]::GetUserIdleSeconds()
  if ($userIdleSec -lt $UserIdleSeconds) {
    Write-Log ('user active, deferred (idle ' + [Math]::Round($userIdleSec, 1) + 's < ' + $UserIdleSeconds + 's)')
    return
  }
  if (Test-Stop) { return }

  if ([int]$watchdog['hungStreak'] -ge 2) {
    $busyHang = @(Get-BusyAutopilotProcesses)
    if ($busyHang.Count -gt 0) {
      Write-Log ('Devin Desktop hung for ' + $watchdog['hungStreak'] + ' samples, but ' + $busyHang.Count + ' task process(es) are running; restart deferred')
      return
    }
    $streakCount = [int]$watchdog['hungStreak']
    Write-Log ('Devin Desktop hung for ' + $streakCount + ' samples; restarting')
    $null = Stop-DevinDesktop
    $watchdog['hungStreak'] = 0
    Save-WatchdogState $watchdog
    $null = Invoke-Kickoff -WaitForIdle $false
    return
  }

  $folder = Split-Path -Leaf $script:WorkspacePath

  $pState = ''
  $pStep = ''
  $pUpdatedAt = ''
  $progress = Read-JsonFile $script:ProgressPath
  if ($progress) {
    $pState = ([string](Get-JsonProp $progress 'state')).Trim().ToLowerInvariant()
    $pStep = ([string](Get-JsonProp $progress 'step')).Trim()
    $pUpdatedAt = ([string](Get-JsonProp $progress 'updatedAt')).Trim()
  }

  $lastKickoffOutcome = ([string]$watchdog['lastKickoffOutcome']).Trim().ToLowerInvariant()
  $lastKickoffUtcText = ([string]$watchdog['lastKickoffUtc']).Trim()
  $kickoffFailures = [int]$watchdog['kickoffFailures']
  $needsKickoff = $false
  $kickoffReason = ''
  if ($lastKickoffOutcome -eq 'failed') {
    $needsKickoff = $true
    $kickoffReason = 'lastKickoffOutcome is failed (failures=' + $kickoffFailures + ')'
  } elseif ([string]::IsNullOrWhiteSpace($lastKickoffUtcText) -and $pState -ne 'done' -and $pState -ne 'idle') {
    $needsKickoff = $true
    $kickoffReason = 'lastKickoffUtc is empty while progress state is "' + $pState + '"'
  }

  if ($needsKickoff) {
    if ($kickoffFailures -gt 3) {
      $lastAttemptUtc = Parse-UtcTimestamp ([string]$watchdog['lastKickoffAttemptUtc'])
      if ($null -ne $lastAttemptUtc) {
        $sinceAttemptMin = ($nowUtc - $lastAttemptUtc).TotalMinutes
        if ($sinceAttemptMin -lt 60) {
          Write-Log ('kickoff retry backed off (' + $kickoffFailures + ' consecutive failures; last attempt ' + [Math]::Round($sinceAttemptMin, 1) + 'm ago < 60m)')
          return
        }
      }
    }
    if ($kickoffFailures -ge 3) {
      $busyReset = @(Get-BusyAutopilotProcesses)
      if ($busyReset.Count -gt 0) {
        Write-Log ('kickoff reset deferred: ' + $busyReset.Count + ' task process(es) are running')
        return
      }
      Write-Log ('kickoff retry (' + $kickoffReason + '): performing full reset of Devin Desktop before relaunch')
      $null = Stop-DevinDesktop
      $null = Invoke-Kickoff -WaitForIdle $false
      return
    }
    Write-Log ('kickoff retry (' + $kickoffReason + '): calling Invoke-Kickoff')
    $null = Invoke-Kickoff -WaitForIdle $false
    return
  }

  $null = Close-ExtraDevinWindows $folder

  $window = [DevLoopWindows]::Find($folder)
  if ($window -eq [IntPtr]::Zero) {
    Write-Log 'no Devin Desktop window open; relaunching via kickoff'
    $null = Invoke-Kickoff -WaitForIdle $false
    return
  }

  if ($pState -eq 'idle' -and $pStep -match '(?i)daily merge cap') {
    $parsedUpdated = [DateTimeOffset]::MinValue
    if ([DateTimeOffset]::TryParse($pUpdatedAt, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeLocal, [ref]$parsedUpdated)) {
      if ($parsedUpdated.LocalDateTime.ToString('yyyy-MM-dd') -eq [DateTime]::Now.ToString('yyyy-MM-dd')) {
        Write-Log 'progress is idle on daily merge cap for today; skipping nudge'
        return
      }
    }
  }

  if ([int]$watchdog['consecutiveNudges'] -ge 6) {
    Restart-StuckDevin $watchdog 'autopilot unresponsive after 6 nudges with no new log activity'
    return
  }

  $sessionStartedUtc = Parse-UtcTimestamp ([string]$watchdog['sessionStartedUtc'])
  $sessionHasAge = $false
  $sessionAgeMin = 0.0
  if ($null -eq $sessionStartedUtc) {
    $watchdog['sessionStartedUtc'] = $nowUtc.ToString('o')
    Save-WatchdogState $watchdog
  } else {
    $sessionAgeMin = ($nowUtc - $sessionStartedUtc).TotalMinutes
    $sessionHasAge = $true
  }

  $rotationAttempted = $false
  if ($sessionHasAge -and $sessionAgeMin -ge $SessionMaxMinutes) {
    $recent3Min = ($null -ne $activity.newestWriteUtc -and ($nowUtc - $activity.newestWriteUtc).TotalMinutes -lt 3)
    if (-not $recent3Min) {
      $hardSoloPlan = Join-Path $PSScriptRoot 'solo-v3.md'
      $hardSoloState = Read-JsonFile (Join-Path $script:AutopilotDir 'solo-v3.json')
      $hardSoloPhase = ''
      if ($hardSoloState) { $hardSoloPhase = ([string](Get-JsonProp $hardSoloState 'phase')).Trim().ToLowerInvariant() }
      $hardPolling = ($pState -eq 'polling' -or $pState -eq 'done')
      if ($hardSoloState -and (Test-Path -LiteralPath $hardSoloPlan) -and $hardSoloPhase -ne 'polling' -and $hardSoloPhase -ne 'done') { $hardPolling = $false }
      $hardSkip = $false
      if ($hardPolling) {
        $hardWork = Test-WorkRemains
        if ($null -eq $hardWork -or -not $hardWork) { $hardSkip = $true }
      }
      $busyHard = @()
      if (-not $hardSkip) { $busyHard = @(Get-BusyAutopilotProcesses) }
      if (-not $hardSkip -and $busyHard.Count -eq 0) {
        $ageInt = [int][Math]::Round($sessionAgeMin)
        $rotationAttempted = $true
        if (Start-FreshDevinSession $window ('max age ' + $ageInt + ' min')) {
          return
        }
        if ($script:LastFreshSessionDeferred -or (Test-Stop)) { return }
      }
    }
  }

  $recentWork = ($null -ne $activity.newestWriteUtc -and ($nowUtc - $activity.newestWriteUtc).TotalMinutes -lt $IdleMinutes)
  if ($null -ne $activity.pendingApprovalUtc -and $recentWork) {
    Write-Log ('approval prompt from ' + $activity.pendingApprovalUtc.ToString('o') + ' looks stale: agent work seen ' + [Math]::Round(($nowUtc - $activity.newestWriteUtc).TotalMinutes, 1) + 'm ago; not recovering')
  } elseif ($null -ne $activity.pendingApprovalUtc) {
    $pendingMin = ($nowUtc - $activity.pendingApprovalUtc).TotalMinutes
    if ($pendingMin -ge $ApprovalMinutes) {
      $pendingKey = $activity.pendingApprovalUtc.ToString('o')
      if ([string]$watchdog['approvalPendingKey'] -ne $pendingKey) {
        $watchdog['approvalPendingKey'] = $pendingKey
        $watchdog['approvalFailures'] = 0
        Save-WatchdogState $watchdog
      }
      # A prompt that /bypass cannot clear (bypass already on, or a hung tool call that logged a prompt the
      # UI never shows) would otherwise block every later nudge; after repeated failures restart instead.
      if ([int]$watchdog['approvalFailures'] -ge $ApprovalRecoveryAttempts) {
        Restart-StuckDevin $watchdog ('approval pending for ' + [Math]::Round($pendingMin, 1) + 'm and ' + $watchdog['approvalFailures'] + ' recovery attempts failed')
        return
      }
      Write-Log ('approval pending for ' + [Math]::Round($pendingMin, 1) + 'm (>= ' + $ApprovalMinutes + 'm); recovering /bypass (attempt ' + ([int]$watchdog['approvalFailures'] + 1) + '/' + $ApprovalRecoveryAttempts + ')')
      $abort = ''
      if (-not (Set-DevinForeground $window)) {
        $abort = 'could not focus Devin window'
      } elseif (-not (Send-DevinBypassCommandSafe $window)) {
        $abort = '/bypass not confirmed or focus changed'
      } elseif (-not (Set-DevinForeground $window)) {
        $abort = 'lost focus after /bypass'
      } elseif (-not (Focus-DevinChatInput $window)) {
        $abort = 'focus changed before clear'
      } elseif (-not (Send-DevinTextSafe $window 'Bypass mode is on again. Continue where you left off.')) {
        $abort = 'focus changed before paste'
      }
      if ($abort) {
        $watchdog['approvalFailures'] = [int]$watchdog['approvalFailures'] + 1
        Save-WatchdogState $watchdog
        Write-Log ('approval recovery aborted: ' + $abort + ' (' + $watchdog['approvalFailures'] + '/' + $ApprovalRecoveryAttempts + ')')
        return
      }
      $watchdog['approvalFailures'] = 0
      Register-WatchdogNudge $watchdog 'approval' $activity.newestWriteUtc $nowUtc
      Write-Log ('sent approval recovery nudge (' + $watchdog['consecutiveNudges'] + '/6)')
      return
    }
  }

  $baselineUtc = $activity.newestWriteUtc
  if ($null -eq $baselineUtc) { $baselineUtc = Parse-UtcTimestamp ([string]$watchdog['lastKickoffUtc']) }
  if ($null -eq $baselineUtc) { $baselineUtc = Parse-UtcTimestamp ([string]$watchdog['firstSeenUtc']) }
  if ($null -eq $baselineUtc) { $baselineUtc = $nowUtc }

  $idleMin = ($nowUtc - $baselineUtc).TotalMinutes
  if ($idleMin -ge $IdleMinutes) {
    $soloPlan = Join-Path $PSScriptRoot 'solo-v3.md'
    $soloStatePath = Join-Path $script:AutopilotDir 'solo-v3.json'
    $soloState = Read-JsonFile $soloStatePath
    $soloPhase = ''
    if ($soloState) { $soloPhase = ([string](Get-JsonProp $soloState 'phase')).Trim().ToLowerInvariant() }
    $inPolling = ($pState -eq 'polling' -or $pState -eq 'done')
    if ($soloState -and (Test-Path -LiteralPath $soloPlan) -and $soloPhase -ne 'polling' -and $soloPhase -ne 'done') {
      $inPolling = $false
    }
    if ($inPolling) {
      $workRemains = Test-WorkRemains
      if ($null -eq $workRemains) { return }
      if (-not $workRemains) {
        Write-Log ('no log write for ' + [Math]::Round($idleMin, 1) + 'm while polling, and no open unparked ' + $Label + ' issues remain; idle')
        return
      }
    }
    # A long npm run verify, gate, packaging, or smoke run writes nothing to Devin's log; the agent is busy, not stuck.
    $busy = @(Get-BusyAutopilotProcesses)
    if ($busy.Count -gt 0) {
      Write-Log ('no log write for ' + [Math]::Round($idleMin, 1) + 'm, but ' + $busy.Count + ' task process(es) are running; not nudging')
      return
    }
    if (-not $rotationAttempted -and $sessionHasAge -and $sessionAgeMin -ge $SessionIdleRotateMinutes) {
      $ageInt = [int][Math]::Round($sessionAgeMin)
      $rotationAttempted = $true
      if (Start-FreshDevinSession $window ('idle, age ' + $ageInt + ' min')) {
        return
      }
      if ($script:LastFreshSessionDeferred -or (Test-Stop)) { return }
    }
    Write-Log ('no log write for ' + [Math]::Round($idleMin, 1) + 'm (>= ' + $IdleMinutes + 'm) while work remains; nudging')
    if (-not (Set-DevinForeground $window)) {
      Write-Log 'idle nudge aborted: could not focus Devin window'
      return
    }
    if (-not (Focus-DevinChatInput $window)) {
      Write-Log 'idle nudge aborted: focus changed before clear'
      return
    }
    $nudgeMessage = Get-AutopilotMessage -Nudge
    if (-not (Send-DevinTextSafe $window $nudgeMessage)) {
      Write-Log 'idle nudge aborted: focus changed before paste'
      return
    }
    Register-WatchdogNudge $watchdog 'idle' $activity.newestWriteUtc $nowUtc
    Write-Log ('sent idle nudge (' + $watchdog['consecutiveNudges'] + '/6)')
  }
}

function Initialize-TaskFolder {
  $service = New-Object -ComObject 'Schedule.Service'
  $rootFolder = $null
  try {
    $service.Connect()
    $rootFolder = $service.GetFolder('\')
    try { $null = $service.GetFolder('\TivanoDevLoop') }
    catch {
      try { $null = $rootFolder.CreateFolder('TivanoDevLoop') }
      catch { $null = $service.GetFolder('\TivanoDevLoop') }
    }
  } finally {
    if ($rootFolder) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($rootFolder) }
    [void][Runtime.InteropServices.Marshal]::ReleaseComObject($service)
  }
}

function Invoke-RegisterTask {
  if (-not (Test-Path -LiteralPath $script:PromptPath -PathType Leaf)) { throw 'autopilot.md is missing next to this script.' }
  if (-not (Test-Path -LiteralPath $script:WorkspacePath -PathType Container)) { throw '-Workspace must be an existing directory.' }
  $scriptPath = [IO.Path]::GetFullPath($PSCommandPath)
  $watchArgs = @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
    '-File', (Quote-Argument $scriptPath),
    '-Watch',
    '-Root', (Quote-Argument $script:WorkRoot),
    '-Workspace', (Quote-Argument $script:WorkspacePath),
    '-Repo', (Quote-Argument $Repo),
    '-Label', (Quote-Argument $Label),
    '-IdleMinutes', [string]$IdleMinutes,
    '-ApprovalMinutes', [string]$ApprovalMinutes,
    '-AutoParkStale', [string]$AutoParkStale,
    '-UserIdleSeconds', [string]$UserIdleSeconds,
    '-IntervalMinutes', [string]$IntervalMinutes,
    '-SessionIdleRotateMinutes', [string]$SessionIdleRotateMinutes,
    '-SessionMaxMinutes', [string]$SessionMaxMinutes,
    '-StrayApps', $(if (@($StrayApps | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) }).Count -gt 0) { Quote-Argument ((@($StrayApps) | ForEach-Object { [string]$_ }) -join ',') } else { 'none' }),
    '-OrphanMinutes', [string]$OrphanMinutes,
    '-ReapOrphanedTestApps', [string]$ReapOrphanedTestApps,
    '-SyncSource', (Quote-Argument $SyncSource),
    '-SyncTarget', (Quote-Argument $SyncTarget)
  )

  if (-not [string]::IsNullOrWhiteSpace($HydrogenLaneRoot)) { $watchArgs += @('-HydrogenLaneRoot', (Quote-Argument $HydrogenLaneRoot)) }
  if ($DevinMode -eq 'cli') {
    $watchArgs += @('-DevinMode', 'cli', '-DevinModel', (Quote-Argument $DevinModel), '-CliMaxRunMinutes', [string]$CliMaxRunMinutes)
    if (-not [string]::IsNullOrWhiteSpace($CliMissionPath)) { $watchArgs += @('-CliMissionPath', (Quote-Argument $CliMissionPath)) }
  }
  if (-not [string]::IsNullOrWhiteSpace($DevinCliPath)) { $watchArgs += @('-DevinCliPath', (Quote-Argument $DevinCliPath)) }
  $watchArgs += @('-CloudWeeklyCap', [string]$CloudWeeklyCap, '-CloudMaxOpenPrs', [string]$CloudMaxOpenPrs, '-CloudMaxRunMinutes', [string]$CloudMaxRunMinutes)
  if (-not [string]::IsNullOrWhiteSpace($CloudMissionPath)) { $watchArgs += @('-CloudMissionPath', (Quote-Argument $CloudMissionPath)) }
  Initialize-TaskFolder
  $action = New-ScheduledTaskAction -Execute $script:PowerShellExe -WorkingDirectory $script:WorkRoot -Argument ($watchArgs -join ' ')
  $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) `
    -LogonType Interactive -RunLevel Limited
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes)
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -MultipleInstances IgnoreNew -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
  $task = New-ScheduledTask -Action $action -Principal $principal -Trigger $trigger -Settings $settings
  Register-ScheduledTask -TaskName $script:TaskName -TaskPath $script:TaskPath -InputObject $task -Force | Out-Null
  # The per-issue runner would work and merge the same issues in parallel.
  $legacy = Get-ScheduledTask -TaskPath $script:TaskPath -TaskName 'run' -ErrorAction SilentlyContinue
  if ($legacy -and $legacy.State -ne 'Disabled') {
    if ($legacy.State -eq 'Running') { Stop-ScheduledTask -TaskPath $script:TaskPath -TaskName 'run' }
    $null = Disable-ScheduledTask -TaskPath $script:TaskPath -TaskName 'run'
    Write-Host 'Disabled the per-issue runner task run (autopilot replaces it).'
  }

  $registered = Get-ScheduledTask -TaskName $script:TaskName -TaskPath $script:TaskPath
  $info = Get-ScheduledTaskInfo -TaskName $script:TaskName -TaskPath $script:TaskPath
  Write-Log ('registered scheduled task ' + $script:TaskPath + $script:TaskName + ' every ' + $IntervalMinutes + 'm')
  [Console]::Out.WriteLine('Registered ' + $script:TaskPath + $script:TaskName + ' for ' + $registered.Principal.UserId + '.')
  [Console]::Out.WriteLine('  action:    ' + $registered.Actions[0].Execute + ' ' + $registered.Actions[0].Arguments)
  [Console]::Out.WriteLine('  trigger:   every ' + $IntervalMinutes + ' minutes, first run ' + $registered.Triggers[0].StartBoundary)
  [Console]::Out.WriteLine('  principal: LogonType Interactive, RunLevel Limited (runs while signed in; needed for GUI)')
  [Console]::Out.WriteLine('  limit:     30 minutes, MultipleInstances IgnoreNew, StartWhenAvailable')
  [Console]::Out.WriteLine('  log:       ' + $script:LogPath)
  [Console]::Out.WriteLine('  state:     ' + $script:WatchdogPath)
  [Console]::Out.WriteLine('  stop:      create ' + $script:StopPath + ' to stop watchdog ticks; delete it to resume')
  [Console]::Out.WriteLine('  next run:  ' + $info.NextRunTime)
}

function Invoke-UnregisterTask {
  $task = Get-ScheduledTask -TaskName $script:TaskName -TaskPath $script:TaskPath -ErrorAction SilentlyContinue
  if (-not $task) {
    [Console]::Out.WriteLine('No scheduled task ' + $script:TaskPath + $script:TaskName + ' is registered.')
    return
  }
  Unregister-ScheduledTask -TaskName $script:TaskName -TaskPath $script:TaskPath -Confirm:$false
  Write-Log ('unregistered scheduled task ' + $script:TaskPath + $script:TaskName)
  [Console]::Out.WriteLine('Removed scheduled task ' + $script:TaskPath + $script:TaskName + '; state and logs under ' + $script:WorkRoot + ' are left in place.')
}

try {
  if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Windows is required.' }
  $modeCount = @(@($Kickoff, $Watch, $Register, $Unregister) | Where-Object { $_ }).Count
  if ($modeCount -ne 1) { throw 'Specify exactly one mode switch: -Kickoff, -Watch, -Register, or -Unregister.' }
  if ([string]::IsNullOrWhiteSpace($Repo) -or $Repo -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { throw '-Repo must be owner/name.' }

  $script:WorkRoot = Get-AcceptancePath $Root
  Assert-OutsideGitCheckout $script:WorkRoot
  Assert-AcceptanceOutsideRepo $script:WorkRoot
  $script:StateDir = Join-Path $script:WorkRoot 'state'
  $script:LogsDir = Join-Path $script:StateDir 'logs'
  $script:AutopilotDir = Join-Path $script:WorkRoot 'autopilot'
  $script:StopPath = Join-Path $script:StateDir 'STOP'
  $script:ProgressPath = Join-Path $script:AutopilotDir 'progress.json'
  $script:WatchdogPath = Join-Path $script:AutopilotDir 'watchdog.json'
  $script:LogPath = Join-Path $script:LogsDir ('autopilot-' + [DateTime]::Now.ToString('yyyyMMdd') + '.log')

  if ($Watch -and (Test-Stop)) {
    [IO.Directory]::CreateDirectory($script:LogsDir) | Out-Null
    $null = Write-HealthSample
    exit 0
  }

  [IO.Directory]::CreateDirectory($script:WorkRoot) | Out-Null
  [IO.Directory]::CreateDirectory($script:LogsDir) | Out-Null
  [IO.Directory]::CreateDirectory($script:AutopilotDir) | Out-Null

  if ($Unregister) {
    Invoke-UnregisterTask
    exit 0
  }

  $script:WorkspacePath = Get-AcceptancePath $Workspace

  $redact = @($script:WorkRoot, $script:WorkspacePath, $env:USERPROFILE, $script:AcceptanceRepo, $SyncSource, $SyncTarget)
  $redactAll = @()
  foreach ($item in $redact) {
    if ([string]::IsNullOrWhiteSpace($item) -or $item.Length -lt 4) { continue }
    $redactAll += $item
    $redactAll += $item.Replace('\', '/')
  }
  if ($env:COMPUTERNAME -and $env:COMPUTERNAME.Length -ge 6) { $redactAll += $env:COMPUTERNAME }
  $script:Redactions = @($redactAll | Sort-Object -Unique | Sort-Object { $_.Length } -Descending)

  if ($Register) {
    Invoke-RegisterTask
    exit 0
  }
  if ($Kickoff -and $DevinMode -eq 'cli') {
    Invoke-CliTick
    exit 0
  }
  if ($Kickoff) {
    $outcome = Invoke-Kickoff -WaitForIdle $true
    if ($outcome -eq 'ok' -or $outcome -eq 'deferred') { exit 0 }
    exit 1
  }
  if ($Watch) {
    Invoke-WatchTick
    exit 0
  }
} catch {
  Write-Log ('autopilot error: ' + $_.Exception.Message)
  [Console]::Error.WriteLine('Start-DevinAutopilot failed: ' + $_.Exception.Message)
  exit 1
}
