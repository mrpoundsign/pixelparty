param(
    [ValidateSet("build", "test", "run", "clean")]
    [string]$Task = "build"
)

$ErrorActionPreference = "Stop"
$BinDir = Join-Path $PSScriptRoot "build\bin"
$ExePath = Join-Path $BinDir "pixelparty.exe"

function Build-Web {
    npm run build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

switch ($Task) {
    "build" {
        Build-Web
        New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
        go build -o $ExePath ./cmd/pixelparty
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        Write-Host "Built $ExePath"
    }
    "test" {
        Build-Web
        npm test
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        go vet ./...
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        go test -v ./...
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    "run" {
        Build-Web
        New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
        go build -o $ExePath ./cmd/pixelparty
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        & $ExePath @args
    }
    "clean" {
        if (Test-Path (Join-Path $PSScriptRoot "build")) {
            Remove-Item -Recurse -Force (Join-Path $PSScriptRoot "build")
        }
    }
}
