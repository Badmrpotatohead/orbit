$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class OrbitConsoleObserver {
  private delegate bool WindowCallback(IntPtr window, IntPtr state);
  [DllImport("user32.dll")] private static extern bool EnumWindows(WindowCallback callback, IntPtr state);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] private static extern int GetClassName(IntPtr window, StringBuilder name, int capacity);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();

  public static long Foreground() { return GetForegroundWindow().ToInt64(); }
  public static string ForegroundOwner() {
    var window = GetForegroundWindow();
    if (window == IntPtr.Zero) return "none";
    var className = new StringBuilder(256);
    GetClassName(window, className, className.Capacity);
    uint pid;
    GetWindowThreadProcessId(window, out pid);
    string name = "unknown";
    try { name = Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant(); } catch {}
    return pid + "|" + className + "|" + name;
  }
  public static string[] VisibleConsoles() {
    var rows = new List<string>();
    EnumWindows((window, state) => {
      if (!IsWindowVisible(window)) return true;
      var className = new StringBuilder(256);
      GetClassName(window, className, className.Capacity);
      uint pid;
      GetWindowThreadProcessId(window, out pid);
      string name = "";
      try { name = Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant(); } catch {}
      var console = className.ToString() == "ConsoleWindowClass";
      var childHost = name == "git" || name == "cmd" || name == "powershell"
        || name == "pwsh" || name == "node" || name == "conhost" || name == "openconsole";
      if (console || childHost) rows.Add(window.ToInt64() + "|" + pid + "|" + className + "|" + name);
      return true;
    }, IntPtr.Zero);
    return rows.ToArray();
  }
}
'@
Add-Type -TypeDefinition $source
$windows = @([OrbitConsoleObserver]::VisibleConsoles() | ForEach-Object {
  $fields = $_ -split '\|', 4
  [pscustomobject]@{ handle = $fields[0]; pid = [int]$fields[1]; windowClass = $fields[2]; process = $fields[3] }
})
$processes = @($env:ORBIT_PROBE_PIDS -split ',' | Where-Object { $_ -match '^\d+$' } | ForEach-Object {
  $item = Get-Process -Id ([int]$_) -ErrorAction SilentlyContinue
  if ($item) { [pscustomobject]@{ pid = $item.Id; process = $item.ProcessName.ToLowerInvariant() } }
})
[pscustomobject]@{
  foreground = [OrbitConsoleObserver]::Foreground().ToString()
  foregroundOwner = [OrbitConsoleObserver]::ForegroundOwner()
  windows = $windows
  processes = $processes
} | ConvertTo-Json -Compress -Depth 4
