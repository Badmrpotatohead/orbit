using System.Collections.Concurrent;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Diagnostics.Tracing;
using Microsoft.Diagnostics.Tracing.Parsers;
using Microsoft.Diagnostics.Tracing.Session;

namespace Orbit.PublicationBroker;

internal sealed record QueueDatabaseObserverConfig(
    string SessionName,
    string ReadyPath,
    string StopPath,
    string ResultPath,
    string QueueDatabasePath,
    int ControllerProcessId,
    IReadOnlyList<string> CertificationExecutableRoots);

internal static class QueueDatabaseAccessObserver
{
    private sealed record ProcessIdentity(int ParentProcessId, string ImagePath);
    private sealed record AccessObservation(int ProcessId, string ProcessIdentitySha256, string Operation, string TargetPathSha256, bool CertificationProcess, bool Mutation);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint QueryDosDevice(string deviceName, StringBuilder targetPath, int maximumLength);

    public static bool SelfTest()
    {
        var processes = new ConcurrentDictionary<int, ProcessIdentity>();
        processes[200] = new ProcessIdentity(100, "c:\\windows\\system32\\cmd.exe");
        processes[300] = new ProcessIdentity(4, "c:\\programdata\\orbit\\publication-broker-certification\\fixture\\broker.exe");
        var roots = new[] { "c:\\programdata\\orbit\\publication-broker-certification\\fixture" };
        return IsCertificationProcess(100, "c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe", 100, roots, processes)
            && IsCertificationProcess(200, "c:\\windows\\system32\\cmd.exe", 100, roots, processes)
            && IsCertificationProcess(300, processes[300].ImagePath, 100, roots, processes)
            && !IsCertificationProcess(400, "c:\\program files\\orbit\\orbit.exe", 100, roots, processes)
            && IsMutation("write") && !IsMutation("read");
    }

    public static int Run(string configPath)
    {
        var config = JsonSerializer.Deserialize<QueueDatabaseObserverConfig>(File.ReadAllText(configPath), CanonicalJson.Options)
            ?? throw new InvalidDataException("Queue database observer configuration is empty.");
        Validate(config);

        var targets = BuildTargetSet(config.QueueDatabasePath);
        var executableRoots = config.CertificationExecutableRoots.Select(NormalizePath).ToArray();
        var processes = new ConcurrentDictionary<int, ProcessIdentity>();
        var observations = new ConcurrentQueue<AccessObservation>();
        var attributionComplete = 1;
        var timedOut = 0;
        var started = false;
        var stopped = false;
        var eventsLost = int.MaxValue;

        using (var session = new TraceEventSession(config.SessionName))
        {
            session.StopOnDispose = true;
            session.EnableKernelProvider(
                KernelTraceEventParser.Keywords.Process |
                KernelTraceEventParser.Keywords.FileIO |
                KernelTraceEventParser.Keywords.FileIOInit);
            session.Source.Kernel.ProcessStart += data =>
            {
                processes[data.ProcessID] = new ProcessIdentity(data.ParentID, NormalizePath(data.ImageFileName));
            };
            session.Source.Kernel.All += data =>
            {
                var operation = FileOperation(data.EventName);
                if (operation is null) return;
                var path = EventPath(data);
                if (path is null) return;
                var normalized = NormalizePath(path);
                var targetDigest = targets
                    .Where(value => string.Equals(value.Path, normalized, StringComparison.OrdinalIgnoreCase))
                    .Select(value => value.Digest)
                    .FirstOrDefault();
                if (targetDigest is null) return;
                if (data.ProcessID <= 0) Interlocked.Exchange(ref attributionComplete, 0);
                var identity = ResolveProcessIdentity(data.ProcessID, data.ProcessName, processes);
                var certificationProcess = IsCertificationProcess(data.ProcessID, identity, config.ControllerProcessId, executableRoots, processes);
                observations.Enqueue(new AccessObservation(
                    data.ProcessID,
                    Sha256(identity),
                    operation,
                    targetDigest,
                    certificationProcess,
                    IsMutation(operation)));
            };

            started = true;
            File.WriteAllText(config.ReadyPath, "ready", new UTF8Encoding(false));

            var stopWatcher = Task.Run(() =>
            {
                var clock = Stopwatch.StartNew();
                while (!File.Exists(config.StopPath) && clock.Elapsed.TotalMinutes < 30) Thread.Sleep(50);
                if (!File.Exists(config.StopPath)) Interlocked.Exchange(ref timedOut, 1);
                session.Source.StopProcessing();
            });
            session.Source.Process();
            stopWatcher.GetAwaiter().GetResult();
            eventsLost = session.EventsLost;
            stopped = true;
        }

        var captured = observations.ToArray();
        var certificationAccesses = captured.Where(value => value.CertificationProcess).ToArray();
        var certificationMutations = certificationAccesses.Where(value => value.Mutation).ToArray();
        var unrelatedAccesses = captured.Where(value => !value.CertificationProcess).ToArray();
        var complete = started && stopped && timedOut == 0 && eventsLost == 0 && attributionComplete == 1;
        var result = new
        {
            observerKind = "windows-kernel-etw-fileio-v1",
            started,
            stopped,
            timedOut = timedOut != 0,
            eventsLost,
            attributionComplete = attributionComplete == 1,
            targetPathDigests = targets.Select(value => value.Digest).Order(StringComparer.Ordinal).ToArray(),
            controllerProcessId = config.ControllerProcessId,
            certificationExecutableRootDigests = executableRoots.Select(Sha256).Order(StringComparer.Ordinal).ToArray(),
            brokerOrCertificationAccessCount = certificationAccesses.Length,
            brokerOrCertificationMutationCount = certificationMutations.Length,
            brokerOrCertificationAccessed = certificationAccesses.Length != 0,
            brokerOrCertificationMutated = certificationMutations.Length != 0,
            unrelatedAccessCount = unrelatedAccesses.Length,
            unrelatedMutationCount = unrelatedAccesses.Count(value => value.Mutation),
            unrelatedActivityObserved = unrelatedAccesses.Length != 0,
            observationsDigest = Sha256(CanonicalJson.Serialize(captured)),
            complete,
        };
        File.WriteAllText(config.ResultPath, CanonicalJson.Serialize(result), new UTF8Encoding(false));
        Console.WriteLine(CanonicalJson.Serialize(result));
        return complete && certificationAccesses.Length == 0 ? 0 : 1;
    }

    private static void Validate(QueueDatabaseObserverConfig config)
    {
        if (string.IsNullOrWhiteSpace(config.SessionName)) throw new InvalidDataException("Observer session name is required.");
        if (string.IsNullOrWhiteSpace(config.QueueDatabasePath)) throw new InvalidDataException("Queue database path is required.");
        if (config.ControllerProcessId <= 0) throw new InvalidDataException("Controller process ID is required.");
        if (config.CertificationExecutableRoots.Count == 0) throw new InvalidDataException("Certification executable roots are required.");
        foreach (var path in new[] { config.ReadyPath, config.StopPath, config.ResultPath })
        {
            if (string.IsNullOrWhiteSpace(path)) throw new InvalidDataException("Observer control paths are required.");
        }
    }

    private static IReadOnlyList<(string Path, string Digest)> BuildTargetSet(string queueDatabasePath)
    {
        var paths = new[] { queueDatabasePath, queueDatabasePath + "-wal", queueDatabasePath + "-shm", queueDatabasePath + "-journal" };
        var targets = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var path in paths)
        {
            var normalized = NormalizePath(path);
            targets[normalized] = Sha256(normalized);
            var devicePath = ToDevicePath(normalized);
            if (devicePath is not null) targets[devicePath] = Sha256(normalized);
        }
        return targets.Select(value => (value.Key, value.Value)).ToArray();
    }

    private static string? ToDevicePath(string path)
    {
        if (path.Length < 3 || path[1] != ':') return null;
        var output = new StringBuilder(32768);
        if (QueryDosDevice(path[..2], output, output.Capacity) == 0) return null;
        var mapping = output.ToString().Split('\0', StringSplitOptions.RemoveEmptyEntries).FirstOrDefault();
        return mapping is null ? null : NormalizePath(mapping + path[2..]);
    }

    private static string? EventPath(TraceEvent data)
    {
        foreach (var name in new[] { "OpenPath", "FileName" })
        {
            try
            {
                var value = data.PayloadByName(name)?.ToString();
                if (!string.IsNullOrWhiteSpace(value)) return value;
            }
            catch (ArgumentException) { }
        }
        return null;
    }

    private static string? FileOperation(string eventName)
    {
        var operation = eventName.Replace("FileIO/", "", StringComparison.OrdinalIgnoreCase);
        return operation.ToLowerInvariant() switch
        {
            "create" => "create",
            "read" => "read",
            "write" => "write",
            "setinfo" => "set-info",
            "delete" => "delete",
            "rename" => "rename",
            "flush" => "flush",
            "cleanup" => "cleanup",
            "close" => "close",
            _ => null,
        };
    }

    private static bool IsMutation(string operation) => operation is "write" or "set-info" or "delete" or "rename" or "flush";

    private static string ResolveProcessIdentity(int processId, string eventProcessName, ConcurrentDictionary<int, ProcessIdentity> processes)
    {
        if (processes.TryGetValue(processId, out var known) && !string.IsNullOrWhiteSpace(known.ImagePath)) return known.ImagePath;
        try
        {
            using var process = Process.GetProcessById(processId);
            var imagePath = NormalizePath(process.MainModule?.FileName ?? process.ProcessName);
            processes.TryAdd(processId, new ProcessIdentity(0, imagePath));
            return imagePath;
        }
        catch
        {
            return string.IsNullOrWhiteSpace(eventProcessName) ? $"pid:{processId}" : eventProcessName.ToLowerInvariant();
        }
    }

    private static bool IsCertificationProcess(
        int processId,
        string imagePath,
        int controllerProcessId,
        IReadOnlyList<string> executableRoots,
        ConcurrentDictionary<int, ProcessIdentity> processes)
    {
        var executableName = Path.GetFileName(imagePath);
        if (processId == controllerProcessId
            || string.Equals(executableName, "OrbitPublicationBroker.exe", StringComparison.OrdinalIgnoreCase)
            || string.Equals(imagePath, "OrbitPublicationBroker", StringComparison.OrdinalIgnoreCase)
            || executableRoots.Any(root => IsWithin(imagePath, root))) return true;
        var current = processId;
        var visited = new HashSet<int>();
        while (current > 0 && visited.Add(current) && processes.TryGetValue(current, out var identity))
        {
            if (identity.ParentProcessId == controllerProcessId) return true;
            current = identity.ParentProcessId;
        }
        return false;
    }

    private static bool IsWithin(string path, string root)
    {
        var prefix = root.TrimEnd('\\') + "\\";
        return path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) || string.Equals(path, root, StringComparison.OrdinalIgnoreCase);
    }

    private static string NormalizePath(string value)
    {
        var normalized = value.Trim().Replace('/', '\\');
        if (normalized.StartsWith("\\\\?\\", StringComparison.Ordinal)) normalized = normalized[4..];
        return normalized.TrimEnd('\\').ToLowerInvariant();
    }

    private static string Sha256(string value) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value))).ToLowerInvariant();
}
