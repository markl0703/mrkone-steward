# MRKOne Steward (Mark 2026-12-11, first in MRKOne TV): types a chat line into ACC, as if the steward typed it. ACC's broadcast API
# cannot send chat, but a spectator can type commands (/steward <code>, /tp5 <nr>, ...) in the in-game chat.
# Reads one JSON line per command on stdin: { "process": "AC2-Win64-Shipping", "open": 28, "text": "/tp5 12", "back": true }
# ("open" is the scan code of the key that opens the chat, 28 = Enter) and answers "ok" or "error: ..." per line.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class K {
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct U { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public U u; }
  [DllImport("user32.dll", SetLastError=true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  // The process that owns the window in front: keys only go out while that is the target (never into another program).
  public static uint FrontPid() { uint pid; GetWindowThreadProcessId(GetForegroundWindow(), out pid); return pid; }
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  const uint SCAN = 0x0008, UP = 0x0002, UNI = 0x0004;
  static void One(ushort vk, ushort scan, uint flags) {
    var i = new INPUT[1]; i[0].type = 1; i[0].u.ki = new KEYBDINPUT { wVk = vk, wScan = scan, dwFlags = flags };
    SendInput(1, i, Marshal.SizeOf(typeof(INPUT)));
  }
  public static void Scan(ushort scan) { One(0, scan, SCAN); System.Threading.Thread.Sleep(40); One(0, scan, SCAN | UP); }
  public static void Text(string s) { foreach (char c in s) { One(0, c, UNI); One(0, c, UNI | UP); System.Threading.Thread.Sleep(12); } }
  // Windows only lets a program bring another window to the front right after a key press of its own: a lone Alt does that.
  public static bool Front(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9);
    keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero);
    SetForegroundWindow(h);
    for (int i = 0; i < 25 && GetForegroundWindow() != h; i++) System.Threading.Thread.Sleep(20);
    return GetForegroundWindow() == h;
  }
}
'@
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::Out.WriteLine('ready'); [Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    $c = $line.Trim([char]0xFEFF).Trim() | ConvertFrom-Json
    $p = $(if ($c.pid) { Get-Process -Id $c.pid -ErrorAction SilentlyContinue } else { Get-Process -Name $c.process -ErrorAction SilentlyContinue }) | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | Select-Object -First 1
    if (-not $p) { throw 'ACC is not running' }
    $back = [K]::GetForegroundWindow()
    if (-not [K]::Front($p.MainWindowHandle)) { throw 'could not bring ACC to the front' }
    $own = [uint32]$p.Id
    function Assert-Front { if ([K]::FrontPid() -ne $own) { throw 'ACC is not the window in front: nothing typed' } }
    Start-Sleep -Milliseconds 120
    Assert-Front; [K]::Scan([uint16]$c.open)
    Start-Sleep -Milliseconds 250
    Assert-Front; [K]::Text([string]$c.text)
    Start-Sleep -Milliseconds 80
    Assert-Front; [K]::Scan(28)
    if ($c.back -and $back -ne [IntPtr]::Zero) { Start-Sleep -Milliseconds 150; [void][K]::Front($back) }
    [Console]::Out.WriteLine('ok')
  } catch { [Console]::Out.WriteLine('error: ' + $_.Exception.Message) }
  [Console]::Out.Flush()
}
