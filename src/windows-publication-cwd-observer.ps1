param([string]$ProcessNames = '')

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

$Source = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class OrbitProcessCurrentDirectory {
    private const uint PROCESS_VM_READ = 0x0010;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_BASIC_INFORMATION {
        public IntPtr Reserved1;
        public IntPtr PebBaseAddress;
        public IntPtr Reserved2_0;
        public IntPtr Reserved2_1;
        public IntPtr UniqueProcessId;
        public IntPtr Reserved3;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inheritHandle, int processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, IntPtr size, out IntPtr read);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsWow64Process(IntPtr process, out bool wow64);

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(IntPtr process, int informationClass,
        ref PROCESS_BASIC_INFORMATION information, int informationLength, out int returnLength);

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(IntPtr process, int informationClass,
        ref IntPtr information, int informationLength, out int returnLength);

    private static byte[] ReadBytes(IntPtr process, long address, int count) {
        var buffer = new byte[count];
        IntPtr read;
        if (!ReadProcessMemory(process, new IntPtr(address), buffer, new IntPtr(count), out read) || read.ToInt64() != count) {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "read_process_memory");
        }
        return buffer;
    }

    private static long ReadPointer(IntPtr process, long address, int pointerSize) {
        var bytes = ReadBytes(process, address, pointerSize);
        return pointerSize == 8 ? BitConverter.ToInt64(bytes, 0) : BitConverter.ToUInt32(bytes, 0);
    }

    private static string ReadUnicodeString(IntPtr process, long address, int pointerSize) {
        var header = ReadBytes(process, address, pointerSize == 8 ? 16 : 8);
        int length = BitConverter.ToUInt16(header, 0);
        if (length < 0 || length > 32768 || (length % 2) != 0) throw new InvalidOperationException("invalid_unicode_length");
        long buffer = pointerSize == 8 ? BitConverter.ToInt64(header, 8) : BitConverter.ToUInt32(header, 4);
        if (buffer == 0 || length == 0) return String.Empty;
        return Encoding.Unicode.GetString(ReadBytes(process, buffer, length));
    }

    public static string Read(int pid) {
        if (!Environment.Is64BitProcess || RuntimeInformation.ProcessArchitecture != Architecture.X64) {
            throw new PlatformNotSupportedException("unsupported_observer_architecture");
        }
        IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, false, pid);
        if (process == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "open_process");
        try {
            bool wow64;
            if (!IsWow64Process(process, out wow64)) throw new Win32Exception(Marshal.GetLastWin32Error(), "is_wow64_process");
            long peb;
            int pointerSize;
            if (wow64) {
                IntPtr wowPeb = IntPtr.Zero;
                int returned;
                int status = NtQueryInformationProcess(process, 26, ref wowPeb, IntPtr.Size, out returned);
                if (status != 0 || wowPeb == IntPtr.Zero) throw new InvalidOperationException("wow64_peb_unavailable:" + status);
                peb = wowPeb.ToInt64();
                pointerSize = 4;
            } else {
                PROCESS_BASIC_INFORMATION basic = new PROCESS_BASIC_INFORMATION();
                int returned;
                int status = NtQueryInformationProcess(process, 0, ref basic, Marshal.SizeOf(basic), out returned);
                if (status != 0 || basic.PebBaseAddress == IntPtr.Zero) throw new InvalidOperationException("peb_unavailable:" + status);
                peb = basic.PebBaseAddress.ToInt64();
                pointerSize = 8;
            }
            long parameters = ReadPointer(process, peb + (pointerSize == 8 ? 0x20 : 0x10), pointerSize);
            if (parameters == 0) throw new InvalidOperationException("process_parameters_unavailable");
            return ReadUnicodeString(process, parameters + (pointerSize == 8 ? 0x38 : 0x24), pointerSize);
        } finally {
            CloseHandle(process);
        }
    }
}
'@

function Started-At($Process) {
  if (-not $Process.CreationDate) { return $null }
  return $Process.CreationDate.ToUniversalTime().ToString('o')
}

function Snapshot-Key($Process) {
  return ([string][int]$Process.ProcessId) + '|' + ([string](Started-At $Process))
}

$Architecture = [System.Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture.ToString().ToLowerInvariant()
$Processes = @()
$Inaccessible = @()
$Races = @()
$EnumerationComplete = $true
$StableEnumeration = $false
$AllowedProcessNames = @($ProcessNames -split ',' | ForEach-Object { $_.Trim().ToLowerInvariant() } | Where-Object { $_ })

function Select-Observed-Processes($Rows) {
  if ($AllowedProcessNames.Count -eq 0) { return @($Rows) }
  return @($Rows | Where-Object { $AllowedProcessNames -contains ([string]$_.Name).ToLowerInvariant() })
}

try {
  Add-Type -TypeDefinition $Source -Language CSharp -ErrorAction Stop
  $Before = @(Select-Observed-Processes @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop) | Sort-Object ProcessId)
  foreach ($Process in $Before) {
    $PidValue = [int]$Process.ProcessId
    $StartedAt = Started-At $Process
    if ($PidValue -le 0 -or -not $StartedAt) {
      $EnumerationComplete = $false
      $Inaccessible += [ordered]@{ pid = $PidValue; startedAt = $StartedAt; reason = 'unreadable_identity' }
      continue
    }
    try {
      $Cwd = [OrbitProcessCurrentDirectory]::Read($PidValue)
      if (-not $Cwd) { throw 'empty_current_directory' }
      $Processes += [ordered]@{ pid = $PidValue; startedAt = $StartedAt; name = [string]$Process.Name; commandLine = [string]$Process.CommandLine; cwd = $Cwd; status = 'observed' }
    } catch {
      $EnumerationComplete = $false
      $Message = [string]$_.Exception.Message
      $Reason = if ($Message -match '(?i)access is denied|open_process.*5') { 'access_denied' }
        elseif ($Message -match 'unsupported_observer_architecture') { 'unsupported_architecture' }
        else { 'cwd_unreadable' }
      $Inaccessible += [ordered]@{ pid = $PidValue; startedAt = $StartedAt; name = [string]$Process.Name; commandLine = [string]$Process.CommandLine; reason = $Reason; detail = $Message }
    }
  }
  $After = @(Select-Observed-Processes @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop) | Sort-Object ProcessId)
  $BeforeKeys = @($Before | ForEach-Object { Snapshot-Key $_ })
  $AfterKeys = @($After | ForEach-Object { Snapshot-Key $_ })
  $Changed = @($BeforeKeys + $AfterKeys | Group-Object | Where-Object { $_.Count -ne 2 } | ForEach-Object { $_.Name })
  $StableEnumeration = $Changed.Count -eq 0
  if (-not $StableEnumeration) {
    $EnumerationComplete = $false
    $Races = @($Changed | ForEach-Object {
      $Parts = $_ -split '\|', 2
      [ordered]@{ pid = [int]$Parts[0]; startedAt = $Parts[1]; reason = 'enumeration_changed' }
    })
  }
} catch {
  $EnumerationComplete = $false
  $Inaccessible += [ordered]@{ pid = $null; startedAt = $null; reason = 'observer_failure'; detail = [string]$_.Exception.Message }
}

$Result = [ordered]@{
  method = 'windows-native-peb-current-directory-v1'
  architecture = $Architecture
  enumerationComplete = $EnumerationComplete
  stableEnumeration = $StableEnumeration
  processes = @($Processes)
  inaccessibleProcesses = @($Inaccessible)
  processRaces = @($Races)
}
[Console]::Out.WriteLine(($Result | ConvertTo-Json -Compress -Depth 8))
