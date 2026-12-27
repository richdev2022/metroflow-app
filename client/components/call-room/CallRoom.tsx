import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useSocket } from "@/hooks/useSocket";
import { getSingletonSocket } from "@/hooks/useSocket";
import { api } from "@/lib/api-client";
import { AudioUtils } from "@/lib/audio-utils";
import { reportLocalStream, minimizeCall } from "@/lib/active-call";
import {
  createCallingClient,
  isLiveKitCredentials,
  applyCaptionSegment,
  listAudioOutputDevices,
  loadPersistedSinkId,
  nextCaptionId,
  selectAudioOutput,
  supportsSinkId,
  type AudioOutputDevice,
  type CallingClient,
  type CallingCredentials,
  type CaptionItem,
  type ConnectionState,
  type LocalMediaState,
  type RemoteParticipant,
} from "@/lib/calling";
import { cn } from "@/lib/utils";
import { useToast } from "@/hooks/use-toast";
import { unwrapApiData } from "@/lib/api-response";
import type { TeamMember } from "@shared/api";
import { AddParticipantsModal } from "@/components/AddParticipantsModal";
import { BrandLogo } from "@/components/BrandLogo";
import { AlertCircle, CheckCircle2, Loader2, Radio, Timer, Wifi, WifiOff, Users, Info, PictureInPicture2, Mic, MicOff, Video, VideoOff, Maximize2, Minimize2, Monitor as MonitorIcon } from "lucide-react";
import { Languages as LanguagesIcon, Sparkles as SparklesIcon, X as XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ParticipantTile } from "./ParticipantTile";
import { ControlBar } from "./ControlBar";
import {
  CaptionsOverlay,
  ChatPanel,
  MeetingInfoPanel,
  ParticipantsPanel,
  type RoomAppParticipant,
  type RoomChatMessage,
  type RoomWaitingEntry,
} from "./SidePanels";

/**
 * Browser camera/mic permission state. `navigator.permissions.query` can
 * throw (older Safari, Firefox restrictions) — callers must treat "unknown"
 * as "keep the classic site-settings guidance".
 */
async function queryMediaPermissionState(): Promise<"granted" | "denied" | "prompt" | "unknown"> {
  try {
    const [cam, mic] = await Promise.all([
      navigator.permissions.query({ name: "camera" as PermissionName }),
      navigator.permissions.query({ name: "microphone" as PermissionName }),
    ]);
    if (cam.state === "denied" || mic.state === "denied") return "denied";
    if (cam.state === "granted" || mic.state === "granted") return "granted";
    return "prompt";
  } catch {
    return "unknown";
  }
}

/**
 * How many camera/mic devices the browser can actually see. Chrome reports
 * the camera permission as "denied" when NO device is exposed to it (Windows
 * "Camera access" or the desktop-apps toggle off, disabled device, no
 * hardware) even though the site setting says Allow — enumerateDevices is
 * the only way to tell that apart from a real site-level block.
 */
async function mediaDeviceCounts(): Promise<{ cams: number; mics: number }> {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return {
      cams: devices.filter((d) => d.kind === "videoinput").length,
      mics: devices.filter((d) => d.kind === "audioinput").length,
    };
  } catch {
    return { cams: -1, mics: -1 };
  }
}

/**
 * getUserMedia denials are ambiguous: with the SITE permission granted, the
 * browser still throws NotAllowedError when the OS privacy layer (Windows →
 * Privacy & security → Camera/Microphone, macOS → System Settings → Privacy)
 * blocks the device, or another app holds it. When the Permissions API says
 * the site already has access, swap the misleading "allow it in your
 * browser" banner for system-level guidance; when the site permission was
 * explicitly DENIED the browser will never re-prompt, so name the only real
 * recovery (address-bar camera icon) — "tap the camera button" can never
 * work in that state and the Enable banner used to loop the user forever.
 */
async function describeMediaBlock(message: string): Promise<string> {
  const isDenial =
    /access was denied|access is blocked|permissions in your browser settings|allow camera|was found|not found|no camera|no microphone/i.test(
      message,
    );
  if (!isDenial) return message;
  const state = await queryMediaPermissionState();
  // Device absence must be checked in EVERY state: with no camera exposed
  // Chrome reports state "prompt" (not just "denied"), so the no-device
  // guidance below is the only correct answer in both states — the
  // address-bar / "browser will ask" texts would loop the user forever.
  const wantsCamera = /camera/i.test(message);
  const wantsMic = /microphone|mic\b|audio/i.test(message);
  const { cams, mics } = await mediaDeviceCounts();
  const noCam = wantsCamera && cams === 0;
  const noMic = wantsMic && mics === 0;
  const noDeviceText = (() => {
    if (noCam && !noMic) {
      return "The browser cannot see any camera on this machine — in that state Chrome reports the camera permission as “denied” even when the site setting is ON. Check Windows Settings → Privacy & security → Camera (turn ON “Camera access” and “Let desktop apps access your camera”), or Device Manager, then tap Enable — no reload needed.";
    }
    if (noMic && !noCam) {
      return "The browser cannot see any microphone on this machine. Check Windows Settings → Privacy & security → Microphone (turn ON access), then tap Enable — no reload needed.";
    }
    if (noCam && noMic) {
      return "The browser cannot see any camera or microphone on this machine. Check Windows Settings → Privacy & security → Camera / Microphone (turn ON access), then tap Enable — no reload needed.";
    }
    return null;
  })();
  if (state === "granted") {
    return "Browser permissions are ON, but the system is blocking the device. Check Windows Settings → Privacy & security → Camera / Microphone (allow apps), close other apps using the camera (Zoom, Teams…), then tap Enable.";
  }
  if (state === "denied") {
    // "denied" is ambiguous: site-level block OR no device exposed to the
    // browser (Chrome says "denied" for absent devices too, even with the
    // site setting ON). enumerateDevices tells them apart so the user never
    // gets the address-bar lecture while their site permission is Allow.
    if (noDeviceText) return noDeviceText;
    return "Camera/mic access is being denied — the site permission is blocked, or the system is blocking the device. Click the camera (or lock) icon in the address bar → set Camera & Microphone to “Allow”; if it already shows Allow, check Windows Settings → Privacy & security → Camera / Microphone (turn on desktop-app access). Devices come back on automatically — no reload needed.";
  }
  if (state === "prompt") {
    if (noDeviceText) return noDeviceText;
    return "Tap “Enable” (or the camera button) — your browser will ask for permission; choose Allow and your devices come back on automatically.";
  }
  return message;
}

export interface CallRoomProps {
  /** Legacy prop: call/meeting code (socket join accepts code or UUID). */
  roomId?: string;
  callId?: string;
  meetingId?: string;
  callType?: "audio" | "video";
  onLeave: () => void;
  userName?: string;
  isHost?: boolean;
  waitingRoomEnabled?: boolean;
  /** Provider credentials from the join endpoint (backend decides). */
  calling?: CallingCredentials | null;
  teamMembers?: any[];
  currentParticipantIds?: string[];
  initialParticipants?: Array<{
    userId: string;
    status: "invited" | "joined" | "left";
    joinedAt?: string;
    leftAt?: string;
  }>;
  inviteDetails?: {
    title?: string;
    code?: string;
    password?: string | null;
    waitingRoomEnabled?: boolean;
    startTime?: string;
  } | null;
  /** Live label shown in the top bar (meeting title / call code). */
  title?: string;
  /** Legacy hooks used by the Calls page to track roster changes. */
  onParticipantsAdded?: (participantIds: string[]) => void;
  onParticipantStatusChange?: (payload: { userId: string; status: "invited" | "joined" | "left" }) => void;
}

type Phase = "joining" | "waiting" | "connected" | "error" | "ended";

const ROOM_BG = "bg-[#050D24]";

/** Captions on/off preference survives reloads. */
const CAPTIONS_STORAGE_KEY = "metricorex:captions-enabled";

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}

type GridTile = { key: string; kind: "screen" | "camera"; participant: RemoteParticipant | null; name?: string };

/**
 * The Metricorex Call Room.
 *
 * Provider-agnostic: media is owned by a CallingClient (LiveKit or MediaSoup —
 * chosen from the backend's `calling` credentials), while presence, waiting
 * room, chat, captions, duration limits and moderation stay app-level on
 * Socket.IO. Users never see provider names.
 *
 * UX: Google Meet-style stage — tap any tile to pin it big; screen shares
 * auto-stage; the speaker's card glows; the whole call can minimize into a
 * floating bubble while media keeps running.
 */
export function CallRoom({
  roomId,
  callId,
  meetingId,
  callType = "video",
  onLeave,
  userName,
  isHost = false,
  waitingRoomEnabled = false,
  calling,
  initialParticipants,
  inviteDetails,
  title,
  onParticipantsAdded,
  onParticipantStatusChange,
}: CallRoomProps) {
  void onParticipantStatusChange;
  const { toast } = useToast();
  const identity = callId || meetingId || roomId || "";
  const isMeeting = !!meetingId;
  const prefix = isMeeting ? "meeting" : "call";
  const token = typeof window !== "undefined" ? localStorage.getItem("token") : null;
  const isGuest = !token;
  const localUserId = useMemo(() => {
    if (typeof window === "undefined") return "";
    return localStorage.getItem("userId") || (isGuest ? `guest-local-${Math.random().toString(36).slice(2, 10)}` : "");
  }, [isGuest]);
  const displayName = userName || (typeof window !== "undefined" ? localStorage.getItem("userName") || "You" : "You");

  const { isConnected, getSocket } = useSocket({ userId: localUserId || undefined, userName: displayName });

  // ------------------------------------------------------------------
  // Room state
  // ------------------------------------------------------------------
  const [phase, setPhase] = useState<Phase>("joining");
  const [phaseMessage, setPhaseMessage] = useState<string>("Preparing to join…");
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [endedInfo, setEndedInfo] = useState<string | null>(null);
  const [echoWarning, setEchoWarning] = useState(false);

  const [appParticipants, setAppParticipants] = useState<RoomAppParticipant[]>(() => {
    const initial: RoomAppParticipant[] = (initialParticipants || [])
      .filter((p) => p.status === "joined" || p.status === "invited")
      .map((p) => ({
        id: p.userId,
        name: p.userId === localUserId ? displayName : "Participant",
        isHost: false,
        audioEnabled: true,
        videoEnabled: true,
        screenSharing: false,
        isLocal: p.userId === localUserId,
      }));
    return initial;
  });
  const [mediaParticipants, setMediaParticipants] = useState<RemoteParticipant[]>([]);
  /** Live mirror for non-reactive readers (recorder audio re-scan). */
  const mediaParticipantsRef = useRef<RemoteParticipant[]>([]);
  mediaParticipantsRef.current = mediaParticipants;

  const [mediaState, setMediaState] = useState<LocalMediaState>({ audioEnabled: true, videoEnabled: callType !== "audio", screenSharing: false });
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [localScreenStream, setLocalScreenStream] = useState<MediaStream | null>(null);
  const [connectionError, setConnectionError] = useState("");
  const [mediaBlocked, setMediaBlocked] = useState<string | null>(null);
  const [activeSpeakerId, setActiveSpeakerId] = useState<string | null>(null);

  const [chatOpen, setChatOpen] = useState(false);
  const [participantsOpen, setParticipantsOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [chatMessages, setChatMessages] = useState<RoomChatMessage[]>([]);
  const [unreadChat, setUnreadChat] = useState(0);

  const [captionsEnabled, setCaptionsEnabled] = useState(() => {
    if (typeof window === "undefined") return false;
    try {
      return localStorage.getItem(CAPTIONS_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });

  // MetricAi Call Copilot — per-user caption translation + live AI insights.
  const [captionLanguage, setCaptionLanguage] = useState(() => {
    try {
      return localStorage.getItem("metricorex:caption-language") || "";
    } catch {
      return "";
    }
  });
  const [translatedCaption, setTranslatedCaption] = useState<{
    text: string;
    speakerName: string;
    lang: string;
    ts: number;
  } | null>(null);
  const [liveInsights, setLiveInsights] = useState<{
    summary: string;
    keyPoints: string[];
    actionItems: string[];
    generatedAt: string;
  } | null>(null);
  const [insightsVisible, setInsightsVisible] = useState(false);
  const [captionSegments, setCaptionSegments] = useState<CaptionItem[]>([]);
  const [recordingActive, setRecordingActive] = useState(false);
  /** Live mirror of recordingActive — leave/unmount teardown must never read a stale closure. */
  const recordingActiveRef = useRef(false);
  recordingActiveRef.current = recordingActive;
  const [waitingUnadmitted, setWaitingUnadmitted] = useState(false);
  const [waitingQueue, setWaitingQueue] = useState<RoomWaitingEntry[]>([]);

  const [pinnedKey, setPinnedKey] = useState<string | null>(null);

  // Fullscreen stage (layout/display control — header icon + toolbar + More).
  const [fullscreenActive, setFullscreenActive] = useState(false);
  useEffect(() => {
    const onFsChange = () => setFullscreenActive(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);
  const toggleFullscreen = useCallback(() => {
    try {
      if (document.fullscreenElement) {
        void document.exitFullscreen();
      } else {
        void document.documentElement.requestFullscreen();
      }
    } catch {
      // browsers without fullscreen (iOS Safari) — silently ignore
    }
  }, []);

  // Audio output routing (speaker/earpiece/bluetooth) — see lib/calling/audio-routing.
  const [audioOutputs, setAudioOutputs] = useState<AudioOutputDevice[]>([]);
  const [selectedSinkId, setSelectedSinkId] = useState<string>(() => loadPersistedSinkId());
  const [sinkSupported] = useState(() => supportsSinkId());
  /** Throttle for interim caption relays (socket flooding guard). */
  const interimCaptionRef = useRef<{ text: string; lastEmitted: number }>({ text: "", lastEmitted: 0 });

  const [endsAt, setEndsAt] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());

  // ------------------------------------------------------------------
  // Reactions + raised hands (app-level socket events, room-wide)
  // ------------------------------------------------------------------
  const REACTION_EMOJIS = ["👍", "❤️", "😂", "😮", "👏", "🎉"];
  const [reactionsOpen, setReactionsOpen] = useState(false);
  const [floatingReactions, setFloatingReactions] = useState<
    Array<{ id: string; emoji: string; fromName?: string; x: number; tilt: number }>
  >([]);
  const [raisedHands, setRaisedHands] = useState<Record<string, { name: string; ts: number }>>({});
  /** Echo guard — a just-sent local reaction is already animated on click. */
  const lastLocalReactionRef = useRef<{ emoji: string; at: number }>({ emoji: "", at: 0 });

  const clientRef = useRef<CallingClient | null>(null);
  const credentialsRef = useRef<CallingCredentials | null>(calling || null);
  const admittedRef = useRef(false);
  const joinAckedRef = useRef(false);
  const chatPanelOpenRef = useRef(false);
  chatPanelOpenRef.current = chatOpen;
  const participantsOpenRef = useRef(false);
  participantsOpenRef.current = participantsOpen;
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  /** Teardown for the composite recorder (audio mixer, canvas loop, hidden videos). */
  const recordingCleanupRef = useRef<(() => void) | null>(null);
  const recognitionRef = useRef<any>(null);
  /** Live mirrors for the recognition lifecycle (restart loops, teardown). */
  const captionsEnabledRef = useRef(false);
  const captionRestartTimerRef = useRef<number | undefined>(undefined);
  const clientUnsubsRef = useRef<Array<() => void>>([]);
  /** Late-bound handle so a failed connect can re-invoke connectMedia. */
  const connectMediaRef = useRef<(creds: CallingCredentials | null) => void>(() => undefined);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const captionsSupported = typeof window !== "undefined" && !!((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);
  /** Requested-but-not-yet-applied media intents (client still connecting). */
  const pendingAudioRef = useRef<boolean | null>(null);
  const pendingVideoRef = useRef<boolean | null>(null);
  /** Late-bound enableBlockedMedia so the permission watcher stays fresh. */
  const enableBlockedMediaRef = useRef<() => void>(() => undefined);

  const remainingMs = endsAt ? Math.max(0, new Date(endsAt).getTime() - now) : null;
  const effectiveRoomId = identity;

  // ------------------------------------------------------------------
  // Inviting people — the room is a global overlay, so window.location
  // is NOT the room URL. Build the real deep link (/meetings/:code or
  // /calls/:code) from the room code so "Copy invite link" always
  // carries the IDs and lands joiners in the room directly.
  // ------------------------------------------------------------------
  const inviteCode = inviteDetails?.code || roomId || callId || meetingId || identity || "";
  const inviteUrl =
    typeof window !== "undefined"
      ? inviteCode
        ? `${window.location.origin}/${isMeeting ? "meetings" : "calls"}/${inviteCode}`
        : window.location.href
      : "";
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteTeam, setInviteTeam] = useState<TeamMember[]>([]);
  const openInviteModal = useCallback(() => {
    setInviteOpen(true);
    api
      .get("/team")
      .then((res) => setInviteTeam(unwrapApiData<TeamMember[]>(res.data, "Failed to fetch team members") || []))
      .catch(() => undefined); // the modal still supports email-only invites
  }, []);

  const emitRoom = useCallback((event: string, payload: any, ack?: (resp: any) => void) => {
    const socket = getSingletonSocket();
    if (!socket) return;
    if (ack) socket.emit(event, payload, ack);
    else socket.emit(event, payload);
  }, []);

  /** Spawn a floating emoji rising from the bottom of the stage area.
   * Capped at ~8 concurrent animations; each self-removes after ~3s. */
  const spawnReaction = useCallback((emoji: string, fromName?: string) => {
    const id = `react-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const item = {
      id,
      emoji,
      fromName,
      x: 12 + Math.random() * 72,
      tilt: Math.round(Math.random() * 24 - 12),
    };
    setFloatingReactions((prev) => (prev.length >= 8 ? [...prev.slice(prev.length - 7), item] : [...prev, item]));
    window.setTimeout(() => {
      setFloatingReactions((prev) => prev.filter((r) => r.id !== id));
    }, 3000);
  }, []);

  const sendReaction = useCallback(
    (emoji: string) => {
      lastLocalReactionRef.current = { emoji, at: Date.now() };
      emitRoom("call:reaction", { roomCode: effectiveRoomId, emoji });
      // Instant local feedback — the server echo is deduped in the listener.
      spawnReaction(emoji);
    },
    [effectiveRoomId, emitRoom, spawnReaction],
  );

  const toggleRaiseHand = useCallback(() => {
    const raised = !raisedHands[localUserId];
    setRaisedHands((prev) => {
      const next = { ...prev };
      if (raised) next[localUserId] = { name: displayName, ts: Date.now() };
      else delete next[localUserId];
      return next;
    });
    emitRoom("call:raise-hand", { roomCode: effectiveRoomId, raised });
  }, [displayName, effectiveRoomId, emitRoom, localUserId, raisedHands]);

  /** Server-side (Egress) recording id when one is active for this room. */
  const serverRecordingIdRef = useRef<string | null>(null);
  /** One silent reconnect with freshly-minted credentials per join attempt. */
  const mediaRetryRef = useRef(0);

  const teardownMediaClient = useCallback(() => {
    const c = clientRef.current;
    clientRef.current = null;
    for (const fn of clientUnsubsRef.current) {
      try { fn(); } catch { /* ignore */ }
    }
    clientUnsubsRef.current = [];
    if (c) {
      // destroy() is the single authoritative teardown: stops every local
      // track, closes the room/transports, detaches media elements, clears
      // reconnect timers and resets internal state (idempotent).
      try { c.destroy().catch(() => undefined); } catch { /* ignore */ }
    }
  }, []);

  // ------------------------------------------------------------------
  // Cleanup — the ONE authoritative path (used by leave button, call:end,
  // unexpected disconnect, unmount and beforeunload).
  // ------------------------------------------------------------------
  const cleanupCallMedia = useCallback(() => {
    teardownMediaClient();
    stopLocalRecognition();
    stopRecording(false);
    reportLocalStream(null);
    setCaptionSegments([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [teardownMediaClient]);

  /** Re-mint media credentials — the backend may hand back MediaSoup creds
   * when the previously-selected provider (e.g. LiveKit) is unreachable. */
  const refreshCredentials = useCallback(async (): Promise<CallingCredentials | null> => {
    try {
      const res = await api.post("/rtc/token", {
        roomType: isMeeting ? "meeting" : "call",
        roomId: effectiveRoomId,
      });
      const creds = res?.data?.data?.credentials || res?.data?.credentials;
      if (creds?.provider) {
        credentialsRef.current = creds as CallingCredentials;
        return creds as CallingCredentials;
      }
    } catch (err: any) {
      console.warn("[call-room] credential refresh failed:", err?.response?.data?.error || err?.message);
    }
    return null;
  }, [effectiveRoomId, isMeeting]);

  // ------------------------------------------------------------------
  // Socket room lifecycle (presence / waiting room / duration / chat)
  // ------------------------------------------------------------------

  const connectMedia = useCallback((creds: CallingCredentials | null) => {
    const socket = getSingletonSocket();
    if (!socket || clientRef.current) return;
    const client = createCallingClient({
      credentials: creds,
      socket,
      roomId: effectiveRoomId,
      userId: localUserId,
      userName: displayName,
      isHost,
      callType,
      startWithAudio: pendingAudioRef.current !== null ? pendingAudioRef.current : true,
      startWithVideo: pendingVideoRef.current !== null ? pendingVideoRef.current : callType !== "audio",
    });
    clientUnsubsRef.current.push(
      client.on("participants", (list) => setMediaParticipants(list)),
      client.on("local:state", (s) => {
        setMediaState(s);
        // Publish the live local camera stream for the minimized bubble.
        reportLocalStream(client.getLocalVideoStream());
      }),
      client.on("local:stream", setLocalStream),
      client.on("local:screen", setLocalScreenStream),
      client.on("connection", (c) => {
        setConnection(c);
        if (c === "disconnected" && clientRef.current) {
          // The room is gone for good (LiveKit reconnect exhausted / MediaSoup
          // transport failed). Tear down all media — no zombie tracks, elements
          // or "Connected" header — and surface the rejoin screen.
          teardownMediaClient();
          setConnectionError("Your connection to the call was lost.");
          setPhase((cur) => (cur === "ended" ? cur : "error"));
        }
      }),
      client.on("active-speaker", ({ id }) => setActiveSpeakerId(id || null)),
      client.on("media:error", (e) => {
        const msg = String(e?.message || "");
        // Screen-share and camera-switch failures are NOT a mic/cam
        // permission problem — the "Enable" banner (mic/cam recovery) makes
        // no sense for them. Toast instead.
        if (/screen|getDisplayMedia/i.test(msg)) {
          toast({ title: "Screen share unavailable", description: msg });
          return;
        }
        if (/camera switch|other camera/i.test(msg)) {
          toast({ title: "Camera", description: msg });
          return;
        }
        // The denial text can be wrong about WHERE access is blocked: with
        // the site permission granted, getUserMedia still throws
        // NotAllowedError when the OS privacy layer (Windows/macOS camera &
        // microphone toggles) blocks the device — the "already enabled but
        // it keeps asking" case. Re-describe via the Permissions API before
        // showing the banner.
        void describeMediaBlock(e.message).then((described) => {
          setMediaBlocked(described);
        });
      }),
      client.on("error", (e) => {
        setConnectionError(e.message);
        toast({ title: "Connection notice", description: e.message });
      }),
    );
    // participant:updated needs a functional merge — wire manually:
    clientUnsubsRef.current.push(
      client.on("participant:updated", (p) => {
        setMediaParticipants((prev) => {
          const idx = prev.findIndex((x) => x.id === p.id);
          if (idx === -1) return [...prev, p];
          const next = [...prev];
          next[idx] = p;
          return next;
        });
      }),
    );
    clientUnsubsRef.current.push(
      client.on("participant:joined", (p) => {
        setMediaParticipants((prev) => (prev.some((x) => x.id === p.id) ? prev : [...prev, p]));
      }),
    );
    clientUnsubsRef.current.push(
      client.on("participant:left", ({ id }) => {
        setMediaParticipants((prev) => prev.filter((x) => x.id !== id));
        setPinnedKey((cur) => (cur === `p-${id}` ? null : cur));
      }),
    );
    clientRef.current = client;
    setConnection("connecting");
    client
      .connect()
      .then(() => {
        mediaRetryRef.current = 0;
        setPhase((cur) => (cur === "joining" ? "connected" : cur));
        // Apply any media intents the user toggled while connecting.
        const pAudio = pendingAudioRef.current;
        const pVideo = pendingVideoRef.current;
        pendingAudioRef.current = null;
        pendingVideoRef.current = null;
        if (pAudio !== null && pAudio !== client.getLocalState().audioEnabled) {
          client.setAudioEnabled(pAudio).catch(() => undefined);
        }
        if (pVideo !== null && pVideo !== client.getLocalState().videoEnabled) {
          client.setVideoEnabled(pVideo).catch(() => undefined);
        }
      })
      .catch(async (err) => {
        console.error("[call-room] media connect failed:", err);
        // Credentials can go stale between minting and connecting (e.g. the
        // media server dies in between). Re-fetch once — the backend now
        // health-checks LiveKit at mint time, so the retry either gets fresh
        // LiveKit credentials or MediaSoup ones and the call still happens.
        const failedProvider = credentialsRef.current?.provider;
        if (failedProvider === "livekit" && mediaRetryRef.current < 1) {
          mediaRetryRef.current += 1;
          teardownMediaClient();
          const fresh = await refreshCredentials();
          if (fresh) {
            connectMediaRef.current(fresh);
            return;
          }
        }
        setConnectionError(String(err?.message || "Unable to connect to the call media server"));
        setPhase("error");
      });
  }, [callType, displayName, effectiveRoomId, getSingletonSocket.length, isHost, localUserId, refreshCredentials, teardownMediaClient, toast]);
  connectMediaRef.current = connectMedia;

  const doSocketJoin = useCallback(() => {
    const socket = getSingletonSocket();
    if (!socket || !effectiveRoomId) return;
    emitRoom(
      `${prefix}:join`,
      {
        roomId: effectiveRoomId,
        // meeting:join historically read `data.meetingId`; send both keys so
        // the server resolves regardless of which one it keys on.
        meetingId: isMeeting ? effectiveRoomId : undefined,
        userId: localUserId,
        userName: displayName,
        isHost,
        audioEnabled: true,
        videoEnabled: callType !== "audio",
        isGuest,
        waitingRoomSupport: true,
      },
      (response: any) => {
        if (joinAckedRef.current) return;
        joinAckedRef.current = true;
        if (!response?.success) {
          setPhaseMessage(response?.error || "Unable to join this room");
          setPhase("error");
          return;
        }
        if (response.waitingRoom) {
          setWaitingUnadmitted(true);
          setPhase("waiting");
          setPhaseMessage("Waiting for the host to admit you…");
          return;
        }
        admittedRef.current = true;
        if (response.endsAt) setEndsAt(response.endsAt);
        if (response.calling && !credentialsRef.current) credentialsRef.current = response.calling;
        if (Array.isArray(response.participantsList)) {
          setAppParticipants((prev) => {
            const map = new Map(prev.map((p) => [p.id, p]));
            for (const p of response.participantsList) {
              map.set(p.id, {
                id: p.id,
                name: p.name || "Participant",
                isHost: !!p.isHost,
                audioEnabled: p.audioEnabled !== false,
                videoEnabled: p.videoEnabled !== false,
                screenSharing: !!p.screenSharing,
                isGuest: !!p.isGuest,
                isLocal: p.id === localUserId,
              });
            }
            return Array.from(map.values());
          });
        }
        setPhase("connected");
        // Hosts pick up anyone already waiting in the room.
        if (isHost) {
          emitRoom("waiting-room:get-queue", { roomId: effectiveRoomId, meetingId: isMeeting ? effectiveRoomId : undefined }, (resp: any) => {
            if (resp?.queue && Array.isArray(resp.queue)) setWaitingQueue(normalizeQueue(resp.queue));
          });
        }
        connectMedia(credentialsRef.current);
      },
    );
  }, [callType, connectMedia, displayName, effectiveRoomId, emitRoom, isGuest, isHost, isMeeting, localUserId, prefix]);

  function normalizeQueue(queue: any[]): RoomWaitingEntry[] {
    return queue
      .filter((e) => e && (e.participantId || e.userId))
      .map((e) => ({
        participantId: String(e.participantId || e.userId),
        userName: String(e.userName || e.participantName || e.name || "Guest"),
        isGuest: !!e.isGuest,
        since: e.since != null ? new Date(typeof e.since === "number" ? e.since : Date.parse(e.since)).toISOString() : undefined,
      }));
  }

  // wait for socket connection, then join
  useEffect(() => {
    if (phase !== "joining") return;
    if (!isConnected || !effectiveRoomId) {
      const t = setTimeout(() => {
        if (!joinAckedRef.current && phase === "joining") {
          setPhaseMessage("Still connecting… check your internet connection.");
        }
      }, 6000);
      return () => clearTimeout(t);
    }
    doSocketJoin();
  }, [doSocketJoin, effectiveRoomId, isConnected, phase]);

  // join watchdog — never leave the user stuck on "Preparing to join…"
  useEffect(() => {
    if (phase !== "joining") return;
    const t = setTimeout(() => {
      if (phase === "joining") {
        setPhaseMessage("This is taking longer than expected.");
      }
    }, 15000);
    return () => clearTimeout(t);
  }, [phase]);

  // App-level socket events
  // NOTE on deps: this effect must RE-RUN when the underlying singleton socket
  // is replaced. `setSocketAuth` (guest joins, account switches) destroys and
  // recreates the socket — handlers attached to the old instance are lost with
  // it. `isConnected` flips false→true on the new connection, forcing a re-run,
  // so chat / captions / reactions / waiting-room events are never orphaned on
  // a dead socket (the live-captions-never-appear bug).
  useEffect(() => {
    const socket = getSingletonSocket();
    if (!socket) return;
    const handlers: Array<[string, (p: any) => void]> = [
      [`${prefix}:participant-joined`, (p) => {
        const id = p?.userId || p?.id;
        if (!id || id === localUserId) return;
        setAppParticipants((prev) =>
          prev.some((x) => x.id === id)
            ? prev
            : [...prev, {
                id,
                name: p?.userName || "Participant",
                isHost: !!p?.isHost,
                audioEnabled: true,
                videoEnabled: true,
                screenSharing: false,
                isGuest: !!p?.isGuest,
                isLocal: false,
              }],
        );
        onParticipantsAdded?.([id]);
      }],
      [`${prefix}:participants-list`, (p) => {
        if (p?.endsAt) setEndsAt(p.endsAt);
        if (Array.isArray(p?.participants)) {
          setAppParticipants(
            p.participants.map((x: any) => ({
              id: x.id,
              name: x.name || "Participant",
              isHost: !!x.isHost,
              audioEnabled: x.audioEnabled !== false,
              videoEnabled: x.videoEnabled !== false,
              screenSharing: !!x.screenSharing,
              isGuest: !!x.isGuest,
              isLocal: x.id === localUserId,
            })),
          );
        }
      }],
      [`${prefix}:duration-started`, (p) => p?.endsAt && setEndsAt(p.endsAt)],
      [`${prefix}:duration-active`, (p) => p?.endsAt && setEndsAt(p.endsAt)],
      [`${prefix}:countdown-warning`, (p) => {
        const mins = p?.remainingMs ? Math.ceil(p.remainingMs / 60000) : 1;
        toast({
          title: "Meeting ending soon",
          description: `Your plan's meeting time is almost over (${mins} min remaining).`,
        });
      }],
      [`${prefix}:ended`, (p) => {
        setEndedInfo(p?.reason === "duration_limit" ? "The meeting time limit for this plan was reached." : "This call has ended.");
        setPhase("ended");
        // call:end / duration-limit — same authoritative cleanup as leaving:
        // stop tracks, detach elements, clear timers and any stale UI state.
        cleanupCallMedia();
      }],
      [`waiting-room:admitted`, (p: any) => {
        const roomId = p?.roomId;
        if (roomId && roomId !== effectiveRoomId) {
          // admitted payload may carry the resolved UUID — accept it
          setEndsAt(p?.endsAt || null);
        }
        admittedRef.current = true;
        setWaitingUnadmitted(false);
        setPhase("connected");
        joinAckedRef.current = true;
        // REST re-sync (auth users) then join media with fresh credentials
        (async () => {
          try {
            if (!isGuest) {
              const res = isMeeting
                ? await api.post(`/meetings/${effectiveRoomId}/join`, {})
                : await api.post(`/calls/${effectiveRoomId}/join`, {});
              const creds = res?.data?.data?.calling || res?.data?.calling;
              if (creds) credentialsRef.current = creds;
            }
          } catch {
            // REST re-sync is best effort — the socket join already admitted us
          }
          connectMedia(credentialsRef.current);
        })();
      }],
      [`waiting-room:denied`, () => {
        setEndedInfo("The host declined your request to join.");
        setPhase("ended");
      }],
      // Host-side waiting-room updates
      [`waiting-room:pending`, (p: any) => {
        const pid = p?.participantId || p?.userId;
        if (!pid) return;
        setWaitingQueue((prev) =>
          prev.some((x) => x.participantId === pid)
            ? prev
            : [...prev, {
                participantId: String(pid),
                userName: String(p?.userName || p?.participantName || "Guest"),
                isGuest: !!p?.isGuest,
                since: new Date().toISOString(),
              }],
        );
        if (!participantsOpenRef.current) {
          toast({ title: "Someone is waiting to join", description: `${p?.userName || p?.participantName || "A participant"} is in the waiting room.` });
        }
      }],
      [`waiting-room:queue`, (p: any) => {
        if (Array.isArray(p?.queue)) setWaitingQueue(normalizeQueue(p.queue));
      }],
      [`${prefix}:participant-removed`, (p) => {
        if (p?.userId === localUserId) {
          setEndedInfo("You were removed from this call by the host.");
          setPhase("ended");
        } else if (p?.userId) {
          setMediaParticipants((prev) => prev.filter((x) => x.id !== p.userId));
          setAppParticipants((prev) => prev.filter((x) => x.id !== p.userId));
          setWaitingQueue((prev) => prev.filter((x) => x.participantId !== p.userId));
          setRaisedHands((prev) => {
            const next = { ...prev };
            delete next[p.userId];
            return next;
          });
        }
      }],
      [`${prefix}:participant-mute-requested`, (p) => {
        if (p?.userId === localUserId && clientRef.current) {
          clientRef.current.setAudioEnabled(false).catch(() => {});
          toast({ title: "Muted by host" });
        }
      }],
      [`${prefix}:media-state`, (p) => {
        if (!p?.userId || p.userId === localUserId) return;
        setAppParticipants((prev) =>
          prev.map((x) =>
            x.id === p.userId
              ? { ...x, audioEnabled: p.audioEnabled !== false, videoEnabled: p.videoEnabled !== false, screenSharing: !!p.screenSharing }
              : x,
          ),
        );
      }],
      [`${prefix}:participant-media-state`, (p) => {
        if (!p?.userId || p.userId === localUserId) return;
        setAppParticipants((prev) =>
          prev.map((x) =>
            x.id === p.userId
              ? { ...x, audioEnabled: p.audioEnabled !== false, videoEnabled: p.videoEnabled !== false, screenSharing: !!p.screenSharing }
              : x,
          ),
        );
      }],
      [`${prefix}:multi-device`, () => setEchoWarning(true)],
      [`meeting-chat:message`, (m) => {
        const message: RoomChatMessage = {
          id: `${m?.timestamp}-${m?.userId}-${Math.random().toString(36).slice(2, 6)}`,
          userId: m?.userId || "",
          senderName: m?.senderName || m?.userName || "Guest",
          message: m?.message || "",
          timestamp: m?.timestamp || new Date().toISOString(),
          isLocal: m?.userId === localUserId,
        };
        setChatMessages((prev) => [...prev, message]);
        if (!chatPanelOpenRef.current && message.userId !== localUserId) {
          setUnreadChat((n) => n + 1);
        }
      }],
      [`caption:updated`, (c) => {
        if (!c?.text) return;
        // Rolling buffer: last 3 finals + trailing interim, stable ids so the
        // pill updates in place (see lib/calling/captions.ts).
        setCaptionSegments((prev) =>
          applyCaptionSegment(prev, {
            id: typeof c.id === "string" && c.id ? c.id : nextCaptionId(String(c.speakerId || "spk"), String(c.ts || new Date().toISOString())),
            speakerId: String(c.speakerId || ""),
            speakerName: String(c.speakerName || "Speaker"),
            text: String(c.text),
            ts: String(c.ts || new Date().toISOString()),
            isFinal: c.isFinal !== false,
          }),
        );
      }],
      [`caption:translated`, (c: any) => {
        if (!c?.translation) return;
        setTranslatedCaption({
          text: String(c.translation),
          speakerName: String(c.speakerName || "Speaker"),
          lang: String(c.targetLanguage || ""),
          ts: Date.now(),
        });
      }],
      [`call:ai-insights`, (p: any) => {
        if (!p?.summary) return;
        setLiveInsights({
          summary: String(p.summary),
          keyPoints: Array.isArray(p.keyPoints) ? p.keyPoints.map(String) : [],
          actionItems: Array.isArray(p.actionItems) ? p.actionItems.map(String) : [],
          generatedAt: String(p.generatedAt || new Date().toISOString()),
        });
        setInsightsVisible(true);
      }],
      [`call:reaction-received`, (p: any) => {
        if (!p?.emoji) return;
        // The backend may echo the sender's own reaction back — skip it when it
        // matches a reaction we just emitted locally (already animated).
        const last = lastLocalReactionRef.current;
        if (p?.fromName === displayName && last.emoji === p.emoji && Date.now() - last.at < 2500) {
          lastLocalReactionRef.current = { emoji: "", at: 0 };
          return;
        }
        spawnReaction(String(p.emoji), p?.fromName ? String(p.fromName) : undefined);
      }],
      [`call:hand-updated`, (p: any) => {
        const userId = String(p?.userId || "");
        if (!userId) return;
        setRaisedHands((prev) => {
          const next = { ...prev };
          if (p?.raised) next[userId] = { name: String(p?.name || "Participant"), ts: Number(p?.ts) || Date.now() };
          else delete next[userId];
          return next;
        });
      }],
      [`recording:started`, (p: any) => {
        setRecordingActive(true);
        if (p?.recordingId && p?.mode === "server") serverRecordingIdRef.current = p.recordingId;
      }],
      [`recording:stopped`, () => {
        setRecordingActive(false);
        serverRecordingIdRef.current = null;
      }],
      [`screen-share:started`, (p) => {
        if (p?.userName && p?.userName !== displayName) {
          setAppParticipants((prev) => prev.map((x) => (x.name === p.userName ? { ...x, screenSharing: true } : x)));
        }
      }],
      [`screen-share:stopped`, (p) => {
        if (p?.userName) {
          setAppParticipants((prev) => prev.map((x) => (x.name === p.userName ? { ...x, screenSharing: false } : x)));
        }
      }],
    ];

    for (const [event, handler] of handlers) {
      socket.on(event, handler);
    }
    return () => {
      for (const [event, handler] of handlers) {
        socket.off(event, handler);
      }
    };
    // isConnected intentionally included — see the NOTE above this effect.
  }, [isConnected, connectMedia, displayName, effectiveRoomId, isGuest, isMeeting, localUserId, prefix, spawnReaction, toast]);

  // Socket reconnection handling — never strand a participant.
  useEffect(() => {
    const socket = getSingletonSocket();
    if (!socket) return;
    const onDisconnect = () => {
      setConnection("reconnecting");
      clientRef.current && (clientRef.current as any).markSocketReconnecting?.();
    };
    const onReconnect = () => {
      clientRef.current && (clientRef.current as any).resumeAfterSocketReconnect?.();
      // re-join presence room (idempotent)
      joinAckedRef.current = false;
      doSocketJoin();
    };
    socket.on("disconnect", onDisconnect);
    socket.io.on("reconnect", onReconnect);
    return () => {
      socket.off("disconnect", onDisconnect);
      socket.io.off("reconnect", onReconnect);
    };
  }, [doSocketJoin, getSingletonSocket.length]);

  // ticking clock for duration + timer chips
  useEffect(() => {
    timerRef.current = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, []);

  // elapsed display (from join time)
  const joinedAtRef = useRef<number>(Date.now());

  // Cleanup on unmount + beforeunload
  useEffect(() => {
    const handleBeforeUnload = () => {
      // Page is going away — best-effort synchronous cleanup: stop tracks and
      // notify the room. Socket emit may not flush; destroy() stops the
      // camera/mic synchronously which is what matters most.
      try {
        const socket = getSingletonSocket();
        if (socket && effectiveRoomId && joinAckedRef.current) {
          socket.emit(`${prefix}:leave`, { roomId: effectiveRoomId, meetingId: isMeeting ? effectiveRoomId : undefined, userId: localUserId, userName: displayName });
        }
      } catch {
        // ignore
      }
      try {
        clientRef.current?.destroy?.();
      } catch {
        // ignore
      }
      clientRef.current = null;
      reportLocalStream(null);
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      for (const fn of clientUnsubsRef.current) {
        try { fn(); } catch { /* ignore */ }
      }
      clientUnsubsRef.current = [];
      try {
        clientRef.current?.destroy?.();
      } catch {
        // ignore
      }
      clientRef.current = null;
      stopLocalRecognition();
      stopRecording(false);
      reportLocalStream(null);
      if (effectiveRoomId && joinAckedRef.current) {
        emitRoom(`${prefix}:leave`, { roomId: effectiveRoomId, meetingId: isMeeting ? effectiveRoomId : undefined, userId: localUserId, userName: displayName });
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ------------------------------------------------------------------
  // Controls
  // ------------------------------------------------------------------
  const applyMediaIntent = useCallback(async (kind: "audio" | "video", next: boolean) => {
    const client = clientRef.current;
    if (!client || connection !== "connected") {
      // The media client is still connecting — remember the intent and apply
      // it the moment the client is live (see connectMedia's then handler).
      if (kind === "audio") pendingAudioRef.current = next;
      else pendingVideoRef.current = next;
      setMediaState((s) => (kind === "audio" ? { ...s, audioEnabled: next } : { ...s, videoEnabled: next }));
      toast({
        title: next ? "Turning it on…" : "Turning it off…",
        description: "The call is still connecting — your change will apply in a moment.",
      });
      return;
    }
    try {
      if (kind === "audio") await client.setAudioEnabled(next);
      else await client.setVideoEnabled(next);
      setMediaState((s) => (kind === "audio" ? { ...s, audioEnabled: next } : { ...s, videoEnabled: next }));
      setMediaBlocked(null);
      emitRoom(`${prefix}:participant-media-state`, {
        roomId: effectiveRoomId,
        userId: localUserId,
        audioEnabled: kind === "audio" ? next : mediaState.audioEnabled,
        videoEnabled: kind === "video" ? next : mediaState.videoEnabled,
        screenSharing: mediaState.screenSharing,
      });
    } catch (err: any) {
      const name = String(err?.name || "");
      if (
        name === "NotAllowedError" ||
        name === "NotFoundError" ||
        name === "NotReadableError" ||
        name === "OverconstrainedError" ||
        /denied|permission/i.test(String(err?.message || ""))
      ) {
        // Name the actual blocker instead of the generic "blocked" text:
        // NotFoundError → no device, NotReadableError → another app holds it,
        // NotAllowedError → browser or OS privacy layer (Permissions API
        // decides which guidance applies).
        const device = kind === "audio" ? "microphone" : "camera";
        let base: string;
        if (name === "NotFoundError" || name === "OverconstrainedError") {
          base = `No ${device} was found on this device.`;
        } else if (name === "NotReadableError" || name === "TrackStartError") {
          base = `Your ${device} is in use by another app. Close it (Zoom, Teams, another meeting tab) and tap Enable.`;
        } else {
          base =
            kind === "audio"
              ? "Microphone access is blocked. Tap “Enable” to allow it."
              : "Camera access is blocked. Tap “Enable” to allow it.";
        }
        void describeMediaBlock(base).then(setMediaBlocked);
      } else {
        toast({ title: "Could not change media", description: String(err?.message || "Try again in a moment.") });
      }
    }
  }, [connection, effectiveRoomId, emitRoom, localUserId, mediaState, prefix, toast]);

  const toggleAudio = useCallback(() => {
    applyMediaIntent("audio", !mediaState.audioEnabled);
  }, [applyMediaIntent, mediaState.audioEnabled]);

  const toggleVideo = useCallback(() => {
    applyMediaIntent("video", !mediaState.videoEnabled);
  }, [applyMediaIntent, mediaState.videoEnabled]);

  /**
   * Re-request blocked permissions and re-publish. Mic and camera recover
   * independently — the old mic-first-and-throw ordering meant one denied
   * device permanently blocked the other's retry (camera tap did nothing
   * while the mic was also blocked).
   */
  const enableBlockedMedia = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    const attempt = async (kind: "audio" | "video"): Promise<DOMException | null> => {
      try {
        if (kind === "audio") await client.setAudioEnabled(true);
        else await client.setVideoEnabled(true);
        return null;
      } catch (err) {
        return err as DOMException;
      }
    };
    const [micErr, camErr] = await Promise.all([
      mediaState.audioEnabled || callType === "audio" ? null : attempt("audio"),
      mediaState.videoEnabled || callType === "audio" ? null : attempt("video"),
    ]);

    // Full success — everything requested is live again.
    if (!micErr && !camErr) {
      setMediaBlocked(null);
      toast({ title: "Media enabled", description: "You are back on air." });
      return;
    }

    // PARTIAL success: exactly one device recovered. Announce the win and
    // keep the banner only for the device still blocked — all-or-nothing
    // handling left the banner up after the camera HAD come back, which read
    // as "still broken" even though recovery worked.
    if ((micErr === null) !== (camErr === null)) {
      const recovered = micErr ? "Camera" : "Microphone";
      const remaining = micErr ? "microphone" : "camera";
      const failedErr = (micErr || camErr) as DOMException;
      const failedName = String(failedErr?.name || "");
      if (failedName === "NotReadableError" || failedName === "TrackStartError") {
        setMediaBlocked(
          `Your ${remaining} is in use by another app. Close it and tap Enable.`,
        );
        toast({
          title: `${recovered} is on`,
          description: `Your ${remaining} is in use by another app — close it (Zoom, Teams, another meeting tab) and tap Enable.`,
        });
        return;
      }
      const remainingState = await queryMediaPermissionState();
      if (remainingState === "denied") {
        const counts = await mediaDeviceCounts();
        const noneLeft = remaining === "camera" ? counts.cams === 0 : counts.mics === 0;
        toast({
          title: `${recovered} is on`,
          description: noneLeft
            ? `Your ${recovered.toLowerCase()} is on, but the browser cannot see any ${remaining} on this machine — check Windows Settings → Privacy & security → Camera / Microphone, then tap Enable.`
            : `Your ${remaining} is still blocked — click the camera/lock icon in the address bar and set it to Allow.`,
        });
      } else if (remainingState === "granted") {
        toast({
          title: `${recovered} is on`,
          description: `Your ${remaining} failed again — make sure no other app is using it, then tap Enable.`,
        });
      } else {
        toast({
          title: `${recovered} is on`,
          description: `Tap Enable again for the ${remaining} — the browser will ask; choose Allow.`,
        });
      }
      setMediaBlocked(
        await describeMediaBlock(
          `${remaining === "microphone" ? "Microphone" : "Camera"} access is blocked. Tap “Enable” to allow it.`,
        ),
      );
      return;
    }

    // Both failed — name the real blocker. The raw browser error goes into
    // the toast: getUserMedia messages ("Permission dismissed by user",
    // "Requested device not found", "Permission denied by system"…) are the
    // only precise signal for which layer actually refused.
    const failed = (micErr as DOMException) || (camErr as DOMException);
    const name = String(failed?.name || "");
    const rawErr = failed?.message ? ` (browser said: “${failed.message}”)` : "";
    // The device is held by another app (Zoom/Teams/browser tab) — the
    // classic NotReadableError. Telling the user to open site settings is
    // wrong; name the actual cause.
    if (name === "NotReadableError" || name === "TrackStartError") {
      toast({
        title: "Device is busy",
        description:
          "Your camera/microphone is in use by another app. Close it (Zoom, Teams, another meeting tab) and tap Enable again." +
          rawErr,
      });
      setMediaBlocked(
        "Your camera/microphone is in use by another app. Close it and tap Enable.",
      );
      return;
    }
    // With the site permission granted, a NotAllowedError means the OS
    // privacy layer is blocking — point there instead of browser settings.
    const siteState = await queryMediaPermissionState();
    if (siteState === "granted") {
      toast({
        title: "Permission still blocked",
        description:
          "Browser access is ON, but the system is blocking the device. Check Windows Settings → Privacy & security → Camera / Microphone (or macOS System Settings → Privacy), make sure no other app is using the camera, then try again." +
          rawErr,
      });
    } else if (siteState === "denied") {
      // Chrome never re-prompts after an explicit Block — the address bar
      // is the only way back. The permission watcher below re-acquires
      // automatically the moment the user flips it to Allow. BUT "denied"
      // is also what Chrome reports when NO device is exposed (Windows
      // privacy toggles off) — enumerateDevices tells the two apart, and
      // the address-bar instruction is meaningless in the no-device case.
      const counts = await mediaDeviceCounts();
      const noDevice =
        (camErr !== null && counts.cams === 0) || (micErr !== null && counts.mics === 0);
      if (noDevice) {
        toast({
          title: "No camera/mic detected",
          description:
            "The browser cannot see a camera/microphone on this machine (Chrome then reports the permission as “denied” even with the site setting ON). Check Windows Settings → Privacy & security → Camera / Microphone — turn ON “Camera access” and “Let desktop apps access your camera” — then tap Enable." +
            rawErr,
        });
      } else {
        toast({
          title: "Allow access in the browser",
          description:
            "Click the camera/lock icon in the address bar → set Camera & Microphone to Allow; if it already shows Allow, Windows is blocking the device — check Settings → Privacy & security → Camera / Microphone. We turn your devices back on automatically.",
        });
      }
    } else {
      toast({
        title: "Permission still blocked",
        description:
          "Tap Enable again — your browser will ask for permission; choose Allow." +
          rawErr,
      });
    }
  }, [callType, mediaState.audioEnabled, mediaState.videoEnabled, toast]);
  enableBlockedMediaRef.current = enableBlockedMedia;

  // Auto-recovery for the browser-DENIED case: Chrome never re-prompts after
  // an explicit Block, so the only path back is the user flipping the site
  // permission themselves. Watch for that flip with a POLL while the banner
  // is up (a bare PermissionStatus.onchange is missed by some browsers and
  // after right-click → Site settings changes), plus an immediate check on
  // tab refocus. The moment access turns "granted", re-acquire mic and
  // camera — no reload, no extra tap. The poll also refreshes the guidance
  // text when the state changes, so the banner never goes stale.
  useEffect(() => {
    if (!mediaBlocked) return;
    const bannerText = mediaBlocked;
    let stopped = false;
    let lastState = "";
    const tick = async () => {
      const state = await queryMediaPermissionState();
      if (stopped) return;
      if (state !== lastState) {
        lastState = state;
        // A blocked device turned granted (denied→granted after Allow, or
        // the OS privacy layer opened up): recover immediately. Fire on the
        // first observation too — failing is harmless and self-heals.
        if (state === "granted") enableBlockedMediaRef.current();
        // State moved but access still not granted — re-describe so the
        // banner matches reality instead of stale text.
        void describeMediaBlock(bannerText).then((text) => {
          if (!stopped && text) setMediaBlocked(text);
        });
      }
    };
    const id = setInterval(tick, 2500);
    document.addEventListener("visibilitychange", tick);
    void tick();
    return () => {
      stopped = true;
      clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [mediaBlocked]);

  const toggleScreenShare = useCallback(async () => {
    // Mobile browsers (Android/iOS Chrome, Safari) don't expose getDisplayMedia
    // — a friendly toast beats a dead "Enable" banner stacking on the dock.
    const supported =
      typeof navigator !== "undefined" &&
      !!navigator.mediaDevices &&
      typeof (navigator.mediaDevices as any).getDisplayMedia === "function";
    if (!supported) {
      toast({
        title: "Screen share unavailable",
        description: "Screen sharing is not supported on this device.",
      });
      return;
    }
    try {
      if (mediaState.screenSharing) {
        await clientRef.current?.stopScreenShare();
      } else {
        await clientRef.current?.startScreenShare();
      }
    } catch {
      // media:error event already surfaced details
    }
  }, [mediaState.screenSharing, toast]);

  const switchCamera = useCallback(() => {
    clientRef.current?.switchCamera().catch(() => {
      toast({
        title: "Camera switch failed",
        description: "Could not switch the camera. Try turning it off and on again.",
      });
    });
  }, [toast]);

  const sendChat = useCallback((text: string) => {
    emitRoom(`meeting-chat:message`, {
      roomId: effectiveRoomId,
      message: text,
      userId: localUserId,
      senderName: displayName,
      timestamp: new Date().toISOString(),
    });
  }, [displayName, effectiveRoomId, emitRoom, localUserId]);

  // REDIAL FIX: guard against double teardown. The hangup path can fire twice
  // (double-tapped End, the floating bubble End racing the leave dialog,
  // unmount + manual leave) — a second pass re-emitted call:leave/end and ran
  // the entry point's onLeave twice, wedging the UI so the next dial did
  // nothing.
  const leavingRef = useRef(false);
  const leaveRoom = useCallback((options?: { endForEveryone?: boolean }) => {
    if (leavingRef.current) return;
    leavingRef.current = true;
    // If this participant was recording, broadcast the stop first (previous
    // behaviour) — then run the shared authoritative teardown.
    stopRecording(true);
    // 1. Authoritative media teardown (tracks, room, elements, timers).
    cleanupCallMedia();
    // 2. Existing socket leave event (plus host end when chosen).
    emitRoom(`${prefix}:leave`, { roomId: effectiveRoomId, meetingId: isMeeting ? effectiveRoomId : undefined, userId: localUserId, userName: displayName });
    // Host's explicit "End for everyone" — or a meeting host (unchanged flow)
    // — finalizes the call. "Leave for me only" keeps the room alive for the
    // remaining participants (the server completes the call once EVERYONE
    // has left).
    if (isHost && (isMeeting || options?.endForEveryone !== false)) {
      emitRoom(`${prefix}:end`, isMeeting ? { meetingId: effectiveRoomId } : { roomId: effectiveRoomId });
    }
    // 3. Return to where the user started from — the entry-point onLeave also
    //    clears the active-call store (timer, bubble, panels) via the host.
    onLeave();
  }, [cleanupCallMedia, displayName, effectiveRoomId, emitRoom, isHost, isMeeting, localUserId, onLeave, prefix]);

  // "Leave this call?" — the HOST chooses between ending for everyone or
  // leaving quietly (calls only; meetings keep their existing end flow).
  const [leaveChoiceOpen, setLeaveChoiceOpen] = useState(false);
  const requestLeave = useCallback(() => {
    if (isHost && !isMeeting) {
      setLeaveChoiceOpen(true);
      return;
    }
    leaveRoom();
  }, [isHost, isMeeting, leaveRoom]);

  // Host moderation (backend re-validates; provider media action + broadcast)
  const removeParticipant = useCallback(async (identityToRemove: string) => {
    try {
      await api.post(`/rtc/rooms/${prefix}/${effectiveRoomId}/participants/${identityToRemove}/remove`, {});
      setMediaParticipants((prev) => prev.filter((x) => x.id !== identityToRemove));
      setAppParticipants((prev) => prev.filter((x) => x.id !== identityToRemove));
      toast({ title: "Participant removed" });
    } catch (err: any) {
      toast({ title: "Could not remove participant", description: String(err?.response?.data?.error || "") });
    }
  }, [effectiveRoomId, prefix, toast]);

  const muteParticipant = useCallback(async (identityToMute: string) => {
    try {
      await api.post(`/rtc/rooms/${prefix}/${effectiveRoomId}/participants/${identityToMute}/mute`, {});
      toast({ title: "Mute requested" });
    } catch (err: any) {
      toast({ title: "Could not mute participant", description: String(err?.response?.data?.error || "") });
    }
  }, [effectiveRoomId, prefix, toast]);

  // Waiting-room admission (host)
  const admitWaiting = useCallback((participantId: string) => {
    emitRoom("waiting-room:admit", {
      roomId: effectiveRoomId,
      meetingId: isMeeting ? effectiveRoomId : undefined,
      participantId,
    });
    setWaitingQueue((prev) => prev.filter((x) => x.participantId !== participantId));
  }, [effectiveRoomId, emitRoom, isMeeting]);

  const denyWaiting = useCallback((participantId: string) => {
    emitRoom("waiting-room:deny", {
      roomId: effectiveRoomId,
      meetingId: isMeeting ? effectiveRoomId : undefined,
      participantId,
    });
    setWaitingQueue((prev) => prev.filter((x) => x.participantId !== participantId));
  }, [effectiveRoomId, emitRoom, isMeeting]);

  const admitAllWaiting = useCallback(() => {
    emitRoom("waiting-room:admit-all", {
      roomId: effectiveRoomId,
      meetingId: isMeeting ? effectiveRoomId : undefined,
    });
    setWaitingQueue([]);
  }, [effectiveRoomId, emitRoom, isMeeting]);

  // ------------------------------------------------------------------
  // Recording — provider-agnostic local capture.
  //
  // Server rooms (LiveKit) record via Egress; MediaSoup rooms use the local
  // recorder below. The local recorder is a true COMPOSITE: every local +
  // remote microphone is mixed through WebAudio, and camera tiles are drawn
  // onto a canvas grid — so the file captures the whole conversation, not
  // just the local mic (and it no longer hard-fails when the local mic is
  // muted or unavailable).
  // ------------------------------------------------------------------
  function stopRecording(broadcast: boolean) {
    const rec = mediaRecorderRef.current;
    if (rec && rec.state !== "inactive") {
      rec.stop();
    }
    mediaRecorderRef.current = null;
    try {
      recordingCleanupRef.current?.();
    } catch { /* already torn down */ }
    recordingCleanupRef.current = null;
    if (broadcast && recordingActiveRef.current) {
      emitRoom(`recording:stop`, {
        roomId: effectiveRoomId,
        ...(isMeeting ? { meetingId: effectiveRoomId } : { callId: effectiveRoomId }),
      });
    }
  }

  /** Build the composite MediaStream (mixed audio + optional canvas video). */
  async function buildCompositeStream(): Promise<{ stream: MediaStream; hasVideo: boolean; cleanup: () => void }> {
    const cleanups: Array<() => void> = [];
    const cleanup = () => {
      for (const fn of cleanups) {
        try {
          fn();
        } catch { /* best-effort */ }
      }
    };

    // --- Audio: mix local mic + every remote mic into one track ---------
    let mixedAudio: MediaStream | null = null;
    let audioCtx: AudioContext | null = null;
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (AudioCtx) {
        audioCtx = new AudioCtx();
        await audioCtx.resume().catch(() => undefined);
        const dest = audioCtx.createMediaStreamDestination();
        const attach = (stream: MediaStream | null | undefined) => {
          if (!stream) return;
          for (const track of stream.getAudioTracks()) {
            try {
              const source = audioCtx!.createMediaStreamSource(new MediaStream([track]));
              source.connect(dest);
            } catch { /* track bound to another context — skip */ }
          }
        };
        attach(localStream);
        mediaParticipants.forEach((p) => attach(p.audioStream));
        // Remote participants that join later still make it into the mix —
        // re-scan the roster every few seconds until recording stops.
        const rescan = setInterval(() => {
          for (const p of mediaParticipantsRef.current) attach(p.audioStream);
        }, 3000);
        cleanups.push(() => clearInterval(rescan));
        cleanups.push(() => {
          try {
            audioCtx?.close();
          } catch { /* already closed */ }
        });
        if (dest.stream.getAudioTracks().length > 0) {
          mixedAudio = dest.stream;
        }
      }
    } catch { /* no WebAudio — fall back to raw local stream audio */ }

    // --- Video: composite grid of camera tiles (video calls only) -------
    let canvasStream: MediaStream | null = null;
    if (callType !== "audio") {
      try {
        type VideoSource = { el: HTMLVideoElement; stream: MediaStream };
        const sources: VideoSource[] = [];
        const mountVideo = (stream: MediaStream): HTMLVideoElement | null => {
          if (stream.getVideoTracks().length === 0) return null;
          const el = document.createElement("video");
          el.autoplay = true;
          el.muted = true;
          (el as any).playsInline = true;
          el.srcObject = stream;
          el.style.cssText = "position:fixed;left:-10000px;top:0;width:320px;height:180px;pointer-events:none;";
          document.body.appendChild(el);
          el.play().catch(() => undefined);
          cleanups.push(() => {
            try {
              el.pause();
              el.srcObject = null;
              el.remove();
            } catch { /* already removed */ }
          });
          return el;
        };
        if (localStream) {
          const el = mountVideo(localStream);
          if (el) sources.push({ el, stream: localStream });
        }
        for (const p of mediaParticipants) {
          const vid = p.videoStream || (p.screenSharing ? p.screenStream : null);
          if (!vid) continue;
          const el = mountVideo(vid);
          if (el) sources.push({ el, stream: vid });
        }

        if (sources.length > 0) {
          const canvas = document.createElement("canvas");
          canvas.width = 1280;
          canvas.height = 720;
          const g = canvas.getContext("2d");
          if (g) {
            const drawCover = (
              source: HTMLVideoElement,
              x: number,
              y: number,
              w: number,
              h: number,
            ) => {
              const sw = source.videoWidth || 16;
              const sh = source.videoHeight || 9;
              const scale = Math.max(w / sw, h / sh);
              const dw = sw * scale;
              const dh = sh * scale;
              g.drawImage(source, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
            };
            const renderFrame = () => {
              const live = sources.filter((s) => !s.el.ended && (s.el.videoWidth || 0) > 0);
              if (live.length === 0) {
                g.fillStyle = "#0B0F1A";
                g.fillRect(0, 0, canvas.width, canvas.height);
                return;
              }
              const cols = Math.ceil(Math.sqrt(live.length));
              const rows = Math.ceil(live.length / cols);
              const cellW = canvas.width / cols;
              const cellH = canvas.height / rows;
              g.fillStyle = "#0B0F1A";
              g.fillRect(0, 0, canvas.width, canvas.height);
              live.forEach((s, i) => {
                const col = i % cols;
                const row = Math.floor(i / cols);
                g.save();
                g.beginPath();
                g.rect(col * cellW + 2, row * cellH + 2, cellW - 4, cellH - 4);
                g.clip();
                drawCover(s.el, col * cellW + 2, row * cellH + 2, cellW - 4, cellH - 4);
                g.restore();
              });
            };
            renderFrame();
            const loop = setInterval(renderFrame, 100); // 10 fps keeps CPU low
            canvasStream = canvas.captureStream(10);
            cleanups.push(() => clearInterval(loop));
            cleanups.push(() => canvasStream?.getTracks().forEach((t) => t.stop()));
          }
        }
      } catch { /* canvas compositor unavailable — record audio only */ }
    }

    const parts: MediaStream[] = [];
    if (mixedAudio) parts.push(mixedAudio);
    else if (localStream) parts.push(localStream);
    if (canvasStream) parts.push(canvasStream);

    if (parts.length === 0) {
      cleanup();
      throw new Error("No audio or video is available to record in this room yet.");
    }

    const combined = new MediaStream();
    parts.forEach((s) => s.getTracks().forEach((t) => combined.addTrack(t)));
    return { stream: combined, hasVideo: combined.getVideoTracks().length > 0, cleanup };
  }

  const toggleRecording = useCallback(async () => {
    if (recordingActive) {
      if (serverRecordingIdRef.current) {
        // Server-side (Egress) recording — stop via the backend; finalization
        // (file URL/duration) lands via the LiveKit webhook moments later.
        const rid = serverRecordingIdRef.current;
        serverRecordingIdRef.current = null;
        setRecordingActive(false);
        try {
          await api.post(`/rtc/rooms/${isMeeting ? "meeting" : "call"}/${effectiveRoomId}/recording/stop`, { recordingId: rid });
          toast({ title: "Recording stopped", description: "Processing — it will appear under Recordings shortly." });
        } catch (err: any) {
          toast({ title: "Failed to stop recording", description: String(err?.response?.data?.error || err?.message || "") });
        }
        return;
      }
      stopRecording(true);
      return;
    }
    // LiveKit rooms record server-side (RoomCompositeEgress → storage): far
    // more reliable than a local composition, and identical for everyone.
    const creds = credentialsRef.current;
    if (creds?.provider === "livekit" && creds.token) {
      try {
        const res = await api.post(`/rtc/rooms/${isMeeting ? "meeting" : "call"}/${effectiveRoomId}/recording/start`, {
          audioOnly: callType === "audio",
        });
        const data = res?.data?.data || {};
        if (data.mode === "server" && data.recordingId) {
          serverRecordingIdRef.current = data.recordingId;
          setRecordingActive(true);
          toast({ title: "Recording started", description: "This room is being recorded on the server." });
          return;
        }
        // mode === "client" (e.g. storage not configured) → fall through to
        // the composite local recorder below.
      } catch (err: any) {
        if (err?.response?.data?.errorCode === "already_recording") {
          toast({ title: "Already recording", description: "This room is already being recorded." });
          return;
        }
        const status = err?.response?.status;
        if (status === 403) {
          toast({
            title: "Recording unavailable",
            description: "Recording is not enabled for your plan or role. Ask the business owner to enable it.",
          });
          return;
        }
        if (status === 410) {
          toast({
            title: "Recording unavailable",
            description: String(err?.response?.data?.error || "This room has already ended."),
          });
          return;
        }
        // Server-side recording path is unhealthy (egress down, transient 5xx,
        // network error…) — degrade to the in-call composite recorder instead
        // of killing the feature entirely.
        toast({ title: "Server recording unavailable", description: "Switching to the in-call recorder." });
      }
    }
    // Composite local recording — mixed participant audio + video grid.
    let composite: { stream: MediaStream; hasVideo: boolean; cleanup: () => void };
    try {
      composite = await buildCompositeStream();
    } catch (err: any) {
      toast({ title: "Recording unavailable", description: String(err?.message || err || "Nothing to record yet.") });
      return;
    }
    try {
      const { stream, hasVideo, cleanup } = composite;
      recordingCleanupRef.current = cleanup;
      recordedChunksRef.current = [];
      const preferred = hasVideo
        ? ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus", "video/webm", "video/mp4"]
        : ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
      const mimeType = preferred.find((t) => MediaRecorder.isTypeSupported(t)) || "";
      const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      rec.ondataavailable = (e) => {
        if (e.data.size > 0) recordedChunksRef.current.push(e.data);
      };
      rec.onstop = async () => {
        const type = hasVideo ? "video/webm" : "audio/webm";
        const blob = new Blob(recordedChunksRef.current, { type });
        try {
          const created = await api.post("/recordings", isMeeting ? { meetingId: effectiveRoomId } : { callId: effectiveRoomId });
          const recordingId = created?.data?.data?.id || created?.data?.id;
          if (recordingId) {
            const form = new FormData();
            form.append("file", blob, `${isMeeting ? "meeting" : "call"}-${Date.now()}.webm`);
            await api.post(`/recordings/${recordingId}/upload`, form, { headers: { "Content-Type": "multipart/form-data" } });
            toast({ title: "Recording saved", description: "Find it under Recordings." });
          }
        } catch (err: any) {
          toast({ title: "Recording upload failed", description: String(err?.response?.data?.error || err?.message || "") });
        }
      };
      rec.start(1000);
      mediaRecorderRef.current = rec;
      setRecordingActive(true);
      emitRoom(`recording:start`, {
        roomId: effectiveRoomId,
        ...(isMeeting ? { meetingId: effectiveRoomId } : { callId: effectiveRoomId }),
      });
      toast({
        title: "Recording started",
        description: hasVideo
          ? "Recording everyone in the room (mixed audio + video grid)."
          : "Recording everyone's audio.",
      });
    } catch (err: any) {
      composite.cleanup();
      recordingCleanupRef.current = null;
      const detail = String(err?.message || err || "");
      toast({
        title: "Recording unavailable",
        description: /mediarecorder/i.test(detail)
          ? "This browser doesn't support in-call recording. Try Chrome or Edge."
          : detail || "Your browser blocked recording.",
      });
    }
  }, [callType, displayName, effectiveRoomId, emitRoom, isMeeting, localStream, mediaParticipants, recordingActive, toast]);

  // ------------------------------------------------------------------
  // Live captions (browser SpeechRecognition — provider-independent).
  // Segments are relayed by the backend to everyone + persisted for meetings.
  // ------------------------------------------------------------------
  function stopLocalRecognition() {
    captionsEnabledRef.current = false;
    window.clearTimeout(captionRestartTimerRef.current);
    try {
      recognitionRef.current?.stop();
    } catch {
      // ignore
    }
    recognitionRef.current = null;
  }

  const toggleCaptions = useCallback(() => {
    if (captionsEnabled) {
      stopLocalRecognition();
      setCaptionsEnabled(false);
      try { localStorage.setItem(CAPTIONS_STORAGE_KEY, "0"); } catch { /* ignore */ }
      return;
    }
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) {
      toast({ title: "Captions not supported", description: "This browser does not support live captions — try Chrome or Edge." });
      return;
    }
    // Safari exposes webkitSpeechRecognition but IGNORES continuous:true —
    // it stops after the first utterance. Detect it and restart per result
    // instead of fighting the flag (previously captions died silently there).
    const isWebKitOnly = !(window as any).SpeechRecognition && !!(window as any).webkitSpeechRecognition && /^((?!chrome|android|crios|fxios).)*safari/i.test(navigator.userAgent);
    const recognition = new SR();
    recognition.continuous = !isWebKitOnly;
    // Interim results keep the pill "live" for everyone — finals still create
    // the durable transcript segments.
    recognition.interimResults = true;
    recognition.lang = navigator.language || "en-US";

    let restartAttempts = 0;
    let everSpoke = false;

    const scheduleRestart = (delay: number) => {
      if (!recognitionRef.current || !captionsEnabledRef.current) return;
      window.clearTimeout(captionRestartTimerRef.current);
      captionRestartTimerRef.current = window.setTimeout(() => {
        if (!recognitionRef.current) return;
        try {
          recognition.start();
        } catch {
          // start() while already started — the next onend retries
        }
      }, delay);
    };

    const emitCaption = (text: string, isFinal: boolean) => {
      everSpoke = true;
      // Same event/payload the backend already accepts (caption:segment).
      // speakerId/speakerName are included for identity; the backend also
      // resolves them server-side from the socket session.
      emitRoom("caption:segment", {
        roomId: effectiveRoomId,
        roomType: isMeeting ? "meeting" : "call",
        speakerId: localUserId,
        speakerName: displayName,
        text,
        isFinal,
        language: recognition.lang,
      });
    };
    recognition.onresult = (event: any) => {
      restartAttempts = 0; // speaking — recognition is healthy again
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const text = String(result?.[0]?.transcript || "").trim();
        if (!text) continue;
        if (result.isFinal) {
          interimCaptionRef.current.text = "";
          emitCaption(text, true);
          // Safari single-shot mode: restart for the next utterance.
          if (isWebKitOnly) scheduleRestart(150);
        } else {
          // Throttle interim relays (~250ms) — smooth pill without flooding.
          const now = Date.now();
          if (now - interimCaptionRef.current.lastEmitted > 250) {
            interimCaptionRef.current.lastEmitted = now;
            interimCaptionRef.current.text = text;
            emitCaption(text, false);
          }
        }
      }
    };
    recognition.onerror = (e: any) => {
      const kind = String(e?.error || "");
      if (kind === "not-allowed" || kind === "service-not-allowed") {
        toast({ title: "Captions blocked", description: "Grant microphone access to use live captions." });
        stopLocalRecognition();
        setCaptionsEnabled(false);
        try { localStorage.setItem(CAPTIONS_STORAGE_KEY, "0"); } catch { /* ignore */ }
        return;
      }
      if (kind === "audio-capture") {
        // The mic is held by the call itself on some devices — one honest
        // message instead of a silent dead pill.
        toast({ title: "Captions can't reach your microphone", description: "Your browser didn't give the speech service audio access. Captions stay off." });
        stopLocalRecognition();
        setCaptionsEnabled(false);
        try { localStorage.setItem(CAPTIONS_STORAGE_KEY, "0"); } catch { /* ignore */ }
        return;
      }
      // 'network' / 'aborted' / 'no-speech' — transient: retry with backoff
      // instead of dying silently (the old code only handled not-allowed, so
      // a network hiccup meant "captions on" forever with zero captions).
      restartAttempts += 1;
      if (restartAttempts <= 5) {
        scheduleRestart(Math.min(1000 * restartAttempts, 4000));
      } else if (!everSpoke) {
        toast({ title: "Captions stopped", description: "The speech service is unreachable right now. Tap Live captions to try again." });
        stopLocalRecognition();
        setCaptionsEnabled(false);
        try { localStorage.setItem(CAPTIONS_STORAGE_KEY, "0"); } catch { /* ignore */ }
      }
    };
    recognition.onend = () => {
      // Chrome auto-stops after silence; healthy restart unless we already
      // gave up (recognitionRef cleared by an error path).
      if (recognitionRef.current) {
        scheduleRestart(400);
      }
    };
    recognitionRef.current = recognition;
    try {
      recognition.start();
      setCaptionsEnabled(true);
      captionsEnabledRef.current = true;
      try { localStorage.setItem(CAPTIONS_STORAGE_KEY, "1"); } catch { /* ignore */ }
      toast({ title: "Live captions on", description: "You are broadcasting captions for everyone in the room." });
    } catch {
      setCaptionsEnabled(false);
      captionsEnabledRef.current = false;
    }
  }, [captionsEnabled, displayName, effectiveRoomId, emitRoom, isMeeting, localUserId, toast]);

  // MetricAi Call Copilot — persist + register the caption translation
  // language with the backend (unicast `caption:translated` streams back).
  useEffect(() => {
    try {
      localStorage.setItem("metricorex:caption-language", captionLanguage);
    } catch {}
    emitRoom("caption:set-language", { language: captionLanguage || "" });
  }, [captionLanguage, emitRoom]);

  // Translated caption pill fades like native captions.
  useEffect(() => {
    if (!translatedCaption) return;
    const t = window.setTimeout(() => setTranslatedCaption(null), 6000);
    return () => window.clearTimeout(t);
  }, [translatedCaption]);

  // ------------------------------------------------------------------
  // Audio output routing — enumerate + apply via the calling client pool.
  // ------------------------------------------------------------------
  const refreshAudioOutputs = useCallback(async () => {
    const devices = await listAudioOutputDevices();
    setAudioOutputs(devices);
  }, []);

  useEffect(() => {
    // Mic permission is already granted inside a call → labels are populated.
    // Re-enumerate when devices connect/disconnect (bluetooth, headsets).
    refreshAudioOutputs();
    const md = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    md?.addEventListener?.("devicechange", refreshAudioOutputs);
    return () => {
      md?.removeEventListener?.("devicechange", refreshAudioOutputs);
    };
  }, [refreshAudioOutputs]);

  const handleSelectAudioOutput = useCallback(async (deviceId: string) => {
    setSelectedSinkId(deviceId);
    await selectAudioOutput(deviceId); // persists + applies to the element pool
    // Also route via the active client (covers any element it created before
    // this module was loaded / outside the registry).
    clientRef.current?.applyAudioSink?.(deviceId);
  }, []);

  // ------------------------------------------------------------------
  // Derived UI data — stage (pinned / screen share) + filmstrip / grid
  // ------------------------------------------------------------------
  const gridTiles = useMemo<GridTile[]>(() => {
    const tiles: GridTile[] = [];
    tiles.push({ key: "local", kind: "camera", participant: null, name: displayName });
    for (const p of mediaParticipants) {
      tiles.push({ key: `p-${p.id}`, kind: "camera", participant: p });
    }
    // App-level participants that haven't produced media yet (still useful rows)
    for (const ap of appParticipants) {
      if (ap.id === localUserId) continue;
      if (!mediaParticipants.some((m) => m.id === ap.id)) {
        tiles.push({
          key: `ap-${ap.id}`,
          kind: "camera",
          participant: {
            id: ap.id,
            name: ap.name,
            isSpeaking: false,
            audioMuted: !ap.audioEnabled,
            videoMuted: !ap.videoEnabled,
            screenSharing: false,
            audioStream: null,
            videoStream: null,
            screenStream: null,
            connectionQuality: "unknown",
          },
        });
      }
    }
    return tiles;
  }, [appParticipants, displayName, localUserId, mediaParticipants]);

  const remoteScreenTiles = useMemo<GridTile[]>(
    () => mediaParticipants.filter((p) => p.screenSharing && p.screenStream).map((p) => ({ key: `screen-${p.id}`, kind: "screen" as const, participant: p })),
    [mediaParticipants],
  );

  const stageTile = useMemo<GridTile | null>(() => {
    if (remoteScreenTiles.length > 0) return remoteScreenTiles[0];
    if (localScreenStream) return { key: "screen-local", kind: "screen", participant: null, name: "Your screen" };
    if (pinnedKey) {
      const found = gridTiles.find((t) => t.key === pinnedKey);
      if (found) return found;
    }
    return null;
  }, [gridTiles, localScreenStream, pinnedKey, remoteScreenTiles]);

  const stripTiles = useMemo<GridTile[]>(() => {
    if (!stageTile) return [];
    return gridTiles.filter((t) => t.key !== stageTile.key);
  }, [gridTiles, stageTile]);

  const gridCols = useMemo(() => {
    const n = stageTile ? stripTiles.length : gridTiles.length;
    if (n <= 1) return "grid-cols-1";
    if (n <= 2) return "grid-cols-2";
    if (n <= 4) return "grid-cols-2";
    if (n <= 9) return "grid-cols-2 sm:grid-cols-3";
    return "grid-cols-2 sm:grid-cols-3 lg:grid-cols-4";
  }, [gridTiles.length, stageTile, stripTiles.length]);

  const localSpeaking = activeSpeakerId === localUserId && mediaState.audioEnabled;

  /**
   * HERO STATE — single local participant, camera off, nobody else in the
   * room: the prominent centred avatar + "camera off" presentation instead
   * of a tiny tile in an empty stage.
   */
  const heroMode = useMemo(() => {
    if (stageTile) return false;
    if (gridTiles.length !== 1) return false;
    if (remoteScreenTiles.length > 0 || localScreenStream) return false;
    const hasVideo = !!localStream && mediaState.videoEnabled && callType !== "audio";
    return !hasVideo;
  }, [stageTile, gridTiles.length, remoteScreenTiles.length, localScreenStream, localStream, mediaState.videoEnabled, callType]);

  /** Head-count used by the top-bar chip (presence list wins over media list). */
  const participantCount = Math.max(appParticipants.length, mediaParticipants.length + 1);

  const providerLabel = isLiveKitCredentials(credentialsRef.current) ? "Metricorex Connect" : "Metricorex Connect";
  void providerLabel;

  const renderCameraTile = (tile: GridTile, opts: { filmstrip?: boolean; stage?: boolean } = {}) => {
    const isPinned = tile.key === pinnedKey && !!stageTile && stageTile.key === tile.key;
    // Raised-hand badge: match the tile back to its participant id (local tile,
    // media tile `p-<id>` or app-level tile `ap-<id>`).
    const participantId = tile.key === "local" ? localUserId : tile.participant?.id || tile.key.replace(/^(p|ap)-/, "");
    const isRaised = !!raisedHands[participantId];
    const sizingClass = cn(
      opts.filmstrip && "h-full w-[9.5rem] shrink-0 snap-center sm:w-44",
      // Stage keeps a true 16:9 box: portrait derives height from width,
      // landscape derives width from height — never stretched.
      opts.stage && "aspect-video h-auto max-h-full w-full max-w-full sm:h-full sm:w-auto",
      !opts.filmstrip && !opts.stage && gridTiles.length === 1 && "mx-auto aspect-video h-auto max-h-full max-w-3xl self-center",
    );
    const tileEl = (
      <ParticipantTile
        key={tile.key}
        participant={tile.participant}
        isLocal={tile.key === "local"}
        localStream={localStream}
        label={tile.name}
        large={!!opts.stage || (!stageTile && gridTiles.length === 1)}
        localMediaState={mediaState}
        localSpeaking={localSpeaking}
        pinned={isPinned}
        onTogglePin={() => setPinnedKey((cur) => (cur === tile.key ? null : tile.key))}
        isRoomAudioOnly={callType === "audio"}
        className={isRaised ? "h-full w-full" : sizingClass}
      />
    );
    if (!isRaised) return tileEl;
    return (
      <div key={tile.key} className={cn("relative", sizingClass)}>
        {tileEl}
        <span
          className="absolute right-2 top-2 z-10 flex h-7 min-w-7 items-center justify-center rounded-full bg-amber-400 px-1 text-sm shadow-lg ring-2 ring-black/20"
          title={`${raisedHands[participantId].name} raised their hand`}
        >
          ✋
        </span>
      </div>
    );
  };

  // ------------------------------------------------------------------
  // Render
  // ------------------------------------------------------------------

  if (phase === "joining" || phase === "waiting") {
    return (
      <div className={cn("fixed inset-0 z-50 flex flex-col items-center justify-center gap-6", ROOM_BG)}>
        <BrandLogo />
        <div className="flex flex-col items-center gap-3 text-center">
          <div className="relative">
            <Loader2 className="h-10 w-10 animate-spin text-[#60A5FA]" />
          </div>
          <p className="text-lg font-medium text-white">{phase === "waiting" ? "Waiting room" : "Preparing to join…"}</p>
          <p className="max-w-sm text-sm text-white/55">{phaseMessage}</p>
          {phase === "joining" && (
            <Button
              variant="outline"
              className="mt-2 border-white/15 bg-transparent text-white/80 hover:bg-white/10"
              onClick={() => window.location.reload()}
            >
              Having trouble? Retry
            </Button>
          )}
        </div>
      </div>
    );
  }

  if (phase === "error") {
    return (
      <div className={cn("fixed inset-0 z-50 flex flex-col items-center justify-center gap-4 px-6", ROOM_BG)}>
        <AlertCircle className="h-10 w-10 text-red-400" />
        <p className="text-lg font-medium text-white">We couldn't connect you</p>
        <p className="max-w-md text-center text-sm text-white/60">{connectionError || phaseMessage}</p>
        <div className="flex gap-3">
          <Button
            variant="outline"
            className="border-white/15 bg-transparent text-white/80 hover:bg-white/10"
            onClick={async () => {
              // Smart rejoin: refresh credentials first (the backend may hand
              // back working MediaSoup credentials when LiveKit is down) — no
              // full page reload needed.
              setPhaseMessage("Reconnecting…");
              setConnectionError("");
              teardownMediaClient();
              mediaRetryRef.current = 0;
              // If the app-level socket join never acked, a media-only
              // reconnect would enter the room WITHOUT presence (no
              // participants/chat). Redo the full join instead — the join
              // effect re-fires on the phase change below.
              if (!joinAckedRef.current) {
                setPhase("joining");
                return;
              }
              const fresh = await refreshCredentials();
              const creds = fresh || credentialsRef.current;
              if (!creds) {
                setPhaseMessage("Couldn't refresh credentials — check your connection and try again.");
                return;
              }
              setPhase("connected");
              setConnection("connecting");
              connectMedia(creds);
            }}
          >
            Try again
          </Button>
          <Button className="bg-[#216BFA] hover:bg-[#1d5fe0]" onClick={onLeave}>
            Back to dashboard
          </Button>
        </div>
      </div>
    );
  }

  if (phase === "ended") {
    return (
      <div className={cn("fixed inset-0 z-50 flex flex-col items-center justify-center gap-4 px-6", ROOM_BG)}>
        <CheckCircle2 className="h-10 w-10 text-emerald-400" />
        <p className="text-lg font-medium text-white">{endedInfo || "You left the meeting"}</p>
        <Button className="bg-[#216BFA] hover:bg-[#1d5fe0]" onClick={onLeave}>
          Back to dashboard
        </Button>
      </div>
    );
  }

  return (
    <div className={cn("fixed inset-0 z-50 flex flex-col overflow-hidden", ROOM_BG)} style={{ height: "100dvh" }}>
      {/* Top meeting header — brand | title + live status | room actions */}
      <header className="relative z-20 flex h-16 shrink-0 items-center gap-3 border-b border-white/10 bg-[#0B1735]/80 px-3 backdrop-blur-xl sm:h-[72px] sm:px-5">
        <BrandLogo
          size={30}
          showWordmark
          wordmarkClassName="hidden text-lg font-bold tracking-tight text-white sm:block"
          className="shrink-0"
        />
        <span className="hidden h-8 w-px shrink-0 bg-white/15 sm:block" />

        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-white sm:text-[15px]">
            {title || inviteDetails?.title || (isMeeting ? "Meeting" : "Call")}
          </p>
          <div className="flex items-center gap-1.5 text-[11px] text-[#AAB6CC] sm:gap-2 sm:text-xs">
            <span
              className={cn(
                "inline-flex items-center gap-1.5 font-medium",
                connection === "connected"
                  ? "text-emerald-400"
                  : connection === "reconnecting"
                    ? "text-amber-400"
                    : "text-[#AAB6CC]",
              )}
            >
              <span className="relative flex h-2 w-2">
                {connection === "connected" && (
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" />
                )}
                <span
                  className={cn(
                    "relative inline-flex h-2 w-2 rounded-full",
                    connection === "connected"
                      ? "bg-emerald-400"
                      : connection === "reconnecting"
                        ? "bg-amber-400"
                        : "bg-white/40",
                  )}
                />
              </span>
              {connection === "connected" ? "Connected" : connection === "reconnecting" ? "Reconnecting…" : "Connecting…"}
            </span>
            <span className="text-white/30">•</span>
            <span className="inline-flex items-center gap-1">
              <Timer className="h-3 w-3" />
              {formatDuration(now - joinedAtRef.current)}
            </span>
            {remainingMs != null && remainingMs > 0 && (
              <>
                <span className="hidden text-white/30 sm:inline">|</span>
                <span className={cn("inline-flex items-center gap-1", remainingMs < 5 * 60000 ? "text-amber-400" : "text-[#AAB6CC]")}>
                  ends in {formatDuration(remainingMs)}
                </span>
              </>
            )}
          </div>
        </div>

        {recordingActive && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[#EF2929]/20 px-2.5 py-1 text-[11px] font-semibold text-red-300 ring-1 ring-[#EF2929]/40">
            <Radio className="h-3 w-3 animate-pulse" /> Rec
          </span>
        )}
        {Object.keys(raisedHands).length > 0 && (
          <span
            className="hidden items-center gap-1 rounded-full border border-amber-400/40 bg-amber-500/15 px-2.5 py-1 text-[11px] font-medium text-amber-300 sm:inline-flex"
            title={`${Object.keys(raisedHands).map((id) => raisedHands[id].name).join(", ")} raised their hand`}
          >
            ✋ {Object.keys(raisedHands).length}
          </span>
        )}

        <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
          {/* Participant count pill — opens the participants panel */}
          <button
            type="button"
            onClick={() => setParticipantsOpen((v) => !v)}
            className={cn(
              "relative flex items-center gap-1.5 rounded-full border px-2.5 py-1.5 text-xs font-medium transition-colors",
              participantsOpen
                ? "border-[#216BFA]/60 bg-[#216BFA]/20 text-white"
                : "border-white/15 bg-white/[0.06] text-[#AAB6CC] hover:bg-white/[0.12] hover:text-white",
            )}
            aria-label={`Participants (${participantCount})`}
            title={`${participantCount} in this ${isMeeting ? "meeting" : "call"}`}
          >
            <Users className="h-4 w-4" />
            {participantCount}
            {isHost && waitingQueue.length > 0 && (
              <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-0.5 text-[9px] font-bold text-black">
                {waitingQueue.length > 9 ? "9+" : waitingQueue.length}
              </span>
            )}
          </button>
          {/* Invite — real invite modal for members, link copy for guests */}
          {!isGuest ? (
            <button
              type="button"
              onClick={openInviteModal}
              className="hidden h-9 w-9 items-center justify-center rounded-full border border-white/15 bg-white/[0.06] text-[#AAB6CC] transition-colors hover:bg-white/[0.12] hover:text-white sm:flex"
              aria-label="Invite participants"
              title="Invite participants"
            >
              <Users className="h-4 w-4" />
            </button>
          ) : null}
          <button
            type="button"
            onClick={minimizeCall}
            className="hidden h-9 w-9 items-center justify-center rounded-full border border-white/15 bg-white/[0.06] text-[#AAB6CC] transition-colors hover:bg-white/[0.12] hover:text-white sm:flex"
            aria-label="Minimize call"
            title="Minimize call — it keeps running"
          >
            <PictureInPicture2 className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={toggleFullscreen}
            className="hidden h-9 w-9 items-center justify-center rounded-full border border-white/15 bg-white/[0.06] text-[#AAB6CC] transition-colors hover:bg-white/[0.12] hover:text-white sm:flex"
            aria-label={fullscreenActive ? "Exit fullscreen" : "Fullscreen"}
            title={fullscreenActive ? "Exit fullscreen" : "Fullscreen"}
          >
            {fullscreenActive ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
          </button>
          <button
            type="button"
            onClick={() => setInfoOpen((v) => !v)}
            className={cn(
              "flex h-9 w-9 items-center justify-center rounded-full border transition-colors",
              infoOpen
                ? "border-[#216BFA]/60 bg-[#216BFA]/20 text-white"
                : "border-white/15 bg-white/[0.06] text-[#AAB6CC] hover:bg-white/[0.12] hover:text-white",
            )}
            aria-label="Meeting details"
            title="Meeting details"
          >
            <Info className="h-4 w-4" />
          </button>
          {/* Avatar */}
          <span
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#216BFA] to-[#60A5FA] text-xs font-bold text-white ring-1 ring-white/20"
            title={displayName}
          >
            {(displayName || "U").trim().split(/\s+/).slice(0, 2).map((p) => p.charAt(0).toUpperCase()).join("")}
          </span>
        </div>
      </header>

      {echoWarning && (
        <div className="border-b border-amber-500/20 bg-amber-500/10 px-4 py-1.5 text-center text-xs text-amber-300">
          This account appears to be in the room on another device — you may hear an echo.
        </div>
      )}
      {connection === "reconnecting" && (
        <div className="border-b border-amber-500/20 bg-amber-500/10 px-4 py-1.5 text-center text-xs text-amber-300">
          Connection lost — reconnecting. Your media will resume automatically.
        </div>
      )}

      {/* Main area */}
      <main className="relative min-h-0 flex-1 overflow-hidden p-2 phone-landscape:p-1.5 sm:p-3">
        {/* Ambient backdrop — the redesign's diagonal blue streaks on deep navy */}
        <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
          <div className="absolute -left-40 -top-48 h-[28rem] w-[46rem] rotate-[-18deg] rounded-[10rem] bg-gradient-to-br from-[#216BFA]/[0.13] to-transparent blur-3xl" />
          <div className="absolute -bottom-56 -right-32 h-[26rem] w-[44rem] rotate-[-18deg] rounded-[10rem] bg-gradient-to-tl from-[#216BFA]/[0.10] to-transparent blur-3xl" />
        </div>

        {stageTile ? (
          <div className="relative flex h-full w-full flex-col gap-2">
            {/* Stage — always a 16:9 letterboxed box (aspect-ratio CSS) */}
            <div className="relative flex min-h-0 flex-1 items-center justify-center">
              {stageTile.kind === "screen" ? (
                <div className="relative h-full w-full overflow-hidden rounded-2xl border border-[#216BFA]/40 bg-black shadow-2xl shadow-black/40">
                  <video
                    autoPlay
                    playsInline
                    muted
                    className="h-full w-full object-contain"
                    ref={(el) => {
                      const stream = stageTile.participant?.screenStream || (stageTile.key === "screen-local" ? localScreenStream : null);
                      if (el && el.srcObject !== stream) el.srcObject = stream || null;
                    }}
                  />
                  <span className="absolute left-3 top-3 flex items-center gap-1.5 rounded-lg bg-[#216BFA]/85 px-2.5 py-1 text-xs font-medium text-white backdrop-blur">
                    <MonitorIcon className="h-3.5 w-3.5" />
                    {stageTile.participant ? `${stageTile.participant.name}'s screen` : "Your screen"}
                  </span>
                </div>
              ) : (
                renderCameraTile(stageTile, { stage: true })
              )}
            </div>
            {/* Filmstrip — fixed-height horizontal row, never stretches */}
            {stripTiles.length > 0 && (
              <div className="relative flex h-24 shrink-0 snap-x gap-2 overflow-x-auto pb-1 custom-scrollbar phone-landscape:h-16 sm:h-28">
                {stripTiles.map((t) => renderCameraTile(t, { filmstrip: true }))}
              </div>
            )}
          </div>
        ) : heroMode ? (
          /* ----------------------------------------------------------------
           * HERO STATE — single participant with camera off. The old design
           * shrank this to a tiny tile in a vast empty stage; the redesign
           * gives it a prominent, centred presentation (150–190px avatar,
           * name, camera status and a one-tap camera action).
           * ---------------------------------------------------------------- */
          <div className="relative flex h-full w-full items-center justify-center">
            <div className="flex flex-col items-center justify-center gap-3 text-center">
              <div
                className={cn(
                  "relative flex h-40 w-40 items-center justify-center rounded-full bg-gradient-to-br from-[#216BFA] via-[#3B82F6] to-[#60A5FA] font-semibold text-white shadow-2xl shadow-[#216BFA]/25",
                  "text-6xl sm:h-44 sm:w-44 sm:text-7xl",
                  localSpeaking && mediaState.audioEnabled && "speak-glow rounded-full",
                )}
              >
                {(displayName || "U").trim().split(/\s+/).slice(0, 2).map((p) => p.charAt(0).toUpperCase()).join("")}
                {localSpeaking && mediaState.audioEnabled && (
                  <span className="absolute inset-0 animate-ping rounded-full bg-emerald-400/20" />
                )}
              </div>
              <p className="text-xl font-bold text-white sm:text-2xl">{displayName} (You)</p>
              <p className="flex items-center gap-2 text-sm text-[#AAB6CC]">
                {mediaState.audioEnabled ? (
                  <>
                    <Mic className="h-4 w-4 text-emerald-400" />
                    {callType === "audio" ? "You're in an audio-only room" : "Your camera is off"}
                  </>
                ) : (
                  <>
                    <MicOff className="h-4 w-4 text-[#EF2929]" />
                    {callType === "audio" ? "You're in an audio-only room · mic muted" : "Your camera and microphone are off"}
                  </>
                )}
              </p>
              {callType !== "audio" && (
                <button
                  type="button"
                  onClick={toggleVideo}
                  className="mt-1 flex items-center gap-2 rounded-full bg-[#216BFA] px-6 py-3 text-sm font-semibold text-white transition-all hover:bg-[#1d5fe0] active:scale-95"
                >
                  <Video className="h-4 w-4" />
                  Turn on camera
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className={cn("relative grid h-full w-full auto-rows-fr gap-2 sm:gap-3", gridCols)}>
            {remoteScreenTiles.map((t) => (
              <div key={t.key} className="relative col-span-full overflow-hidden rounded-2xl border border-[#216BFA]/40 bg-black shadow-2xl shadow-black/40">
                <video
                  autoPlay
                  playsInline
                  muted
                  className="h-full w-full object-contain"
                  ref={(el) => {
                    const stream = t.participant?.screenStream || null;
                    if (el && el.srcObject !== stream) el.srcObject = stream || null;
                  }}
                />
                <span className="absolute left-3 top-3 rounded-lg bg-indigo-600/80 px-2 py-1 text-xs font-medium text-white">
                  {t.participant ? `${t.participant.name}'s screen` : "Screen share"}
                </span>
              </div>
            ))}
            {localScreenStream && (
              <div className="relative col-span-full overflow-hidden rounded-2xl border border-[#216BFA]/40 bg-black shadow-2xl shadow-black/40">
                <video
                  autoPlay
                  playsInline
                  muted
                  className="h-full w-full object-contain"
                  ref={(el) => {
                    if (el && el.srcObject !== localScreenStream) el.srcObject = localScreenStream;
                  }}
                />
                <span className="absolute left-3 top-3 rounded-lg bg-[#216BFA]/85 px-2.5 py-1 text-xs font-medium text-white backdrop-blur">Your screen</span>
              </div>
            )}
            {gridTiles.map((t) => renderCameraTile(t))}
          </div>
        )}

        {/* Captions render for EVERYONE as soon as segments arrive — the
            "Live captions" toggle controls only whether YOU broadcast (mic →
            SpeechRecognition → relay). Receivers used to see nothing until
            they found and pressed the toggle themselves, which read as
            "captions are broken". */}
        <CaptionsOverlay segments={captionSegments} enabled={captionsEnabled || captionSegments.length > 0} onHide={() => setCaptionSegments([])} />

        {/* MetricAi Call Copilot — caption language picker (shown with captions) */}
        {captionsEnabled && (
          <div className="pointer-events-auto absolute left-1/2 top-3 z-30 -translate-x-1/2">
            <label className="flex items-center gap-1.5 rounded-full border border-white/15 bg-black/45 px-3 py-1 text-[11px] text-white/90 backdrop-blur">
              <LanguagesIcon className="h-3.5 w-3.5 text-violet-300" />
              <span className="hidden sm:inline">Translate to</span>
              <select
                value={captionLanguage}
                onChange={(e) => setCaptionLanguage(e.target.value)}
                className="bg-transparent text-[11px] font-medium text-white outline-none [&>option]:text-black"
                aria-label="Caption translation language"
              >
                <option value="">Off</option>
                {["en", "fr", "es", "pt", "ar", "de", "ig", "ha", "yo", "zh", "hi", "it", "tr"].map((l) => (
                  <option key={l} value={l}>
                    {l.toUpperCase()}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}

        {/* MetricAi Call Copilot — live translated caption (unicast to this user) */}
        {translatedCaption && (
          <div className="pointer-events-none absolute bottom-32 left-1/2 z-30 w-fit max-w-[86%] -translate-x-1/2 rounded-xl border border-violet-400/30 bg-black/55 px-3.5 py-2 backdrop-blur animate-in fade-in slide-in-from-bottom-2 duration-200">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-violet-300">
              {translatedCaption.speakerName} · {translatedCaption.lang.toUpperCase()}
            </p>
            <p className="text-sm leading-snug text-white/95">{translatedCaption.text}</p>
          </div>
        )}

        {/* MetricAi Call Copilot — live insights card (updates every ~45s) */}
        {insightsVisible && liveInsights && (
          <div className="absolute right-3 top-3 z-30 w-72 max-w-[80vw] rounded-2xl border border-violet-400/25 bg-black/60 p-3 text-white shadow-xl backdrop-blur animate-in fade-in slide-in-from-top-2 duration-200">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <p className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wide text-violet-300">
                <SparklesIcon className="h-3.5 w-3.5" /> MetricAi Live Insights
              </p>
              <button
                type="button"
                onClick={() => setInsightsVisible(false)}
                className="rounded-full p-0.5 text-white/60 transition-colors hover:bg-white/10 hover:text-white"
                aria-label="Hide live insights"
              >
                <XIcon className="h-3.5 w-3.5" />
              </button>
            </div>
            <p className="text-xs leading-relaxed text-white/90">{liveInsights.summary}</p>
            {liveInsights.keyPoints.length > 0 && (
              <ul className="mt-2 space-y-1">
                {liveInsights.keyPoints.map((kp, i) => (
                  <li key={`kp-${i}`} className="flex gap-1.5 text-[11px] leading-snug text-white/80">
                    <span className="text-violet-300">•</span>
                    <span>{kp}</span>
                  </li>
                ))}
              </ul>
            )}
            {liveInsights.actionItems.length > 0 && (
              <div className="mt-2 border-t border-white/15 pt-2">
                <p className="text-[10px] font-semibold uppercase tracking-wide text-white/60">Action items</p>
                <ul className="mt-1 space-y-1">
                  {liveInsights.actionItems.map((ai, i) => (
                    <li key={`ai-${i}`} className="text-[11px] leading-snug text-white/85">✓ {ai}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {/* Floating reactions — rise from the bottom of the stage area */}
        {floatingReactions.map((r) => (
          <div
            key={r.id}
            className="mf-reaction-float pointer-events-none absolute bottom-6 z-40 flex flex-col items-center gap-1"
            style={{ left: `${r.x}%`, "--mf-tilt": `${r.tilt}deg` } as CSSProperties}
          >
            {r.fromName && (
              <span className="rounded-full bg-black/60 px-2 py-0.5 text-[10px] font-medium text-white/90 backdrop-blur">
                {r.fromName}
              </span>
            )}
            <span className="text-4xl leading-none drop-shadow-lg">{r.emoji}</span>
          </div>
        ))}

        {/* Reaction bar — emoji picker strip above the control dock */}
        {reactionsOpen && (
          <div className="pointer-events-auto absolute bottom-3 left-1/2 z-40 flex -translate-x-1/2 items-center gap-0.5 rounded-full border border-white/10 bg-[#111D3A]/95 px-2 py-1.5 shadow-xl backdrop-blur-xl animate-in fade-in slide-in-from-bottom-2 duration-150">
            {REACTION_EMOJIS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                onClick={() => sendReaction(emoji)}
                className="rounded-full p-1.5 text-2xl leading-none transition-transform hover:scale-125 hover:bg-white/10"
                aria-label={`React ${emoji}`}
                title={`React ${emoji}`}
              >
                {emoji}
              </button>
            ))}
          </div>
        )}

        {participantsOpen && (
          <ParticipantsPanel
            appParticipants={appParticipants}
            mediaParticipants={mediaParticipants}
            isHost={isHost}
            identity={localUserId}
            localMediaState={mediaState}
            waitingQueue={waitingQueue}
            onAdmit={admitWaiting}
            onDeny={denyWaiting}
            onAdmitAll={admitAllWaiting}
            onClose={() => setParticipantsOpen(false)}
            onRemoveParticipant={isHost ? removeParticipant : undefined}
            onMuteParticipant={isHost ? muteParticipant : undefined}
            inviteUrl={inviteUrl}
            onAddPeople={!isGuest && openInviteModal}
          />
        )}
        {chatOpen && (
          <ChatPanel
            messages={chatMessages}
            currentUserId={localUserId}
            onClose={() => setChatOpen(false)}
            onSend={sendChat}
          />
        )}
        {infoOpen && (
          <MeetingInfoPanel
            title={title || inviteDetails?.title || ""}
            inviteDetails={inviteDetails}
            providerLabel={providerLabel}
            startedAt={new Date(joinedAtRef.current).toISOString()}
            onClose={() => setInfoOpen(false)}
            audioOutputs={audioOutputs}
            selectedSinkId={selectedSinkId}
            sinkSupported={sinkSupported}
            onSelectAudioOutput={handleSelectAudioOutput}
          />
        )}
      </main>

      {/* Bottom controls */}
      <footer className="relative z-20 flex w-full items-center justify-center px-2 pb-[max(0.6rem,env(safe-area-inset-bottom))] pt-1 sm:px-3">
        <ControlBar
          audioEnabled={mediaState.audioEnabled}
          videoEnabled={mediaState.videoEnabled}
          screenSharing={mediaState.screenSharing}
          chatOpen={chatOpen}
          participantsOpen={participantsOpen}
          captionsEnabled={captionsEnabled}
          captionsSupported={captionsSupported}
          unreadChat={unreadChat}
          audioOnlyRoom={callType === "audio"}
          screenShareSupported={
            typeof navigator !== "undefined" &&
            !!navigator.mediaDevices &&
            typeof (navigator.mediaDevices as any).getDisplayMedia === "function"
          }
          showSwitchCamera={!!mediaState.videoEnabled && !isGuest}
          speakerDevices={audioOutputs}
          selectedSinkId={selectedSinkId}
          sinkSupported={sinkSupported}
          onSelectSpeaker={handleSelectAudioOutput}
          onToggleAudio={toggleAudio}
          onToggleVideo={toggleVideo}
          onToggleScreenShare={toggleScreenShare}
          onToggleChat={() => {
            setChatOpen((v) => !v);
            setUnreadChat(0);
          }}
          onToggleParticipants={() => setParticipantsOpen((v) => !v)}
          onToggleCaptions={toggleCaptions}
          recordingActive={recordingActive}
          onToggleRecording={isHost && !isGuest ? toggleRecording : undefined}
          reactionsOpen={reactionsOpen}
          onToggleReactions={() => setReactionsOpen((v) => !v)}
          raiseHandActive={!!raisedHands[localUserId]}
          onToggleRaiseHand={toggleRaiseHand}
          onMore={() => setInfoOpen(true)}
          onMinimize={minimizeCall}
          fullscreenActive={fullscreenActive}
          onToggleFullscreen={toggleFullscreen}
          onSwitchCamera={switchCamera}
          onLeave={requestLeave}
          leaveLabel={isHost ? "End" : "Leave"}
        />
      </footer>

      {/* Media-blocked banner */}
      {mediaBlocked && (
        <div className="absolute inset-x-0 bottom-28 z-30 mx-auto flex w-fit max-w-[92%] items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/15 px-4 py-2 text-xs text-amber-200">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span className="min-w-0">{mediaBlocked}</span>
          <button
            type="button"
            className="ml-1 flex shrink-0 items-center gap-1 rounded-lg bg-amber-500/90 px-2.5 py-1 font-semibold text-black hover:bg-amber-400"
            onClick={enableBlockedMedia}
          >
            {mediaState.audioEnabled ? <Video className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
            Enable
          </button>
          <button
            type="button"
            className="shrink-0 rounded-lg p-1 text-amber-200/70 hover:text-amber-100"
            aria-label="Dismiss"
            onClick={() => setMediaBlocked(null)}
          >
            <MicOff className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      {/* Host leave choice — end for everyone vs. leave quietly */}
      <Dialog open={leaveChoiceOpen} onOpenChange={setLeaveChoiceOpen}>
        <DialogContent overlayClassName="z-[96]" className="z-[96] sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle>Leave this call?</DialogTitle>
            <DialogDescription>
              You&apos;re the host — choose what happens for everyone else.
            </DialogDescription>
          </DialogHeader>
          <div className="mt-2 flex flex-col gap-2">
            <Button
              className="h-11 w-full border-0 bg-red-500 text-white hover:bg-red-600"
              onClick={() => {
                setLeaveChoiceOpen(false);
                leaveRoom({ endForEveryone: true });
              }}
            >
              End call for everyone
            </Button>
            <Button
              variant="outline"
              className="h-11 w-full"
              onClick={() => {
                setLeaveChoiceOpen(false);
                leaveRoom({ endForEveryone: false });
              }}
            >
              Leave for me only (call continues)
            </Button>
            <Button
              variant="ghost"
              className="h-9 w-full text-muted-foreground"
              onClick={() => setLeaveChoiceOpen(false)}
            >
              Cancel
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      {/* Add participants (host) — team lookup + guest email invites */}
      <AddParticipantsModal
        open={inviteOpen}
        onOpenChange={setInviteOpen}
        roomId={inviteCode}
        roomType={isMeeting ? "meeting" : "call"}
        currentParticipantIds={appParticipants.map((p) => p.id)}
        allTeamMembers={inviteTeam}
        inviteDetails={{
          title: title || inviteDetails?.title || undefined,
          code: inviteCode || inviteDetails?.code || undefined,
          password: inviteDetails?.password ?? null,
          waitingRoomEnabled: inviteDetails?.waitingRoomEnabled,
          startTime: inviteDetails?.startTime,
        }}
      />
    </div>
  );
}

export default CallRoom;
