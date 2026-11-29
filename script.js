(() => {
  const PRESETS = {
    fsharp: [
      { str: 6, note: "F#", freq: 46.249 },
      { str: 5, note: "A#", freq: 58.270 },
      { str: 4, note: "D#", freq: 77.782 },
      { str: 3, note: "G#", freq: 103.826 },
      { str: 2, note: "C#", freq: 138.591 },
      { str: 1, note: "F",  freq: 174.614 }
    ],
    regular: [
      { str: 6, note: "E",  freq: 82.407 },
      { str: 5, note: "A",  freq: 110.000 },
      { str: 4, note: "D",  freq: 146.832 },
      { str: 3, note: "G",  freq: 195.998 },
      { str: 2, note: "B",  freq: 246.942 },
      { str: 1, note: "E",  freq: 329.628 }
    ]
  };

  let currentPreset = "fsharp";
  let lockedIndex = null;
  let isRunning = false;

  let audioCtx = null;
  let analyser = null;
  let mediaStream = null;
  let rafId = null;
  let buffer = null;

  const noteDisplay = document.getElementById("noteDisplay");
  const subInfo = document.getElementById("subInfo");
  const meterWrap = document.getElementById("meterWrap");
  const meterDot = document.getElementById("meterDot");
  const startBtn = document.getElementById("startBtn");
  const stringsRow = document.getElementById("stringsRow");
  const modeBtn = document.getElementById("modeBtn");
  const errorMsg = document.getElementById("errorMsg");
  const presetBtns = document.querySelectorAll(".tuning-btn");

  function renderStrings() {
    stringsRow.innerHTML = "";
    const list = PRESETS[currentPreset];
    list.forEach((item, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "string-btn" + (lockedIndex === idx ? " active" : "");
      btn.textContent = `${item.str}: ${item.note}`;
      btn.addEventListener("click", () => {
        playReferenceTone(item.freq);
        if (lockedIndex === idx) {
          lockedIndex = null;
        } else {
          lockedIndex = idx;
        }
        updateModeUI();
        renderStrings();
      });
      stringsRow.appendChild(btn);
    });
  }

  function updateModeUI() {
    const list = PRESETS[currentPreset];
    if (lockedIndex === null) {
      modeBtn.textContent = "MODE: AUTO";
    } else {
      const target = list[lockedIndex];
      modeBtn.textContent = `MODE: LOCK (${target.str}: ${target.note})`;
    }
  }

  presetBtns.forEach(btn => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.preset;
      if (next === currentPreset) return;
      currentPreset = next;
      lockedIndex = null;
      presetBtns.forEach(b => b.classList.toggle("active", b.dataset.preset === currentPreset));
      updateModeUI();
      renderStrings();
    });
  });

  modeBtn.addEventListener("click", () => {
    if (lockedIndex !== null) {
      lockedIndex = null;
      updateModeUI();
      renderStrings();
    }
  });

  // 基準音再生（超低音も聴き取れるよう倍音ブレンド）
  function playReferenceTone(freq) {
    try {
      if (!audioCtx) {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      }
      if (audioCtx.state === "suspended") {
        audioCtx.resume();
      }
      const now = audioCtx.currentTime;
      const gain = audioCtx.createGain();
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.14, now + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 1.1);
      gain.connect(audioCtx.destination);

      [1, 2, 3].forEach((mult, i) => {
        const osc = audioCtx.createOscillator();
        const subGain = audioCtx.createGain();
        osc.type = i === 0 ? "sine" : "triangle";
        osc.frequency.setValueAtTime(freq * mult, now);
        subGain.gain.value = i === 0 ? 1.0 : (i === 1 ? 0.5 : 0.25);
        osc.connect(subGain);
        subGain.connect(gain);
        osc.start(now);
        osc.stop(now + 1.15);
      });
    } catch (e) {}
  }

  // NSDF自己相関ピッチ検出
  function detectPitch(buf, sampleRate) {
    const size = buf.length;
    let rms = 0;
    for (let i = 0; i < size; i++) {
      rms += buf[i] * buf[i];
    }
    rms = Math.sqrt(rms / size);
    if (rms < 0.004) return -1;

    const minPeriod = Math.floor(sampleRate / 420);
    const maxPeriod = Math.min(Math.floor(sampleRate / 38), Math.floor(size / 2));

    const nsdf = new Float32Array(maxPeriod + 1);
    let bestPeriod = -1;

    for (let tau = minPeriod; tau <= maxPeriod; tau++) {
      let acf = 0;
      let divisor = 0;
      const limit = size - tau;
      for (let i = 0; i < limit; i++) {
        const a = buf[i];
        const b = buf[i + tau];
        acf += a * b;
        divisor += a * a + b * b;
      }
      const val = divisor > 0 ? (2 * acf) / divisor : 0;
      nsdf[tau] = val;
    }

    // 最初の十分なピークを採用（オクターブ飛び防止）
    let inPositive = false;
    let localMax = -1;
    let localTau = -1;
    let globalMax = 0;

    for (let tau = minPeriod; tau <= maxPeriod; tau++) {
      if (nsdf[tau] > globalMax) globalMax = nsdf[tau];
    }
    if (globalMax < 0.55) return -1;

    const threshold = globalMax * 0.85;
    for (let tau = minPeriod; tau <= maxPeriod; tau++) {
      const v = nsdf[tau];
      if (v > 0) {
        inPositive = true;
        if (v > localMax) {
          localMax = v;
          localTau = tau;
        }
      } else if (inPositive) {
        if (localMax >= threshold) {
          bestPeriod = localTau;
          break;
        }
        inPositive = false;
        localMax = -1;
      }
    }

    if (bestPeriod <= 0) return -1;

    // 放物線補間
    let refinedPeriod = bestPeriod;
    if (bestPeriod > minPeriod && bestPeriod < maxPeriod) {
      const y1 = nsdf[bestPeriod - 1];
      const y2 = nsdf[bestPeriod];
      const y3 = nsdf[bestPeriod + 1];
      const denom = 2 * (2 * y2 - y1 - y3);
      if (denom !== 0) {
        refinedPeriod += (y1 - y3) / denom;
      }
    }

    return sampleRate / refinedPeriod;
  }

  // 低音倍音補正（マイクが46Hz〜82Hzの基音をカットした場合に2倍音・3倍音から基音を復元）
  function resolveTargetAndCents(detectedFreq) {
    const list = PRESETS[currentPreset];
    const candidates = lockedIndex !== null ? [list[lockedIndex]] : list;

    let bestMatch = null;
    let minAbsCents = Infinity;

    for (const item of candidates) {
      for (const harmonic of [1, 2, 3]) {
        const expected = item.freq * harmonic;
        const cents = 1200 * Math.log2(detectedFreq / expected);
        const absCents = Math.abs(cents);
        if (absCents < minAbsCents) {
          minAbsCents = absCents;
          bestMatch = {
            target: item,
            effectiveFreq: detectedFreq / harmonic,
            cents: cents
          };
        }
      }
    }
    return bestMatch;
  }

  function updateLoop() {
    if (!isRunning) return;
    analyser.getFloatTimeDomainData(buffer);
    const freq = detectPitch(buffer, audioCtx.sampleRate);

    if (freq > 0) {
      const match = resolveTargetAndCents(freq);
      if (match && Math.abs(match.cents) <= 60) {
        const { target, effectiveFreq, cents } = match;
        const clamped = Math.max(-50, Math.min(50, cents));
        const percent = 50 + clamped; // 0%〜100%
        const inTune = Math.abs(cents) <= 3;

        noteDisplay.textContent = target.note;
        noteDisplay.classList.add("detecting");
        noteDisplay.classList.toggle("in-tune", inTune);

        const sign = cents > 0.5 ? "+" : "";
        subInfo.innerHTML = `${effectiveFreq.toFixed(1)} Hz &nbsp;|&nbsp; ${sign}${Math.round(cents)} ct`;

        meterDot.style.left = `${percent}%`;
        meterWrap.classList.toggle("in-tune", inTune);
      }
    } else {
      noteDisplay.classList.remove("detecting", "in-tune");
      meterWrap.classList.remove("in-tune");
    }

    rafId = requestAnimationFrame(updateLoop);
  }

  async function toggleTuner() {
    if (isRunning) {
      isRunning = false;
      if (rafId) cancelAnimationFrame(rafId);
      if (mediaStream) {
        mediaStream.getTracks().forEach(t => t.stop());
        mediaStream = null;
      }
      startBtn.textContent = "START";
      startBtn.classList.remove("running");
      noteDisplay.textContent = "—";
      noteDisplay.classList.remove("detecting", "in-tune");
      subInfo.innerHTML = "0.0 Hz &nbsp;|&nbsp; 0 ct";
      meterDot.style.left = "50%";
      meterWrap.classList.remove("in-tune");
      return;
    }

    errorMsg.style.display = "none";
    try {
      if (!audioCtx) {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      }
      if (audioCtx.state === "suspended") {
        await audioCtx.resume();
      }

      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false
        }
      });

      const source = audioCtx.createMediaStreamSource(mediaStream);
      const gainNode = audioCtx.createGain();
      gainNode.gain.value = 5.0; // 生音でも拾えるよう5倍ブースト

      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 8192;
      buffer = new Float32Array(analyser.fftSize);

      source.connect(gainNode);
      gainNode.connect(analyser);

      isRunning = true;
      startBtn.textContent = "STOP";
      startBtn.classList.add("running");
      updateLoop();
    } catch (err) {
      errorMsg.textContent = "マイクへのアクセスが許可されていません";
      errorMsg.style.display = "block";
    }
  }

  startBtn.addEventListener("click", toggleTuner);

  // 初期描画
  renderStrings();
  updateModeUI();
})();
```[cite: 1]

`index.html`、`style.css`、`script.js`、背景動画の `background.mp4` を同じフォルダに並べて配置すればそのまま動きます[cite: 1]。