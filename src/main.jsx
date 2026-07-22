import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { OpenSheetMusicDisplay } from 'opensheetmusicdisplay';
import defaultScoreXml from './assets/bwv1.6.closed-satb.musicxml?raw';
import './styles.css';

const PIANO_SAMPLE_URLS = import.meta.glob('./assets/piano/*.ogg', {
  eager: true, query: '?url', import: 'default',
});

const SONG_XML_MODULES = import.meta.glob('./assets/songs/*.musicxml', {
  eager: true, query: '?raw', import: 'default',
});

const bwvSortKey = (id) => {
  const match = id.match(/^bwv(\d+)(?:[.-](\d+))?/i);
  if (!match) return [Number.MAX_SAFE_INTEGER, 0];
  return [Number(match[1]), Number(match[2] || 0)];
};

const SONG_CATALOG = Object.entries(SONG_XML_MODULES).map(([path, xml]) => {
  const id = path.match(/([^/]+)\.musicxml$/)[1];
  const title = id.replace(/^bwv/i, 'BWV ');
  return { id, title, xml };
}).sort((a, b) => {
  const [an, am] = bwvSortKey(a.id);
  const [bn, bm] = bwvSortKey(b.id);
  return an - bn || am - bm;
});

const VOICES = [
  { id: 'S', name: 'Soprano', zh: '女高音', color: '#cf4e67' },
  { id: 'A', name: 'Alto', zh: '女低音', color: '#b57525' },
  { id: 'T', name: 'Tenor', zh: '男高音', color: '#27837d' },
  { id: 'B', name: 'Bass', zh: '男低音', color: '#506bb2' },
];

const PIANO_SAMPLES = (() => {
  const samples = [{ note: 'A0', midi: 21 }];
  for (let octave = 1; octave <= 7; octave += 1) {
    samples.push({ note: `C${octave}`, midi: 12 * (octave + 1) });
    samples.push({ note: `Ds${octave}`, midi: 12 * (octave + 1) + 3 });
    samples.push({ note: `Fs${octave}`, midi: 12 * (octave + 1) + 6 });
    samples.push({ note: `A${octave}`, midi: 12 * (octave + 1) + 9 });
  }
  samples.push({ note: 'C8', midi: 108 });
  return samples;
})();
const VOICE_AUDIO = {
  S: { gain: 0.94, pan: 0.28 }, A: { gain: 0.78, pan: 0.09 },
  T: { gain: 0.82, pan: -0.09 }, B: { gain: 0.9, pan: -0.28 },
};
const midiToFreq = (midi) => 440 * 2 ** ((midi - 69) / 12);

// 「ah」母音的共振峰頻率／相對增益／Q，模擬人聲共鳴（近似女聲，各聲部共用）。
const VOICE_FORMANTS = [
  { freq: 700, gain: 1, q: 9 },
  { freq: 1150, gain: 0.6, q: 11 },
  { freq: 2900, gain: 0.22, q: 13 },
];

const midiOf = (note) => {
  const pitch = note.querySelector('pitch');
  if (!pitch) return null;
  const semitone = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[pitch.querySelector('step')?.textContent];
  const alter = Number(pitch.querySelector('alter')?.textContent || 0);
  const octave = Number(pitch.querySelector('octave')?.textContent);
  return (octave + 1) * 12 + semitone + alter;
};

const median = values => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/**
 * Audiveris numbers independent rhythmic streams, not semantic SATB parts.
 * Build one stable mapping for the whole score: keep the usual anchor voices,
 * then merge extra OCR voices into the closest upper/lower anchor by range.
 */
function buildVoiceMap(document) {
  const tracks = new Map();
  document.querySelectorAll('part:first-of-type > measure > note').forEach((note) => {
    const staff = note.querySelector(':scope > staff')?.textContent?.trim() || '1';
    const voice = note.querySelector(':scope > voice')?.textContent?.trim() || '1';
    const key = `${staff}:${voice}`;
    if (!tracks.has(key)) tracks.set(key, []);
    const midi = midiOf(note);
    if (midi !== null) tracks.get(key).push(midi);
  });

  const audiveris = tracks.has('2:5') || tracks.has('2:6');
  const anchors = audiveris
    ? { '1:1': 'S', '1:2': 'A', '2:5': 'T', '2:6': 'B' }
    : { '1:1': 'S', '1:2': 'A', '2:1': 'T', '2:2': 'B' };
  const result = new Map(Object.entries(anchors).filter(([key]) => tracks.has(key)));
  const anchorMedian = Object.fromEntries(Object.entries(anchors).map(([key, channel]) => [
    channel, median(tracks.get(key) || []),
  ]));

  tracks.forEach((pitches, key) => {
    if (result.has(key)) return;
    const [staff, rawVoice] = key.split(':');
    const candidates = staff === '1' ? ['S', 'A'] : staff === '2' ? ['T', 'B'] : [];
    if (!candidates.length) return;
    const center = median(pitches);
    const withAnchors = candidates.filter(channel => anchorMedian[channel] !== null);
    if (center !== null && withAnchors.length) {
      result.set(key, withAnchors.reduce((best, channel) => (
        Math.abs(center - anchorMedian[channel]) < Math.abs(center - anchorMedian[best]) ? channel : best
      )));
      return;
    }
    const voice = Number(rawVoice);
    result.set(key, Number.isFinite(voice) && voice % 2 === 0 ? candidates[1] : candidates[0]);
  });

  return { map: result, numbering: audiveris ? 'audiveris' : 'closed-satb' };
}

const voiceId = (staff, voice, voiceMap) => voiceMap.get(`${staff}:${voice}`) || null;

function normalizePartialMeasures(xmlText) {
  const xml = new DOMParser().parseFromString(xmlText, 'application/xml');
  xml.querySelectorAll('part').forEach((part, partIndex) => {
    if (partIndex > 0) return;
    part.querySelectorAll(':scope > measure').forEach((measure) => {
      let cursor = 0;
      let visibleEnd = 0;
      let originalEnd = 0;
      measure.querySelectorAll(':scope > note, :scope > backup, :scope > forward').forEach((node) => {
        const ticks = Number(node.querySelector(':scope > duration')?.textContent || 0);
        if (node.tagName === 'backup') { cursor -= ticks; return; }
        if (node.tagName === 'forward') { cursor += ticks; originalEnd = Math.max(originalEnd, cursor); return; }
        const chord = Boolean(node.querySelector(':scope > chord'));
        if (node.getAttribute('print-object') !== 'no') visibleEnd = Math.max(visibleEnd, cursor + ticks);
        if (!chord) cursor += ticks;
        originalEnd = Math.max(originalEnd, cursor);
      });

      // 弱起或被反覆線切開的小節常以不可見休止符補滿。只有當整個小節
      // 的可見內容都比補位短時才收縮，正常可見休止符不受影響。
      if (visibleEnd > 0 && visibleEnd < originalEnd) {
        measure.setAttribute('implicit', 'yes');
        measure.querySelectorAll(':scope > note[print-object="no"]').forEach(note => note.remove());
        measure.querySelectorAll(':scope > backup > duration').forEach(duration => { duration.textContent = String(visibleEnd); });
      }
    });
  });
  return new XMLSerializer().serializeToString(xml);
}

function parseScore(xmlText) {
  const xml = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (xml.querySelector('parsererror')) throw new Error('MusicXML 格式無法解析');
  const title = xml.querySelector('movement-title, work-title')?.textContent || '未命名樂譜';
  let divisions = 1;
  const voiceMapping = buildVoiceMap(xml);
  let bpm = Number(xml.querySelector('sound[tempo]')?.getAttribute('tempo')) || 76;
  const events = [];
  const measures = [];
  let absoluteQuarter = 0;

  xml.querySelectorAll('part').forEach((part, partIndex) => {
    if (partIndex > 0) return;
    let partQuarter = 0;
    part.querySelectorAll(':scope > measure').forEach((measure) => {
      const measureIndex = measures.length;
      const measureStartQ = partQuarter;
      divisions = Number(measure.querySelector(':scope > attributes > divisions')?.textContent) || divisions;
      let cursor = 0;
      let furthest = 0;
      measure.querySelectorAll(':scope > note, :scope > backup, :scope > forward').forEach((node) => {
        const duration = Number(node.querySelector(':scope > duration')?.textContent || 0) / divisions;
        if (node.tagName === 'backup') { cursor -= duration; return; }
        if (node.tagName === 'forward') { cursor += duration; furthest = Math.max(furthest, cursor); return; }
        const isChord = Boolean(node.querySelector(':scope > chord'));
        const staff = node.querySelector(':scope > staff')?.textContent || '1';
        const voice = node.querySelector(':scope > voice')?.textContent || '1';
        const midi = midiOf(node);
        const channel = voiceId(staff, voice, voiceMapping.map);
        if (channel && midi !== null && node.getAttribute('print-object') !== 'no') {
          events.push({
            channel, midi, q: partQuarter + cursor, durationQ: duration,
            fermata: Boolean(node.querySelector(':scope > notations > fermata')),
            measure: measure.getAttribute('number'), measureIndex,
          });
        }
        if (!isChord) cursor += duration;
        furthest = Math.max(furthest, cursor);
      });
      measures.push({
        index: measureIndex,
        startQ: measureStartQ,
        durationQ: furthest,
        repeatForward: Boolean(measure.querySelector(':scope > barline > repeat[direction="forward"]')),
        repeatBackward: Boolean(measure.querySelector(':scope > barline > repeat[direction="backward"]')),
      });
      partQuarter += furthest;
    });
    absoluteQuarter = Math.max(absoluteQuarter, partQuarter);
  });
  // 將反覆段展開成實際播放事件，但保留 sourceQ 供畫面游標跳回原譜位置。
  const playbackOrder = [];
  let repeatStart = 0;
  measures.forEach((measure, index) => {
    if (measure.repeatForward) repeatStart = index;
    playbackOrder.push(index);
    if (measure.repeatBackward) {
      for (let repeated = repeatStart; repeated <= index; repeated += 1) playbackOrder.push(repeated);
      repeatStart = index + 1;
    }
  });
  const rawEvents = [...events];
  const playbackEvents = [];
  const playbackSegments = [];
  let playbackQ = 0;
  playbackOrder.forEach((measureIndex) => {
    const measure = measures[measureIndex];
    playbackSegments.push({ playStartQ: playbackQ, sourceStartQ: measure.startQ, durationQ: measure.durationQ });
    rawEvents.filter(event => event.measureIndex === measureIndex).forEach((event) => {
      playbackEvents.push({ ...event, sourceQ: event.q, q: playbackQ + (event.q - measure.startQ) });
    });
    playbackQ += measure.durationQ;
  });
  events.splice(0, events.length, ...playbackEvents);
  absoluteQuarter = playbackQ;
  const secondsPerQuarter = 60 / bpm;
  // 同一時間點的 SATB fermata 是同一個音樂事件，只延長一次。
  // 採 150% 規則：額外停留原音符時值的 50%。
  const fermataMap = new Map();
  events.filter(event => event.fermata).forEach((event) => {
    fermataMap.set(event.q, Math.max(fermataMap.get(event.q) || 0, event.durationQ * 0.5));
  });
  const fermatas = [...fermataMap.entries()].map(([q, extraQ]) => ({ q, extraQ })).sort((a, b) => a.q - b.q);
  const delayBefore = q => fermatas.reduce((sum, fermata) => sum + (fermata.q < q ? fermata.extraQ : 0), 0);
  events.forEach((event) => {
    event.time = (event.q + delayBefore(event.q)) * secondsPerQuarter;
    const fermataExtra = fermataMap.get(event.q) || 0;
    event.duration = Math.max(0.06, (event.durationQ + fermataExtra) * secondsPerQuarter);
  });
  // 使用 MusicXML 的完整記譜時值（100% gate）。這能讓相鄰音連續，
  // 同時在樂譜標示休止符時準確收音，不會跨過休止符延音。
  const onsets = [...new Set(events.map((event) => event.time.toFixed(5)))].map(Number).sort((a, b) => a - b);
  const scoreQuarterAtTime = seconds => {
    const playbackQ = seconds / secondsPerQuarter;
    let accumulatedPause = 0;
    for (const fermata of fermatas) {
      const pauseStart = fermata.q + accumulatedPause;
      const pauseEnd = pauseStart + fermata.extraQ;
      if (playbackQ < pauseStart) break;
      if (playbackQ < pauseEnd) return fermata.q;
      accumulatedPause += fermata.extraQ;
    }
    // 回傳展開反覆後的演奏位置；OSMD 的 CurrentEnrolledTimestamp 使用相同概念，
    // 因此反覆處由 iterator 自己跳回原譜，不需要手動 reset。
    return Math.max(0, playbackQ - accumulatedPause);
  };
  const fermataExtraTotal = fermatas.reduce((sum, fermata) => sum + fermata.extraQ, 0);
  return {
    xml, xmlText, title, bpm, events, onsets, fermatas, playbackOrder, scoreQuarterAtTime,
    voiceNumbering: voiceMapping.numbering,
    voiceMap: Object.fromEntries(voiceMapping.map),
    duration: (absoluteQuarter + fermataExtraTotal) * secondsPerQuarter,
  };
}

function formatTime(seconds) {
  const safe = Number.isFinite(seconds) ? seconds : 0;
  return `${Math.floor(safe / 60)}:${String(Math.floor(safe % 60)).padStart(2, '0')}`;
}

function App() {
  const scoreEl = useRef(null);
  const osmdRef = useRef(null);
  const audioRef = useRef(null);
  const masterGainRef = useRef(null);
  const compressorRef = useRef(null);
  const pianoBuffersRef = useRef(null);
  const pianoLoadPromiseRef = useRef(null);
  const timerRef = useRef(null);
  const nodesRef = useRef([]);
  const startRef = useRef({ contextTime: 0, scoreTime: 0 });
  const [score, setScore] = useState(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [masterVolume, setMasterVolume] = useState(0.8);
  const [pianoStatus, setPianoStatus] = useState('idle');
  const [timbre, setTimbre] = useState('piano');
  const timbreRef = useRef(timbre);
  timbreRef.current = timbre;
  const [practiceMode, setPracticeMode] = useState('solo');
  const [targetVoice, setTargetVoice] = useState('S');
  const [catalogOpen, setCatalogOpen] = useState(true);
  const [activeSongId, setActiveSongId] = useState(null);
  const [customSongs, setCustomSongs] = useState([]);
  // 預設讓紅線比音訊時間慢一拍；76 BPM 時約為 789ms。
  const [cursorCalibrationMs, setCursorCalibrationMs] = useState(Math.round(60000 / 76));
  const [error, setError] = useState('');
  const [mix, setMix] = useState(() => Object.fromEntries(VOICES.map(v => [v.id, {
    enabled: v.id === 'S', visible: v.id === 'S', highlighted: false, volume: 0.72,
  }])));
  const mixRef = useRef(mix);

  useEffect(() => {
    osmdRef.current = new OpenSheetMusicDisplay(scoreEl.current, {
      autoResize: true, backend: 'svg', drawTitle: false, followCursor: true,
      drawPartNames: false, drawPartAbbreviations: false,
      cursorsOptions: [{ type: 0, color: '#db584f', alpha: 0.72, follow: true }],
    });
    return () => audioRef.current?.close();
  }, []);

  const stopNodes = useCallback(() => {
    nodesRef.current.forEach(node => { try { node.stop(); } catch {} });
    nodesRef.current = [];
  }, []);

  const loadPiano = useCallback(async (context) => {
    if (pianoBuffersRef.current) return pianoBuffersRef.current;
    if (!pianoLoadPromiseRef.current) {
      setPianoStatus('loading');
      pianoLoadPromiseRef.current = Promise.all(PIANO_SAMPLES.map(async sample => {
        const sampleUrl = Object.entries(PIANO_SAMPLE_URLS).find(([path]) => path.endsWith(`/${sample.note}v4.ogg`))?.[1];
        if (!sampleUrl) throw new Error(`找不到鋼琴取樣：${sample.note}`);
        const response = await fetch(sampleUrl);
        if (!response.ok) throw new Error(`鋼琴取樣載入失敗：${sample.note}`);
        const buffer = await context.decodeAudioData(await response.arrayBuffer());
        return { ...sample, buffer };
      })).then(samples => {
        pianoBuffersRef.current = samples;
        setPianoStatus('ready');
        return samples;
      }).catch(error => {
        pianoLoadPromiseRef.current = null;
        setPianoStatus('error');
        throw error;
      });
    }
    return pianoLoadPromiseRef.current;
  }, []);

  const setCursorAt = useCallback((time) => {
    if (!score || !osmdRef.current?.cursor) return;
    const cursor = osmdRef.current.cursor;
    // OSMD Fraction.RealValue 以全音符為 1；播放器則以四分音符計拍。
    const targetWholeNote = score.scoreQuarterAtTime(time) / 4;
    cursor.reset();
    cursor.show();
    let guard = 0;
    while (!cursor.Iterator.EndReached && cursor.Iterator.CurrentEnrolledTimestamp.RealValue < targetWholeNote - 0.0001 && guard < 10000) {
      cursor.next();
      guard += 1;
    }
  }, [score]);

  const renderVisibleVoices = useCallback(async (xmlText, visibleMix, at = 0) => {
    if (!osmdRef.current) return;
    const document = new DOMParser().parseFromString(xmlText, 'application/xml');
    const voiceMapping = buildVoiceMap(document);
    document.querySelectorAll('part > measure > note').forEach((note) => {
      const staff = note.querySelector(':scope > staff')?.textContent || '1';
      const voice = note.querySelector(':scope > voice')?.textContent || '1';
      const channel = voiceId(staff, voice, voiceMapping.map);
      if (channel && !visibleMix[channel].visible) note.setAttribute('print-object', 'no');
      if (channel && visibleMix[channel].highlighted) {
        const color = VOICES.find(item => item.id === channel)?.color;
        if (color) note.setAttribute('color', color);
      }
    });
    const filteredXml = new XMLSerializer().serializeToString(document);
    await osmdRef.current.load(filteredXml);
    osmdRef.current.render();
    osmdRef.current.cursor.show();
    setCursorAt(at);
  }, [setCursorAt]);

  const pause = useCallback(() => {
    if (audioRef.current && isPlaying) {
      const elapsed = audioRef.current.currentTime - startRef.current.contextTime;
      setCurrentTime(Math.min(score?.duration || 0, startRef.current.scoreTime + elapsed));
    }
    stopNodes();
    cancelAnimationFrame(timerRef.current);
    setIsPlaying(false);
  }, [isPlaying, score, stopNodes]);

  const schedule = useCallback(async (from) => {
    if (!score) return;
    const context = audioRef.current || new AudioContext();
    audioRef.current = context;
    await context.resume();
    const useVoice = timbreRef.current === 'voice';
    let pianoSamples = null;
    if (!useVoice) {
      try { pianoSamples = await loadPiano(context); }
      catch (error) { setError(error.message || '鋼琴音源載入失敗'); return; }
    }
    if (!masterGainRef.current || masterGainRef.current.context !== context) {
      masterGainRef.current = context.createGain();
      masterGainRef.current.gain.value = masterVolume;
      compressorRef.current = context.createDynamicsCompressor();
      compressorRef.current.threshold.value = -16;
      compressorRef.current.knee.value = 12;
      compressorRef.current.ratio.value = 3;
      compressorRef.current.attack.value = 0.008;
      compressorRef.current.release.value = 0.18;
      masterGainRef.current.connect(compressorRef.current).connect(context.destination);
    }
    stopNodes();
    // 只保留極短的 Web Audio 排程緩衝；紅線與聲音都以同一個 base 為零點。
    const lead = 0.008;
    const base = context.currentTime + lead;
    score.events.filter(e => e.time + e.duration > from).forEach((event) => {
      if (!mixRef.current[event.channel].enabled || mixRef.current[event.channel].volume <= 0) return;
      const offset = Math.max(0, from - event.time);
      const start = base + Math.max(0, event.time - from);
      const duration = Math.max(0.03, event.duration - offset);
      const panner = context.createStereoPanner();
      panner.pan.value = VOICE_AUDIO[event.channel].pan;
      const level = mixRef.current[event.channel].volume * VOICE_AUDIO[event.channel].gain * 0.24;

      if (useVoice) {
        // 合成人聲：鋸齒波（提供泛音）→ 三個共振峰帶通濾波器（母音音色）→ 顫音（LFO）。
        const release = 0.28;
        const freq = midiToFreq(event.midi);
        const osc = context.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.value = freq;
        const vibrato = context.createOscillator();
        vibrato.frequency.value = 5.4;
        const vibratoGain = context.createGain();
        vibratoGain.gain.value = freq * 0.007;
        vibrato.connect(vibratoGain).connect(osc.frequency);
        const formantBus = context.createGain();
        formantBus.gain.value = 1;
        VOICE_FORMANTS.forEach(({ freq: fFreq, gain: fGain, q }) => {
          const bandpass = context.createBiquadFilter();
          bandpass.type = 'bandpass';
          bandpass.frequency.value = fFreq;
          bandpass.Q.value = q;
          const formantGain = context.createGain();
          formantGain.gain.value = fGain;
          osc.connect(bandpass).connect(formantGain).connect(formantBus);
        });
        const envGain = context.createGain();
        formantBus.connect(envGain).connect(panner).connect(masterGainRef.current);
        // 已在音符中段進入（offset > 0）時跳過起音，避免每次 seek 都重新漸強。
        const attack = offset > 0 ? 0 : 0.045;
        envGain.gain.setValueAtTime(0.0001, start);
        if (attack > 0) envGain.gain.exponentialRampToValueAtTime(level, start + attack);
        else envGain.gain.setValueAtTime(level, start);
        envGain.gain.setValueAtTime(level, start + duration);
        envGain.gain.exponentialRampToValueAtTime(0.0001, start + duration + release);
        osc.start(start);
        osc.stop(start + duration + release + 0.03);
        vibrato.start(start);
        vibrato.stop(start + duration + release + 0.03);
        nodesRef.current.push(osc, vibrato);
        return;
      }

      const nearest = pianoSamples.reduce((best, sample) => Math.abs(sample.midi - event.midi) < Math.abs(best.midi - event.midi) ? sample : best);
      const source = context.createBufferSource();
      const gain = context.createGain();
      const playbackRate = 2 ** ((event.midi - nearest.midi) / 12);
      source.buffer = nearest.buffer;
      source.playbackRate.value = playbackRate;
      // 合唱練習用的鋼琴比一般短促 MIDI 多保留一點自然餘韻。
      // 音符完整時值結束後才淡出，讓相鄰音略微交疊而不再呈點狀。
      const release = 0.22;
      gain.gain.setValueAtTime(level, start);
      gain.gain.setValueAtTime(level, start + duration);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + duration + release);
      source.connect(gain).connect(panner).connect(masterGainRef.current);
      const bufferOffset = offset * playbackRate;
      source.start(start, Math.min(bufferOffset, Math.max(0, nearest.buffer.duration - 0.05)));
      source.stop(start + duration + release + 0.03);
      nodesRef.current.push(source);
    });
    startRef.current = { contextTime: base, scoreTime: from };
    setCursorAt(from);
    setIsPlaying(true);
  }, [loadPiano, masterVolume, score, setCursorAt, stopNodes]);

  const changeMasterVolume = (value) => {
    const next = Number(value);
    setMasterVolume(next);
    if (masterGainRef.current && audioRef.current) {
      masterGainRef.current.gain.setTargetAtTime(next, audioRef.current.currentTime, 0.015);
    }
  };

  useEffect(() => {
    if (!isPlaying || !score) return;
    const tick = () => {
      const now = startRef.current.scoreTime + Math.max(0, audioRef.current.currentTime - startRef.current.contextTime);
      if (now >= score.duration) { pause(); setCurrentTime(score.duration); return; }
      setCurrentTime(now);
      const cursor = osmdRef.current.cursor;
      // AudioContext.currentTime 是送入音訊裝置的時間，不是使用者實際聽見的時間。
      // 以瀏覽器回報的輸出延遲自動補償，再套用使用者的微調值。
      const deviceLatency = audioRef.current.outputLatency || audioRef.current.baseLatency || 0;
      const cursorDelay = deviceLatency + cursorCalibrationMs / 1000;
      const cursorTime = Math.max(0, now - cursorDelay);
      const targetWholeNote = score.scoreQuarterAtTime(cursorTime) / 4;
      let guard = 0;
      while (!cursor.Iterator.EndReached && cursor.Iterator.CurrentEnrolledTimestamp.RealValue < targetWholeNote - 0.0001 && guard < 64) {
        cursor.next();
        guard += 1;
      }
      timerRef.current = requestAnimationFrame(tick);
    };
    timerRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(timerRef.current);
  }, [cursorCalibrationMs, isPlaying, pause, score]);

  const loadXml = useCallback(async (xmlText) => {
    pause(); setError(''); setCurrentTime(0);
    try {
      const normalizedXml = normalizePartialMeasures(xmlText);
      const parsed = parseScore(normalizedXml);
      setScore(parsed);
      await renderVisibleVoices(normalizedXml, mixRef.current, 0);
    } catch (e) { setError(e.message || '載入樂譜失敗'); }
  }, [pause, renderVisibleVoices]);

  useEffect(() => { loadXml(defaultScoreXml).catch(() => setError('範例樂譜載入失敗')); }, []); // eslint-disable-line

  const selectSong = useCallback((song) => {
    setActiveSongId(song.id);
    loadXml(song.xml).catch(() => setError(`「${song.title}」載入失敗`));
  }, [loadXml]);

  const openFolder = async (e) => {
    const files = Array.from(e.target.files || []).filter(f => /\.(musicxml|xml)$/i.test(f.name));
    e.target.value = '';
    if (!files.length) return;
    const parsed = await Promise.all(files.map(async (f) => ({
      id: `custom:${f.webkitRelativePath || f.name}`,
      title: f.name.replace(/\.(musicxml|xml)$/i, ''),
      xml: await f.text(),
    })));
    setCustomSongs(parsed);
    selectSong(parsed[0]);
  };

  const seek = (value) => {
    const next = Number(value);
    const resume = isPlaying;
    pause(); setCurrentTime(next); setCursorAt(next);
    if (resume) schedule(next);
  };

  const changeMix = (id, patch) => {
    const wasPlaying = isPlaying;
    const at = currentTime;
    const next = { ...mixRef.current, [id]: { ...mixRef.current[id], ...patch } };
    mixRef.current = next;
    setMix(next);
    if (Object.hasOwn(patch, 'enabled') && score) renderVisibleVoices(score.xmlText, next, at);
    if (wasPlaying) { pause(); setTimeout(() => schedule(at), 0); }
  };

  const applyPracticeMode = (mode, voice = targetVoice) => {
    const wasPlaying = isPlaying;
    const at = currentTime;
    const next = Object.fromEntries(VOICES.map(({ id }) => [id, {
      ...mixRef.current[id],
      enabled: mode === 'solo' ? id === voice : id !== voice,
      visible: mode === 'solo' ? id === voice : true,
      highlighted: mode === 'choir' && id === voice,
    }]));
    setPracticeMode(mode);
    setTargetVoice(voice);
    mixRef.current = next;
    setMix(next);
    if (score) renderVisibleVoices(score.xmlText, next, at);
    if (wasPlaying) { pause(); setTimeout(() => schedule(at), 0); }
  };

  const setAllVoices = (enabled) => {
    const wasPlaying = isPlaying;
    const at = currentTime;
    const next = Object.fromEntries(VOICES.map(({ id }) => [id, {
      ...mixRef.current[id], enabled, visible: enabled, highlighted: false,
    }]));
    mixRef.current = next;
    setMix(next);
    if (score) renderVisibleVoices(score.xmlText, next, at);
    if (wasPlaying) { pause(); setTimeout(() => schedule(at), 0); }
  };

  const activeCount = useMemo(() => Object.values(mix).filter(x => x.enabled).length, [mix]);

  return <div className="app-shell">
    <header>
      <div><span className="eyebrow">BACH CHORALE LAB</span><h1>合唱譜聲部分軌播放器</h1></div>
      <label className="file-button">開啟 MusicXML<input type="file" accept=".xml,.musicxml" onChange={async e => {
        const file = e.target.files?.[0]; if (file) { setActiveSongId(null); loadXml(await file.text()); }
      }} /></label>
    </header>

    <main className={catalogOpen ? '' : 'catalog-collapsed'}>
      <aside className="song-catalog">
        {catalogOpen ? <>
          <div className="song-catalog-head">
            <div><span className="eyebrow">SONGS</span><h2>曲目目錄</h2></div>
            <button className="collapse-btn" onClick={() => setCatalogOpen(false)} title="收合目錄">◂</button>
          </div>
          <label className="file-button folder-button">開啟資料夾
            <input type="file" accept=".xml,.musicxml" multiple webkitdirectory="" onChange={openFolder} />
          </label>
          <div className="song-list">
            {customSongs.length > 0 && <>
              <div className="song-group-label custom-label-row">
                <span>本機資料夾</span>
                <button className="clear-custom-btn" onClick={() => {
                  const wasCustom = String(activeSongId || '').startsWith('custom:');
                  setCustomSongs([]);
                  if (wasCustom) { setActiveSongId(null); loadXml(defaultScoreXml).catch(() => setError('範例樂譜載入失敗')); }
                }}>還原內建曲庫</button>
              </div>
              {customSongs.map(song => <button
                key={song.id}
                className={`song-item ${activeSongId === song.id ? 'active' : ''}`}
                onClick={() => selectSong(song)}
              >{song.title}</button>)}
            </>}
            <div className="song-group-label">內建曲庫（{SONG_CATALOG.length}）</div>
            {SONG_CATALOG.map(song => <button
              key={song.id}
              className={`song-item ${activeSongId === song.id ? 'active' : ''}`}
              onClick={() => selectSong(song)}
            >{song.title}</button>)}
          </div>
        </> : <button className="expand-btn" onClick={() => setCatalogOpen(true)} title="展開目錄">▸<span>曲目目錄</span></button>}
      </aside>

      <section className="score-card">
        <div className="score-heading"><div><span>NOW PRACTICING</span><h2>{score?.title || '正在載入…'}</h2></div><div className="tempo">♩ = {score?.bpm || '—'}</div></div>
        {error && <div className="error">{error}</div>}
        <div className="score-scroll"><div ref={scoreEl} className="score" /></div>
      </section>

      <aside className="mixer-card">
        <div className="mixer-title"><div><span>VOICE MIXER</span><h2>聲部控制</h2></div><span className="active-count">{activeCount}/4 開啟</span></div>
        <div className="timbre-panel">
          <div><span className="eyebrow">TIMBRE</span></div>
          <div className="mode-switch">
            <button className={timbre === 'piano' ? 'active' : ''} onClick={() => { const wasPlaying = isPlaying; const at = currentTime; setTimbre('piano'); if (wasPlaying) { pause(); setTimeout(() => schedule(at), 0); } }}>🎹 鋼琴</button>
            <button className={timbre === 'voice' ? 'active' : ''} onClick={() => { const wasPlaying = isPlaying; const at = currentTime; setTimbre('voice'); if (wasPlaying) { pause(); setTimeout(() => schedule(at), 0); } }}>🎤 人聲（合成）</button>
          </div>
        </div>
        <div className="practice-panel">
          <div className="mode-switch">
            <button className={practiceMode === 'solo' ? 'active' : ''} onClick={() => applyPracticeMode('solo')}>單獨練習</button>
            <button className={practiceMode === 'choir' ? 'active' : ''} onClick={() => applyPracticeMode('choir')}>合唱練習</button>
          </div>
          <p>{practiceMode === 'solo' ? '只顯示並播放你選擇的聲部' : '你選擇的聲部保留彩色音符但靜音，由你唱出來'}</p>
          <div className="target-voices">{VOICES.map(voice => <button
            key={voice.id}
            className={targetVoice === voice.id ? 'active' : ''}
            style={{ '--voice': voice.color }}
            onClick={() => applyPracticeMode(practiceMode, voice.id)}
            title={voice.zh}
          >{voice.id}</button>)}</div>
        </div>
        <label className="select-all">
          <input type="checkbox" checked={activeCount === VOICES.length} onChange={e => setAllVoices(e.target.checked)} />
          <span>全選聲部</span>
          <small>{activeCount === VOICES.length ? '全部播放' : `已選 ${activeCount} 個`}</small>
        </label>
        <div className="voice-list">{VOICES.map(voice => <div className={`voice-row ${mix[voice.id].enabled ? '' : 'muted'}`} key={voice.id}>
          <label className="voice-check" title={`${voice.zh} 顯示及播放`}>
            <input type="checkbox" checked={mix[voice.id].enabled} onChange={e => changeMix(voice.id, {
              enabled: e.target.checked, visible: e.target.checked, highlighted: false,
            })} />
            <span className="voice-badge" style={{ '--voice': voice.color }}>{voice.id}</span>
          </label>
          <div className="voice-label"><strong>{voice.zh}</strong><small>{voice.name}</small></div>
          <input className="volume" style={{ '--voice': voice.color }} type="range" min="0" max="1" step="0.01" value={mix[voice.id].volume} onChange={e => changeMix(voice.id, { volume: Number(e.target.value) })} />
          <output>{Math.round(mix[voice.id].volume * 100)}</output>
        </div>)}</div>
        <p className="hint">模式設定後仍可手動勾選聲部及調整各聲部音量。</p>
        <div className="sync-calibration">
          <div><strong>紅線同步校正</strong><output>{cursorCalibrationMs > 0 ? '+' : ''}{cursorCalibrationMs} ms</output></div>
          <input type="range" min="-1200" max="1200" step="10" value={cursorCalibrationMs} onChange={e => setCursorCalibrationMs(Number(e.target.value))} />
          <div className="sync-actions">
            <button onClick={() => setCursorCalibrationMs(Math.round(60000 / (score?.bpm || 76)))}>紅線延後一拍</button>
            <button onClick={() => setCursorCalibrationMs(0)}>重設</button>
          </div>
          <small>紅線先到、聲音後到：往右調。以目前速度，一拍約 {Math.round(60000 / (score?.bpm || 76))} ms。</small>
        </div>
      </aside>
    </main>

    <footer className="transport">
      <button className="play" onClick={() => isPlaying ? pause() : schedule(currentTime >= (score?.duration || 0) ? 0 : currentTime)} disabled={!score || (timbre === 'piano' && pianoStatus === 'loading')}>{timbre === 'piano' && pianoStatus === 'loading' ? '…' : isPlaying ? 'Ⅱ' : '▶'}</button>
      <span className="time">{formatTime(currentTime)}</span>
      <input className="timeline" type="range" min="0" max={score?.duration || 1} step="0.01" value={currentTime} onChange={e => seek(e.target.value)} />
      <span className="time">{formatTime(score?.duration)}</span>
      <div className="master-volume" title="總音量">
        <span>{masterVolume === 0 ? '🔇' : '🔊'}</span>
        <input type="range" min="0" max="1" step="0.01" value={masterVolume} onChange={e => changeMasterVolume(e.target.value)} aria-label="總音量" />
        <output>{Math.round(masterVolume * 100)}</output>
      </div>
    </footer>
  </div>;
}

createRoot(document.getElementById('root')).render(<App />);
