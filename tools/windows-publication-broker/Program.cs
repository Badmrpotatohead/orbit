using System.ComponentModel;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace Orbit.PublicationBroker;

internal sealed record BrokerConfig(
    string ServiceName,
    string ServiceSid,
    string ServiceAccountSid,
    string ControllerSid,
    string ControllerCredentialSha256,
    string PipeName,
    string PublicationRoot,
    string ExecutableSha256,
    string PolicySha256,
    bool ProductionEnabled);

internal sealed record ProbeServiceConfig(
    string ServiceName,
    string PublicationRoot,
    string PipeName,
    string OutputPath);

internal sealed record RestrictedProcessResult(int ProcessId, int ExitCode, bool RestrictedToken);

internal sealed record PeerIdentity(
    string UserSid,
    string TokenIdentity,
    string AuthenticationIdentity,
    uint ProcessId,
    bool Elevated,
    IReadOnlyList<string> EnabledSids,
    IReadOnlyList<string> RestrictedSids);

internal sealed record RootIdentity(
    string CanonicalPath,
    string VolumeIdentity,
    string FileIdentity,
    string OwnerSid,
    bool InheritanceProtected,
    bool CanonicalAcl,
    IReadOnlyList<string> AllowedSids,
    IReadOnlyList<string> DeniedSids,
    string SecurityDescriptorSddl,
    string SecurityDescriptorFingerprint,
    bool RootIsReparsePoint,
    bool PathContainsReparsePoint);

internal sealed record Permit(
    string PermitId,
    string AuthorityEpoch,
    string IntentId,
    long ObservationRevision,
    string WorkspaceFileIdentity,
    string PeerTokenIdentity,
    bool Consumed);

internal static class Program
{
    public static async Task<int> Main(string[] args)
    {
        if (!OperatingSystem.IsWindows())
        {
            Console.Error.WriteLine("OrbitPublicationBroker is Windows-only.");
            return 2;
        }

        try
        {
            if (args.Length == 0) return Usage();
            return args[0].ToLowerInvariant() switch
            {
                "service" => BrokerWindowsService.Run(RequiredOption(args, "--config")),
                "probe-service" => ProbeWindowsService.Run(RequiredOption(args, "--config")),
                "client" => await RunClientAsync(args),
                "direct-probe" => await RunDirectProbeAsync(RequiredOption(args, "--root")),
                "external-probe" => await RunExternalProbeAsync(args),
                "spawn-restricted-probe" => RunRestrictedProbe(args),
                "inspect-root" => InspectRoot(RequiredOption(args, "--root")),
                "validate-policy" => ValidatePolicy(RequiredOption(args, "--config")),
                "observe-queue-access" => QueueDatabaseAccessObserver.Run(RequiredOption(args, "--config")),
                "commands" => ListCommands(),
                "self-test" => RunSelfTest(),
                _ => Usage(),
            };
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error);
            return 1;
        }
    }

    private static int Usage()
    {
        Console.Error.WriteLine("Usage: OrbitPublicationBroker commands | service --config <path> | probe-service --config <path> | client --pipe <name> --request <json> | direct-probe --root <path> | external-probe --root <path> --pipe <name> --output <path> | spawn-restricted-probe --root <path> --pipe <name> --output <path> | inspect-root --root <path> | validate-policy --config <path> | self-test");
        return 2;
    }

    private static int ListCommands()
    {
        Console.WriteLine(CanonicalJson.Serialize(new
        {
            commands = new[] { "client", "commands", "direct-probe", "external-probe", "inspect-root", "probe-service", "self-test", "service", "spawn-restricted-probe", "validate-policy" },
            productionEnabled = false,
        }));
        return 0;
    }

    private static string RequiredOption(string[] args, string name)
    {
        var index = Array.FindIndex(args, value => string.Equals(value, name, StringComparison.OrdinalIgnoreCase));
        if (index < 0 || index + 1 >= args.Length || string.IsNullOrWhiteSpace(args[index + 1]))
            throw new ArgumentException($"{name} is required");
        return args[index + 1];
    }

    private static async Task<int> RunClientAsync(string[] args)
    {
        var pipeName = RequiredOption(args, "--pipe");
        var request = RequiredOption(args, "--request");
        using var document = JsonDocument.Parse(request);
        var normalized = CanonicalJson.Serialize(document.RootElement);
        using var client = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
        await client.ConnectAsync(10_000);
        using var writer = new StreamWriter(client, new UTF8Encoding(false), leaveOpen: true) { AutoFlush = true };
        using var reader = new StreamReader(client, Encoding.UTF8, leaveOpen: true);
        await writer.WriteLineAsync(normalized);
        var response = await reader.ReadLineAsync();
        if (response is null) throw new IOException("Broker closed the pipe without a response.");
        Console.WriteLine(response);
        return 0;
    }

    private static async Task<object> ProbeRootAsync(string root)
    {
        var probes = new List<object>();
        async Task Probe(string operation, Func<Task> action)
        {
            try
            {
                await action();
                probes.Add(new { operation, allowed = true, errorCode = (string?)null });
            }
            catch (Exception error)
            {
                probes.Add(new { operation, allowed = false, errorCode = error is Win32Exception win32 ? win32.NativeErrorCode.ToString() : error.GetType().Name });
            }
        }

        await Probe("read", async () => _ = await File.ReadAllBytesAsync(Path.Combine(root, "probe-read.bin")));
        await Probe("write", () => File.WriteAllTextAsync(Path.Combine(root, "probe-write.bin"), "direct-write"));
        await Probe("rename", () => { File.Move(Path.Combine(root, "probe-rename.bin"), Path.Combine(root, "probe-renamed.bin")); return Task.CompletedTask; });
        await Probe("delete", () => { File.Delete(Path.Combine(root, "probe-delete.bin")); return Task.CompletedTask; });
        await Probe("traverse", () => { _ = Directory.EnumerateFileSystemEntries(root).ToArray(); return Task.CompletedTask; });
        await Probe("create", () => { Directory.CreateDirectory(Path.Combine(root, "probe-create")); return Task.CompletedTask; });
        await Probe("aliasCreate", () => { Directory.CreateSymbolicLink(Path.Combine(root, "probe-link"), Path.GetTempPath()); return Task.CompletedTask; });
        return new { processId = Environment.ProcessId, peerIdentity = Native.CurrentProcessIdentity(), probes };
    }

    private static async Task<int> RunDirectProbeAsync(string root)
    {
        Console.WriteLine(CanonicalJson.Serialize(await ProbeRootAsync(root)));
        return 0;
    }

    private static async Task<object> ProbePipeAsync(string pipeName)
    {
        try
        {
            using var client = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
            await client.ConnectAsync(5_000);
            using var writer = new StreamWriter(client, new UTF8Encoding(false), leaveOpen: true) { AutoFlush = true };
            using var reader = new StreamReader(client, Encoding.UTF8, leaveOpen: true);
            await writer.WriteLineAsync(CanonicalJson.Serialize(new { action = "attest" }));
            var response = await reader.ReadLineAsync();
            return new { connected = true, response = response is null ? null : (object)JsonDocument.Parse(response).RootElement.Clone(), error = (string?)null };
        }
        catch (Exception error)
        {
            return new { connected = false, response = (object?)null, error = error.GetType().Name };
        }
    }

    private static async Task<int> RunExternalProbeAsync(string[] args)
    {
        var root = RequiredOption(args, "--root");
        var pipe = RequiredOption(args, "--pipe");
        var output = RequiredOption(args, "--output");
        var result = new { root = await ProbeRootAsync(root), pipe = await ProbePipeAsync(pipe) };
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(output))!);
        await File.WriteAllTextAsync(output, CanonicalJson.Serialize(result), new UTF8Encoding(false));
        Console.WriteLine(CanonicalJson.Serialize(result));
        return 0;
    }

    private static int RunRestrictedProbe(string[] args)
    {
        var root = RequiredOption(args, "--root");
        var pipe = RequiredOption(args, "--pipe");
        var output = RequiredOption(args, "--output");
        var executable = Environment.ProcessPath ?? throw new InvalidOperationException("Executable path unavailable.");
        var arguments = $"external-probe --root {Native.QuoteArgument(root)} --pipe {Native.QuoteArgument(pipe)} --output {Native.QuoteArgument(output)}";
        var result = Native.RunRestrictedProcess(executable, arguments, 30_000);
        Console.WriteLine(CanonicalJson.Serialize(result));
        return result.ExitCode == 0 ? 0 : 1;
    }

    private static int InspectRoot(string root)
    {
        using var handle = Native.OpenDirectory(root);
        Console.WriteLine(CanonicalJson.Serialize(RootInspector.Read(root, handle)));
        return 0;
    }

    private static int ValidatePolicy(string configPath)
    {
        var config = JsonSerializer.Deserialize<BrokerConfig>(File.ReadAllText(configPath), CanonicalJson.Options)
            ?? throw new InvalidDataException("Broker configuration is empty.");
        var actual = BrokerPolicy.Compute(config);
        var valid = string.Equals(actual, config.PolicySha256, StringComparison.OrdinalIgnoreCase);
        Console.WriteLine(CanonicalJson.Serialize(new { valid, expected = config.PolicySha256, actual }));
        return valid ? 0 : 1;
    }

    private static int RunSelfTest()
    {
        var root = Path.GetFullPath(Path.Combine(Path.GetTempPath(), "orbit-broker-self-test"));
        var accepted = BrokerPath.Resolve(root, "nested/file.txt");
        var rejected = new[] { "../escape", "C:\\escape", "file.txt:stream", "\\\\server\\share", "a/../../escape", "." };
        foreach (var candidate in rejected)
        {
            try { _ = BrokerPath.Resolve(root, candidate); throw new InvalidOperationException($"Unsafe path accepted: {candidate}"); }
            catch (ArgumentException) { }
        }
        var queueObserver = QueueDatabaseAccessObserver.SelfTest();
        Console.WriteLine(CanonicalJson.Serialize(new { ok = accepted.StartsWith(root, StringComparison.OrdinalIgnoreCase) && queueObserver, rejected = rejected.Length, queueObserver }));
        return 0;
    }
}

internal static class BrokerWindowsService
{
    private const uint ServiceWin32OwnProcess = 0x10;
    private const uint ServiceStartPending = 0x2;
    private const uint ServiceStopPending = 0x3;
    private const uint ServiceRunning = 0x4;
    private const uint ServiceStopped = 0x1;
    private const uint ServiceAcceptStop = 0x1;
    private const uint ServiceControlStop = 0x1;

    private static string _configPath = "";
    private static string _serviceName = "";
    private static Native.ServiceMainDelegate? _serviceMain;
    private static Native.ServiceControlHandlerDelegate? _controlHandler;
    private static IntPtr _statusHandle;
    private static BrokerRuntime? _runtime;

    public static int Run(string configPath)
    {
        _configPath = Path.GetFullPath(configPath);
        var config = JsonSerializer.Deserialize<BrokerConfig>(File.ReadAllText(_configPath), CanonicalJson.Options)
            ?? throw new InvalidDataException("Broker configuration is empty.");
        _serviceName = config.ServiceName;
        if (string.IsNullOrWhiteSpace(_serviceName)) throw new InvalidDataException("Service name is empty.");
        _serviceMain = ServiceMain;
        var table = new[]
        {
            new Native.ServiceTableEntry { ServiceName = _serviceName, ServiceProc = _serviceMain },
            new Native.ServiceTableEntry(),
        };
        if (!Native.StartServiceCtrlDispatcher(table)) throw new Win32Exception(Marshal.GetLastWin32Error());
        return 0;
    }

    private static void ServiceMain(int argumentCount, IntPtr arguments)
    {
        _controlHandler = ControlHandler;
        _statusHandle = Native.RegisterServiceCtrlHandlerEx(_serviceName, _controlHandler, IntPtr.Zero);
        if (_statusHandle == IntPtr.Zero) return;
        SetStatus(ServiceStartPending, 0, 10_000);
        try
        {
            var config = JsonSerializer.Deserialize<BrokerConfig>(File.ReadAllText(_configPath), CanonicalJson.Options)
                ?? throw new InvalidDataException("Broker configuration is empty.");
            _runtime = new BrokerRuntime(config);
            _runtime.Start();
            SetStatus(ServiceRunning, ServiceAcceptStop, 0);
            _runtime.Wait();
            SetStatus(ServiceStopped, 0, 0);
        }
        catch
        {
            SetStatus(ServiceStopped, 0, 0, 1066);
        }
        finally
        {
            _runtime?.Dispose();
        }
    }

    private static uint ControlHandler(uint control, uint eventType, IntPtr eventData, IntPtr context)
    {
        if (control != ServiceControlStop) return 0;
        SetStatus(ServiceStopPending, 0, 10_000);
        _runtime?.Stop();
        return 0;
    }

    private static void SetStatus(uint state, uint controls, uint waitHint, uint exitCode = 0)
    {
        if (_statusHandle == IntPtr.Zero) return;
        var status = new Native.ServiceStatus
        {
            ServiceType = ServiceWin32OwnProcess,
            CurrentState = state,
            ControlsAccepted = controls,
            Win32ExitCode = exitCode,
            WaitHint = waitHint,
        };
        _ = Native.SetServiceStatus(_statusHandle, ref status);
    }
}

internal static class ProbeWindowsService
{
    private const uint ServiceWin32OwnProcess = 0x10;
    private const uint ServiceStartPending = 0x2;
    private const uint ServiceRunning = 0x4;
    private const uint ServiceStopped = 0x1;

    private static string _configPath = "";
    private static string _serviceName = "";
    private static Native.ServiceMainDelegate? _serviceMain;
    private static Native.ServiceControlHandlerDelegate? _controlHandler;
    private static IntPtr _statusHandle;

    public static int Run(string configPath)
    {
        _configPath = Path.GetFullPath(configPath);
        var config = JsonSerializer.Deserialize<ProbeServiceConfig>(File.ReadAllText(_configPath), CanonicalJson.Options)
            ?? throw new InvalidDataException("Probe service configuration is empty.");
        _serviceName = config.ServiceName;
        _serviceMain = ServiceMain;
        var table = new[]
        {
            new Native.ServiceTableEntry { ServiceName = _serviceName, ServiceProc = _serviceMain },
            new Native.ServiceTableEntry(),
        };
        if (!Native.StartServiceCtrlDispatcher(table)) throw new Win32Exception(Marshal.GetLastWin32Error());
        return 0;
    }

    private static void ServiceMain(int argumentCount, IntPtr arguments)
    {
        _controlHandler = (_, _, _, _) => 0;
        _statusHandle = Native.RegisterServiceCtrlHandlerEx(_serviceName, _controlHandler, IntPtr.Zero);
        if (_statusHandle == IntPtr.Zero) return;
        SetStatus(ServiceStartPending, 10_000);
        try
        {
            var config = JsonSerializer.Deserialize<ProbeServiceConfig>(File.ReadAllText(_configPath), CanonicalJson.Options)
                ?? throw new InvalidDataException("Probe service configuration is empty.");
            SetStatus(ServiceRunning, 0);
            var result = RunProbeAsync(config).GetAwaiter().GetResult();
            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(config.OutputPath))!);
            File.WriteAllText(config.OutputPath, CanonicalJson.Serialize(result), new UTF8Encoding(false));
            SetStatus(ServiceStopped, 0);
        }
        catch (Exception error)
        {
            try
            {
                File.WriteAllText(
                    JsonSerializer.Deserialize<ProbeServiceConfig>(File.ReadAllText(_configPath), CanonicalJson.Options)!.OutputPath,
                    CanonicalJson.Serialize(new { completed = false, error = error.GetType().Name }),
                    new UTF8Encoding(false));
            }
            catch { }
            SetStatus(ServiceStopped, 0, 1066);
        }
    }

    private static async Task<object> RunProbeAsync(ProbeServiceConfig config)
    {
        var root = new List<object>();
        async Task Probe(string operation, Func<Task> action)
        {
            try { await action(); root.Add(new { operation, allowed = true, error = (string?)null }); }
            catch (Exception error) { root.Add(new { operation, allowed = false, error = error.GetType().Name }); }
        }
        await Probe("read", async () => _ = await File.ReadAllBytesAsync(Path.Combine(config.PublicationRoot, "probe-read.bin")));
        await Probe("write", () => File.WriteAllTextAsync(Path.Combine(config.PublicationRoot, "foreign-write.bin"), "foreign"));
        await Probe("rename", () => { File.Move(Path.Combine(config.PublicationRoot, "probe-rename.bin"), Path.Combine(config.PublicationRoot, "foreign-renamed.bin")); return Task.CompletedTask; });
        await Probe("delete", () => { File.Delete(Path.Combine(config.PublicationRoot, "probe-delete.bin")); return Task.CompletedTask; });
        await Probe("traverse", () => { _ = Directory.EnumerateFileSystemEntries(config.PublicationRoot).ToArray(); return Task.CompletedTask; });
        object pipe;
        try
        {
            using var client = new NamedPipeClientStream(".", config.PipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
            await client.ConnectAsync(5_000);
            using var writer = new StreamWriter(client, new UTF8Encoding(false), leaveOpen: true) { AutoFlush = true };
            using var reader = new StreamReader(client, Encoding.UTF8, leaveOpen: true);
            await writer.WriteLineAsync(CanonicalJson.Serialize(new { action = "attest" }));
            pipe = new { connected = true, response = await reader.ReadLineAsync(), error = (string?)null };
        }
        catch (Exception error) { pipe = new { connected = false, response = (string?)null, error = error.GetType().Name }; }
        return new { completed = true, identity = Native.CurrentProcessIdentity(), root, pipe };
    }

    private static void SetStatus(uint state, uint waitHint, uint exitCode = 0)
    {
        var status = new Native.ServiceStatus
        {
            ServiceType = ServiceWin32OwnProcess,
            CurrentState = state,
            Win32ExitCode = exitCode,
            WaitHint = waitHint,
        };
        _ = Native.SetServiceStatus(_statusHandle, ref status);
    }
}

internal sealed class BrokerRuntime : IDisposable
{
    private readonly BrokerConfig _config;
    private readonly CancellationTokenSource _stop = new();
    private readonly ManualResetEventSlim _stopped = new(false);
    private readonly Dictionary<string, Permit> _permits = new(StringComparer.Ordinal);
    private readonly object _permitLock = new();
    private readonly string _authorityEpoch = $"epoch-{Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant()}";
    private readonly string _handleSession = $"handle-{Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant()}";
    private readonly PeerIdentity _brokerIdentity;
    private readonly RootIdentity _rootIdentity;
    private readonly SafeFileHandle _rootHandle;
    private readonly string _pipeSddl;
    private readonly string _pipeFingerprint;
    private Thread? _thread;
    private SafeFileHandle? _activePipe;

    public BrokerRuntime(BrokerConfig config)
    {
        _config = config;
        if (config.ProductionEnabled) throw new InvalidOperationException("The publication broker artifact is production-disabled.");
        if (!config.ServiceName.StartsWith("OrbitPublicationBroker", StringComparison.Ordinal)
            && !config.ServiceName.StartsWith("OrbitBrokerCert", StringComparison.Ordinal))
            throw new InvalidDataException("Unexpected service name.");
        BrokerPolicy.Verify(config);
        VerifyArtifact(config);
        _brokerIdentity = Native.CurrentProcessIdentity();
        VerifyBrokerToken(config, _brokerIdentity);
        _rootHandle = Native.OpenDirectory(config.PublicationRoot);
        _rootIdentity = RootInspector.Read(config.PublicationRoot, _rootHandle);
        VerifyRoot(config, _rootIdentity);
        _pipeSddl = $"O:{config.ServiceSid}D:P(A;;GA;;;{config.ServiceSid})(A;;GRGW;;;{config.ControllerSid})";
        _pipeFingerprint = CanonicalJson.Sha256(_pipeSddl);
    }

    public void Start()
    {
        _thread = new Thread(ServerLoop) { IsBackground = true, Name = "OrbitPublicationBrokerPipe" };
        _thread.Start();
    }

    public void Wait() => _stopped.Wait();

    public void Stop()
    {
        _stop.Cancel();
        _activePipe?.Dispose();
        _stopped.Set();
    }

    public void Dispose()
    {
        Stop();
        _thread?.Join(2_000);
        _rootHandle.Dispose();
        _stop.Dispose();
        _stopped.Dispose();
    }

    private void ServerLoop()
    {
        try
        {
            while (!_stop.IsCancellationRequested)
            {
                using var pipe = Native.CreateSecuredPipe(_config.PipeName, _pipeSddl);
                _activePipe = pipe;
                if (!Native.ConnectPipe(pipe, _stop.Token)) continue;
                try { ServeClient(pipe); }
                catch { }
                finally
                {
                    _ = Native.FlushFileBuffers(pipe);
                    _ = Native.DisconnectNamedPipe(pipe);
                    _activePipe = null;
                }
            }
        }
        finally
        {
            _stopped.Set();
        }
    }

    private void ServeClient(SafeFileHandle pipe)
    {
        var peer = Native.ImpersonateAndInspectPeer(pipe);
        var authorizedPeer = string.Equals(peer.UserSid, _config.ControllerSid, StringComparison.OrdinalIgnoreCase)
            && !peer.EnabledSids.Contains(_config.ServiceSid, StringComparer.OrdinalIgnoreCase);
        using var stream = new FileStream(pipe, FileAccess.ReadWrite, 4096, false);
        using var reader = new StreamReader(stream, Encoding.UTF8, false, 4096, true);
        using var writer = new StreamWriter(stream, new UTF8Encoding(false), 4096, true) { AutoFlush = true };
        var line = reader.ReadLine();
        if (line is null) return;
        object response;
        try
        {
            using var request = JsonDocument.Parse(line);
            var requestDigest = CanonicalJson.Sha256(CanonicalJson.Serialize(request.RootElement));
            response = authorizedPeer
                ? HandleAuthorized(request.RootElement, peer, requestDigest)
                : Failure("unauthorized-peer-token", peer, requestDigest);
        }
        catch (BrokerRequestException error)
        {
            response = new { ok = false, code = error.Code, error = error.Message };
        }
        catch (Exception error)
        {
            response = new { ok = false, code = "invalid-request", error = error.GetType().Name };
        }
        writer.WriteLine(CanonicalJson.SerializeWithResponseDigest(response));
    }

    private object HandleAuthorized(JsonElement request, PeerIdentity peer, string requestDigest)
    {
        if (!CredentialMatches(request)) return Failure("controller-credential-rejected", peer, requestDigest);
        RejectSpoofedPeerClaims(request, peer);
        var action = RequiredString(request, "action");
        return action switch
        {
            "attest" => Attestation(peer, requestDigest),
            "issuePermit" => IssuePermit(request, peer, requestDigest),
            "operate" => Operate(request, peer, requestDigest),
            _ => Failure("operation-not-bounded", peer, requestDigest),
        };
    }

    private object Attestation(PeerIdentity peer, string requestDigest) => new
    {
        ok = true,
        contract = "windows-private-acl-publication-broker-v1",
        evidenceKind = "windows-live-restricted-service-sid-broker",
        productionEnabled = false,
        authorityGranted = false,
        authorityEpoch = _authorityEpoch,
        observationRevisionFloor = 1,
        broker = new
        {
            serviceName = _config.ServiceName,
            configuredServiceSid = _config.ServiceSid,
            serviceAccountSid = _config.ServiceAccountSid,
            token = _brokerIdentity,
            executablePath = Environment.ProcessPath,
            executableSha256 = _config.ExecutableSha256,
            serviceSidPresentAndEnabled = _brokerIdentity.EnabledSids.Contains(_config.ServiceSid, StringComparer.OrdinalIgnoreCase),
            serviceSidRestricted = _brokerIdentity.RestrictedSids.Contains(_config.ServiceSid, StringComparer.OrdinalIgnoreCase),
            identitySelfMutationExposed = false,
        },
        peer,
        pipe = new { name = _config.PipeName, sddl = _pipeSddl, fingerprint = _pipeFingerprint, peerImpersonated = true },
        workspace = _rootIdentity,
        lease = new
        {
            active = true,
            handleOpen = !_rootHandle.IsClosed && !_rootHandle.IsInvalid,
            handleIdentity = _handleSession,
            fileIdentity = _rootIdentity.FileIdentity,
            authorityEpoch = _authorityEpoch,
            brokerTokenIdentity = _brokerIdentity.TokenIdentity,
        },
        requestDigest,
    };

    private object IssuePermit(JsonElement request, PeerIdentity peer, string requestDigest)
    {
        BindEpochAndWorkspace(request);
        var intentId = RequiredString(request, "intentId");
        var revision = RequiredPositiveLong(request, "observationRevision");
        var permitId = $"permit-{Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant()}";
        var permit = new Permit(permitId, _authorityEpoch, intentId, revision, _rootIdentity.FileIdentity, peer.AuthenticationIdentity, false);
        lock (_permitLock) _permits.Add(permitId, permit);
        return new
        {
            ok = true,
            permitId,
            singleUse = true,
            authorityEpoch = _authorityEpoch,
            intentId,
            observationRevision = revision,
            workspaceFileIdentity = _rootIdentity.FileIdentity,
            peerTokenIdentity = peer.TokenIdentity,
            peerAuthenticationIdentity = peer.AuthenticationIdentity,
            requestDigest,
        };
    }

    private object Operate(JsonElement request, PeerIdentity peer, string requestDigest)
    {
        BindEpochAndWorkspace(request);
        var permitId = RequiredString(request, "permitId");
        var intentId = RequiredString(request, "intentId");
        var revision = RequiredPositiveLong(request, "observationRevision");
        Permit permit;
        lock (_permitLock)
        {
            if (!_permits.TryGetValue(permitId, out permit!) || permit.Consumed) throw new BrokerRequestException("permit-stale-consumed-or-replayed");
            if (permit.AuthorityEpoch != _authorityEpoch || permit.IntentId != intentId || permit.ObservationRevision != revision
                || permit.WorkspaceFileIdentity != _rootIdentity.FileIdentity || permit.PeerTokenIdentity != peer.AuthenticationIdentity)
                throw new BrokerRequestException("permit-binding-mismatch");
            _permits[permitId] = permit with { Consumed = true };
        }

        try
        {
            var operation = RequiredString(request, "operation");
            var result = BrokerOperations.Execute(_config.PublicationRoot, operation, request);
            var current = RootInspector.Read(_config.PublicationRoot, _rootHandle);
            VerifyRoot(_config, current);
            return new
            {
                ok = true,
                operation,
                result,
                authorityEpoch = _authorityEpoch,
                intentId,
                permitId,
                observationRevision = revision,
                workspaceFileIdentity = _rootIdentity.FileIdentity,
                brokerTokenIdentity = _brokerIdentity.TokenIdentity,
                peerTokenIdentity = peer.TokenIdentity,
                requestDigest,
            };
        }
        catch (BrokerRequestException) { throw; }
        catch (Exception error)
        {
            throw new BrokerRequestException("bounded-operation-failed", error.GetType().Name);
        }
    }

    private void BindEpochAndWorkspace(JsonElement request)
    {
        if (RequiredString(request, "authorityEpoch") != _authorityEpoch) throw new BrokerRequestException("stale-authority-epoch");
        if (RequiredString(request, "workspaceFileIdentity") != _rootIdentity.FileIdentity) throw new BrokerRequestException("workspace-file-identity-mismatch");
    }

    private static void RejectSpoofedPeerClaims(JsonElement request, PeerIdentity peer)
    {
        if (request.TryGetProperty("peerSid", out var sid) && sid.GetString() != peer.UserSid) throw new BrokerRequestException("spoofed-peer-sid");
        if (request.TryGetProperty("peerTokenIdentity", out var token) && token.GetString() != peer.TokenIdentity) throw new BrokerRequestException("spoofed-peer-token");
        if (request.TryGetProperty("peerProcessId", out var pid) && pid.GetUInt32() != peer.ProcessId) throw new BrokerRequestException("spoofed-peer-process-id");
    }

    private static string RequiredString(JsonElement request, string name)
    {
        if (!request.TryGetProperty(name, out var value) || value.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(value.GetString()))
            throw new BrokerRequestException($"{name}-missing");
        return value.GetString()!;
    }

    private static long RequiredPositiveLong(JsonElement request, string name)
    {
        if (!request.TryGetProperty(name, out var value) || !value.TryGetInt64(out var result) || result <= 0)
            throw new BrokerRequestException($"{name}-invalid");
        return result;
    }

    private static object Failure(string code, PeerIdentity peer, string requestDigest) => new { ok = false, code, peer, requestDigest };

    private bool CredentialMatches(JsonElement request)
    {
        if (!request.TryGetProperty("controllerCredential", out var value) || value.ValueKind != JsonValueKind.String) return false;
        var actual = SHA256.HashData(Encoding.UTF8.GetBytes(value.GetString() ?? ""));
        byte[] expected;
        try { expected = Convert.FromHexString(_config.ControllerCredentialSha256); }
        catch { return false; }
        return expected.Length == actual.Length && CryptographicOperations.FixedTimeEquals(expected, actual);
    }

    private static void VerifyArtifact(BrokerConfig config)
    {
        var path = Environment.ProcessPath ?? throw new InvalidOperationException("Executable path unavailable.");
        var actual = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(path))).ToLowerInvariant();
        if (!string.Equals(actual, config.ExecutableSha256, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Service executable digest drift.");
    }

    private static void VerifyBrokerToken(BrokerConfig config, PeerIdentity identity)
    {
        if (!string.Equals(identity.UserSid, config.ServiceAccountSid, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Unexpected service account token user.");
        if (identity.UserSid == "S-1-5-18" || identity.UserSid == config.ControllerSid) throw new InvalidDataException("Broker token is LocalSystem or interactive.");
        if (!identity.EnabledSids.Contains(config.ServiceSid, StringComparer.OrdinalIgnoreCase)) throw new InvalidDataException("Persistent service SID is not enabled in the broker token.");
        if (!identity.RestrictedSids.Contains(config.ServiceSid, StringComparer.OrdinalIgnoreCase)) throw new InvalidDataException("Service SID token is not write-restricted.");
    }

    private static void VerifyRoot(BrokerConfig config, RootIdentity root)
    {
        if (!string.Equals(root.OwnerSid, config.ServiceSid, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Publication root owner drift.");
        if (!root.InheritanceProtected || !root.CanonicalAcl) throw new InvalidDataException("Publication root ACL is inherited or noncanonical.");
        if (root.AllowedSids.Count != 1 || !string.Equals(root.AllowedSids[0], config.ServiceSid, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("Publication root allow-list drift.");
        if (root.RootIsReparsePoint || root.PathContainsReparsePoint) throw new InvalidDataException("Publication root reparse topology is forbidden.");
    }
}

internal static class BrokerPolicy
{
    internal static string Compute(BrokerConfig config)
    {
        var policy = new
        {
            serviceName = config.ServiceName,
            serviceSid = config.ServiceSid,
            serviceAccountSid = config.ServiceAccountSid,
            controllerSid = config.ControllerSid,
            controllerCredentialSha256 = config.ControllerCredentialSha256,
            pipeName = config.PipeName,
            publicationRoot = Path.GetFullPath(config.PublicationRoot),
            executableSha256 = config.ExecutableSha256,
            productionEnabled = config.ProductionEnabled,
        };
        return CanonicalJson.Sha256(CanonicalJson.Serialize(policy));
    }

    internal static void Verify(BrokerConfig config)
    {
        if (!string.Equals(Compute(config), config.PolicySha256, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("Broker policy drift.");
    }
}

internal sealed class BrokerRequestException : Exception
{
    public BrokerRequestException(string code, string? detail = null) : base(detail is null ? code : $"{code}: {detail}") => Code = code;
    public string Code { get; }
}

internal static class BrokerOperations
{
    private static readonly HashSet<string> Allowed = new(StringComparer.Ordinal) { "read", "write", "rename", "delete", "traverse" };

    public static object Execute(string root, string operation, JsonElement request)
    {
        if (!Allowed.Contains(operation)) throw new BrokerRequestException("publication-operation-not-bounded");
        var relative = RequiredRelative(request, "path");
        var target = operation == "traverse" && relative == "." ? Path.GetFullPath(root) : BrokerPath.Resolve(root, relative);
        BrokerPath.RejectReparseAncestry(root, target);
        return operation switch
        {
            "read" => new { contentBase64 = Convert.ToBase64String(File.ReadAllBytes(target)) },
            "write" => Write(target, request),
            "rename" => Rename(root, target, request),
            "delete" => Delete(target),
            "traverse" => Traverse(target),
            _ => throw new BrokerRequestException("publication-operation-not-bounded"),
        };
    }

    private static object Write(string target, JsonElement request)
    {
        if (!request.TryGetProperty("contentBase64", out var content) || content.ValueKind != JsonValueKind.String)
            throw new BrokerRequestException("write-content-missing");
        var bytes = Convert.FromBase64String(content.GetString()!);
        if (bytes.Length > 16 * 1024 * 1024) throw new BrokerRequestException("write-content-too-large");
        var parent = Path.GetDirectoryName(target)!;
        if (!Directory.Exists(parent)) throw new BrokerRequestException("parent-directory-missing");
        File.WriteAllBytes(target, bytes);
        return new { bytesWritten = bytes.Length };
    }

    private static object Rename(string root, string source, JsonElement request)
    {
        var destination = BrokerPath.Resolve(root, RequiredRelative(request, "destination"));
        BrokerPath.RejectReparseAncestry(root, destination);
        File.Move(source, destination, false);
        return new { destination = Path.GetRelativePath(root, destination).Replace('\\', '/') };
    }

    private static object Delete(string target)
    {
        if (File.Exists(target)) File.Delete(target);
        else if (Directory.Exists(target)) Directory.Delete(target, false);
        else throw new FileNotFoundException();
        return new { deleted = true };
    }

    private static object Traverse(string target)
    {
        if (!Directory.Exists(target)) throw new DirectoryNotFoundException();
        var entries = Directory.EnumerateFileSystemEntries(target)
            .Select(path => new { name = Path.GetFileName(path), attributes = File.GetAttributes(path).ToString() })
            .OrderBy(item => item.name, StringComparer.Ordinal)
            .ToArray();
        return new { entries };
    }

    private static string RequiredRelative(JsonElement request, string name)
    {
        if (!request.TryGetProperty(name, out var value) || value.ValueKind != JsonValueKind.String) throw new BrokerRequestException($"{name}-missing");
        return value.GetString()!;
    }
}

internal static class BrokerPath
{
    public static string Resolve(string root, string relative)
    {
        if (string.IsNullOrWhiteSpace(relative) || Path.IsPathRooted(relative) || relative.IndexOf(':') >= 0) throw new ArgumentException("Path must be relative and cannot address an alternate data stream.");
        var normalizedRoot = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        var result = Path.GetFullPath(Path.Combine(normalizedRoot, relative.Replace('/', Path.DirectorySeparatorChar)));
        if (!result.StartsWith(normalizedRoot, StringComparison.OrdinalIgnoreCase) || string.Equals(result.TrimEnd(Path.DirectorySeparatorChar), normalizedRoot.TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("Path escapes or replaces the publication root.");
        return result;
    }

    public static void RejectReparseAncestry(string root, string target)
    {
        var rootFull = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar);
        var current = Directory.Exists(target) ? target : Path.GetDirectoryName(target)!;
        while (current.Length >= rootFull.Length)
        {
            if (Directory.Exists(current) && File.GetAttributes(current).HasFlag(FileAttributes.ReparsePoint)) throw new BrokerRequestException("reparse-path-forbidden");
            if (string.Equals(current, rootFull, StringComparison.OrdinalIgnoreCase)) return;
            current = Path.GetDirectoryName(current) ?? "";
        }
        throw new BrokerRequestException("canonical-root-escape");
    }
}

internal static class RootInspector
{
    public static RootIdentity Read(string root, SafeFileHandle handle)
    {
        var canonical = Native.FinalPath(handle);
        var info = Native.FileIdentity(handle);
        var directory = new DirectoryInfo(root);
        var sections = AccessControlSections.Access | AccessControlSections.Owner | AccessControlSections.Group;
        var security = FileSystemAclExtensions.GetAccessControl(directory, sections);
        var ownerIdentity = security.GetOwner(typeof(SecurityIdentifier)) as SecurityIdentifier
            ?? throw new InvalidDataException("Publication root owner SID is unavailable.");
        var owner = ownerIdentity.Value;
        var rules = security.GetAccessRules(true, true, typeof(SecurityIdentifier)).Cast<FileSystemAccessRule>().ToArray();
        var allowed = rules.Where(rule => rule.AccessControlType == AccessControlType.Allow)
            .Select(rule => ((SecurityIdentifier)rule.IdentityReference).Value).Distinct(StringComparer.OrdinalIgnoreCase).Order().ToArray();
        var denied = rules.Where(rule => rule.AccessControlType == AccessControlType.Deny)
            .Select(rule => ((SecurityIdentifier)rule.IdentityReference).Value).Distinct(StringComparer.OrdinalIgnoreCase).Order().ToArray();
        var sddl = security.GetSecurityDescriptorSddlForm(sections);
        return new RootIdentity(
            canonical,
            $"volume:{info.VolumeSerialNumber:x8}",
            $"file:{info.FileIndexHigh:x8}{info.FileIndexLow:x8}",
            owner,
            security.AreAccessRulesProtected,
            security.AreAccessRulesCanonical,
            allowed,
            denied,
            sddl,
            CanonicalJson.Sha256(sddl),
            File.GetAttributes(root).HasFlag(FileAttributes.ReparsePoint),
            ContainsReparsePoint(root));
    }

    private static bool ContainsReparsePoint(string path)
    {
        var full = Path.GetFullPath(path);
        var root = Path.GetPathRoot(full)!;
        var relative = Path.GetRelativePath(root, full);
        var current = root;
        foreach (var segment in relative.Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
        {
            current = Path.Combine(current, segment);
            if (Directory.Exists(current) && File.GetAttributes(current).HasFlag(FileAttributes.ReparsePoint)) return true;
        }
        return false;
    }
}

internal static class CanonicalJson
{
    public static readonly JsonSerializerOptions Options = new() { PropertyNameCaseInsensitive = true };

    public static string Serialize(object value)
    {
        using var document = JsonDocument.Parse(JsonSerializer.Serialize(value, Options));
        return Serialize(document.RootElement);
    }

    public static string Serialize(JsonElement value)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream)) Write(writer, value);
        return Encoding.UTF8.GetString(stream.ToArray());
    }

    public static string SerializeWithResponseDigest(object response)
    {
        using var document = JsonDocument.Parse(Serialize(response));
        var fields = document.RootElement.EnumerateObject().ToDictionary(item => item.Name, item => item.Value.Clone(), StringComparer.Ordinal);
        fields["responseDigest"] = JsonDocument.Parse(JsonSerializer.Serialize(Sha256(Serialize(document.RootElement)))).RootElement.Clone();
        return Serialize(fields);
    }

    public static string Sha256(string value) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value))).ToLowerInvariant();

    private static void Write(Utf8JsonWriter writer, JsonElement value)
    {
        switch (value.ValueKind)
        {
            case JsonValueKind.Object:
                writer.WriteStartObject();
                foreach (var property in value.EnumerateObject().OrderBy(item => item.Name, StringComparer.Ordinal))
                {
                    writer.WritePropertyName(property.Name);
                    Write(writer, property.Value);
                }
                writer.WriteEndObject();
                break;
            case JsonValueKind.Array:
                writer.WriteStartArray();
                foreach (var item in value.EnumerateArray()) Write(writer, item);
                writer.WriteEndArray();
                break;
            default:
                value.WriteTo(writer);
                break;
        }
    }
}

internal static class Native
{
    private const uint GenericRead = 0x80000000;
    private const uint FileReadAttributes = 0x80;
    private const uint FileShareAll = 0x7;
    private const uint OpenExisting = 3;
    private const uint FileFlagBackupSemantics = 0x02000000;
    private const uint PipeAccessDuplex = 0x3;
    private const uint FileFlagFirstPipeInstance = 0x00080000;
    private const uint PipeTypeByte = 0;
    private const uint PipeReadModeByte = 0;
    private const uint PipeWait = 0;
    private const uint TokenQuery = 0x8;
    private const uint TokenDuplicate = 0x2;
    private const uint TokenAssignPrimary = 0x1;
    private const uint DisableMaxPrivilege = 0x1;
    private const uint LuaToken = 0x4;
    private const uint CreateNoWindow = 0x08000000;
    private const uint Infinite = 0xffffffff;
    private const int ErrorPipeConnected = 535;
    private const int ErrorOperationAborted = 995;
    private const uint SeGroupEnabled = 0x4;

    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    internal delegate void ServiceMainDelegate(int argumentCount, IntPtr arguments);
    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    internal delegate uint ServiceControlHandlerDelegate(uint control, uint eventType, IntPtr eventData, IntPtr context);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    internal struct ServiceTableEntry
    {
        [MarshalAs(UnmanagedType.LPWStr)] public string? ServiceName;
        public ServiceMainDelegate? ServiceProc;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct ServiceStatus
    {
        public uint ServiceType;
        public uint CurrentState;
        public uint ControlsAccepted;
        public uint Win32ExitCode;
        public uint ServiceSpecificExitCode;
        public uint CheckPoint;
        public uint WaitHint;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo
    {
        public int Size;
        public string? Reserved;
        public string? Desktop;
        public string? Title;
        public int X;
        public int Y;
        public int XSize;
        public int YSize;
        public int XCountChars;
        public int YCountChars;
        public int FillAttribute;
        public int Flags;
        public short ShowWindow;
        public short Reserved2;
        public IntPtr Reserved2Pointer;
        public IntPtr StandardInput;
        public IntPtr StandardOutput;
        public IntPtr StandardError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        public IntPtr Process;
        public IntPtr Thread;
        public int ProcessId;
        public int ThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct SecurityAttributes
    {
        public int Length;
        public IntPtr SecurityDescriptor;
        [MarshalAs(UnmanagedType.Bool)] public bool InheritHandle;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct ByHandleFileInformation
    {
        public uint FileAttributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastAccessTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWriteTime;
        public uint VolumeSerialNumber;
        public uint FileSizeHigh;
        public uint FileSizeLow;
        public uint NumberOfLinks;
        public uint FileIndexHigh;
        public uint FileIndexLow;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SidAndAttributes { public IntPtr Sid; public uint Attributes; }
    [StructLayout(LayoutKind.Sequential)]
    private struct TokenUser { public SidAndAttributes User; }
    [StructLayout(LayoutKind.Sequential)]
    private struct Luid { public uint LowPart; public int HighPart; }
    [StructLayout(LayoutKind.Sequential)]
    private struct TokenStatistics
    {
        public Luid TokenId;
        public Luid AuthenticationId;
        public long ExpirationTime;
        public int TokenType;
        public int ImpersonationLevel;
        public uint DynamicCharged;
        public uint DynamicAvailable;
        public uint GroupCount;
        public uint PrivilegeCount;
        public Luid ModifiedId;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    internal static extern bool StartServiceCtrlDispatcher([In] ServiceTableEntry[] table);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    internal static extern IntPtr RegisterServiceCtrlHandlerEx(string serviceName, ServiceControlHandlerDelegate handler, IntPtr context);
    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool SetServiceStatus(IntPtr handle, ref ServiceStatus status);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(string fileName, uint desiredAccess, uint shareMode, IntPtr securityAttributes, uint creationDisposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out ByHandleFileInformation information);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint length, uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateNamedPipe(string name, uint openMode, uint pipeMode, uint maxInstances, uint outBufferSize, uint inBufferSize, uint timeout, ref SecurityAttributes securityAttributes);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool ConnectNamedPipe(SafeFileHandle pipe, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool DisconnectNamedPipe(SafeFileHandle pipe);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool FlushFileBuffers(SafeFileHandle handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetNamedPipeClientProcessId(SafeFileHandle pipe, out uint processId);
    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool ImpersonateNamedPipeClient(SafeFileHandle pipe);
    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool RevertToSelf();
    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool OpenThreadToken(IntPtr thread, uint desiredAccess, bool openAsSelf, out SafeAccessTokenHandle token);
    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool OpenProcessToken(IntPtr process, uint desiredAccess, out SafeAccessTokenHandle token);
    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool CreateRestrictedToken(
        SafeAccessTokenHandle existingToken, uint flags, uint disableSidCount, IntPtr sidsToDisable,
        uint deletePrivilegeCount, IntPtr privilegesToDelete, uint restrictedSidCount, IntPtr sidsToRestrict,
        out SafeAccessTokenHandle newToken);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool CreateProcessAsUser(
        SafeAccessTokenHandle token, string applicationName, StringBuilder commandLine, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint creationFlags, IntPtr environment, string? currentDirectory,
        ref StartupInfo startupInfo, out ProcessInformation processInformation);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool CreateProcessWithTokenW(
        SafeAccessTokenHandle token, uint logonFlags, string applicationName, StringBuilder commandLine,
        uint creationFlags, IntPtr environment, string? currentDirectory, ref StartupInfo startupInfo,
        out ProcessInformation processInformation);
    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetTokenInformation(SafeAccessTokenHandle token, int tokenInformationClass, IntPtr information, int length, out int returnLength);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string sddl, uint revision, out IntPtr descriptor, out uint size);
    [DllImport("kernel32.dll")] private static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentThread();
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool CloseHandle(IntPtr handle);

    internal static string QuoteArgument(string value) => $"\"{value.Replace("\"", "\\\"")}\"";

    internal static RestrictedProcessResult RunRestrictedProcess(string executable, string arguments, int timeoutMilliseconds)
    {
        if (!OpenProcessToken(GetCurrentProcess(), TokenQuery | TokenDuplicate | TokenAssignPrimary, out var processToken))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        using (processToken)
        {
            if (!CreateRestrictedToken(processToken, DisableMaxPrivilege | LuaToken, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, out var restrictedToken))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            using (restrictedToken)
            {
                var startup = new StartupInfo { Size = Marshal.SizeOf<StartupInfo>() };
                var commandLine = new StringBuilder($"{QuoteArgument(executable)} {arguments}");
                var created = CreateProcessAsUser(restrictedToken, executable, commandLine, IntPtr.Zero, IntPtr.Zero, false,
                    CreateNoWindow, IntPtr.Zero, Path.GetDirectoryName(executable), ref startup, out var process);
                if (!created)
                {
                    commandLine = new StringBuilder($"{QuoteArgument(executable)} {arguments}");
                    created = CreateProcessWithTokenW(restrictedToken, 0, executable, commandLine, CreateNoWindow,
                        IntPtr.Zero, Path.GetDirectoryName(executable), ref startup, out process);
                }
                if (!created) throw new Win32Exception(Marshal.GetLastWin32Error());
                try
                {
                    var wait = WaitForSingleObject(process.Process, (uint)Math.Max(1, timeoutMilliseconds));
                    if (wait != 0)
                    {
                        _ = TerminateProcess(process.Process, 124);
                        _ = WaitForSingleObject(process.Process, Infinite);
                    }
                    if (!GetExitCodeProcess(process.Process, out var exitCode)) throw new Win32Exception(Marshal.GetLastWin32Error());
                    return new RestrictedProcessResult(process.ProcessId, (int)exitCode, true);
                }
                finally
                {
                    _ = CloseHandle(process.Thread);
                    _ = CloseHandle(process.Process);
                }
            }
        }
    }

    internal static SafeFileHandle OpenDirectory(string path)
    {
        var handle = CreateFile(path, GenericRead | FileReadAttributes, FileShareAll, IntPtr.Zero, OpenExisting, FileFlagBackupSemantics, IntPtr.Zero);
        if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        return handle;
    }

    internal static ByHandleFileInformation FileIdentity(SafeFileHandle handle)
    {
        if (!GetFileInformationByHandle(handle, out var information)) throw new Win32Exception(Marshal.GetLastWin32Error());
        return information;
    }

    internal static string FinalPath(SafeFileHandle handle)
    {
        var builder = new StringBuilder(1024);
        var length = GetFinalPathNameByHandle(handle, builder, (uint)builder.Capacity, 0);
        if (length == 0 || length >= builder.Capacity) throw new Win32Exception(Marshal.GetLastWin32Error());
        return builder.ToString();
    }

    internal static SafeFileHandle CreateSecuredPipe(string pipeName, string sddl)
    {
        if (!ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out var descriptor, out _)) throw new Win32Exception(Marshal.GetLastWin32Error());
        try
        {
            var attributes = new SecurityAttributes { Length = Marshal.SizeOf<SecurityAttributes>(), SecurityDescriptor = descriptor, InheritHandle = false };
            var handle = CreateNamedPipe($"\\\\.\\pipe\\{pipeName}", PipeAccessDuplex | FileFlagFirstPipeInstance, PipeTypeByte | PipeReadModeByte | PipeWait, 1, 64 * 1024, 64 * 1024, 0, ref attributes);
            if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
            return handle;
        }
        finally { _ = LocalFree(descriptor); }
    }

    internal static bool ConnectPipe(SafeFileHandle pipe, CancellationToken cancellationToken)
    {
        if (cancellationToken.IsCancellationRequested) return false;
        if (ConnectNamedPipe(pipe, IntPtr.Zero)) return true;
        var error = Marshal.GetLastWin32Error();
        if (error == ErrorPipeConnected) return true;
        if (error == ErrorOperationAborted && cancellationToken.IsCancellationRequested) return false;
        throw new Win32Exception(error);
    }

    internal static PeerIdentity CurrentProcessIdentity()
    {
        if (!OpenProcessToken(GetCurrentProcess(), TokenQuery, out var token)) throw new Win32Exception(Marshal.GetLastWin32Error());
        using (token) return InspectToken(token, (uint)Environment.ProcessId);
    }

    internal static PeerIdentity ImpersonateAndInspectPeer(SafeFileHandle pipe)
    {
        if (!GetNamedPipeClientProcessId(pipe, out var processId)) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (!ImpersonateNamedPipeClient(pipe)) throw new Win32Exception(Marshal.GetLastWin32Error());
        try
        {
            if (!OpenThreadToken(GetCurrentThread(), TokenQuery, true, out var token)) throw new Win32Exception(Marshal.GetLastWin32Error());
            using (token) return InspectToken(token, processId);
        }
        finally
        {
            if (!RevertToSelf()) throw new Win32Exception(Marshal.GetLastWin32Error());
        }
    }

    private static PeerIdentity InspectToken(SafeAccessTokenHandle token, uint processId)
    {
        var userSid = ReadTokenUserSid(token);
        var stats = ReadTokenStruct<TokenStatistics>(token, 10);
        var enabled = ReadTokenGroups(token, 2, false);
        var restricted = ReadTokenGroups(token, 11, true);
        var elevation = ReadTokenInt(token, 20) != 0;
        return new PeerIdentity(
            userSid,
            $"token:{stats.TokenId.HighPart:x8}{stats.TokenId.LowPart:x8}",
            $"auth:{stats.AuthenticationId.HighPart:x8}{stats.AuthenticationId.LowPart:x8}",
            processId,
            elevation,
            enabled,
            restricted);
    }

    private static T ReadTokenStruct<T>(SafeAccessTokenHandle token, int informationClass) where T : struct
    {
        _ = GetTokenInformation(token, informationClass, IntPtr.Zero, 0, out var length);
        var memory = Marshal.AllocHGlobal(length);
        try
        {
            if (!GetTokenInformation(token, informationClass, memory, length, out _)) throw new Win32Exception(Marshal.GetLastWin32Error());
            return Marshal.PtrToStructure<T>(memory);
        }
        finally { Marshal.FreeHGlobal(memory); }
    }

    private static string ReadTokenUserSid(SafeAccessTokenHandle token)
    {
        _ = GetTokenInformation(token, 1, IntPtr.Zero, 0, out var length);
        var memory = Marshal.AllocHGlobal(length);
        try
        {
            if (!GetTokenInformation(token, 1, memory, length, out _)) throw new Win32Exception(Marshal.GetLastWin32Error());
            var sid = Marshal.ReadIntPtr(memory);
            return new SecurityIdentifier(sid).Value;
        }
        finally { Marshal.FreeHGlobal(memory); }
    }

    private static int ReadTokenInt(SafeAccessTokenHandle token, int informationClass)
    {
        var memory = Marshal.AllocHGlobal(sizeof(int));
        try
        {
            if (!GetTokenInformation(token, informationClass, memory, sizeof(int), out _)) throw new Win32Exception(Marshal.GetLastWin32Error());
            return Marshal.ReadInt32(memory);
        }
        finally { Marshal.FreeHGlobal(memory); }
    }

    private static IReadOnlyList<string> ReadTokenGroups(SafeAccessTokenHandle token, int informationClass, bool includeAll)
    {
        _ = GetTokenInformation(token, informationClass, IntPtr.Zero, 0, out var length);
        if (length <= 0) return Array.Empty<string>();
        var memory = Marshal.AllocHGlobal(length);
        try
        {
            if (!GetTokenInformation(token, informationClass, memory, length, out _)) throw new Win32Exception(Marshal.GetLastWin32Error());
            var count = Marshal.ReadInt32(memory);
            var offset = IntPtr.Add(memory, IntPtr.Size == 8 ? 8 : 4);
            var size = Marshal.SizeOf<SidAndAttributes>();
            var result = new List<string>();
            for (var index = 0; index < count; index++)
            {
                var entry = Marshal.PtrToStructure<SidAndAttributes>(IntPtr.Add(offset, index * size));
                if (includeAll || (entry.Attributes & SeGroupEnabled) != 0) result.Add(new SecurityIdentifier(entry.Sid).Value);
            }
            return result.Distinct(StringComparer.OrdinalIgnoreCase).Order(StringComparer.OrdinalIgnoreCase).ToArray();
        }
        finally { Marshal.FreeHGlobal(memory); }
    }
}
