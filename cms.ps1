# cms.ps1: turnkey operator CLI for the Sartham runtime appliance (not the `mycms` plugin CLI).
# Mirrors ./cms. Contract: .kiro/specs/v2-m5-ci-runtime-appliance/design.md, S9.
# Exit codes: 0 ok, 1 failed, 2 usage, 3 HMAC secret missing, 4 manifest/mode problem, 5 prerequisite missing.
# Secret: GATEWAY_HMAC_SECRET, then DEPLOY_HMAC_SECRET, read from the environment only.
[CmdletBinding()]
param(
    [Parameter(Position = 0)][string]$Command = '',
    [Parameter(Position = 1)][string]$Target = '',
    [string]$Mode = 'vps',
    [string]$Manifest = '',
    [string]$DeployUrl = 'http://127.0.0.1:8081',
    [string]$HealthUrl = 'http://127.0.0.1:80/api/health',
    [string]$MetricsUrl = 'http://127.0.0.1:8081/internal/metrics',
    [switch]$Analytics,
    [switch]$Local,
    [switch]$Live,
    [switch]$Help
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$Root = $PSScriptRoot
$StartDir = (Get-Location).Path

function Show-Usage {
    @'
Usage: powershell -File cms.ps1 -Command <command> [-Target <rev|manifest.json>] [flags]

Commands:
  start            docker compose up -d
  stop             docker compose down
  status           query /api/health and /internal/metrics (exit 0 when health is 200)
  logs             docker compose logs -f --tail=200
  update <target>  sign and POST a release manifest to /internal/deploy
                   -Target is a manifest path, or a revision number checked
                   against .revision of -Manifest
  verify           parse check, theme license check, deploy smoke tests

Flags:
  -Mode <vps|cloud>    compose stack (default vps); update is not available in cloud mode
  -Analytics           add --profile analytics
  -Local               call the URLs from the host instead of through the gateway container
  -Live                verify: also run the Docker cases (RUN_DOCKER_SMOKE=1)
  -Manifest <path>     release manifest (default dist/release/release.json)
  -DeployUrl <url>     default http://127.0.0.1:8081
  -HealthUrl <url>     default http://127.0.0.1:80/api/health
  -MetricsUrl <url>    default http://127.0.0.1:8081/internal/metrics
  -Help                show this help

The HMAC secret is read from GATEWAY_HMAC_SECRET, then DEPLOY_HMAC_SECRET, in the environment.

Exit codes: 0 ok, 1 failed, 2 usage, 3 secret missing, 4 manifest or mode problem, 5 prerequisite missing.
'@
}

function Stop-Cms([int]$Code, [string]$Message) {
    [Console]::Error.WriteLine("cms: $Message")
    exit $Code
}

# Node scripts use single quotes only, so they survive native argument passing.
$JS_VALIDATE = @'
const fs=require('node:fs');
const fail=(m)=>{process.stderr.write('cms: invalid manifest: '+m+'\n');process.exit(1)};
let raw;try{raw=fs.readFileSync(process.argv[1])}catch(e){fail('cannot read the file')}
if(raw.length>65536)fail('larger than 64 KB');
let j;try{j=JSON.parse(raw.toString('utf8'))}catch(e){fail('not valid JSON')}
if(j===null||typeof j!=='object'||Array.isArray(j))fail('not a JSON object');
const keys=['revision','sha256','migrationMode','artifactUrl','createdAt'];
for(const k of Object.keys(j)){if(!keys.includes(k))fail('unknown key '+k)}
for(const k of keys){if(!(k in j))fail('missing key '+k)}
if(!Number.isSafeInteger(j.revision)||j.revision<1)fail('revision must be a positive integer');
if(typeof j.sha256!=='string'||!/^[0-9a-f]{64}$/.test(j.sha256))fail('sha256 must be 64 lowercase hex characters');
if(!['none','expand_safe','exclusive_lock'].includes(j.migrationMode))fail('migrationMode must be none, expand_safe or exclusive_lock');
let u;try{u=new URL(j.artifactUrl)}catch(e){fail('artifactUrl is not a URL')}
if(u.username||u.password)fail('artifactUrl must not contain credentials');
const h=u.hostname;const loop=h==='localhost'||h==='[::1]'||/^127\.[0-9]+\.[0-9]+\.[0-9]+$/.test(h);
if(!(u.protocol==='https:'||(u.protocol==='http:'&&loop)))fail('artifactUrl must be https, or http on loopback');
const m=typeof j.createdAt==='string'?/^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(\.[0-9]{1,9})?Z$/.exec(j.createdAt):null;
if(!m)fail('createdAt must look like 2026-12-03T10:00:00.000Z');
const d=new Date(0);d.setUTCFullYear(Number(m[1]),Number(m[2])-1,Number(m[3]));d.setUTCHours(Number(m[4]),Number(m[5]),Number(m[6]),0);
if(d.getUTCFullYear()!==Number(m[1])||d.getUTCMonth()!==Number(m[2])-1||d.getUTCDate()!==Number(m[3])||d.getUTCHours()!==Number(m[4])||d.getUTCMinutes()!==Number(m[5])||d.getUTCSeconds()!==Number(m[6]))fail('createdAt is not a valid calendar time');
if(m[1]==='0001'&&m[2]==='01'&&m[3]==='01'&&Number(m[4])+Number(m[5])+Number(m[6])===0)fail('createdAt is the zero time');
if(process.argv[2]&&j.revision!==Number(process.argv[2]))fail('revision mismatch: the manifest has '+j.revision+', expected '+process.argv[2]);
'@

$JS_SIGN = @'
const c=require('node:crypto');const fs=require('node:fs');
const s=process.env.GATEWAY_HMAC_SECRET||'';
if(!s.trim())process.exit(3);
process.stdout.write(c.createHmac('sha256',s).update(fs.readFileSync(process.argv[1])).digest('hex'));
'@

$JS_REMOTE_DEPLOY = @'
const c=require('node:crypto');const b=[];
process.stdin.on('data',(d)=>b.push(d)).on('end',async()=>{
const body=Buffer.concat(b);const s=process.env.GATEWAY_HMAC_SECRET||'';
if(!s.trim()){process.stdout.write('\n000');return}
const sig=c.createHmac('sha256',s).update(body).digest('hex');
try{const r=await fetch(process.argv[1]+'/internal/deploy',{method:'POST',headers:{'Content-Type':'application/json','X-Gateway-HMAC':sig},body,signal:AbortSignal.timeout(60000)});process.stdout.write(await r.text()+'\n'+r.status)}
catch(e){process.stdout.write('\n000')}});
'@

$JS_REMOTE_GET = @'
fetch(process.argv[1],{signal:AbortSignal.timeout(5000)}).then(async(r)=>{process.stdout.write(await r.text()+'\n'+r.status)}).catch(()=>{process.stdout.write('\n000')});
'@

$JS_SHOW = @'
const b=[];
process.stdin.on('data',(d)=>b.push(d)).on('end',()=>{try{
const j=JSON.parse(Buffer.concat(b).toString('utf8'));
const t=(v)=>String(v).replace(/[^\x20-\x7e]/g,'?').slice(0,200);
if(j.revision!==undefined)console.log('revision: '+t(j.revision));
if(j.mode!==undefined)console.log('mode: '+t(j.mode));
if(j.error!==undefined)console.log('error: '+t(j.error));
}catch(e){}});
'@

function ConvertTo-OneLine([string]$Text) {
    return ($Text -replace "\r?\n", ' ')
}

function Get-CurlName {
    if ($PSVersionTable.PSEdition -eq 'Core' -and -not $IsWindows) { return 'curl' }
    return 'curl.exe'
}

function Assert-Tool([string]$Name) {
    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        Stop-Cms 5 "required tool not found: $Name"
    }
}

function Get-ComposeArgs {
    $composeArgs = @('compose')
    $envFile = Join-Path $Root '.env'
    if (Test-Path -LiteralPath $envFile -PathType Leaf) { $composeArgs += @('--env-file', $envFile) }
    $composeArgs += @('-p', "sartham-$Mode", '-f', "deploy/docker-compose.$Mode.yml")
    if ($Analytics) { $composeArgs += @('--profile', 'analytics') }
    return $composeArgs
}

function Quote-Argument([string]$Value) {
    if ($Value -notmatch '[\s"]' -and $Value.Length -gt 0) { return $Value }
    $escaped = $Value -replace '(\\*)"', '$1$1\"'
    $escaped = $escaped -replace '(\\+)$', '$1$1'
    return '"' + $escaped + '"'
}

# Runs a native command with captured stdout and optional exact stdin bytes. Returns @{ Code; Out }.
function Invoke-Captured([string]$Tool, [string[]]$ToolArgs, [byte[]]$StdIn = $null, [string]$WorkDir = $Root) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = (Get-Command $Tool).Source
    $psi.WorkingDirectory = $WorkDir
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.RedirectStandardInput = ($null -ne $StdIn)
    if ($psi.PSObject.Properties.Name -contains 'ArgumentList') {
        foreach ($a in $ToolArgs) { [void]$psi.ArgumentList.Add($a) }
    } else {
        $psi.Arguments = (($ToolArgs | ForEach-Object { Quote-Argument $_ }) -join ' ')
    }
    $proc = [System.Diagnostics.Process]::Start($psi)
    $errTask = $proc.StandardError.ReadToEndAsync()
    if ($null -ne $StdIn) {
        $proc.StandardInput.BaseStream.Write($StdIn, 0, $StdIn.Length)
        $proc.StandardInput.Close()
    }
    $out = $proc.StandardOutput.ReadToEnd()
    $proc.WaitForExit()
    [void]$errTask.Result
    return @{ Code = $proc.ExitCode; Out = $out }
}

function Invoke-Compose([string[]]$Rest) {
    Push-Location $Root
    try {
        & docker @(Get-ComposeArgs) @Rest
        return $LASTEXITCODE
    } finally {
        Pop-Location
    }
}

function Split-Reply([string]$Out) {
    if ($null -eq $Out -or -not $Out.Contains("`n")) { return @{ Body = ''; Status = '000' } }
    $i = $Out.LastIndexOf("`n")
    return @{ Body = $Out.Substring(0, $i); Status = $Out.Substring($i + 1).Trim() }
}

function Get-Http([string]$Url) {
    if ($Local) {
        $r = Invoke-Captured (Get-CurlName) @('-sS', '--max-time', '5', '--proto', '=http,https', '-w', '\n%{http_code}', $Url)
    } else {
        $r = Invoke-Captured 'docker' ((Get-ComposeArgs) + @('exec', '-T', 'gateway', 'node', '-e', (ConvertTo-OneLine $JS_REMOTE_GET), $Url))
    }
    if ($r.Code -ne 0) { return @{ Body = ''; Status = '000' } }
    return (Split-Reply $r.Out)
}

function Invoke-Status {
    if ($Local) { Assert-Tool (Get-CurlName) } else { Assert-Tool 'docker' }
    $health = Get-Http $HealthUrl
    Write-Output "health  $HealthUrl -> HTTP $($health.Status)"
    $metrics = Get-Http $MetricsUrl
    Write-Output "metrics $MetricsUrl -> HTTP $($metrics.Status)"
    if ($metrics.Body) { Write-Output $metrics.Body }
    if ($health.Status -eq '200') { exit 0 }
    exit 1
}

function Get-Secret {
    foreach ($name in @('GATEWAY_HMAC_SECRET', 'DEPLOY_HMAC_SECRET')) {
        $value = [Environment]::GetEnvironmentVariable($name)
        if ($value -and $value.Trim().Length -gt 0) { return $value }
    }
    return $null
}

function Invoke-Update {
    if ($Mode -eq 'cloud') {
        Stop-Cms 4 'update is not available in cloud mode: /internal/deploy only exists when the gateway supervises its own workers (vps mode). Cloud rolls out by replacing the cms-worker image (set CMS_IMAGE, then ./cms start --mode cloud).'
    }
    if (-not $Target) { Stop-Cms 2 'update needs a revision number or a manifest path' }
    $expected = ''
    if ($Target -match '^[0-9]+$') {
        $expected = $Target
        $manifestPath = if ($Manifest) { $Manifest } else { Join-Path $Root 'dist/release/release.json' }
    } else {
        $manifestPath = $Target
    }
    if (-not [System.IO.Path]::IsPathRooted($manifestPath)) { $manifestPath = Join-Path $StartDir $manifestPath }

    Assert-Tool 'node'
    if ($Local) { Assert-Tool (Get-CurlName) } else { Assert-Tool 'docker' }

    $check = Invoke-Captured 'node' @('-e', (ConvertTo-OneLine $JS_VALIDATE), $manifestPath, $expected)
    if ($check.Code -ne 0) { Stop-Cms 4 "manifest rejected: $manifestPath" }

    $secret = Get-Secret
    if (-not $secret) { Stop-Cms 3 'set GATEWAY_HMAC_SECRET (or DEPLOY_HMAC_SECRET) in the environment' }
    # Passed to node and docker through the environment by name only.
    $env:GATEWAY_HMAC_SECRET = $secret
    $secret = $null

    $bytes = [System.IO.File]::ReadAllBytes($manifestPath)
    if ($Local) {
        $sign = Invoke-Captured 'node' @('-e', (ConvertTo-OneLine $JS_SIGN), $manifestPath)
        if ($sign.Code -ne 0) { Stop-Cms 3 'could not sign the manifest' }
        $r = Invoke-Captured (Get-CurlName) @(
            '-sS', '--max-time', '60', '--proto', '=http,https', '-w', '\n%{http_code}', '-X', 'POST',
            '-H', 'Content-Type: application/json', '-H', "X-Gateway-HMAC: $($sign.Out)",
            '--data-binary', "@$manifestPath", "$DeployUrl/internal/deploy")
    } else {
        $r = Invoke-Captured 'docker' ((Get-ComposeArgs) + @('exec', '-T', '-e', 'GATEWAY_HMAC_SECRET', 'gateway', 'node', '-e', (ConvertTo-OneLine $JS_REMOTE_DEPLOY), $DeployUrl)) $bytes
    }
    $reply = if ($r.Code -eq 0) { Split-Reply $r.Out } else { @{ Body = ''; Status = '000' } }
    Write-Output "HTTP $($reply.Status)"
    if ($reply.Body) {
        $shown = Invoke-Captured 'node' @('-e', (ConvertTo-OneLine $JS_SHOW)) ([System.Text.Encoding]::UTF8.GetBytes($reply.Body))
        if ($shown.Out) { Write-Output $shown.Out.TrimEnd() }
    }
    if ($reply.Status -match '^2[0-9][0-9]$') { exit 0 }
    exit 1
}

function Invoke-Verify {
    Assert-Tool 'node'
    Write-Output 'verify: cms.ps1 parse check'
    $errors = $null
    $tokens = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path $Root 'cms.ps1'), [ref]$tokens, [ref]$errors)
    if (@($errors).Count -gt 0) { exit 1 }
    if (Get-Command pnpm -ErrorAction SilentlyContinue) {
        $tsx = @('pnpm', 'tsx')
    } elseif (Test-Path -LiteralPath (Join-Path $Root 'node_modules/.bin/tsx')) {
        $tsx = @((Join-Path $Root 'node_modules/.bin/tsx'))
    } else {
        Stop-Cms 5 'required tool not found: pnpm (or node_modules/.bin/tsx)'
    }
    Push-Location $Root
    try {
        Write-Output 'verify: theme license check'
        & $tsx[0] @($tsx[1..($tsx.Count - 1)] + @('scripts/check-theme-licenses.ts'))
        if ($LASTEXITCODE -ne 0) { exit 1 }
        Write-Output 'verify: deploy smoke tests'
        if ($Live) { $env:RUN_DOCKER_SMOKE = '1' }
        & node --import tsx --test deploy/tests/docker_smoke.test.ts
        if ($LASTEXITCODE -ne 0) { exit 1 }
    } finally {
        Pop-Location
    }
    exit 0
}

if ($Help) {
    Show-Usage
    exit 0
}
if ($Mode -ne 'vps' -and $Mode -ne 'cloud') { Stop-Cms 2 '-Mode must be vps or cloud' }
foreach ($u in @($DeployUrl, $HealthUrl, $MetricsUrl)) {
    if ($u -notmatch '^https?://') { Stop-Cms 2 'URL parameters must start with http:// or https://' }
}
$DeployUrl = $DeployUrl.TrimEnd('/')
if ($Target -and $Command -ne 'update') { Stop-Cms 2 "unexpected argument: $Target" }

switch ($Command) {
    'start' {
        Assert-Tool 'docker'
        if ((Invoke-Compose @('up', '-d')) -ne 0) { exit 1 }
        exit 0
    }
    'stop' {
        Assert-Tool 'docker'
        if ((Invoke-Compose @('down')) -ne 0) { exit 1 }
        exit 0
    }
    'logs' {
        Assert-Tool 'docker'
        if ((Invoke-Compose @('logs', '-f', '--tail=200')) -ne 0) { exit 1 }
        exit 0
    }
    'status' { Invoke-Status }
    'update' { Invoke-Update }
    'verify' { Invoke-Verify }
    '' {
        Show-Usage
        Stop-Cms 2 'missing command'
    }
    default {
        Show-Usage
        Stop-Cms 2 "unknown command: $Command"
    }
}
