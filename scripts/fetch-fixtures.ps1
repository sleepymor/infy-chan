# Fetch real public fixtures for parser tests. One polite request per source.
# Writes into data/fixtures/. No secrets involved. Run manually; not part of the bot runtime.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$fx = Join-Path $root 'data\fixtures'
foreach ($d in @('github','nvd','cisa','kuma')) { New-Item -ItemType Directory -Force -Path (Join-Path $fx $d) | Out-Null }

$ua = 'ify-chan/0.1 (Informatics community bot; fixture fetch; contact: local admin)'
$headers = @{ 'User-Agent' = $ua; 'Accept' = 'text/html,application/json;q=0.9,*/*;q=0.8' }

function Save-Url($url, $out, $extraHeaders) {
    $h = @{}
    foreach ($k in $headers.Keys) { $h[$k] = $headers[$k] }
    if ($extraHeaders) { foreach ($k in $extraHeaders.Keys) { $h[$k] = $extraHeaders[$k] } }
    Write-Output "GET $url"
    try {
        Invoke-WebRequest -Uri $url -Headers $h -TimeoutSec 40 -UseBasicParsing -OutFile $out
        Write-Output "  -> OK $([math]::Round((Get-Item $out).Length/1KB,1)) KB  $out"
    } catch {
        Write-Output "  -> FAIL $($_.Exception.Message)"
    }
}

Save-Url 'https://github.com/trending?since=weekly' (Join-Path $fx 'github\trending-weekly.html') $null
Save-Url 'https://github.com/trending/javascript?since=weekly' (Join-Path $fx 'github\trending-weekly-js.html') $null
Save-Url 'https://services.nvd.nist.gov/rest/json/cves/2.0?resultsPerPage=3' (Join-Path $fx 'nvd\recent.json') @{ 'Accept' = 'application/json' }
Save-Url 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json' (Join-Path $fx 'cisa\kev-full.json') @{ 'Accept' = 'application/json' }
Write-Output 'DONE'
