// Private mode: voice travels through the Nostr relays as encrypted ephemeral
// events, so participants never connect to each other and never see IPs.
// Each event carries about 250 ms of Opus.

const RATE = 48000;
const PACKETS_PER_EVENT = 12;   // 20 ms each, so about 4 events a second
const SILENCE = 0.008;          // RMS below this isn't sent
const HANGOVER = 25;            // frames kept after speech, so word endings survive
const BUFFER = 0.25;            // seconds held back to absorb jitter
const MAX_LAG = 1.5;            // skip ahead if playback falls further behind

export const supported = () => !!(window.AudioEncoder && window.AudioDecoder && window.AudioWorkletNode);

const toBase64 = bytes => btoa(String.fromCharCode(...bytes));
const fromBase64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

export async function startVoice(track, onChunk) {
  const context = new AudioContext({ sampleRate: RATE });
  await context.resume();
  await context.audioWorklet.addModule('/src/features/tap-worklet.js');

  let packets = [], seq = 0, quiet = HANGOVER, timestamp = 0, source = null;
  const flush = () => {
    if (packets.length) onChunk({ seq: seq++, packets });
    packets = [];
  };

  const encoder = new AudioEncoder({
    output(chunk) {
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      packets.push(toBase64(bytes));
      if (packets.length >= PACKETS_PER_EVENT) flush();
    },
    error: console.warn,
  });
  encoder.configure({ codec: 'opus', sampleRate: RATE, numberOfChannels: 1, bitrate: 24000 });

  const tap = new AudioWorkletNode(context, 'tap', { numberOfOutputs: 0 });
  tap.port.onmessage = ({ data: samples }) => {
    let sum = 0;
    for (const s of samples) sum += s * s;
    quiet = Math.sqrt(sum / samples.length) < SILENCE ? quiet + 1 : 0;
    if (quiet > HANGOVER) {
      // Push the tail of the sentence out instead of holding it until the next one.
      if (quiet === HANGOVER + 1) encoder.flush().then(flush).catch(() => {});
      return;
    }
    const frame = new AudioData({ format: 'f32-planar', sampleRate: RATE, numberOfFrames: samples.length, numberOfChannels: 1, timestamp, data: samples });
    timestamp += samples.length / RATE * 1e6;
    encoder.encode(frame);
    frame.close();
  };

  function setTrack(next) {
    source?.disconnect();
    source = next && context.createMediaStreamSource(new MediaStream([next]));
    source?.connect(tap);
  }
  setTrack(track);

  // One decoder per participant. Its audio comes out as a normal MediaStream,
  // so the tile plays it and the recorder picks it up.
  const players = new Map();
  function player(id) {
    let p = players.get(id);
    if (p) return p;
    const out = context.createMediaStreamDestination();
    p = { stream: out.stream, next: 0, seq: -1, timestamp: 0 };
    p.decoder = new AudioDecoder({
      output(data) {
        const buffer = context.createBuffer(1, data.numberOfFrames, data.sampleRate);
        data.copyTo(buffer.getChannelData(0), { planeIndex: 0, format: 'f32-planar' });
        data.close();
        const now = context.currentTime;
        if (p.next < now || p.next > now + MAX_LAG) p.next = now + BUFFER;
        const node = context.createBufferSource();
        node.buffer = buffer;
        node.connect(out);
        node.start(p.next);
        p.next += buffer.duration;
      },
      error: e => { console.warn(e); players.delete(id); },
    });
    p.decoder.configure({ codec: 'opus', sampleRate: RATE, numberOfChannels: 1 });
    players.set(id, p);
    return p;
  }

  return {
    setTrack,
    streamFor: id => player(id).stream,
    play(id, chunk) {
      const p = player(id);
      if (chunk.seq <= p.seq) return; // late or duplicated
      p.seq = chunk.seq;
      for (const packet of chunk.packets) {
        p.decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: p.timestamp, data: fromBase64(packet) }));
        p.timestamp += 20000;
      }
    },
    drop(id) {
      players.get(id)?.decoder.close();
      players.delete(id);
    },
    stop() { context.close(); },
  };
}
