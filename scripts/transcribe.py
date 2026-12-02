"""Word timestamps for resolve-free-mcp's cut_by_transcript.

usage: python transcribe.py MEDIA [--model small] [--language xx]
Prints one JSON object on stdout: {"language": "...", "words": [{"word", "start", "end"}]}
Needs: pip install faster-whisper. Exit code 3 when it is missing.
"""
import json, sys, argparse

try:
    from faster_whisper import WhisperModel
except ImportError:
    sys.stderr.write("faster-whisper is not installed. Run: pip install faster-whisper\n")
    sys.exit(3)

ap = argparse.ArgumentParser()
ap.add_argument("media")
ap.add_argument("--model", default="small")
ap.add_argument("--language", default=None)
ap.add_argument("--device", default="cpu")
args = ap.parse_args()

model = WhisperModel(args.model, device=args.device, compute_type="int8" if args.device == "cpu" else "float16")
segs, info = model.transcribe(args.media, word_timestamps=True, vad_filter=False, beam_size=5,
                              condition_on_previous_text=False, language=args.language)
words = []
for s in segs:
    for w in (s.words or []):
        words.append({"word": w.word.strip(), "start": round(w.start, 3), "end": round(w.end, 3)})
sys.stdout.write(json.dumps({"language": info.language, "words": words}, ensure_ascii=False))
