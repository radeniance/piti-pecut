package voice

// G.711 mu-law <-> 16-bit linear PCM transcoder (8 kHz telephony for Twilio Media Streams <-> Gemini Live).

const (
	mulawBias = 0x84
	mulawClip = 32635
)

var mulawDecodeTable [256]int16

func init() {
	for i := 0; i < 256; i++ {
		u := ^byte(i)
		sign := (u & 0x80) != 0
		exponent := (u >> 4) & 0x07
		mantissa := u & 0x0F
		sample := int16(((int(mantissa) << 3) + mulawBias) << exponent)
		sample -= mulawBias
		if sign {
			sample = -sample
		}
		mulawDecodeTable[i] = sample
	}
}

// MuLawToPCM16LE decodes 8-bit G.711 mu-law bytes into 16-bit little-endian signed PCM bytes.
func MuLawToPCM16LE(mulaw []byte) []byte {
	out := make([]byte, len(mulaw)*2)
	for i, b := range mulaw {
		s := mulawDecodeTable[b]
		out[2*i] = byte(s)
		out[2*i+1] = byte(s >> 8)
	}
	return out
}

// PCM16LEToMuLaw encodes 16-bit little-endian signed PCM bytes into 8-bit G.711 mu-law bytes.
func PCM16LEToMuLaw(pcm []byte) []byte {
	n := len(pcm) / 2
	out := make([]byte, n)
	for i := 0; i < n; i++ {
		sample := int16(pcm[2*i]) | int16(pcm[2*i+1])<<8
		out[i] = linearToMuLaw(sample)
	}
	return out
}

// DownsamplePCM24kTo8k decimates 24 kHz 16-bit mono PCM (Gemini output) down to 8 kHz (Twilio telephony).
func DownsamplePCM24kTo8k(pcm24k []byte) []byte {
	samples := len(pcm24k) / 2
	outSamples := samples / 3
	out := make([]byte, outSamples*2)
	for i := 0; i < outSamples; i++ {
		idx := i * 3 * 2
		out[2*i] = pcm24k[idx]
		out[2*i+1] = pcm24k[idx+1]
	}
	return out
}

func linearToMuLaw(sample int16) byte {
	sign := byte(0)
	s := int(sample)
	if s < 0 {
		sign = 0x80
		s = -s
	}
	if s > mulawClip {
		s = mulawClip
	}
	s += mulawBias

	exponent := byte(7)
	for expMask := 0x4000; (s&expMask) == 0 && exponent > 0; exponent-- {
		expMask >>= 1
	}
	mantissa := byte((s >> (exponent + 3)) & 0x0F)
	return ^(sign | (exponent << 4) | mantissa)
}
