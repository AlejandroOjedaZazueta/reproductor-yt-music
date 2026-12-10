const searchInput = document.getElementById("searchInput");
const searchBtn = document.getElementById("searchBtn");
const resultsList = document.getElementById("resultsList");
const audioPlayer = document.getElementById("audioPlayer");
const nowPlaying = document.getElementById("nowPlaying");
const statusDiv = document.getElementById("status");
const radioToggle = document.getElementById("radioToggle");
const queueList = document.getElementById("queueList");
const queueCount = document.getElementById("queueCount");
const nextBtn = document.getElementById("nextBtn");
const clearQueueBtn = document.getElementById("clearQueueBtn");

const PLACEHOLDER_THUMB = "data:image/svg+xml;charset=UTF-8," + encodeURIComponent(`
<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60" viewBox="0 0 60 60">
  <rect width="60" height="60" rx="6" fill="#262626"/>
  <circle cx="30" cy="30" r="12" fill="none" stroke="#666" stroke-width="2.5"/>
  <circle cx="30" cy="30" r="3" fill="#ff0033"/>
</svg>
`);

let isLoadingStream = false;
let isFetchingRadio = false;
let currentSong = null;
let queue = [];
let consecutiveErrors = 0;
const MAX_CONSECUTIVE_ERRORS = 3;
const playedIds = new Set();

function attachSafeThumb(imgEl, url) {
    imgEl.src = url || PLACEHOLDER_THUMB;
    imgEl.onerror = () => {
        if (imgEl.src !== PLACEHOLDER_THUMB) {
            imgEl.src = PLACEHOLDER_THUMB;
        }
    };
}

function renderQueue() {
    queueCount.textContent = String(queue.length);
    queueList.innerHTML = "";

    if (!queue.length) {
        const empty = document.createElement("li");
        empty.className = "empty-queue";
        empty.textContent = radioToggle.checked
            ? "La cola se llenará automáticamente al reproducir una canción."
            : "La cola está vacía.";
        queueList.appendChild(empty);
        return;
    }

    queue.forEach((song, idx) => {
        const li = document.createElement("li");
        li.className = "queue-item";

        const mainDiv = document.createElement("div");
        mainDiv.className = "queue-item-main";

        const idxSpan = document.createElement("span");
        idxSpan.className = "song-artist";
        idxSpan.textContent = `${idx + 1}.`;

        const img = document.createElement("img");
        img.alt = "Portada";
        attachSafeThumb(img, song.thumbnail);

        const infoDiv = document.createElement("div");
        infoDiv.className = "song-info";
        infoDiv.innerHTML = `
            <div class="song-title">${song.title}</div>
            <div class="song-artist">${song.artist}${song.album ? ` • ${song.album}` : ""}${song.duration ? ` • ${song.duration}` : ""}</div>
        `;

        mainDiv.appendChild(idxSpan);
        mainDiv.appendChild(img);
        mainDiv.appendChild(infoDiv);
        mainDiv.addEventListener("click", () => playFromQueueIndex(idx));

        const removeBtn = document.createElement("button");
        removeBtn.className = "remove-btn";
        removeBtn.textContent = "Quitar";
        removeBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            queue.splice(idx, 1);
            renderQueue();
        });

        li.appendChild(mainDiv);
        li.appendChild(removeBtn);
        queueList.appendChild(li);
    });
}

async function refillRadioQueue(seedSong, minQueueSize = 5) {
    if (!radioToggle.checked || isFetchingRadio || !seedSong || !seedSong.videoId) {
        return;
    }
    if (queue.length >= minQueueSize) {
        return;
    }

    isFetchingRadio = true;
    try {
        const params = new URLSearchParams({
            artist: seedSong.artist || "",
            title: seedSong.title || "",
            limit: "12"
        });
        const response = await fetch(`/api/radio/${encodeURIComponent(seedSong.videoId)}?${params.toString()}`);
        if (!response.ok) return;

        const data = await response.json();
        const tracks = Array.isArray(data.tracks) ? data.tracks : [];
        const queuedIds = new Set(queue.map(item => item.videoId));
        if (currentSong && currentSong.videoId) {
            queuedIds.add(currentSong.videoId);
        }

        for (const track of tracks) {
            if (!track || !track.videoId) continue;
            if (playedIds.has(track.videoId) || queuedIds.has(track.videoId)) continue;
            queue.push(track);
            queuedIds.add(track.videoId);
            if (queue.length >= 10) break;
        }

        renderQueue();
    } catch (error) {
        console.error("Error refilling radio queue:", error);
    } finally {
        isFetchingRadio = false;
    }
}

async function handlePlaybackFailure(reasonText) {
    consecutiveErrors += 1;
    console.warn(`Playback failure #${consecutiveErrors}: ${reasonText}`);

    if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        nowPlaying.textContent = `Se omitieron varias pistas por error de reproducción (${reasonText}).`;
        return;
    }

    if (queue.length > 0 || (radioToggle.checked && currentSong)) {
        nowPlaying.textContent = `Error en pista actual, saltando a la siguiente...`;
        await playNextInQueue();
    } else {
        nowPlaying.textContent = `No se pudo reproducir la pista: ${reasonText}`;
    }
}

async function startPlayback(song, { resetQueue = true, fromManualSelection = false } = {}) {
    if (!song || !song.videoId) return;
    if (isLoadingStream) return;
    isLoadingStream = true;

    if (fromManualSelection) {
        consecutiveErrors = 0;
    }

    currentSong = song;
    playedIds.add(song.videoId);

    if (resetQueue) {
        queue = [];
        renderQueue();
    }

    nowPlaying.textContent = `Cargando audio: ${song.title} - ${song.artist}...`;

    try {
        const proxyUrl = `/api/audio/${encodeURIComponent(song.videoId)}?t=${Date.now()}`;
        audioPlayer.pause();
        audioPlayer.src = proxyUrl;
        audioPlayer.load();

        try {
            await audioPlayer.play();
            consecutiveErrors = 0;
            nowPlaying.textContent = `Reproduciendo: ${song.title} — ${song.artist}`;
        } catch (playError) {
            console.error("Playback promise rejected:", playError);
            isLoadingStream = false;
            await handlePlaybackFailure(playError.message || "Error al iniciar");
            return;
        }

        if (radioToggle.checked && queue.length < 4) {
            await refillRadioQueue(song, 6);
        }
    } catch (error) {
        console.error("Error loading stream:", error);
        isLoadingStream = false;
        await handlePlaybackFailure("Error de red o stream");
        return;
    } finally {
        isLoadingStream = false;
    }
}

async function playFromQueueIndex(index) {
    if (index < 0 || index >= queue.length) return;
    const selected = queue[index];
    queue = queue.slice(index + 1);
    renderQueue();
    await startPlayback(selected, { resetQueue: false, fromManualSelection: true });
}

async function playNextInQueue() {
    if (queue.length > 0) {
        const nextSong = queue.shift();
        renderQueue();
        await startPlayback(nextSong, { resetQueue: false, fromManualSelection: false });

        const seed = queue.length > 0 ? queue[queue.length - 1] : currentSong;
        if (radioToggle.checked && queue.length < 4 && seed) {
            await refillRadioQueue(seed, 6);
        }
    } else if (radioToggle.checked && currentSong) {
        await refillRadioQueue(currentSong, 6);
        if (queue.length > 0) {
            const nextSong = queue.shift();
            renderQueue();
            await startPlayback(nextSong, { resetQueue: false, fromManualSelection: false });
        }
    }
}

audioPlayer.addEventListener("error", async () => {
    if (isLoadingStream) return;
    const err = audioPlayer.error;
    const code = err ? err.code : "desconocido";
    console.error("Audio element error:", {
        code,
        message: err ? err.message : null,
        src: audioPlayer.currentSrc
    });
    await handlePlaybackFailure(`código ${code}`);
});

audioPlayer.addEventListener("ended", async () => {
    consecutiveErrors = 0;
    await playNextInQueue();
});

radioToggle.addEventListener("change", async () => {
    renderQueue();
    if (radioToggle.checked && currentSong && queue.length < 4) {
        const seed = queue.length > 0 ? queue[queue.length - 1] : currentSong;
        await refillRadioQueue(seed, 6);
    }
});

nextBtn.addEventListener("click", async () => {
    consecutiveErrors = 0;
    await playNextInQueue();
});

clearQueueBtn.addEventListener("click", () => {
    queue = [];
    renderQueue();
});

async function searchSongs() {
    const query = searchInput.value.trim();
    if (!query) return;

    statusDiv.textContent = "Buscando...";
    resultsList.innerHTML = "";

    try {
        const response = await fetch(`/api/search?q=${encodeURIComponent(query)}`);
        const songs = await response.json();
        statusDiv.textContent = "";

        if (!songs.length) {
            statusDiv.textContent = "No se encontraron resultados.";
            return;
        }

        songs.forEach(song => {
            const li = document.createElement("li");
            li.className = "song-item";

            const img = document.createElement("img");
            img.alt = "Portada";
            attachSafeThumb(img, song.thumbnail);

            const infoDiv = document.createElement("div");
            infoDiv.className = "song-info";
            infoDiv.innerHTML = `
                <div class="song-title">${song.title}</div>
                <div class="song-artist">${song.artist}${song.album ? ` • ${song.album}` : ""}${song.duration ? ` • ${song.duration}` : ""}</div>
            `;

            li.appendChild(img);
            li.appendChild(infoDiv);
            li.addEventListener("click", () => startPlayback(song, { resetQueue: true, fromManualSelection: true }));
            resultsList.appendChild(li);
        });
    } catch (error) {
        console.error("Search error:", error);
        statusDiv.textContent = "Error al realizar la búsqueda.";
    }
}

searchBtn.addEventListener("click", searchSongs);
searchInput.addEventListener("keypress", (e) => {
    if (e.key === "Enter") searchSongs();
});

renderQueue();