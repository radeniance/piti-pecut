package voice

import "testing"

func TestMuLawCodecAndDownsample(t *testing.T) {
	// 6 samples at 24 kHz = 12 bytes -> downsampled to 2 samples at 8 kHz = 4 bytes -> 2 mu-law bytes
	pcm24k := []byte{
		0x00, 0x10, 0x00, 0x10, 0x00, 0x10,
		0x00, 0xF0, 0x00, 0xF0, 0x00, 0xF0,
	}
	pcm8k := DownsamplePCM24kTo8k(pcm24k)
	if len(pcm8k) != 4 {
		t.Fatalf("expected 4 bytes after 3x downsample, got %d", len(pcm8k))
	}
	mulaw := PCM16LEToMuLaw(pcm8k)
	if len(mulaw) != 2 {
		t.Fatalf("expected 2 mu-law bytes, got %d", len(mulaw))
	}
	decoded := MuLawToPCM16LE(mulaw)
	if len(decoded) != 4 {
		t.Fatalf("expected 4 decoded PCM bytes, got %d", len(decoded))
	}
}
