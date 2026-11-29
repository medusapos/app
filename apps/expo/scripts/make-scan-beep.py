import math
from pathlib import Path
import struct
import wave

CHANNELS = 1  # The beep is mono.
SAMPLE_BYTES = 2  # Signed 16-bit PCM uses two bytes per sample.
SAMPLE_RATE = 22050  # Samples per second in the bundled asset.
FREQUENCY = 880  # Match the oscillator frequency in lib/scan-beep.ts.
DURATION = 0.1  # Match the tone length in lib/scan-beep.ts.
GAIN = 0.08  # Match the gain in lib/scan-beep.ts.
FADE_SECONDS = 0.005  # Ramp each end linearly to avoid clicks.
FULL_SCALE = 32767  # Largest positive signed 16-bit sample.

sample_count = round(DURATION * SAMPLE_RATE)
fade_samples = FADE_SECONDS * SAMPLE_RATE
frames = bytearray()
for index in range(sample_count):
    fade = min(1, index / fade_samples, (sample_count - 1 - index) / fade_samples)
    tone = math.sin(math.tau * FREQUENCY * index / SAMPLE_RATE)
    frames.extend(struct.pack('<h', round(FULL_SCALE * GAIN * fade * tone)))

with wave.open(str(Path(__file__).resolve().parents[1] / 'assets/scan-beep.wav'), 'wb') as wav:
    wav.setnchannels(CHANNELS)
    wav.setsampwidth(SAMPLE_BYTES)
    wav.setframerate(SAMPLE_RATE)
    wav.writeframes(frames)
