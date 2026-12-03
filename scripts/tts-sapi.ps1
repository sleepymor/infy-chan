param(
  [Parameter(Mandatory = $true)][string]$TextFile,
  [Parameter(Mandatory = $true)][string]$OutputFile,
  [string]$VoiceName = "",
  [int]$Rate = 0
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Speech

$text = [System.IO.File]::ReadAllText($TextFile, [System.Text.Encoding]::UTF8)
if ([string]::IsNullOrWhiteSpace($text)) {
  throw "TTS text is empty"
}

$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  if ($VoiceName) {
    try { $synth.SelectVoice($VoiceName) } catch { }
  }
  $synth.Rate = [Math]::Max(-10, [Math]::Min(10, $Rate))
  $format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(
    48000,
    [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
    [System.Speech.AudioFormat.AudioChannel]::Mono
  )
  $synth.SetOutputToWaveFile($OutputFile, $format)
  $synth.Speak($text)
} finally {
  $synth.Dispose()
}
