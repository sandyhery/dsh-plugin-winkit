<#
.SYNOPSIS
  List visible top-level windows (pid | title) on this Windows machine.

.DESCRIPTION
  Must run in the interactive desktop session — wrap it with run.ps1:
  ssh host "powershell -NoProfile -ExecutionPolicy Bypass -File C:/Users/me/winkit/run.ps1 -Script C:/Users/me/winkit/win.ps1"
#>
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public class WinkitWinEnum {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  public static List<string> List() {
    var r = new List<string>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(256);
      GetWindowText(h, sb, 256);
      var t = sb.ToString();
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (t.Length > 0) r.Add(pid + " | " + t);
      return true;
    }, IntPtr.Zero);
    return r;
  }
}
"@
[WinkitWinEnum]::List() | ForEach-Object { Write-Output $_ }
