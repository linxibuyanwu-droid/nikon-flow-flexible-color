$ErrorActionPreference='Stop'
$env:TEMP='E:\Software\nikonapp\08-Tools\.tmp';$env:TMP=$env:TEMP;$env:npm_config_cache='E:\Software\nikonapp\08-Tools\.npm-cache'
Push-Location (Split-Path $PSScriptRoot -Parent)
try { & node --test 'tests/*.test.cjs';if($LASTEXITCODE -ne 0){throw 'Desktop tests failed'} }finally{Pop-Location}
