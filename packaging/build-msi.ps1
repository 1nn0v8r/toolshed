<#
.SYNOPSIS
  Build a self-contained per-user Windows .msi installer for toolshed using WiX v5.
  Compiles the silent WinExe tray launcher (toolshed-ui.exe) with the Toolshed icon,
  embeds the icon in Start Menu + Installed Apps, and optionally code-signs with a PFX cert.

.EXAMPLE
  pwsh -File packaging/build-msi.ps1 -Version 1.3.1 -StageDir dist/stage-win-x64 -OutFile dist/toolshed-1.3.1-win-x64.msi
#>
param(
  [Parameter(Mandatory = $true)][string]$Version,
  [Parameter(Mandatory = $true)][string]$StageDir,
  [Parameter(Mandatory = $true)][string]$OutFile,
  [string]$CertFile = "",
  [string]$CertPassword = "",
  [string]$TimestampUrl = "http://timestamp.digicert.com"
)

$ErrorActionPreference = "Stop"

# MSI ProductVersion must be numeric major.minor.patch
$msiVersion = ($Version -replace "[^0-9.].*$", "")
if (-not ($msiVersion -match "^\d+\.\d+\.\d+$")) {
  throw "Invalid MSI version derived from '$Version': '$msiVersion'"
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$iconAbs = (Resolve-Path (Join-Path $PSScriptRoot "toolshed.ico")).Path
$launcherCs = (Resolve-Path (Join-Path $PSScriptRoot "windows\toolshed-ui.cs")).Path
$stageAbs = (Resolve-Path $StageDir).Path
$outAbs = [System.IO.Path]::GetFullPath($OutFile)
$outDir = Split-Path -Parent $outAbs
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

function Find-SignTool {
  $cmd = Get-Command signtool.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $kits = Get-ChildItem -Path "${env:ProgramFiles(x86)}\Windows Kits\10\bin" -Filter signtool.exe -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match "\\x64\\" } |
    Sort-Object FullName -Descending |
    Select-Object -First 1
  if ($kits) { return $kits.FullName }
  return $null
}

function Invoke-SignFile([string]$FilePath) {
  if (-not $CertFile) { return }
  $signTool = Find-SignTool
  if (-not $signTool) {
    throw "CertFile was provided, but signtool.exe was not found on this machine."
  }
  Write-Host "Signing $FilePath..."
  $args = @("sign", "/fd", "SHA256", "/tr", $TimestampUrl, "/td", "SHA256", "/f", $CertFile)
  if ($CertPassword) { $args += @("/p", $CertPassword) }
  $args += $FilePath
  & $signTool @args
  if ($LASTEXITCODE -ne 0) {
    throw "signtool failed for $FilePath (exit $LASTEXITCODE)"
  }
}

# 1. Compile silent Windows tray launcher (bin\toolshed-ui.exe) with embedded Toolshed icon
$csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) {
  throw ".NET Framework C# compiler not found at $csc"
}
$launcherExe = Join-Path $stageAbs "bin\toolshed-ui.exe"
Write-Host "Compiling silent tray launcher: $launcherExe"
& $csc /nologo /target:winexe /optimize+ "/win32icon:$iconAbs" "/out:$launcherExe" /r:System.Windows.Forms.dll /r:System.Drawing.dll $launcherCs
if ($LASTEXITCODE -ne 0) {
  throw "csc.exe failed to compile toolshed-ui.cs (exit $LASTEXITCODE)"
}
Invoke-SignFile $launcherExe

# 2. Build WiX v5 MSI
$wxsPath = Join-Path $outDir "toolshed.wxs"

$wxs = @"
<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs">
  <Package Name="Toolshed"
           Manufacturer="Toolshed"
           Version="$msiVersion"
           UpgradeCode="6F4A3A2B-9E8C-4B7A-8F1D-2C5E9A7B3D11"
           Scope="perUser">
    <MajorUpgrade DowngradeErrorMessage="A newer version of Toolshed is already installed." />
    <MediaTemplate EmbedCab="yes" CompressionLevel="high" />

    <Icon Id="ToolshedIcon" SourceFile="$iconAbs" />
    <Property Id="ARPPRODUCTICON" Value="ToolshedIcon" />
    <Property Id="ARPHELPLINK" Value="https://github.com/1nn0v8r/toolshed" />
    <Property Id="ARPURLINFOABOUT" Value="https://github.com/1nn0v8r/toolshed" />

    <StandardDirectory Id="LocalAppDataFolder">
      <Directory Id="ProgramsDir" Name="Programs">
        <Directory Id="INSTALLFOLDER" Name="Toolshed" />
      </Directory>
    </StandardDirectory>

    <StandardDirectory Id="ProgramMenuFolder">
      <Directory Id="AppMenuFolder" Name="Toolshed" />
    </StandardDirectory>

    <ComponentGroup Id="AppFiles" Directory="INSTALLFOLDER">
      <Files Include="$stageAbs\**" />
    </ComponentGroup>

    <ComponentGroup Id="IntegrationComponents">
      <Component Id="PathEnv" Directory="INSTALLFOLDER" Guid="A3C1E7F2-4D5B-49A1-9E3C-7B2F8A1D6E04">
        <RegistryValue Root="HKCU" Key="Software\Toolshed" Name="InstallDir" Type="string" Value="[INSTALLFOLDER]" KeyPath="yes" />
        <Environment Id="ToolshedPath" Name="PATH" Value="[INSTALLFOLDER]bin" Permanent="no" Part="last" Action="set" System="no" />
      </Component>

      <Component Id="StartMenuShortcut" Directory="AppMenuFolder" Guid="B8E2D4C6-1F9A-4E3B-8C7D-5A2E9F1B4C08">
        <Shortcut Id="ToolshedUiShortcut"
                  Name="Toolshed UI"
                  Description="Launch the Toolshed local Web UI dashboard"
                  Target="[INSTALLFOLDER]bin\toolshed-ui.exe"
                  Icon="ToolshedIcon"
                  WorkingDirectory="INSTALLFOLDER" />
        <RemoveFolder Id="RemoveAppMenuFolder" On="uninstall" />
        <RegistryValue Root="HKCU" Key="Software\Toolshed" Name="StartMenuShortcut" Type="integer" Value="1" KeyPath="yes" />
      </Component>
    </ComponentGroup>

    <Feature Id="MainFeature" Title="Toolshed" Level="1">
      <ComponentGroupRef Id="AppFiles" />
      <ComponentGroupRef Id="IntegrationComponents" />
    </Feature>
  </Package>
</Wix>
"@

Set-Content -Path $wxsPath -Value $wxs -Encoding UTF8

Write-Host "Building MSI with WiX: $outAbs"
wix build $wxsPath -arch x64 -o $outAbs
if ($LASTEXITCODE -ne 0) {
  throw "wix build failed with exit code $LASTEXITCODE"
}

Remove-Item -Force -ErrorAction SilentlyContinue $wxsPath
Invoke-SignFile $outAbs
Write-Host "Built MSI: $outAbs"
