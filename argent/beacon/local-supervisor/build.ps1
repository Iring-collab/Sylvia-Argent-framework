param(
    [string]$OutPath = ""
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $OutPath) {
    $DistDir = Join-Path $Root "dist"
    New-Item -ItemType Directory -Force -Path $DistDir | Out-Null
    $OutPath = Join-Path $DistDir "BeaconSupervisor.exe"
} else {
    $OutDir = Split-Path -Parent $OutPath
    if ($OutDir) { New-Item -ItemType Directory -Force -Path $OutDir | Out-Null }
}

$Csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $Csc)) {
    throw "Built-in .NET 4.x x64 csc.exe not found at $Csc"
}

$Sources = @(
    "src\Models.cs",
    "src\JsonUtil.cs",
    "src\NativeWin32.cs",
    "src\LogStore.cs",
    "src\OnDemandProxy.cs",
    "src\ServiceSupervisor.cs",
    "src\ControlServer.cs",
    "src\TrayHost.cs",
    "src\Program.cs"
) | ForEach-Object { Join-Path $Root $_ }

$DashboardHtml = Join-Path $Root "ui\dashboard.html"
$DashboardJs = Join-Path $Root "ui\dashboard.js"
if (-not (Test-Path $DashboardHtml)) { throw "Missing dashboard resource: $DashboardHtml" }
if (-not (Test-Path $DashboardJs)) { throw "Missing dashboard JS resource: $DashboardJs" }

$ArgsList = @(
    "/nologo",
    "/langversion:5",
    "/codepage:65001",
    "/target:winexe",
    "/platform:x64",
    "/optimize+",
    "/utf8output",
    "/out:$OutPath",
    "/resource:$DashboardHtml,dashboard.html",
    "/resource:$DashboardJs,dashboard.js",
    "/r:System.dll",
    "/r:System.Core.dll",
    "/r:System.Drawing.dll",
    "/r:System.Windows.Forms.dll",
    "/r:System.Web.Extensions.dll"
) + $Sources

Write-Host "[BEACON] Compiling BeaconSupervisor.exe via native csc.exe (C# 5 / UTF-8)..."
& $Csc @ArgsList
if ($LASTEXITCODE -ne 0) {
    throw "csc.exe failed with exit code $LASTEXITCODE"
}

$fi = Get-Item $OutPath
Write-Host "[BEACON] Built $OutPath ($([math]::Round($fi.Length / 1KB, 1)) KB)"
