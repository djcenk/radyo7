import React, { useCallback, useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  Play,
  Pause,
  Volume2,
  VolumeX,
  Radio,
  Zap,
  Globe,
  Database,
  Cpu,
  Monitor,
  Users,
  ChevronRight,
  RefreshCw,
  WifiOff,
  ShieldCheck,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { DEFAULT_BROADCASTERS, type Broadcaster } from './broadcasters';
import { APP_BASE_PATH } from '../basePath';

type NodeType = 'MAIN' | 'BACKUP';
type PlayerStatus = 'idle' | 'loading' | 'playing' | 'error' | 'stalled' | 'reconnecting';

interface BroadcasterHealth {
  main: boolean;
  backup: boolean;
  online: boolean;
}

const DEFAULT_BUFFER_SECONDS = 15;
const BUFFER_STORAGE_KEY = 'radyo7_target_buffer';
const BUFFER_PRESETS = [5, 15, 30, 60];

function getInitialBuffer(): number {
  try {
    const saved = localStorage.getItem(BUFFER_STORAGE_KEY);
    if (saved) {
      const parsed = Number(saved);
      if (Number.isFinite(parsed) && parsed >= 5 && parsed <= 60) {
        return parsed;
      }
    }
  } catch {
    // Ignore storage errors
  }
  return DEFAULT_BUFFER_SECONDS;
}

function getPlaybackUrl(broadcaster: Broadcaster, node: NodeType): string {
  const raw = broadcaster.streams[node].trim();
  // Plain HTTP streams must be played directly. Wrapping them in the HTTPS
  // /api/stream proxy upgrades the URL and the browser blocks the media.
  if (/^http:\/\//i.test(raw)) {
    return raw;
  }
  return `${APP_BASE_PATH}/api/stream/${encodeURIComponent(broadcaster.id)}/${node.toLowerCase()}/playlist.m3u8`;
}

type AudioSlot = 'A' | 'B';

function otherSlot(slot: AudioSlot): AudioSlot {
  return slot === 'A' ? 'B' : 'A';
}

function bufferedAhead(audio: HTMLAudioElement): number {
  const t = audio.currentTime;
  for (let i = 0; i < audio.buffered.length; i += 1) {
    const start = audio.buffered.start(i);
    const end = audio.buffered.end(i);
    if (t >= start - 0.05 && t <= end) return Math.max(0, end - t);
    if (start > t + 0.05) return 0;
  }
  return 0;
}

function positionIsBuffered(audio: HTMLAudioElement, time: number): boolean {
  for (let i = 0; i < audio.buffered.length; i += 1) {
    const start = audio.buffered.start(i);
    const end = audio.buffered.end(i);
    if (time >= start && time <= end - 0.15) return true;
  }
  return false;
}

const EARLY_SWITCH_SECONDS = 3;
const STANDBY_READY_SECONDS = 2;
const PROMOTE_COOLDOWN_MS = 4000;
const EDGE_STARVE_SECONDS = 1;

// Play behind the live edge so the forward buffer is not stuck at ~0.1s.
// Count-based sync collapses when the playlist target duration is tiny.
function liveHoldSeconds(bufferSec: number): number {
  return Math.min(10, Math.max(6, Math.min(bufferSec, 10)));
}

function applyLiveHold(hls: Hls, bufferSec: number, standby: boolean, hold = liveHoldSeconds(bufferSec)) {
  hls.config.maxBufferLength = bufferSec;
  hls.config.maxMaxBufferLength = Math.max(bufferSec * 2, 60);
  hls.config.liveSyncDuration = hold;
  hls.config.liveMaxLatencyDuration = Math.max(bufferSec, hold + 4);
  hls.config.backBufferLength = 90;
  hls.config.liveDurationInfinity = true;
  void standby;
}

function createPlayerHls(bufferSec: number, standby: boolean): Hls {
  const hold = liveHoldSeconds(bufferSec);
  return new Hls({
    maxBufferLength: bufferSec,
    maxMaxBufferLength: Math.max(bufferSec * 2, 60),
    liveSyncDuration: hold,
    liveMaxLatencyDuration: Math.max(bufferSec, hold + 4),
    liveDurationInfinity: true,
    backBufferLength: 90,
    lowLatencyMode: false,
    enableWorker: true,
    highBufferWatchdogPeriod: 3,
    maxBufferHole: 2.0,
    nudgeOffset: 0.25,
    nudgeMaxRetry: standby ? 4 : 15,
    manifestLoadingMaxRetry: standby ? 0 : 2,
    manifestLoadingRetryDelay: 500,
    levelLoadingMaxRetry: standby ? 1 : 6,
    levelLoadingRetryDelay: 1000,
    fragLoadingMaxRetry: standby ? 2 : 8,
    fragLoadingRetryDelay: 1000,
  });
}

function applyHlsRole(hls: Hls, bufferSec: number, standby: boolean) {
  applyLiveHold(hls, bufferSec, standby);
}

function holdPlayerOffLiveEdge(
  audio: HTMLAudioElement,
  hold: number,
  minAhead = EDGE_STARVE_SECONDS
): boolean {
  if (bufferedAhead(audio) >= minAhead) return false;
  if (audio.seekable.length === 0) return false;
  const end = audio.seekable.end(audio.seekable.length - 1);
  const target = Math.max(audio.seekable.start(0), end - hold);
  if (audio.currentTime <= target + 0.75) return false;
  if (!positionIsBuffered(audio, target)) return false;
  try {
    audio.currentTime = target;
    return true;
  } catch {
    return false;
  }
}

function slotHasWarmAudio(audio: HTMLAudioElement): boolean {
  return audio.readyState >= 2 && bufferedAhead(audio) >= STANDBY_READY_SECONDS;
}

// Playback uses the stream URL directly in the browser. The Coolify host often
// cannot reach the primary origin, so a server-side fetch of playlist.m3u8
// reports a false OFFLINE while the listener is on air. Probe from the client.
async function probePlaylist(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (!res.ok) return false;
    const text = await res.text();
    if (!text.includes('#EXTM3U')) return false;

    const variant = text
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith('#') && /\.m3u8(\?|$)/i.test(line));

    if (!variant) {
      return text.includes('#EXTINF');
    }

    const mediaUrl = new URL(variant, url).toString();
    const mediaController = new AbortController();
    const mediaTimer = window.setTimeout(() => mediaController.abort(), 6000);
    try {
      const mediaRes = await fetch(mediaUrl, {
        cache: 'no-store',
        signal: mediaController.signal,
      });
      if (!mediaRes.ok) return false;
      const media = await mediaRes.text();
      return media.includes('#EXTM3U') && media.includes('#EXTINF');
    } finally {
      window.clearTimeout(mediaTimer);
    }
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

export default function App() {
  const audioRef = useRef<HTMLAudioElement>(null);
  const audioBRef = useRef<HTMLAudioElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const hlsBRef = useRef<Hls | null>(null);
  const audibleSlotRef = useRef<AudioSlot>('A');
  const slotMetaRef = useRef<Record<AudioSlot, { url: string; node: NodeType } | null>>({
    A: null,
    B: null,
  });
  const standbyGaveUpRef = useRef<string | null>(null);
  const lastPromoteAtRef = useRef(0);
  const lastFragBufferedAtRef = useRef<Record<AudioSlot, number>>({ A: 0, B: 0 });
  const lastMediaRecoverAtRef = useRef<Record<AudioSlot, number>>({ A: 0, B: 0 });
  const pendingSwitchRef = useRef<{ node: NodeType; shouldPlay: boolean } | null>(null);
  const failoverRef = useRef<(trigger: 'low' | 'stall') => boolean>(() => false);
  const edgeStarveSinceRef = useRef<number | null>(null);
  const lastEdgeNudgeAtRef = useRef(0);
  const playSessionIdRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const statusClearTimerRef = useRef<number | null>(null);

  const [broadcasters, setBroadcasters] = useState<Broadcaster[]>(DEFAULT_BROADCASTERS);
  const [currentBroadcaster, setCurrentBroadcaster] = useState<Broadcaster | null>(
    DEFAULT_BROADCASTERS[0] ?? null
  );
  const [isPlaying, setIsPlaying] = useState(false);
  const [activeNode, setActiveNode] = useState<NodeType>('MAIN');
  const [bufferLevel, setBufferLevel] = useState(0);
  const [bufferedSeconds, setBufferedSeconds] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [volume, setVolume] = useState(0.8);
  const [isMuted, setIsMuted] = useState(false);
  const [status, setStatus] = useState<PlayerStatus>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [targetBuffer, setTargetBuffer] = useState<number>(getInitialBuffer);
  const [broadcasterStatus, setBroadcasterStatus] = useState<Record<string, BroadcasterHealth>>({});
  const [isRefreshingStatus, setIsRefreshingStatus] = useState(false);
  const [systemTime, setSystemTime] = useState(() =>
    new Date().toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  );

  // Add/Remove Broadcaster UI State
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newMainUrl, setNewMainUrl] = useState('');
  const [newBackupUrl, setNewBackupUrl] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [broadcasterToDelete, setBroadcasterToDelete] = useState<Broadcaster | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const isMutedRef = useRef(isMuted);
  isMutedRef.current = isMuted;
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const activeNodeRef = useRef(activeNode);
  activeNodeRef.current = activeNode;

  const targetBufferRef = useRef(targetBuffer);
  targetBufferRef.current = targetBuffer;

  const currentBroadcasterRef = useRef(currentBroadcaster);
  currentBroadcasterRef.current = currentBroadcaster;

  const clearTimers = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (statusClearTimerRef.current !== null) {
      window.clearTimeout(statusClearTimerRef.current);
      statusClearTimerRef.current = null;
    }
  }, []);

  const destroySlot = useCallback((slot: AudioSlot) => {
    const hls = slot === 'A' ? hlsRef.current : hlsBRef.current;
    if (hls) {
      try {
        hls.removeAllListeners();
        hls.stopLoad();
        hls.detachMedia();
        hls.destroy();
      } catch {
        // Ignore teardown errors
      }
      if (slot === 'A') hlsRef.current = null;
      else hlsBRef.current = null;
    }

    const audio = slot === 'A' ? audioRef.current : audioBRef.current;
    if (audio) {
      audio.pause();
      audio.muted = true;
      audio.volume = 0;
      audio.removeAttribute('src');
      audio.load();
    }
    slotMetaRef.current[slot] = null;
  }, []);

  const teardownPlayer = useCallback(() => {
    clearTimers();
    destroySlot('A');
    destroySlot('B');
    audibleSlotRef.current = 'A';
    setBufferLevel(0);
    setBufferedSeconds(0);
    setCurrentTime(0);
  }, [clearTimers, destroySlot]);

  const audibleAudio = useCallback(() => {
    return audibleSlotRef.current === 'A' ? audioRef.current : audioBRef.current;
  }, []);

  const applyOutputGain = useCallback(() => {
    const audible = audibleSlotRef.current === 'A' ? audioRef.current : audioBRef.current;
    const warm = audibleSlotRef.current === 'A' ? audioBRef.current : audioRef.current;
    if (warm) {
      warm.muted = true;
      warm.volume = 0;
    }
    if (audible) {
      const muted = isMutedRef.current || volumeRef.current === 0;
      audible.muted = muted;
      audible.volume = muted ? 0 : volumeRef.current;
    }
  }, []);

  const broadcastersRef = useRef(broadcasters);
  broadcastersRef.current = broadcasters;

  const [playerEpoch, setPlayerEpoch] = useState(0);

  const fetchBroadcasterStatus = useCallback(async (_force = false) => {
    if (_force) standbyGaveUpRef.current = null;
    setIsRefreshingStatus(true);
    try {
      const list = broadcastersRef.current;
      const entries = await Promise.all(
        list.map(async (broadcaster) => {
          const main = await probePlaylist(broadcaster.streams.MAIN);
          const backup =
            broadcaster.streams.BACKUP === broadcaster.streams.MAIN
              ? main
              : await probePlaylist(broadcaster.streams.BACKUP);
          return [
            broadcaster.id,
            { main, backup, online: main || backup },
          ] as const;
        })
      );
      setBroadcasterStatus(Object.fromEntries(entries));
    } catch {
      // Ignore transient status poll errors
    } finally {
      setIsRefreshingStatus(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setSystemTime(
        new Date().toLocaleTimeString('tr-TR', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        })
      );
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Status playlists are probed once on load, then five more times a minute
  // apart, then the timer is cleared. Offline Wowza URLs must not be polled
  // forever. Playback uses HLS.js and is not driven by this timer.
  useEffect(() => {
    let cancelled = false;
    const timers: number[] = [];

    const run = () => {
      if (!cancelled) void fetchBroadcasterStatus(false);
    };

    run();
    for (let tick = 1; tick <= 5; tick += 1) {
      timers.push(window.setTimeout(run, tick * 60_000));
    }

    return () => {
      cancelled = true;
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [fetchBroadcasterStatus]);

  // Muted standby player for the other redundancy node. Attaches only after a
  // listener probe says that node is online, and a fatal error gives up so an
  // offline playlist is not retried outside the status probe budget.
  useEffect(() => {
    const broadcaster = currentBroadcaster;
    if (!broadcaster || broadcaster.streams.MAIN === broadcaster.streams.BACKUP) {
      destroySlot(otherSlot(audibleSlotRef.current));
      return;
    }

    const otherNode: NodeType = activeNode === 'MAIN' ? 'BACKUP' : 'MAIN';
    const health = broadcasterStatus[broadcaster.id];
    const otherOnline = otherNode === 'MAIN' ? health?.main === true : health?.backup === true;
    const url = getPlaybackUrl(broadcaster, otherNode);
    const warm = otherSlot(audibleSlotRef.current);
    const warmMeta = slotMetaRef.current[warm];

    if (!otherOnline || standbyGaveUpRef.current === url) {
      if (warmMeta?.url === url) destroySlot(warm);
      return;
    }

    const audio = warm === 'A' ? audioRef.current : audioBRef.current;

    if (warmMeta?.url === url) {
      if (audio) {
        audio.muted = true;
        audio.volume = 0;
        if (audio.paused) void audio.play().catch(() => {});
      }
      return;
    }

    destroySlot(warm);
    if (!audio) return;

    audio.muted = true;
    audio.volume = 0;
    slotMetaRef.current[warm] = { url, node: otherNode };
    const giveUp = () => {
      standbyGaveUpRef.current = url;
      destroySlot(warm);
    };

    if (Hls.isSupported()) {
      const hls = createPlayerHls(targetBufferRef.current, true);
      if (warm === 'A') hlsRef.current = hls;
      else hlsBRef.current = hls;
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (slotMetaRef.current[warm]?.url !== url) return;
        audio.muted = true;
        audio.volume = 0;
        void audio.play().catch(() => {});
      });
      hls.on(Hls.Events.FRAG_BUFFERED, () => {
        if (slotMetaRef.current[warm]?.url !== url) return;
        lastFragBufferedAtRef.current[warm] = Date.now();
        holdPlayerOffLiveEdge(audio, liveHoldSeconds(targetBufferRef.current), STANDBY_READY_SECONDS);
        failoverRef.current('low');
      });
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (!data.fatal) return;
        giveUp();
      });
      hls.loadSource(url);
      hls.attachMedia(audio);
      return;
    }

    if (audio.canPlayType('application/vnd.apple.mpegurl')) {
      audio.src = url;
      const onReady = () => {
        audio.muted = true;
        audio.volume = 0;
        void audio.play().catch(() => {});
      };
      const onError = () => giveUp();
      audio.addEventListener('canplay', onReady, { once: true });
      audio.addEventListener('error', onError, { once: true });
    }
  }, [activeNode, broadcasterStatus, currentBroadcaster, destroySlot, playerEpoch]);

  const tryPromoteWarm = useCallback(
    (node: NodeType, shouldPlay: boolean, keepPrevious: boolean) => {
      const broadcaster = currentBroadcasterRef.current;
      if (!broadcaster) return false;
      const warm = otherSlot(audibleSlotRef.current);
      const meta = slotMetaRef.current[warm];
      const audio = warm === 'A' ? audioRef.current : audioBRef.current;
      if (!meta || meta.node !== node || !audio) return false;
      if (meta.url !== getPlaybackUrl(broadcaster, node)) return false;

      const bufferSec = targetBufferRef.current;
      holdPlayerOffLiveEdge(audio, liveHoldSeconds(bufferSec), STANDBY_READY_SECONDS);
      if (!slotHasWarmAudio(audio)) return false;

      const previous = audibleSlotRef.current;
      const previousAudio = previous === 'A' ? audioRef.current : audioBRef.current;
      const previousHls = previous === 'A' ? hlsRef.current : hlsBRef.current;

      // Start the warm player before the audible one is muted or stopped.
      if (shouldPlay && audio.paused) {
        void audio.play().catch(() => {});
      }
      if (shouldPlay && audio.paused && audio.readyState < 2) return false;

      if (previousHls) previousHls.removeAllListeners();

      audibleSlotRef.current = warm;
      lastPromoteAtRef.current = Date.now();
      pendingSwitchRef.current = null;
      setActiveNode(node);
      applyOutputGain();

      const promotedHlsEarly = warm === 'A' ? hlsRef.current : hlsBRef.current;
      if (promotedHlsEarly) applyHlsRole(promotedHlsEarly, bufferSec, false);
      if (previousHls) applyHlsRole(previousHls, bufferSec, true);

      if (shouldPlay) {
        audio
          .play()
          .then(() => {
            setIsPlaying(true);
            setStatus('playing');
            setErrorMessage(null);
          })
          .catch(() => {
            setIsPlaying(false);
            setStatus('idle');
          });
      }

      const promotedHls = warm === 'A' ? hlsRef.current : hlsBRef.current;
      if (promotedHls) {
        promotedHls.removeAllListeners();
        promotedHls.on(Hls.Events.FRAG_BUFFERED, () => {
          lastFragBufferedAtRef.current[warm] = Date.now();
        });
        promotedHls.on(Hls.Events.ERROR, (_evt, data) => {
          if (!data.fatal) return;
          if (activeNodeRef.current !== node) return;
          const current = currentBroadcasterRef.current;
          if (!current) return;
          const back: NodeType = node === 'MAIN' ? 'BACKUP' : 'MAIN';
          standbyGaveUpRef.current = getPlaybackUrl(current, node);
          if (
            current.streams.MAIN !== current.streams.BACKUP &&
            tryPromoteRef.current(back, shouldPlay, false)
          ) {
            setErrorMessage(
              `${current.name} bağlantısı koptu. Diğer sunucuya geçiliyor...`
            );
            return;
          }
          loadStreamRef.current(current, back, shouldPlay);
        });
      }

      if (!keepPrevious) {
        const failedUrl = slotMetaRef.current[previous]?.url;
        if (failedUrl) standbyGaveUpRef.current = failedUrl;
        destroySlot(previous);
      } else if (previousAudio) {
        previousAudio.muted = true;
        previousAudio.volume = 0;
        if (previousAudio.paused) void previousAudio.play().catch(() => {});
        if (previousHls) {
          const prevUrl = slotMetaRef.current[previous]?.url;
          previousHls.on(Hls.Events.ERROR, (_evt, data) => {
            if (!data.fatal) return;
            if (prevUrl) standbyGaveUpRef.current = prevUrl;
            destroySlot(previous);
          });
          previousHls.on(Hls.Events.FRAG_BUFFERED, () => {
            lastFragBufferedAtRef.current[previous] = Date.now();
            failoverRef.current('low');
          });
        }
      }

      return true;
    },
    [applyOutputGain, destroySlot]
  );

  const tryPromoteRef = useRef(tryPromoteWarm);
  tryPromoteRef.current = tryPromoteWarm;

  const considerFailover = useCallback(
    (trigger: 'low' | 'stall') => {
      const pending = pendingSwitchRef.current;
      const broadcaster = currentBroadcasterRef.current;
      if (!broadcaster || broadcaster.streams.MAIN === broadcaster.streams.BACKUP) return false;
      if (!pending && !isPlayingRef.current) return false;
      if (!pending && Date.now() - lastPromoteAtRef.current < PROMOTE_COOLDOWN_MS) return false;

      const audible = audibleSlotRef.current === 'A' ? audioRef.current : audioBRef.current;
      if (!audible) return false;
      const ahead = bufferedAhead(audible);
      const node: NodeType = pending?.node ?? (activeNodeRef.current === 'MAIN' ? 'BACKUP' : 'MAIN');
      const warm = otherSlot(audibleSlotRef.current);
      const warmAudio = warm === 'A' ? audioRef.current : audioBRef.current;
      if (warmAudio) {
        holdPlayerOffLiveEdge(warmAudio, liveHoldSeconds(targetBufferRef.current), STANDBY_READY_SECONDS);
        if (warmAudio.paused) void warmAudio.play().catch(() => {});
      }

      if (!pending) {
        const starving = ahead < EARLY_SWITCH_SECONDS;
        if (trigger === 'low' && !starving) return false;
      }

      const switched = tryPromoteWarm(node, pending?.shouldPlay ?? true, true);
      if (!switched) return false;
      if (!pending) {
        setErrorMessage(
          node === 'BACKUP'
            ? `${broadcaster.name} ara belleği azaldı. Yedek sunucuya geçiliyor...`
            : `${broadcaster.name} ara belleği azaldı. Ana sunucuya geçiliyor...`
        );
      } else {
        setErrorMessage(`Manuel geçiş: ${node === 'MAIN' ? 'Ana Sunucu' : 'Yedek Sunucu'}`);
      }
      return true;
    },
    [tryPromoteWarm]
  );
  failoverRef.current = considerFailover;

  const nudgeSlotOffLiveEdge = useCallback((slot: AudioSlot, requireStarveDelay: boolean) => {
    const audio = slot === 'A' ? audioRef.current : audioBRef.current;
    const hls = slot === 'A' ? hlsRef.current : hlsBRef.current;
    if (!audio || !hls || audio.paused) return;
    const ahead = bufferedAhead(audio);
    const dataArriving = audio.readyState >= 2 && audio.networkState !== HTMLMediaElement.NETWORK_NO_SOURCE;
    if (ahead >= EDGE_STARVE_SECONDS || !dataArriving) {
      if (slot === audibleSlotRef.current && ahead >= EDGE_STARVE_SECONDS) {
        edgeStarveSinceRef.current = null;
      }
      return;
    }
    const now = Date.now();
    if (requireStarveDelay) {
      if (edgeStarveSinceRef.current == null) {
        edgeStarveSinceRef.current = now;
        return;
      }
      if (now - edgeStarveSinceRef.current < 2500) return;
      if (now - lastEdgeNudgeAtRef.current < 8000) return;
    }

    const bufferSec = targetBufferRef.current;
    const hold = Math.min(10, Math.max(liveHoldSeconds(bufferSec), 8));
    applyLiveHold(hls, bufferSec, slot !== audibleSlotRef.current, hold);
    if (requireStarveDelay) lastEdgeNudgeAtRef.current = now;
    holdPlayerOffLiveEdge(audio, hold);
  }, []);

  const nudgeActiveOffLiveEdge = useCallback(() => {
    if (!isPlayingRef.current) return;
    nudgeSlotOffLiveEdge(audibleSlotRef.current, true);
    nudgeSlotOffLiveEdge(otherSlot(audibleSlotRef.current), false);
    for (const slot of ['A', 'B'] as AudioSlot[]) {
      const hls = slot === 'A' ? hlsRef.current : hlsBRef.current;
      const audio = slot === 'A' ? audioRef.current : audioBRef.current;
      if (!hls || !audio || audio.paused) continue;
      const lastFrag = lastFragBufferedAtRef.current[slot];
      if (!lastFrag || Date.now() - lastFrag < 12000) continue;
      if (Date.now() - lastMediaRecoverAtRef.current[slot] < 15000) continue;
      lastMediaRecoverAtRef.current[slot] = Date.now();
      try {
        hls.recoverMediaError();
        hls.startLoad();
      } catch {
        // Ignore recover races while the instance is tearing down.
      }
    }
  }, [nudgeSlotOffLiveEdge]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      const audio = audibleSlotRef.current === 'A' ? audioRef.current : audioBRef.current;
      if (!audio || audio.paused) return;
      const ahead = bufferedAhead(audio);
      if (ahead < EARLY_SWITCH_SECONDS || pendingSwitchRef.current) {
        failoverRef.current(ahead < 0.4 ? 'stall' : 'low');
      }
      nudgeActiveOffLiveEdge();
    }, 400);
    return () => window.clearInterval(timer);
  }, [nudgeActiveOffLiveEdge]);
  const loadStreamRef = useRef<
    (
      broadcaster: Broadcaster,
      node: NodeType,
      shouldPlay: boolean,
      existingSessionId?: number,
      reconnectAttempt?: number
    ) => void
  >(() => {});

  const loadStream = useCallback(
    (
      broadcaster: Broadcaster,
      node: NodeType,
      shouldPlay: boolean,
      existingSessionId?: number,
      reconnectAttempt = 0
    ) => {
      const sessionId = existingSessionId ?? ++playSessionIdRef.current;
      if (existingSessionId === undefined) {
        pendingSwitchRef.current = null;
        teardownPlayer();
        setPlayerEpoch((n) => n + 1);
      } else {
        destroySlot(audibleSlotRef.current);
      }
      audibleSlotRef.current = existingSessionId === undefined ? 'A' : audibleSlotRef.current;
      const slot = audibleSlotRef.current;
      const audio = slot === 'A' ? audioRef.current : audioBRef.current;
      if (!audio) return;

      setActiveNode(node);
      setStatus(reconnectAttempt > 0 ? 'reconnecting' : shouldPlay ? 'loading' : 'idle');

      const streamUrl = getPlaybackUrl(broadcaster, node);
      const bufferSec = targetBufferRef.current;

      let hasPlayedInSession = false;
      let mediaRecoveries = 0;
      let networkRecoveries = 0;
      let handledFailure = false;

      const handleNodeFailure = (reasonMessage?: string) => {
        if (handledFailure || sessionId !== playSessionIdRef.current) return;
        handledFailure = true;

        const hasDistinctBackup = broadcaster.streams.BACKUP !== broadcaster.streams.MAIN;
        const otherNode: NodeType = node === 'MAIN' ? 'BACKUP' : 'MAIN';

        if (hasDistinctBackup && tryPromoteWarm(otherNode, shouldPlay, false)) {
          setErrorMessage(
            node === 'MAIN'
              ? `${broadcaster.name} ana sunucu yanıt vermedi. Yedek sunucuya geçiliyor...`
              : `${broadcaster.name} yedek sunucu yanıt vermedi. Ana sunucuya geçiliyor...`
          );
          return;
        }

        if (node === 'MAIN' && hasDistinctBackup) {
          standbyGaveUpRef.current = getPlaybackUrl(broadcaster, 'MAIN');
          setErrorMessage(`${broadcaster.name} ana sunucu yanıt vermedi. Yedek sunucuya geçiliyor...`);
          loadStream(broadcaster, 'BACKUP', shouldPlay, sessionId, reconnectAttempt);
          return;
        }

        if (shouldPlay && hasPlayedInSession && reconnectAttempt < 12) {
          const nextAttempt = reconnectAttempt + 1;
          const retryDelay = Math.min(2000 + nextAttempt * 1000, 8000);
          setStatus('reconnecting');
          setErrorMessage(
            `${broadcaster.name} bağlantısı koptu. Yeniden bağlanılıyor (${nextAttempt})...`
          );

          reconnectTimerRef.current = window.setTimeout(() => {
            if (sessionId !== playSessionIdRef.current) return;
            loadStream(broadcaster, 'MAIN', true, sessionId, nextAttempt);
          }, retryDelay);
          return;
        }

        teardownPlayer();
        setIsPlaying(false);
        setStatus('error');
        setErrorMessage(
          reasonMessage || `${broadcaster.name} yayını şu anda çevrimdışı (akış bulunamadı).`
        );
        fetchBroadcasterStatus(true);
      };

      slotMetaRef.current[slot] = { url: streamUrl, node };

      if (Hls.isSupported()) {
        const hls = createPlayerHls(bufferSec, false);
        if (slot === 'A') hlsRef.current = hls;
        else hlsBRef.current = hls;

        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          if (sessionId !== playSessionIdRef.current) return;
          setErrorMessage(null);
          if (shouldPlay) {
            applyOutputGain();
            audio
              .play()
              .then(() => {
                if (sessionId !== playSessionIdRef.current) return;
                hasPlayedInSession = true;
                setIsPlaying(true);
                setStatus('playing');
                setErrorMessage(null);
              })
              .catch(() => {
                if (sessionId !== playSessionIdRef.current) return;
                setIsPlaying(false);
                setStatus('idle');
                setErrorMessage(
                  'Tarayıcı otomatik oynatmayı engelledi. Başlatmak için Play butonuna basın.'
                );
              });
          } else {
            setStatus('idle');
          }
        });

        hls.on(Hls.Events.FRAG_BUFFERED, () => {
          if (sessionId !== playSessionIdRef.current) return;
          lastFragBufferedAtRef.current[slot] = Date.now();
          const ahead = bufferedAhead(audio);
          setBufferedSeconds(ahead);
          setBufferLevel(Math.min((ahead / targetBufferRef.current) * 100, 100));
          if (
            audibleSlotRef.current === slot &&
            (ahead < EARLY_SWITCH_SECONDS || pendingSwitchRef.current)
          ) {
            failoverRef.current('low');
          }
        });

        hls.on(Hls.Events.ERROR, (_, data) => {
          if (sessionId !== playSessionIdRef.current) return;

          const httpCode = data.response?.code;
          const isHttpNotFound = httpCode === 404 || httpCode === 410;

          if (
            !data.fatal &&
            isHttpNotFound &&
            (data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||
              data.details === Hls.ErrorDetails.LEVEL_LOAD_ERROR)
          ) {
            handleNodeFailure();
            return;
          }

          if (!data.fatal) {
            if (data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR && isPlayingRef.current) {
              if (failoverRef.current('stall')) return;
              setStatus('stalled');
            }
            return;
          }

          if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < 2) {
            mediaRecoveries += 1;
            hls.recoverMediaError();
            return;
          }

          if (
            data.type === Hls.ErrorTypes.NETWORK_ERROR &&
            !isHttpNotFound &&
            hasPlayedInSession &&
            networkRecoveries < 2
          ) {
            networkRecoveries += 1;
            setStatus('stalled');
            setErrorMessage('Ağ dalgalanması algılandı, akış korunuyor...');
            hls.startLoad();
            return;
          }

          handleNodeFailure();
        });

        hls.loadSource(streamUrl);
        hls.attachMedia(audio);
      } else if (audio.canPlayType('application/vnd.apple.mpegurl')) {
        audio.src = streamUrl;
        applyOutputGain();
        const onCanPlay = () => {
          if (sessionId !== playSessionIdRef.current) return;
          if (shouldPlay) {
            audio
              .play()
              .then(() => {
                if (sessionId !== playSessionIdRef.current) return;
                hasPlayedInSession = true;
                setIsPlaying(true);
                setStatus('playing');
                setErrorMessage(null);
              })
              .catch(() => {
                if (sessionId !== playSessionIdRef.current) return;
                setIsPlaying(false);
                setStatus('idle');
              });
          }
        };
        const onNativeError = () => {
          if (sessionId !== playSessionIdRef.current) return;
          handleNodeFailure();
        };
        audio.addEventListener('canplay', onCanPlay, { once: true });
        audio.addEventListener('error', onNativeError, { once: true });
      } else {
        setStatus('error');
        setIsPlaying(false);
        setErrorMessage('Tarayıcınız HLS canlı yayın akışını desteklemiyor.');
      }
    },
    [applyOutputGain, destroySlot, fetchBroadcasterStatus, teardownPlayer, tryPromoteWarm]
  );
  loadStreamRef.current = loadStream;

  // Load persisted broadcasters from backend on mount
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${APP_BASE_PATH}/api/broadcasters`, { cache: 'no-store' });
        if (res.ok && !cancelled) {
          const data = await res.json();
          if (Array.isArray(data?.broadcasters)) {
            setBroadcasters(data.broadcasters);
            const first = data.broadcasters[0] ?? null;
            setCurrentBroadcaster(first);
            if (first) {
              loadStream(first, 'MAIN', false);
            }
            return;
          }
        }
      } catch {
        // Fallback to default list
      }
      if (!cancelled && DEFAULT_BROADCASTERS[0]) {
        loadStream(DEFAULT_BROADCASTERS[0], 'MAIN', false);
      }
    })();

    return () => {
      cancelled = true;
      playSessionIdRef.current += 1;
      teardownPlayer();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(BUFFER_STORAGE_KEY, String(targetBuffer));
    } catch {
      // Ignore storage errors
    }

    const audibleHls = audibleSlotRef.current === 'A' ? hlsRef.current : hlsBRef.current;
    if (audibleHls) {
      applyLiveHold(audibleHls, targetBuffer, false);
    }
    const warmHls = audibleSlotRef.current === 'A' ? hlsBRef.current : hlsRef.current;
    if (warmHls) {
      applyLiveHold(warmHls, targetBuffer, true);
    }
  }, [targetBuffer]);

  useEffect(() => {
    applyOutputGain();
  }, [applyOutputGain, isMuted, volume, activeNode]);

  useEffect(() => {
    const elements = [audioRef.current, audioBRef.current].filter(
      (el): el is HTMLAudioElement => el !== null
    );

    const updateBuffer = (event: Event) => {
      const audio = event.currentTarget as HTMLAudioElement;
      if (audio !== audibleAudio()) return;
      const ahead = bufferedAhead(audio);
      setBufferedSeconds(ahead);
      setBufferLevel(Math.min((ahead / targetBufferRef.current) * 100, 100));
      setCurrentTime(audio.currentTime);
      if (ahead < EARLY_SWITCH_SECONDS || pendingSwitchRef.current) {
        failoverRef.current('low');
      }
    };

    const handlePlaying = (event: Event) => {
      if (event.currentTarget !== audibleAudio()) return;
      setStatus('playing');
      setIsPlaying(true);
      setErrorMessage(null);
    };
    const handleWaiting = (event: Event) => {
      if (event.currentTarget !== audibleAudio()) return;
      if (!isPlayingRef.current) return;
      if (failoverRef.current('stall')) return;
      setStatus('loading');
    };
    const handleStalled = (event: Event) => {
      if (event.currentTarget !== audibleAudio()) return;
      if (!isPlayingRef.current) return;
      if (failoverRef.current('stall')) return;
      setStatus('stalled');
    };
    const handlePause = (event: Event) => {
      const audio = event.currentTarget as HTMLAudioElement;
      if (audio !== audibleAudio()) return;
      const hls = audibleSlotRef.current === 'A' ? hlsRef.current : hlsBRef.current;
      if (audio.getAttribute('src') || hls) {
        setIsPlaying(false);
        setStatus((prev) => (prev === 'error' || prev === 'reconnecting' ? prev : 'idle'));
      }
    };

    for (const audio of elements) {
      audio.addEventListener('timeupdate', updateBuffer);
      audio.addEventListener('playing', handlePlaying);
      audio.addEventListener('waiting', handleWaiting);
      audio.addEventListener('stalled', handleStalled);
      audio.addEventListener('pause', handlePause);
    }

    return () => {
      for (const audio of elements) {
        audio.removeEventListener('timeupdate', updateBuffer);
        audio.removeEventListener('playing', handlePlaying);
        audio.removeEventListener('waiting', handleWaiting);
        audio.removeEventListener('stalled', handleStalled);
        audio.removeEventListener('pause', handlePause);
      }
    };
  }, [audibleAudio]);

  const switchBroadcaster = (broadcaster: Broadcaster) => {
    const isSame = currentBroadcaster?.id === broadcaster.id;
    if (isSame && (status === 'playing' || status === 'loading')) {
      return;
    }

    const shouldAutoPlay = isPlaying || status === 'reconnecting' || status === 'error';
    setCurrentBroadcaster(broadcaster);
    setErrorMessage(null);
    loadStream(broadcaster, 'MAIN', shouldAutoPlay);
  };

  const switchNodeManually = (node: NodeType) => {
    if (!currentBroadcaster) return;
    if (activeNode === node && status !== 'error') return;

    const shouldPlay = isPlaying || status === 'reconnecting' || status === 'error';
    if (tryPromoteWarm(node, shouldPlay, true)) {
      setErrorMessage(`Manuel geçiş: ${node === 'MAIN' ? 'Ana Sunucu' : 'Yedek Sunucu'}`);
    } else {
      const url = getPlaybackUrl(currentBroadcaster, node);
      const health = broadcasterStatus[currentBroadcaster.id];
      const online = node === 'MAIN' ? health?.main === true : health?.backup === true;
      const distinct = currentBroadcaster.streams.MAIN !== currentBroadcaster.streams.BACKUP;
      if (distinct && (online || health === undefined) && standbyGaveUpRef.current !== url && (shouldPlay || status === 'playing')) {
        pendingSwitchRef.current = { node, shouldPlay: true };
        setErrorMessage(
          node === 'MAIN'
            ? 'Ana sunucu hazırlanıyor, yayın kesilmeden geçilecek...'
            : 'Yedek sunucu hazırlanıyor, yayın kesilmeden geçilecek...'
        );
      } else if (!shouldPlay && status !== 'playing') {
        pendingSwitchRef.current = null;
        loadStream(currentBroadcaster, node, shouldPlay);
        setErrorMessage(`Manuel geçiş: ${node === 'MAIN' ? 'Ana Sunucu' : 'Yedek Sunucu'}`);
      } else {
        pendingSwitchRef.current = { node, shouldPlay: true };
        setErrorMessage(
          node === 'MAIN'
            ? 'Ana sunucu hazırlanıyor, yayın kesilmeden geçilecek...'
            : 'Yedek sunucu hazırlanıyor, yayın kesilmeden geçilecek...'
        );
      }
    }
    statusClearTimerRef.current = window.setTimeout(() => {
      setErrorMessage((prev) =>
        prev?.startsWith('Manuel geçiş:') || prev?.includes('hazırlanıyor') ? null : prev
      );
    }, 3000);
  };

  const togglePlay = () => {
    const audio = audibleAudio();
    if (!audio || !currentBroadcaster) return;

    if (isPlaying || status === 'loading' || status === 'reconnecting') {
      playSessionIdRef.current += 1;
      clearTimers();
      audio.pause();
      setIsPlaying(false);
      setStatus('idle');
      return;
    }

    const audibleHls = audibleSlotRef.current === 'A' ? hlsRef.current : hlsBRef.current;
    if (!audibleHls || status === 'error') {
      setErrorMessage(null);
      loadStream(currentBroadcaster, activeNode, true);
      return;
    }

    applyOutputGain();
    const warm = otherSlot(audibleSlotRef.current);
    const warmAudio = warm === 'A' ? audioRef.current : audioBRef.current;
    if (warmAudio?.paused) void warmAudio.play().catch(() => {});
    setStatus('loading');
    audio
      .play()
      .then(() => {
        setIsPlaying(true);
        setStatus('playing');
        setErrorMessage(null);
      })
      .catch(() => {
        loadStream(currentBroadcaster, activeNode, true);
      });
  };

  const handleAddBroadcaster = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const trimmedName = newName.trim();
    const trimmedMain = newMainUrl.trim();
    const trimmedBackup = newBackupUrl.trim();

    if (!trimmedName) {
      setFormError('Yayıncı adı gereklidir.');
      return;
    }

    if (!trimmedMain) {
      setFormError('Primary (Ana) stream linki gereklidir.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await fetch(`${APP_BASE_PATH}/api/broadcasters`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: trimmedName,
          mainUrl: trimmedMain,
          backupUrl: trimmedBackup,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        setFormError(data?.error || 'Yayıncı eklenemedi.');
        return;
      }

      if (Array.isArray(data?.broadcasters)) {
        setBroadcasters(data.broadcasters);
      }

      const added: Broadcaster | undefined = data?.broadcaster;
      setNewName('');
      setNewMainUrl('');
      setNewBackupUrl('');
      setIsAddModalOpen(false);
      fetchBroadcasterStatus(true);

      if (added) {
        setCurrentBroadcaster(added);
        setErrorMessage(null);
        loadStream(added, 'MAIN', isPlayingRef.current);
      }
    } catch {
      setFormError('Sunucu ile bağlantı kurulamadı.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeleteBroadcaster = async (id: string) => {
    setDeletingId(id);
    try {
      const res = await fetch(`${APP_BASE_PATH}/api/broadcasters/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (!res.ok || !Array.isArray(data?.broadcasters)) {
        return;
      }

      const updated: Broadcaster[] = data.broadcasters;
      setBroadcasters(updated);
      setBroadcasterToDelete(null);

      if (currentBroadcasterRef.current?.id === id) {
        const wasPlaying = isPlayingRef.current;
        playSessionIdRef.current += 1;
        teardownPlayer();
        setIsPlaying(false);
        setStatus('idle');
        setErrorMessage(null);

        const nextBroadcaster = updated[0] ?? null;
        setCurrentBroadcaster(nextBroadcaster);
        if (nextBroadcaster) {
          loadStream(nextBroadcaster, 'MAIN', wasPlaying);
        }
      }

      fetchBroadcasterStatus(true);
    } catch {
      // Ignore network errors
    } finally {
      setDeletingId(null);
    }
  };

  const formatTime = (seconds: number) => {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    return `${h > 0 ? h + ':' : ''}${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  };

  const currentHealth = currentBroadcaster ? broadcasterStatus[currentBroadcaster.id] : undefined;
  const sameBackupUrl = currentBroadcaster
    ? currentBroadcaster.streams.MAIN === currentBroadcaster.streams.BACKUP
    : false;

  return (
    <div className="min-h-screen lg:h-screen bg-slate-950 text-slate-200 font-sans flex flex-col lg:overflow-hidden selection:bg-red-500/30">
      <header className="h-16 px-6 md:px-8 border-b border-slate-800 flex items-center justify-between bg-slate-900/50 backdrop-blur-md z-20 shrink-0">
        <div className="flex items-center gap-4">
          <div className="w-10 h-10 bg-red-600 rounded-lg flex items-center justify-center font-extrabold text-white text-xl shadow-lg shadow-red-600/20">
            7
          </div>
          <div>
            <h1 className="text-lg font-bold leading-none tracking-tight text-white">RADYO 7</h1>
            <p className="text-[10px] text-slate-500 uppercase tracking-[0.2em] mt-1 font-semibold">
              Broadcast Control Center
            </p>
          </div>
        </div>

        <div className="flex items-center gap-6">
          <div className="hidden md:flex items-center gap-2 px-3 py-1 bg-red-500/10 border border-red-500/20 rounded-full">
            <div
              className={`w-2 h-2 rounded-full ${
                status === 'playing'
                  ? 'bg-red-500 animate-pulse'
                  : status === 'reconnecting' || status === 'stalled'
                    ? 'bg-amber-500 animate-pulse'
                    : 'bg-slate-600'
              }`}
            />
            <span
              className={`text-[10px] font-bold uppercase ${
                status === 'playing'
                  ? 'text-red-500'
                  : status === 'reconnecting' || status === 'stalled'
                    ? 'text-amber-400'
                    : 'text-slate-500'
              }`}
            >
              {status === 'playing'
                ? 'Live On-Air'
                : status === 'reconnecting'
                  ? 'Reconnecting'
                  : status === 'stalled'
                    ? 'Buffering'
                    : status === 'error'
                      ? 'Offline'
                      : 'Standby'}
            </span>
          </div>
          <div className="text-right border-l border-slate-800 pl-6">
            <p className="text-[10px] text-slate-500 uppercase font-bold tracking-wider">Local Time</p>
            <p className="text-sm font-mono font-medium text-slate-300">{systemTime}</p>
          </div>
        </div>
      </header>

      <main className="flex-1 flex flex-col lg:flex-row gap-6 p-6 lg:overflow-hidden">
        {/* Left Side: Broadcaster Selection & Management */}
        <div className="w-full lg:w-72 flex flex-col gap-4 lg:overflow-y-auto pr-1 pb-2 shrink-0">
          <div className="flex items-center justify-between px-1">
            <h3 className="text-[10px] font-black text-slate-500 uppercase tracking-[0.2em] flex items-center gap-2">
              <Users className="w-3 h-3" />
              Yayıncılar ({broadcasters.length})
            </h3>
            <div className="flex items-center gap-1.5">
              <button
                onClick={() => {
                  setFormError(null);
                  setIsAddModalOpen(true);
                }}
                className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-500 text-white text-[10px] font-bold uppercase tracking-wider transition-colors shadow-sm shadow-red-600/20"
                title="Yeni Yayıncı Ekle"
              >
                <Plus className="w-3 h-3" />
                Ekle
              </button>
              <button
                onClick={() => fetchBroadcasterStatus(true)}
                disabled={isRefreshingStatus}
                title="Yayın durumlarını yenile"
                className="text-slate-500 hover:text-slate-300 transition-colors p-1.5 rounded-lg hover:bg-slate-800/60 border border-slate-800/80"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingStatus ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {broadcasters.length === 0 ? (
            <div className="p-5 rounded-xl border border-dashed border-slate-800 bg-slate-900/30 text-center">
              <p className="text-xs text-slate-400 mb-3">Listede henüz yayıncı yok.</p>
              <button
                onClick={() => {
                  setFormError(null);
                  setIsAddModalOpen(true);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-bold transition-colors"
              >
                <Plus className="w-3.5 h-3.5" />
                Yayıncı Ekle
              </button>
            </div>
          ) : (
            <div className="flex lg:flex-col gap-3 overflow-x-auto lg:overflow-x-visible pb-2 lg:pb-0">
              {broadcasters.map((b) => {
                const health = broadcasterStatus[b.id];
                const isSelected = currentBroadcaster?.id === b.id;
                const isOnline = health?.online;

                return (
                  <div
                    key={b.id}
                    onClick={() => switchBroadcaster(b)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        switchBroadcaster(b);
                      }
                    }}
                    className={`group flex-shrink-0 min-w-[200px] lg:min-w-0 flex items-center justify-between p-4 rounded-xl border transition-all duration-300 cursor-pointer ${
                      isSelected
                        ? 'border-red-500/50 bg-red-500/10 text-white shadow-lg shadow-red-500/5'
                        : 'border-slate-800 bg-slate-900/40 text-slate-400 hover:bg-slate-800/60'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          isSelected && status === 'playing'
                            ? 'bg-red-500 animate-pulse'
                            : isOnline === true
                              ? 'bg-emerald-500'
                              : isOnline === false
                                ? 'bg-slate-700'
                                : 'bg-slate-600'
                        }`}
                      />
                      <div className="text-left min-w-0">
                        <span className="text-sm font-bold tracking-tight block truncate">
                          {b.name}
                        </span>
                        {health !== undefined && (
                          <span
                            className={`text-[9px] font-bold uppercase tracking-wider ${
                              health.online ? 'text-emerald-400' : 'text-slate-500'
                            }`}
                          >
                            {health.online ? 'Online' : 'Offline'}
                          </span>
                        )}
                      </div>
                    </div>

                    <div
                      className="flex items-center gap-1 shrink-0 ml-2"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        onClick={() => setBroadcasterToDelete(b)}
                        className="p-1.5 rounded-lg text-slate-600 hover:text-rose-400 hover:bg-rose-500/10 transition-colors lg:opacity-0 lg:group-hover:opacity-100 focus:opacity-100"
                        title={`${b.name} yayıncısını kaldır`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                      <ChevronRight
                        className={`w-4 h-4 transition-transform ${
                          isSelected ? 'translate-x-0 text-red-400' : '-translate-x-1 opacity-0'
                        }`}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Center: Player & Info */}
        <div className="flex-1 flex flex-col gap-6 lg:overflow-y-auto min-w-0">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-8 flex flex-col items-center justify-center relative overflow-hidden flex-grow shadow-inner shadow-black/20 min-h-[400px]">
            <div className="absolute inset-x-0 bottom-0 top-1/2 opacity-10 pointer-events-none">
              <div className="h-full w-full flex items-end gap-1 px-4">
                {[...Array(24)].map((_, i) => (
                  <motion.div
                    key={i}
                    animate={{
                      height: status === 'playing' ? [10, ((i * 37) % 70) + 18, 10] : 8,
                    }}
                    transition={{
                      repeat: Infinity,
                      duration: 0.45 + (i % 5) * 0.12,
                    }}
                    className="flex-1 bg-slate-400 rounded-t-sm"
                  />
                ))}
              </div>
            </div>

            <div className="relative z-10 w-40 h-40 md:w-48 md:h-48 bg-slate-800 rounded-full border-4 border-slate-700 shadow-2xl flex items-center justify-center mb-8">
              <AnimatePresence mode="wait">
                {status === 'playing' ? (
                  <motion.div
                    key="playing"
                    initial={{ scale: 0.8, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    exit={{ scale: 0.8, opacity: 0 }}
                    className="flex flex-col items-center"
                  >
                    <Radio className="w-20 h-20 text-red-500 mb-2 drop-shadow-glow" />
                    <span className="text-[9px] font-bold text-red-500 tracking-[0.3em] uppercase">
                      On Air
                    </span>
                  </motion.div>
                ) : status === 'error' ? (
                  <motion.div
                    key="error"
                    initial={{ scale: 0.8, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    exit={{ scale: 0.8, opacity: 0 }}
                    className="flex flex-col items-center"
                  >
                    <WifiOff className="w-16 h-16 text-amber-500/80 mb-2" />
                    <span className="text-[9px] font-bold text-amber-400 tracking-[0.3em] uppercase">
                      Offline
                    </span>
                  </motion.div>
                ) : (
                  <motion.div
                    key="idle"
                    initial={{ scale: 0.8, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    className="flex flex-col items-center"
                  >
                    <Radio className="w-20 h-20 text-slate-600" />
                    <span className="text-[9px] font-bold text-slate-500 tracking-[0.3em] uppercase mt-2">
                      {status === 'loading' || status === 'reconnecting' ? 'Connecting' : 'Ready'}
                    </span>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            <div className="text-center z-10 mb-8">
              <h2 className="text-4xl font-black text-white mb-4 tracking-tight">
                {currentBroadcaster ? currentBroadcaster.name : 'Yayıncı Seçilmedi'}
              </h2>

              <AnimatePresence>
                {errorMessage && (
                  <motion.div
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -6 }}
                    className="px-4 py-2 bg-amber-500/10 border border-amber-500/20 rounded-lg text-amber-400 text-xs font-semibold backdrop-blur-sm max-w-md mx-auto"
                  >
                    {errorMessage}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            <div className="flex items-center gap-10 z-10">
              <button
                onClick={() => {
                  const nextMuted = !isMuted;
                  isMutedRef.current = nextMuted;
                  setIsMuted(nextMuted);
                  applyOutputGain();
                }}
                className={`w-12 h-12 rounded-full flex items-center justify-center border border-slate-700 transition-colors ${
                  isMuted
                    ? 'text-red-400 bg-red-400/5 border-red-400/20'
                    : 'text-slate-400 hover:bg-slate-800'
                }`}
                title={isMuted ? 'Sesi Aç' : 'Sessize Al'}
              >
                {isMuted || volume === 0 ? (
                  <VolumeX className="w-6 h-6" />
                ) : (
                  <Volume2 className="w-6 h-6" />
                )}
              </button>

              <button
                onClick={togglePlay}
                disabled={!currentBroadcaster}
                className="w-24 h-24 rounded-full bg-white text-slate-950 flex items-center justify-center shadow-xl hover:scale-105 active:scale-95 transition-all disabled:opacity-40 disabled:hover:scale-100"
                title={isPlaying ? 'Durdur' : 'Oynat / Bağlan'}
              >
                {status === 'loading' || status === 'reconnecting' ? (
                  <div className="w-10 h-10 border-4 border-slate-950 border-t-transparent rounded-full animate-spin" />
                ) : isPlaying ? (
                  <Pause className="w-12 h-12 fill-current" />
                ) : (
                  <Play className="w-12 h-12 fill-current ml-2" />
                )}
              </button>

              <button
                onClick={() =>
                  currentBroadcaster && loadStream(currentBroadcaster, activeNode, true)
                }
                disabled={!currentBroadcaster}
                className="w-12 h-12 rounded-full flex items-center justify-center border border-slate-700 text-slate-400 hover:bg-slate-800 transition-colors disabled:opacity-40"
                title="Akışı Yeniden Bağla"
              >
                <RefreshCw className="w-5 h-5" />
              </button>
            </div>

            <div className="mt-8 w-full max-w-xs px-4 z-10">
              <div className="flex items-center gap-3 bg-slate-950/40 p-3 rounded-2xl border border-slate-800">
                <Volume2 className="w-4 h-4 text-slate-500" />
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.01"
                  value={isMuted ? 0 : volume}
                  onChange={(e) => {
                    const v = parseFloat(e.target.value);
                    volumeRef.current = v;
                    isMutedRef.current = v === 0;
                    setVolume(v);
                    setIsMuted(v === 0);
                    applyOutputGain();
                  }}
                  className="flex-1 h-1.5 bg-slate-800 rounded-full appearance-none cursor-pointer accent-red-500"
                />
              </div>
            </div>
          </div>

          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-lg shadow-black/20">
            <div className="flex justify-between items-end mb-4">
              <div className="flex flex-col">
                <span className="text-[10px] uppercase font-extrabold text-slate-500 mb-1 tracking-widest">
                  Stream Buffer Stability
                </span>
                <span
                  className={`text-sm font-mono font-bold ${
                    bufferLevel > 30 ? 'text-emerald-400' : 'text-amber-400'
                  }`}
                >
                  {Math.round(bufferLevel)}% ({bufferedSeconds.toFixed(1)}s / {targetBuffer}s)
                </span>
              </div>
              <div className="text-right">
                <span className="text-[10px] uppercase font-extrabold text-slate-500 mb-1 tracking-widest">
                  Session Duration
                </span>
                <p className="text-2xl font-mono leading-none font-bold text-slate-200">
                  {formatTime(currentTime)}
                </p>
              </div>
            </div>
            <div className="h-3 w-full bg-slate-800 rounded-full overflow-hidden flex shadow-inner shadow-black/40">
              <motion.div
                initial={{ width: 0 }}
                animate={{ width: `${bufferLevel}%` }}
                className="h-full bg-emerald-500 shadow-[0_0_15px_rgba(16,185,129,0.5)]"
              />
              <div className="h-full bg-emerald-500/20 flex-1" />
            </div>
          </div>
        </div>

        {/* Right Side: Infrastructure Manager */}
        <div className="w-full lg:w-80 flex flex-col gap-6 lg:overflow-y-auto pr-1 shrink-0">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 flex flex-col flex-1 shadow-lg shadow-black/20">
            <h3 className="text-[10px] font-black text-slate-500 uppercase tracking-[0.2em] mb-6 border-b border-slate-800 pb-3 flex items-center gap-2">
              <Database className="w-3 h-3" />
              Redundancy Manager
            </h3>

            <div className="space-y-4">
              <button
                onClick={() => switchNodeManually('MAIN')}
                disabled={!currentBroadcaster}
                className={`w-full text-left p-4 rounded-xl border transition-all duration-300 group disabled:opacity-40 ${
                  activeNode === 'MAIN'
                    ? 'border-emerald-500/30 bg-emerald-500/5 shadow-lg shadow-emerald-500/5'
                    : 'border-slate-800 bg-slate-900/40 hover:bg-slate-800/40 opacity-70'
                }`}
              >
                <div className="flex justify-between items-start mb-2">
                  <span
                    className={`text-[10px] font-bold uppercase tracking-wider ${
                      activeNode === 'MAIN' ? 'text-emerald-500' : 'text-slate-500'
                    }`}
                  >
                    Primary Node
                  </span>
                  <div className="flex items-center gap-1.5">
                    {currentHealth !== undefined && (
                      <span
                        className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase ${
                          currentHealth.main
                            ? 'bg-emerald-500/15 text-emerald-400'
                            : 'bg-rose-500/15 text-rose-400'
                        }`}
                      >
                        {currentHealth.main ? 'Online' : 'Offline'}
                      </span>
                    )}
                    <span
                      className={`px-1.5 py-0.5 rounded text-[9px] font-black uppercase ${
                        activeNode === 'MAIN'
                          ? 'bg-emerald-500 text-slate-950'
                          : 'bg-slate-800 text-slate-500'
                      }`}
                    >
                      {activeNode === 'MAIN' ? 'Active' : 'Standby'}
                    </span>
                  </div>
                </div>
                <p className="text-[10px] font-mono text-slate-400 break-all leading-tight mb-3 line-clamp-1">
                  {currentBroadcaster ? currentBroadcaster.streams.MAIN : '—'}
                </p>
                <div className="flex items-center justify-between text-[10px] text-slate-600 uppercase font-bold">
                  <div className="flex items-center gap-1">
                    <Zap className="w-3 h-3" />
                    <span>Primary</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <Globe className="w-3 h-3" />
                    <span>TR-IX</span>
                  </div>
                </div>
              </button>

              <button
                onClick={() => switchNodeManually('BACKUP')}
                disabled={!currentBroadcaster}
                className={`w-full text-left p-4 rounded-xl border transition-all duration-300 group disabled:opacity-40 ${
                  activeNode === 'BACKUP'
                    ? 'border-amber-500/30 bg-amber-500/5 shadow-lg shadow-amber-500/5'
                    : 'border-slate-800 bg-slate-900/40 hover:bg-slate-800/40 opacity-70'
                }`}
              >
                <div className="flex justify-between items-start mb-2">
                  <span
                    className={`text-[10px] font-bold uppercase tracking-wider ${
                      activeNode === 'BACKUP' ? 'text-amber-500' : 'text-slate-500'
                    }`}
                  >
                    Secondary Node
                  </span>
                  <div className="flex items-center gap-1.5">
                    {currentHealth !== undefined && (
                      <span
                        className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase ${
                          currentHealth.backup
                            ? 'bg-emerald-500/15 text-emerald-400'
                            : 'bg-rose-500/15 text-rose-400'
                        }`}
                      >
                        {currentHealth.backup ? 'Online' : 'Offline'}
                      </span>
                    )}
                    <span
                      className={`px-1.5 py-0.5 rounded text-[9px] font-black uppercase ${
                        activeNode === 'BACKUP'
                          ? 'bg-amber-500 text-slate-950'
                          : 'bg-slate-800 text-slate-500'
                      }`}
                    >
                      {activeNode === 'BACKUP' ? 'Active' : 'Standby'}
                    </span>
                  </div>
                </div>
                <p className="text-[10px] font-mono text-slate-400 break-all leading-tight mb-3 line-clamp-1">
                  {!currentBroadcaster
                    ? '—'
                    : sameBackupUrl
                      ? 'Same as Primary'
                      : currentBroadcaster.streams.BACKUP}
                </p>
                <div className="flex items-center justify-between text-[10px] text-slate-600 uppercase font-bold">
                  <div className="flex items-center gap-1">
                    <Zap className="w-3 h-3" />
                    <span>Failover</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <Globe className="w-3 h-3" />
                    <span>EU-DE</span>
                  </div>
                </div>
              </button>
            </div>

            <div className="mt-auto pt-6">
              <div className="bg-slate-950/50 rounded-xl p-4 border border-slate-800/50">
                <div className="flex items-center gap-3 mb-2">
                  <div className="w-2 h-2 rounded-full bg-blue-500 animate-pulse ring-4 ring-blue-500/20" />
                  <span className="text-[10px] font-black uppercase text-slate-400 tracking-widest">
                    Failover & Drop Shield
                  </span>
                </div>
                <p className="text-[10px] font-bold text-slate-300 flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                  Otomatik Yedek & Kopma Koruması Aktif
                </p>
              </div>
            </div>
          </div>

          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-lg shadow-black/20 shrink-0">
            <h3 className="text-[10px] font-black text-slate-500 uppercase tracking-[0.2em] mb-4 flex items-center gap-2">
              <Cpu className="w-3 h-3" />
              Stream Profile & Buffer
            </h3>

            <div className="mb-4 px-1">
              <div className="flex justify-between items-center mb-2">
                <span className="text-[9px] font-black text-slate-500 uppercase tracking-widest">
                  Buffer Süresi
                </span>
                <span className="text-[10px] font-bold text-red-500">{targetBuffer} sn</span>
              </div>

              <div className="grid grid-cols-4 gap-1.5 mb-3">
                {BUFFER_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    onClick={() => setTargetBuffer(preset)}
                    className={`py-1 rounded-lg text-[10px] font-bold border transition-colors ${
                      targetBuffer === preset
                        ? 'bg-red-500/15 border-red-500/50 text-red-400'
                        : 'bg-slate-950 border-slate-800 text-slate-400 hover:bg-slate-800'
                    }`}
                  >
                    {preset}s{preset === DEFAULT_BUFFER_SECONDS ? '*' : ''}
                  </button>
                ))}
              </div>

              <input
                type="range"
                min="5"
                max="60"
                step="5"
                value={targetBuffer}
                onChange={(e) => setTargetBuffer(parseInt(e.target.value, 10))}
                className="w-full h-1 bg-slate-800 rounded-full appearance-none cursor-pointer accent-red-500 mb-1.5"
              />
              <p className="text-[9px] text-slate-500 leading-tight">
                *Varsayılan 15s. Yüksek değerler kopmaları tolere eder, gecikmeyi artırır.
              </p>
            </div>

            <div className="grid grid-cols-2 gap-3">
              {[
                { label: 'Codec', val: 'MPEG-1 L3' },
                { label: 'Bitrate', val: '224 kbps' },
                { label: 'Sample', val: '44.1 kHz' },
                { label: 'Mode', val: 'Stereo' },
              ].map((spec) => (
                <div
                  key={spec.label}
                  className="bg-slate-950 p-2.5 rounded-xl border border-slate-800 flex flex-col gap-0.5"
                >
                  <p className="text-[8px] text-slate-600 uppercase font-black tracking-widest">
                    {spec.label}
                  </p>
                  <p className="text-[10px] font-bold text-slate-300">{spec.val}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      </main>

      <footer className="h-10 px-8 bg-slate-950 border-t border-slate-800 flex items-center justify-between text-[9px] text-slate-600 uppercase tracking-[0.3em] font-black pointer-events-none shrink-0">
        <div className="flex gap-10">
          <span className="flex items-center gap-2">
            <Monitor className="w-3 h-3" />
            Node: R7-LIVE-SRV-01
          </span>
          <span className="hidden sm:inline">
            Broadcaster: {currentBroadcaster ? currentBroadcaster.id : 'none'}
          </span>
          <span className="hidden md:inline">Buffer: {targetBuffer}s Target</span>
        </div>
        <div className="flex items-center gap-3">
          <div className="w-1.5 h-1.5 rounded-full bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.8)]" />
          <span>Cloud Distributed</span>
        </div>
      </footer>

      {/* Add Broadcaster Modal */}
      <AnimatePresence>
        {isAddModalOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-4"
            onClick={() => !isSubmitting && setIsAddModalOpen(false)}
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-2xl"
            >
              <div className="flex items-center justify-between border-b border-slate-800 pb-4 mb-5">
                <div>
                  <h3 className="text-base font-bold text-white">Yeni Yayıncı Ekle</h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Primary ve Secondary HLS (.m3u8) akış linklerini girin
                  </p>
                </div>
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => setIsAddModalOpen(false)}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <form onSubmit={handleAddBroadcaster} className="space-y-4">
                <div>
                  <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">
                    Yayıncı Adı *
                  </label>
                  <input
                    type="text"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder="Örn: Radyo 7 Ana Yayın"
                    maxLength={60}
                    required
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-sm text-white placeholder:text-slate-600 focus:outline-none focus:border-red-500/60"
                  />
                </div>

                <div>
                  <label className="block text-[10px] font-bold uppercase tracking-wider text-emerald-400 mb-1.5">
                    Primary (Ana) Stream Linki *
                  </label>
                  <input
                    type="url"
                    value={newMainUrl}
                    onChange={(e) => setNewMainUrl(e.target.value)}
                    placeholder="http://46.20.4.27:1935/rd7live/.../playlist.m3u8"
                    required
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-white placeholder:text-slate-600 focus:outline-none focus:border-emerald-500/60"
                  />
                </div>

                <div>
                  <label className="block text-[10px] font-bold uppercase tracking-wider text-amber-400 mb-1.5">
                    Secondary (Yedek) Stream Linki
                  </label>
                  <input
                    type="url"
                    value={newBackupUrl}
                    onChange={(e) => setNewBackupUrl(e.target.value)}
                    placeholder="http://195.201.107.79:1935/.../playlist.m3u8"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-white placeholder:text-slate-600 focus:outline-none focus:border-amber-500/60"
                  />
                  <p className="text-[10px] text-slate-500 mt-1.5">
                    Opsiyonel: Boş bırakılırsa Primary linki yedek olarak atanır.
                  </p>
                </div>

                {formError && (
                  <div className="px-3 py-2 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-400 text-xs font-semibold">
                    {formError}
                  </div>
                )}

                <div className="flex items-center justify-end gap-3 pt-2">
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => setIsAddModalOpen(false)}
                    className="px-4 py-2 rounded-xl border border-slate-800 text-xs font-bold text-slate-400 hover:bg-slate-800 transition-colors"
                  >
                    İptal
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="px-5 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white text-xs font-bold transition-colors disabled:opacity-50"
                  >
                    {isSubmitting ? 'Kaydediliyor...' : 'Yayıncıyı Ekle'}
                  </button>
                </div>
              </form>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Delete Broadcaster Confirmation Modal */}
      <AnimatePresence>
        {broadcasterToDelete && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-4"
            onClick={() => !deletingId && setBroadcasterToDelete(null)}
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-2xl"
            >
              <div className="flex items-start justify-between gap-3 mb-4">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-rose-500/10 border border-rose-500/20 flex items-center justify-center text-rose-400 shrink-0">
                    <Trash2 className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="text-base font-bold text-white">Yayıncıyı Kaldır</h3>
                    <p className="text-xs text-slate-400 mt-0.5">Bu işlem geri alınamaz</p>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={Boolean(deletingId)}
                  onClick={() => setBroadcasterToDelete(null)}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <p className="text-sm text-slate-300 leading-relaxed mb-6">
                <span className="font-bold text-white">{broadcasterToDelete.name}</span> yayıncısını listeden kaldırmak istediğinize emin misiniz?
              </p>

              <div className="flex items-center justify-end gap-3">
                <button
                  type="button"
                  disabled={Boolean(deletingId)}
                  onClick={() => setBroadcasterToDelete(null)}
                  className="px-4 py-2 rounded-xl border border-slate-800 text-xs font-bold text-slate-400 hover:bg-slate-800 transition-colors"
                >
                  İptal
                </button>
                <button
                  type="button"
                  disabled={Boolean(deletingId)}
                  onClick={() => handleDeleteBroadcaster(broadcasterToDelete.id)}
                  className="px-5 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold transition-colors disabled:opacity-50"
                >
                  {deletingId === broadcasterToDelete.id ? 'Kaldırılıyor...' : 'Silmeyi Onayla'}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      <audio ref={audioRef} className="hidden" aria-hidden="true" />
      <audio ref={audioBRef} className="hidden" muted aria-hidden="true" />
    </div>
  );
}
