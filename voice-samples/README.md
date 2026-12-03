# Voice samples

All samples use the same Indonesian line and Edge TTS, with pitch/rate shaping.

| File | Voice | Pitch | Rate |
| --- | --- | --- | --- |
| `current-gadis-id.mp3` | `id-ID-GadisNeural` (Indonesian) | +25 Hz | +8% |
| `japanese-nanami-id.mp3` | `ja-JP-NanamiNeural` (Japanese) | +25 Hz | +8% |
| `japanese-nanami-id-soft.mp3` | `ja-JP-NanamiNeural` (Japanese) | +10 Hz | +4% |
| `japanese-nanami-id-strong.mp3` | `ja-JP-NanamiNeural` (Japanese) | +35 Hz | +12% |
| `chinese-xiaoyi-id.mp3` | `zh-CN-XiaoyiNeural` (Mandarin cartoon) | +25 Hz | +8% |
| `korean-sunhi-id.mp3` | `ko-KR-SunHiNeural` (Korean) | +25 Hz | +8% |
| `japanese-nanami-en.mp3` | `ja-JP-NanamiNeural` (Japanese) | +25 Hz | +8% |
| `chinese-xiaoyi-en.mp3` | `zh-CN-XiaoyiNeural` (Mandarin cartoon) | +25 Hz | +8% |

The East Asian voices read Indonesian/English with an accent. That is the
tradeoff for the timbre. To switch, update `INFY_VOICE_TTS_VOICE_ID` and
`INFY_VOICE_TTS_VOICE_EN` in `.env`, then restart the service.

## Vestia Zeta RVC (current live)

These pass the Edge `zh-CN-XiaoyiNeural` output (+25 Hz, +8%) through Applio
with `megaaziib/hololive-rvc-models-v2` → `hololive-id/zeta` (`rmvpe`,
protect 0.33). Warm conversion is ~1 s for a 6.5 s clip.

| File | Language | RVC pitch | Index rate | Notes |
| --- | --- | --- | --- | --- |
| `zeta-mesugaki-id-p2.wav` | Indonesian | +2 | 0.5 | full mesugaki line, real bot path, peak-limited |
| `zeta-xiaoyi-id-p0.wav` | Indonesian | 0 | 0.5 | neutral |
| `zeta-xiaoyi-id-p2.wav` | Indonesian | +2 | 0.5 | current live setting |
| `zeta-xiaoyi-id-p4.wav` | Indonesian | +4 | 0.5 | brighter |
| `zeta-xiaoyi-id-p2-index07.wav` | Indonesian | +2 | 0.7 | closer to the model, more artefact risk |
| `zeta-xiaoyi-en-p2.wav` | English | +2 | 0.5 | same voice for English lines |

## Miku RVC candidates

These pass the Edge `zh-CN-XiaoyiNeural` output (+25 Hz, +8%) through Applio
with `binant/Hatsune_Miku__RVC_v2_` (`rmvpe`, protect 0.33). Each WAV keeps the
source duration and median pitch when `pitch 0`; conversion takes ~1.2 s per
6.5 s clip once the worker is warm.

| File | Language | RVC pitch | Index rate | Notes |
| --- | --- | --- | --- | --- |
| `miku-mesugaki-id-p0.wav` | Indonesian | 0 | 0.5 | full mesugaki line, real bot path |
| `miku-xiaoyi-id-p0.wav` | Indonesian | 0 | 0.5 | neutral reference |
| `miku-xiaoyi-id-p3.wav` | Indonesian | +3 | 0.5 | brighter |
| `miku-xiaoyi-id-p6.wav` | Indonesian | +6 | 0.5 | brightest, most chipmunk risk |
| `miku-xiaoyi-id-p3-lessindex.wav` | Indonesian | +3 | 0.25 | keeps more source accent |
| `miku-xiaoyi-en-p0.wav` | English | 0 | 0.5 | neutral reference |
| `miku-xiaoyi-en-p3.wav` | English | +3 | 0.5 | brighter |

`index.html` plays all of them in the browser. Live settings live under
`INFY_VOICE_RVC_*` in `.env`.

Vestia Zeta is a Hololive Indonesia talent; the voicebank and character belong
to Cover Corp. The Miku voicebank and character are owned by Crypton Future
Media. These RVC models are community uploads with their own licenses; use them
only for lawful, non-deceptive personal projects, credit the model author, and
never present the output as the official character or a real person.
