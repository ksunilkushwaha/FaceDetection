// PASTE YOUR SUPABASE CREDENTIALS HERE
const SUPABASE_URL = "https://" + "trvvdosvngpvvecpkdmp.supabase.co";
const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InRydnZkb3N2bmdwdnZlY3BrZG1wIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTc4NjI0MzgsImV4cCI6MjExMzQzODQzOH0.hb9Z3JCogYYuoejVujlqlIcAm2xIo3npQETq2cRUMPI";
const db = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

const video = document.getElementById("video");
const statusText = document.getElementById("status");
const startBtn = document.getElementById("startBtn");
const switchCamBtn = document.getElementById("switchCamBtn");
const syncBtn = document.getElementById("syncBtn");
const greetingSelect = document.getElementById("greetingSelect");
const customGreetingInput = document.getElementById("customGreetingInput");
const personNameInput = document.getElementById("personName");
const captureBtn = document.getElementById("captureBtn");
const photoUpload = document.getElementById("photoUpload");
const peopleList = document.getElementById("peopleList");
const logList = document.getElementById("logList");

const MODEL_URL = "https://" + ["justadudewhohacks.github.io", "face-api.js", "models"].join("/");

// Stores raw rows: [{ id, name, descriptor: Float32Array }]
let registeredRows = [];
let faceMatcher = null;
let lastSpokenName = "";
let lastSpokenTime = 0;

let currentStream = null;
let currentFacingMode = "user";
let detectionLoopStarted = false;

// Greeting Selector Logic
greetingSelect.addEventListener("change", () => {
  if (greetingSelect.value === "custom") {
    customGreetingInput.style.display = "block";
    customGreetingInput.focus();
  } else {
    customGreetingInput.style.display = "none";
  }
});

function buildGreetingText(name) {
  if (greetingSelect.value === "custom") {
    const template = customGreetingInput.value.trim();
    if (!template) return `Namaste ${name}`;
    return template.includes("{name}")
      ? template.replace(/\{name\}/g, name)
      : `${template} ${name}`;
  }
  return greetingSelect.value.replace("{name}", name);
}

// 1. Initialize AI models + Cloud Sync
async function init() {
  await Promise.all([
    faceapi.nets.ssdMobilenetv1.loadFromUri(MODEL_URL),
    faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
    faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL),
  ]);

  await refreshAllFaces();
  await loadRecentLogs();
  subscribeToLiveUpdates();

  startBtn.disabled = false;
  syncBtn.disabled = false;
  photoUpload.disabled = false;
}

async function refreshAllFaces() {
  statusText.innerText = "Syncing faces from cloud...";
  const { data, error } = await db
    .from("registered_faces")
    .select("id, name, descriptor, created_at")
    .order("created_at", { ascending: false });

  if (error) {
    console.error("Supabase load error:", error);
    statusText.innerText = "Error connecting to Supabase.";
    return;
  }

  registeredRows = (data || []).map((row) => ({
    id: row.id,
    name: row.name,
    descriptor: new Float32Array(row.descriptor),
  }));

  rebuildMatcherAndUI();

  statusText.innerText =
    registeredRows.length > 0
      ? `Ready! (${registeredRows.length} face sample(s) in cloud)`
      : "Ready! Register a face below to begin.";
}

// Rebuild FaceMatcher & Registered People UI list
function rebuildMatcherAndUI() {
  const grouped = {};
  registeredRows.forEach((row) => {
    if (!grouped[row.name]) grouped[row.name] = [];
    grouped[row.name].push(row.descriptor);
  });

  const labeledDescriptors = Object.keys(grouped).map(
    (name) => new faceapi.LabeledFaceDescriptors(name, grouped[name])
  );

  faceMatcher =
    labeledDescriptors.length > 0
      ? new faceapi.FaceMatcher(labeledDescriptors, 0.55)
      : null;

  renderPeopleList();
}

function renderPeopleList() {
  peopleList.innerHTML = "";
  if (registeredRows.length === 0) {
    peopleList.innerHTML = `<li class="muted">No faces registered yet.</li>`;
    return;
  }

  registeredRows.forEach((row) => {
    const li = document.createElement("li");
    li.innerHTML = `
      <span><strong>${row.name}</strong> <span class="muted">#${row.id}</span></span>
      <button class="btn-delete" data-id="${row.id}">Delete</button>
    `;
    li.querySelector("button").addEventListener("click", () => deleteFace(row.id, row.name));
    peopleList.appendChild(li);
  });
}

// 2. Register & Delete Faces in Supabase
async function registerDescriptor(name, descriptor) {
  statusText.innerText = `Saving "${name}" to cloud...`;

  const { data, error } = await db
    .from("registered_faces")
    .insert([{ name: name, descriptor: Array.from(descriptor) }])
    .select("id, name, descriptor");

  if (error) {
    statusText.innerText = "Error saving to cloud. Check console.";
    console.error(error);
    return;
  }

  if (data && data[0] && !registeredRows.some((r) => r.id === data[0].id)) {
    registeredRows.unshift({
      id: data[0].id,
      name: data[0].name,
      descriptor: new Float32Array(data[0].descriptor),
    });
    rebuildMatcherAndUI();
  }

  personNameInput.value = "";
  statusText.innerText = `Saved "${name}"! Synced across all devices.`;
}

async function deleteFace(id, name) {
  statusText.innerText = `Deleting "${name}"...`;

  const { error } = await db.from("registered_faces").delete().eq("id", id);

  if (error) {
    statusText.innerText = "Error deleting face. Check console.";
    console.error(error);
    return;
  }

  registeredRows = registeredRows.filter((row) => row.id !== id);
  rebuildMatcherAndUI();
  statusText.innerText = `Deleted "${name}".`;
}

// 3. Detection Logs (with Percentage Score)
async function logDetectionToSupabase(name, distance) {
  const confidenceScore = Number((1 - distance).toFixed(2));
  await db.from("recognition_logs").insert([
    {
      name: name,
      confidence: confidenceScore,
      camera_mode: currentFacingMode === "user" ? "front" : "rear",
    },
  ]);
}

async function loadRecentLogs() {
  const { data, error } = await db
    .from("recognition_logs")
    .select("name, confidence, camera_mode, detected_at")
    .order("detected_at", { ascending: false })
    .limit(10);

  if (error) return;

  logList.innerHTML = "";
  if (!data || data.length === 0) {
    logList.innerHTML = `<li class="muted">No detections logged yet.</li>`;
    return;
  }

  data.forEach((row) => prependLogItem(row, false));
}

function prependLogItem(row, toTop = true) {
  if (logList.querySelector(".muted")) {
    logList.innerHTML = "";
  }

  const timeStr = new Date(row.detected_at).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  const pctText =
    row.confidence !== null && row.confidence !== undefined
      ? ` • ${Math.round(Number(row.confidence) * 100)}%`
      : "";

  const li = document.createElement("li");
  li.innerHTML = `
    <span><strong>${row.name}</strong>${pctText} <span class="muted">(${row.camera_mode || "cam"})</span></span>
    <span class="muted">${timeStr}</span>
  `;

  if (toTop) {
    logList.prepend(li);
    if (logList.children.length > 10) logList.lastElementChild.remove();
  } else {
    logList.appendChild(li);
  }
}

// 4. Realtime Sync Across All Visitors (Inserts & Deletes)
function subscribeToLiveUpdates() {
  db.channel("demo-realtime-channel")
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "registered_faces" },
      (payload) => {
        const { id, name, descriptor } = payload.new;
        if (!registeredRows.some((r) => r.id === id)) {
          registeredRows.unshift({
            id,
            name,
            descriptor: new Float32Array(descriptor),
          });
          rebuildMatcherAndUI();
          statusText.innerText = `New face synced: ${name}`;
        }
      }
    )
    .on(
      "postgres_changes",
      { event: "DELETE", schema: "public", table: "registered_faces" },
      (payload) => {
        registeredRows = registeredRows.filter((r) => r.id !== payload.old.id);
        rebuildMatcherAndUI();
      }
    )
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "recognition_logs" },
      (payload) => {
        prependLogItem(payload.new, true);
      }
    )
    .subscribe();
}

// 5. Button Listeners
syncBtn.addEventListener("click", refreshAllFaces);

captureBtn.addEventListener("click", async () => {
  const name = personNameInput.value.trim();
  if (!name) {
    statusText.innerText = "Please enter a name first.";
    return;
  }

  statusText.innerText = "Detecting face...";
  const detection = await faceapi
    .detectSingleFace(video)
    .withFaceLandmarks()
    .withFaceDescriptor();

  if (!detection) {
    statusText.innerText = "No face detected. Face the camera clearly.";
    return;
  }

  await registerDescriptor(name, detection.descriptor);
});

photoUpload.addEventListener("change", async (e) => {
  const file = e.target.files[0];
  const name = personNameInput.value.trim();
  if (!file) return;
  if (!name) {
    statusText.innerText = "Enter a name before uploading a photo.";
    photoUpload.value = "";
    return;
  }

  statusText.innerText = "Processing photo...";
  const img = await faceapi.bufferToImage(file);
  const detection = await faceapi
    .detectSingleFace(img)
    .withFaceLandmarks()
    .withFaceDescriptor();

  photoUpload.value = "";

  if (!detection) {
    statusText.innerText = "No clear face found in that image.";
    return;
  }

  await registerDescriptor(name, detection.descriptor);
});

// 6. Voice Output & Logging
function handleRecognition(bestMatch) {
  const name = bestMatch.label;
  const now = Date.now();

  if (name === "unknown" || (name === lastSpokenName && now - lastSpokenTime < 8000)) {
    return;
  }

  lastSpokenName = name;
  lastSpokenTime = now;

  const spokenText = buildGreetingText(name);
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(new SpeechSynthesisUtterance(spokenText));

  logDetectionToSupabase(name, bestMatch.distance);
}

// 7. Camera Control// 7. Camera Control
async function startCamera(facingMode) {
  statusText.innerText = "Starting camera...";

  if (currentStream) {
    currentStream.getTracks().forEach((track) => track.stop());
  }

  try {
    currentStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: facingMode },
      audio: false,
    });
    video.srcObject = currentStream;
    currentFacingMode = facingMode;

    switchCamBtn.innerText =
      currentFacingMode === "user"
        ? "Switch Camera (Rear)"
        : "Switch Camera (Front)";
  } catch (err) {
    console.error("Camera switch error:", err);
    statusText.innerText = "Could not switch camera on this device.";
  }
}

startBtn.addEventListener("click", async () => {
  startBtn.style.display = "none";
  switchCamBtn.style.display = "inline-block";

  window.speechSynthesis.speak(new SpeechSynthesisUtterance(""));
  await startCamera("user");
});

switchCamBtn.addEventListener("click", async () => {
  const nextMode = currentFacingMode === "user" ? "environment" : "user";
  await startCamera(nextMode);
});

// 8. Live Detection Loop
video.addEventListener("play", () => {
  captureBtn.disabled = false;
  statusText.innerText = "Scanning faces...";

  if (detectionLoopStarted) return;
  detectionLoopStarted = true;

  const canvas = faceapi.createCanvasFromMedia(video);
  document.querySelector(".video-box").append(canvas);

  setInterval(async () => {
    if (video.paused || video.ended || !video.clientWidth) return;

    const displaySize = { width: video.clientWidth, height: video.clientHeight };
    if (canvas.width !== displaySize.width || canvas.height !== displaySize.height) {
      faceapi.matchDimensions(canvas, displaySize);
    }

    const detections = await faceapi
      .detectAllFaces(video)
      .withFaceLandmarks()
      .withFaceDescriptors();

    const resizedDetections = faceapi.resizeResults(detections, displaySize);
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    resizedDetections.forEach((detection) => {
      const box = detection.detection.box;
      if (!faceMatcher) {
        new faceapi.draw.DrawBox(box, { label: "No faces registered yet" }).draw(canvas);
        return;
      }

      const bestMatch = faceMatcher.findBestMatch(detection.descriptor);
      const confidencePct = Math.max(0, Math.round((1 - bestMatch.distance) * 100));
      const boxLabel =
        bestMatch.label === "unknown"
          ? "Unknown"
          : `${bestMatch.label} (${confidencePct}%)`;

      new faceapi.draw.DrawBox(box, { label: boxLabel }).draw(canvas);
      handleRecognition(bestMatch);
    });
  }, 500);
});

init();


