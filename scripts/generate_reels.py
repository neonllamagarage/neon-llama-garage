#!/usr/bin/env python3
"""
Automated 4-Reel Production Video Pipeline for Neon Llama Garage.

1. Hydrates batch metadata (model, theme, price, qty, chase_qty, driveFolderId)
   from NLG_WORKER_URL (/api/storefront-feed?scope=studio) with env var overrides.
2. Downloads raw video clips & hero photos from the car's Google Drive folder,
   plus intro.mp4, outro.mp4, and phase-specific MP3 tracks from NLG_Reel_Assets.
3. Calls Gemini (with deterministic fallback) to plan punchy cut lists for:
   VID_TEASER (~10s), VID_PROCESS (~12s), VID_REVEAL (~12s), VID_LAUNCH (~16s).
4. Renders crisp 1080x1920 30fps H.264 + AAC reels with:
   - intro.mp4 -> 1.8x-2.3x sped-up clips w/ quick xfade transitions -> outro.mp4
   - Phase-matched audio trimmed past leading silence, loudnorm, 0.5s fade-out
   - Safe-zone padded, bold all-caps dark pill text overlays with staggered timing
5. Uploads all 4 .mp4 files back to Google Drive (updating in place if existing)
   and Cloudflare R2, then syncs the reel URLs back to Studio via NLG_WORKER_URL.
"""
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path

import boto3
import requests
from google.oauth2 import service_account
from googleapiclient.discovery import build
from googleapiclient.http import MediaFileUpload, MediaIoBaseDownload

PHASES = ["VID_TEASER", "VID_PROCESS", "VID_REVEAL", "VID_LAUNCH"]

VIDEO_EXTS = {".mp4", ".mov", ".m4v", ".webm", ".mkv"}
IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp"}

# Exact audio track per reel phase
PHASE_AUDIO_PREFS = {
    "VID_TEASER": ["under_full_torque"],
    "VID_PROCESS": ["gravity_override"],
    "VID_REVEAL": ["gravity_override"],
    "VID_LAUNCH": ["launch soundtrack", "launch_soundtrack", "launch"],
}

# Target body durations (excluding ~1.45s intro and ~2.05s outro)
PHASE_CONFIG = {
    "VID_TEASER": {
        "target_body_dur": 7.0,   # ~10s total
        "clip_count": 4,
        "speed": 2.25,
        "transitions": ["fadewhite", "wipeleft", "smoothleft", "fadeblack"],
        "trans_dur": 0.18,
    },
    "VID_PROCESS": {
        "target_body_dur": 8.8,   # ~12s total
        "clip_count": 4,
        "speed": 2.0,
        "transitions": ["smoothleft", "wipeup", "fadewhite", "smoothright"],
        "trans_dur": 0.20,
    },
    "VID_REVEAL": {
        "target_body_dur": 8.8,   # ~12s total
        "clip_count": 3,
        "speed": 1.85,
        "transitions": ["dissolve", "fadewhite", "smoothleft"],
        "trans_dur": 0.22,
    },
    "VID_LAUNCH": {
        "target_body_dur": 12.8,  # ~16s total
        "clip_count": 5,
        "speed": 2.05,
        "transitions": ["fadewhite", "wipeleft", "smoothleft", "zoomin", "fadeblack"],
        "trans_dur": 0.20,
    },
}

PHASE_TO_WORKER_KEY = {
    "VID_TEASER": "teaserVideoUrl",
    "VID_PROCESS": "processVideoUrl",
    "VID_REVEAL": "revealVideoUrl",
    "VID_LAUNCH": "launchVideoUrl",
}


def find_bold_font() -> str:
    repo_root = Path(__file__).resolve().parent.parent
    candidates = [
        repo_root / "scripts" / "fonts" / "Montserrat-ExtraBold.ttf",
        Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),
        Path("/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"),
        Path("/usr/share/fonts/truetype/freefont/FreeSansBold.ttf"),
    ]
    for p in candidates:
        if p.exists():
            return str(p)
    raise RuntimeError("No bold sans-serif .ttf font found for FFmpeg drawtext")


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
            )
            .execute()
        )
        files.extend(res.get("files", []))
        page_token = res.get("nextPageToken")
        if not page_token:
            break
    return files


def download_file(drive, file_id: str, dest_path: Path):
    request = drive.files().get_media(fileId=file_id)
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


def sync_reels_to_worker(worker_url: str, batch_id: str, results: dict, folder_id: str):
    if not worker_url:
        return
    try:
        base = worker_url.rstrip("/")
        resp = requests.get(f"{base}/api/storefront-feed?scope=studio", timeout=20)
        resp.raise_for_status()
        batches = resp.json().get("batches", [])
        updated = False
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
            print(f"[info] Synced 4 reel URLs for {batch_id} to Worker SSoT.")
        else:
            print(f"[warn] Batch {batch_id} not found in Worker SSoT; skipping sync.")
    except Exception as exc:
        print(f"[warn] Worker sync failed (non-fatal): {exc}")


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
        # If still short (very few files in folder), cycle through pool
        idx = 0
        while len(chosen) < count:
            chosen.append(pool_vid[idx % len(pool_vid)])
            idx += 1
        return chosen

    plan = {}

    # VID_TEASER: 4 fast cuts (~1.85s each @ 2.25x)
    t_clips = choose(b["car_motion"] + b["turntable"] + b["pkg_video"], 4)
    plan["VID_TEASER"] = {
        "clips": [pick_clip_spec(m, 1.88, 2.25, 0.15 + 0.15 * (i % 3)) for i, m in enumerate(t_clips)]
    }

    # VID_PROCESS: 4 build/detail clips (~2.35s each @ 2.0x)
    p_clips = choose(b["detail"] + b["car_motion"] + b["all_videos"], 4)
    plan["VID_PROCESS"] = {
        "clips": [pick_clip_spec(m, 2.35, 2.0, 0.1 + 0.2 * (i % 3)) for i, m in enumerate(p_clips)]
    }

    # VID_REVEAL: 3 clean turntable/hero clips (~3.08s each @ 1.85x)
    r_clips = choose(b["turntable"] + b["pkg_video"] + b["car_motion"], 3)
    plan["VID_REVEAL"] = {
        "clips": [pick_clip_spec(m, 3.08, 1.85, 0.12 + 0.15 * i) for i, m in enumerate(r_clips)]
    }

    # VID_LAUNCH: loose car motion -> Chase highlight (if chase_qty > 0) -> packaged cardback hero
    launch_items = []
    used_l = set()
    # 2 loose car motion clips
    for m in choose(b["car_motion"], 2):
        launch_items.append(m)
        used_l.add(m["name"])
    # 1 chase highlight if chase_qty > 0 and available
    if chase_qty > 0 and b["chase"]:
        launch_items.append(b["chase"][0])
        used_l.add(b["chase"][0]["name"])
    else:
        for m in choose(b["detail"] + b["all_videos"], 1, used_l):
            launch_items.append(m)
            used_l.add(m["name"])
    # 2 packaged cardback hero shots
    pkg_pool = b["pkg_video"] + b["turntable"] + b["pkg_image"]
    for m in choose(pkg_pool, 2, used_l):
        launch_items.append(m)
        used_l.add(m["name"])

    plan["VID_LAUNCH"] = {
        "clips": [pick_clip_spec(m, 2.72, 2.05, 0.12 + 0.12 * (i % 3)) for i, m in enumerate(launch_items[:5])]
    }

    return plan


def generate_cut_list(
    batch_id: str,
    model: str,
    theme: str,
    chase_qty: int,
    media_info: list[dict],
) -> dict:
    """Ask Gemini for an editorial cut list, then validate & merge with fallback safety."""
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

Return ONLY valid JSON with keys: VID_TEASER, VID_PROCESS, VID_REVEAL, VID_LAUNCH.
Each key maps to {{"clips": [{{"file": "<exact filename>", "start": <float seconds>, "out_duration": <float final seconds after speedup>, "speed": <float 1.8 to 2.3>}}]}}.

Editorial rules:
- Prefer video clips over still images whenever available.
- Never exceed a video's duration: start + (out_duration * speed) MUST be <= duration_sec.
- VID_TEASER: 4 fast high-energy car clips, out_duration ~1.8-2.0s each, speed 2.1-2.3.
- VID_PROCESS: 4 build/macro/detail clips, out_duration ~2.2-2.5s each, speed 1.9-2.1.
- VID_REVEAL: 3 clean turntable/hero motion clips, out_duration ~2.9-3.2s each, speed 1.8-2.0.
- VID_LAUNCH: 5 clips sequenced as: (1-2) loose car motion, (3) Chase highlight clip if Chase_Qty > 0 else detail clip, (4-5) packaged cardback turntable/hero shots; out_duration ~2.5-2.8s each, speed 1.9-2.2.
Return ONLY raw JSON (no markdown fences).
"""
    try:
        resp = requests.post(
            f"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key={api_key}",
            json={"contents": [{"parts": [{"text": prompt}]}]},
            timeout=60,
        )
        resp.raise_for_status()
        text = resp.json()["candidates"][0]["content"]["parts"][0]["text"].strip()
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
        ai_plan = json.loads(text)
    except Exception as exc:
        print(f"[warn] Gemini cut list failed ({exc}); using deterministic fallback.")
        return fallback

    # Validate every clip from Gemini against actual files & probed durations
    by_name = {m["name"]: m for m in media_info}
    validated = {}
    for phase in PHASES:
        cfg = PHASE_CONFIG[phase]
        raw_clips = (ai_plan.get(phase) or {}).get("clips") or []
        good_clips = []
        for c in raw_clips:
            fname = c.get("file", "")
            if fname not in by_name:
                continue
            item = by_name[fname]
            out_dur = max(1.2, min(4.0, float(c.get("out_duration", 2.2))))
            speed = 1.0 if item["type"] == "image" else max(1.8, min(2.3, float(c.get("speed", cfg["speed"]))))
            start = max(0.0, float(c.get("start", 0.0)))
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
    return validated


def resolve_phase_audio(phase: str, audio_files: dict[str, Path]) -> Path | None:
    prefs = PHASE_AUDIO_PREFS.get(phase, [])
    for key_sub in prefs:
        for name_low, path in audio_files.items():
            if key_sub in name_low:
                return path
    # Fallback to any available audio track
    return next(iter(audio_files.values()), None)


def render_segment(src: Path, dest: Path, start: float, out_dur: float, speed: float):
    """Render a single normalized 1080x1920 30fps yuv420p video segment with punchy motion."""
    is_image = src.suffix.lower() in IMAGE_EXTS
    if is_image:
        frames = max(1, int(round(out_dur * 30)))
        # Subtle smooth Ken Burns zoom-in for still hero images
        vf = (
            "scale=1200:2134:force_original_aspect_ratio=increase,"
            "crop=1200:2134,"
            f"zoompan=z='min(zoom+0.0012,1.12)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d={frames}:s=1080x1920:fps=30,"
            "setsar=1,format=yuv420p"
        )
        cmd = ["ffmpeg", "-y", "-v", "error", "-loop", "1", "-t", f"{out_dur:.3f}", "-i", str(src), "-vf", vf]
    else:
        raw_dur = out_dur * speed
        vf = (
            f"setpts=(PTS-STARTPTS)/{speed:.4f},"
            "scale=1080:1920:force_original_aspect_ratio=increase,"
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
    Build staggered, safe-zone-padded overlay callouts for each reel phase.
    Safe vertical zone for IG/TikTok/YT Shorts: y in [280, 1420], centered horizontally.
    """
    m_txt = (model or "CUSTOM CASTING").strip().upper()
    t_txt = f"//{(theme or 'NEON LLAMA').strip().upper()}"
    b_dur = max(1.0, body_end - body_start)

    overlays = []

    def add_pair(
        t0: float,
        t1: float,
        line1: str,
        line2: str | None = None,
        y_base: int = 1220,
        accent_color: str = "0x00F0FF",
        primary_color: str = "white",
    ):
        t0 = max(body_start, t0)
        t1 = min(body_end, t1)
        if t1 <= t0 + 0.15:
            return
        fs1 = 64 if len(line1) <= 16 else (54 if len(line1) <= 22 else 46)
        overlays.append(
            {
                "text": line1,
                "start": t0,
                "end": t1,
                "y": y_base,
                "fontsize": fs1,
                "color": primary_color,
                "boxcolor": "black@0.82",
                "boxborderw": 24,
            }
        )
        if line2:
            fs2 = 46 if len(line2) <= 20 else (38 if len(line2) <= 28 else 32)
            overlays.append(
                {
                    "text": line2,
                    "start": t0,
                    "end": t1,
                    "y": y_base + fs1 + 42,
                    "fontsize": fs2,
                    "color": accent_color,
                    "boxcolor": "black@0.82",
                    "boxborderw": 18,
                }
            )

    if phase == "VID_TEASER":
        # Fast car cuts first half -> [MODEL] + //[THEME] in second half
        add_pair(body_start + b_dur * 0.48, body_end, m_txt, t_txt, y_base=1210)

    elif phase == "VID_PROCESS":
        # Build/detail clips -> CUSTOM BUILD -> [MODEL] + //[THEME]
        mid = body_start + b_dur * 0.45
        add_pair(body_start + 0.25, mid - 0.1, "CUSTOM BUILD", None, y_base=310, primary_color="0x00F0FF")
        add_pair(mid, body_end, m_txt, t_txt, y_base=1210)

    elif phase == "VID_REVEAL":
        # Clean turntable/hero motion -> sustained [MODEL] + //[THEME] reveal
        add_pair(body_start + 0.9, body_end, m_txt, t_txt, y_base=1210)

    elif phase == "VID_LAUNCH":
        # Staggered callouts across ~12.8s body:
        # VAULT IS OPEN -> //LIVE NOW -> [MODEL] / //[THEME] -> $[PRICE] - ONLY [QTY] AVAIL -> LINK IN BIO TO CLAIM
        s1 = body_start + 0.15
        s2 = body_start + b_dur * 0.18
        s3 = body_start + b_dur * 0.34
        s4 = body_start + b_dur * 0.60
        s5 = body_start + b_dur * 0.82

        add_pair(s1, s2 - 0.08, "VAULT IS OPEN", None, y_base=320, primary_color="white")
        add_pair(s2, s3 - 0.08, "//LIVE NOW", None, y_base=320, primary_color="0x00F0FF")
        add_pair(s3, s4 - 0.08, m_txt, t_txt, y_base=1210)
        add_pair(
            s4,
            s5 - 0.08,
            f"${price} - ONLY {qty} AVAIL",
            None,
            y_base=1230,
            primary_color="0xFF2A85",
        )
        add_pair(s5, body_end, "LINK IN BIO TO CLAIM", None, y_base=1230, primary_color="0x00F0FF")

    return overlays


def render_reel(
    work_dir: Path,
    batch_id: str,
    phase: str,
    spec: dict,
    intro_path: Path | None,
    outro_path: Path | None,
    music_path: Path | None,
    font_path: str,
    model: str,
    theme: str,
    price: str,
    qty: int,
) -> Path:
    cfg = PHASE_CONFIG[phase]
    trans_dur = cfg["trans_dur"]
    transitions = cfg["transitions"]

    segments: list[Path] = []
    seg_durations: list[float] = []

    # 1. Intro
    intro_dur = 0.0
    if intro_path and intro_path.exists():
        intro_dur = ffprobe_duration(intro_path)
        if intro_dur > 0.3:
            segments.append(intro_path)
            seg_durations.append(intro_dur)

    # 2. Sped-up body clips
    for idx, clip in enumerate(spec.get("clips", [])):
        src = work_dir / clip["file"]
        if not src.exists():
            continue
        seg = work_dir / f"{phase}_seg_{idx}.mp4"
        render_segment(
            src=src,
            dest=seg,
            start=float(clip.get("start", 0.0)),
            out_dur=float(clip.get("out_duration", 2.2)),
            speed=float(clip.get("speed", cfg["speed"])),
        )
        d = ffprobe_duration(seg)
        if d > 0.3:
            segments.append(seg)
            seg_durations.append(d)

    # 3. Outro
    outro_dur = 0.0
    if outro_path and outro_path.exists():
        outro_dur = ffprobe_duration(outro_path)
        if outro_dur > 0.3:
            segments.append(outro_path)
            seg_durations.append(outro_dur)

    if not segments:
        raise RuntimeError(f"No segments available to render {phase}")

    # Build FFmpeg filter_complex: normalize each input -> chain xfade transitions -> drawtext overlays
    cmd = ["ffmpeg", "-y", "-v", "error"]
    for seg in segments:
        cmd += ["-i", str(seg)]

    has_audio = bool(music_path and music_path.exists())
    audio_idx = len(segments)
    if has_audio:
        cmd += ["-i", str(music_path)]

    filter_parts = []
    for i in range(len(segments)):
        filter_parts.append(
            f"[{i}:v]scale=1080:1920:force_original_aspect_ratio=increase,"
            f"crop=1080:1920,fps=30,format=yuv420p,setsar=1,settb=AVTB,setpts=PTS-STARTPTS[v{i}]"
        )

    cur_label = "v0"
    cur_dur = seg_durations[0]
    for i in range(1, len(segments)):
        d_next = seg_durations[i]
        td = min(trans_dur, cur_dur * 0.35, d_next * 0.35)
        offset = max(0.05, cur_dur - td)
        trans_name = transitions[(i - 1) % len(transitions)]
        out_label = f"xf{i}"
        filter_parts.append(
            f"[{cur_label}][v{i}]xfade=transition={trans_name}:duration={td:.3f}:offset={offset:.3f}[{out_label}]"
        )
        cur_label = out_label
        cur_dur = offset + d_next

    total_dur = cur_dur
    body_start = max(0.2, intro_dur - trans_dur) if intro_dur > 0 else 0.2
    body_end = max(body_start + 1.0, total_dur - outro_dur + trans_dur * 0.4) if outro_dur > 0 else total_dur - 0.2

    # Write overlay text files to avoid any FFmpeg string-escaping issues
    overlays = build_overlay_specs(phase, body_start, body_end, model, theme, price, qty)
    for o_idx, ov in enumerate(overlays):
        tf = work_dir / f"{phase}_txt_{o_idx}.txt"
        tf.write_text(ov["text"], encoding="utf-8")
        next_label = f"txt{o_idx}"
        # Escape colons in paths if any (Linux paths won't have them, safe anyway)
        font_esc = font_path.replace(":", "\\:")
        tf_esc = str(tf).replace(":", "\\:")
        filter_parts.append(
            f"[{cur_label}]drawtext="
            f"fontfile='{font_esc}':"
            f"textfile='{tf_esc}':"
            f"fontsize={ov['fontsize']}:"
            f"fontcolor={ov['color']}:"
            f"x=(w-text_w)/2:"
            f"y={ov['y']}:"
            f"box=1:boxcolor={ov['boxcolor']}:boxborderw={ov['boxborderw']}:"
            f"shadowcolor=black@0.65:shadowx=3:shadowy=3:"
            f"enable='between(t,{ov['start']:.3f},{ov['end']:.3f})'"
            f"[{next_label}]"
        )
        cur_label = next_label

    # Final video format guarantee
    filter_parts.append(f"[{cur_label}]format=yuv420p[vout]")

    # Audio filtergraph: strip leading silence so beat hits immediately, loudnorm, trim to total_dur, 0.5s fade-out
    if has_audio:
        fade_out_start = max(0.0, total_dur - 0.5)
        filter_parts.append(
            f"[{audio_idx}:a]"
            f"silenceremove=start_periods=1:start_duration=0.05:start_threshold=-26dB:detection=rms,"
            f"asetpts=PTS-STARTPTS,"
            f"atrim=0:{total_dur:.3f},"
            f"loudnorm=I=-14:TP=-1.5:LRA=11,"
            f"afade=t=out:st={fade_out_start:.3f}:d=0.5,"
            f"aresample=48000[aout]"
        )

    out_mp4 = work_dir / f"[{phase}]_{batch_id}.mp4"
    cmd += [
        "-filter_complex",
        ";".join(filter_parts),
        "-map",
        "[vout]",
    ]
    if has_audio:
        cmd += ["-map", "[aout]", "-c:a", "aac", "-b:a", "192k", "-ar", "48000"]
    else:
        cmd += ["-an"]

    cmd += [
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
    print(f"[info] Rendered {out_mp4.name} ({total_dur:.2f}s, audio={music_path.name if has_audio else 'none'})")
    return out_mp4


def upload_to_r2(local_path: Path, key: str, worker_url: str = "") -> str:
    from botocore.config import Config

    bucket = os.environ["R2_BUCKET"].strip()
    endpoint = os.environ["R2_ENDPOINT"].strip()
    s3 = boto3.client(
        "s3",
        endpoint_url=endpoint,
        aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"].strip(),
        aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"].strip(),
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

    # Verify the public URL is actually reachable (200 OK); if R2_BUCKET differs from
    # the public domain's bucket, fall back to Worker /api/upload-r2 (bound to MEDIA_BUCKET).
    if pub_url.startswith("http"):
        try:
            chk = requests.head(pub_url, timeout=15, allow_redirects=True)
            if chk.status_code == 200:
                print(f"[info] Verified R2 public URL (200 OK): {pub_url}")
                return pub_url
            print(f"[warn] R2 public URL returned HTTP {chk.status_code}: {pub_url}")
        except Exception as exc:
            print(f"[warn] R2 HEAD check failed ({exc}): {pub_url}")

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
            if up_data.get("url"):
                print(f"[info] Uploaded via Worker R2 bridge: {up_data['url']}")
                return up_data["url"]

    return pub_url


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
    assets_folder_id = os.environ.get("NLG_REEL_ASSETS_FOLDER_ID", "").strip()

    if not folder_id:
        raise RuntimeError(f"DRIVE_FOLDER_ID is required (not provided in env or Worker batch {batch_id})")

    font_path = find_bold_font()
    print(f"[info] Starting 4-reel pipeline for {batch_id} ({theme} {model}) | price=${price_str} qty={qty} chase={chase_qty}")
    print(f"[info] Using font: {font_path}")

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
            download_file(drive, f["id"], dest)
            ext = dest.suffix.lower()
            if ext in VIDEO_EXTS:
                dur = ffprobe_duration(dest)
                if dur > 0.3:
                    media_info.append({"name": f["name"], "type": "video", "duration": dur})
            elif ext in IMAGE_EXTS:
                media_info.append({"name": f["name"], "type": "image", "duration": 3.0})

        print(f"[info] Downloaded {len(media_info)} usable media files from Drive folder {folder_id}.")

        # 2. Download intro, outro, and all audio tracks from NLG_Reel_Assets
        reel_assets = list_folder_files(drive, assets_folder_id)
        intro_path = outro_path = None
        audio_files: dict[str, Path] = {}
        for f in reel_assets:
            low = f["name"].lower()
            if low.endswith(".lnk"):
                continue
            dest = work_dir / f["name"]
            if low == "intro.mp4" or ("intro" in low and low.endswith(".mp4")):
                download_file(drive, f["id"], dest)
                intro_path = dest
            elif low == "outro.mp4" or ("outro" in low and low.endswith(".mp4")):
                download_file(drive, f["id"], dest)
                outro_path = dest
            elif low.endswith((".mp3", ".wav", ".m4a")):
                download_file(drive, f["id"], dest)
                audio_files[low] = dest

        print(f"[info] Loaded assets: intro={bool(intro_path)}, outro={bool(outro_path)}, audio={list(audio_files.keys())}")

        # 3. Generate validated cut list (Gemini + fallback safety)
        cut_list = generate_cut_list(batch_id, model, theme, chase_qty, media_info)

        # 4. Render & upload all 4 reels
        results = {}
        drive_ids = {}
        for phase in PHASES:
            music_path = resolve_phase_audio(phase, audio_files)
            out_mp4 = render_reel(
                work_dir=work_dir,
                batch_id=batch_id,
                phase=phase,
                spec=cut_list[phase],
                intro_path=intro_path,
                outro_path=outro_path,
                music_path=music_path,
                font_path=font_path,
                model=model,
                theme=theme,
                price=price_str,
                qty=qty,
            )
            drive_ids[phase] = upload_or_update_drive(drive, folder_id, out_mp4)
            r2_key = f"reels/{batch_id}/{phase}_{batch_id}.mp4"
            results[phase] = upload_to_r2(out_mp4, r2_key, worker_url=worker_url)

        # 5. Sync finished reel URLs back to Worker SSoT for Studio
        sync_reels_to_worker(worker_url, batch_id, results, folder_id)

        print(json.dumps({"ok": True, "batchId": batch_id, "reels": results, "driveIds": drive_ids}, indent=2))


if __name__ == "__main__":
    main()
