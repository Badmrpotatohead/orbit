param([Parameter(Mandatory=$true)][string]$PipeName)
$ErrorActionPreference = 'Stop'
# .NET creates each pipe instance with the user-only DACL. Node/libuv cannot
# supply SECURITY_ATTRIBUTES, and changing a client handle's ACL is denied.
Add-Type -ReferencedAssemblies System.Web.Extensions @'
using System;
using System.Collections.Concurrent;
using System.IO;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
public static class OrbitRunnerPipe {
  static readonly object outputLock = new object();
  static readonly ConcurrentDictionary<string, StreamWriter> writers = new ConcurrentDictionary<string, StreamWriter>();
  static readonly ConcurrentDictionary<string, NamedPipeServerStream> pipes = new ConcurrentDictionary<string, NamedPipeServerStream>();
  static string name;
  static volatile bool stopping;
  static void Emit(object value) {
    lock (outputLock) { Console.Out.WriteLine(new JavaScriptSerializer().Serialize(value)); Console.Out.Flush(); }
  }
  static NamedPipeServerStream Create() {
    var security = new PipeSecurity();
    security.SetAccessRuleProtection(true, false);
    security.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User, PipeAccessRights.FullControl, AccessControlType.Allow));
    return new NamedPipeServerStream(name, PipeDirection.InOut, 254, PipeTransmissionMode.Byte,
      PipeOptions.Asynchronous, 65536, 65536, security);
  }
  static async Task Serve(NamedPipeServerStream pipe) {
    string id = Guid.NewGuid().ToString("N");
    try {
      await pipe.WaitForConnectionAsync();
      if (stopping) return;
      pipes[id] = pipe;
      // Start the next accept before handling this connection. No poll/timer.
      var next = Create();
      var accepting = Serve(next);
      var writer = new StreamWriter(pipe, new System.Text.UTF8Encoding(false)) { AutoFlush = true };
      writers[id] = writer;
      Emit(new { type = "connected", id = id });
      var reader = new StreamReader(pipe, new System.Text.UTF8Encoding(false));
      while (!stopping) {
        string line = await reader.ReadLineAsync();
        if (line == null) break;
        if (line.Length > 16 * 1024 * 1024) break;
        Emit(new { type = "data", id = id, data = line });
      }
    } catch (IOException) { }
      catch (ObjectDisposedException) { }
    finally {
      StreamWriter oldWriter; NamedPipeServerStream oldPipe;
      writers.TryRemove(id, out oldWriter); pipes.TryRemove(id, out oldPipe);
      pipe.Dispose();
      Emit(new { type = "closed", id = id });
    }
  }
  public static void Run(string pipeName) {
    Console.InputEncoding = new System.Text.UTF8Encoding(false);
    Console.OutputEncoding = new System.Text.UTF8Encoding(false);
    name = pipeName;
    var pipe = Create();
    var serving = Serve(pipe);
    Emit(new { type = "ready" });
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      var frame = new JavaScriptSerializer().Deserialize<System.Collections.Generic.Dictionary<string, object>>(line);
      string id = (string)frame["id"];
      NamedPipeServerStream target;
      if (frame.ContainsKey("close")) { if (pipes.TryGetValue(id, out target)) target.Dispose(); continue; }
      StreamWriter writer;
      if (writers.TryGetValue(id, out writer)) {
        try { lock (writer) writer.WriteLine((string)frame["data"]); } catch (IOException) { }
      }
    }
    stopping = true;
    pipe.Dispose();
    foreach (var item in pipes.Values) item.Dispose();
  }
}
'@
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ($PipeName -notmatch ('^orbit-runner-' + [regex]::Escape($sid) + '-g[0-9]+$')) { throw 'Unexpected runner pipe name' }
[OrbitRunnerPipe]::Run($PipeName)
