$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$indexPath = Join-Path $root 'data\index.html'
if (-not (Test-Path $indexPath)) { throw "index.html not found: $indexPath" }
$ip = Read-Host 'ESP32 home Wi-Fi IP (example 192.168.1.104)'
if ([string]::IsNullOrWhiteSpace($ip)) { throw 'IP address is required.' }
$password = Read-Host 'Device API password' -AsSecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($password)
try { $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
$url = "http://$ip/api/v1/files/index"
Write-Host "Uploading only index.html to $url ..."
$result = & curl.exe --fail-with-body --silent --show-error -u "delta:$plain" -F "file=@$indexPath;filename=index.html;type=text/html" $url
if ($LASTEXITCODE -ne 0) { throw "Upload failed (curl exit code $LASTEXITCODE). Check IP, password, and that v275 firmware is installed." }
Write-Host $result
if ($result -notmatch '"config_preserved":true') { throw 'The device did not confirm a safe index-only update. Do not assume the panel was updated.' }
Write-Host 'Panel updated. Saved device configuration was preserved.' -ForegroundColor Green
