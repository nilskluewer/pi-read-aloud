param(
    [Parameter(Mandatory = $true)][string]$WavePath,
    [Parameter(Mandatory = $true)][string]$StopPath,
    [Parameter(Mandatory = $true)][int]$OwnerId,
    [string]$Rate = '1'
)

$ErrorActionPreference = 'Stop'
$speed = [double]::Parse($Rate, [Globalization.CultureInfo]::InvariantCulture)
if ([double]::IsNaN($speed) -or $speed -lt 0.75 -or $speed -gt 2.5) { throw 'Invalid speech playback rate' }

if ($speed -eq 1) {
    Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
using System.Text;
public static class PiWave {
    [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
    public static extern int mciSendString(string command, StringBuilder response, int size, System.IntPtr callback);
}
'@
}

function Invoke-Mci([string]$Command) {
    $result = New-Object System.Text.StringBuilder 256
    $code = [PiWave]::mciSendString($Command, $result, $result.Capacity, [IntPtr]::Zero)
    if ($code -ne 0) { throw "Windows MCI: $code" }
    return $result.ToString()
}

function Wait-WinRt($Operation, [type]$ResultType) {
    $task = $asTask.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
    if (-not $task.Wait(3000)) { throw 'Windows media operation timed out' }
    return $task.Result
}

function Find-PlayingSpotify {
    $managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]
    $manager = Wait-WinRt ($managerType::RequestAsync()) $managerType
    return $manager.GetSessions() | Where-Object {
        $_.SourceAppUserModelId -match '^(Spotify(\.exe)?|SpotifyAB\.SpotifyMusic_[^!]+!Spotify)$' -and
        $_.GetPlaybackInfo().PlaybackStatus.ToString() -eq 'Playing'
    } | Select-Object -First 1
}

function Test-Stopped {
    return [IO.File]::Exists($StopPath) -or $owner.HasExited
}

$owner = Get-Process -Id $OwnerId -ErrorAction SilentlyContinue
if (-not $owner -or (Test-Stopped)) { exit 0 }
$spotify = $null
$paused = $false
$opened = $false
$player = $null

function Update-MediaPlayer {
    # Deliver WPF media events on the STA thread while keeping cancellation responsive.
    $null = $player.Dispatcher.Invoke([Action]{}, [Windows.Threading.DispatcherPriority]::Background)
}

try {
    if ($speed -eq 1) {
        $null = Invoke-Mci ('open "' + $WavePath + '" type waveaudio alias pi_tts')
        $opened = $true
    } else {
        Add-Type -AssemblyName PresentationCore
        $player = [Windows.Media.MediaPlayer]::new()
        $media = @{ Open = $false; Ended = $false; Failed = $false }
        $player.add_MediaOpened({ $media.Open = $true })
        $player.add_MediaEnded({ $media.Ended = $true })
        $player.add_MediaFailed({ $media.Failed = $true })
        $player.Open([uri]$WavePath)
        $openClock = [Diagnostics.Stopwatch]::StartNew()
        while (-not $media.Open -and -not $media.Failed -and -not (Test-Stopped) -and $openClock.Elapsed.TotalSeconds -lt 5) {
            Update-MediaPlayer
            Start-Sleep -Milliseconds 25
        }
        if (Test-Stopped) { return }
        if (-not $media.Open -or $media.Failed) { throw 'Windows could not open speech audio' }
    }
    if (Test-Stopped) { return }
    try {
        Add-Type -AssemblyName System.Runtime.WindowsRuntime
        $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
            $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and
            $_.GetParameters().Length -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
        } | Select-Object -First 1
        $spotify = Find-PlayingSpotify
        if ($spotify -and -not (Test-Stopped)) {
            if ($spotify.GetPlaybackInfo().Controls.IsPauseEnabled) {
                $paused = Wait-WinRt ($spotify.TryPauseAsync()) ([bool])
            }
            if ($paused) {
                # The command may be accepted before Spotify updates its playback state.
                for ($i = 0; $i -lt 10 -and -not (Test-Stopped) -and
                    $spotify.GetPlaybackInfo().PlaybackStatus.ToString() -eq 'Playing'; $i++) {
                    Start-Sleep -Milliseconds 75
                }
            }
            if (-not $paused -or $spotify.GetPlaybackInfo().PlaybackStatus.ToString() -eq 'Playing') {
                Write-Output 'spotify-pause-failed'
            }
        }
    } catch { Write-Output 'spotify-pause-failed' }
    if (Test-Stopped) { return }

    $clock = [Diagnostics.Stopwatch]::StartNew()
    if ($player) {
        $player.SpeedRatio = $speed
        $player.Play()
        while (-not $media.Ended -and -not $media.Failed -and -not (Test-Stopped)) {
            if ($clock.Elapsed.TotalMinutes -gt 12) { throw 'Speech playback timed out' }
            Update-MediaPlayer
            Start-Sleep -Milliseconds 50
        }
        if ($media.Failed) { throw 'Windows speech playback failed' }
    } else {
        $null = Invoke-Mci 'play pi_tts'
        while ((Invoke-Mci 'status pi_tts mode') -eq 'playing' -and -not (Test-Stopped)) {
            if ($clock.Elapsed.TotalMinutes -gt 8) { throw 'Speech playback timed out' }
            Start-Sleep -Milliseconds 100
        }
    }
} finally {
    if ($player) {
        try { $player.Close() } catch {}
    }
    if ($opened) {
        try { $null = Invoke-Mci 'close pi_tts' } catch {}
    }
    if ($paused) {
        try {
            $info = $spotify.GetPlaybackInfo()
            if ($info.PlaybackStatus.ToString() -eq 'Paused') {
                if (-not ($info.Controls.IsPlayEnabled -and (Wait-WinRt ($spotify.TryPlayAsync()) ([bool])))) {
                    Write-Output 'spotify-resume-failed'
                }
            }
        } catch { Write-Output 'spotify-resume-failed' }
    }
}
