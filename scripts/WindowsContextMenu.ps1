[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateSet('install', 'remove')]
    [string]$Action = 'install',
    [string]$Executable
)

$ErrorActionPreference = 'Stop'
$extensions = '.mkv', '.mp4', '.mov', '.m4v', '.webm', '.avi', '.ts', '.m2ts', '.mpg', '.mpeg'
$classes = 'Software\Classes'
$application = "$classes\Applications\encoder-helper.exe"
$progId = 'EncoderHelper.Video'
$currentUser = [Microsoft.Win32.Registry]::CurrentUser

function Set-RegistryValue([string]$KeyPath, [string]$Name, [string]$Value) {
    $key = $currentUser.CreateSubKey($KeyPath)
    try { $key.SetValue($Name, $Value, [Microsoft.Win32.RegistryValueKind]::String) }
    finally { $key.Dispose() }
}

if ($Action -eq 'install') {
    if (-not $Executable -or -not (Test-Path -LiteralPath $Executable -PathType Leaf)) {
        throw 'Build the standalone app first, then pass its full .exe path with -Executable.'
    }
    $resolvedExe = (Resolve-Path -LiteralPath $Executable).Path
    if ([IO.Path]::GetExtension($resolvedExe) -ne '.exe') { throw 'Executable must be an .exe file.' }
    $openCommand = '"' + $resolvedExe + '" --quick "%1"'
    if ($PSCmdlet.ShouldProcess('Current user video associations', 'Add Reencode Video and Open With entries')) {
        Set-RegistryValue $application 'FriendlyAppName' 'Reencode Video'
        Set-RegistryValue "$application\shell\open\command" '' $openCommand
        Set-RegistryValue "$classes\$progId" '' 'Reencode Video'
        Set-RegistryValue "$classes\$progId\DefaultIcon" '' ('"' + $resolvedExe + '",0')
        Set-RegistryValue "$classes\$progId\shell\open\command" '' $openCommand
        foreach ($extension in $extensions) {
            Set-RegistryValue "$application\SupportedTypes" $extension ''
            Set-RegistryValue "$classes\$extension\OpenWithProgids" $progId ''
            $verb = "$classes\SystemFileAssociations\$extension\shell\EncoderHelper.Reencode"
            Set-RegistryValue $verb '' 'Reencode Video'
            Set-RegistryValue $verb 'Icon' ('"' + $resolvedExe + '",0')
            Set-RegistryValue $verb 'MultiSelectModel' 'Single'
            Set-RegistryValue "$verb\command" '' $openCommand
        }
    }
    Write-Output 'Reencode Video is registered for your account. Windows 11 may put it under Show more options. Your default player is unchanged.'
} else {
    if ($PSCmdlet.ShouldProcess('Current user video associations', 'Remove Encoder Helper entries')) {
        foreach ($extension in $extensions) {
            $currentUser.DeleteSubKeyTree("$classes\SystemFileAssociations\$extension\shell\EncoderHelper.Reencode", $false)
            $key = $currentUser.OpenSubKey("$classes\$extension\OpenWithProgids", $true)
            if ($null -ne $key) {
                try { $key.DeleteValue($progId, $false) } finally { $key.Dispose() }
            }
        }
        $currentUser.DeleteSubKeyTree($application, $false)
        $currentUser.DeleteSubKeyTree("$classes\$progId", $false)
    }
    Write-Output 'Encoder Helper context menu and Open With entries removed.'
}

if (-not $WhatIfPreference) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class EncoderHelperShell {
    [DllImport("shell32.dll")]
    public static extern void SHChangeNotify(uint eventId, uint flags, IntPtr item1, IntPtr item2);
}
'@
    [EncoderHelperShell]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero)
}
