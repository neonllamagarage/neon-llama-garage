#!/usr/bin/env python3
"""
Automated 4-Reel Production Video Pipeline for Neon Llama Garage.

1. Hydrates batch metadata (model, theme, price, qty, chase_qty, driveFolderId)
   from NLG_WORKER_URL (/api/storefront-feed?scope=studio) with env var overrides.
2. Downloads raw video clips & hero photos from the car's Google Drive folder,
   plus intro.mp4, outro.mp4, and phase-specific MP3 tracks from NLG_Reel_Assets.
3. Calls Gemini (with 429/5xx retry + deterministic fallback) to plan punchy cut lists for:
   VID_TEASER (~10s), VID_REVEAL (~12s), VID_LAUNCH (~16s).
4. Renders crisp 1080x1920 30fps H.264 + 44100Hz stereo AAC reels with:
   - Shifted intro/outro loop seam so every reel opens on the full centered Neon Llama
     Garage sign + wink before punching into the hyperspace tunnel, and loops seamlessly
   - 1.8x-2.3x sped-up normalized clips w/ quick xfade transitions
   - Beat-aligned synthwave audio synced to the tunnel-to-car smash cut, loudnorm,
     0.15s fade-in, and smooth 0.7s log fade-out
   - Orbitron + Rajdhani cyberpunk HUD lower-third overlays (0x07090e@0.82 pill,
     neon pink/cyan accent bars, social-safe lower-third zone, 0.20s alpha fade in/out)
5. Uploads all 4 .mp4 files back to Google Drive (non-fatal on SA quota) and
   Cloudflare R2 (with HTTP 200 verification & Worker R2 bridge fallback),
   then syncs the reel URLs back to Studio via NLG_WORKER_URL.
"""
import json
import math
import os
import re
import struct
import subprocess
import tempfile
import time
from pathlib import Path

import boto3
import requests
from google.oauth2 import service_account
from googleapiclient.discovery import build
from googleapiclient.http import MediaFileUpload, MediaIoBaseDownload

PHASES = ["VID_TEASER", "VID_REVEAL", "VID_LAUNCH"]

VIDEO_EXTS = {".mp4", ".mov", ".m4v", ".webm", ".mkv"}
IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp"}

# Exact audio track per reel phase
PHASE_AUDIO_PREFS = {
    "VID_TEASER": ["under_full_torque"],
    "VID_REVEAL": ["gravity_override"],
    "VID_LAUNCH": ["launch soundtrack", "launch_soundtrack", "launch"],
}

# Verified beat-drop timestamps (seconds) for known NLG synthwave tracks
TRACK_DROP_SECONDS = {
    "under_full_torque": 8.0,
    "gravity_override": 16.0,
    "launch soundtrack": 2.0,
    "launch_soundtrack": 2.0,
}

# Target body durations (excluding ~3.53s combined shifted intro + outro)
PHASE_CONFIG = {
    "VID_TEASER": {
        "target_body_dur": 6.0,   # ~9.5s total
        "clip_count": 2,
        "speed": 2.25,
        "transitions": ["fade"],
        "trans_dur": 0.25,
    },
    "VID_REVEAL": {
        "target_body_dur": 8.8,   # ~12s total
        "clip_count": 4,
        "speed": 1.85,
        "transitions": ["dissolve", "fadeblack", "smoothleft", "fadeblack"],
        "trans_dur": 0.22,
    },
    "VID_LAUNCH": {
        "target_body_dur": 12.8,  # ~16s total
        "clip_count": 5,
        "speed": 2.05,
        "transitions": ["fadeblack", "wipeleft", "smoothleft", "zoomin", "fadeblack"],
        "trans_dur": 0.20,
    },
}

PHASE_TO_WORKER_KEY = {
    "VID_TEASER": "teaserVideoUrl",
    "VID_REVEAL": "revealVideoUrl",
    "VID_LAUNCH": "launchVideoUrl",
}

# Neon Llama Garage HUD palette
HUD_BG_COLOR = "0x07090e@0.82"
NEON_PINK = "0xff107a"
NEON_CYAN = "0x00f0ff"
HUD_FADE_SEC = 0.20

# Intro/outro loop seam shift:
# In the 2.067s outro.mp4, the full centered Neon Llama Garage sign glows from 0.50s-1.60s
# with the llama wink at 1.25s-1.35s, then punches into the hyperspace tunnel at 1.65s-2.067s.
# Slicing at 1.18s moves the last ~0.89s (centered sign + wink + tunnel punch-in) onto the
# front of intro.mp4 (shifting >=0.5s earlier than the old tunnel cutoff) while trimming
# outro.mp4 to [0.00s..1.18s] so the reel loops frame-accurately with zero double-play.
OUTRO_WINK_CUT_SEC = 1.18
MIN_LOOP_SHIFT_SEC = 0.50


def find_brand_fonts() -> tuple[str, str]:
    """Return (primary_font, secondary_font) preferring bundled Orbitron + Rajdhani .ttf files."""
    repo_root = Path(__file__).resolve().parent.parent
    primary_candidates = [
        repo_root / "assets" / "fonts" / "Orbitron-Bold.ttf",
        repo_root / "assets" / "fonts" / "Orbitron-Black.ttf",
        repo_root / "assets" / "fonts" / "Orbitron-ExtraBold.ttf",
        repo_root / "scripts" / "fonts" / "Montserrat-ExtraBold.ttf",
        Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),
        Path("/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"),
        Path("/usr/share/fonts/truetype/freefont/FreeSansBold.ttf"),
    ]
    secondary_candidates = [
        repo_root / "assets" / "fonts" / "Orbitron-Bold.ttf",
        repo_root / "assets" / "fonts" / "Rajdhani-Bold.ttf",
        repo_root / "assets" / "fonts" / "Orbitron-ExtraBold.ttf",
        repo_root / "scripts" / "fonts" / "Montserrat-ExtraBold.ttf",
        Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),
        Path("/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"),
        Path("/usr/share/fonts/truetype/freefont/FreeSansBold.ttf"),
    ]
    primary = next((str(p) for p in primary_candidates if p.exists()), "")
    secondary = next((str(p) for p in secondary_candidates if p.exists()), primary)
    if not primary:
        raise RuntimeError("No bold .ttf font found for FFmpeg drawtext")
    return primary, secondary


def run_cmd(cmd: list[str], capture: bool = False) -> subprocess.CompletedProcess:
    return subprocess.run(
        cmd,
        check=True,
        stdout=subprocess.PIPE if capture else None,
        stderr=subprocess.PIPE if capture else None,
        text=True,
    )


def ffprobe_duration(path: Path) -> float:
    try:
        res = run_cmd(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                str(path),
            ],
            capture=True,
        )
        val = float((res.stdout or "0").strip())
        return val if val > 0 else 0.0
    except Exception:
        return 0.0


def get_drive_service():
    sa_raw = os.environ.get("GOOGLE_SERVICE_ACCOUNT_JSON", "")
    if not sa_raw:
        raise RuntimeError("GOOGLE_SERVICE_ACCOUNT_JSON secret is required")
    creds = service_account.Credentials.from_service_account_info(
        json.loads(sa_raw),
        scopes=["https://www.googleapis.com/auth/drive"],
    )
    return build("drive", "v3", credentials=creds)


def list_folder_files(drive, folder_id: str) -> list[dict]:
    if not folder_id:
        return []
    files = []
    page_token = None
    while True:
        res = (
            drive.files()
            .list(
                q=f"'{folder_id}' in parents and trashed = false",
                fields="nextPageToken, files(id, name, mimeType, size)",
                pageSize=200,
                pageToken=page_token,
                supportsAllDrives=True,
                includeItemsFromAllDrives=True,
            )
            .execute()
        )
        files.extend(res.get("files", []))
        page_token = res.get("nextPageToken")
        if not page_token:
            break
    return files


def download_file(drive, file_id: str, dest_path: Path):
    request = drive.files().get_media(fileId=file_id, supportsAllDrives=True)
    with open(dest_path, "wb") as fh:
        downloader = MediaIoBaseDownload(fh, request)
        done = False
        while not done:
            _, done = downloader.next_chunk()


def upload_or_update_drive(drive, folder_id: str, local_path: Path) -> str | None:
    """Upload MP4 to Drive folder, updating in place if a file with the same name exists."""
    try:
        existing = (
            drive.files()
            .list(
                q=f"'{folder_id}' in parents and name = '{local_path.name}' and trashed = false",
                fields="files(id, name)",
                pageSize=5,
                supportsAllDrives=True,
                includeItemsFromAllDrives=True,
            )
            .execute()
            .get("files", [])
        )
        media = MediaFileUpload(str(local_path), mimetype="video/mp4", resumable=True)
        if existing:
            file_id = existing[0]["id"]
            drive.files().update(
                fileId=file_id,
                media_body=media,
                fields="id",
                supportsAllDrives=True,
            ).execute()
            print(f"[info] Updated existing Drive file {local_path.name} ({file_id})")
            return file_id
        created = (
            drive.files()
            .create(
                body={"name": local_path.name, "parents": [folder_id]},
                media_body=media,
                fields="id",
                supportsAllDrives=True,
            )
            .execute()
        )
        print(f"[info] Created Drive file {local_path.name} ({created['id']})")
        return created["id"]
    except Exception as exc:
        print(f"[warn] Drive upload skipped for {local_path.name} (R2 upload will proceed): {exc}")
        return None


def fetch_batch_metadata(worker_url: str, batch_id: str) -> dict:
    if not worker_url:
        return {}
    try:
        base = worker_url.rstrip("/")
        resp = requests.get(f"{base}/api/storefront-feed?scope=studio", timeout=20)
        resp.raise_for_status()
        data = resp.json()
        for b in data.get("batches", []):
            if str(b.get("id", "")).strip().upper() == batch_id.strip().upper():
                return b
    except Exception as exc:
        print(f"[warn] Could not fetch batch metadata from Worker: {exc}")
    return {}


def sync_reels_to_worker(worker_url: str, batch_id: str, results: dict, folder_id: str) -> bool:
    if not worker_url:
        return False
    try:
        base = worker_url.rstrip("/")
        resp = requests.get(f"{base}/api/storefront-feed?scope=studio", timeout=20)
        resp.raise_for_status()
        batches = resp.json().get("batches", [])
        updated = False
        synced_count = 0
        for b in batches:
            if str(b.get("id", "")).strip().upper() == batch_id.strip().upper():
                pa = b.get("pipelineAssets")
                if not isinstance(pa, dict):
                    pa = {}
                    b["pipelineAssets"] = pa
                for phase, url in results.items():
                    if url:
                        b[PHASE_TO_WORKER_KEY[phase]] = url
                        pa[phase] = [url]
                        synced_count += 1
                if folder_id and not b.get("driveFolderId"):
                    b["driveFolderId"] = folder_id
                updated = True
                break
        if updated:
            sync_resp = requests.post(
                f"{base}/api/sync-batches",
                json={"batches": batches},
                timeout=25,
            )
            sync_resp.raise_for_status()
            print(f"[info] Synced {synced_count} reel URL(s) for {batch_id} to Worker SSoT.")
            return True
        print(f"[warn] Batch {batch_id} not found in Worker SSoT; skipping sync.")
        return False
    except Exception as exc:
        print(f"[warn] Worker sync failed (non-fatal): {exc}")
        return False


def is_usable_source_media(name: str, mime: str) -> bool:
    up = name.upper()
    # Skip previously rendered final reels and non-media files
    if any(up.startswith(f"[{p}]") for p in PHASES):
        return False
    if up.endswith(".LNK") or "photoshop" in (mime or "").lower():
        return False
    ext = Path(name).suffix.lower()
    if ext in VIDEO_EXTS or ext in IMAGE_EXTS:
        # Exclude decal/template files that aren't showcase photos
        if up.startswith(("[DCL_", "[PKG_EXTRA", "[ART_CARD")):
            return False
        return True
    return False


def classify_media(media_info: list[dict]) -> dict[str, list[dict]]:
    """Categorize available media into semantic buckets for smart planning & fallbacks."""
    buckets = {
        "all_videos": [],
        "all_images": [],
        "car_motion": [],
        "chase": [],
        "pkg_video": [],
        "pkg_image": [],
        "turntable": [],
        "detail": [],
    }
    for m in media_info:
        up = m["name"].upper()
        is_vid = m["type"] == "video"
        if is_vid:
            buckets["all_videos"].append(m)
        else:
            buckets["all_images"].append(m)

        if "CHASE" in up:
            buckets["chase"].append(m)
        if any(k in up for k in ("_TT]", "_TT_", "TURNTABLE", "CARD_TT", "PKG_TT")):
            buckets["turntable"].append(m)
        if any(k in up for k in ("PKG", "CARD", "MASTER_F")):
            if is_vid:
                buckets["pkg_video"].append(m)
            else:
                buckets["pkg_image"].append(m)
        if any(k in up for k in ("CAR_MACRO", "VID_EXTRA", "LOOSE", "TOP", "DCL_CU")):
            if is_vid:
                buckets["car_motion"].append(m)
            buckets["detail"].append(m)

    # Ensure untagged videos are also eligible for car_motion
    for m in buckets["all_videos"]:
        if m not in buckets["car_motion"] and m not in buckets["pkg_video"] and m not in buckets["chase"]:
            buckets["car_motion"].append(m)

    return buckets


def pick_clip_spec(item: dict, out_dur: float, speed: float, offset_frac: float = 0.15) -> dict:
    """Create a validated clip spec ensuring start + raw_dur fits inside source duration."""
    if item["type"] == "image":
        return {"file": item["name"], "start": 0.0, "out_duration": out_dur, "speed": 1.0}
    src_dur = max(item.get("duration", 4.0), 1.0)
    raw_needed = out_dur * speed
    if raw_needed >= src_dur * 0.92:
        # Clamp speed so we have enough source material without freezing
        adj_speed = max(1.0, (src_dur * 0.90) / max(out_dur, 0.5))
        start = 0.0
        return {"file": item["name"], "start": round(start, 2), "out_duration": round(out_dur, 2), "speed": round(adj_speed, 2)}
    max_start = max(0.0, src_dur - raw_needed - 0.1)
    start = min(max_start, src_dur * offset_frac)
    return {"file": item["name"], "start": round(start, 2), "out_duration": round(out_dur, 2), "speed": round(speed, 2)}


def clamp_raw_vid_starts(plan: dict, media_info: list[dict]) -> dict:
    """Enforce hard >=4.5s start floor on all RAW_VID_* clips so dead/glare lead-in is never used."""
    by_name = {m["name"]: m for m in media_info}
    for phase_spec in plan.values():
        for clip in phase_spec.get("clips", []):
            fname = str(clip.get("file", ""))
            if not fname.upper().startswith("RAW_VID_"):
                continue
            item = by_name.get(fname)
            if not item or item.get("type") != "video":
                continue
            src_duration = max(float(item.get("duration", 1.0)), 1.0)
            clip_duration = float(clip.get("out_duration", 2.2)) * float(clip.get("speed", 1.0))
            floor = min(4.5, max(0.0, src_duration - clip_duration - 0.5))
            clamped = max(float(clip.get("start", 0.0)), floor)
            if clamped + clip_duration > src_duration - 0.05:
                clamped = max(0.0, src_duration - clip_duration - 0.05)
            clip["start"] = round(clamped, 2)
    return plan


def build_fallback_cut_list(media_info: list[dict], chase_qty: int) -> dict:
    """Deterministic, high-energy fallback cut list when Gemini is unavailable or incomplete."""
    b = classify_media(media_info)
    pool_vid = b["all_videos"] or b["all_images"]
    if not pool_vid:
        raise RuntimeError("No usable video or image files found in car Drive folder")

    def choose(preferred: list[dict], count: int, avoid: set[str] | None = None) -> list[dict]:
        chosen = []
        used = set(avoid or set())
        for src_list in (preferred, b["all_videos"], b["all_images"]):
            for m in src_list:
                if len(chosen) >= count:
                    break
                if m["name"] not in used:
                    chosen.append(m)
                    used.add(m["name"])
        idx = 0
        while len(chosen) < count:
            chosen.append(pool_vid[idx % len(pool_vid)])
            idx += 1
        return chosen

    plan = {}

    # VID_TEASER: 2 strong clips totaling ~6.0s:
    # Clip 1 (3.0s): RAW_VID_CAR_CU / RAW_VID_CAR_MACRO starting >= 4.5s
    # Clip 2 (3.0s): IMG_DCL_CU (decal macro still) with Ken Burns push-in
    cu_pref = [m for m in b["car_motion"] if any(k in m["name"].upper() for k in ("RAW_VID_CAR_CU", "RAW_VID_CAR_MACRO"))]
    clip1_src = choose(cu_pref + b["car_motion"] + b["turntable"] + b["pkg_video"], 1)[0]
    dcl_pref = [m for m in b["all_images"] if "IMG_DCL_CU" in m["name"].upper()]
    clip2_src = choose(dcl_pref + b["detail"] + b["all_images"], 1, {clip1_src["name"]})[0]
    plan["VID_TEASER"] = {
        "clips": [
            pick_clip_spec(clip1_src, 3.0, 2.25, 0.45),
            pick_clip_spec(clip2_src, 3.0, 1.0, 0.0),
        ]
    }

    # VID_REVEAL: 3 clean turntable/hero clips (~3.08s each @ 1.85x)
    r_clips = choose(b["turntable"] + b["pkg_video"] + b["car_motion"], 3)
    plan["VID_REVEAL"] = {
        "clips": [pick_clip_spec(m, 3.08, 1.85, 0.12 + 0.15 * i) for i, m in enumerate(r_clips)]
    }

    # VID_LAUNCH: loose car motion -> Chase highlight (if chase_qty > 0) -> packaged cardback hero
    launch_items = []
    used_l = set()
    for m in choose(b["car_motion"], 2):
        launch_items.append(m)
        used_l.add(m["name"])
    if chase_qty > 0 and b["chase"]:
        launch_items.append(b["chase"][0])
        used_l.add(b["chase"][0]["name"])
    else:
        for m in choose(b["detail"] + b["all_videos"], 1, used_l):
            launch_items.append(m)
            used_l.add(m["name"])
    pkg_pool = b["pkg_video"] + b["turntable"] + b["pkg_image"]
    for m in choose(pkg_pool, 2, used_l):
        launch_items.append(m)
        used_l.add(m["name"])

    plan["VID_LAUNCH"] = {
        "clips": [pick_clip_spec(m, 2.72, 2.05, 0.12 + 0.12 * (i % 3)) for i, m in enumerate(launch_items[:5])]
    }

    return clamp_raw_vid_starts(plan, media_info)


def _extract_json_object(raw_text: str) -> dict:
    """Parse JSON from Gemini output even if wrapped in markdown fences or prose."""
    cleaned = raw_text.strip()
    cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned)
    cleaned = re.sub(r"\s*```$", "", cleaned)
    try:
        parsed = json.loads(cleaned)
        if isinstance(parsed, dict):
            return parsed
    except Exception:
        pass
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end > start:
        parsed = json.loads(cleaned[start : end + 1])
        if isinstance(parsed, dict):
            return parsed
    raise ValueError("Gemini response did not contain a valid JSON object")


def generate_cut_list(
    batch_id: str,
    model: str,
    theme: str,
    chase_qty: int,
    media_info: list[dict],
) -> dict:
    """Ask Gemini for an editorial cut list with 429/5xx retry + deterministic fallback safety."""
    fallback = build_fallback_cut_list(media_info, chase_qty)
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        print("[warn] GEMINI_API_KEY missing; using deterministic fallback cut list.")
        return fallback

    media_summary = [
        {"file": m["name"], "type": m["type"], "duration_sec": round(m["duration"], 2)}
        for m in media_info
    ]
    prompt = f"""
You are a senior short-form video editor for Neon Llama Garage custom 1/64 diecast drops.
Car: {theme} {model} (Batch {batch_id}, Chase_Qty={chase_qty}).
Available media files with exact durations:
{json.dumps(media_summary, indent=2)}

Return ONLY valid JSON with keys: VID_TEASER, VID_REVEAL, VID_LAUNCH.
Each key maps to {{"clips": [{{"file": "<exact filename>", "start": <float seconds>, "out_duration": <float final seconds after speedup>, "speed": <float 1.8 to 2.3>}}]}}.

Editorial rules:
- Prefer video clips over still images whenever available.
- Never exceed a video's duration: start + (out_duration * speed) MUST be <= duration_sec.
- VID_TEASER: 2 clips totaling ~6.0s: (1) RAW_VID_CAR_CU or RAW_VID_CAR_MACRO starting >= 4.5s, out_duration 3.0s, speed 2.1-2.3; (2) IMG_DCL_CU (or detail still) out_duration 3.0s, speed 1.0.
- VID_REVEAL: 3 clean turntable/hero motion clips, out_duration ~2.9-3.2s each, speed 1.8-2.0.
- VID_LAUNCH: 5 clips sequenced as: (1-2) loose car motion, (3) Chase highlight clip if Chase_Qty > 0 else detail clip, (4-5) packaged cardback turntable/hero shots; out_duration ~2.5-2.8s each, speed 1.9-2.2.
Return ONLY raw JSON (no markdown fences).
"""
    ai_plan = None
    url = f"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key={api_key}"
    payload = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {"responseMimeType": "application/json"},
    }
    for attempt in range(1, 4):
        try:
            resp = requests.post(url, json=payload, timeout=60)
            if resp.status_code in (429, 500, 502, 503, 504):
                wait_s = 2 ** attempt
                print(f"[warn] Gemini HTTP {resp.status_code} on attempt {attempt}/3; retrying in {wait_s}s...")
                time.sleep(wait_s)
                continue
            resp.raise_for_status()
            data = resp.json()
            text = data["candidates"][0]["content"]["parts"][0]["text"]
            ai_plan = _extract_json_object(text)
            break
        except Exception as exc:
            if attempt < 3:
                wait_s = 2 ** attempt
                print(f"[warn] Gemini attempt {attempt}/3 failed ({exc}); retrying in {wait_s}s...")
                time.sleep(wait_s)
            else:
                print(f"[warn] Gemini cut list failed after 3 attempts ({exc}); using deterministic fallback.")
                return fallback

    if not isinstance(ai_plan, dict):
        print("[warn] Gemini cut list returned no valid plan; using deterministic fallback.")
        return fallback

    # Validate every clip from Gemini against actual files & probed durations
    by_name = {m["name"]: m for m in media_info}
    validated = {}
    for phase in PHASES:
        cfg = PHASE_CONFIG[phase]
        raw_clips = (ai_plan.get(phase) or {}).get("clips") or []
        good_clips = []
        for c in raw_clips:
            if not isinstance(c, dict):
                continue
            fname = str(c.get("file", ""))
            if fname not in by_name:
                continue
            item = by_name[fname]
            try:
                out_dur = max(1.2, min(4.0, float(c.get("out_duration", 2.2))))
                speed = 1.0 if item["type"] == "image" else max(1.8, min(2.3, float(c.get("speed", cfg["speed"]))))
                start = max(0.0, float(c.get("start", 0.0)))
            except Exception:
                continue
            if item["type"] == "video":
                src_dur = max(item["duration"], 1.0)
                raw_needed = out_dur * speed
                if start + raw_needed > src_dur - 0.05:
                    if raw_needed <= src_dur * 0.92:
                        start = max(0.0, src_dur - raw_needed - 0.1)
                    else:
                        start = 0.0
                        speed = max(1.0, (src_dur * 0.90) / out_dur)
            good_clips.append(
                {
                    "file": fname,
                    "start": round(start, 2),
                    "out_duration": round(out_dur, 2),
                    "speed": round(speed, 2),
                }
            )
        if len(good_clips) < 2:
            print(f"[warn] Phase {phase} had too few valid Gemini clips; using fallback.")
            validated[phase] = fallback[phase]
        else:
            validated[phase] = {"clips": good_clips[: cfg["clip_count"]]}
    return clamp_raw_vid_starts(validated, media_info)


def resolve_phase_audio(phase: str, audio_files: dict[str, Path]) -> Path | None:
    prefs = PHASE_AUDIO_PREFS.get(phase, [])
    for key_sub in prefs:
        for name_low, path in audio_files.items():
            if key_sub in name_low:
                return path
    return next(iter(audio_files.values()), None)


def detect_track_drop_sec(music_path: Path) -> float:
    """Find the musical downbeat/drop timestamp in seconds for a synthwave track."""
    name_low = music_path.name.lower()
    for key_sub, drop_s in TRACK_DROP_SECONDS.items():
        if key_sub in name_low:
            return drop_s
    # Dynamic RMS energy scan over first 30s (0.5s windows) for any new track
    try:
        raw = subprocess.check_output(
            ["ffmpeg", "-v", "error", "-i", str(music_path), "-t", "30", "-ac", "1", "-ar", "10000", "-f", "s16le", "-"],
            stderr=subprocess.DEVNULL,
        )
        samples = struct.unpack(f"<{len(raw) // 2}h", raw)
        win = 5000  # 0.5s
        dbs = []
        for i in range(0, len(samples) - win, win):
            chunk = samples[i : i + win]
            rms = math.sqrt(sum(s * s for s in chunk) / win)
            db = 20.0 * math.log10(max(rms, 1e-6) / 32768.0)
            dbs.append((i / 10000.0, db))
        if dbs:
            peak_db = max(db for _, db in dbs)
            threshold = peak_db - 3.5
            for sec, db in dbs:
                if sec >= 1.5 and db >= threshold:
                    return sec
    except Exception as exc:
        print(f"[warn] Dynamic beat drop scan failed for {music_path.name}: {exc}")
    return 0.0


def compute_audio_start_offset(music_path: Path, body_start: float, total_dur: float) -> float:
    """Align the track's beat drop with the tunnel-to-car smash cut (`body_start`)."""
    track_dur = ffprobe_duration(music_path)
    drop_sec = detect_track_drop_sec(music_path)
    desired_start = max(0.0, drop_sec - body_start)
    if track_dur > 0 and desired_start + total_dur > track_dur - 0.5:
        desired_start = max(0.0, track_dur - total_dur - 0.5)
    return round(desired_start, 3)


def prepare_shifted_loop_segments(
    work_dir: Path,
    intro_path: Path | None,
    outro_path: Path | None,
) -> tuple[Path | None, Path | None]:
    """
    Shift the intro/outro loop seam earlier so every reel opens on the full, centered
    Neon Llama Garage sign + wink before punching into the hyperspace tunnel, and align
    the outro tail to the exact same boundary for a seamless loop.
    """
    has_intro = bool(intro_path and intro_path.exists() and ffprobe_duration(intro_path) > 0.3)
    has_outro = bool(outro_path and outro_path.exists() and ffprobe_duration(outro_path) > 0.3)

    if not has_intro and not has_outro:
        return None, None

    norm_vf = (
        "scale=1080:1920:force_original_aspect_ratio=increase,"
        "crop=1080:1920,fps=30,setsar=1,format=yuv420p"
    )

    if has_intro and has_outro:
        outro_dur = ffprobe_duration(outro_path)
        intro_dur = ffprobe_duration(intro_path)
        # Cut outro at OUTRO_WINK_CUT_SEC (~1.18s) so we move at least 0.5s (actually ~0.89s)
        # of the centered sign + wink + tunnel punch-in to the start of intro.mp4.
        cut_sec = min(OUTRO_WINK_CUT_SEC, max(0.5, outro_dur - MIN_LOOP_SHIFT_SEC))
        if outro_dur - cut_sec >= 0.35 and cut_sec >= 0.45:
            shifted_intro = work_dir / "shifted_intro.mp4"
            shifted_outro = work_dir / "shifted_outro.mp4"

            # Shifted intro = outro[cut_sec..end] + intro[0..end]
            run_cmd(
                [
                    "ffmpeg", "-y", "-v", "error",
                    "-ss", f"{cut_sec:.3f}", "-i", str(outro_path),
                    "-i", str(intro_path),
                    "-filter_complex",
                    f"[0:v]{norm_vf},setpts=PTS-STARTPTS[v0];"
                    f"[1:v]{norm_vf},setpts=PTS-STARTPTS[v1];"
                    f"[v0][v1]concat=n=2:v=1:a=0[vout]",
                    "-map", "[vout]",
                    "-r", "30", "-c:v", "libx264", "-preset", "veryfast", "-crf", "17",
                    "-pix_fmt", "yuv420p", "-an",
                    str(shifted_intro),
                ]
            )

            # Shifted outro = outro[0..cut_sec]
            run_cmd(
                [
                    "ffmpeg", "-y", "-v", "error",
                    "-i", str(outro_path),
                    "-t", f"{cut_sec:.3f}",
                    "-vf", f"{norm_vf},setpts=PTS-STARTPTS",
                    "-r", "30", "-c:v", "libx264", "-preset", "veryfast", "-crf", "17",
                    "-pix_fmt", "yuv420p", "-an",
                    str(shifted_outro),
                ]
            )
            print(
                f"[info] Shifted loop seam earlier by {outro_dur - cut_sec:.2f}s "
                f"(cut={cut_sec:.2f}s): intro={ffprobe_duration(shifted_intro):.2f}s "
                f"(was {intro_dur:.2f}s), outro={ffprobe_duration(shifted_outro):.2f}s "
                f"(was {outro_dur:.2f}s)"
            )
            return shifted_intro, shifted_outro

    # Fallback: normalize whichever of intro/outro is present
    norm_intro = None
    norm_outro = None
    if has_intro:
        norm_intro = work_dir / "norm_intro.mp4"
        run_cmd(
            [
                "ffmpeg", "-y", "-v", "error", "-i", str(intro_path),
                "-vf", f"{norm_vf},setpts=PTS-STARTPTS",
                "-r", "30", "-c:v", "libx264", "-preset", "veryfast", "-crf", "17",
                "-pix_fmt", "yuv420p", "-an", str(norm_intro),
            ]
        )
    if has_outro:
        norm_outro = work_dir / "norm_outro.mp4"
        run_cmd(
            [
                "ffmpeg", "-y", "-v", "error", "-i", str(outro_path),
                "-vf", f"{norm_vf},setpts=PTS-STARTPTS",
                "-r", "30", "-c:v", "libx264", "-preset", "veryfast", "-crf", "17",
                "-pix_fmt", "yuv420p", "-an", str(norm_outro),
            ]
        )
    return norm_intro, norm_outro


def render_segment(src: Path, dest: Path, start: float, out_dur: float, speed: float):
    """Render a single normalized 1080x1920 30fps yuv420p video segment with punchy motion."""
    is_image = src.suffix.lower() in IMAGE_EXTS
    if is_image:
        frames = max(1, int(round(out_dur * 30)))
        vf = (
            "scale=1200:2134:force_original_aspect_ratio=increase,"
            "crop=1200:2134,"
            f"zoompan=z='min(zoom+0.0012,1.12)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d={frames}:s=1080x1920:fps=30,"
            "setsar=1,format=yuv420p"
        )
        cmd = ["ffmpeg", "-y", "-v", "error", "-loop", "1", "-t", f"{out_dur:.3f}", "-i", str(src), "-vf", vf]
    else:
        raw_dur = out_dur * speed
        is_raw_phone = src.name.upper().startswith("RAW_VID_")
        scale_filter = (
            "scale=1166:2074:force_original_aspect_ratio=increase,"
            if is_raw_phone
            else "scale=1080:1920:force_original_aspect_ratio=increase,"
        )
        vf = (
            f"setpts=(PTS-STARTPTS)/{speed:.4f},"
            f"{scale_filter}"
            "crop=1080:1920,"
            "fps=30,setsar=1,format=yuv420p"
        )
        cmd = [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-ss",
            f"{start:.3f}",
            "-t",
            f"{raw_dur:.3f}",
            "-i",
            str(src),
            "-vf",
            vf,
            "-t",
            f"{out_dur:.3f}",
        ]
    cmd += [
        "-r",
        "30",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-an",
        str(dest),
    ]
    run_cmd(cmd)


def format_price(price_val) -> str:
    try:
        f = float(price_val)
        if f.is_integer():
            return str(int(f))
        return f"{f:.2f}"
    except Exception:
        return "50"


def build_overlay_specs(
    phase: str,
    body_start: float,
    body_end: float,
    model: str,
    theme: str,
    price: str,
    qty: int,
) -> list[dict]:
    """
    Build Neon Llama Garage Cyberpunk HUD lower-third callouts for each reel phase.
    Placed in the social-safe lower-third zone (y=h*0.72 to h*0.78 -> y=1382..1498 on 1080x1920)
    so overlays never block center hero car framing or Reels/Shorts/TikTok bottom UI.
    """
    m_txt = (model or "CUSTOM CASTING").strip().upper()
    t_txt = f"// {(theme or 'NEON LLAMA').strip().upper()}"
    b_dur = max(1.0, body_end - body_start)

    overlays = []
    # Social-safe lower-third anchors (1080x1920):
    # h * 0.70 = 1344, h * 0.785 = 1507
    PRIMARY_Y = 1344
    SECONDARY_Y = 1507

    def add_hud_card(
        t0: float,
        t1: float,
        line1: str,
        line2: str | None = None,
        accent1: str = NEON_PINK,
        accent2: str = NEON_CYAN,
        color1: str = "white",
        color2: str = NEON_CYAN,
    ):
        t0 = max(body_start, t0)
        t1 = min(body_end, t1)
        if t1 <= t0 + 0.25:
            return
        txt1 = line1.strip().upper()
        fs1 = 88 if len(txt1) <= 14 else (72 if len(txt1) <= 20 else 58)
        overlays.append(
            {
                "text": txt1,
                "start": t0,
                "end": t1,
                "y": PRIMARY_Y if line2 else 1400,
                "fontsize": fs1,
                "color": color1,
                "boxcolor": HUD_BG_COLOR,
                "boxborderw": 28,
                "accent_color": accent1,
                "font_role": "primary",
            }
        )
        if line2:
            txt2 = line2.strip().upper()
            fs2 = 56 if len(txt2) <= 18 else (48 if len(txt2) <= 26 else 40)
            overlays.append(
                {
                    "text": txt2,
                    "start": t0,
                    "end": t1,
                    "y": SECONDARY_Y,
                    "fontsize": fs2,
                    "color": color2,
                    "boxcolor": HUD_BG_COLOR,
                    "boxborderw": 22,
                    "accent_color": accent2,
                    "font_role": "secondary",
                }
            )

    if phase == "VID_TEASER":
        # Fast car cuts first half -> HUD lower-third [MODEL] + // [THEME]
        add_hud_card(body_start + b_dur * 0.45, body_end, m_txt, t_txt)

    elif phase == "VID_REVEAL":
        # Clean turntable/hero motion -> sustained [MODEL] + // [THEME] reveal
        add_hud_card(body_start + 0.80, body_end, m_txt, t_txt)

    elif phase == "VID_LAUNCH":
        # Staggered HUD lower-third callouts across ~12.8s body:
        s1 = body_start + 0.15
        s2 = body_start + b_dur * 0.22
        s3 = body_start + b_dur * 0.56
        s4 = body_start + b_dur * 0.80

        add_hud_card(
            s1,
            s2 - 0.10,
            "VAULT IS OPEN",
            "// LIVE NOW",
            accent1=NEON_PINK,
            accent2=NEON_CYAN,
            color1="white",
            color2=NEON_CYAN,
        )
        add_hud_card(s2, s3 - 0.10, m_txt, t_txt)
        add_hud_card(
            s3,
            s4 - 0.10,
            f"${price}  •  ONLY {qty} AVAIL",
            "// LIMITED VAULT DROP",
            accent1=NEON_PINK,
            accent2=NEON_CYAN,
            color1="white",
            color2=NEON_CYAN,
        )
        add_hud_card(
            s4,
            body_end,
            "LINK IN BIO TO CLAIM",
            "// NEONLLAMAGARAGE.COM",
            accent1=NEON_PINK,
            accent2=NEON_CYAN,
            color1="white",
            color2=NEON_CYAN,
        )

    return overlays


def _estimate_hud_pill_width(text: str, fontsize: int, boxborderw: int, font_role: str) -> int:
    """Compute centered HUD pill width in pixels so backing plate and neon accent bars align flush."""
    char_ratio = 0.78 if font_role == "primary" else 0.52
    est = int(len(text) * fontsize * char_ratio) + boxborderw * 2 + 44
    return max(340, min(940, est))


def _hex_to_rgba(hex_str: str, alpha: int = 255) -> tuple[int, int, int, int]:
    h = hex_str.strip().lower()
    if h.startswith("0x"):
        h = h[2:]
    elif h.startswith("#"):
        h = h[1:]
    if h == "white":
        return (255, 255, 255, alpha)
    if len(h) >= 6:
        return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), alpha)
    return (255, 255, 255, alpha)


def render_hud_card_png(
    dest: Path,
    primary_text: str,
    secondary_text: str,
    primary_font_path: str,
    secondary_font_path: str,
    accent1: str = NEON_PINK,
    accent2: str = NEON_CYAN,
    color1: str = "white",
    color2: str = NEON_CYAN,
) -> Path:
    """Render primary (y=1320, 84px) and secondary (y=1445, 52px) HUD pills onto a 1080x1920 RGBA PNG."""
    from PIL import Image, ImageDraw, ImageFilter, ImageFont

    canvas = Image.new("RGBA", (1080, 1920), (0, 0, 0, 0))

    def draw_pill(
        text: str,
        font_path: str,
        fontsize: int,
        y_pos: int,
        pad_x: int,
        pad_y: int,
        bar_w: int,
        accent_hex: str,
        text_hex: str,
        glow: bool = False,
    ) -> None:
        nonlocal canvas
        if not text:
            return
        font = ImageFont.truetype(font_path, fontsize)
        tmp_draw = ImageDraw.Draw(canvas)
        bbox = tmp_draw.textbbox((0, 0), text, font=font)
        text_w = bbox[2] - bbox[0]
        text_h = bbox[3] - bbox[1]

        pill_w = min(1020, text_w + pad_x * 2)
        pill_h = text_h + pad_y * 2
        pill_x = max(30, (1080 - pill_w) // 2)
        pill_y = y_pos

        if glow:
            glow_layer = Image.new("RGBA", (1080, 1920), (0, 0, 0, 0))
            glow_draw = ImageDraw.Draw(glow_layer)
            glow_draw.rounded_rectangle(
                [pill_x - 4, pill_y - 4, pill_x + pill_w + 4, pill_y + pill_h + 4],
                radius=12,
                fill=_hex_to_rgba(accent_hex, 110),
            )
            glow_layer = glow_layer.filter(ImageFilter.GaussianBlur(radius=12))
            canvas = Image.alpha_composite(canvas, glow_layer)

        draw = ImageDraw.Draw(canvas)
        # #07090e at 90% opacity (alpha=230)
        draw.rounded_rectangle(
            [pill_x, pill_y, pill_x + pill_w, pill_y + pill_h],
            radius=10,
            fill=(7, 9, 14, 230),
        )
        accent_rgba = _hex_to_rgba(accent_hex, 255)
        # Left accent bar
        draw.rectangle([pill_x, pill_y, pill_x + bar_w, pill_y + pill_h], fill=accent_rgba)
        # Bottom accent bar
        draw.rectangle([pill_x, pill_y + pill_h - bar_w, pill_x + pill_w, pill_y + pill_h], fill=accent_rgba)

        tx = pill_x + (pill_w - text_w) // 2 - bbox[0]
        ty = pill_y + (pill_h - text_h) // 2 - bbox[1]
        draw.text((tx, ty), text, font=font, fill=_hex_to_rgba(text_hex, 255))

    draw_pill(
        text=primary_text,
        font_path=primary_font_path,
        fontsize=84,
        y_pos=1320,
        pad_x=28,
        pad_y=18,
        bar_w=8,
        accent_hex=accent1,
        text_hex=color1,
        glow=True,
    )
    if secondary_text:
        draw_pill(
            text=secondary_text,
            font_path=secondary_font_path,
            fontsize=52,
            y_pos=1445,
            pad_x=24,
            pad_y=14,
            bar_w=6,
            accent_hex=accent2,
            text_hex=color2,
            glow=False,
        )

    canvas.save(dest, "PNG")
    return dest


def render_reel(
    work_dir: Path,
    batch_id: str,
    phase: str,
    spec: dict,
    intro_path: Path | None,
    outro_path: Path | None,
    music_path: Path | None,
    primary_font: str,
    secondary_font: str,
    model: str,
    theme: str,
    price: str,
    qty: int,
    fallback_clips: list[dict] | None = None,
) -> Path:
    cfg = PHASE_CONFIG[phase]
    trans_dur = cfg["trans_dur"]
    transitions = cfg["transitions"]

    segments: list[Path] = []
    seg_durations: list[float] = []

    # 1. Shifted Intro (already normalized to 1080x1920 30fps yuv420p)
    intro_dur = 0.0
    if intro_path and intro_path.exists():
        intro_dur = ffprobe_duration(intro_path)
        if intro_dur > 0.3:
            segments.append(intro_path)
            seg_durations.append(intro_dur)

    # 2. Sped-up body clips with per-clip error resilience
    clip_candidates = list(spec.get("clips", []))
    if fallback_clips:
        seen = {c.get("file") for c in clip_candidates}
        for fc in fallback_clips:
            if fc.get("file") not in seen:
                clip_candidates.append(fc)

    body_added = 0
    target_clips = cfg["clip_count"]
    for idx, clip in enumerate(clip_candidates):
        if body_added >= target_clips:
            break
        src = work_dir / clip["file"]
        if not src.exists():
            continue
        seg = work_dir / f"{phase}_seg_{idx}.mp4"
        try:
            start_sec = float(clip.get("start", 0.0))
            if phase == "VID_TEASER" and any(k in src.name.upper() for k in ("RAW_VID_CAR_CU", "RAW_VID_CAR_MACRO")):
                src_dur = ffprobe_duration(src)
                target_start = 4.5 if src_dur >= 7.0 else max(0.0, src_dur - 3.0)
                start_sec = max(start_sec, target_start)
            render_segment(
                src=src,
                dest=seg,
                start=start_sec,
                out_dur=float(clip.get("out_duration", 2.2)),
                speed=float(clip.get("speed", cfg["speed"])),
            )
            d = ffprobe_duration(seg)
            if d > 0.3:
                segments.append(seg)
                seg_durations.append(d)
                body_added += 1
        except Exception as exc:
            print(f"[warn] Skipping bad clip {clip.get('file')} in {phase}: {exc}")

    # 3. Shifted Outro (already normalized to 1080x1920 30fps yuv420p)
    outro_dur = 0.0
    if outro_path and outro_path.exists():
        outro_dur = ffprobe_duration(outro_path)
        if outro_dur > 0.3:
            segments.append(outro_path)
            seg_durations.append(outro_dur)

    if not segments:
        raise RuntimeError(f"No segments available to render {phase}")

    # Build FFmpeg filter_complex: normalize each input -> chain xfade transitions -> HUD overlays
    cmd = ["ffmpeg", "-y", "-v", "error"]
    for seg in segments:
        cmd += ["-i", str(seg)]

    has_audio = bool(music_path and music_path.exists() and ffprobe_duration(music_path) > 0.5)
    audio_idx = len(segments)
    if has_audio:
        cmd += ["-stream_loop", "-1", "-i", str(music_path)]

    filter_parts = []
    for i in range(len(segments)):
        filter_parts.append(
            f"[{i}:v]scale=1080:1920:force_original_aspect_ratio=increase,"
            f"crop=1080:1920,fps=30,format=yuv420p,setsar=1,settb=AVTB,setpts=PTS-STARTPTS[v{i}]"
        )

    cur_label = "v0"
    cur_dur = seg_durations[0]
    first_cut_offset = 0.0
    for i in range(1, len(segments)):
        d_next = seg_durations[i]
        td = min(trans_dur, cur_dur * 0.35, d_next * 0.35)
        offset = max(0.05, cur_dur - td)
        if i == 1 and intro_dur > 0:
            td = min(0.18, cur_dur * 0.35, d_next * 0.35)
            offset = max(0.05, cur_dur - td)
            first_cut_offset = offset
            trans_name = "fadeblack"
        elif i == len(segments) - 1 and outro_dur > 0:
            td = min(0.25, cur_dur * 0.35, d_next * 0.35)
            offset = max(0.05, cur_dur - td)
            trans_name = "fade"
        else:
            trans_name = transitions[(i - 1) % len(transitions)]
        out_label = f"xf{i}"
        filter_parts.append(
            f"[{cur_label}][v{i}]xfade=transition={trans_name}:duration={td:.3f}:offset={offset:.3f}[{out_label}]"
        )
        cur_label = out_label
        cur_dur = offset + d_next

    total_dur = cur_dur
    body_start = max(0.2, first_cut_offset) if intro_dur > 0 else 0.2
    body_end = max(body_start + 1.0, total_dur - outro_dur + trans_dur * 0.35) if outro_dur > 0 else total_dur - 0.2

    # Cyberpunk HUD lower-third overlays via Pillow 1080x1920 RGBA PNGs:
    # Pair primary + secondary overlays per card (same start/end window) into one PNG each.
    overlays = build_overlay_specs(phase, body_start, body_end, model, theme, price, qty)
    hud_cards: list[dict] = []
    for ov in overlays:
        if ov["font_role"] == "primary":
            hud_cards.append({"primary": ov, "secondary": None})
        elif hud_cards and abs(hud_cards[-1]["primary"]["start"] - ov["start"]) < 0.05:
            hud_cards[-1]["secondary"] = ov

    next_input_idx = audio_idx + 1 if has_audio else len(segments)
    for c_idx, card in enumerate(hud_cards):
        p_ov = card["primary"]
        s_ov = card["secondary"]
        t0 = p_ov["start"]
        t1 = p_ov["end"]
        fd = min(HUD_FADE_SEC, (t1 - t0) * 0.35)
        fade_out_st = max(t0, t1 - fd)

        png_path = work_dir / f"{phase}_hud_{c_idx}.png"
        render_hud_card_png(
            dest=png_path,
            primary_text=p_ov["text"],
            secondary_text=s_ov["text"] if s_ov else "",
            primary_font_path=primary_font,
            secondary_font_path=secondary_font,
            accent1=p_ov["accent_color"],
            accent2=s_ov["accent_color"] if s_ov else NEON_CYAN,
            color1=p_ov["color"],
            color2=s_ov["color"] if s_ov else NEON_CYAN,
        )

        in_idx = next_input_idx
        next_input_idx += 1
        cmd += ["-loop", "1", "-t", f"{total_dur:.3f}", "-i", str(png_path)]

        hud_label = f"hud{c_idx}"
        out_label = f"ov{c_idx}"
        filter_parts.append(
            f"[{in_idx}:v]format=rgba,"
            f"fade=t=in:st={t0:.3f}:d={fd:.3f}:alpha=1,"
            f"fade=t=out:st={fade_out_st:.3f}:d={fd:.3f}:alpha=1[{hud_label}]"
        )
        filter_parts.append(
            f"[{cur_label}][{hud_label}]overlay=0:0:shortest=1:"
            f"enable='between(t,{t0:.3f},{t1:.3f})'[{out_label}]"
        )
        cur_label = out_label

    # Final video format guarantee
    filter_parts.append(f"[{cur_label}]format=yuv420p[vout]")

    # Audio filtergraph:
    # Beat-aligned start synced to tunnel-to-car smash cut (body_start),
    # loudnorm, 0.15s fade-in, smooth 0.7s log fade-out, normalized to 44100Hz stereo AAC.
    fade_out_dur = min(0.70, max(0.25, total_dur * 0.25))
    fade_out_start = max(0.0, total_dur - fade_out_dur)
    audio_offset = 0.0
    if has_audio:
        audio_offset = compute_audio_start_offset(music_path, body_start, total_dur)
        filter_parts.append(
            f"[{audio_idx}:a]"
            f"atrim=start={audio_offset:.3f}:duration={total_dur:.3f},"
            f"asetpts=PTS-STARTPTS,"
            f"loudnorm=I=-14:TP=-1.5:LRA=11,"
            f"afade=t=in:st=0:d=0.15,"
            f"afade=t=out:st={fade_out_start:.3f}:d={fade_out_dur:.3f}:curve=log,"
            f"aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[aout]"
        )
    else:
        filter_parts.append(
            f"anullsrc=r=44100:cl=stereo:d={total_dur:.3f},"
            f"aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[aout]"
        )

    out_mp4 = work_dir / f"[{phase}]_{batch_id}.mp4"
    cmd += [
        "-filter_complex",
        ";".join(filter_parts),
        "-map",
        "[vout]",
        "-map",
        "[aout]",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-ar",
        "44100",
        "-ac",
        "2",
        "-c:v",
        "libx264",
        "-preset",
        "medium",
        "-crf",
        "19",
        "-pix_fmt",
        "yuv420p",
        "-r",
        "30",
        "-movflags",
        "+faststart",
        "-t",
        f"{total_dur:.3f}",
        str(out_mp4),
    ]
    run_cmd(cmd)
    print(
        f"[info] Rendered {out_mp4.name} ({total_dur:.2f}s, smash_cut={body_start:.2f}s, "
        f"audio={music_path.name if has_audio else 'silent'} @{audio_offset:.2f}s, 44100Hz stereo)"
    )
    return out_mp4


def upload_to_r2(local_path: Path, key: str, worker_url: str = "") -> str:
    from botocore.config import Config

    pub_url = ""
    bucket = os.environ.get("R2_BUCKET", "").strip()
    endpoint = os.environ.get("R2_ENDPOINT", "").strip()
    access_key = os.environ.get("R2_ACCESS_KEY_ID", "").strip()
    secret_key = os.environ.get("R2_SECRET_ACCESS_KEY", "").strip()

    if bucket and endpoint and access_key and secret_key:
        try:
            s3 = boto3.client(
                "s3",
                endpoint_url=endpoint,
                aws_access_key_id=access_key,
                aws_secret_access_key=secret_key,
                region_name="auto",
                config=Config(signature_version="s3v4", s3={"addressing_style": "path"}),
            )
            s3.upload_file(
                str(local_path),
                bucket,
                key,
                ExtraArgs={"ContentType": "video/mp4"},
            )
            base = os.environ.get("R2_PUBLIC_BASE", "").rstrip("/")
            pub_url = f"{base}/{key}" if base else key
        except Exception as exc:
            print(f"[warn] Direct R2 S3 upload failed ({exc}); trying Worker R2 bridge.")

    cache_bust = int(time.time())

    def with_cache_bust(u: str) -> str:
        if not u or not u.startswith("http"):
            return u
        sep = "&" if "?" in u else "?"
        return f"{u}{sep}v={cache_bust}"

    # Verify the public URL is reachable (200 OK); if not, fall back to Worker /api/upload-r2
    if pub_url.startswith("http"):
        busted_pub = with_cache_bust(pub_url)
        try:
            chk = requests.head(busted_pub, timeout=15, allow_redirects=True)
            if chk.status_code == 200:
                print(f"[info] Verified R2 public URL (200 OK): {busted_pub}")
                return busted_pub
            print(f"[warn] R2 public URL returned HTTP {chk.status_code}: {busted_pub}")
        except Exception as exc:
            print(f"[warn] R2 HEAD check failed ({exc}): {busted_pub}")

    if worker_url:
        safe_key = re.sub(r"[^a-zA-Z0-9._-]", "_", key)
        upload_ep = f"{worker_url.rstrip('/')}/api/upload-r2?key={safe_key}"
        with open(local_path, "rb") as fh:
            up_resp = requests.put(
                upload_ep,
                data=fh,
                headers={"Content-Type": "video/mp4"},
                timeout=180,
            )
        up_resp.raise_for_status()
        up_data = up_resp.json()
        final_url = up_data.get("url", "")
        if final_url:
            busted_final = with_cache_bust(final_url)
            try:
                chk2 = requests.head(busted_final, timeout=15, allow_redirects=True)
                print(f"[info] Uploaded via Worker R2 bridge (HTTP {chk2.status_code}): {busted_final}")
            except Exception:
                print(f"[info] Uploaded via Worker R2 bridge: {busted_final}")
            return busted_final

    if not pub_url:
        raise RuntimeError(f"Failed to upload {local_path.name} to R2 (direct and Worker bridge failed)")
    return with_cache_bust(pub_url)


def main():
    batch_id = os.environ["BATCH_ID"].strip()
    worker_url = os.environ.get("NLG_WORKER_URL", "").strip()
    batch_meta = fetch_batch_metadata(worker_url, batch_id)

    folder_id = os.environ.get("DRIVE_FOLDER_ID", "").strip() or str(batch_meta.get("driveFolderId") or "").strip()
    model = os.environ.get("CAR_MODEL", "").strip() or str(batch_meta.get("model") or "").strip()
    theme = os.environ.get("CAR_THEME", "").strip() or str(batch_meta.get("theme") or "").strip()
    price_raw = os.environ.get("CAR_PRICE", "").strip() or batch_meta.get("price") or 50
    price_str = format_price(price_raw)
    qty = int(
        os.environ.get("CAR_QTY", "").strip()
        or batch_meta.get("totalStock")
        or batch_meta.get("plannedTotal")
        or 10
    )
    chase_qty = int(
        os.environ.get("CAR_CHASE_QTY", "").strip()
        or (batch_meta.get("chaseQty") if batch_meta.get("chaseQty") is not None else batch_meta.get("plannedChase"))
        or 0
    )
    fleet_packaged = int(batch_meta.get("fleetPackaged") or 0)
    is_package_only = (
        batch_meta.get("fullCustom") is False
        or str(batch_meta.get("cardMode") or "").strip().lower() == "card_only"
        or str(batch_meta.get("mode") or "").strip().lower() == "package only"
    )
    assets_folder_id = os.environ.get("NLG_REEL_ASSETS_FOLDER_ID", "").strip()

    if not folder_id:
        raise RuntimeError(f"DRIVE_FOLDER_ID is required (not provided in env or Worker batch {batch_id})")

    if is_package_only and fleet_packaged <= 0:
        print(f"[info] {batch_id} is Package Only with fleetPackaged={fleet_packaged} (no sealed packaged example yet). Skipping reel generation cleanly.")
        return

    active_phases = ["VID_LAUNCH"] if is_package_only else ["VID_TEASER", "VID_REVEAL", "VID_LAUNCH"]
    primary_font, secondary_font = find_brand_fonts()
    print(f"[info] Starting {'Package-Only (1-reel)' if is_package_only else 'Full-Custom (3-reel)'} pipeline for {batch_id} ({theme} {model}) | price=${price_str} qty={qty} chase={chase_qty} fleetPackaged={fleet_packaged}")
    print(f"[info] Fonts: primary={primary_font} | secondary={secondary_font}")

    drive = get_drive_service()
    with tempfile.TemporaryDirectory() as tmp:
        work_dir = Path(tmp)

        # 1. Download car media from Drive
        car_files = list_folder_files(drive, folder_id)
        usable_files = [f for f in car_files if is_usable_source_media(f["name"], f.get("mimeType", ""))]
        if not usable_files:
            raise RuntimeError(f"No usable media files found in Drive folder {folder_id}")

        media_info = []
        for f in usable_files:
            dest = work_dir / f["name"]
            try:
                download_file(drive, f["id"], dest)
            except Exception as exc:
                print(f"[warn] Could not download {f['name']}: {exc}")
                continue
            ext = dest.suffix.lower()
            if ext in VIDEO_EXTS:
                dur = ffprobe_duration(dest)
                if dur > 0.3:
                    media_info.append({"name": f["name"], "type": "video", "duration": dur})
            elif ext in IMAGE_EXTS:
                media_info.append({"name": f["name"], "type": "image", "duration": 3.0})

        if not media_info:
            raise RuntimeError(f"No readable video/image files downloaded from Drive folder {folder_id}")
        print(f"[info] Downloaded {len(media_info)} usable media files from Drive folder {folder_id}.")

        # 2. Download intro, outro, and all audio tracks from NLG_Reel_Assets
        reel_assets = list_folder_files(drive, assets_folder_id)
        raw_intro = raw_outro = None
        audio_files: dict[str, Path] = {}
        for f in reel_assets:
            low = f["name"].lower()
            if low.endswith(".lnk"):
                continue
            dest = work_dir / f["name"]
            if low == "intro.mp4" or ("intro" in low and low.endswith(".mp4")):
                download_file(drive, f["id"], dest)
                raw_intro = dest
            elif low == "outro.mp4" or ("outro" in low and low.endswith(".mp4")):
                download_file(drive, f["id"], dest)
                raw_outro = dest
            elif low.endswith((".mp3", ".wav", ".m4a")):
                download_file(drive, f["id"], dest)
                audio_files[low] = dest

        print(f"[info] Loaded assets: intro={bool(raw_intro)}, outro={bool(raw_outro)}, audio={list(audio_files.keys())}")

        # 2b. Shift intro/outro loop seam earlier so reels open on centered sign + wink
        intro_path, outro_path = prepare_shifted_loop_segments(work_dir, raw_intro, raw_outro)

        # 3. Generate validated cut list (Gemini + retry + fallback safety)
        fallback_plan = build_fallback_cut_list(media_info, chase_qty)
        cut_list = generate_cut_list(batch_id, model, theme, chase_qty, media_info)

        # 4. Render & upload active reels with per-reel isolation
        results = {}
        drive_ids = {}
        phase_status = {}
        failed_phases = []

        for phase in active_phases:
            try:
                music_path = resolve_phase_audio(phase, audio_files)
                out_mp4 = render_reel(
                    work_dir=work_dir,
                    batch_id=batch_id,
                    phase=phase,
                    spec=cut_list[phase],
                    intro_path=intro_path,
                    outro_path=outro_path,
                    music_path=music_path,
                    primary_font=primary_font,
                    secondary_font=secondary_font,
                    model=model,
                    theme=theme,
                    price=price_str,
                    qty=qty,
                    fallback_clips=fallback_plan[phase]["clips"],
                )
                drive_id = upload_or_update_drive(drive, folder_id, out_mp4)
                r2_key = f"reels/{batch_id}/{phase}_{batch_id}.mp4"
                r2_url = upload_to_r2(out_mp4, r2_key, worker_url=worker_url)
                results[phase] = r2_url
                drive_ids[phase] = drive_id
                phase_status[phase] = {
                    "ok": True,
                    "r2Url": r2_url,
                    "driveId": drive_id,
                    "audio": music_path.name if music_path else "silent",
                }
            except Exception as exc:
                print(f"[error] Phase {phase} failed: {exc}")
                failed_phases.append(phase)
                phase_status[phase] = {"ok": False, "error": str(exc)}

        # 5. Sync all succeeded reel URLs back to Worker SSoT for Studio
        worker_synced = False
        if results:
            worker_synced = sync_reels_to_worker(worker_url, batch_id, results, folder_id)

        summary = {
            "ok": len(failed_phases) == 0,
            "batchId": batch_id,
            "workerSynced": worker_synced,
            "reels": results,
            "driveIds": drive_ids,
            "status": phase_status,
        }
        print(json.dumps(summary, indent=2))
        if failed_phases:
            raise RuntimeError(f"Failed to generate/upload reels: {', '.join(failed_phases)}")


if __name__ == "__main__":
    main()

