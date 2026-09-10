Option Explicit

Dim shell
Set shell = CreateObject("WScript.Shell")

' Window style 0 keeps the periodically launched PowerShell process fully
' invisible even when Windows Terminal is registered as the console host.
shell.Run "powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ""C:\Users\ogt\RealOmni\omni-device-hub\scripts\connect-gcp-worker.ps1""", 0, True
