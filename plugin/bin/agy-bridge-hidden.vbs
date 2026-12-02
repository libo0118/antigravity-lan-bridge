' agy-bridge: hidden launcher for the LAN bridge (used by the watchdog task).
' Runs `agy-bridge.cmd serve` with no console window; the bridge itself is
' single-instance guarded, so calling this while it is already up is a no-op.
Option Explicit
Dim sh, fso, binDir, cmd, dataDir
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
binDir = fso.GetParentFolderName(WScript.ScriptFullName)
dataDir = sh.ExpandEnvironmentStrings("%USERPROFILE%") & "\.gemini\antigravity\plugin_data\antigravity-lan-bridge"
cmd = """" & binDir & "\agy-bridge.cmd"" serve --data """ & dataDir & """"
sh.Run cmd, 0, False
