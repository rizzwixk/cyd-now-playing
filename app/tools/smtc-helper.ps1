# Local now-playing bridge for Windows.
#
# Reads the Spotify desktop app's media session through the Windows
# System Media Transport Controls (SMTC) and prints one JSON line per tick.
# This never talks to the Spotify Web API, so it keeps working while the
# Web API is rate limited. Playback commands are invoked with -Action.
param(
  [switch]$Watch,
  [int]$IntervalMs = 1000,
  [ValidateSet('toggle', 'play', 'pause', 'next', 'prev')]
  [string]$Action = 'toggle'
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$script:AsTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
$script:AsStreamForRead = [System.IO.WindowsRuntimeStreamExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsStreamForRead' -and $_.GetParameters().Count -eq 1
} | Select-Object -First 1

function Await($WinRtTask, $ResultType) {
  $asTask = $script:AsTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  try {
    $netTask.Wait(-1) | Out-Null
  } catch {
    $e = $_.Exception
    while ($e.InnerException) { $e = $e.InnerException }
    throw $e
  }
  return $netTask.Result
}

$script:ManagerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]
$script:PropsType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties]

function Get-GlobalManager {
  return Await ($script:ManagerType::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
}

function Find-SpotifySession($manager) {
  foreach ($session in @($manager.GetSessions())) {
    if ($session.SourceAppUserModelId -match 'Spotify') { return $session }
  }
  return $null
}

function Write-Json($payload) {
  [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress -Depth 3))
  [Console]::Out.Flush()
}

# Returns @{ Base64; Mime; Id } for the session thumbnail, or $null.
# The WinRT stream arrives as a __ComObject, so PowerShell cannot call the
# AsStreamForRead extension normally. Invoking it through reflection performs
# the COM interface conversion and copies the image into a plain .NET stream.
function Read-Thumbnail($thumbnail) {
  if (-not $thumbnail) { return $null }
  try {
    $raw = Await ($thumbnail.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
    if (-not $raw) { return $null }
    $netStream = $script:AsStreamForRead.Invoke($null, [object[]]@($raw))
    $memory = New-Object System.IO.MemoryStream
    $netStream.CopyTo($memory)
    $bytes = $memory.ToArray()
    $memory.Dispose()
    $netStream.Dispose()
    if ($bytes.Length -le 0 -or $bytes.Length -gt 8000000) { return $null }
    $mime = 'image/jpeg'
    if ($bytes.Length -ge 4 -and $bytes[0] -eq 0x89 -and $bytes[1] -eq 0x50 -and $bytes[2] -eq 0x4E -and $bytes[3] -eq 0x47) {
      $mime = 'image/png'
    }
    $md5 = [System.Security.Cryptography.MD5]::Create()
    try {
      $hash = $md5.ComputeHash($bytes)
    } finally {
      $md5.Dispose()
    }
    $id = ([System.BitConverter]::ToString($hash) -replace '-', '').ToLowerInvariant()
    return @{ Base64 = [Convert]::ToBase64String($bytes); Mime = $mime; Id = $id }
  } catch {
    return $null
  }
}

if (-not $Watch) {
  try {
    $manager = Get-GlobalManager
    $session = Find-SpotifySession $manager
    if (-not $session) { throw 'No Spotify desktop session is active on this PC.' }
    $ok = $false
    switch ($Action) {
      'toggle' { $ok = Await ($session.TryTogglePlayPauseAsync()) ([bool]) }
      'play' { $ok = Await ($session.TryPlayAsync()) ([bool]) }
      'pause' { $ok = Await ($session.TryPauseAsync()) ([bool]) }
      'next' { $ok = Await ($session.TrySkipNextAsync()) ([bool]) }
      'prev' { $ok = Await ($session.TrySkipPreviousAsync()) ([bool]) }
    }
    if ($ok) {
      Write-Json @{ v = 1; ok = $true }
      exit 0
    }
    Write-Json @{ v = 1; ok = $false; error = "Spotify desktop app did not accept '$Action'." }
    exit 1
  } catch {
    $e = $_.Exception
    while ($e.InnerException) { $e = $e.InnerException }
    Write-Json @{ v = 1; ok = $false; error = $e.Message }
    exit 1
  }
}

$interval = [Math]::Max(250, $IntervalMs)
$lastArtId = ''
$lastSignature = ''
$tick = 0

try {
  $manager = Get-GlobalManager
} catch {
  $e = $_.Exception
  while ($e.InnerException) { $e = $e.InnerException }
  Write-Json @{ v = 1; active = $false; error = "Windows media controls unavailable: $($e.Message)" }
  exit 1
}

while ($true) {
  $started = [DateTime]::UtcNow
  $session = $null
  try {
    # Re-request occasionally so a freshly opened Spotify window is discovered.
    if (($tick % 10) -eq 0) { $manager = Get-GlobalManager }
    $session = Find-SpotifySession $manager
  } catch {
    $session = $null
  }

  if (-not $session) {
    Write-Json @{ v = 1; active = $false }
    $lastSignature = ''
    $lastArtId = ''
  } else {
    try {
      $props = Await ($session.TryGetMediaPropertiesAsync()) $script:PropsType
      $playback = $session.GetPlaybackInfo()
      $timeline = $session.GetTimelineProperties()
      $title = [string]$props.Title
      $artist = [string]$props.Artist
      $album = [string]$props.AlbumTitle
      $playing = ([string]$playback.PlaybackStatus -eq 'Playing')
      $durMs = [Math]::Max(0, [Math]::Round([double]$timeline.EndTime.TotalMilliseconds - [double]$timeline.StartTime.TotalMilliseconds))
      $posMs = [Math]::Max(0, [Math]::Round([double]$timeline.Position.TotalMilliseconds - [double]$timeline.StartTime.TotalMilliseconds))
      if ($durMs -gt 0) { $posMs = [Math]::Min($posMs, $durMs) }

      if (-not $title) {
        Write-Json @{ v = 1; active = $false }
        $lastSignature = ''
        $lastArtId = ''
      } else {
        $signature = "$title|$artist|$album"
        $needArt = ($signature -ne $lastSignature) -or ($lastArtId -eq '' -and ($tick % 4) -eq 0)
        $artId = $lastArtId
        $artBase64 = $null
        $artMime = $null
        if ($needArt) {
          $thumb = Read-Thumbnail $props.Thumbnail
          if ($thumb) {
            $artId = $thumb.Id
            if ($artId -ne $lastArtId) {
              $artBase64 = $thumb.Base64
              $artMime = $thumb.Mime
            }
          } else {
            $artId = ''
          }
          $lastArtId = $artId
        }
        $lastSignature = $signature
        $payload = @{
          v = 1; active = $true
          appId = [string]$session.SourceAppUserModelId
          title = $title; artist = $artist; album = $album
          playing = $playing; posMs = $posMs; durMs = $durMs
          artId = [string]$artId
        }
        if ($artBase64) {
          $payload.art = $artBase64
          $payload.artMime = [string]$artMime
        }
        Write-Json $payload
      }
    } catch {
      $e = $_.Exception
      while ($e.InnerException) { $e = $e.InnerException }
      Write-Json @{ v = 1; active = $false; error = $e.Message }
    }
  }

  $tick += 1
  $elapsed = [int]([DateTime]::UtcNow - $started).TotalMilliseconds
  $sleep = [Math]::Max(50, $interval - $elapsed)
  Start-Sleep -Milliseconds $sleep
}
