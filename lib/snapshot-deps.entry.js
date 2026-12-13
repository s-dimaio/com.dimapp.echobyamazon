'use strict';

/**
 * Bundler entry point for pure-JS / WebAssembly snapshot dependencies
 * (werift, h264decoder, jpeg-js) packaged via esbuild for Homey Pro.
 *
 * @module lib/snapshot-deps.entry
 */

const { RTCPeerConnection, useH264, useOPUS } = require('werift');
const { H264Decoder } = require('h264decoder');
const jpeg = require('jpeg-js');

module.exports = {
  RTCPeerConnection,
  useH264,
  useOPUS,
  H264Decoder,
  jpeg
};
