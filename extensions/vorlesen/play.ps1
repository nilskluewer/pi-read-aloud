param(
    [string]$WavePath = '',
    [string]$QueueDir = '',
    [Parameter(Mandatory = $true)][string]$StopPath,
    [Parameter(Mandatory = $true)][int]$OwnerId,
    [string]$Rate = '1'
)

$ErrorActionPreference = 'Stop'
if (-not $WavePath -and -not $QueueDir) { throw 'Either WavePath or QueueDir is required' }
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
} else {
    Add-Type -AssemblyName PresentationCore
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

function Update-MediaPlayer($Player) {
    # Deliver WPF media events on the STA thread while keeping cancellation responsive.
    $null = $Player.Dispatcher.Invoke([Action]{}, [Windows.Threading.DispatcherPriority]::Background)
}

function Play-WaveFile([string]$Path) {
    if ($speed -eq 1) {
        $opened = $false
        try {
            $null = Invoke-Mci ('open "' + $Path + '" type waveaudio alias pi_tts')
            $opened = $true
            if (Test-Stopped) { return }
            $clock = [Diagnostics.Stopwatch]::StartNew()
            $null = Invoke-Mci 'play pi_tts'
            while ((Invoke-Mci 'status pi_tts mode') -eq 'playing' -and -not (Test-Stopped)) {
                if ($clock.Elapsed.TotalMinutes -gt 8) { throw 'Speech playback timed out' }
                Start-Sleep -Milliseconds 100
            }
        } finally {
            if ($opened) {
                try { $null = Invoke-Mci 'close pi_tts' } catch {}
            }
        }
        return
    }

    $player = [Windows.Media.MediaPlayer]::new()
    $script:media = @{ Open = $false; Ended = $false; Failed = $false }
    try {
        $player.add_MediaOpened({ $script:media.Open = $true })
        $player.add_MediaEnded({ $script:media.Ended = $true })
        $player.add_MediaFailed({ $script:media.Failed = $true })
        $player.Open([uri]$Path)
        $openClock = [Diagnostics.Stopwatch]::StartNew()
        while (-not $script:media.Open -and -not $script:media.Failed -and -not (Test-Stopped) -and $openClock.Elapsed.TotalSeconds -lt 5) {
            Update-MediaPlayer $player
            Start-Sleep -Milliseconds 25
        }
        if (Test-Stopped) { return }
        if (-not $script:media.Open -or $script:media.Failed) { throw 'Windows could not open speech audio' }

        $clock = [Diagnostics.Stopwatch]::StartNew()
        $player.SpeedRatio = $speed
        $player.Play()
        while (-not $script:media.Ended -and -not $script:media.Failed -and -not (Test-Stopped)) {
            if ($clock.Elapsed.TotalMinutes -gt 12) { throw 'Speech playback timed out' }
            Update-MediaPlayer $player
            Start-Sleep -Milliseconds 50
        }
        if ($script:media.Failed) { throw 'Windows speech playback failed' }
    } finally {
        try { $player.Close() } catch {}
    }
}

$owner = Get-Process -Id $OwnerId -ErrorAction SilentlyContinue
if (-not $owner -or (Test-Stopped)) { exit 0 }
$spotify = $null
$paused = $false

try {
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

    if ($QueueDir) {
        $donePath = Join-Path $QueueDir 'done'
        $index = 0
        while (-not (Test-Stopped)) {
            $nextWave = Join-Path $QueueDir ('{0:D4}.wav' -f $index)
            $waitClock = [Diagnostics.Stopwatch]::StartNew()
            while (-not [IO.File]::Exists($nextWave) -and -not [IO.File]::Exists($donePath) -and -not (Test-Stopped)) {
                if ($waitClock.Elapsed.TotalMinutes -gt 5) { throw 'Timed out waiting for next speech chunk' }
                Start-Sleep -Milliseconds 30
            }
            if (Test-Stopped) { break }
            if (-not [IO.File]::Exists($nextWave)) { break }
            Play-WaveFile $nextWave
            $index++
        }
    } else {
        Play-WaveFile $WavePath
    }
} finally {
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
