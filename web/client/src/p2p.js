// Peer to peer tile sharing over WebRTC data channels.
//
// The server only relays signalling and suggests peers looking at a similar
// region.  Peers announce which tiles they hold; when a tile is needed we ask
// a peer that has it first.  Every received tile is verified by the caller
// against a hash it already trusts, so a misbehaving peer can only waste time.

const CHUNK = 60 * 1024;
const REQUEST_TIMEOUT_MS = 2500;
const MAX_PEERS = 6;

export class P2P {
  constructor({ build, iceServers, provider, onStats }) {
    this.build = build;
    this.iceServers = iceServers;
    this.provider = provider; // (tileId) => ArrayBuffer | undefined
    this.onStats = onStats || (() => {});
    this.peers = new Map(); // id -> Peer
    this.id = null;
    this.cell = 'r';
    this.pendingHave = new Set();
    this.stats = { peers: 0, fromPeers: 0, bytesFromPeers: 0, served: 0, bytesServed: 0 };
    this.nextReq = 1;
    this.ws = null;
    this.closed = false;
  }

  start() {
    if (!('RTCPeerConnection' in window) || !crypto.subtle) return;
    this._connect();
    this._haveTimer = setInterval(() => this._flushHave(), 1000);
    this._findTimer = setInterval(() => {
      if (this.peers.size < MAX_PEERS) this._send({ t: 'find' });
    }, 15000);
  }

  stop() {
    this.closed = true;
    clearInterval(this._haveTimer);
    clearInterval(this._findTimer);
    this.ws?.close();
    for (const p of this.peers.values()) p.close();
  }

  setCell(cell) {
    if (cell === this.cell) return;
    this.cell = cell;
    this._send({ t: 'cell', cell });
  }

  announce(tileId) {
    this.pendingHave.add(tileId);
  }

  // Ask connected peers for a tile; resolves an ArrayBuffer or null.
  async request(tileId) {
    const holders = [...this.peers.values()].filter((p) => p.open && p.has.has(tileId));
    holders.sort((a, b) => a.inflight - b.inflight);
    for (const peer of holders.slice(0, 2)) {
      const buf = await peer.request(tileId).catch(() => null);
      if (buf) {
        this.stats.fromPeers++;
        this.stats.bytesFromPeers += buf.byteLength;
        this._emit();
        return buf;
      }
    }
    return null;
  }

  _emit() {
    this.stats.peers = [...this.peers.values()].filter((p) => p.open).length;
    this.onStats(this.stats);
  }

  _connect() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/api/p2p`);
    this.ws = ws;
    ws.onopen = () => this._send({ t: 'hello', build: this.build, cell: this.cell });
    ws.onmessage = (ev) => this._onSignal(JSON.parse(ev.data));
    ws.onclose = () => {
      if (!this.closed) setTimeout(() => this._connect(), 5000);
    };
  }

  _send(msg) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  _onSignal(msg) {
    if (msg.t === 'welcome' || msg.t === 'peers') {
      if (msg.id) this.id = msg.id;
      for (const pid of msg.peers || []) {
        if (this.peers.size >= MAX_PEERS) break;
        if (this.peers.has(pid) || pid === this.id) continue;
        // Exactly one side makes the offer (the smaller id) to avoid offer collisions.
        if (this.id < pid) this._addPeer(pid, true);
        else this._send({ t: 'signal', to: pid, data: { knock: true } });
      }
    } else if (msg.t === 'signal') {
      const data = msg.data || {};
      let peer = this.peers.get(msg.from);
      if (data.knock) {
        if (!peer && this.id < msg.from && this.peers.size < MAX_PEERS * 2) this._addPeer(msg.from, true);
        return;
      }
      if (!peer) {
        if (this.peers.size >= MAX_PEERS * 2 || !data.sdp || data.sdp.type !== 'offer') return;
        peer = this._addPeer(msg.from, false);
      }
      peer.onSignal(data);
    }
  }

  _addPeer(pid, initiator) {
    const peer = new Peer(this, pid, initiator);
    this.peers.set(pid, peer);
    peer.onclose = () => {
      this.peers.delete(pid);
      this._emit();
    };
    return peer;
  }

  _flushHave() {
    if (!this.pendingHave.size) return;
    const keys = [...this.pendingHave];
    this.pendingHave.clear();
    for (const p of this.peers.values()) if (p.open) p.sendJSON({ t: 'have', keys });
  }
}

class Peer {
  constructor(hub, id, initiator) {
    this.hub = hub;
    this.id = id;
    this.has = new Set();
    this.open = false;
    this.inflight = 0;
    this.waiting = new Map(); // reqId -> {resolve, chunks, got, timer}
    this.pc = new RTCPeerConnection({ iceServers: hub.iceServers });
    this.pc.onicecandidate = (e) => {
      if (e.candidate) hub._send({ t: 'signal', to: id, data: { candidate: e.candidate } });
    };
    this.pc.onconnectionstatechange = () => {
      if (['failed', 'closed', 'disconnected'].includes(this.pc.connectionState)) this.close();
    };
    if (initiator) {
      this._setup(this.pc.createDataChannel('tiles', { ordered: true }));
      this.pc
        .createOffer()
        .then((o) => this.pc.setLocalDescription(o))
        .then(() => hub._send({ t: 'signal', to: id, data: { sdp: this.pc.localDescription } }))
        .catch(() => this.close());
    } else {
      this.pc.ondatachannel = (e) => this._setup(e.channel);
    }
    this._giveUp = setTimeout(() => {
      if (!this.open) this.close();
    }, 20000);
  }

  async onSignal(data) {
    // Signals are processed strictly in order; ICE candidates that arrive before
    // the remote description is set must wait for it.
    this._chain = (this._chain || Promise.resolve()).then(() => this._handle(data));
    return this._chain;
  }

  async _handle(data) {
    try {
      if (data.sdp) {
        await this.pc.setRemoteDescription(data.sdp);
        if (data.sdp.type === 'offer') {
          await this.pc.setLocalDescription(await this.pc.createAnswer());
          this.hub._send({ t: 'signal', to: this.id, data: { sdp: this.pc.localDescription } });
        }
      } else if (data.candidate) {
        await this.pc.addIceCandidate(data.candidate).catch(() => {});
      }
    } catch (err) {
      console.warn('p2p signalling failed', err);
      this.close();
    }
  }

  _setup(dc) {
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.onopen = () => {
      this.open = true;
      clearTimeout(this._giveUp);
      // Tell the new peer everything we already hold.
      const keys = this.hub.provider.keys();
      for (let i = 0; i < keys.length; i += 2000) this.sendJSON({ t: 'have', keys: keys.slice(i, i + 2000) });
      this.hub._emit();
    };
    dc.onclose = () => this.close();
    dc.onmessage = (e) => (typeof e.data === 'string' ? this._onJSON(JSON.parse(e.data)) : this._onBinary(e.data));
  }

  sendJSON(msg) {
    if (this.dc?.readyState === 'open') this.dc.send(JSON.stringify(msg));
  }

  _onJSON(msg) {
    if (msg.t === 'have' && Array.isArray(msg.keys)) {
      for (const k of msg.keys.slice(0, 5000)) if (typeof k === 'string' && k.length < 80) this.has.add(k);
    } else if (msg.t === 'want' && typeof msg.k === 'string') {
      const buf = this.hub.provider.get(msg.k);
      if (!buf) return this.sendJSON({ t: 'none', id: msg.id });
      this._sendTile(msg.id >>> 0, buf);
      this.hub.stats.served++;
      this.hub.stats.bytesServed += buf.byteLength;
      this.hub._emit();
    } else if (msg.t === 'none') {
      this._finish(msg.id, null);
    }
  }

  _sendTile(reqId, buf) {
    const bytes = new Uint8Array(buf);
    const total = Math.max(1, Math.ceil(bytes.length / CHUNK));
    for (let i = 0; i < total; i++) {
      const part = bytes.subarray(i * CHUNK, (i + 1) * CHUNK);
      const frame = new Uint8Array(8 + part.length);
      const dv = new DataView(frame.buffer);
      dv.setUint32(0, reqId, true);
      dv.setUint16(4, i, true);
      dv.setUint16(6, total, true);
      frame.set(part, 8);
      this.dc.send(frame);
    }
  }

  _onBinary(data) {
    const dv = new DataView(data);
    const reqId = dv.getUint32(0, true);
    const idx = dv.getUint16(4, true);
    const total = dv.getUint16(6, true);
    const w = this.waiting.get(reqId);
    if (!w || total > 64 || idx >= total) return;
    w.chunks[idx] = new Uint8Array(data, 8);
    w.got++;
    if (w.got === total) {
      const len = w.chunks.reduce((s, c) => s + (c ? c.length : 0), 0);
      const out = new Uint8Array(len);
      let o = 0;
      for (const c of w.chunks) {
        out.set(c, o);
        o += c.length;
      }
      this._finish(reqId, out.buffer);
    }
  }

  request(tileId) {
    if (!this.open) return Promise.resolve(null);
    const id = this.hub.nextReq++;
    this.inflight++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => this._finish(id, null), REQUEST_TIMEOUT_MS);
      this.waiting.set(id, { resolve, chunks: [], got: 0, timer, tileId });
      this.sendJSON({ t: 'want', id, k: tileId });
    });
  }

  _finish(id, buf) {
    const w = this.waiting.get(id);
    if (!w) return;
    clearTimeout(w.timer);
    this.waiting.delete(id);
    this.inflight--;
    if (!buf) this.has.delete(w.tileId);
    w.resolve(buf);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    clearTimeout(this._giveUp);
    for (const id of [...this.waiting.keys()]) this._finish(id, null);
    try {
      this.pc.close();
    } catch {}
    this.onclose?.();
  }
}
