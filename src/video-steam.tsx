import React, { useEffect, useMemo, useRef, useState } from "react";
import { io, Socket } from "socket.io-client";
import { FiVideo, FiVideoOff } from "react-icons/fi";
import "./video-steam.scss";

/**
 * Kết nối Socket.IO
 * - Đổi URL theo server của bạn (đang dùng biến môi trường Vite)
 * - Bật auto-reconnect & log các sự kiện kết nối
 */
const socket: Socket = io(import.meta.env.VITE_APP_API_URL, {
  transports: ["websocket"],
  reconnection: true,
  reconnectionAttempts: Infinity,
  reconnectionDelay: 1000,
  reconnectionDelayMax: 5000,
});

const PREFERRED_MIME = "video/webm;codecs=vp8";
const MAX_LOG_LINES = 500;

/** Util: format số byte đẹp */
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
  const localVideoRef = useRef<HTMLVideoElement>(null);

  // ==== UI states
  const [socketStatus, setSocketStatus] = useState<
    "disconnected" | "connecting" | "connected" | "reconnecting"
  >("connecting");
  const [streamActive, setStreamActive] = useState(false);
  const [recording, setRecording] = useState(false);
  const [statusText, setStatusText] = useState<string>("Idle");

  // ==== Media/record states
  const localStream = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);

  // ==== Stats
  const [chunksSent, setChunksSent] = useState(0);
  const [bytesSent, setBytesSent] = useState(0);
  const startedAtRef = useRef<number | null>(null);

  // ==== UI Log
  const [logs, setLogs] = useState<string[]>([]);
  const logRef = useRef<HTMLDivElement>(null);

  const addLog = (line: string) => {
    setLogs((prev) => {
      const next = [...prev, `${new Date().toLocaleTimeString()}  ${line}`];
      if (next.length > MAX_LOG_LINES) next.splice(0, next.length - MAX_LOG_LINES);
      return next;
    });
  };

  // Auto-scroll log panel
  useEffect(() => {
    if (!logRef.current) return;
    logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [logs]);

  // Socket event wiring
  useEffect(() => {
    const url = import.meta.env.VITE_APP_API_URL;
    addLog(`Init socket to ${url}; isSecureContext=${window.isSecureContext}`);

    // Base lifecycle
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

    // Reconnect flow (socket.io v4)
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

    // ACK từ server cho quy trình ghi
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

    return () => {
      socket.off("connect");
      socket.off("disconnect");
      socket.off("connect_error");
      socket.io.off("reconnect_attempt");
      socket.io.off("reconnect");
      socket.io.off("reconnect_error");
      socket.io.off("reconnect_failed");
      socket.off("video-ack");
      // KHÔNG socket.disconnect() ở đây nếu component sống lâu trong app
      // vì sẽ cắt kết nối giữa các lần mount/unmount. Giữ nguyên nếu trang này là độc lập.
    };
  }, []);

  const ensureMediaRecorderMime = () => {
    if (MediaRecorder.isTypeSupported(PREFERRED_MIME)) return PREFERRED_MIME;
    if (MediaRecorder.isTypeSupported("video/webm")) return "video/webm";
    return "";
  };

  const startStream = async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      const msg =
        "Trình duyệt không hỗ trợ getUserMedia/WebRTC capture. Hãy dùng HTTPS hoặc trình duyệt khác.";
      addLog(msg);
      alert(msg);
      return;
    }

    try {
      // Lấy camera (video-only). Muốn thu cả mic thì bật audio:true.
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

      // Tự động bắt đầu ghi
      startRecordingToServer();
    } catch (error: any) {
      console.error("Error starting stream:", error);
      addLog(`Error starting stream: ${error?.message || error}`);
      alert("Không truy cập được camera. Kiểm tra permission/HTTPS.");
    }
  };

  const stopStream = () => {
    // Dừng ghi trước
    if (recorderRef.current) {
      stopRecordingToServer();
    }

    // Tắt camera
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

    // Báo server mở file
    const filename = `rec_${Date.now()}`;
    socket.emit("video-start", { filename, mime: mimeType });
    addLog(`Emit video-start: filename=${filename}, mime=${mimeType}`);

    // Reset thống kê
    setChunksSent(0);
    setBytesSent(0);
    startedAtRef.current = Date.now();

    const recorder = new MediaRecorder(localStream.current, { mimeType });

    recorder.ondataavailable = async (ev) => {
      if (!ev.data || ev.data.size === 0) return;
      const buf = await ev.data.arrayBuffer();

      // Gửi chunk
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

    // Gửi chunk mỗi 1000ms để giảm độ trễ & bộ nhớ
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
      // vẫn gửi video-end phòng khi recorder lỗi
      socket.emit("video-end", { toMp4: true });
      addLog("Emit video-end (fallback after error).");
    } finally {
      recorderRef.current = null;
    }
  };

  // Tốc độ trung bình (Mbps)
  const avgMbps = useMemo(() => {
    if (!startedAtRef.current) return "0.00";
    const sec = Math.max(1, (Date.now() - startedAtRef.current) / 1000);
    const mbps = ((bytesSent * 8) / 1_000_000) / sec; // Megabit/s
    return mbps.toFixed(2);
  }, [bytesSent]);

  // Badge UI cho socket status
  const socketBadge = useMemo(() => {
    const color =
      socketStatus === "connected"
        ? "#16a34a"
        : socketStatus === "reconnecting"
        ? "#f59e0b"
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

      <div
        className="flex flex-justify-content-space-between"
        style={{ width: "100%", gap: 24 }}
      >
        <div className="flex flex-column flex-fit align-item-center" style={{ minWidth: 320 }}>
          <h2>Local Camera</h2>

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
            <div>
              <strong>Chunks sent:</strong> {chunksSent}
            </div>
            <div>
              <strong>Bytes sent:</strong> {formatBytes(bytesSent)}
            </div>
            <div>
              <strong>Avg speed:</strong> {avgMbps} Mbps
            </div>
            <div>
              <strong>Secure Context:</strong> {String(window.isSecureContext)}
            </div>
          </div>
        </div>

        <div className="flex flex-column flex-fit" style={{ minWidth: 360 }}>
          <h2>Logs</h2>
          <div
            ref={logRef}
            style={{
              height: 320,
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
                  `Env check → secure=${window.isSecureContext}, protocol=${location.protocol}, https=${isHttps}`
                );
              }}
            >
              Check Env
            </button>
          </div>

          <div style={{ marginTop: 12, fontSize: 13, opacity: 0.9 }}>
            <p style={{ margin: 0 }}>
              • Video được lấy từ camera và gửi theo từng chunk qua Socket.IO.
            </p>
            <p style={{ margin: 0 }}>
              • Server sẽ ghép lại thành <code>.webm</code> và (tuỳ chọn) convert sang <code>.mp4</code>.
            </p>
            <p style={{ margin: 0 }}>
              • Nếu không thấy camera hoạt động trên mobile: cần truy cập qua <strong>HTTPS</strong>.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
};

export default VideoStream;
