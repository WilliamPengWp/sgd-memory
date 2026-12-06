#!/usr/bin/env python3
"""Multi-speaker neural TTS renderer for PTE Academic Summarize Group Discussion (SGD).

Synthesizes authentic 2-3 minute 3-speaker natural academic discussions using
distinct Australian, British, New Zealand, and US Microsoft Neural Voices via edge-tts
and stitches them cleanly with natural conversational pauses using ffmpeg.
"""

import argparse
import asyncio
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
import edge_tts

DEFAULT_OUT_DIR = Path(os.environ.get("SGD_AUDIO_DIR", "/var/lib/pte-quest/sgd-audio"))

# Authentic PTE Academic multi-accent voice casts: (narrator, speaker1, speaker2, speaker3)
VOICE_CASTS = [
    (
        "en-GB-RyanNeural",
        "en-AU-NatashaNeural",
        "en-AU-WilliamMultilingualNeural",
        "en-GB-SoniaNeural",
    ),
    (
        "en-GB-SoniaNeural",
        "en-US-AndrewNeural",
        "en-NZ-MollyNeural",
        "en-AU-WilliamMultilingualNeural",
    ),
    (
        "en-GB-RyanNeural",
        "en-GB-LibbyNeural",
        "en-NZ-MitchellNeural",
        "en-US-EmmaNeural",
    ),
    (
        "en-GB-SoniaNeural",
        "en-AU-NatashaNeural",
        "en-GB-ThomasNeural",
        "en-US-AndrewNeural",
    ),
]


def safe_slug(raw: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", str(raw or "").lower()).strip("-")
    return s[:64] or "discussion"


async def synth_segment(text: str, voice: str, out_mp3: Path, rate: str = "+0%") -> None:
    clean = re.sub(r"\s+", " ", text or "").strip()
    if not clean:
        return
    for attempt in range(3):
        try:
            comm = edge_tts.Communicate(clean, voice=voice, rate=rate)
            await comm.save(str(out_mp3))
            if out_mp3.exists() and out_mp3.stat().st_size > 200:
                return
        except Exception:
            if attempt == 2:
                raise
            await asyncio.sleep(0.8 * (attempt + 1))


def make_silence_mp3(duration_sec: float, out_mp3: Path) -> None:
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=24000:cl=mono",
            "-t",
            f"{duration_sec:.2f}",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "48k",
            str(out_mp3),
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=True,
        timeout=15,
    )


async def render_single_sgd(item: dict, out_dir: Path, force: bool = False) -> Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    slug = safe_slug(item.get("audioSlug") or item.get("title") or str(item.get("id", "sgd")))
    final_path = out_dir / f"sgd_{slug}.mp3"
    if not force and final_path.exists() and final_path.stat().st_size > 8000:
        return final_path

    turns = item.get("turns") or []
    narration = str(item.get("narration") or "").strip()
    if not turns:
        raise ValueError(f"SGD item {slug} has no turns")

    cast_idx = int(item.get("id", 0)) % len(VOICE_CASTS)
    narrator_voice, v1, v2, v3 = VOICE_CASTS[cast_idx]
    speaker_voices = [v1, v2, v3]

    with tempfile.TemporaryDirectory(prefix=f"sgd_{slug}_") as tmp:
        tmp_dir = Path(tmp)
        tasks = []
        seg_plan = []

        if narration:
            p = tmp_dir / "seg_000_narr.mp3"
            tasks.append((narration, narrator_voice, p, "-2%"))
            seg_plan.append(("audio", p))
            seg_plan.append(("pause", 0.95))

        for idx, turn in enumerate(turns):
            role_idx = int(turn.get("roleIdx", idx % 3)) % 3
            voice = speaker_voices[role_idx]
            text = str(turn.get("text") or "").strip()
            if not text:
                continue
            p = tmp_dir / f"seg_{idx + 1:03d}.mp3"
            # Subtle per-speaker rate variation for realistic conversational cadence
            rate = ["+0%", "+2%", "-2%"][role_idx]
            tasks.append((text, voice, p, rate))
            seg_plan.append(("audio", p))
            seg_plan.append(("pause", 0.48))

        # Bounded concurrency synthesis per discussion (4 parallel edge-tts streams)
        sem = asyncio.Semaphore(4)

        async def _run(t_text, t_voice, t_path, t_rate):
            async with sem:
                await synth_segment(t_text, t_voice, t_path, t_rate)

        await asyncio.gather(*[_run(*t) for t in tasks])

        # Prepare short/long silence clips once
        sil_short = tmp_dir / "sil_short.mp3"
        sil_long = tmp_dir / "sil_long.mp3"
        make_silence_mp3(0.48, sil_short)
        make_silence_mp3(0.95, sil_long)

        # Normalize every turn to identical 24kHz mono 48kbps MP3 and stitch smoothly via concat filter
        inputs = []
        for kind, val in seg_plan:
            if kind == "audio" and isinstance(val, Path) and val.exists() and val.stat().st_size > 200:
                inputs.append(val)
            elif kind == "pause":
                inputs.append(sil_long if val >= 0.8 else sil_short)

        if not inputs:
            raise RuntimeError(f"No audio segments generated for {slug}")

        concat_list = tmp_dir / "concat.txt"
        concat_list.write_text(
            "\n".join(f"file '{p.as_posix()}'" for p in inputs) + "\n",
            encoding="utf-8",
        )

        tmp_out = out_dir / f".sgd_{slug}.{os.getpid()}.tmp.mp3"
        subprocess.run(
            [
                "ffmpeg",
                "-nostdin",
                "-y",
                "-f",
                "concat",
                "-safe",
                "0",
                "-i",
                str(concat_list),
                "-ac",
                "1",
                "-ar",
                "24000",
                "-c:a",
                "libmp3lame",
                "-b:a",
                "48k",
                str(tmp_out),
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            check=True,
            timeout=60,
        )
        os.replace(tmp_out, final_path)
        return final_path


async def run_batch(items: list[dict], out_dir: Path, force: bool = False, limit: int = 0) -> None:
    target = items[:limit] if limit > 0 else items
    ok_cnt = 0
    skip_cnt = 0
    for idx, item in enumerate(target, start=1):
        slug = safe_slug(item.get("audioSlug") or item.get("title") or str(item.get("id", idx)))
        existing = out_dir / f"sgd_{slug}.mp3"
        if not force and existing.exists() and existing.stat().st_size > 8000:
            skip_cnt += 1
            continue
        try:
            out_p = await render_single_sgd(item, out_dir, force=force)
            ok_cnt += 1
            print(
                f"[sgd-tts] ({idx}/{len(target)}) rendered {out_p.name} ({out_p.stat().st_size // 1024} KB)",
                flush=True,
            )
        except Exception as exc:
            print(f"[sgd-tts] ({idx}/{len(target)}) WARN {slug}: {exc}", file=sys.stderr, flush=True)
    print(f"[sgd-tts] batch complete: rendered={ok_cnt}, cached={skip_cnt}, total={len(target)}", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--single-stdin", action="store_true", help="Render single SGD JSON from stdin")
    parser.add_argument("--batch-json", type=str, help="Path to predictions JSON containing sgd[]")
    parser.add_argument("--out-dir", type=str, default=str(DEFAULT_OUT_DIR))
    parser.add_argument("--force", action="store_true")
    parser.add_argument("--limit", type=int, default=0)
    args = parser.parse_args()

    out_dir = Path(args.out_dir)

    if args.single_stdin:
        item = json.loads(sys.stdin.read())
        out_p = asyncio.run(render_single_sgd(item, out_dir, force=args.force))
        print(json.dumps({"ok": True, "path": str(out_p), "size": out_p.stat().st_size}))
        return

    if args.batch_json:
        data = json.loads(Path(args.batch_json).read_text(encoding="utf-8"))
        items = data.get("sgd") if isinstance(data, dict) else data
        if not isinstance(items, list):
            raise SystemExit("JSON must contain an sgd array")
        asyncio.run(run_batch(items, out_dir, force=args.force, limit=args.limit))
        return

    parser.print_help()


if __name__ == "__main__":
    main()
