import React, { useEffect, useRef, useState } from "react";
import { io } from "socket.io-client";
import { FiVideo, FiVideoOff } from "react-icons/fi";
import "./video-steam.scss";

/**
 * Kết nối Socket.IO
 * - Đổi URL theo server của bạn
 */
const socket = io(import.meta.env.VITE_APP_API_URL, {
  transports: ["websocket"],
});

const PREFERRED_MIME = "video/webm;codecs=vp8";

const VideoStream: React.FC = () => {
  const localVideoRef = useRef<HTMLVideoElement>(null);

  const [streamActive, setStreamActive] = useState(false);
  const [recording, setRecording] = useState(false);
  const [statusText, setStatusText] = useState<string>("Idle");

  const localStream = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);

  useEffect(() => {
    socket.on("connect", () => {
      console.log("Connected to server:", socket.id);
      socket.emit("register", "fe-only-socket");
      setStatusText("Connected");
    });

    socket.on("disconnect", (reason) => {
      console.log("Socket disconnected:", reason);
      setStatusText("Disconnected");
    });

    socket.on("video-ack", (data) => {
      console.log("[video-ack]", data);
      if (data?.step === "mp4" && data?.mp4Path) {
        setStatusText(`Saved: ${data.mp4Path}`);
      }
    });

    return () => {
      socket.off("connect");
      socket.off("disconnect");
      socket.off("video-ack");
      socket.disconnect();
    };
  }, []);

  const ensureMediaRecorderMime = () => {
    if (MediaRecorder.isTypeSupported(PREFERRED_MIME)) return PREFERRED_MIME;
    if (MediaRecorder.isTypeSupported("video/webm")) return "video/webm";
    // Có thể thêm fallback khác nếu cần
    return "";
  };

  const startStream = async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      alert("Trình duyệt không hỗ trợ getUserMedia/WebRTC capture.");
      return;
    }

    try {
      // Lấy camera (giữ nguyên là video-only như code cũ của bạn)
      localStream.current = await navigator.mediaDevices.getUserMedia({
        video: true,
        audio: false,
      });

      if (localVideoRef.current) {
        localVideoRef.current.srcObject = localStream.current;
      }

      setStreamActive(true);
      setStatusText("Camera on");

      // Tự động bắt đầu ghi khi bật camera (có thể tách ra nút riêng nếu muốn)
      startRecordingToServer();
    } catch (error) {
      console.error("Error starting stream:", error);
      alert("Không truy cập được camera. Kiểm tra permission.");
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
    }
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = null;
    }

    setStreamActive(false);
    setStatusText("Camera off");
  };

  const startRecordingToServer = () => {
    if (!localStream.current) {
      alert("Chưa có stream camera.");
      return;
    }
    if (recorderRef.current) {
      // Đang ghi rồi
      return;
    }
    if (typeof MediaRecorder === "undefined") {
      alert("Trình duyệt không hỗ trợ MediaRecorder.");
      return;
    }

    const mimeType = ensureMediaRecorderMime();
    if (!mimeType) {
      alert("Trình duyệt không hỗ trợ định dạng video/webm.");
      return;
    }

    // Báo server mở file
    socket.emit("video-start", {
      filename: `rec_${Date.now()}`,
      mime: mimeType,
    });

    const recorder = new MediaRecorder(localStream.current, { mimeType });
    recorder.ondataavailable = async (ev) => {
      if (!ev.data || ev.data.size === 0) return;
      const buf = await ev.data.arrayBuffer();
      socket.emit("video-chunk", buf);
    };
    recorder.onstart = () => {
      setRecording(true);
      setStatusText("Recording...");
    };
    recorder.onstop = () => {
      setRecording(false);
      // Yêu cầu server kết thúc ghi và convert sang MP4
      socket.emit("video-end", { toMp4: true });
      setStatusText("Finalizing...");
    };
    // Gửi chunk mỗi 1000ms để giảm độ trễ và bộ nhớ
    recorder.start(1000);
    recorderRef.current = recorder;
  };

  const stopRecordingToServer = () => {
    if (!recorderRef.current) return;
    try {
      if (recorderRef.current.state !== "inactive") {
        recorderRef.current.stop();
      }
    } catch (e) {
      console.warn("Stop recorder error:", e);
      // Dù sao vẫn gửi video-end phòng trường hợp recorder lỗi
      socket.emit("video-end", { toMp4: true });
    } finally {
      recorderRef.current = null;
    }
  };

  return (
    <div className="container">
      <h1>Video Verify App (Socket-only)</h1>
      <div
        className="flex flex-justify-content-space-between"
        style={{ width: "100%" }}
      >
        <div className="flex flex-column flex-fit align-item-center">
          <h2>Local Camera</h2>

          <video
            ref={localVideoRef}
            autoPlay
            playsInline
            muted
            className="local-video"
          />

          <div className="controls" style={{ marginTop: 12 }}>
            {!streamActive ? (
              <button onClick={startStream} disabled={recording}>
                <FiVideo /> Start Stream & Record
              </button>
            ) : (
              <button onClick={stopStream}>
                <FiVideoOff /> Stop Stream
              </button>
            )}
          </div>

          <div style={{ marginTop: 8, fontSize: 14 }}>
            <strong>Status:</strong> {statusText}
            {recording ? " 🔴" : ""}
          </div>
        </div>

        {/* Bỏ hoàn toàn phần Remote/WebRTC */}
        <div className="flex flex-column flex-fit align-item-center">
          <h2>Server Recording</h2>
          <p style={{ maxWidth: 420, textAlign: "center" }}>
            Video được lấy trực tiếp từ camera và gửi theo từng chunk qua
            Socket.IO. Server sẽ ghép lại thành <code>.webm</code> và (tuỳ chọn)
            convert sang <code>.mp4</code>.
          </p>
        </div>
      </div>
    </div>
  );
};

export default VideoStream;
