# Private, per-user release feed. Nothing is published or added to a trust store.
param([string]$PackageDirectory)
$ErrorActionPreference='Stop'
$base=Split-Path $PSScriptRoot
$arch=node (Join-Path $PSScriptRoot 'windows-arch.cjs')
if($LASTEXITCODE -ne 0 -or $arch -notin 'arm64','x64'){throw 'Unable to identify the Windows build architecture.'}
$source=if($PackageDirectory){(Resolve-Path -LiteralPath $PackageDirectory).Path}else{Join-Path $base "release/Jarvis-win32-$arch"}
$root=Join-Path $env:LOCALAPPDATA 'Programs/Jarvis'
$feed=Join-Path $root 'Updates'
New-Item -ItemType Directory -Force $feed | Out-Null
$subject='CN=Jarvis Windows Private Publisher'
$cert=Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert | Where-Object { $_.Subject -eq $subject -and $_.HasPrivateKey -and $_.NotAfter -gt (Get-Date) } | Select-Object -First 1
if(!$cert){
  $cert=New-SelfSignedCertificate -Subject $subject -Type CodeSigningCert -CertStoreLocation Cert:\CurrentUser\My -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 -KeyExportPolicy NonExportable -NotAfter (Get-Date).AddYears(3)
}
$signer=(Get-ChildItem 'C:/Program Files (x86)/Windows Kits/10/bin/*/x64/signtool.exe'|Sort-Object FullName -Descending|Select-Object -First 1).FullName
function Sign($file){
  & $signer sign /sha1 $cert.Thumbprint /fd SHA256 $file
  if($LASTEXITCODE -or (Get-AuthenticodeSignature $file).SignerCertificate.Thumbprint -ne $cert.Thumbprint){throw 'Signing failed'}
}
# Work on copies. Older releases may share hard links with the package.
$stage=Join-Path ([IO.Path]::GetTempPath()) ('jarvis-private-'+[guid]::NewGuid())
New-Item -ItemType Directory $stage|Out-Null
try {
  Copy-Item $source "$stage/package" -Recurse
  Sign "$stage/package/Jarvis.exe"
  Get-ChildItem "$stage/package/resources/app.asar.unpacked/dist/native" -Filter 'Jarvis*.exe'|ForEach-Object {Sign $_.FullName}
  $public=[Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPublicKey($cert)
  (Get-Content -Raw "$PSScriptRoot/PrivateLauncher.cs").Replace('__PUBLIC_KEY__',$public.ToXmlString($false)) | Set-Content "$stage/Launcher.cs"
  & "$env:windir/Microsoft.NET/Framework64/v4.0.30319/csc.exe" /nologo /target:winexe /reference:System.IO.Compression.FileSystem.dll /reference:System.Windows.Forms.dll "/win32icon:$base\public\jarvis.ico" "/out:$stage\JarvisLauncher.exe" "$stage\Launcher.cs"
  if($LASTEXITCODE){throw 'Launcher build failed'}
  Sign "$stage/JarvisLauncher.exe"
  [IO.Compression.ZipFile]::CreateFromDirectory("$stage/package","$stage/build.zip",[IO.Compression.CompressionLevel]::Fastest,$false)
  $hash=(Get-FileHash "$stage/build.zip").Hash
  $key=[Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($cert)
  $receipt=$key.SignData([Text.Encoding]::ASCII.GetBytes("Jarvis.Windows.v1/$hash"),[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
  Move-Item "$stage/build.zip" "$feed/$hash.zip" -Force
  @($hash,[Convert]::ToBase64String($receipt))|Set-Content "$feed/pending.txt" -Encoding ascii
  Copy-Item "$stage/JarvisLauncher.exe" "$root/JarvisLauncher.exe" -Force
  if(Test-Path "$feed/current.txt"){Copy-Item "$feed/current.txt" "$feed/previous.txt" -Force}
  [IO.File]::Move("$feed/pending.txt","$feed/current.txt",$true)
  $setup=Start-Process "$root/JarvisLauncher.exe" -ArgumentList '--install-only' -Wait -PassThru -WindowStyle Hidden
  if($setup.ExitCode){
    if(Test-Path "$feed/previous.txt"){Copy-Item "$feed/previous.txt" "$feed/current.txt" -Force}
    throw 'Local update verification failed'
  }
  $target=Join-Path $root ('release-'+$hash.Substring(0,24))
  foreach($file in 'resources/app.asar','Jarvis.exe'){
    if((Get-FileHash "$target/$file").Hash -ne (Get-FileHash "$stage/package/$file").Hash){throw 'Installation mismatch'}
  }
  $shell=New-Object -ComObject WScript.Shell
  $links=@((Join-Path ([Environment]::GetFolderPath('Programs')) 'Jarvis.lnk'))
  $pins=Join-Path $env:APPDATA 'Microsoft/Internet Explorer/Quick Launch/User Pinned/TaskBar'
  foreach($pin in Get-ChildItem $pins -Filter '*.lnk'){
    if($shell.CreateShortcut($pin.FullName).TargetPath.StartsWith("$root\")){$links+=$pin.FullName}
  }
  $electron = node -p "require(process.argv[1])" (Join-Path $base 'node_modules/electron')
  $arguments = @("$PSScriptRoot/register-shortcuts.cjs","$root/JarvisLauncher.exe") + $links
  $quoted = $arguments | ForEach-Object { '"' + $_ + '"' }
  $runAsNode = $env:ELECTRON_RUN_AS_NODE
  try {
    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
    $registration = Start-Process $electron -ArgumentList $quoted -Wait -PassThru -WindowStyle Hidden
    if ($registration.ExitCode) { throw 'Jarvis notification shortcut registration failed' }
  } finally { $env:ELECTRON_RUN_AS_NODE = $runAsNode }
  "Installed $target, updated $($links.Count) shortcuts"
} finally {
  $temp=[IO.Path]::GetFullPath([IO.Path]::GetTempPath())
  if([IO.Path]::GetFullPath($stage).StartsWith($temp+'jarvis-private-')){Remove-Item -LiteralPath $stage -Force -Recurse}
}
