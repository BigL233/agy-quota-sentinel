' Launches AGY Quota Sentinel v2 completely silently with ZERO console window
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
rootDir = fso.GetParentFolderName(scriptDir)
shell.CurrentDirectory = rootDir
shell.Run "node """ & rootDir & "\server\index.js""", 0, False
