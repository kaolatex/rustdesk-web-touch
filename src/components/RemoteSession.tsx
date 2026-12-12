import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Download, X } from 'lucide-react';
import type {
  ConnectionParams,
  ConnectionPhase,
  FileListResult,
  FileTransferProgress,
  FitMode,
  KeyInputPacket,
  MouseInputPacket,
  MouseMode,
  QualityPreset,
  RemoteFileEntry,
  RemoteSessionStats,
  RemoteSystemAction,
  ResolutionMode,
} from '../types/rustdesk';
import { RustDeskWebClient, triggerWakeOnLan } from '../core/client';
import { TouchSurface, type TouchSurfaceHandle } from './TouchSurface';
import {
  NativeKeyboardBridge,
  type NativeKeyboardHandle,
} from './NativeKeyboardBridge';
import { VirtualKeyboardOverlay } from './VirtualKeyboardOverlay';
import { FloatingDock } from './FloatingDock';
import { TelemetryHud } from './TelemetryHud';
import { FileTransferModal } from './FileTransferModal';
import { SecurityControlPopover } from './SecurityControlPopover';
import {
  formatRemoteId,
  loadSavedHosts,
  normalizeRemoteId,
  updateSavedHostMacs,
} from '../utils/storage';
import { MESSAGES } from '../i18n/messages';

const MAX_RECONNECT_ATTEMPTS = 3;
const RECONNECT_BACKOFF_MS = 1200;

interface RemoteSessionProps {
  params: ConnectionParams;
  onDisconnect: () => void;
}

interface ViewportMetrics {
  height: number;
  offsetTop: number;
  keyboardInset: number;
}

function readViewportMetrics(): ViewportMetrics {
  const vv = window.visualViewport;
  const height = Math.round(vv?.height ?? window.innerHeight);
  const offsetTop = Math.round(vv?.offsetTop ?? 0);
  const keyboardInset = Math.max(0, Math.round(window.innerHeight - height));
  return { height, offsetTop, keyboardInset };
}

async function blobToPngBase64(blob: Blob): Promise<string> {
  if (blob.type === 'image/png') {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(new Error('read failed'));
      reader.readAsDataURL(blob);
    });
    return dataUrl.replace(/^data:image\/png;base64,/, '');
  }

  const bitmapUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('decode failed'));
      el.src = bitmapUrl;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || img.width;
    canvas.height = img.naturalHeight || img.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no canvas');
    ctx.drawImage(img, 0, 0);
    return canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
  } finally {
    URL.revokeObjectURL(bitmapUrl);
  }
}

function base64ToBlob(base64: string, mimeType = 'image/png'): Blob {
  const binary = window.atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

function isNonRetryableAuthError(msg: string | null): boolean {
  if (!msg) return false;
  return (
    msg === MESSAGES.errors.wrongPassword ||
    msg === MESSAGES.errors.approvalRejected ||
    msg === MESSAGES.errors.approvalTimeout ||
    msg === MESSAGES.errors.rateLimited ||
    msg === MESSAGES.errors.whitelistBlocked
  );
}

export const RemoteSession: React.FC<RemoteSessionProps> = ({
  params,
  onDisconnect,
}) => {
  const clientRef = useRef<RustDeskWebClient | null>(null);
  const surfaceRef = useRef<TouchSurfaceHandle | null>(null);
  const nativeKbRef = useRef<NativeKeyboardHandle | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const imageFileInputRef = useRef<HTMLInputElement | null>(null);

  const manualDisconnectRef = useRef(false);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);

  const [phase, setPhase] = useState<ConnectionPhase>('resolving');
  const [statusDetail, setStatusDetail] = useState<string>(
    MESSAGES.session.phases.resolving
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [mouseMode, setMouseMode] = useState<MouseMode>('trackpad');
  const [fitMode, setFitMode] = useState<FitMode>('contain');
  const [resolutionMode, setResolutionMode] = useState<ResolutionMode>('auto');
  const [nativeKbActive, setNativeKbActive] = useState(false);
  const [virtualKbOpen, setVirtualKbOpen] = useState(false);
  const [topbarCollapsed, setTopbarCollapsed] = useState(false);
  const [telemetryOpen, setTelemetryOpen] = useState(false);

  // v1.2.1 Parity Control States
  const [audioEnabled, setAudioEnabled] = useState(false);
  const [qualityPreset, setQualityPreset] = useState<QualityPreset>('balanced');
  const [privacyCurtain, setPrivacyCurtain] = useState(false);
  const [hostInputLocked, setHostInputLocked] = useState(false);
  const [securityControlsOpen, setSecurityControlsOpen] = useState(false);

  const [fileManagerOpen, setFileManagerOpen] = useState(false);
  const [fileList, setFileList] = useState<FileListResult | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [transfers, setTransfers] = useState<FileTransferProgress[]>([]);
  const filePathRef = useRef<string>('');

  const [clipboardImagePreview, setClipboardImagePreview] = useState<string | null>(null);
  const [wolBusy, setWolBusy] = useState(false);
  const [hostMacs, setHostMacs] = useState<string[]>(() => {
    const cleanId = normalizeRemoteId(params.remoteId);
    const saved = loadSavedHosts().find((h) => normalizeRemoteId(h.remoteId) === cleanId);
    return saved?.macAddresses ?? [];
  });

  const [viewport, setViewport] = useState<ViewportMetrics>(() => readViewportMetrics());
  const cursorNormYRef = useRef(0.5);
  const [cursorNormY, setCursorNormY] = useState(0.5);

  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);

  const [stats, setStats] = useState<RemoteSessionStats>({
    remoteWidth: 1920,
    remoteHeight: 1080,
    fps: 0,
    latencyMs: 0,
    codec: MESSAGES.brand.protocolBadge,
    serverLabel: params.demoMode
      ? MESSAGES.telemetry.routeSandbox
      : MESSAGES.telemetry.routeNatP2p,
    isDemo: Boolean(params.demoMode),
    displayIndex: 0,
    displayCount: 1,
    decoderMode: params.demoMode
      ? MESSAGES.telemetry.decoderSandbox
      : MESSAGES.telemetry.decoderWebRtcVideo,
    qualityPreset: 'balanced',
    audioEnabled: false,
    audioAvailable: false,
  });

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2000);
  }, []);

  const acquireWakeLock = useCallback(async () => {
    if (manualDisconnectRef.current) return;
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinel> };
    };
    if (!nav.wakeLock) return;
    try {
      if (wakeLockRef.current && !wakeLockRef.current.released) return;
      wakeLockRef.current = await nav.wakeLock.request('screen');
    } catch {
      // Ignore Wake Lock rejections (unsupported browser or Low Power Mode)
    }
  }, []);

  const releaseWakeLock = useCallback(() => {
    const sentinel = wakeLockRef.current;
    wakeLockRef.current = null;
    if (sentinel && !sentinel.released) {
      sentinel.release().catch(() => {
        // Ignore release errors
      });
    }
  }, []);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const scheduleSilentReconnect = useCallback(
    (immediate = false) => {
      if (manualDisconnectRef.current || params.demoMode) return;

      if (reconnectAttemptRef.current >= MAX_RECONNECT_ATTEMPTS) {
        clearReconnectTimer();
        setPhase('error');
        setErrorMsg(MESSAGES.errors.p2pDisconnected);
        return;
      }

      reconnectAttemptRef.current += 1;
      const attempt = reconnectAttemptRef.current;
      setErrorMsg(null);
      setPhase('reconnecting');
      setStatusDetail(
        MESSAGES.session.details.reconnectingAttempt(attempt, MAX_RECONNECT_ATTEMPTS)
      );

      clearReconnectTimer();
      const delay = immediate ? 0 : RECONNECT_BACKOFF_MS;
      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null;
        if (manualDisconnectRef.current) return;
        clientRef.current?.connect(params);
      }, delay);
    },
    [clearReconnectTimer, params]
  );

  // Track iOS / iPadOS visualViewport height & offsetTop for keyboard layout & dock clamping
  useEffect(() => {
    const updateViewport = () => {
      setViewport(readViewportMetrics());
    };
    updateViewport();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', updateViewport);
    vv?.addEventListener('scroll', updateViewport);
    window.addEventListener('resize', updateViewport);
    return () => {
      vv?.removeEventListener('resize', updateViewport);
      vv?.removeEventListener('scroll', updateViewport);
      window.removeEventListener('resize', updateViewport);
    };
  }, []);

  // Sync latest cursor Y when keyboard transitions to active
  const keyboardActive = nativeKbActive || viewport.keyboardInset > 80 || virtualKbOpen;
  useEffect(() => {
    if (keyboardActive) {
      setCursorNormY(cursorNormYRef.current);
    }
  }, [keyboardActive]);

  const handleCursorMove = useCallback((_normX: number, normY: number) => {
    cursorNormYRef.current = normY;
    setCursorNormY((prev) => (Math.abs(prev - normY) > 0.015 ? normY : prev));
  }, []);

  const autoPanY =
    keyboardActive && cursorNormY > 0.5
      ? Math.round(
          Math.min(
            viewport.height * 0.42,
            (cursorNormY - 0.42) * viewport.height * 0.85
          )
        )
      : 0;

  // Screen Wake Lock lifecycle
  useEffect(() => {
    if (phase === 'connected') {
      void acquireWakeLock();
    } else if (phase === 'error') {
      releaseWakeLock();
    }
  }, [phase, acquireWakeLock, releaseWakeLock]);

  // Connect WebRTC P2P / Sandbox Client
  useEffect(() => {
    manualDisconnectRef.current = false;
    reconnectAttemptRef.current = 0;

    const client = new RustDeskWebClient({
      onPhaseChange: (nextPhase, detail) => {
        if (nextPhase === 'connected') {
          reconnectAttemptRef.current = 0;
          clearReconnectTimer();
          setErrorMsg(null);
          setPhase('connected');
          if (detail) setStatusDetail(detail);
          return;
        }
        // Keep non-blocking reconnecting indicator while silent retries are underway
        if (
          reconnectAttemptRef.current > 0 &&
          (nextPhase === 'resolving' || nextPhase === 'authenticating')
        ) {
          setPhase('reconnecting');
          setStatusDetail(
            MESSAGES.session.details.reconnectingAttempt(
              reconnectAttemptRef.current,
              MAX_RECONNECT_ATTEMPTS
            )
          );
          return;
        }
        setPhase(nextPhase);
        if (detail) setStatusDetail(detail);
      },
      onStatsUpdate: (nextStats) => {
        setStats(nextStats);
      },
      onError: (msg) => {
        // Retry silently if we are in an auto-reconnect cycle and error is not a definitive auth failure
        if (
          !manualDisconnectRef.current &&
          !params.demoMode &&
          reconnectAttemptRef.current > 0 &&
          reconnectAttemptRef.current < MAX_RECONNECT_ATTEMPTS &&
          !isNonRetryableAuthError(msg)
        ) {
          scheduleSilentReconnect(false);
          return;
        }
        clearReconnectTimer();
        setPhase('error');
        setErrorMsg(msg);
      },
      onUnexpectedDisconnect: () => {
        if (manualDisconnectRef.current || params.demoMode) return;
        scheduleSilentReconnect(false);
      },
      onHostMetadata: (meta) => {
        if (meta.macAddresses && meta.macAddresses.length > 0) {
          updateSavedHostMacs(params.remoteId, meta.macAddresses);
          setHostMacs(meta.macAddresses);
        }
      },
      onControlStateChange: (ctrl) => {
        if (typeof ctrl.audioEnabled === 'boolean') {
          setAudioEnabled(ctrl.audioEnabled);
        }
        if (typeof ctrl.privacyCurtain === 'boolean') {
          setPrivacyCurtain(ctrl.privacyCurtain);
        }
        if (typeof ctrl.hostInputLocked === 'boolean') {
          setHostInputLocked(ctrl.hostInputLocked);
        }
        if (ctrl.qualityPreset) {
          setQualityPreset(ctrl.qualityPreset);
        }
      },
      onClipboardData: (payload) => {
        if (payload.kind === 'image' && payload.imageBase64) {
          const base64 = payload.imageBase64;
          setClipboardImagePreview(base64);
          showToast(MESSAGES.clipboard.receivedImageFromHost);
          // Also try writing directly into browser clipboard if permitted
          if (
            typeof ClipboardItem !== 'undefined' &&
            navigator.clipboard?.write
          ) {
            try {
              const blob = base64ToBlob(base64, 'image/png');
              void navigator.clipboard
                .write([new ClipboardItem({ 'image/png': blob })])
                .catch(() => {
                  // Preview modal with Download button acts as guaranteed fallback
                });
            } catch {
              // Ignore unsupported ClipboardItem
            }
          }
          return;
        }

        if (payload.kind === 'text' && payload.text) {
          const text = payload.text;
          if (navigator.clipboard?.writeText) {
            navigator.clipboard
              .writeText(text)
              .then(() => {
                showToast(MESSAGES.clipboard.copiedFromHost);
              })
              .catch(() => {
                window.prompt(MESSAGES.clipboard.fallbackReceivePrompt, text);
              });
          } else {
            window.prompt(MESSAGES.clipboard.fallbackReceivePrompt, text);
          }
          return;
        }

        showToast(MESSAGES.clipboard.remoteEmpty);
      },
      onFileList: (res) => {
        filePathRef.current = res.path;
        setFileList(res);
        setFileLoading(false);
      },
      onFileProgress: (prog) => {
        setTransfers((prev) => {
          const idx = prev.findIndex((p) => p.transferId === prog.transferId);
          const wasActive = idx >= 0 ? prev[idx].status === 'active' : true;
          if (prog.status === 'done' && wasActive) {
            showToast(
              prog.direction === 'upload'
                ? MESSAGES.files.uploadComplete
                : MESSAGES.files.downloadComplete
            );
            if (prog.direction === 'upload') {
              clientRef.current?.requestFileList(filePathRef.current);
            }
          }
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = prog;
            return copy;
          }
          return [prog, ...prev].slice(0, 8);
        });
      },
      onFileError: (msg) => {
        setFileLoading(false);
        showToast(msg);
      },
    });

    clientRef.current = client;
    client.attachMedia(
      surfaceRef.current?.getCanvas() ?? null,
      surfaceRef.current?.getVideo() ?? null
    );
    client.attachAudio(audioRef.current);
    client.connect(params);

    return () => {
      clearReconnectTimer();
      releaseWakeLock();
      client.disconnect();
      clientRef.current = null;
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
    };
  }, [params, clearReconnectTimer, releaseWakeLock, scheduleSilentReconnect, showToast]);

  // Silent Auto-Reconnect & Keyframe Refresh on iOS/Browser Tab Return
  useEffect(() => {
    const handleReturnToForeground = () => {
      if (document.visibilityState === 'hidden') return;
      if (manualDisconnectRef.current) return;

      const client = clientRef.current;
      if (!client) return;

      if (client.isConnected()) {
        void acquireWakeLock();
        client.requestKeyframe();
      } else if (!params.demoMode) {
        reconnectAttemptRef.current = 0;
        scheduleSilentReconnect(true);
      }
    };

    document.addEventListener('visibilitychange', handleReturnToForeground);
    window.addEventListener('pageshow', handleReturnToForeground);
    return () => {
      document.removeEventListener('visibilitychange', handleReturnToForeground);
      window.removeEventListener('pageshow', handleReturnToForeground);
    };
  }, [params.demoMode, acquireWakeLock, scheduleSilentReconnect]);

  const handleManualDisconnect = useCallback(() => {
    manualDisconnectRef.current = true;
    clearReconnectTimer();
    releaseWakeLock();
    clientRef.current?.disconnect();
    onDisconnect();
  }, [clearReconnectTimer, releaseWakeLock, onDisconnect]);

  const handleRetryConnect = useCallback(() => {
    manualDisconnectRef.current = false;
    reconnectAttemptRef.current = 0;
    clearReconnectTimer();
    setErrorMsg(null);
    setPhase('resolving');
    setStatusDetail(MESSAGES.session.details.resolvingHost(params.remoteId));
    clientRef.current?.connect(params);
  }, [clearReconnectTimer, params]);

  const handleRetryViaRelay = useCallback(() => {
    manualDisconnectRef.current = false;
    reconnectAttemptRef.current = 0;
    clearReconnectTimer();
    setErrorMsg(null);
    setPhase('resolving');
    setStatusDetail(MESSAGES.session.details.retryingRelay);
    clientRef.current?.retryViaRelay(params);
  }, [clearReconnectTimer, params]);

  const handleWakeHost = useCallback(async () => {
    if (wolBusy) return;
    setWolBusy(true);
    const res = await triggerWakeOnLan(
      params.server.wsGatewayUrl,
      params.remoteId,
      hostMacs
    );
    setWolBusy(false);
    if (res.ok) {
      showToast(MESSAGES.hub.wolSentToast);
    } else {
      showToast(MESSAGES.errors.wolFailed);
    }
  }, [wolBusy, params.server.wsGatewayUrl, params.remoteId, hostMacs, showToast]);

  const handleMousePacket = useCallback((packet: MouseInputPacket) => {
    clientRef.current?.sendMouse(packet);
  }, []);

  const handleKeyPacket = useCallback((packet: KeyInputPacket) => {
    clientRef.current?.sendKey(packet);
  }, []);

  // Forward physical desktop/Bluetooth keyboard events when native hidden input isn't focused
  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (phase !== 'connected') return;
      if (fileManagerOpen || clipboardImagePreview) return;
      if (nativeKbRef.current?.isFocused()) return;

      const keyMap: Record<string, string> = {
        Enter: 'Return',
        ArrowUp: 'UpArrow',
        ArrowDown: 'DownArrow',
        ArrowLeft: 'LeftArrow',
        ArrowRight: 'RightArrow',
        ' ': 'Space',
      };
      const mapped = keyMap[e.key] ?? e.key;
      clientRef.current?.sendKey({
        type: 'key',
        key: mapped,
        code: e.code,
        down: true,
        modifiers: [
          ...(e.ctrlKey ? (['Control'] as const) : []),
          ...(e.altKey ? (['Alt'] as const) : []),
          ...(e.shiftKey ? (['Shift'] as const) : []),
          ...(e.metaKey ? (['Meta'] as const) : []),
        ],
      });
    };

    window.addEventListener('keydown', onGlobalKeyDown);
    return () => window.removeEventListener('keydown', onGlobalKeyDown);
  }, [phase, fileManagerOpen, clipboardImagePreview]);

  const handleToggleMouseMode = () => {
    setMouseMode((prev) => {
      const next = prev === 'trackpad' ? 'direct' : 'trackpad';
      showToast(
        next === 'trackpad'
          ? MESSAGES.session.modes.trackpadActive
          : MESSAGES.session.modes.directTouchActive
      );
      return next;
    });
  };

  const handleToggleNativeKeyboard = () => {
    if (nativeKbRef.current?.isFocused()) {
      nativeKbRef.current.blur();
    } else {
      nativeKbRef.current?.focus();
    }
  };

  const handleCycleFitMode = () => {
    setFitMode((prev) => {
      const next: FitMode =
        prev === 'contain' ? 'cover' : prev === 'cover' ? 'native' : 'contain';
      showToast(
        next === 'contain'
          ? MESSAGES.session.modes.fitContain
          : next === 'cover'
          ? MESSAGES.session.modes.fitCover
          : MESSAGES.session.modes.fitNative
      );
      return next;
    });
  };

  const handleCycleResolution = () => {
    const order: ResolutionMode[] = ['auto', '1080p', '720p', '540p'];
    setResolutionMode((prev) => {
      const next = order[(order.indexOf(prev) + 1) % order.length];
      clientRef.current?.setResolution(next);
      showToast(
        next === 'auto'
          ? MESSAGES.session.modes.resolutionAuto
          : MESSAGES.session.modes.resolutionFixed(next)
      );
      return next;
    });
  };

  const handleSwitchDisplay = () => {
    const count = stats.displayCount ?? 1;
    if (count <= 1) return;
    const nextIdx = ((stats.displayIndex ?? 0) + 1) % count;
    clientRef.current?.switchDisplay(nextIdx);
    showToast(MESSAGES.session.modes.displaySwitched(nextIdx, count));
  };

  const handleToggleAudio = async () => {
    const target = !audioEnabled;
    const ok = await clientRef.current?.setAudioEnabled(target);
    if (target && !ok) {
      setAudioEnabled(false);
      showToast(MESSAGES.errors.audioBlocked);
      return;
    }
    setAudioEnabled(Boolean(ok));
    showToast(ok ? MESSAGES.telemetry.audioOn : MESSAGES.telemetry.audioOff);
  };

  const handleToggleFileManager = () => {
    setSecurityControlsOpen(false);
    setFileManagerOpen((prev) => {
      const next = !prev;
      if (next && !params.demoMode) {
        setFileLoading(true);
        clientRef.current?.requestFileList(filePathRef.current);
      }
      return next;
    });
  };

  const handleToggleSecurityControls = () => {
    setFileManagerOpen(false);
    setSecurityControlsOpen((prev) => !prev);
  };

  const handleNavigateFiles = (path: string) => {
    filePathRef.current = path;
    setFileLoading(true);
    clientRef.current?.requestFileList(path);
  };

  const handleRefreshFiles = () => {
    setFileLoading(true);
    clientRef.current?.requestFileList(filePathRef.current);
  };

  const handleUploadFiles = async (files: FileList, dirPath: string) => {
    const list = Array.from(files);
    for (const file of list) {
      await clientRef.current?.uploadFile(file, dirPath);
    }
  };

  const handleDownloadFile = (entry: RemoteFileEntry) => {
    clientRef.current?.downloadFile(entry.path, entry.name);
  };

  const handleCancelTransfer = (transferId: string) => {
    clientRef.current?.cancelFileTransfer(transferId);
  };

  const handleSelectQuality = (preset: QualityPreset) => {
    setQualityPreset(preset);
    clientRef.current?.setQuality(preset);
    const label =
      preset === 'high'
        ? MESSAGES.controls.qualityHigh
        : preset === 'low'
        ? MESSAGES.controls.qualityLow
        : MESSAGES.controls.qualityBalanced;
    showToast(`${MESSAGES.telemetry.quality}: ${label}`);
  };

  const handleTogglePrivacyCurtain = () => {
    const next = !privacyCurtain;
    setPrivacyCurtain(next);
    clientRef.current?.setPrivacyCurtain(next);
    showToast(
      next
        ? MESSAGES.controls.privacyCurtainEnabledToast
        : MESSAGES.controls.privacyCurtainDisabledToast
    );
  };

  const handleToggleHostInputLock = () => {
    const next = !hostInputLocked;
    setHostInputLocked(next);
    clientRef.current?.setHostInputLock(next);
    showToast(
      next
        ? MESSAGES.controls.hostInputLockedToast
        : MESSAGES.controls.hostInputUnlockedToast
    );
  };

  const handleRemoteAction = (action: RemoteSystemAction) => {
    clientRef.current?.sendRemoteAction(action);
    const label =
      action === 'cad'
        ? MESSAGES.controls.sendCad
        : action === 'lock'
        ? MESSAGES.controls.lockScreen
        : action === 'sleep'
        ? MESSAGES.controls.sleepHost
        : MESSAGES.controls.restartHost;
    showToast(MESSAGES.controls.actionSentToast(label));
  };

  const handleSendClipboard = async () => {
    try {
      if (navigator.clipboard?.readText) {
        const text = await navigator.clipboard.readText();
        if (text) {
          clientRef.current?.sendClipboardToHost(text);
          showToast(MESSAGES.clipboard.sentToHost);
          return;
        }
      }
    } catch {
      // Fallback to prompt on restricted iOS Safari clipboard read
    }
    const manualText = window.prompt(MESSAGES.clipboard.fallbackSendPrompt);
    if (manualText) {
      clientRef.current?.sendClipboardToHost(manualText);
      showToast(MESSAGES.clipboard.sentToHost);
    }
  };

  const handleSendClipboardImage = async () => {
    try {
      if (navigator.clipboard?.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imgType = item.types.find((t) => t.startsWith('image/'));
          if (imgType) {
            const blob = await item.getType(imgType);
            const pngBase64 = await blobToPngBase64(blob);
            if (pngBase64) {
              clientRef.current?.sendClipboardImageToHost(pngBase64);
              showToast(MESSAGES.clipboard.sentImageToHost);
              return;
            }
          }
        }
      }
    } catch {
      // Fall back to image picker on restricted iOS Safari clipboard read
    }
    imageFileInputRef.current?.click();
  };

  const handleImageFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const pngBase64 = await blobToPngBase64(file);
      if (pngBase64) {
        clientRef.current?.sendClipboardImageToHost(pngBase64);
        showToast(MESSAGES.clipboard.sentImageToHost);
      }
    } catch {
      showToast(MESSAGES.errors.clipboardUnavailable);
    }
  };

  const handleReceiveClipboard = () => {
    clientRef.current?.requestHostClipboard();
  };

  const handleDownloadReceivedImage = () => {
    if (!clipboardImagePreview) return;
    const blob = base64ToBlob(clipboardImagePreview, 'image/png');
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `touchdesk-clipboard-${Date.now()}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 10000);
  };

  const isSessionInteractive = phase === 'connected' || phase === 'reconnecting';
  const showBlockingModal =
    phase === 'resolving' ||
    phase === 'authenticating' ||
    phase === 'waiting_approval' ||
    phase === 'error';

  const showRelayRetryButton =
    phase === 'error' && !params.demoMode && !isNonRetryableAuthError(errorMsg);
  const showWolButton =
    phase === 'error' &&
    !params.demoMode &&
    !isNonRetryableAuthError(errorMsg) &&
    (hostMacs.length > 0 ||
      errorMsg === MESSAGES.errors.hostOffline(params.remoteId) ||
      errorMsg === MESSAGES.errors.timeout(params.remoteId));

  return (
    <div
      className="session-root"
      style={{
        height: `${viewport.height}px`,
        top: `${viewport.offsetTop}px`,
      }}
    >
      {/* Hidden System Audio Element (WASAPI Loopback Opus Stream, Safari-safe muted start) */}
      <audio ref={audioRef} playsInline autoPlay muted style={{ display: 'none' }} />

      {/* Hidden Image Picker Fallback for Sending Screenshots into Remote Clipboard */}
      <input
        ref={imageFileInputRef}
        type="file"
        accept="image/*"
        style={{ display: 'none' }}
        onChange={(e) => void handleImageFileSelected(e)}
      />

      {/* Collapsible Minimal Status Pill (tap to collapse/expand without stealing keyboard focus) */}
      <button
        type="button"
        className={`session-topbar ${topbarCollapsed ? 'collapsed' : ''}`}
        title={
          topbarCollapsed ? MESSAGES.session.topbar.expand : MESSAGES.session.topbar.collapse
        }
        onTouchStart={(e) => e.stopPropagation()}
        onMouseDown={(e) => {
          e.stopPropagation();
          e.preventDefault();
        }}
        onPointerDown={(e) => {
          e.stopPropagation();
          e.preventDefault();
        }}
        onClick={() => setTopbarCollapsed((v) => !v)}
      >
        <span
          className={`live-dot ${phase === 'reconnecting' ? 'reconnecting' : ''}`}
        />
        {topbarCollapsed ? (
          <span>{stats.latencyMs}ms</span>
        ) : (
          <>
            <span>
              {params.demoMode
                ? MESSAGES.session.topbar.sandboxBadge
                : params.alias || formatRemoteId(params.remoteId)}
            </span>
            <span style={{ opacity: 0.45 }}>•</span>
            <span>
              {stats.remoteWidth}×{stats.remoteHeight}
            </span>
            <span style={{ opacity: 0.45 }}>•</span>
            <span>{stats.fps} fps</span>
            <span style={{ opacity: 0.45 }}>•</span>
            <span>{stats.latencyMs} ms</span>
            {!params.demoMode && (
              <>
                <span style={{ opacity: 0.45 }}>•</span>
                <span>{stats.serverLabel}</span>
              </>
            )}
          </>
        )}
      </button>

      {/* Non-blocking Silent Auto-Reconnect Banner */}
      {phase === 'reconnecting' && (
        <div className="reconnecting-banner" role="status">
          <span className="reconnecting-dot" />
          <span>{statusDetail || MESSAGES.session.phases.reconnecting}</span>
        </div>
      )}

      {/* Real-Time Telemetry HUD */}
      {isSessionInteractive && (
        <TelemetryHud
          visible={telemetryOpen}
          stats={stats}
          onClose={() => setTelemetryOpen(false)}
        />
      )}

      {/* Gesture / Action Toast */}
      {toast && <div className="gesture-toast">{toast}</div>}

      {/* Dual Mouse / Touch Surface + Remote WebRTC Video / Sandbox Canvas */}
      <TouchSurface
        ref={surfaceRef}
        isDemo={Boolean(params.demoMode)}
        mouseMode={mouseMode}
        fitMode={fitMode}
        remoteWidth={stats.remoteWidth}
        remoteHeight={stats.remoteHeight}
        panOffsetY={autoPanY}
        onCursorMove={handleCursorMove}
        onMousePacket={handleMousePacket}
        onGestureToast={showToast}
      />

      {/* Hidden Native iPadOS / Android Keyboard Bridge, Virtual Keyboard & Floating Dock */}
      {isSessionInteractive && (
        <>
          <NativeKeyboardBridge
            ref={nativeKbRef}
            onKeyPacket={handleKeyPacket}
            onFocusChange={setNativeKbActive}
          />

          <VirtualKeyboardOverlay
            visible={virtualKbOpen}
            onClose={() => setVirtualKbOpen(false)}
            onKeyPacket={handleKeyPacket}
            onGestureToast={showToast}
          />

          <SecurityControlPopover
            visible={securityControlsOpen}
            qualityPreset={qualityPreset}
            privacyCurtain={privacyCurtain}
            hostInputLocked={hostInputLocked}
            onClose={() => setSecurityControlsOpen(false)}
            onSelectQuality={handleSelectQuality}
            onTogglePrivacyCurtain={handleTogglePrivacyCurtain}
            onToggleHostInputLock={handleToggleHostInputLock}
            onRemoteAction={handleRemoteAction}
          />

          <FileTransferModal
            visible={fileManagerOpen}
            isDemo={Boolean(params.demoMode)}
            fileList={fileList}
            loading={fileLoading}
            transfers={transfers}
            onClose={() => setFileManagerOpen(false)}
            onNavigate={handleNavigateFiles}
            onRefresh={handleRefreshFiles}
            onUploadFiles={(files, dir) => void handleUploadFiles(files, dir)}
            onDownloadFile={handleDownloadFile}
            onCancelTransfer={handleCancelTransfer}
          />

          <FloatingDock
            mouseMode={mouseMode}
            fitMode={fitMode}
            resolutionMode={resolutionMode}
            nativeKeyboardActive={nativeKbActive}
            virtualKeyboardOpen={virtualKbOpen}
            telemetryOpen={telemetryOpen}
            audioEnabled={audioEnabled}
            fileManagerOpen={fileManagerOpen}
            securityControlsOpen={securityControlsOpen}
            viewportHeight={viewport.height}
            viewportOffsetTop={viewport.offsetTop}
            displayIndex={stats.displayIndex}
            displayCount={stats.displayCount}
            onToggleMouseMode={handleToggleMouseMode}
            onLeftClick={() => surfaceRef.current?.clickAtCursor('left')}
            onRightClick={() => surfaceRef.current?.clickAtCursor('right')}
            onToggleNativeKeyboard={handleToggleNativeKeyboard}
            onToggleVirtualKeyboard={() => setVirtualKbOpen((v) => !v)}
            onCycleFitMode={handleCycleFitMode}
            onCycleResolution={handleCycleResolution}
            onToggleTelemetry={() => setTelemetryOpen((v) => !v)}
            onToggleAudio={() => void handleToggleAudio()}
            onToggleFileManager={handleToggleFileManager}
            onToggleSecurityControls={handleToggleSecurityControls}
            onSwitchDisplay={handleSwitchDisplay}
            onSendClipboard={handleSendClipboard}
            onSendClipboardImage={() => void handleSendClipboardImage()}
            onReceiveClipboard={handleReceiveClipboard}
            onPreserveKeyboard={() => nativeKbRef.current?.focus()}
            onDisconnect={handleManualDisconnect}
          />
        </>
      )}

      {/* Received Clipboard Image Preview Modal */}
      {clipboardImagePreview && (
        <div
          className="clipboard-image-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={MESSAGES.clipboard.imagePreviewTitle}
          onTouchStart={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => setClipboardImagePreview(null)}
        >
          <div
            className="clipboard-image-preview"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="file-modal-head">
              <h3>{MESSAGES.clipboard.imagePreviewTitle}</h3>
              <button
                type="button"
                className="file-modal-close"
                onClick={() => setClipboardImagePreview(null)}
                aria-label={MESSAGES.files.closeButton}
              >
                <X size={16} />
              </button>
            </div>
            <div className="clipboard-image-frame">
              <img
                src={`data:image/png;base64,${clipboardImagePreview}`}
                alt={MESSAGES.clipboard.imagePreviewTitle}
              />
            </div>
            <button
              type="button"
              className="btn-connect"
              onClick={handleDownloadReceivedImage}
            >
              <Download size={16} />
              <span>{MESSAGES.clipboard.downloadReceivedImage}</span>
            </button>
          </div>
        </div>
      )}

      {/* Connecting / Waiting Approval / Error Overlay */}
      {showBlockingModal && (
        <div className="session-overlay">
          <div className="session-modal">
            <h3>
              {phase === 'error'
                ? MESSAGES.session.modal.errorTitle
                : phase === 'waiting_approval'
                ? MESSAGES.session.modal.waitingApprovalTitle
                : phase === 'authenticating'
                ? MESSAGES.session.modal.authenticatingTitle
                : MESSAGES.session.modal.connectingTitle}
            </h3>
            <p>{phase === 'error' ? errorMsg : statusDetail}</p>
            <div className="modal-actions">
              {phase === 'error' && (
                <button
                  type="button"
                  className="btn-connect"
                  onClick={handleRetryConnect}
                >
                  {MESSAGES.session.actions.reconnect}
                </button>
              )}
              {showRelayRetryButton && (
                <button
                  type="button"
                  className="btn-quiet"
                  onClick={handleRetryViaRelay}
                >
                  {MESSAGES.session.actions.retryViaRelay}
                </button>
              )}
              {showWolButton && (
                <button
                  type="button"
                  className="btn-quiet"
                  disabled={wolBusy}
                  onClick={() => void handleWakeHost()}
                >
                  {MESSAGES.session.actions.wakeHost}
                </button>
              )}
              <button
                type="button"
                className="btn-quiet"
                onClick={handleManualDisconnect}
              >
                {MESSAGES.session.actions.returnHome}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
