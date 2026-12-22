$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public class OrbitCopySpace {
  [StructLayout(LayoutKind.Sequential)] struct StandardInfo {
    public long AllocationSize, EndOfFile;
    public uint NumberOfLinks;
    [MarshalAs(UnmanagedType.U1)] public bool DeletePending;
    [MarshalAs(UnmanagedType.U1)] public bool Directory;
  }
  [StructLayout(LayoutKind.Sequential)] struct CompressionInfo {
    public long CompressedFileSize;
    public ushort CompressionFormat;
    public byte CompressionUnitShift, ChunkShift, ClusterShift, Reserved1, Reserved2, Reserved3;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int infoClass, out StandardInfo info, uint size);
  [DllImport("kernel32.dll", EntryPoint="GetFileInformationByHandleEx", SetLastError=true)]
  static extern bool GetCompressionInfo(SafeFileHandle handle, int infoClass, out CompressionInfo info, uint size);
  public string path, error;
  public long? logicalBytes, reclaimableBytes;
  public static OrbitCopySpace Measure(string root, int maxEntries) {
    var result = new OrbitCopySpace { path=root, logicalBytes=0, reclaimableBytes=0 };
    try {
      var pending = new Stack<string>(); pending.Push(root); int entries=0;
      while (pending.Count > 0) {
        string path = pending.Pop();
        if (++entries > maxEntries) throw new IOException("Disk measurement exceeded the scan limit");
        var attributes = File.GetAttributes(path);
        if ((attributes & FileAttributes.ReparsePoint) != 0) continue;
        if ((attributes & FileAttributes.Directory) != 0) {
          foreach (var child in Directory.EnumerateFileSystemEntries(path)) pending.Push(child);
        } else {
          // No read access requested; sharing permits open/mapped packages.
          // OPEN_REPARSE_POINT also prevents a substituted file link being read.
          using (var handle = CreateFile(path, 0, 7, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero)) {
            StandardInfo info;
            if (handle.IsInvalid || !GetFileInformationByHandleEx(handle, 1, out info, (uint)Marshal.SizeOf(typeof(StandardInfo))))
              throw new IOException("Cannot measure file allocation: " + path, Marshal.GetLastWin32Error());
            result.logicalBytes += info.EndOfFile;
            if (info.NumberOfLinks == 1) {
              long allocated = info.AllocationSize;
              if ((attributes & (FileAttributes.Compressed | FileAttributes.SparseFile)) != 0) {
                CompressionInfo compression;
                if (!GetCompressionInfo(handle, 8, out compression, (uint)Marshal.SizeOf(typeof(CompressionInfo))))
                  throw new IOException("Cannot measure compressed/sparse allocation: " + path);
                allocated = compression.CompressedFileSize;
              }
              result.reclaimableBytes += allocated;
            }
          }
        }
      }
    } catch (Exception exception) {
      result.logicalBytes=null; result.reclaimableBytes=null; result.error=exception.Message;
    }
    return result;
  }
}
'@
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$results = @($request.paths | ForEach-Object { [OrbitCopySpace]::Measure($_, $request.maxEntries) })
ConvertTo-Json -InputObject $results -Compress
