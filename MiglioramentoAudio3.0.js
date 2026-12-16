/*****************************************************************************
 *  WE DUB - Ottimizzazione automatica del parlato
 *
 *  Flusso d'uso:
 *    1. AnalizzaParlato(Numero)                  -> memorizza i parametri nella clip
 *    2. await PreparaOttimizzazioneAudio(ctx)    -> una volta per ogni AudioContext / OfflineAudioContext
 *    3. CatenaOttimizzazioneAudio(ctx, Numero)   -> costruisce la catena, ritorna l'ultimo nodo
 *    4. All'avvio della clip usare CompensaLatenzaOttimizzazione(...) (vedi sotto)
 *
 *  Catena:  Denoise spettrale + Gate (AudioWorklet) -> HPF -> EQ -> Compressore -> Makeup -> Limiter
 *****************************************************************************/

const OTT_FFT = 1024;                 // dimensione FFT del denoiser (potenza di 2)
const OTT_HOP = OTT_FFT / 4;          // 75% di overlap
const OTT_CTX_PRONTI = new WeakSet(); // contesti in cui il worklet è stato registrato

/*** Analizza una clip mono e memorizza i parametri ottimali per il parlato ***/
function AnalizzaParlato(Numero) {
    const datiAudio = DatiAudioRegistrato[Numero], audioBuffer = datiAudio.buffer;
    const data = audioBuffer.getChannelData(0);
    const sampleRate = audioBuffer.sampleRate;
    const nyquist = sampleRate / 2;
    const fftSize = 2048;
    const hopSize = 1024;

    if (data.length < fftSize) return;

    // 1. RMS per frame, picco reale e clipping
    const frames = [];
    for (let i = 0; i + fftSize <= data.length; i += hopSize) {
        let sumSq = 0, pk = 0;
        for (let j = 0; j < fftSize; j++) {
            const s = data[i + j];
            sumSq += s * s;
            const a = s < 0 ? -s : s;
            if (a > pk) pk = a;
        }
        frames.push({ offset: i, rms: Math.sqrt(sumSq / fftSize), peak: pk });
    }
    let maxPeak = 0, clippedSamples = 0;
    for (let i = 0; i < data.length; i++) {
        const a = Math.abs(data[i]);
        if (a > maxPeak) maxPeak = a;
        if (a >= 0.99) clippedSamples++;
    }

    // Percentili dell'RMS: il 10° stima il rumore, il 95° (non il massimo!) evita che un colpo o un click alzi la soglia
    const sortedRms = frames.map(f => f.rms).sort((a, b) => a - b);
    const pct = p => sortedRms[Math.min(sortedRms.length - 1, Math.floor(sortedRms.length * p))] || 0;
    const noiseFloor = pct(0.10);
    const rmsP95 = pct(0.95);
    const vadThreshold = Math.max(0.004, noiseFloor * 2.5, rmsP95 * 0.08);

    const activeFrames = frames.filter(f => f.rms > vadThreshold);
    if (activeFrames.length === 0) return; // Clip silenziosa

    // 2. Frame di solo rumore: servono PAUSE VERE (>= 3 frame consecutivi, circa 85 ms),
    //    altrimenti nelle clip senza pause si scambierebbe il parlato debole per rumore.
    const sogliaRumore = Math.min(vadThreshold, Math.max(noiseFloor * 1.8, 1e-5));
    const frameRumoreTutti = [], frameRumorePause = [];
    for (let i = 0; i < frames.length;) {
        if (frames[i].rms > sogliaRumore) { i++; continue; }
        let j = i;
        while (j < frames.length && frames[j].rms <= sogliaRumore) j++;
        const tratto = frames.slice(i, j);
        frameRumoreTutti.push(...tratto);
        if (tratto.length >= 3) frameRumorePause.push(...tratto);
        i = j;
    }
    const pauseTrovate = frameRumorePause.length >= 6;
    const frameRumore = pauseTrovate ? frameRumorePause : frameRumoreTutti;

    const rmsEnergetico = arr => Math.sqrt(arr.reduce((acc, f) => acc + f.rms * f.rms, 0) / Math.max(1, arr.length));
    const avgSpeechRms = rmsEnergetico(activeFrames);
    const noiseRms = rmsEnergetico(frameRumore);
    const avgSpeechDb = 20 * Math.log10(avgSpeechRms + 1e-9);
    const noiseFloorDb = 20 * Math.log10(noiseRms + 1e-9);
    const peakDb = 20 * Math.log10(maxPeak + 1e-9);   // picco VERO di campione
    let snrDb = avgSpeechDb - noiseFloorDb;
    // Senza pause il rumore non è misurabile: si resta prudenti
    if (!pauseTrovate) snrDb = Math.min(snrDb, 22);
    const crestFactor = peakDb - avgSpeechDb;
    const rumoreAffidabile = pauseTrovate && snrDb >= 3 && noiseRms > 1e-4;

    // 3. Stima F0 per Passa-Alto dinamico
    const medianF0 = estimateVoiceF0(data, activeFrames, sampleRate);
    // Taglio al 72% della fondamentale, limitato in un range sicuro [65 Hz, 125 Hz]
    const hpfFreq = medianF0
        ? Math.round(Math.max(65, Math.min(125, medianF0 * 0.72)))
        : 85;

    // 4. Spettri medi di potenza: parlato e rumore (stessa finestra e stessa FFT, quindi sottraibili)
    const hann = createHannWindow(fftSize);
    const potParlato = SpettroPotenzaMedio(data, activeFrames.map(f => f.offset), fftSize, hann);
    const potRumore = rumoreAffidabile
        ? SpettroPotenzaMedio(data, frameRumorePause.map(f => f.offset), fftSize, hann)
        : null;

    // Profilo di rumore per il denoiser (stessa FFT e stessa finestra usate nel worklet)
    let noiseProfile = null;
    if (rumoreAffidabile) {
        const offsets = [];
        for (const f of frameRumorePause) offsets.push(f.offset, f.offset + fftSize - OTT_FFT);
        noiseProfile = Float32Array.from(SpettroPotenzaMedio(data, offsets, OTT_FFT, wdSqrtHann(OTT_FFT)));
    }

    // 5. Definizione bande EQ e curva target per doppiaggio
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
    // Livello per banda sul parlato "ripulito": potenza del rumore sottratta (con un minimo del 3%)
    const bandDb = bands.map(b => {
        const maxHz = Math.min(b.max, nyquist * 0.98);   // mai oltre Nyquist
        if (b.min >= maxHz) return null;
        const startBin = Math.max(1, Math.floor(b.min / binHz));
        const endBin = Math.min(potParlato.length - 2, Math.ceil(maxHz / binHz));
        if (endBin < startBin) return null;
        let sum = 0;
        for (let k = startBin; k <= endBin; k++) {
            const ps = potParlato[k], pn = potRumore ? potRumore[k] : 0;
            sum += Math.max(ps - pn, ps * 0.03);
        }
        return 10 * Math.log10(sum / (endBin - startBin + 1) + 1e-20);
    });

    // Riferimento centrale (media tra 500Hz e 1200Hz)
    const refDb = ((bandDb[2] ?? 0) + (bandDb[3] ?? 0)) / 2;

    // Controllo sibilanti extra (rapporto 6.5kHz vs 3kHz)
    const sibilanceExcessDb = (bandDb[5] !== null && bandDb[4] !== null)
        ? Math.max(0, (bandDb[5] - bandDb[4]) + 3.0) : 0;

    const eqSettings = bands.map((b, idx) => {
        if (bandDb[idx] === null) return { freq: b.freq, type: b.type, Q: b.Q, gain: 0 };

        const relativeDb = bandDb[idx] - refDb;
        let correction = (b.targetDb - relativeDb) * 0.6;

        // Se la voce è molto sibilante, attenuazione extra sui 6.5 kHz
        if (b.freq === 6500 && sibilanceExcessDb > 2.0) {
            correction -= Math.min(2.5, sibilanceExcessDb * 0.4);
        }

        // Protezione anti-fruscio: con SNR basso (< 20 dB) il boost massimo su medio-alte/alte scende fino a 0 dB
        let maxBoost = b.freq >= 6000 ? 2.5 : 5.0;
        if (snrDb < 20 && b.freq >= 2500) {
            maxBoost = Math.max(0, maxBoost * ((snrDb - 10) / 10));
        }
        correction = Math.max(-5.5, Math.min(maxBoost, correction));

        return { freq: b.freq, type: b.type, Q: b.Q, gain: Number(correction.toFixed(2)) };
    });

    // 6. Dinamica
    // Soglia: almeno +10 dB sopra il rumore, +15 dB se l'SNR è basso (il compressore non deve "tirare su" il fondo)
    let compThreshold = Math.max(-32, noiseFloorDb + 10, avgSpeechDb - 4);
    if (snrDb < 20) compThreshold = Math.max(compThreshold, noiseFloorDb + 15);

    // Ratio dinamica: il crest factor ora è picco VERO - RMS, quindi le soglie sono ~6 dB più alte di prima
    const compRatio = crestFactor > 20 ? 4.0 : crestFactor > 16 ? 3.2 : 2.4;
    const safeCompRatio = snrDb < 16 ? Math.min(compRatio, 2.2) : compRatio;

    // Release più lento con SNR basso (0.12 s con SNR >= 30 dB, fino a 0.35 s): il fondo non "respira"
    const compRelease = Math.max(0.12, Math.min(0.35, 0.12 + (30 - snrDb) * 0.012));

    // Gate: soglia di APERTURA (RMS lineare). La chiusura è 3 dB sotto (isteresi) e la gestisce il worklet.
    // L'attenuazione massima cresce al calare dell'SNR (da -6 a -25 dB). Con traccia pulitissima (SNR > 34 dB) è spento.
    let gateThreshold = 0, gateMinGainDb = 0;
    if (snrDb < 34 && noiseRms > 0.0005) {
        gateThreshold = Math.min(avgSpeechRms * 0.35, Math.max(0.002, noiseRms * 2.2));
        gateMinGainDb = -Math.min(25, Math.max(6, 34 - snrDb));
    }

    datiAudio.parametriAudioAnalizzato = {
        detectedF0: medianF0 ? Math.round(medianF0) : null,
        hpfFreq,
        eqSettings,
        compThreshold,
        compRatio: safeCompRatio,
        compRelease,
        avgSpeechDb,
        // per stimare il livello dopo la compressione (il compressore dei browser rileva sul picco, non sull'RMS)
        livelliParlatoDb: Float32Array.from(activeFrames, f => 20 * Math.log10(f.rms + 1e-9)),
        picchiParlatoDb: Float32Array.from(activeFrames, f => 20 * Math.log10(f.peak + 1e-9)),
        peakDb,
        snrDb: Number(snrDb.toFixed(1)),
        gateThreshold,
        gateMinGainDb,
        noiseProfile,                 // null se il rumore non è misurabile in modo affidabile
        sampleRateAnalisi: sampleRate,
        clippingPercent: Number((100 * clippedSamples / data.length).toFixed(3)) // > 0.01 = segnalare all'utente
    };
    return datiAudio.parametriAudioAnalizzato;
}

/*** Registra il worklet di denoise+gate nel contesto. Da chiamare (await) una volta per ogni contesto,
 *   PRIMA di CatenaOttimizzazioneAudio. Ritorna false se non disponibile: in tal caso la catena
 *   usa il vecchio gate a WaveShaper e niente denoise. ***/
async function PreparaOttimizzazioneAudio(ctx) {
    if (OTT_CTX_PRONTI.has(ctx)) return true;
    if (!ctx.audioWorklet || typeof AudioWorkletNode === 'undefined') return false;
    try {
        const sorgente = [fftInPlace, wdSqrtHann].map(f => f.toString()).join('\n') + '\n(' + WDWorkletOttimizzatore.toString() + ')();';
        const url = URL.createObjectURL(new Blob([sorgente], { type: 'application/javascript' }));
        try { await ctx.audioWorklet.addModule(url); }
        finally { URL.revokeObjectURL(url); }
        OTT_CTX_PRONTI.add(ctx);
        return true;
    } catch (err) {
        console.warn('AudioWorklet per ottimizzazione audio non disponibile:', err);
        return false;
    }
}

/*** Costruisce la catena di elaborazione Web Audio (funziona sia in tempo reale che con OfflineAudioContext) ***
 * La catena introduce una latenza fissa (denoise/gate + lookahead dei compressori), memorizzata in
 * datiAudio.latenzaOttimizzazione, in secondi: vedi CompensaLatenzaOttimizzazione.
 * @param {BaseAudioContext} ctx
 * @param {Number} Numero - Numero del DatiAudioRegistrato considerato
 * Opzioni in datiAudio.opzioniOttimizzazioneAudio:
 * @param {Number}  [Intensita] - da 0.0 a 1.0 (default 1.0)
 * @param {Boolean} [Denoise] - riduzione del rumore spettrale (default true)
 * @param {Boolean} [HighPassDinamico]
 * @param {Boolean} [NoiseGate]
 * @param {Boolean} [Equalizzatore]
 * @param {Boolean} [CompressoreDinamico]
 * @param {Boolean} [CompensaMakeupCompressore] - annulla il makeup automatico del DynamicsCompressorNode (default true)
 * @param {Boolean} [GuadagnoParlato]
 * @param {Boolean} [Limiter] */
function CatenaOttimizzazioneAudio(ctx, Numero) {
    const datiAudio = DatiAudioRegistrato[Numero], NodoAudio = datiAudio.audio, parametriAudioAnalizzato = datiAudio.parametriAudioAnalizzato;

    datiAudio.latenzaOttimizzazione = 0;
    if (!parametriAudioAnalizzato) { return NodoAudio; }
    const P = parametriAudioAnalizzato;

    const {
        Intensita = 1.0,
        Denoise = true,
        HighPassDinamico = true,
        NoiseGate = true,
        Equalizzatore = true,
        CompressoreDinamico = true,
        CompensaMakeupCompressore = true,
        GuadagnoParlato = false,
        Limiter = true
    } = (datiAudio.opzioniOttimizzazioneAudio || {});

    let NodoCorrente = NodoAudio;
    const amt = Math.max(0, Math.min(1, Intensita));
    const workletPronto = OTT_CTX_PRONTI.has(ctx);

    /* Denoise spettrale + Gate (AudioWorklet). Va PRIMA di tutto: il rumore va tolto prima che EQ, compressore e makeup lo amplifichino. */
    const riduzioneMaxDb = 4 + 14 * amt; // 4 dB con intensità 0 -> 18 dB con intensità 1
    const denoiseAttivo = Denoise && workletPronto && amt > 0 && !!P.noiseProfile;
    const gateAttivo = NoiseGate && P.gateThreshold > 0 && amt > 0;

    if (workletPronto && (denoiseAttivo || gateAttivo)) {
        const sr = ctx.sampleRate;
        const nodo = new AudioWorkletNode(ctx, 'wd-ottimizzatore', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [1],
            channelCount: 1,
            channelCountMode: 'explicit',
            processorOptions: {
                fft: OTT_FFT,
                hop: OTT_HOP,
                noiseProfile: denoiseAttivo ? RicampionaProfiloRumore(P.noiseProfile, P.sampleRateAnalisi, sr) : null,
                alpha: 1 + 0.8 * amt,                         // sovrastima del rumore
                riduzioneMaxDb,
                gate: gateAttivo ? {
                    apertura: P.gateThreshold,
                    chiusura: P.gateThreshold * 0.7,          // isteresi di circa 3 dB
                    minGain: Math.pow(10, ((P.gateMinGainDb ?? -15) * amt) / 20),
                    holdSec: 0.07,
                    attaccoSec: 0.003,
                    rilascioSec: 0.08,
                    lookaheadSec: 0.008
                } : null
            }
        });
        NodoCorrente.connect(nodo);
        NodoCorrente = nodo;
        datiAudio.latenzaOttimizzazione = (OTT_FFT - 1) / sr;
    } else if (gateAttivo) {
        // Fallback senza AudioWorklet: vecchio gate a WaveShaper (niente denoise)
        NodoCorrente = CreaGateWaveShaper(ctx, NodoCorrente, P.gateThreshold * 0.75, Math.pow(10, ((P.gateMinGainDb ?? -15) * amt) / 20));
    }

    /* High-Pass Filter dinamico (rimuove rimbombi) */
    if (HighPassDinamico) {
        const hpf = ctx.createBiquadFilter();
        hpf.type = 'highpass';
        hpf.frequency.value = P.hpfFreq;
        hpf.Q.value = 0.707;
        NodoCorrente.connect(hpf);
        NodoCorrente = hpf;
    }

    /* Catena Auto-EQ (scalata per intensità) */
    if (Equalizzatore) {
        for (const band of P.eqSettings) {
            const filter = ctx.createBiquadFilter();
            filter.type = band.type;
            filter.frequency.value = band.freq;
            filter.Q.value = band.Q;
            filter.gain.value = band.gain * amt;
            NodoCorrente.connect(filter);
            NodoCorrente = filter;
        }
    }

    /* Compressore dinamico.
       ATTENZIONE: il DynamicsCompressorNode applica un makeup gain AUTOMATICO (da +5 a +11 dB con queste soglie)
       a tutto il segnale, compreso il rumore sotto soglia. Qui viene annullato, così il livello è prevedibile
       e il rumore non viene alzato: l'unico guadagno è quello esplicito del blocco "Makeup". */
    const compKnee = 6;
    let compRatioUsato = 1;
    if (CompressoreDinamico) {
        const comp = ctx.createDynamicsCompressor();
        compRatioUsato = 1 + (P.compRatio - 1) * amt;     // Con Intensità = 0 il ratio tende a 1
        comp.threshold.value = P.compThreshold;
        comp.knee.value = compKnee;
        comp.ratio.value = compRatioUsato;
        comp.attack.value = 0.008;
        comp.release.value = P.compRelease ?? 0.12;
        NodoCorrente.connect(comp);
        NodoCorrente = comp;
        if (CompensaMakeupCompressore) {
            const auto = ctx.createGain();
            auto.gain.value = Math.pow(10, -GuadagnoAutomaticoCompressoreDb(P.compThreshold, compKnee, compRatioUsato) / 20);
            NodoCorrente.connect(auto);
            NodoCorrente = auto;
        }
    }

    /* Makeup Gain (target -16 dBFS RMS sul parlato) */
    if (GuadagnoParlato) {
        const targetDb = -16;
        // Livello del parlato DOPO il compressore: curva statica applicata ai livelli di tutti i frame parlati
        // (non alla sola media: la compressione agisce soprattutto sui frame più forti, che dominano l'RMS)
        let parlatoDopoCompDb = P.avgSpeechDb;
        if (CompressoreDinamico && P.picchiParlatoDb) {
            parlatoDopoCompDb = LivelloMedioDopoCompressoreDb(P.livelliParlatoDb, P.picchiParlatoDb, P.compThreshold, compKnee, compRatioUsato)
                + (CompensaMakeupCompressore ? 0 : GuadagnoAutomaticoCompressoreDb(P.compThreshold, compKnee, compRatioUsato));
        }
        // Il margine di guadagno dipende in modo continuo dall'SNR; il denoise lo "regala" in parte
        const snrEff = P.snrDb + (denoiseAttivo ? riduzioneMaxDb * 0.6 : 0);
        const maxBoost = Math.max(0, Math.min(18, (snrEff - 10) * 0.9));
        const rawMakeupDb = Math.max(-6, Math.min(maxBoost, targetDb - parlatoDopoCompDb));
        const makeupDb = rawMakeupDb * amt;
        const makeup = ctx.createGain();
        makeup.gain.value = Math.pow(10, makeupDb / 20);
        NodoCorrente.connect(makeup);
        NodoCorrente = makeup;
    }

    /* Safety Limiter (-1 dBFS) + soft-clip di sicurezza *
       (il DynamicsCompressor non è un vero brickwall: nei test i picchi arrivavano a 1.07 anche con soglia a -1 dB) */
    if (Limiter) {
        const limiter = ctx.createDynamicsCompressor();
        limiter.threshold.value = -1.0;
        limiter.knee.value = 0;
        limiter.ratio.value = 20;
        limiter.attack.value = 0.001;
        limiter.release.value = 0.05;
        NodoCorrente.connect(limiter);
        NodoCorrente = limiter;
        if (CompensaMakeupCompressore) {
            const auto = ctx.createGain();
            auto.gain.value = Math.pow(10, -GuadagnoAutomaticoCompressoreDb(-1, 0, 20) / 20);
            NodoCorrente.connect(auto);
            NodoCorrente = auto;
        }
        const softClip = ctx.createWaveShaper();
        softClip.curve = CURVA_SOFTCLIP;
        softClip.oversample = '2x';
        NodoCorrente.connect(softClip);
        NodoCorrente = softClip;
    }

    // Latenza totale della catena: worklet + pre-ritardo (lookahead) di 6 ms di ogni DynamicsCompressorNode
    datiAudio.latenzaOttimizzazione = (datiAudio.latenzaOttimizzazione || 0)
        + (CompressoreDinamico ? Math.round(0.006 * ctx.sampleRate) / ctx.sampleRate : 0)
        + (Limiter ? Math.round(0.006 * ctx.sampleRate) / ctx.sampleRate : 0);

    return NodoCorrente;
}

/*** La catena ritarda il segnale di datiAudio.latenzaOttimizzazione secondi (worklet circa 21 ms + 6 ms per ogni compressore/limiter attivo, a 48 kHz).
 *   Per restare in sync con il filmato, anticipa l'avvio della sorgente di quel tempo.
 *   Se l'istante anticipato è già passato, parte subito e salta l'inizio della clip.
 *   Uso:  const a = CompensaLatenzaOttimizzazione(ctx, Numero, when, offset);
 *         source.start(a.when, a.offset);
 * @returns {{when:number, offset:number}} */
function CompensaLatenzaOttimizzazione(ctx, Numero, when, offset = 0) {
    const lat = DatiAudioRegistrato[Numero].latenzaOttimizzazione || 0;
    when -= lat;
    if (when < ctx.currentTime) {
        offset += ctx.currentTime - when;
        when = ctx.currentTime;
    }
    return { when, offset };
}

/*** Vecchio gate a WaveShaper (fallback se gli AudioWorklet non sono disponibili) ***/
function CreaGateWaveShaper(ctx, NodoIngresso, gateThresh, minGain) {
    // Lookahead di 4ms sull'audio per far aprire il gate un attimo prima delle consonanti
    const lookahead = ctx.createDelay(0.02);
    lookahead.delayTime.value = 0.004;

    const gateGain = ctx.createGain();
    gateGain.gain.value = 0; // pilotato interamente dal sidechain

    NodoIngresso.connect(lookahead);
    lookahead.connect(gateGain);

    const rectifier = ctx.createWaveShaper();
    rectifier.curve = CURVA_RETTIFICATORE;

    const envFollower = ctx.createBiquadFilter();
    envFollower.type = 'lowpass';
    envFollower.frequency.value = 25;
    envFollower.Q.value = 0.707;

    const envScale = ctx.createGain();
    envScale.gain.value = 0.5 / gateThresh;

    const gateShaper = ctx.createWaveShaper();
    gateShaper.curve = creaCurvaEspansore(minGain);

    NodoIngresso.connect(rectifier);
    rectifier.connect(envFollower);
    envFollower.connect(envScale);
    envScale.connect(gateShaper);
    gateShaper.connect(gateGain.gain);

    return gateGain;
}

/*** WORKLET: denoise a Wiener "decision-directed" (niente musical noise) + gate con isteresi, hold e lookahead.
 *   Questa funzione NON gira nel thread principale: viene serializzata con toString() ed eseguita
 *   nel thread audio, insieme a fftInPlace e wdSqrtHann. Non può usare variabili esterne. ***/
function WDWorkletOttimizzatore() {
    class WDOttimizzatore extends AudioWorkletProcessor {
        constructor(opzioni) {
            super();
            const o = opzioni.processorOptions || {};
            const N = this.N = o.fft, H = this.H = o.hop;
            this.D = N - 1;                         // latenza in campioni
            this.win = wdSqrtHann(N);
            this.re = new Float64Array(N);
            this.im = new Float64Array(N);
            this.acc = new Float64Array(N);
            this.inRing = new Float32Array(N);
            this.S = 2 * N;                          // lunghezza dei ring di uscita/guadagno (potenza di 2)
            this.outRing = new Float32Array(this.S);
            this.gainRing = new Float32Array(this.S).fill(1);
            this.n = 0;                              // indice temporale del campione corrente
            this.hopCnt = 0;
            this.zeroRun = 0;                        // campioni consecutivi di silenzio digitale (per non sprecare CPU a catena inattiva)
            this.resetFatto = false;

            // Denoise
            this.noise = null;
            if (o.noiseProfile) {
                const half = (N >> 1) + 1, alpha = o.alpha || 1.5;
                this.noise = new Float64Array(half);
                for (let k = 0; k < half; k++) this.noise[k] = Math.max(o.noiseProfile[k] * alpha, 1e-12);
                this.cleanPrev = new Float64Array(half);
                this.gMin = Math.pow(10, -(o.riduzioneMaxDb || 12) / 20);
                this.ddA = 0.96;                     // peso della stima del frame precedente
            }

            // Gate
            this.gate = null;
            const g = o.gate;
            if (g) {
                const sr = sampleRate;               // globale dell'AudioWorkletGlobalScope
                this.gate = {
                    apertura: g.apertura, chiusura: g.chiusura, minGain: g.minGain,
                    holdN: Math.round(g.holdSec * sr),
                    aAtt: Math.exp(-1 / (0.004 * sr)),   // inviluppo RMS (potenza): attacco 4 ms
                    aRel: Math.exp(-1 / (0.008 * sr)),   // rilascio 8 ms: quasi simmetrico, non insegue i picchi del rumore
                    gUp: 1 - Math.exp(-1 / (g.attaccoSec * sr)),
                    gDown: 1 - Math.exp(-1 / (g.rilascioSec * sr)),
                    look: Math.min(Math.round(g.lookaheadSec * sr), this.D),
                    env2: 0, aperto: false, holdCnt: 0, gain: g.minGain
                };
            }
        }

        elaboraFrame(t) {
            // Ingresso a zero da almeno 2N campioni: la coda è già uscita, nulla da elaborare
            if (this.zeroRun >= 2 * this.N) {
                if (this.cleanPrev && !this.resetFatto) { this.cleanPrev.fill(0); this.resetFatto = true; }
                return;
            }
            const N = this.N, H = this.H, half = N >> 1, re = this.re, im = this.im, win = this.win;
            const mask = N - 1, inRing = this.inRing, base = (t + 1) & mask; // base = campione più vecchio
            for (let i = 0; i < N; i++) { re[i] = inRing[(base + i) & mask] * win[i]; im[i] = 0; }
            fftInPlace(re, im, false);

            if (this.noise) {
                const pn = this.noise, cp = this.cleanPrev, a = this.ddA, gMin = this.gMin;
                for (let k = 0; k <= half; k++) {
                    const P = re[k] * re[k] + im[k] * im[k];
                    const gamma = P / pn[k];                                   // SNR a posteriori
                    const xi = a * cp[k] / pn[k] + (1 - a) * Math.max(gamma - 1, 0); // SNR a priori (decision-directed)
                    let G = xi / (1 + xi);                                     // guadagno di Wiener
                    if (G < gMin) G = gMin;
                    cp[k] = G * G * P;
                    re[k] *= G; im[k] *= G;
                    if (k > 0 && k < half) { re[N - k] *= G; im[N - k] *= G; }
                }
            }

            fftInPlace(re, im, true);
            const acc = this.acc;
            for (let i = 0; i < N; i++) acc[i] += re[i] * win[i] * 0.5; // somma di w^2 con hop N/4 = 2

            // Il blocco [t-N+1, t-N+H] è completo: va in uscita ai tempi t .. t+H-1
            const out = this.outRing, Sm = this.S - 1;
            for (let i = 0; i < H; i++) out[(t + i) & Sm] = acc[i];
            acc.copyWithin(0, H);
            acc.fill(0, N - H);
        }

        process(inputs, outputs) {
            const x = inputs[0] && inputs[0][0];
            const y = outputs[0] && outputs[0][0];
            if (!y) return true;
            if (!x) { y.fill(0); return true; }

            const N = this.N, Nm = N - 1, Sm = this.S - 1, H = this.H, D = this.D;
            const inRing = this.inRing, outRing = this.outRing, gainRing = this.gainRing, gt = this.gate;

            for (let i = 0; i < x.length; i++) {
                const t = this.n++;
                const s = x[i];
                inRing[t & Nm] = s;
                if (s === 0) this.zeroRun++; else { this.zeroRun = 0; this.resetFatto = false; }

                if (gt) {
                    // inviluppo RMS veloce
                    const s2 = s * s;
                    const c = s2 > gt.env2 ? gt.aAtt : gt.aRel;
                    gt.env2 = c * gt.env2 + (1 - c) * s2;
                    const rms = Math.sqrt(gt.env2);
                    // isteresi + hold
                    if (rms > gt.apertura) { gt.aperto = true; gt.holdCnt = gt.holdN; }
                    else if (gt.aperto) {
                        if (rms > gt.chiusura) gt.holdCnt = gt.holdN;
                        else if (--gt.holdCnt <= 0) gt.aperto = false;
                    }
                    const target = gt.aperto ? 1 : gt.minGain;
                    gt.gain += (target > gt.gain ? gt.gUp : gt.gDown) * (target - gt.gain);
                    gainRing[t & Sm] = gt.gain;
                }

                if (++this.hopCnt === H) { this.hopCnt = 0; this.elaboraFrame(t); }

                let v = outRing[t & Sm];
                outRing[t & Sm] = 0;
                // L'uscita al tempo t è il campione t-D: il gate "vede" gt.look campioni nel futuro
                if (gt) v *= gainRing[(t - (D - gt.look)) & Sm];
                y[i] = v;
            }
            return true;
        }
    }
    registerProcessor('wd-ottimizzatore', WDOttimizzatore);
}

/*** FUNZIONI DI SUPPORTO ***/

/** Makeup gain automatico (dB) che il DynamicsCompressorNode applica al segnale. Replica l'algoritmo dei browser (Blink/WebKit): verificato in Chrome su 7 combinazioni di soglia/knee/ratio con errore < 0.01 dB. */
function GuadagnoAutomaticoCompressoreDb(thrDb, kneeDb, ratio) {
    if (ratio <= 1.001) return 0;
    const lt = Math.pow(10, thrDb / 20);
    const knee = Math.pow(10, (thrDb + kneeDb) / 20);
    const kneeCurve = (x, k) => x < lt ? x : lt + (1 - Math.exp(-k * (x - lt))) / k;
    const slopeAt = (x, k) => {
        if (x < lt) return 1;
        const x2 = x * 1.001, y = kneeCurve(x, k), y2 = kneeCurve(x2, k);
        return (20 * Math.log10(y2) - 20 * Math.log10(y)) / (20 * Math.log10(x2) - 20 * Math.log10(x));
    };
    let minK = 0.1, maxK = 10000, k = 5;
    for (let i = 0; i < 15; i++) {
        if (slopeAt(knee, k) < 1 / ratio) maxK = k; else minK = k;
        k = Math.sqrt(minK * maxK);
    }
    const yKneeDb = 20 * Math.log10(kneeCurve(knee, k));
    const kneeDbAbs = 20 * Math.log10(knee);
    const sat = x => x < knee
        ? kneeCurve(x, k)
        : Math.pow(10, (yKneeDb + (1 / ratio) * (20 * Math.log10(x) - kneeDbAbs)) / 20);
    return 0.6 * (-20 * Math.log10(sat(1)));
}

/** Curva statica di un compressore con soft-knee (dB in -> dB out), per stimare il livello dopo la compressione */
function UscitaCompressoreDb(inDb, thrDb, kneeDb, ratio) {
    const d = inDb - thrDb;
    if (2 * d < -kneeDb) return inDb;
    if (2 * Math.abs(d) <= kneeDb) return inDb + (1 / ratio - 1) * Math.pow(d + kneeDb / 2, 2) / (2 * kneeDb);
    return thrDb + d / ratio;
}

/** Livello RMS medio (dB) dei frame parlati dopo il compressore. La riduzione di guadagno è decisa dal PICCO
 *  del frame (rilevatore del DynamicsCompressorNode) e applicata all'RMS. */
function LivelloMedioDopoCompressoreDb(rmsDb, piccoDb, thrDb, kneeDb, ratio) {
    let somma = 0;
    for (let i = 0; i < rmsDb.length; i++) {
        const riduzione = piccoDb[i] - UscitaCompressoreDb(piccoDb[i], thrDb, kneeDb, ratio);
        somma += Math.pow(10, (rmsDb[i] - riduzione) / 10);
    }
    return 10 * Math.log10(somma / Math.max(1, rmsDb.length) + 1e-20);
}

// Soft-clip finale: lineare fino a -1 dBFS (0.891), poi curva morbida che tende a 0.999
const CURVA_SOFTCLIP = (() => {
    const n = 4097, c = new Float32Array(n), soglia = 0.891, tetto = 0.999;
    for (let i = 0; i < n; i++) {
        const x = (2 * i) / (n - 1) - 1, a = Math.abs(x);
        const y = a <= soglia ? a : soglia + (tetto - soglia) * Math.tanh((a - soglia) / (tetto - soglia));
        c[i] = x < 0 ? -y : y;
    }
    return c;
})();


/** Se il buffer è stato analizzato a un sample rate diverso da quello del contesto, rimappa i bin del profilo */
function RicampionaProfiloRumore(profilo, srAnalisi, srContesto) {
    if (!srAnalisi || srAnalisi === srContesto) return profilo;
    const out = new Float32Array(profilo.length), rapporto = srContesto / srAnalisi;
    for (let k = 0; k < out.length; k++) {
        const pos = Math.min(profilo.length - 1, k * rapporto);
        const i0 = Math.floor(pos), i1 = Math.min(profilo.length - 1, i0 + 1), f = pos - i0;
        out[k] = profilo[i0] * (1 - f) + profilo[i1] * f;
    }
    return out;
}

/** Spettro di potenza medio (|X|^2, FFT non normalizzata) sui frame che iniziano agli offset dati */
function SpettroPotenzaMedio(data, offsets, size, finestra) {
    const half = size >> 1, out = new Float64Array(half + 1);
    if (!offsets.length) return out;
    const re = new Float64Array(size), im = new Float64Array(size);
    for (const off of offsets) {
        for (let j = 0; j < size; j++) { re[j] = data[off + j] * finestra[j]; im[j] = 0; }
        fftInPlace(re, im, false);
        for (let k = 0; k <= half; k++) out[k] += re[k] * re[k] + im[k] * im[k];
    }
    for (let k = 0; k <= half; k++) out[k] /= offsets.length;
    return out;
}

/** FFT radix-2 in-place su (re, im) Float64Array, lunghezza potenza di 2.
 *  inverse = true: IFFT con scala 1/N. Con tabelle di seni/coseni precalcolate (più precisa e veloce).
 *  Autonoma: viene copiata anche nel worklet con toString(). */
function fftInPlace(re, im, inverse) {
    const N = re.length;
    const cache = fftInPlace._c || (fftInPlace._c = {});
    let T = cache[N];
    if (!T) {
        const cosT = new Float64Array(N >> 1), sinT = new Float64Array(N >> 1), rev = new Uint32Array(N);
        for (let i = 0; i < (N >> 1); i++) { cosT[i] = Math.cos(2 * Math.PI * i / N); sinT[i] = Math.sin(2 * Math.PI * i / N); }
        const bits = Math.round(Math.log2(N));
        for (let i = 0; i < N; i++) {
            let r = 0, x = i;
            for (let b = 0; b < bits; b++) { r = (r << 1) | (x & 1); x >>= 1; }
            rev[i] = r;
        }
        T = cache[N] = { cosT, sinT, rev };
    }
    const { cosT, sinT, rev } = T;
    for (let i = 0; i < N; i++) {
        const j = rev[i];
        if (i < j) {
            let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
            tmp = im[i]; im[i] = im[j]; im[j] = tmp;
        }
    }
    const sgn = inverse ? 1 : -1;
    for (let size = 2; size <= N; size <<= 1) {
        const half = size >> 1, step = N / size;
        for (let start = 0; start < N; start += size) {
            for (let k = 0, idx = 0; k < half; k++, idx += step) {
                const wr = cosT[idx], wi = sgn * sinT[idx];
                const e = start + k, o = e + half;
                const tr = wr * re[o] - wi * im[o];
                const ti = wr * im[o] + wi * re[o];
                re[o] = re[e] - tr; im[o] = im[e] - ti;
                re[e] += tr; im[e] += ti;
            }
        }
    }
    if (inverse) {
        for (let i = 0; i < N; i++) { re[i] /= N; im[i] /= N; }
    }
}

/** Finestra radice di Hann (periodica): usata sia in analisi che in sintesi, il prodotto è una Hann (COLA con hop N/4) */
function wdSqrtHann(N) {
    const w = new Float32Array(N);
    for (let i = 0; i < N; i++) w[i] = Math.sqrt(0.5 * (1 - Math.cos(2 * Math.PI * i / N)));
    return w;
}

// Curva per raddrizzare il segnale (|x|) - si può calcolare una volta sola (usata dal gate di fallback)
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

/** Crea una finestra di Hann per ridurre lo spectral leakage prima della FFT. */
function createHannWindow(size) {
  const win = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (size - 1)));
  }
  return win;
}

/**
 * Magnitudo normalizzate (primi N/2 bin) di un segnale reale già finestrato. Mantenuta per compatibilità:
 * ora usa fftInPlace (l'implementazione precedente era corretta, verificata su una sinusoide).
 */
function computeFFTMagnitude(input) {
  const N = input.length;
  const real = Float64Array.from(input);
  const imag = new Float64Array(N);
  fftInPlace(real, imag, false);
  const halfN = N >> 1;
  const magnitudes = new Float32Array(halfN);
  for (let k = 0; k < halfN; k++) {
    magnitudes[k] = Math.sqrt(real[k] * real[k] + imag[k] * imag[k]) / halfN; // sinusoide -> 1.0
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

/** Calcola la F0 tipica (mediana) campionando fino a 30 frame parlati **/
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