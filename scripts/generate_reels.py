#!/usr/bin/env python3
"""
Automated 4-Reel Video Pipeline for Neon Llama Garage.
1. Pulls RAW_VID_* clips and core product photos from the car's Google Drive folder,
   plus intro/outro/music from NLG_Reel_Assets.
2. Calls Gemini to generate a JSON cut list (clip order, trim points, hook captions)
   for all 4 phases: VID_TEASER, VID_PROCESS, VID_REVEAL, VID_LAUNCH.
3. Stitches 9:16 vertical .mp4 reels using FFmpeg (prepending intro + appending outro + audio).
4. Uploads the 4 finished .mp4 files back to Google Drive ([VID_TEASER], etc.) and Cloudflare R2,
   then updates the batch record via Worker API.
"""
import json
import os
import subprocess
import tempfile
from pathlib import Path

import boto3
import requests
from google.oauth2 import service_account
from googleapiclient.discovery import build
from googleapiclient.http import MediaFileUpload, MediaIoBaseDownload

PHASES = ["VID_TEASER", "VID_PROCESS", "VID_REVEAL", "VID_LAUNCH"]


def get_drive_service():
    sa_raw = os.environ.get("GOOGLE_SERVICE_ACCOUNT_JSON", "")
    if not sa_raw:
        raise RuntimeError("GOOGLE_SERVICE_ACCOUNT_JSON secret is required")
    creds = service_account.Credentials.from_service_account_info(
        json.loads(sa_raw),
        scopes=["https://www.googleapis.com/auth/drive"],
    )
    return build("drive", "v3", credentials=creds)


def list_folder_files(drive, folder_id):
    if not folder_id:
        return []
    res = drive.files().list(
        q=f"'{folder_id}' in parents and trashed = false",
        fields="files(id, name, mimeType)",
        pageSize=100,
    ).execute()
    return res.get("files", [])


def download_file(drive, file_id, dest_path: Path):
    request = drive.files().get_media(fileId=file_id)
    with open(dest_path, "wb") as fh:
        downloader = MediaIoBaseDownload(fh, request)
        done = False
        while not done:
            _, done = downloader.next_chunk()


def generate_cut_list(batch_id, model, theme, media_names):
    api_key = os.environ.get("GEMINI_API_KEY", "")
    if not api_key:
        raise RuntimeError("GEMINI_API_KEY secret is required")
    prompt = f"""
You are a video editor for Neon Llama Garage custom diecast cars.
Car: {theme} {model} (Batch {batch_id}).
Available media files: {json.dumps(media_names)}.
Generate a JSON object with keys VID_TEASER, VID_PROCESS, VID_REVEAL, VID_LAUNCH.
Each key maps to:
- "hook": short 3-6 word uppercase hook caption
- "clips": list of up to 4 objects {{"file": "<exact filename>", "start": 0, "duration": 2.5}}
Return ONLY valid JSON.
"""
    resp = requests.post(
        f"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key={api_key}",
        json={"contents": [{"parts": [{"text": prompt}]}]},
        timeout=60,
    )
    resp.raise_for_status()
    text = resp.json()["candidates"][0]["content"]["parts"][0]["text"]
    text = text.strip().removeprefix("```json").removesuffix("```").strip()
    return json.loads(text)


def render_reel(work_dir: Path, phase: str, spec: dict, intro_path: Path | None, outro_path: Path | None, music_path: Path | None) -> Path:
    segment_files = []
    if intro_path and intro_path.exists():
        segment_files.append(intro_path)

    for idx, clip in enumerate(spec.get("clips", [])):
        src = work_dir / clip["file"]
        if not src.exists():
            continue
        seg = work_dir / f"{phase}_seg_{idx}.mp4"
        dur = float(clip.get("duration", 2.5))
        start = float(clip.get("start", 0))
        is_image = src.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}
        vf = "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1"
        cmd = ["ffmpeg", "-y"]
        if is_image:
            cmd += ["-loop", "1", "-t", str(dur), "-i", str(src)]
        else:
            cmd += ["-ss", str(start), "-t", str(dur), "-i", str(src)]
        cmd += ["-vf", vf, "-r", "30", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", str(seg)]
        subprocess.run(cmd, check=True)
        segment_files.append(seg)

    if outro_path and outro_path.exists():
        segment_files.append(outro_path)

    concat_list = work_dir / f"{phase}_concat.txt"
    concat_list.write_text("\n".join(f"file '{p}'" for p in segment_files))
    out_mp4 = work_dir / f"[{phase}]_{os.environ['BATCH_ID']}.mp4"
    cmd = ["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(concat_list)]
    if music_path and music_path.exists():
        cmd += ["-i", str(music_path), "-shortest", "-c:v", "copy", "-c:a", "aac"]
    else:
        cmd += ["-c", "copy"]
    cmd.append(str(out_mp4))
    subprocess.run(cmd, check=True)
    return out_mp4


def upload_to_r2(local_path: Path, key: str) -> str:
    s3 = boto3.client(
        "s3",
        endpoint_url=os.environ["R2_ENDPOINT"],
        aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"],
        aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"],
    )
    s3.upload_file(str(local_path), os.environ["R2_BUCKET"], key, ExtraArgs={"ContentType": "video/mp4"})
    base = os.environ.get("R2_PUBLIC_BASE", "").rstrip("/")
    return f"{base}/{key}" if base else key


def main():
    batch_id = os.environ["BATCH_ID"]
    folder_id = os.environ.get("DRIVE_FOLDER_ID", "")
    model = os.environ.get("CAR_MODEL", "")
    theme = os.environ.get("CAR_THEME", "")
    assets_folder_id = os.environ.get("NLG_REEL_ASSETS_FOLDER_ID", "")

    drive = get_drive_service()
    with tempfile.TemporaryDirectory() as tmp:
        work_dir = Path(tmp)
        car_files = list_folder_files(drive, folder_id)
        media_files = [f for f in car_files if f["name"].startswith(("[RAW_VID_", "[IMG_"))]
        for f in media_files:
            download_file(drive, f["id"], work_dir / f["name"])

        reel_assets = list_folder_files(drive, assets_folder_id)
        intro_path = outro_path = music_path = None
        for f in reel_assets:
            low = f["name"].lower()
            dest = work_dir / f["name"]
            if "intro" in low:
                download_file(drive, f["id"], dest)
                intro_path = dest
            elif "outro" in low:
                download_file(drive, f["id"], dest)
                outro_path = dest
            elif low.endswith((".mp3", ".wav", ".m4a")):
                download_file(drive, f["id"], dest)
                music_path = dest

        cut_list = generate_cut_list(batch_id, model, theme, [f["name"] for f in media_files])
        results = {}
        for phase in PHASES:
            out_mp4 = render_reel(work_dir, phase, cut_list.get(phase, {}), intro_path, outro_path, music_path)
            if folder_id:
                media = MediaFileUpload(str(out_mp4), mimetype="video/mp4", resumable=True)
                drive.files().create(body={"name": out_mp4.name, "parents": [folder_id]}, media_body=media, fields="id").execute()
            r2_key = f"reels/{batch_id}/{out_mp4.name}"
            results[phase] = upload_to_r2(out_mp4, r2_key)

        print(json.dumps({"ok": True, "batchId": batch_id, "reels": results}))


if __name__ == "__main__":
    main()
