'use strict';

/**
 * Unit tests for EchoSnapshotCapture (RFC 6184 H.264 RTP depacketization,
 * YUV420p -> RGBA + luminance calculation, JPEG encoding, and session cleanup).
 */

const assert = require('assert');
const { EchoSnapshotCapture } = require('../lib/EchoSnapshotCapture');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}\n`, err);
  }
}

(async () => {
  console.log('Running EchoSnapshotCapture unit tests...');
  const capture = new EchoSnapshotCapture({ log: () => {}, error: () => {} });

  await runTest('depacketizeH264RtpPayload handles Single NAL, STAP-A, and FU-A packets', async () => {
    const state = capture.createDepacketizerState();

    // 1. Single NAL unit (SPS type 7)
    const sps = Buffer.from([0x67, 0x42, 0xe0, 0x1f]);
    const single = capture.depacketizeH264RtpPayload(sps, 10, state);
    assert.strictEqual(single.length, 1);
    assert.deepStrictEqual(single[0], sps);

    // 2. STAP-A aggregation (type 24) containing SPS + PPS
    const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
    const stapPayload = Buffer.concat([
      Buffer.from([0x78]), // NAL type 24 (F=0, NRI=3, Type=24)
      Buffer.from([0x00, sps.length]),
      sps,
      Buffer.from([0x00, pps.length]),
      pps
    ]);
    const stapResult = capture.depacketizeH264RtpPayload(stapPayload, 11, state);
    assert.strictEqual(stapResult.length, 2);
    assert.deepStrictEqual(stapResult[0], sps);
    assert.deepStrictEqual(stapResult[1], pps);

    // 3. FU-A fragmentation (type 28) across 3 packets including 16-bit seq wrap
    // Start packet: FU indicator 0x7C (NRI=3, type=28), FU header 0x85 (S=1, E=0, type=5 IDR)
    const fu1 = Buffer.from([0x7c, 0x85, 0x11, 0x22]);
    // Middle packet: S=0, E=0, type=5
    const fu2 = Buffer.from([0x7c, 0x05, 0x33, 0x44]);
    // End packet: S=0, E=1, type=5
    const fu3 = Buffer.from([0x7c, 0x45, 0x55, 0x66]);

    assert.deepStrictEqual(capture.depacketizeH264RtpPayload(fu1, 65535, state), []);
    assert.deepStrictEqual(capture.depacketizeH264RtpPayload(fu2, 0, state), []);
    const assembled = capture.depacketizeH264RtpPayload(fu3, 1, state);
    assert.strictEqual(assembled.length, 1);
    assert.deepStrictEqual(assembled[0], Buffer.from([0x65, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66]));
  });

  await runTest('depacketizeH264RtpPayload detects RTP sequence gaps inside FU-A and flags packet loss', async () => {
    const state = capture.createDepacketizerState();
    const fuStart = Buffer.from([0x7c, 0x85, 0xaa, 0xbb]);
    const fuOutOfOrder = Buffer.from([0x7c, 0x45, 0xcc, 0xdd]);

    assert.deepStrictEqual(capture.depacketizeH264RtpPayload(fuStart, 100, state), []);
    // Skip seq 101 -> jump to 102
    assert.deepStrictEqual(capture.depacketizeH264RtpPayload(fuOutOfOrder, 102, state), []);
    assert.strictEqual(state.packetLossDetected, true);
    assert.strictEqual(state.fuActive, false);
  });

  await runTest('yuv420ToRgbaAndLuma and encodeRgbaToJpeg produce valid JPEG buffers with accurate luminance', async () => {
    const width = 16;
    const height = 16;
    const lumSize = width * height;
    const uvSize = (width / 2) * (height / 2);
    const yuv = new Uint8Array(lumSize + 2 * uvSize);

    // Mid-gray neutral frame: Y=128, U=128, V=128
    yuv.fill(128);
    const { rgba, avgLuma, minY, maxY } = capture.yuv420ToRgbaAndLuma(yuv, width, height);

    assert.strictEqual(rgba.length, lumSize * 4);
    assert.strictEqual(avgLuma, 128);
    assert.strictEqual(minY, 128);
    assert.strictEqual(maxY, 128);
    // Neutral Y=128 maps cleanly to ~130 gray and alpha=255
    assert.strictEqual(rgba[3], 255);
    assert.ok(rgba[0] >= 125 && rgba[0] <= 135);

    const jpegBuf = capture.encodeRgbaToJpeg(rgba, width, height, 85);
    assert.ok(Buffer.isBuffer(jpegBuf));
    assert.ok(jpegBuf.length > 50);
    // JPEG SOI (FF D8) and EOI (FF D9) markers
    assert.strictEqual(jpegBuf[0], 0xff);
    assert.strictEqual(jpegBuf[1], 0xd8);
    assert.strictEqual(jpegBuf[jpegBuf.length - 2], 0xff);
    assert.strictEqual(jpegBuf[jpegBuf.length - 1], 0xd9);
  });

  await runTest('_mapAvsFailureError separates CAMERA_BUSY from generic camera unavailability', async () => {
    const busyErr = capture._mapAvsFailureError('CAMERA_BUSY', 'Stream already open');
    assert.strictEqual(busyErr.code, 'LIVEVIEW_CAMERA_BUSY');
    assert.strictEqual(busyErr.avsCode, 'CAMERA_BUSY');

    const shutterErr = capture._mapAvsFailureError('ENDPOINT_UNREACHABLE', 'Camera turned off');
    assert.strictEqual(shutterErr.code, 'LIVEVIEW_CAMERA_UNAVAILABLE');
    assert.strictEqual(shutterErr.avsCode, 'ENDPOINT_UNREACHABLE');
  });

  await runTest('werift RTCPeerConnection transceiver onTrack passes MediaStreamTrack object (not array tuple)', async () => {
    const { RTCPeerConnection, useH264, useOPUS } = require('werift');
    const pc1 = new RTCPeerConnection({
      iceServers: [],
      iceUseDefaultStunServer: false,
      bundlePolicy: 'max-bundle',
      codecs: { audio: [useOPUS()], video: [useH264()] }
    });
    const pc2 = new RTCPeerConnection({
      iceServers: [],
      iceUseDefaultStunServer: false,
      bundlePolicy: 'max-bundle',
      codecs: { audio: [useOPUS()], video: [useH264()] }
    });

    pc1.addTransceiver('audio', { direction: 'recvonly' });
    const vTransceiver = pc1.addTransceiver('video', { direction: 'recvonly' });
    pc1.createDataChannel('live-view-data-channel');

    let receivedTrack = null;
    vTransceiver.onTrack.subscribe((track) => {
      receivedTrack = track;
    });

    const offer = await pc1.createOffer();
    await pc1.setLocalDescription(offer);
    await pc2.setRemoteDescription(offer);
    pc2.addTransceiver('audio', { direction: 'sendonly' });
    pc2.addTransceiver('video', { direction: 'sendonly' });
    const answer = await pc2.createAnswer();
    await pc2.setLocalDescription(answer);
    await pc1.setRemoteDescription(answer);

    assert.ok(receivedTrack);
    assert.strictEqual(receivedTrack.kind, 'video');

    await pc1.close();
    await pc2.close();
  });

  console.log(`\ntest-snapshot-unit.js summary: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exit(1);
  }
})();
