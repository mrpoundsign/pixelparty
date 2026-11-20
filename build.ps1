param(
    [ValidateSet("build", "test", "run", "clean")]
    [string]$Task = "build"
)

$ErrorActionPreference = "Stop"
$BinDir = Join-Path $PSScriptRoot "build\bin"
$ExePath = Join-Path $BinDir "pixelparty.exe"

switch ($Task) {
    "build" {
        New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
        go build -o $ExePath ./cmd/pixelparty
        Write-Host "Built $ExePath"
    }
    "test" {
        go vet ./...
        go test -v ./...
    }
    "run" {
        New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
        go build -o $ExePath ./cmd/pixelparty
        & $ExePath @args
    }
    "clean" {
        if (Test-Path (Join-Path $PSScriptRoot "build")) {
            Remove-Item -Recurse -Force (Join-Path $PSScriptRoot "build")
        }
    }
}
