/*** Analizza una clip mono e memorizza i parametri ottimali per il parlato ***/
function AnalizzaParlato(Numero) {
    const datiAudio = DatiAudioRegistrato[Numero], audioBuffer = datiAudio.buffer;
    const data = audioBuffer.getChannelData(0);
    const sampleRate = audioBuffer.sampleRate;
    const fftSize = 2048;
    const hopSize = 1024;

    if (data.length < fftSize) return null;

    // 1. Calcolo RMS per frame e identificazione soglia VAD
    const frames = [];
    let maxRms = 0;
    for (let i = 0; i + fftSize <= data.length; i += hopSize) {
        let sumSq = 0;
        for (let j = 0; j < fftSize; j++) {
        const s = data[i + j];
        sumSq += s * s;
        }
        const rms = Math.sqrt(sumSq / fftSize);
        if (rms > maxRms) maxRms = rms;
        frames.push({ offset: i, rms });
    }

    // Stima noise floor (15° percentile dei frame) per un VAD adattivo
    const sortedRms = frames.map(f => f.rms).sort((a, b) => a - b);
    const noiseFloor = sortedRms[Math.floor(sortedRms.length * 0.15)] || 0;
    const vadThreshold = Math.max(0.004, noiseFloor * 2.5, maxRms * 0.08);

    const activeFrames = frames.filter(f => f.rms > vadThreshold);
    if (activeFrames.length === 0) return null; // Clip silenziosa

    // 2. Stima F0 per Passa-Alto dinamico
    const medianF0 = estimateVoiceF0(data, activeFrames, sampleRate);
    // Taglio al 72% della fondamentale, limitato in un range sicuro [65 Hz, 125 Hz]
    const hpfFreq = medianF0
        ? Math.round(Math.max(65, Math.min(125, medianF0 * 0.72)))
        : 85;

    // 3. Spettro medio FFT sui soli frame parlati
    const avgSpectrum = new Float32Array(fftSize >> 1);
    const hann = createHannWindow(fftSize);
    const windowed = new Float32Array(fftSize);

    for (const frame of activeFrames) {
        const offset = frame.offset;
        for (let j = 0; j < fftSize; j++) {
        windowed[j] = data[offset + j] * hann[j];
        }
        const magnitudes = computeFFTMagnitude(windowed);
        for (let k = 0; k < avgSpectrum.length; k++) {
        avgSpectrum[k] += magnitudes[k];
        }
    }

    for (let k = 0; k < avgSpectrum.length; k++) {
        avgSpectrum[k] /= activeFrames.length;
    }

    // 4. Definizione bande EQ e curva target per doppiaggio
    const bands = [
        { freq: 120,   min: 90,   max: 170,   targetDb: +1.5, type: 'peaking',   Q: 1.0 },
        { freq: 250,   min: 170,  max: 380,   targetDb: -1.5, type: 'peaking',   Q: 1.2 },
        { freq: 500,   min: 380,  max: 800,   targetDb:  0.0, type: 'peaking',   Q: 1.0 },
        { freq: 1200,  min: 800,  max: 2000,  targetDb:  0.0, type: 'peaking',   Q: 1.0 },
        { freq: 3000,  min: 2000, max: 4800,  targetDb: +1.5, type: 'peaking',   Q: 1.1 },
        { freq: 6500,  min: 4800, max: 8500,  targetDb: -2.0, type: 'peaking',   Q: 1.4 },
        { freq: 10000, min: 8500, max: 16000, targetDb: -3.5, type: 'highshelf', Q: 0.7 }
    ];

    const binHz = sampleRate / fftSize;
    const bandDb = bands.map(b => {
        const startBin = Math.max(1, Math.floor(b.min / binHz));
        const endBin = Math.min(avgSpectrum.length - 1, Math.ceil(b.max / binHz));
        let sumSq = 0;
        for (let k = startBin; k <= endBin; k++) {
        sumSq += avgSpectrum[k] * avgSpectrum[k];
        }
        const rmsBand = Math.sqrt(sumSq / Math.max(1, endBin - startBin + 1));
        return 20 * Math.log10(rmsBand + 1e-9);
    });

    // Riferimento centrale (media tra 500Hz e 1200Hz)
    const refDb = (bandDb[2] + bandDb[3]) / 2;

    // Controllo sibilanti extra (rapporto 6.5kHz vs 3kHz)
    const sibilanceExcessDb = Math.max(0, (bandDb[5] - bandDb[4]) + 3.0);

    // 5. Analisi dinamica per compressore e makeup gain
    const avgSpeechRms = activeFrames.reduce((acc, f) => acc + f.rms, 0) / activeFrames.length;
    const avgSpeechDb = 20 * Math.log10(avgSpeechRms + 1e-9);
    const peakDb = 20 * Math.log10(maxRms + 1e-9);
    const noiseFloorDb = 20 * Math.log10(noiseFloor + 1e-9);
    const snrDb = avgSpeechDb - noiseFloorDb;
    const crestFactor = peakDb - avgSpeechDb;

    const eqSettings = bands.map((b, idx) => {
        const relativeDb = bandDb[idx] - refDb;
        let correction = (b.targetDb - relativeDb) * 0.6;

        // Se la voce è molto sibilante, attenuazione extra sui 6.5 kHz
        if (b.freq === 6500 && sibilanceExcessDb > 2.0) {
        correction -= Math.min(2.5, sibilanceExcessDb * 0.4);
        }

        // Clamping di sicurezza (evita di alzare troppo le alte se c'è fruscio)
        /* const maxBoost = b.freq >= 6000 ? 2.5 : 5.0; */
        // Protezione anti-fruscio nell'EQ:
        // Se l'SNR è basso (< 20 dB), riduciamo drasticamente il boost massimo sulle medio-alte/alte
        let maxBoost = b.freq >= 6000 ? 2.5 : 5.0;
        if (snrDb < 20 && b.freq >= 2500) {
            // Da 20dB SNR in giù, il boost massimo scende fino a 0dB (può solo attenuare, non alzare il fruscio)
            maxBoost = Math.max(0, maxBoost * ((snrDb - 10) / 10));
        }
        correction = Math.max(-5.5, Math.min(maxBoost, correction));

        return {
        freq: b.freq,
        type: b.type,
        Q: b.Q,
        gain: Number(correction.toFixed(2))
        };
    });

    // Soglia del compressore sicura: sempre almeno +10 dB sopra il rumore di fondo
    const safeCompThreshold = Math.max(-32, noiseFloorDb + 10, avgSpeechDb - 4);
    
    // Ratio dinamica: più alta se la voce ha forti sbalzi (crestFactor alto)
    const compRatio = crestFactor > 14 ? 4.0 : crestFactor > 10 ? 3.2 : 2.4;

    // Se c'è molto rumore, teniamo anche la ratio più dolce per non "pompare" il fondo
    const safeCompRatio = snrDb < 16 ? Math.min(compRatio, 2.2) : compRatio;

    // Calcolo soglia ottimale per il Noise Gate / Expander
    // Se la traccia è pulitissima (SNR > 34 dB) non serve nemmeno attivarlo
    const gateThreshold = (snrDb < 34 && noiseFloor > 0.0005)
        ? Math.min(avgSpeechRms * 0.5, Math.max(0.002, noiseFloor * 1.6))
        : 0;

    datiAudio.parametriAudioAnalizzato = {
        detectedF0: medianF0 ? Math.round(medianF0) : null,
        hpfFreq,
        eqSettings,
        compThreshold: safeCompThreshold, //Math.max(-35, Math.min(-10, avgSpeechDb - 4)),
        compRatio: safeCompRatio,
        avgSpeechDb,
        snrDb: Number(snrDb.toFixed(1)),
        gateThreshold
    };
}

/*** Costruisce la catena di elaborazione Web Audio (funziona sia in tempo reale che con OfflineAudioContext) ***
 * @param {BaseAudioContext} ctx
 * @param {Number} Numero - Numero del DatiAudioRegistrato considerato
 * @param {Object} [opz={}] - Oggetto contenente le opzioni
 * @param {Boolean} [opz.Intensita] - Intensità dell'ottimizzazione da 0.0 a 1.0 (default 1.0)
 * @param {Boolean} [opz.HighPassDinamico]
 * @param {Boolean} [opz.NoiseGate]
 * @param {Boolean} [opz.Equalizzatore]
 * @param {Boolean} [opz.CompressoreDinamico]
 * @param {Boolean} [opz.GuadagnoParlato]
 * @param {Boolean} [opz.Limiter] */
function CatenaOttimizzazioneAudio(ctx, Numero) {
    const datiAudio = DatiAudioRegistrato[Numero], NodoAudio = datiAudio.audio, parametriAudioAnalizzato = datiAudio.parametriAudioAnalizzato;
    
    if (!parametriAudioAnalizzato) {return NodoAudio;}

    const {
        Intensita = 1.0,
	    HighPassDinamico = true,
        NoiseGate = true,
        Equalizzatore = true,
        CompressoreDinamico = true,
        GuadagnoParlato = false,
        Limiter = true
    } = (datiAudio.opzioniOttimizzazioneAudio || {});


    let NodoCorrente = NodoAudio;
    const amt = Math.max(0, Math.min(1, Intensita));

    /* High-Pass Filter dinamico (rimuove rimbombi prima che entrino nel Gate) */
    if (HighPassDinamico) {
        const hpf = ctx.createBiquadFilter();
        hpf.type = 'highpass';
        hpf.frequency.value = parametriAudioAnalizzato.hpfFreq;
        hpf.Q.value = 0.707;
        NodoCorrente.connect(hpf);
        NodoCorrente = hpf;
    }

    /* Soft Noise Gate / Expander (attenua il rumore nelle pause PRIMA di EQ e Compressore) */
    if (NoiseGate && parametriAudioAnalizzato.gateThreshold > 0) {
        const gateThresh = parametriAudioAnalizzato.gateThreshold;
        // Con Intensita = 1.0 attenua le pause a 0.18 (~ -15 dB); con Intensita = 0.0 resta 1.0
        const minGain = 1.0 - (0.82 * amt);

        // Lookahead di 4ms sull'audio per far aprire il gate un attimo prima delle consonanti
        const lookahead = ctx.createDelay(0.02);
        lookahead.delayTime.value = 0.004;

        const gateGain = ctx.createGain();
        gateGain.gain.value = 0; // Valore base a 0: viene pilotato interamente dal sidechain

        NodoCorrente.connect(lookahead);
        lookahead.connect(gateGain);

        // Sidechain di rilevamento inviluppo
        const rectifier = ctx.createWaveShaper();
        rectifier.curve = CURVA_RETTIFICATORE;

        const envFollower = ctx.createBiquadFilter();
        envFollower.type = 'lowpass';
        envFollower.frequency.value = 25; // Smussa l'inviluppo (~6-10ms di attacco)
        envFollower.Q.value = 0.707;

        const envScale = ctx.createGain();
        envScale.gain.value = 0.5 / gateThresh; // Porta la soglia esattamente a 0.5 sulla curva

        const gateShaper = ctx.createWaveShaper();
        gateShaper.curve = creaCurvaEspansore(minGain);

        NodoCorrente.connect(rectifier);
        rectifier.connect(envFollower);
        envFollower.connect(envScale);
        envScale.connect(gateShaper);
        gateShaper.connect(gateGain.gain);

        NodoCorrente = gateGain;
    }

    /* Catena Auto-EQ (scalata per intensità) */
    if (Equalizzatore) {
        for (const band of parametriAudioAnalizzato.eqSettings) {
            const filter = ctx.createBiquadFilter();
            filter.type = band.type;
            filter.frequency.value = band.freq;
            filter.Q.value = band.Q;
            filter.gain.value = band.gain * amt;
            NodoCorrente.connect(filter);
            NodoCorrente = filter;
        }
    }

    /* Compressore dinamico */
    if (CompressoreDinamico) {
        const comp = ctx.createDynamicsCompressor();
        comp.threshold.value = parametriAudioAnalizzato.compThreshold;
        comp.knee.value = 6;
        // Con Intensità = 0 il ratio tende a 1 (nessuna compressione)
        comp.ratio.value = 1 + (parametriAudioAnalizzato.compRatio - 1) * amt;
        comp.attack.value = 0.008;
        comp.release.value = 0.12;
        NodoCorrente.connect(comp);
        NodoCorrente = comp;
    }

    /* Makeup Gain (target -16 dBFS RMS sul parlato) */
    if (GuadagnoParlato) {
        const targetDb = -16;
        const maxBoost = (parametriAudioAnalizzato.snrDb && parametriAudioAnalizzato.snrDb < 18) ? 8 : 18;
        const rawMakeupDb = Math.max(-6, Math.min(maxBoost, targetDb - parametriAudioAnalizzato.avgSpeechDb));
        const makeupDb = rawMakeupDb * amt;
        const makeup = ctx.createGain();
        makeup.gain.value = Math.pow(10, makeupDb / 20);
        NodoCorrente.connect(makeup);
        NodoCorrente = makeup;
    }

    /* 5. Safety Limiter (-1 dBFS) */
    if (Limiter) {
        const limiter = ctx.createDynamicsCompressor();
        limiter.threshold.value = -1.0;
        limiter.knee.value = 0;
        limiter.ratio.value = 20;
        limiter.attack.value = 0.001;
        limiter.release.value = 0.05;
        NodoCorrente.connect(limiter);
        NodoCorrente = limiter;
    }

    return NodoCorrente;
}


/*** FUNZIONI DI SUPPORTO ***/
// Curva per raddrizzare il segnale (|x|) - si può calcolare una volta sola
const CURVA_RETTIFICATORE = (() => {
    const samples = 1025;
    const curve = new Float32Array(samples);
    for (let i = 0; i < samples; i++) {
        const x = (2 * i) / (samples - 1) - 1;
        curve[i] = Math.abs(x);
    }
    return curve;
})();

// Curva morbida per l'espansore (attenua sotto soglia, lascia passare a 1.0 sopra soglia)
function creaCurvaEspansore(minGain, samples = 2049) {
    const curve = new Float32Array(samples);
    const lowKnee = 0.28;  // Rumore di fondo -> minGain
    const highKnee = 0.55; // Parlato sopra soglia -> 1.0
    for (let i = 0; i < samples; i++) {
        const x = (2 * i) / (samples - 1) - 1;
        if (x <= lowKnee) {
            curve[i] = minGain;
        } else if (x >= highKnee) {
            curve[i] = 1.0;
        } else {
            const t = (x - lowKnee) / (highKnee - lowKnee);
            const smooth = t * t * (3 - 2 * t); // Smoothstep senza scatti
            curve[i] = minGain + (1.0 - minGain) * smooth;
        }
    }
    return curve;
}

/**
 * Crea una finestra di Hann per ridurre lo spectral leakage prima della FFT.
 */
function createHannWindow(size) {
  const win = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (size - 1)));
  }
  return win;
}

/**
 * Calcola lo spettro delle magnitudo tramite FFT Cooley-Tukey Radix-2 in-place.
 * @param {Float32Array} input - Segnale reale già finestrato (lunghezza potenza di 2, es. 2048).
 * @returns {Float32Array} Magnitudo normalizzate per i primi N/2 bin.
 */
function computeFFTMagnitude(input) {
  const N = input.length;
  const real = new Float32Array(input); // copia dell'input
  const imag = new Float32Array(N);     // parte immaginaria a 0

  // 1. Bit-reversal permutation
  let j = 0;
  for (let i = 0; i < N; i++) {
    if (i < j) {
      let tmp = real[i]; real[i] = real[j]; real[j] = tmp;
      tmp = imag[i]; imag[i] = imag[j]; imag[j] = tmp;
    }
    let m = N >> 1;
    while (m >= 1 && j >= m) {
      j -= m;
      m >>= 1;
    }
    j += m;
  }

  // 2. Butterfly stages (Cooley-Tukey)
  for (let size = 2; size <= N; size <<= 1) {
    const halfSize = size >> 1;
    const angle = (-2 * Math.PI) / size;
    const wStepRe = Math.cos(angle);
    const wStepIm = Math.sin(angle);

    for (let start = 0; start < N; start += size) {
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < halfSize; k++) {
        const evenIdx = start + k;
        const oddIdx = evenIdx + halfSize;

        const tRe = wRe * real[oddIdx] - wIm * imag[oddIdx];
        const tIm = wRe * imag[oddIdx] + wIm * real[oddIdx];

        real[oddIdx] = real[evenIdx] - tRe;
        imag[oddIdx] = imag[evenIdx] - tIm;
        real[evenIdx] += tRe;
        imag[evenIdx] += tIm;

        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }

  // 3. Calcolo magnitudo (solo metà spettro positivo)
  const halfN = N >> 1;
  const magnitudes = new Float32Array(halfN);
  const norm = halfN; // normalizza un'onda sinusoidale a 1.0
  for (let k = 0; k < halfN; k++) {
    magnitudes[k] = Math.sqrt(real[k] * real[k] + imag[k] * imag[k]) / norm;
  }

  return magnitudes;
}

/**
 * Stima la frequenza fondamentale (F0) di un singolo blocco audio usando l'algoritmo YIN.
 * @param {Float32Array} data - Buffer audio completo.
 * @param {number} offset - Indice di inizio del blocco.
 * @param {number} sampleRate - Frequenza di campionamento.
 * @returns {number|null} F0 in Hz oppure null se il frame non è tonale/vocale.
 */
function estimateFrameF0YIN(data, offset, sampleRate) {
  // Finestra di integrazione ~20ms (sufficiente fino a ~65Hz)
  const minFreq = 65;
  const maxFreq = 420;
  const minLag = Math.floor(sampleRate / maxFreq);
  const maxLag = Math.ceil(sampleRate / minFreq);
  const integrationWindow = Math.floor(sampleRate * 0.02);

  // Verifica che ci siano abbastanza campioni nel buffer
  if (offset + integrationWindow + maxLag >= data.length) {
    return null;
  }

  const yinBuffer = new Float32Array(maxLag + 1);

  // 1. Funzione differenza
  for (let tau = 1; tau <= maxLag; tau++) {
    let sum = 0;
    for (let j = 0; j < integrationWindow; j++) {
      const diff = data[offset + j] - data[offset + j + tau];
      sum += diff * diff;
    }
    yinBuffer[tau] = sum;
  }

  // 2. Cumulative Mean Normalized Difference Function (CMNDF)
  yinBuffer[0] = 1;
  let runningSum = 0;
  for (let tau = 1; tau <= maxLag; tau++) {
    runningSum += yinBuffer[tau];
    yinBuffer[tau] = runningSum > 0 ? (yinBuffer[tau] * tau) / runningSum : 1;
  }

  // 3. Ricerca del primo minimo locale sotto la soglia (0.15)
  const threshold = 0.15;
  let tauEstimate = -1;
  for (let tau = minLag; tau <= maxLag; tau++) {
    if (yinBuffer[tau] < threshold) {
      while (tau + 1 <= maxLag && yinBuffer[tau + 1] < yinBuffer[tau]) {
        tau++;
      }
      tauEstimate = tau;
      break;
    }
  }

  if (tauEstimate === -1) return null;

  // 4. Interpolazione parabolica per precisione sub-campione
  let betterTau = tauEstimate;
  if (tauEstimate > 1 && tauEstimate < maxLag) {
    const s0 = yinBuffer[tauEstimate - 1];
    const s1 = yinBuffer[tauEstimate];
    const s2 = yinBuffer[tauEstimate + 1];
    const denom = 2 * (2 * s1 - s2 - s0);
    if (Math.abs(denom) > 1e-9) {
      betterTau += (s2 - s0) / denom;
    }
  }

  const f0 = sampleRate / betterTau;
  return (f0 >= minFreq && f0 <= maxFreq) ? f0 : null;
}

/**
 * Calcola la F0 tipica (mediana) campionando fino a 30 frame parlati.
 */
function estimateVoiceF0(data, activeFrames, sampleRate) {
  const maxSamples = 30;
  const step = Math.max(1, Math.floor(activeFrames.length / maxSamples));
  const f0List = [];

  for (let i = 0; i < activeFrames.length; i += step) {
    const f0 = estimateFrameF0YIN(data, activeFrames[i].offset, sampleRate);
    if (f0 !== null) {
      f0List.push(f0);
    }
  }

  if (f0List.length === 0) return null;

  f0List.sort((a, b) => a - b);
  return f0List[Math.floor(f0List.length / 2)];
}
/*****************************/