# Run from a private PowerShell console after az login. No secret is passed to the CLI.
[CmdletBinding()]
param(
    [string]$VaultName,
    [switch]$Remove
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Net.Http
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Resolve-AppleUri([uri]$Base, [string]$Href) {
    if (!$Href) { throw 'Missing discovery link' }
    $uri = [uri]::new($Base, $Href)
    if ($uri.Scheme -ne 'https' -or !$uri.IsDefaultPort -or $uri.UserInfo -or $uri.Query -or $uri.Fragment -or
        $uri.Host -notmatch '^(?:p[0-9]+-)?caldav\.icloud\.com$') { throw 'Unexpected discovery link' }
    return $uri
}

function Get-AppleProperties([uri]$Uri, [int]$Depth, [string]$Properties) {
    $request = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::new('PROPFIND'), $Uri)
    $response = $null
    try {
        $request.Headers.Authorization = $basic
        $request.Headers.Add('Depth', [string]$Depth)
        $body = '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop>' + $Properties + '</d:prop></d:propfind>'
        $request.Content = [Net.Http.StringContent]::new($body, [Text.Encoding]::UTF8, 'application/xml')
        $response = $http.SendAsync($request).GetAwaiter().GetResult()
        if ([int]$response.StatusCode -ne 207) {
            $script:failedStatus = [int]$response.StatusCode
            throw 'Discovery failed'
        }
        $doc = [Xml.XmlDocument]::new()
        $doc.XmlResolver = $null
        $settings = [Xml.XmlReaderSettings]::new()
        $settings.DtdProcessing = [Xml.DtdProcessing]::Prohibit
        $reader = [Xml.XmlReader]::Create($response.Content.ReadAsStreamAsync().GetAwaiter().GetResult(), $settings)
        try { $doc.Load($reader) } finally { $reader.Dispose() }
        $ns = [Xml.XmlNamespaceManager]::new($doc.NameTable)
        $ns.AddNamespace('d', 'DAV:')
        $ns.AddNamespace('c', 'urn:ietf:params:xml:ns:caldav')
        foreach ($row in $doc.SelectNodes('/d:multistatus/d:response', $ns)) {
            $props = 'd:propstat[contains(d:status," 200 ")]/d:prop'
            if ($Depth -eq 0) {
                $link = $row.SelectSingleNode("$props/d:current-user-principal/d:href | $props/c:calendar-home-set/d:href", $ns)
                return Resolve-AppleUri $Uri $link.InnerText
            }
            if (!$row.SelectSingleNode("$props/d:resourcetype/c:calendar", $ns) -or
                $row.SelectSingleNode("$props/d:resourcetype/*[local-name()='subscribed']", $ns)) { continue }
            $owner = $row.SelectSingleNode("$props/d:owner/d:href", $ns)
            if (!$owner -or (Resolve-AppleUri $Uri $owner.InnerText).AbsolutePath.TrimEnd('/') -cne $principal.AbsolutePath.TrimEnd('/')) { continue }
            $components = $row.SelectNodes("$props/c:supported-calendar-component-set/c:comp", $ns)
            if ($components.Count -and !($components | Where-Object { $_.GetAttribute('name') -ceq 'VEVENT' })) { continue }
            $name = $row.SelectSingleNode("$props/d:displayname", $ns).InnerText
            if ($name) { $name -replace '[\p{Cc}\p{Cf}]', '' } else { '(unnamed)' }
        }
    } finally {
        if ($response) { $response.Dispose() }
        $request.Dispose()
    }
}

function Invoke-ICloudVaultChange([Net.Http.HttpMethod]$Method) {
    $path = if ($Method -eq [Net.Http.HttpMethod]::Post) { 'deletedsecrets/icloud-calendar/recover' } else { 'secrets/icloud-calendar' }
    $uri = "https://$VaultName$suffix/${path}?api-version=2025-07-01"
    $request = [Net.Http.HttpRequestMessage]::new($Method, $uri)
    $response = $null
    try {
        $request.Headers.Authorization = [Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $token)
        if ($Method -eq [Net.Http.HttpMethod]::Put) {
            $request.Content = [Net.Http.StringContent]::new($json, [Text.Encoding]::UTF8, 'application/json')
        }
        # Set, recover and delete can return credentials. Inspect the status only.
        $response = $http.SendAsync($request, [Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
        return [int]$response.StatusCode
    } finally {
        if ($response) { $response.Dispose() }
        $request.Dispose()
    }
}

$handler = [Net.Http.HttpClientHandler]::new()
$handler.AllowAutoRedirect = $false
$handler.UseCookies = $false
$http = [Net.Http.HttpClient]::new($handler)
$http.Timeout = [TimeSpan]::FromSeconds(15)
$http.MaxResponseContentBufferSize = 4MB
$stage = 'Select the deployment subscription with az login or provide -VaultName.'
$script:failedStatus = $userInput = $passwordInput = $null
try {
    if (!$VaultName) {
        $VaultName = az deployment group show --name jarvis-infra --resource-group rg-jarvis --query properties.outputs.keyVaultName.value -o tsv --only-show-errors
        if ($LASTEXITCODE) { throw 'Missing deployment' }
    }
    if ($VaultName -notmatch '^[a-z][a-z0-9-]{1,22}[a-z0-9]\z') { throw 'Invalid vault' }
    $suffix = az cloud show --name AzureCloud --query suffixes.keyvaultDns -o tsv --only-show-errors
    if ($LASTEXITCODE -or $suffix -notmatch '^\.[a-z0-9.-]+\z') { throw 'Missing vault endpoint' }
    $audience = 'https://' + $suffix.TrimStart('.')
    $token = az account get-access-token --resource $audience --query accessToken -o tsv --only-show-errors
    if ($LASTEXITCODE -or !$token) { throw 'Missing sign-in' }
    if (!$Remove) {
        $stage = 'Apple verification failed. Check the account, app-specific password and owned calendars. Nothing was saved.'
        $userInput = Read-Host 'Apple ID' -AsSecureString
        $passwordInput = Read-Host 'Apple app-specific password' -AsSecureString
        $account = [Net.NetworkCredential]::new('', $userInput).Password
        $password = [Net.NetworkCredential]::new('', $passwordInput).Password
        if ($account -notmatch '^[^\s:\p{Cc}]{1,254}\z' -or $password -notmatch '^[a-z]{4}(-[a-z]{4}){3}\z') { throw 'Invalid pair' }
        $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($account + ':' + $password))
        $basic = [Net.Http.Headers.AuthenticationHeaderValue]::new('Basic', $encoded)
        $principal = Get-AppleProperties 'https://caldav.icloud.com/' 0 '<d:current-user-principal/>'
        $calendarHome = Get-AppleProperties $principal 0 '<c:calendar-home-set/>'
        $names = @(Get-AppleProperties $calendarHome 1 '<d:resourcetype/><d:owner/><d:displayname/><c:supported-calendar-component-set/>')
        if (!$names.Count) { throw 'No verified calendars' }
        foreach ($name in $names) {
            $label = $name -ireplace [regex]::Escape($account), '[private]' -ireplace [regex]::Escape($password), '[private]'
            Write-Host ('Found ' + $label)
        }
        # Neither the pair nor its JSON goes through a native command or a temporary file.
        $pair = ConvertTo-Json -Compress -InputObject @{ account = $account; appPassword = $password }
        $json = ConvertTo-Json -Compress -InputObject @{ value = $pair }
    }
    $stage = 'Key Vault did not confirm the change. Check your access and the connection state before retrying.'
    $method = if ($Remove) { [Net.Http.HttpMethod]::Delete } else { [Net.Http.HttpMethod]::Put }
    $status = Invoke-ICloudVaultChange $method
    $recovered = $false
    if (!$Remove -and $status -eq 409) {
        $stage = 'Key Vault could not recover the deleted secret after a conflict (HTTP 409). Check your recovery permission.'
        $status = Invoke-ICloudVaultChange ([Net.Http.HttpMethod]::Post)
        if ($status -ge 200 -and $status -lt 300) {
            $recovered = $true
            $stage = 'The previous secret was recovered but the replacement was not confirmed. Revoke the old password at Apple and retry setup.'
            # Recovery can take a few seconds to release the name. Never purge the owner's history.
            foreach ($attempt in 0..4) {
                if ($attempt) { Start-Sleep -Seconds 2 }
                $status = Invoke-ICloudVaultChange ([Net.Http.HttpMethod]::Put)
                if ($status -ne 409) { break }
            }
        }
    }
    if ($status -lt 200 -or $status -ge 300) {
        $script:failedStatus = $status
        throw 'Vault request failed'
    }
    if ($Remove) { Write-Host 'Connection removed. Revoke the app-specific password at Apple too.' }
    else {
        if ($recovered) { Write-Host 'Recovered the deleted secret and saved the verified replacement.' }
        else { Write-Host 'Saved icloud-calendar.' }
        Write-Host 'If Apple rejects the old password, Jarvis checks for a replacement immediately. If sign-in was already paused, allow up to 15 minutes.'
    }
} catch {
    if ($script:failedStatus) { throw "HTTP $script:failedStatus. $stage" }
    throw $stage
} finally {
    foreach ($item in @($http, $userInput, $passwordInput)) { if ($item) { $item.Dispose() } }
    $token = $account = $password = $encoded = $basic = $pair = $json = $null
}
