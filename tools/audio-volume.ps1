$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
class MMDeviceEnumeratorComObject { }

[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator
{
    int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
}

[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice
{
    int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
}

[ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionManager2
{
    int NotImpl1();
    int NotImpl2();
    int GetSessionEnumerator(out IAudioSessionEnumerator sessionEnum);
}

[ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionEnumerator
{
    int GetCount(out int count);
    int GetSession(int index, out IAudioSessionControl2 session);
}

[ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionControl2
{
    int GetState(out int state);
    int GetDisplayName(out IntPtr name);
    int SetDisplayName(string name, ref Guid eventContext);
    int GetIconPath(out IntPtr path);
    int SetIconPath(string path, ref Guid eventContext);
    int GetGroupingParam(out Guid param);
    int SetGroupingParam(ref Guid param, ref Guid eventContext);
    int RegisterAudioSessionNotification(IntPtr newNotifications);
    int UnregisterAudioSessionNotification(IntPtr newNotifications);
    int GetSessionIdentifier(out IntPtr retVal);
    int GetSessionInstanceIdentifier(out IntPtr retVal);
    int GetProcessId(out uint retVal);
    int IsSystemSoundsSession();
    int SetDuckingPreference(bool optOut);
}

[ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ISimpleAudioVolume
{
    int SetMasterVolume(float level, ref Guid eventContext);
    int GetMasterVolume(out float level);
    int SetMute(bool mute, ref Guid eventContext);
    int GetMute(out bool mute);
}

public static class VolBridge
{
    static ISimpleAudioVolume Find(uint pid)
    {
        var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
        IMMDevice dev;
        if (enumerator.GetDefaultAudioEndpoint(0, 1, out dev) != 0 || dev == null) return null;
        var iid = typeof(IAudioSessionManager2).GUID;
        object mgrObj;
        if (dev.Activate(ref iid, 1, IntPtr.Zero, out mgrObj) != 0 || mgrObj == null) return null;
        var mgr = (IAudioSessionManager2)mgrObj;
        IAudioSessionEnumerator sessions;
        if (mgr.GetSessionEnumerator(out sessions) != 0 || sessions == null) return null;
        int count;
        sessions.GetCount(out count);
        for (int i = 0; i < count; i++)
        {
            IAudioSessionControl2 ctl;
            if (sessions.GetSession(i, out ctl) != 0 || ctl == null) continue;
            uint p;
            if (ctl.GetProcessId(out p) != 0) continue;
            if (p == pid)
            {
                var vol = ctl as ISimpleAudioVolume;
                return vol;
            }
        }
        return null;
    }

    public static bool Set(uint pid, float level)
    {
        var v = Find(pid);
        if (v == null) return false;
        var ctx = Guid.Empty;
        return v.SetMasterVolume(level, ref ctx) == 0;
    }

    public static float Get(uint pid)
    {
        var v = Find(pid);
        if (v == null) return -1f;
        float level;
        if (v.GetMasterVolume(out level) != 0) return -1f;
        return level;
    }
}
"@

[Console]::Out.WriteLine('ready')
[Console]::Out.Flush()

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $line = $line.Trim()
    if ($line -eq '') { continue }
    if ($line -eq 'quit') { break }
    # 协议：set <seq> <pid> <0..1>  /  get <seq> <pid>
    # 回复：<payload>|<seq>   payload = ok / miss / 音量数字 / err:xxx
    $parts = $line.Split(' ')
    if ($parts.Length -lt 3) { [Console]::Out.WriteLine('err:bad|0'); [Console]::Out.Flush(); continue }
    $seq = $parts[1]
    $pidNum = 0
    if (-not [int]::TryParse($parts[2], [ref]$pidNum)) { [Console]::Out.WriteLine("err:pid|$seq"); [Console]::Out.Flush(); continue }
    if ($parts[0] -eq 'set') {
        if ($parts.Length -lt 4) { [Console]::Out.WriteLine("err:bad|$seq"); [Console]::Out.Flush(); continue }
        $lvl = 0.0
        if (-not [float]::TryParse($parts[3], [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$lvl)) { [Console]::Out.WriteLine("err:level|$seq"); [Console]::Out.Flush(); continue }
        if ($lvl -lt 0) { $lvl = 0 }
        if ($lvl -gt 1) { $lvl = 1 }
        try {
            $ok = [VolBridge]::Set([uint32]$pidNum, [float]$lvl)
            [Console]::Out.WriteLine($(if ($ok) { "ok|$seq" } else { "miss|$seq" }))
        } catch {
            [Console]::Out.WriteLine("err:" + $_.Exception.Message.Replace("`r", ' ').Replace("`n", ' ') + "|$seq")
        }
    } elseif ($parts[0] -eq 'get') {
        try {
            $v = [VolBridge]::Get([uint32]$pidNum)
            $txt = [string]::Format([System.Globalization.CultureInfo]::InvariantCulture, '{0:0.###}', $v)
            [Console]::Out.WriteLine("$txt|$seq")
        } catch {
            [Console]::Out.WriteLine("err:" + $_.Exception.Message.Replace("`r", ' ').Replace("`n", ' ') + "|$seq")
        }
    } else {
        [Console]::Out.WriteLine("err:cmd|$seq")
    }
    [Console]::Out.Flush()
}
