<#
.SYNOPSIS
  Build a self-contained per-user Windows .msi installer for toolshed using WiX v5.

.EXAMPLE
  pwsh -File packaging/build-msi.ps1 -Version 1.2.0 -StageDir dist/stage-win-x64 -OutFile dist/toolshed-1.2.0-win-x64.msi
#>
param(
  [Parameter(Mandatory = $true)][string]$Version,
  [Parameter(Mandatory = $true)][string]$StageDir,
  [Parameter(Mandatory = $true)][string]$OutFile
)

$ErrorActionPreference = "Stop"

# MSI ProductVersion must be numeric major.minor.patch
$msiVersion = ($Version -replace "[^0-9.].*$", "")
if (-not ($msiVersion -match "^\d+\.\d+\.\d+$")) {
  throw "Invalid MSI version derived from '$Version': '$msiVersion'"
}

$stageAbs = (Resolve-Path $StageDir).Path
$outAbs = [System.IO.Path]::GetFullPath($OutFile)
$outDir = Split-Path -Parent $outAbs
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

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
                  Target="[INSTALLFOLDER]bin\toolshed.cmd"
                  Arguments="ui"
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
Write-Host "Built MSI: $outAbs"
