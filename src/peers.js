// Media over iroh. Nostr still does presence and exchanges iroh addresses;
// each pair then shares one iroh connection through an iroh relay.
// The public relay is slow and rate-limited, so video is small and frames are
// only encoded when the previous ones have arrived.
import init, { Node } from './vendor/iroh/iroh_media.js';
import { OFFER_RETRY } from './config.js';
import { me } from './signaling.js';
import { media, audioTrack, videoTrack } from './media.js';

export const peers = new Map();

const RATE = 48000;
const AUDIO = 1, VIDEO = 2;
const CAMERA = { width: 320, fps: 12, bitrate: 120000 };
const SCREEN = { width: 960, fps: 4, bitrate: 250000 };
const SILENCE = 0.008, HANGOVER = 25, BUFFER = 0.15, MAX_LAG = 0.8;

export const supported = () => !!(window.AudioEncoder && window.VideoEncoder && window.AudioWorkletNode);

let node = null, context = null, micSource = null, micTap = null;
let sharing = () => false, onReady = () => {};

const ready = (async () => {
  await init({ module_or_path: new URL('./vendor/iroh/iroh_media_bg.wasm', import.meta.url) });
  return Node.spawn();
})();
ready.catch(console.warn);

export const address = () => node?.addr();

// ---------- sending ----------
function broadcast(packets) {
  const size = packets.reduce((n, p) => n + 2 + p.length, 1);
  const data = new Uint8Array(size);
  data[0] = AUDIO;
  let at = 1;
  for (const p of packets) {
    new DataView(data.buffer).setUint16(at, p.length);
    data.set(p, at + 2);
    at += 2 + p.length;
  }
  for (const { link } of peers.values()) {
    if (!link || link.audioPending > 15) continue; // behind: drop rather than lag
    link.audioPending++;
    link.conn.send(data, false).catch(() => {}).finally(() => link.audioPending--);
  }
}

function startMic(micOn) {
  let packets = [], quiet = HANGOVER, timestamp = 0;
  const flush = () => { if (packets.length) broadcast(packets); packets = []; };
  const encoder = new AudioEncoder({
    output(chunk) {
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      packets.push(bytes);
      if (packets.length >= 4) flush();
    },
    error: console.warn,
  });
  encoder.configure({ codec: 'opus', sampleRate: RATE, numberOfChannels: 1, bitrate: 24000 });
  micTap = new AudioWorkletNode(context, 'tap', { numberOfOutputs: 0 });
  micTap.port.onmessage = ({ data: samples }) => {
    let sum = 0;
    for (const s of samples) sum += s * s;
    quiet = Math.sqrt(sum / samples.length) < SILENCE ? quiet + 1 : 0;
    if (!micOn() || quiet > HANGOVER) {
      if (quiet === HANGOVER + 1) encoder.flush().then(flush).catch(() => {});
      return;
    }
    const frame = new AudioData({ format: 'f32-planar', sampleRate: RATE, numberOfFrames: samples.length, numberOfChannels: 1, timestamp, data: samples });
    timestamp += samples.length / RATE * 1e6;
    encoder.encode(frame);
    frame.close();
  };
}

export function setMic(track) {
  if (!micTap) return;
  micSource?.disconnect();
  micSource = track && context.createMediaStreamSource(new MediaStream([track]));
  micSource?.connect(micTap);
}

// Draws the current camera or screen and encodes it for whoever has room.
const grabber = Object.assign(document.createElement('video'), { muted: true, playsInline: true });
const canvas = document.createElement('canvas');

function videoTick(camOn) {
  const track = videoTrack();
  if (!track || (!sharing() && !camOn())) return;
  if (grabber.srcObject?.getVideoTracks()[0] !== track) {
    grabber.srcObject = new MediaStream([track]);
    grabber.play().catch(() => {});
  }
  if (!grabber.videoWidth) return;
  const profile = sharing() ? SCREEN : CAMERA;
  const width = Math.min(profile.width, grabber.videoWidth) & ~1;
  const height = Math.round(width * grabber.videoHeight / grabber.videoWidth) & ~1;
  const now = performance.now();
  const due = [...peers.values()].map(p => p.link).filter(l => l && l.videoPending < 2 && now - l.videoAt >= 1000 / profile.fps);
  if (!due.length) return;
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(grabber, 0, 0, width, height);
  for (const link of due) {
    const shape = `${width}x${height}:${profile.bitrate}`;
    let key = now - link.keyAt > 5000;
    if (link.shape !== shape) {
      link.encoder.configure({ codec: 'vp8', width, height, bitrate: profile.bitrate, framerate: profile.fps, latencyMode: 'realtime' });
      link.shape = shape;
      key = true;
    }
    if (key) link.keyAt = now;
    link.videoAt = now;
    link.videoPending++;
    const frame = new VideoFrame(canvas, { timestamp: Math.round(now * 1000) });
    link.encoder.encode(frame, { keyFrame: key });
    frame.close();
  }
}

// ---------- receiving ----------
// Decoded media becomes an ordinary MediaStream, so tiles and recording work as before.
function createReceiver() {
  const out = context.createMediaStreamDestination();
  const screen = Object.assign(document.createElement('canvas'), { width: 2, height: 2 });
  const draw = screen.getContext('2d');
  const stream = new MediaStream([...out.stream.getAudioTracks(), ...screen.captureStream().getVideoTracks()]);
  let next = 0, audioTime = 0, videoTime = 0, needKey = true;
  const audio = new AudioDecoder({
    output(data) {
      const buffer = context.createBuffer(1, data.numberOfFrames, data.sampleRate);
      data.copyTo(buffer.getChannelData(0), { planeIndex: 0, format: 'f32-planar' });
      data.close();
      const now = context.currentTime;
      if (next < now || next > now + MAX_LAG) next = now + BUFFER;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(out);
      source.start(next);
      next += buffer.duration;
    },
    error: console.warn,
  });
  audio.configure({ codec: 'opus', sampleRate: RATE, numberOfChannels: 1 });
  const video = new VideoDecoder({
    output(frame) {
      if (screen.width !== frame.displayWidth || screen.height !== frame.displayHeight) {
        screen.width = frame.displayWidth;
        screen.height = frame.displayHeight;
      }
      draw.drawImage(frame, 0, 0);
      frame.close();
    },
    error: console.warn,
  });
  video.configure({ codec: 'vp8', optimizeForLatency: true });
  return {
    stream,
    receive(data) {
      if (data[0] === AUDIO) {
        const view = new DataView(data.buffer, data.byteOffset);
        for (let at = 1; at < data.length;) {
          const length = view.getUint16(at);
          audio.decode(new EncodedAudioChunk({ type: 'key', timestamp: audioTime += 20000, data: data.subarray(at + 2, at + 2 + length) }));
          at += 2 + length;
        }
      } else if (data[0] === VIDEO && (data[1] || !needKey)) {
        needKey = false;
        video.decode(new EncodedVideoChunk({ type: data[1] ? 'key' : 'delta', timestamp: videoTime += 1000, data: data.subarray(2) }));
      }
    },
    close() {
      if (audio.state !== 'closed') audio.close();
      if (video.state !== 'closed') video.close();
    },
  };
}

// ---------- connections ----------
function attach(peer, conn) {
  closeLink(peer);
  const receiver = createReceiver();
  const link = peer.link = { conn, receiver, audioPending: 0, videoPending: 0, videoAt: 0, keyAt: 0, shape: '' };
  link.encoder = new VideoEncoder({
    output(chunk) {
      const data = new Uint8Array(2 + chunk.byteLength);
      data[0] = VIDEO;
      data[1] = chunk.type === 'key' ? 1 : 0;
      chunk.copyTo(data.subarray(2));
      conn.send(data, true).catch(() => {}).finally(() => link.videoPending--);
    },
    error: console.warn,
  });
  peer.stream = receiver.stream;
  onReady(peer);
  (async () => {
    try { for (;;) receiver.receive(await conn.recv()); }
    catch (e) { console.warn('iroh link closed', e); }
    if (peer.link === link) closeLink(peer);
  })();
}

export function closeLink(peer) {
  const link = peer.link;
  if (!link) return;
  peer.link = null;
  link.conn.close();
  link.receiver.close();
  if (link.encoder.state !== 'closed') link.encoder.close();
}

// The peer with the smaller public key dials.
export async function maybeConnect(peer) {
  if (!node || !peer.addr || peer.link || me > peer.id || Date.now() - (peer.dialedAt || 0) < OFFER_RETRY) return;
  peer.dialedAt = Date.now();
  try {
    const conn = await node.connect(peer.addr);
    if (peers.get(peer.id) === peer) attach(peer, conn);
    else conn.close();
  } catch (e) { console.warn('iroh connect failed', e); }
}

// An incoming connection can arrive before the dialer's hello does.
async function acceptLoop() {
  for (;;) {
    let conn;
    try { conn = await node.accept(); }
    catch (e) { console.warn('iroh accept failed', e); await new Promise(r => setTimeout(r, 1000)); continue; }
    const id = conn.remote();
    for (let tries = 0; tries < 20; tries++) {
      const peer = [...peers.values()].find(p => p.addr?.startsWith(id));
      if (peer) { attach(peer, conn); break; }
      if (tries === 19) conn.close();
      else await new Promise(r => setTimeout(r, 500));
    }
  }
}

// Called from the join click, so the audio context is allowed to start.
export async function start({ micOn, camOn, screenOn, connected }) {
  sharing = screenOn;
  onReady = connected;
  context = new AudioContext({ sampleRate: RATE });
  await context.resume();
  await context.audioWorklet.addModule('/src/tap-worklet.js');
  node = await ready;
  startMic(micOn);
  setMic(audioTrack());
  // A worker timer keeps running when the tab is in the background.
  const timer = new Worker(URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 40)'])));
  timer.onmessage = () => videoTick(camOn);
  acceptLoop();
}

export function stop() {
  for (const peer of peers.values()) closeLink(peer);
  context?.close();
}
