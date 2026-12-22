import net from "node:net";
import crypto from "node:crypto";

/**
 * Minimal zero-dependency RFC 6455 WebSocket client.
 */
export class SimpleWS {
  constructor({
    name,
    host,
    port,
    path: wsPath = "/",
    protocol = null,
    onOpen,
    onMessage,
    onClose,
    log = console.log,
  }) {
    this.name = name;
    this.host = host;
    this.port = port;
    this.wsPath = wsPath;
    this.protocol = protocol;
    this.onOpen = onOpen;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.log = log;

    this.socket = null;
    this.connected = false;
    this.handshakeDone = false;
    this.buffer = Buffer.alloc(0);
    this.retryMs = 1000;
    this.maxRetryMs = 15000;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.stopped = false;
    this.lastError = null;
  }

  start() {
    this.stopped = false;
    this._connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pingTimer);
    if (this.socket) {
      try { this.socket.destroy(); } catch {}
      this.socket = null;
    }
    this.connected = false;
  }

  _scheduleReconnect() {
    if (this.stopped) return;
    clearTimeout(this.reconnectTimer);
    const delay = this.retryMs;
    this.retryMs = Math.min(Math.round(this.retryMs * 1.6), this.maxRetryMs);
    this.reconnectTimer = setTimeout(() => this._connect(), delay);
  }

  _connect() {
    if (this.stopped) return;
    this.handshakeDone = false;
    this.connected = false;
    this.buffer = Buffer.alloc(0);

    const key = crypto.randomBytes(16).toString("base64");
    const socket = net.createConnection({ host: this.host, port: this.port });
    this.socket = socket;

    socket.setTimeout(30000);

    socket.on("connect", () => {
      const headers = [
        "GET " + this.wsPath + " HTTP/1.1",
        "Host: " + this.host + ":" + this.port,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: " + key,
        "Sec-WebSocket-Version: 13",
      ];
      if (this.protocol) {
        headers.push("Sec-WebSocket-Protocol: " + this.protocol);
      }
      socket.write(headers.join("\r\n") + "\r\n\r\n");
    });

    socket.on("data", (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      if (!this.handshakeDone) {
        const sep = this.buffer.indexOf("\r\n\r\n");
        if (sep === -1) return;
        const headerText = this.buffer.slice(0, sep).toString("utf8");
        this.buffer = this.buffer.slice(sep + 4);
        if (!headerText.startsWith("HTTP/1.1 101")) {
          this.lastError = "WS handshake failed: " + headerText.split("\r\n")[0];
          socket.destroy();
          return;
        }
        this.handshakeDone = true;
        this.connected = true;
        this.retryMs = 1000;
        this.lastError = null;
        this.log("[" + this.name + "] WebSocket connected to " + this.host + ":" + this.port);
        clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => this._sendFrame(0x9, Buffer.alloc(0)), 20000);
        if (this.onOpen) this.onOpen();
      }
      this._drainFrames();
    });

    socket.on("timeout", () => {
      this._sendFrame(0x9, Buffer.alloc(0));
    });

    socket.on("error", (err) => {
      if (this.lastError !== err.message) {
        this.log("[" + this.name + "] WS error:", err.message);
        this.lastError = err.message;
      }
    });

    socket.on("close", () => {
      clearInterval(this.pingTimer);
      const wasConnected = this.connected;
      this.connected = false;
      this.handshakeDone = false;
      this.socket = null;
      if (wasConnected) {
        this.log("[" + this.name + "] WebSocket closed");
        if (this.onClose) this.onClose();
      }
      this._scheduleReconnect();
    });
  }

  _drainFrames() {
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        len = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + len) return;

      let payload = this.buffer.slice(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const mask = this.buffer.slice(offset, offset + 4);
        const out = Buffer.alloc(len);
        for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3];
        payload = out;
      }
      this.buffer = this.buffer.slice(offset + maskLen + len);

      if (opcode === 0x1) {
        // Text frame
        if (this.onMessage) this.onMessage(payload.toString("utf8"));
      } else if (opcode === 0x8) {
        // Close
        try { this.socket?.end(); } catch {}
        return;
      } else if (opcode === 0x9) {
        // Ping -> Pong
        this._sendFrame(0xa, payload);
      }
    }
  }

  _sendFrame(opcode, payloadBuf) {
    if (!this.socket || !this.connected) return false;
    const len = payloadBuf.length;
    const mask = crypto.randomBytes(4);
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ mask[i & 3];
    try {
      this.socket.write(Buffer.concat([header, mask, masked]));
      return true;
    } catch {
      return false;
    }
  }

  sendJSON(obj) {
    return this._sendFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8"));
  }
}
