import shutil
import subprocess
import threading
import time
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
import yt_dlp
from ytmusicapi import YTMusic

app = FastAPI()
ytmusic = YTMusic()

app.mount("/static", StaticFiles(directory="static"), name="static")

STREAM_CACHE: dict[str, dict] = {}
CACHE_TTL_SECONDS = 300

ACTIVE_PROCESSES: set[subprocess.Popen] = set()
PROCESS_LOCK = threading.Lock()


def register_process(proc: subprocess.Popen):
    with PROCESS_LOCK:
        ACTIVE_PROCESSES.add(proc)


def unregister_and_terminate(proc: subprocess.Popen):
    with PROCESS_LOCK:
        ACTIVE_PROCESSES.discard(proc)
    if proc.stdout:
        try:
            proc.stdout.close()
        except Exception:
            pass
    if proc.poll() is None:
        try:
            proc.terminate()
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            try:
                proc.kill()
            except Exception:
                pass
        except Exception:
            pass
    if proc.stderr:
        try:
            err_out = proc.stderr.read().decode("utf-8", errors="ignore").strip()
            if err_out:
                print(f"FFmpeg stderr: {err_out}")
            proc.stderr.close()
        except Exception:
            pass


def get_ffmpeg_exe() -> str:
    exe = shutil.which("ffmpeg")
    if exe:
        return exe
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        raise RuntimeError(
            "No se encontró ffmpeg. Instálalo con 'winget install Gyan.FFmpeg' o 'pip install imageio-ffmpeg'."
        )


def format_song_item(item: dict) -> dict | None:
    video_id = item.get("videoId")
    if not video_id:
        return None

    artists_raw = item.get("artists") or []
    if isinstance(artists_raw, list):
        artist_name = ", ".join([a.get("name", "") for a in artists_raw if a.get("name")])
    else:
        artist_name = str(artists_raw)

    album_obj = item.get("album")
    album_name = album_obj.get("name") if isinstance(album_obj, dict) else ""
    album_id = album_obj.get("id") if isinstance(album_obj, dict) else ""

    thumbs = item.get("thumbnails") or []
    thumb_url = thumbs[-1].get("url", "") if thumbs else ""

    length_text = item.get("duration") or item.get("length") or ""

    return {
        "videoId": video_id,
        "title": item.get("title") or "Sin título",
        "artist": artist_name or "Artista desconocido",
        "album": album_name,
        "albumId": album_id,
        "thumbnail": thumb_url,
        "duration": length_text,
    }


@app.get("/")
def read_index():
    return FileResponse("static/index.html")


@app.get("/api/search")
def search_songs(q: str):
    if not q:
        return []
    results = ytmusic.search(q, filter="songs", limit=12)
    songs = []
    for item in results:
        formatted = format_song_item(item)
        if formatted:
            songs.append(formatted)
    return songs


@app.get("/api/radio/{video_id}")
def get_radio_tracks(video_id: str, artist: str = "", title: str = "", limit: int = 12):
    candidates: list[dict] = []
    seen_ids = {video_id}
    album_ids: list[str] = []

    def add_candidate(raw_item: dict):
        formatted = format_song_item(raw_item)
        if not formatted:
            return
        vid = formatted["videoId"]
        if vid in seen_ids:
            return
        seen_ids.add(vid)
        candidates.append(formatted)
        if formatted.get("albumId") and formatted["albumId"] not in album_ids:
            album_ids.append(formatted["albumId"])

    try:
        watch = ytmusic.get_watch_playlist(videoId=video_id, limit=25)
        for track in watch.get("tracks") or []:
            add_candidate(track)
    except Exception as e:
        print(f"Watch playlist warning [{video_id}]: {e}")

    for alb_id in album_ids[:2]:
        try:
            album_data = ytmusic.get_album(alb_id)
            for track in album_data.get("tracks") or []:
                if not track.get("album") and album_data.get("title"):
                    track = {**track, "album": {"name": album_data["title"], "id": alb_id}}
                if not track.get("thumbnails") and album_data.get("thumbnails"):
                    track = {**track, "thumbnails": album_data["thumbnails"]}
                add_candidate(track)
        except Exception as e:
            print(f"Album lookup warning [{alb_id}]: {e}")

    primary_artist = artist.split(",")[0].strip() if artist else ""
    queries = []
    if primary_artist:
        queries.append(primary_artist)
        if title:
            queries.append(f"{primary_artist} {title}")

    for q_text in queries:
        if len(candidates) >= limit * 2:
            break
        try:
            search_res = ytmusic.search(q_text, filter="songs", limit=8)
            for item in search_res:
                add_candidate(item)
        except Exception as e:
            print(f"Related search warning [{q_text}]: {e}")

    def score_song(s: dict) -> int:
        score = 0
        if primary_artist and primary_artist.lower() in s.get("artist", "").lower():
            score += 2
        if s.get("albumId") and s.get("albumId") in album_ids:
            score += 2
        return score

    indexed = list(enumerate(candidates))
    indexed.sort(key=lambda pair: (-score_song(pair[1]), pair[0]))
    ordered = [item for _, item in indexed]

    return {"tracks": ordered[:limit]}


def extract_stream_info(video_id: str, force_refresh: bool = False) -> dict:
    now = time.time()
    if not force_refresh:
        cached = STREAM_CACHE.get(video_id)
        if cached and cached["expires_at"] > now:
            return cached["data"]
    else:
        STREAM_CACHE.pop(video_id, None)

    url = f"https://www.youtube.com/watch?v={video_id}"
    ydl_opts = {
        "format": "bestaudio[ext=m4a]/bestaudio",
        "quiet": True,
        "no_warnings": True,
    }
    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(url, download=False)
        stream_url = info.get("url")
        if not stream_url:
            raise RuntimeError("yt-dlp no devolvió una URL de audio válida.")
        data = {
            "stream_url": stream_url,
            "title": info.get("title"),
            "headers": info.get("http_headers", {}),
            "ext": info.get("ext", "mp4"),
            "acodec": info.get("acodec"),
        }

    STREAM_CACHE[video_id] = {
        "expires_at": now + CACHE_TTL_SECONDS,
        "data": data,
    }
    return data


def launch_ffmpeg_stream(ffmpeg_exe: str, info: dict) -> subprocess.Popen:
    upstream_url = info["stream_url"]
    user_agent = info["headers"].get(
        "User-Agent",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    )

    cmd = [
        ffmpeg_exe,
        "-nostdin",
        "-loglevel", "error",
        "-user_agent", user_agent,
        "-i", upstream_url,
        "-vn",
        "-acodec", "libmp3lame",
        "-b:a", "128k",
        "-f", "mp3",
        "pipe:1",
    ]

    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    register_process(proc)
    return proc


@app.get("/api/stream/{video_id}")
def get_audio_stream(video_id: str, refresh: bool = False):
    try:
        info = extract_stream_info(video_id, force_refresh=refresh)
        return {
            "stream_url": info["stream_url"],
            "proxy_url": f"/api/audio/{video_id}",
            "title": info["title"],
            "ext": info["ext"],
            "acodec": info["acodec"],
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/audio/{video_id}")
def stream_transcoded_audio(video_id: str):
    try:
        ffmpeg_exe = get_ffmpeg_exe()
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

    # Primer intento (usa caché si está vigente)
    try:
        info = extract_stream_info(video_id, force_refresh=False)
        proc = launch_ffmpeg_stream(ffmpeg_exe, info)
        first_chunk = proc.stdout.read(16384) if proc.stdout else b""
    except Exception as e:
        first_chunk = b""
        proc = None
        print(f"Initial stream attempt failed [{video_id}]: {e}")

    # Si no se obtuvo primer bloque (p. ej., URL expirada), refrescar forzosamente una vez
    if not first_chunk:
        if proc is not None:
            unregister_and_terminate(proc)
        print(f"Refreshing expired/stalled stream [{video_id}]...")
        try:
            info = extract_stream_info(video_id, force_refresh=True)
            proc = launch_ffmpeg_stream(ffmpeg_exe, info)
            first_chunk = proc.stdout.read(16384) if proc.stdout else b""
        except Exception as e:
            if proc is not None:
                unregister_and_terminate(proc)
            raise HTTPException(status_code=502, detail=f"No se pudo iniciar el stream tras refrescar: {e}")

    if not first_chunk:
        if proc is not None:
            unregister_and_terminate(proc)
        raise HTTPException(status_code=502, detail="El flujo de audio no entregó datos.")

    print(f"\n--- STREAMING FFMPEG [{video_id}] -> audio/mpeg ---")

    def audio_generator():
        try:
            yield first_chunk
            while True:
                chunk = proc.stdout.read(16384) if proc.stdout else b""
                if not chunk:
                    break
                yield chunk
        finally:
            unregister_and_terminate(proc)

    return StreamingResponse(
        audio_generator(),
        media_type="audio/mpeg",
        headers={
            "Cache-Control": "no-cache",
        },
    )