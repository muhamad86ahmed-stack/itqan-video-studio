const express = require("express");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");
const { randomUUID } = require("crypto");
const ffmpegPath = require("ffmpeg-static");
const ffprobePath = require("ffprobe-static").path;

const app = express();
const PORT = process.env.PORT || 3000;
const TMP = path.join(os.tmpdir(), "itqan-video-jobs");
fs.mkdirSync(TMP, { recursive: true });

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const jobs = new Map();
const upload = multer({
  dest: TMP,
  limits: { fileSize: 80 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const allowed = new Set(["video/mp4", "video/quicktime", "video/webm", "video/x-m4v"]);
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, allowed.has(file.mimetype) || [".mp4", ".mov", ".webm", ".m4v"].includes(ext));
  }
});

function probe(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffprobePath, [
      "-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=width,height,r_frame_rate:format=duration",
      "-of", "json", file
    ]);
    let out = "", err = "";
    child.stdout.on("data", d => out += d);
    child.stderr.on("data", d => err += d);
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error(err || "تعذر قراءة الفيديو"));
      try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
    });
  });
}

function fraction(value) {
  const [a, b] = String(value || "30/1").split("/").map(Number);
  return b ? a / b : (a || 30);
}

function cleanJob(job) {
  for (const p of [job.inputPath, job.outputPath]) {
    if (p) fs.rm(p, { force: true }, () => {});
  }
  jobs.delete(job.id);
}

app.get("/api/health", (_req, res) => res.json({ ok: true, service: "itqan-video-studio" }));

app.post("/api/process", upload.single("video"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "اختر ملف فيديو صالحاً أولاً." });

  const id = randomUUID();
  const inputPath = req.file.path;
  const outputPath = path.join(TMP, `${id}.mp4`);

  try {
    const metadata = await probe(inputPath);
    const stream = metadata.streams && metadata.streams[0];
    const duration = Number(metadata.format?.duration || 0);
    if (!stream || !duration) throw new Error("الملف لا يحتوي على مسار فيديو صالح.");
    if (duration > 60) throw new Error("الحد الأقصى لطول الفيديو في النسخة المجانية هو 60 ثانية.");
    if (stream.width > 1920 || stream.height > 1080) throw new Error("للحفاظ على استقرار المعالجة، يجب ألا يتجاوز الفيديو الأصلي 1080p.");

    const options = {
      upscale: req.body.upscale === "true",
      smooth: req.body.smooth === "true",
      color: req.body.color === "true",
      denoise: req.body.denoise === "true"
    };
    if (!Object.values(options).some(Boolean)) throw new Error("فعّل خيار تحسين واحداً على الأقل.");

    const sourceFps = Math.max(1, Math.min(60, fraction(stream.r_frame_rate)));
    const filters = [];
    if (options.denoise) filters.push("hqdn3d=1.5:1.5:6:6");
    if (options.color) filters.push("eq=contrast=1.04:saturation=1.08:brightness=0.01");
    if (options.upscale) filters.push("scale=iw*2:ih*2:flags=lanczos");
    if (options.smooth) {
      const targetFps = Math.min(60, Math.round(sourceFps * 2));
      if (targetFps > sourceFps + 1) filters.push(`minterpolate=fps=${targetFps}:mi_mode=mci:mc_mode=obmc:me_mode=bilat:vsbmc=1`);
    }
    if (options.color) filters.push("unsharp=5:5:0.45:3:3:0.15");

    const args = ["-y", "-i", inputPath, "-map", "0:v:0", "-map", "0:a?"];
    if (filters.length) args.push("-vf", filters.join(","));
    args.push(
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
      "-threads", "2", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "128k",
      "-movflags", "+faststart", "-progress", "pipe:1", "-nostats",
      outputPath
    );

    const job = {
      id, inputPath, outputPath, status: "processing", progress: 0,
      duration, error: null, createdAt: Date.now()
    };
    jobs.set(id, job);

    const child = spawn(ffmpegPath, args);
    job.child = child;
    let stderr = "";
    child.stderr.on("data", d => { stderr += d.toString(); if (stderr.length > 12000) stderr = stderr.slice(-12000); });
    child.stdout.on("data", chunk => {
      const text = chunk.toString();
      const match = text.match(/out_time_ms=(\d+)/);
      if (match) job.progress = Math.max(job.progress, Math.min(99, Math.round((Number(match[1]) / 1000000 / duration) * 100)));
      if (text.includes("progress=end")) job.progress = 100;
    });
    child.on("error", err => {
      job.status = "error";
      job.error = "تعذر تشغيل محرك معالجة الفيديو.";
      job.details = err.message;
    });
    child.on("close", code => {
      if (job.status === "error") return;
      if (code === 0 && fs.existsSync(outputPath)) {
        job.status = "done";
        job.progress = 100;
        setTimeout(() => cleanJob(job), 20 * 60 * 1000).unref?.();
      } else {
        job.status = "error";
        job.error = "لم تكتمل المعالجة. جرّب فيديو أقصر أو خيارات أقل.";
        job.details = stderr.slice(-1500);
        setTimeout(() => cleanJob(job), 60 * 1000).unref?.();
      }
    });

    res.json({ id, status: "processing" });
  } catch (error) {
    fs.rm(inputPath, { force: true }, () => {});
    res.status(400).json({ error: error.message || "حدث خطأ أثناء تجهيز الفيديو." });
  }
});

app.get("/api/jobs/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "انتهت صلاحية المهمة أو لم يتم العثور عليها." });
  res.json({ id: job.id, status: job.status, progress: job.progress, error: job.error });
});

app.get("/api/jobs/:id/download", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== "done" || !fs.existsSync(job.outputPath)) {
    return res.status(404).json({ error: "الفيديو غير جاهز للتنزيل." });
  }
  res.download(job.outputPath, "itqan-enhanced-video.mp4");
});

app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({ error: "حجم الملف يتجاوز الحد المسموح (80 ميغابايت)." });
  }
  res.status(400).json({ error: err.message || "حدث خطأ غير متوقع." });
});

app.listen(PORT, () => console.log(`Itqan Video Studio running on ${PORT}`));
