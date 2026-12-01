# Finds modal dialogs (Win32 class #32770) owned by Premiere Pro, prints their title and text,
# and with -Close presses the dialog's default/OK/Cancel button (or sends WM_CLOSE).
# A modal dialog blocks every script call to Premiere; this is the recovery tool.
#
#   powershell -NoProfile -File scripts/dismiss-dialog.ps1          list only
#   powershell -NoProfile -File scripts/dismiss-dialog.ps1 -Close   list and close
#   powershell -NoProfile -File scripts/dismiss-dialog.ps1 -Json    machine-readable list
#   powershell -NoProfile -File scripts/dismiss-dialog.ps1 -All     every visible Premiere window (diagnostics)
# Adobe's own dialogs are custom-drawn (no Win32 buttons): those are closed with WM_CLOSE, then Esc.
param([switch]$Close, [switch]$Json, [switch]$All)

Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public class PmcpDlg {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr p, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, StringBuilder l);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static string Text(IntPtr h) {
    int n = (int)SendMessage(h, 0x000E, IntPtr.Zero, IntPtr.Zero); // WM_GETTEXTLENGTH
    var s = new StringBuilder(Math.Max(n + 1, 1)); SendMessage(h, 0x000D, (IntPtr)(n + 1), s); return s.ToString(); }
  public static string Cls(IntPtr h) { var c = new StringBuilder(256); GetClassName(h, c, 256); return c.ToString(); }
  public static List<IntPtr> Dialogs(uint pid) {
    var r = new List<IntPtr>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid && IsWindowVisible(h) && Cls(h) == "#32770") r.Add(h); return true; }, IntPtr.Zero);
    return r; }
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  public static List<IntPtr> Visible(uint pid) {
    var r = new List<IntPtr>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid && IsWindowVisible(h)) r.Add(h); return true; }, IntPtr.Zero);
    return r; }
  public static List<IntPtr> Children(IntPtr parent) {
    var r = new List<IntPtr>(); EnumChildWindows(parent, (h, l) => { r.Add(h); return true; }, IntPtr.Zero); return r; }
}
"@

$p = Get-Process -Name 'Adobe Premiere Pro' -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $p) { if ($Json) { '[]' } else { 'Premiere Pro is not running.' }; exit 1 }

if ($All) {
  foreach ($h in [PmcpDlg]::Visible([uint32]$p.Id)) { "{0} | {1} | enabled={2}" -f [PmcpDlg]::Cls($h), [PmcpDlg]::Text($h), [PmcpDlg]::IsWindowEnabled($h) }
  exit 0
}

$found = @()
foreach ($h in [PmcpDlg]::Dialogs([uint32]$p.Id)) {
  $title = [PmcpDlg]::Text($h)
  $texts = @(); $buttons = @()
  foreach ($c in [PmcpDlg]::Children($h)) {
    $cls = [PmcpDlg]::Cls($c); $t = [PmcpDlg]::Text($c)
    if ($cls -eq 'Button') { $buttons += [pscustomobject]@{ handle = $c; text = $t } }
    elseif ($t) { $texts += $t }
  }
  $entry = [pscustomobject]@{ title = $title; text = ($texts -join ' / '); buttons = @($buttons | ForEach-Object { $_.text }) }
  if ($Close) {
    # Prefer a button that dismisses without accepting anything risky.
    $pick = $null
    foreach ($want in '^&?OK$', '^&?Cancel$', '^&?Close$', '^&?No$', '^&?Skip') {
      $pick = $buttons | Where-Object { $_.text -match $want } | Select-Object -First 1
      if ($pick) { break }
    }
    if ($pick) { [void][PmcpDlg]::PostMessage($pick.handle, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero); $entry | Add-Member closed_with $pick.text }
    else {
      [void][PmcpDlg]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
      Start-Sleep -Milliseconds 800
      if ([PmcpDlg]::IsWindow($h) -and [PmcpDlg]::IsWindowVisible($h)) {
        [void][PmcpDlg]::SetForegroundWindow($h); Start-Sleep -Milliseconds 300
        (New-Object -ComObject WScript.Shell).SendKeys('{ESC}')
        $entry | Add-Member closed_with 'WM_CLOSE + Esc'
      } else { $entry | Add-Member closed_with 'WM_CLOSE' }
    }
  }
  $found += $entry
}

if ($Json) { ConvertTo-Json -InputObject @($found) -Depth 4 -Compress }
elseif (-not $found.Count) { 'No modal dialog is open in Premiere Pro.' }
else { $found | Format-List }
