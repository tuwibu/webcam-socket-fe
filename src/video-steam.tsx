import React, { useEffect, useMemo, useRef, useState } from "react";
import { io, Socket } from "socket.io-client";
import { FiVideo, FiVideoOff, FiMonitor } from "react-icons/fi";
import "./video-steam.scss";

/**
 * Kết nối Socket.IO
 * - URL từ Vite env: VITE_SOCKET_URL (ví dụ https://your-domain.com)
 * - Bật auto-reconnect
 */
const socket: Socket = io(import.meta.env.VITE_SOCKET_URL, {
  transports: ["websocket"],
  reconnection: true,
  reconnectionAttempts: Infinity,
  reconnectionDelay: 1000,
  reconnectionDelayMax: 5000,
});

const PREFERRED_MIME = "video/webm;codecs=vp8";
const MAX_LOG_LINES = 500;

/** Format bytes */
function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const kb = n / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

const VideoStream: React.FC = () => {
  // ====== Sender (Local Camera) ======
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const [socketStatus, setSocketStatus] = useState<
    "disconnected" | "connecting" | "connected" | "reconnecting"
  >("connecting");
  const [streamActive, setStreamActive] = useState(false);
  const [recording, setRecording] = useState(false);
  const [statusText, setStatusText] = useState<string>("Idle");

  const localStream = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);

  const [chunksSent, setChunksSent] = useState(0);
  const [bytesSent, setBytesSent] = useState(0);
  const startedAtRef = useRef<number | null>(null);

  // ====== Viewer (Live Viewer subscribes 'streaming') ======
  const viewerVideoRef = useRef<HTMLVideoElement>(null);
  const mediaSourceRef = useRef<MediaSource | null>(null);
  const sourceBufferRef = useRef<SourceBuffer | null>(null);
  const appendQueueRef = useRef<ArrayBuffer[]>([]);
  const viewerStartedRef = useRef(false);
  const [viewerStatus, setViewerStatus] = useState<
    "idle" | "preparing" | "playing" | "ended" | "error"
  >("idle");
  const [viewerInfo, setViewerInfo] = useState<{
    clientId?: string;
    filename?: string;
    mime?: string;
    webmPath?: string | null;
    mp4Path?: string | null;
  }>({});

  // viewer stats
  const [viewerChunks, setViewerChunks] = useState(0);
  const [viewerBytes, setViewerBytes] = useState(0);

  // ====== UI Logs ======
  const [logs, setLogs] = useState<string[]>([]);
  const logRef = useRef<HTMLDivElement>(null);
  const addLog = (line: string) => {
    setLogs((prev) => {
      const next = [...prev, `${new Date().toLocaleTimeString()}  ${line}`];
      if (next.length > MAX_LOG_LINES) next.splice(0, next.length - MAX_LOG_LINES);
      return next;
    });
  };
  useEffect(() => {
    if (!logRef.current) return;
    logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [logs]);

  // ====== Socket lifecycle ======
  useEffect(() => {
    const url = import.meta.env.VITE_SOCKET_URL;
    addLog(`Init socket to ${url}; isSecureContext=${window.isSecureContext}`);

    socket.on("connect", () => {
      setSocketStatus("connected");
      addLog(`Socket connected: id=${socket.id}`);
      socket.emit("register", "fe-only-socket");
      setStatusText("Connected");
    });
    socket.on("disconnect", (reason) => {
      setSocketStatus("disconnected");
      addLog(`Socket disconnected: ${reason}`);
      setStatusText("Disconnected");
    });
    socket.io.on("reconnect_attempt", (attempt: number) => {
      setSocketStatus("reconnecting");
      addLog(`Reconnecting attempt #${attempt}...`);
    });
    socket.io.on("reconnect", (attempt: number) => {
      setSocketStatus("connected");
      addLog(`Reconnected after ${attempt} attempt(s).`);
    });
    socket.io.on("reconnect_error", (err: any) => {
      addLog(`Reconnect error: ${err?.message || err}`);
    });
    socket.io.on("reconnect_failed", () => {
      setSocketStatus("disconnected");
      addLog("Reconnect failed.");
    });
    socket.on("connect_error", (err) => {
      setSocketStatus("disconnected");
      addLog(`Connect error: ${err?.message || err}`);
    });

    // ACK riêng cho quy trình ghi (sender)
    socket.on("video-ack", (data) => {
      addLog(`[video-ack] ${JSON.stringify(data)}`);
      if (data?.step === "start") setStatusText("Recording...");
      if (data?.step === "mp4" && data?.mp4Path) {
        setStatusText(`Saved: ${data.mp4Path}`);
      }
      if (data?.ok === false) {
        setStatusText(`Error: ${data?.error || data?.reason || "unknown"}`);
      }
    });

    // ====== LIVE STREAM RECEIVER ======
    socket.on("streaming", handleStreamingEvent);

    return () => {
      socket.off("connect");
      socket.off("disconnect");
      socket.off("connect_error");
      socket.io.off("reconnect_attempt");
      socket.io.off("reconnect");
      socket.io.off("reconnect_error");
      socket.io.off("reconnect_failed");
      socket.off("video-ack");

      socket.off("streaming", handleStreamingEvent);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ====== Sender helpers ======
  const ensureMediaRecorderMime = () => {
    if (MediaRecorder.isTypeSupported(PREFERRED_MIME)) return PREFERRED_MIME;
    if (MediaRecorder.isTypeSupported("video/webm")) return "video/webm";
    return "";
  };

  const startStream = async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      const msg =
        "Trình duyệt không hỗ trợ getUserMedia/WebRTC capture. Dùng HTTPS hoặc trình duyệt khác.";
      addLog(msg);
      alert(msg);
      return;
    }

    try {
      localStream.current = await navigator.mediaDevices.getUserMedia({
        video: true,
        audio: false,
      });

      if (localVideoRef.current) {
        localVideoRef.current.srcObject = localStream.current;
      }

      setStreamActive(true);
      setStatusText("Camera on");
      addLog("Camera stream started.");

      startRecordingToServer();
    } catch (error: any) {
      console.error("Error starting stream:", error);
      addLog(`Error starting stream: ${error?.message || error}`);
      alert("Không truy cập được camera. Kiểm tra permission/HTTPS.");
    }
  };

  const stopStream = () => {
    if (recorderRef.current) {
      stopRecordingToServer();
    }
    if (localStream.current) {
      localStream.current.getTracks().forEach((t) => t.stop());
      localStream.current = null;
      addLog("Camera tracks stopped.");
    }
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = null;
    }
    setStreamActive(false);
    setStatusText("Camera off");
  };

  const startRecordingToServer = () => {
    if (!localStream.current) {
      const msg = "Chưa có stream camera.";
      addLog(msg);
      alert(msg);
      return;
    }
    if (recorderRef.current) {
      addLog("Recorder is already running.");
      return;
    }
    if (typeof MediaRecorder === "undefined") {
      const msg = "Trình duyệt không hỗ trợ MediaRecorder.";
      addLog(msg);
      alert(msg);
      return;
    }

    const mimeType = ensureMediaRecorderMime();
    if (!mimeType) {
      const msg = "Trình duyệt không hỗ trợ định dạng video/webm.";
      addLog(msg);
      alert(msg);
      return;
    }

    const filename = `rec_${Date.now()}`;
    socket.emit("video-start", { filename, mime: mimeType });
    addLog(`Emit video-start: filename=${filename}, mime=${mimeType}`);

    setChunksSent(0);
    setBytesSent(0);
    startedAtRef.current = Date.now();

    const recorder = new MediaRecorder(localStream.current, { mimeType });

    recorder.ondataavailable = async (ev) => {
      if (!ev.data || ev.data.size === 0) return;
      const buf = await ev.data.arrayBuffer();
      socket.emit("video-chunk", buf);
      setChunksSent((c) => c + 1);
      setBytesSent((b) => b + buf.byteLength);
    };

    recorder.onstart = () => {
      setRecording(true);
      setStatusText("Recording...");
      addLog("Recorder started.");
    };

    recorder.onerror = (ev: any) => {
      addLog(`Recorder error: ${ev?.error?.message || ev?.message || ev}`);
    };

    recorder.onstop = () => {
      setRecording(false);
      socket.emit("video-end", { toMp4: true });
      setStatusText("Finalizing...");
      addLog("Recorder stopped. Emit video-end {toMp4:true}");
    };

    recorder.start(1000);
    recorderRef.current = recorder;
  };

  const stopRecordingToServer = () => {
    if (!recorderRef.current) return;
    try {
      if (recorderRef.current.state !== "inactive") {
        recorderRef.current.stop();
        addLog("Recorder stopping...");
      }
    } catch (e: any) {
      addLog(`Stop recorder error: ${e?.message || e}`);
      socket.emit("video-end", { toMp4: true });
      addLog("Emit video-end (fallback after error).");
    } finally {
      recorderRef.current = null;
    }
  };

  // ====== Viewer (MSE) helpers ======
  const resetViewer = () => {
    try {
      // detach old MediaSource
      if (viewerVideoRef.current) {
        if (viewerVideoRef.current.src) {
          viewerVideoRef.current.removeAttribute("src");
        }
        // If using srcObject with MediaSource, revoke URL later
      }
      // Abort/clear SourceBuffer
      if (sourceBufferRef.current) {
        try {
          if (sourceBufferRef.current.updating) {
            sourceBufferRef.current.abort();
          }
        } catch {}
      }
    } catch {}
    mediaSourceRef.current = null;
    sourceBufferRef.current = null;
    appendQueueRef.current = [];
    viewerStartedRef.current = false;
    setViewerChunks(0);
    setViewerBytes(0);
  };

  const initMediaSource = (mime: string) => {
    resetViewer();
    const ms = new MediaSource();
    mediaSourceRef.current = ms;
    setViewerStatus("preparing");

    const url = URL.createObjectURL(ms);
    if (viewerVideoRef.current) {
      viewerVideoRef.current.src = url;
      viewerVideoRef.current.autoplay = true;
      viewerVideoRef.current.muted = true; // tránh policy autoplay
      viewerVideoRef.current.playsInline = true;
    }

    ms.addEventListener("sourceopen", () => {
      try {
        if (!MediaSource.isTypeSupported(mime)) {
          addLog(`[viewer] MIME not supported by MSE: ${mime}`);
          setViewerStatus("error");
          return;
        }
        const sb = ms.addSourceBuffer(mime);
        sourceBufferRef.current = sb;

        sb.mode = "segments";
        sb.addEventListener("updateend", flushQueue);
        flushQueue();

        addLog(`[viewer] MediaSource opened with MIME: ${mime}`);
        setViewerStatus("playing");
      } catch (e: any) {
        addLog(`[viewer] sourceopen error: ${e?.message || e}`);
        setViewerStatus("error");
      }
    });
  };

  const enqueueChunk = (buf: ArrayBuffer) => {
    appendQueueRef.current.push(buf);
    flushQueue();
  };

  const flushQueue = () => {
    const sb = sourceBufferRef.current;
    const q = appendQueueRef.current;
    if (!sb || sb.updating || q.length === 0) return;

    const next = q.shift()!;
    try {
      sb.appendBuffer(next);
    } catch (e: any) {
      // append có thể fail nếu mime không tương thích hoặc chunk không hợp lệ
      addLog(`[viewer] appendBuffer error: ${e?.message || e}`);
      setViewerStatus("error");
    }
  };

  const handleStreamingEvent = (msg: any) => {
    // Nếu muốn bỏ qua stream của chính mình:
    // if (msg?.clientId && msg.clientId === socket.id) return;

    switch (msg?.type) {
      case "start": {
        const mime = msg?.mime || PREFERRED_MIME;
        addLog(`[streaming] start from ${msg.clientId}, mime=${mime}, file=${msg.filename}`);
        setViewerInfo({
          clientId: msg.clientId,
          filename: msg.filename,
          mime,
          webmPath: null,
          mp4Path: null,
        });
        try {
          if (typeof MediaSource === "undefined") {
            addLog("[viewer] MediaSource not supported in this browser.");
            setViewerStatus("error");
            return;
          }
          initMediaSource(mime);
          viewerStartedRef.current = true;
        } catch (e: any) {
          addLog(`[viewer] init error: ${e?.message || e}`);
          setViewerStatus("error");
        }
        break;
      }
      case "chunk": {
        if (!viewerStartedRef.current) return; // chưa nhận start
        const data = msg?.data as ArrayBuffer;
        if (!data) return;
        enqueueChunk(data);
        setViewerChunks((c) => c + 1);
        setViewerBytes((b) => b + (data.byteLength || 0));
        break;
      }
      case "end": {
        addLog(`[streaming] end from ${msg.clientId} (webmPath=${msg.webmPath || "n/a"})`);
        setViewerInfo((prev) => ({ ...prev, webmPath: msg.webmPath ?? null }));
        // kết thúc MSE
        const ms = mediaSourceRef.current;
        if (ms && ms.readyState === "open") {
          // flush phần còn lại
          const tryEnd = () => {
            if (sourceBufferRef.current?.updating) {
              sourceBufferRef.current.addEventListener("updateend", () => {
                try {
                  if (ms.readyState === "open") ms.endOfStream();
                } catch {}
              }, { once: true });
            } else {
              try {
                ms.endOfStream();
              } catch {}
            }
          };
          tryEnd();
        }
        setViewerStatus("ended");
        break;
      }
      case "mp4": {
        addLog(`[streaming] mp4 ready from ${msg.clientId}: ${msg.mp4Path}`);
        setViewerInfo((prev) => ({ ...prev, mp4Path: msg.mp4Path ?? null }));
        break;
      }
      default:
        break;
    }
  };

  // ====== Sender stats ======
  const avgMbps = useMemo(() => {
    if (!startedAtRef.current) return "0.00";
    const sec = Math.max(1, (Date.now() - startedAtRef.current) / 1000);
    const mbps = ((bytesSent * 8) / 1_000_000) / sec;
    return mbps.toFixed(2);
  }, [bytesSent]);

  // ====== Socket status badge ======
  const socketBadge = useMemo(() => {
    const color =
      socketStatus === "connected"
        ? "#16a34a"
        : socketStatus === "reconnecting"
        ? "#f59e0b"
        : socketStatus === "connecting"
        ? "#06b6d4"
        : "#dc2626";
    const label =
      socketStatus === "connected"
        ? "Connected"
        : socketStatus === "reconnecting"
        ? "Reconnecting..."
        : socketStatus === "connecting"
        ? "Connecting..."
        : "Disconnected";
    return (
      <span
        style={{
          display: "inline-block",
          padding: "2px 8px",
          borderRadius: 8,
          background: color,
          color: "#fff",
          fontSize: 12,
          marginLeft: 8,
        }}
      >
        {label}
      </span>
    );
  }, [socketStatus]);

  return (
    <div className="container" style={{ gap: 16 }}>
      <h1>
        Video Verify App (Socket-only)
        {socketBadge}
      </h1>

      <div className="flex" style={{ width: "100%", gap: 24, alignItems: "flex-start" }}>
        {/* ====== LEFT: Sender (Local Camera) ====== */}
        <div className="flex flex-column" style={{ minWidth: 340, flex: 1 }}>
          <h2><FiVideo style={{ verticalAlign: "middle" }} /> Local Camera (Sender)</h2>

          <video
            ref={localVideoRef}
            autoPlay
            playsInline
            muted
            className="local-video"
            style={{ width: "100%", background: "#000", borderRadius: 8 }}
          />

          <div className="controls" style={{ marginTop: 12, display: "flex", gap: 8 }}>
            {!streamActive ? (
              <button onClick={startStream} disabled={recording}>
                <FiVideo /> Start Stream & Record
              </button>
            ) : (
              <>
                <button onClick={stopStream}>
                  <FiVideoOff /> Stop Stream
                </button>
                <button onClick={stopRecordingToServer} disabled={!recording}>
                  Stop Recording
                </button>
              </>
            )}
          </div>

          <div style={{ marginTop: 8, fontSize: 14 }}>
            <strong>Status:</strong> {statusText} {recording ? " 🔴" : ""}
          </div>

          <div style={{ marginTop: 8, fontSize: 13, opacity: 0.9 }}>
            <div><strong>Chunks sent:</strong> {chunksSent}</div>
            <div><strong>Bytes sent:</strong> {formatBytes(bytesSent)}</div>
            <div><strong>Avg speed:</strong> {avgMbps} Mbps</div>
            <div><strong>Secure Context:</strong> {String(window.isSecureContext)}</div>
          </div>
        </div>

        {/* ====== RIGHT: Live Viewer (Receiver) ====== */}
        <div className="flex flex-column" style={{ minWidth: 380, flex: 1.2 }}>
          <h2><FiMonitor style={{ verticalAlign: "middle" }} /> Live Viewer (Receiver)</h2>

          <video
            ref={viewerVideoRef}
            autoPlay
            playsInline
            muted
            style={{
              width: "100%",
              height: 320,
              background: "#000",
              borderRadius: 8,
              objectFit: "contain",
            }}
          />

          <div style={{ marginTop: 8, fontSize: 14 }}>
            <strong>Viewer Status:</strong> {viewerStatus}
          </div>
          <div style={{ marginTop: 6, fontSize: 13, opacity: 0.9 }}>
            <div><strong>From client:</strong> {viewerInfo.clientId || "-"}</div>
            <div><strong>Mime:</strong> {viewerInfo.mime || "-"}</div>
            <div><strong>Filename:</strong> {viewerInfo.filename || "-"}</div>
            <div><strong>Chunks recv:</strong> {viewerChunks}</div>
            <div><strong>Bytes recv:</strong> {formatBytes(viewerBytes)}</div>
            {viewerInfo.webmPath && (
              <div>
                <strong>WEBM:</strong> <code>{viewerInfo.webmPath}</code>
              </div>
            )}
            {viewerInfo.mp4Path && (
              <div>
                <strong>MP4:</strong> <code>{viewerInfo.mp4Path}</code>
              </div>
            )}
          </div>

          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <button
              onClick={() => {
                resetViewer();
                setViewerInfo({});
                setViewerStatus("idle");
                addLog("Viewer reset.");
              }}
            >
              Reset Viewer
            </button>
          </div>
        </div>
      </div>

      {/* ====== Logs ====== */}
      <div className="flex flex-column" style={{ marginTop: 18 }}>
        <h2>Logs</h2>
        <div
          ref={logRef}
          style={{
            height: 280,
            overflow: "auto",
            background: "#0b1020",
            color: "#e2e8f0",
            fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
            fontSize: 12,
            lineHeight: "18px",
            padding: "10px 12px",
            borderRadius: 8,
            border: "1px solid #1f2937",
            boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.02)",
            whiteSpace: "pre-wrap",
          }}
        >
          {logs.length === 0 ? (
            <div style={{ opacity: 0.7 }}>No logs yet…</div>
          ) : (
            logs.map((l, i) => <div key={i}>{l}</div>)
          )}
        </div>

        <div style={{ marginTop: 8, display: "flex", gap: 8 }}>
          <button
            onClick={() => {
              setLogs([]);
              addLog("Log cleared.");
            }}
          >
            Clear Logs
          </button>
          <button
            onClick={() => {
              const isHttps = location.protocol === "https:";
              addLog(
                `Env → secure=${window.isSecureContext}, protocol=${location.protocol}, https=${isHttps}`
              );
            }}
          >
            Check Env
          </button>
        </div>
      </div>
    </div>
  );
};

export default VideoStream;
