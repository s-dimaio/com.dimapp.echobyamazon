'use strict';

const Homey = require('homey');
const { Readable } = require('stream');
const { AlexaError } = require('../../lib/EchoConnect');

// Device capabilities configuration
const DEVICE_CAPABILITIES = [
  "speaker_album",
  "speaker_artist",
  "speaker_next",
  "speaker_playing",
  "speaker_prev",
  "speaker_repeat",
  "volume_set",
  "speaker_shuffle",
  "speaker_track",
  "echo_volume",
  "echo_groups"
];

// Error codes constants
const ERROR_CODES = {
  TIMEOUT: 'ERROR_TIMEOUT',
  INIT: 'ERROR_INIT',
  PUSH: 'ERROR_PUSH',
  AUTHENTICATION: 'ERROR_AUTHENTICATION',
  VOLUME: 'ERROR_VOLUME',
  PLAYBACK: 'ERROR_PLAYBACK',
  NOT_SUPPORTED: 'ERROR_NOT_SUPPORTED'
};

// Default timeout values
const TIMEOUTS = {
  EVENT_WAIT: 5000,
  VOLUME_CHANGE: 5000,
  PLAYBACK_CHANGE: 5000
};

class EchoDevice extends Homey.Device {

  /**
   * Check and add missing capabilities
   * @private
   */
  async _checkCapabilities() {
    const promises = DEVICE_CAPABILITIES.map(capability => {
      if (!this.hasCapability(capability)) {
        return this.addCapability(capability).catch(this.error);
      }
      return Promise.resolve();
    });

    await Promise.all(promises);
  }

  /**
   * Check if this specific device is online and update its availability status
   * @private
   */
  async _checkStatus() {
    try {
      const deviceId = this.getData().id;
      const isOnline = await this.homey.app.echoConnect.isOnLine(deviceId);

      if (isOnline) {
        this.log(`[checkStatus] Device ${this.getName()} is online.`);
        await this.setAvailable().catch(this.error);

        const onlineStateTrigger = this.homey.flow.getDeviceTriggerCard('state-online');
        await onlineStateTrigger.trigger(this);
      } else {
        this.error(`[checkStatus] Device ${this.getName()} is offline.`);
        await this.setUnavailable(this.homey.__("error.offline")).catch(this.error);

        const offlineStateTrigger = this.homey.flow.getDeviceTriggerCard('state-offline');
        await offlineStateTrigger.trigger(this);
      }

      await this.setStoreValue('lastIsOnline', isOnline).catch(this.error);
    } catch (err) {
      this.error(`[connectionStateChanged] Error while checking device status:`, err);
    }
  }

  /**
   * Wait for a specific event with timeout
   * @param {string} event - Event name to wait for
   * @param {number} timeout - Timeout in milliseconds
   * @param {string} errorMessage - Custom error message
   * @returns {Promise} Promise that resolves when event occurs or rejects on timeout
   * @private
   */
  _waitForEvent(event, timeout = TIMEOUTS.EVENT_WAIT, errorMessage) {
    return new Promise((resolve, reject) => {
      const eventHandler = () => {
        this.homey.clearTimeout(timeoutId);
        resolve();
      };

      this.homey.app.echoConnect.once(event, eventHandler);

      const timeoutId = this.homey.setTimeout(() => {
        this.homey.app.echoConnect.removeListener(event, eventHandler);
        reject(new AlexaError(ERROR_CODES.TIMEOUT, errorMessage || `Timeout waiting for event: ${event}`));
      }, timeout);
    });
  }

  /**
   * Handle capability listener errors in a centralized way
   * @param {Error} error - The error that occurred
   * @param {string} capability - The capability that failed
   * @private
   */
  async _handleCapabilityError(error, capability) {
    switch (error?.code) {
      case ERROR_CODES.TIMEOUT:
        this.error(`Timeout error with ${capability}: ${error?.message}`);
        return this._handleTimeoutError(capability);

      case ERROR_CODES.INIT:
      case ERROR_CODES.PUSH:
      case ERROR_CODES.AUTHENTICATION:
        this.error(`Authentication error: ${error?.message}`);
        return this.setUnavailable(this.homey.__("error.authenticationIssues")).catch(this.error);

      case ERROR_CODES.NOT_SUPPORTED:
        this.error(`Error during ${capability}: ${error?.message}`);
        if (capability === 'speaker_repeat') {
          this.setCapabilityValue('speaker_repeat', 'none').catch(this.error);
        }
        throw new Error(this.homey.__("error.playback.notSupported"));

      case ERROR_CODES.VOLUME:
        this.error(`Error in setting volume device: ${error?.message}`);
        throw new Error(this.homey.__("error.volume.generic"));

      case ERROR_CODES.PLAYBACK:
        this.error(`Error during ${capability}: ${error?.message}`);
        if (capability === 'speaker_repeat') {
          this.setCapabilityValue('speaker_repeat', 'none').catch(this.error);
        }
        throw new Error(this.homey.__("error.playback.generic"));

      default:
        this.error(`Error in ${capability} capability:`, error);
        if (capability === 'speaker_repeat') {
          this.setCapabilityValue('speaker_repeat', 'none').catch(this.error);
        }
        throw new Error(this.homey.__("error.generic"));
    }
  }

  /**
   * Handle timeout-specific errors for different capabilities
   * @param {string} capability - The capability that timed out
   * @private
   */
  _handleTimeoutError(capability) {
    switch (capability) {
      case 'volume_set':
        throw new Error(this.homey.__("error.volume.timeout"));

      case 'speaker_playing':
        // Reset player state on timeout
        this._resetPlayerState();
        throw new Error(this.homey.__("error.playback.timeout"));

      case 'speaker_repeat':
        this.setCapabilityValue('speaker_repeat', 'none').catch(this.error);
        throw new Error(this.homey.__("error.playback.timeout"));

      default:
        throw new Error(this.homey.__("error.playback.timeout"));
    }
  }

  /**
   * Reset player state to default values
   * @private
   */
  async _resetPlayerState() {
    try {
      this.setStoreValue('mediaId', null);

      if (this.albumArt) {
        this.albumArt.setUrl(null);
        await this.albumArt.update();
        await this.setAlbumArtImage(this.albumArt);
      }

      await Promise.all([
        this.setCapabilityValue('speaker_artist', null).catch(this.error),
        this.setCapabilityValue('speaker_album', null).catch(this.error),
        this.setCapabilityValue('speaker_track', null).catch(this.error),
        this.setCapabilityValue('speaker_playing', false).catch(this.error)
      ]);
    } catch (error) {
      this.error('Error resetting player state:', error);
    }
  }

  /**
   * Common handler for playback-related capabilities
   * @param {string} action - The playback action (play, pause, next, previous, etc.)
   * @param {*} value - The value for the action (if applicable)
   * @private
   */
  async _handlePlaybackCapability(action, value = null) {
    const cookieData = this.homey.settings.get('cookie');
    const amazonPage = this.homey.settings.get('amazonPage');

    try {
      const isConnected = await this.homey.app.echoConnect.checkAuthenticationAndPush(cookieData, amazonPage);

      if (!isConnected) {
        await this.setUnavailable(this.homey.__("error.authenticationIssues")).catch(this.error);
        return;
      }

      // Get device or group ID
      const id = this.getStoreValue('groupId') || this.getData().id;

      // Execute the playback command
      switch (action) {
        case 'play':
        case 'pause':
          await this.homey.app.echoConnect.changePlayback(id, action);
          break;

        case 'next':
        case 'previous':
          await this.homey.app.echoConnect.changePlayback(id, action);
          break;

        case 'shuffle':
          await this.homey.app.echoConnect.changePlayback(id, 'shuffle', value);
          break;

        case 'repeat':
          await this.homey.app.echoConnect.changePlayback(id, 'repeat', value !== 'none');
          break;
      }

    } catch (error) {
      await this._handleCapabilityError(error, `speaker_${action}`);
    }
  }

  /**
   * Update player information from playerInfo object
   * @param {Object} playerInfo - Player information object
   * @private
   */
  async _updatePlayerInfo(playerInfo) {
    try {
      this.setStoreValue('mediaId', playerInfo.mediaId);

      const artworkUrl = playerInfo?.mainArt?.url || null;
      this.log('Device - updating album art:', artworkUrl);

      if (this.albumArt) {
        this.albumArt.setUrl(artworkUrl);
        await this.albumArt.update();
        await this.setAlbumArtImage(this.albumArt);
      }

      // Update all player-related capabilities
      await Promise.all([
        this.setCapabilityValue('speaker_artist', playerInfo?.infoText?.subText1 || '').catch(this.error),
        this.setCapabilityValue('speaker_album', playerInfo?.infoText?.subText2 || '').catch(this.error),
        this.setCapabilityValue('speaker_track', playerInfo?.infoText?.title || '').catch(this.error),
        this.setCapabilityValue('speaker_playing', playerInfo?.state === 'PLAYING').catch(this.error)
      ]);

      // Check if device is in a group
      const echoGroups = this._checkIfInGroup(playerInfo);
      this.setCapabilityValue('echo_groups', echoGroups).catch(this.error);

    } catch (error) {
      this.error('Error updating player info:', error);
    }
  }

  /**
   * Check if device is part of a group
   * @param {Object} playerInfo - Player information object
   * @returns {boolean} True if device is in a group
   * @private
   */
  _checkIfInGroup(playerInfo) {
    if (playerInfo?.lemurVolume?.memberVolume && typeof playerInfo.lemurVolume.memberVolume === 'object') {
      const groupMembers = Object.keys(playerInfo.lemurVolume.memberVolume);
      return groupMembers.includes(this.getData().id);
    }
    return false;
  }

  /**
   * Update player details (common code for group and single device scenarios)
   * @param {string} mediaId - Media ID
   * @param {Object} track - Track information object
   * @private
   */
  async _updatePlayerDetails(mediaId, track) {
    if (mediaId !== this.getStoreValue('mediaId')) {
      try {
        this.setStoreValue('mediaId', mediaId);

        this.log('Device - playerChanged - loading art album ' + track.artwork + ' in ' + this.getData().id);
        this.albumArt.setUrl(track.artwork);
        await this.albumArt.update();
        await this.setAlbumArtImage(this.albumArt);

        this.setCapabilityValue('speaker_artist', track.artist).catch(this.error);
        this.setCapabilityValue('speaker_album', track.album).catch(this.error);
        this.setCapabilityValue('speaker_track', track.title).catch(this.error);
      } catch (error) {
        this.error('Error updating player details:', error);
      }
    }
  }



  /**
   * Register Alexa event listeners and track them for lifecycle cleanup.
   *
   * @private
   * @method _registerAlexaListener
   * @returns {void}
   * @example
   * this._registerAlexaListener();
   */
  _registerAlexaListener() {
    this._alexaListeners = [];
    const registerEchoListener = (event, handler) => {
      this._alexaListeners.push({ event, handler });
      this.homey.app.echoConnect.on(event, handler);
    };

    // Add listener for the Alexa event 'queueChanged' that manage queue changes (shuffle and loop mode)
    registerEchoListener('queueChanged', async (queueDetail) => {
      this.log('Device - queueChanged:', queueDetail.deviceSerialNumber);

      if (this.getData().id === queueDetail.deviceSerialNumber) {
        this.log(`queueChanged called - id: ${queueDetail.deviceSerialNumber} - shuffle: ${queueDetail.playBackOrder} - repeat: ${queueDetail.loopMode}`);

        // Update the shuffle capabilities - value: true/false
        this.setCapabilityValue('speaker_shuffle', (queueDetail.playBackOrder === 'SHUFFLE_ALL')).catch(this.error);

        // Update the repeat capabilities - value: 'track'/'playlist'/'none' - 'playlist' is not supported by Echo devices
        this.setCapabilityValue('speaker_repeat', (queueDetail.loopMode === 'LOOP_QUEUE' ? 'track' : 'none')).catch(this.error);
      }
    });

    // Add listener for the Alexa event 'playerChanged' that manage player changes
    registerEchoListener('playerChanged', async (playerDetail) => {
      this.log('Device - playerChanged:', playerDetail.serial);

      if (playerDetail.isPlayingInGroup) {
        this.log('Device - playerChanged - playing in group');

        const groupMembers = Object.keys(playerDetail.groupMember);
        groupMembers.forEach(async member => {
          if (this.getData().id === member) {
            // Update player details if media has changed
            if (playerDetail.mediaId !== this.getStoreValue('mediaId')) {
              const track = {
                artwork: playerDetail.track.artwork,
                artist: playerDetail.track.artist,
                album: playerDetail.track.album,
                title: playerDetail.track.title
              };
              await this._updatePlayerDetails(playerDetail.mediaId, track);
            }

            this.log(`Device - playerChanged - id: ${playerDetail.serial} - playing: ${playerDetail.state}`);
            this.setStoreValue('groupId', playerDetail.serial);
            this.setCapabilityValue('speaker_playing', playerDetail.state).catch(this.error);
            this.setCapabilityValue('echo_groups', true).catch(this.error);
          }
        });
      } else {
        if (this.getData().id === playerDetail.serial) {
          this.log('Device - playerChanged - playing in single device');

          // Update player details if media has changed
          if (playerDetail.mediaId !== this.getStoreValue('mediaId')) {
            const track = {
              artwork: playerDetail.track.artwork,
              artist: playerDetail.track.artist,
              album: playerDetail.track.album,
              title: playerDetail.track.title
            };
            await this._updatePlayerDetails(playerDetail.mediaId, track);
          }

          this.log(`Device - playerChanged - id: ${playerDetail.serial} - playing: ${playerDetail.state}`);
          this.setStoreValue('groupId', null);
          this.setCapabilityValue('speaker_playing', playerDetail.state).catch(this.error);
          this.setCapabilityValue('echo_groups', false).catch(this.error);
        }
      }
    });

    // Add listener for the Alexa event 'volumeChanged' that manage volume changes
    registerEchoListener('volumeChanged', (serial, newVolume) => {
      if (this.getData().id === serial) {
        this.log(`volumeChanged called - id: ${serial} - volume: ${newVolume}`);

        // Set the volume of the slider
        this.setCapabilityValue('volume_set', (newVolume / 100)).catch(this.error);

        // Set the volume of the sensor
        this.setCapabilityValue('echo_volume', newVolume).catch(this.error);
      }
    });

    registerEchoListener('pushConnected', async () => {
      this.log('Device - pushConnected event received');
      await this._initEchoDevices(this.getData().id);
      if (!this._liveViewVideo) {
        await this._initLiveView(this.getData().id);
      }
    });
  }

  /**
   * Register Homey capability listeners
   * @private
   */
  _registerHomeyListener() {
    this.registerCapabilityListener("volume_set", async (value) => {
      this.log('Device - registerHomeyListener - volume_set:', value * 100);

      const cookieData = this.homey.settings.get('cookie');
      const amazonPage = this.homey.settings.get('amazonPage');

      try {
        const isConnected = await this.homey.app.echoConnect.checkAuthenticationAndPush(cookieData, amazonPage);
        if (isConnected) {
          // Set the volume of the echo
          await this.homey.app.echoConnect.setVolumeDevice(this.getData().id, (value * 100));

          // Set the volume of the sensor
          this.setCapabilityValue('echo_volume', value * 100).catch(this.error);
        } else {
          await this.setUnavailable(this.homey.__("error.authenticationIssues")).catch(this.error);
        }
      } catch (error) {
        await this._handleCapabilityError(error, 'volume_set');
      }
    });

    this.registerCapabilityListener("speaker_playing", async (value) => {
      this.log('Device - registerHomeyListener - speaker_playing:', value);
      await this._handlePlaybackCapability(value ? 'play' : 'pause');
    });

    this.registerCapabilityListener("speaker_next", async () => {
      this.log('Device - registerHomeyListener - speaker_next');
      await this._handlePlaybackCapability('next');
    });

    this.registerCapabilityListener("speaker_prev", async () => {
      this.log('Device - registerHomeyListener - speaker_prev');
      await this._handlePlaybackCapability('previous');
    });

    this.registerCapabilityListener("speaker_shuffle", async (value) => {
      this.log('Device - registerHomeyListener - speaker_shuffle:', value);
      await this._handlePlaybackCapability('shuffle', value);
    });

    this.registerCapabilityListener("speaker_repeat", async (value) => {
      this.log('Device - registerHomeyListener - speaker_repeat:', value);

      if (value === 'playlist') {
        this.log('Device - registerHomeyListener - speaker_repeat - value: playlist is not supported by Echo devices');
        this.setCapabilityValue('speaker_repeat', 'none').catch(this.error);
        return;
      }

      await this._handlePlaybackCapability('repeat', value);
    });
  }

  /**
   * Initialize Echo device state and capabilities.
   * This is a private method.
   * 
   * @param {string} id - The unique identifier of the Echo device (mandatory).
   * @returns {Promise<void>} Resolves when initialization is complete.
   * @private
   * 
   * @example
   * await this._initEchoDevices('G090XG09948232KQ');
   */
  async _initEchoDevices(id) {
    const now = Date.now();
    if (this._lastInitTime && (now - this._lastInitTime < 5000)) {
      this.log(`[initEchoDevices] Skipping duplicate initialization (last was ${(now - this._lastInitTime) / 1000}s ago)`);
      return;
    }
    this._lastInitTime = now;

    try {
      // Get initial volume
      const volume = await this.homey.app.echoConnect.getVolumeDevice(id);
      this.log(`Device - initEchoDevices - getVolumeDevice - id: ${id} - volume: ${volume}`);

      // Set the volume of the slider
      this.setCapabilityValue('volume_set', (volume / 100)).catch(this.error);

      // Set the volume of the sensor
      this.setCapabilityValue('echo_volume', volume).catch(this.error);
    } catch (error) {
      this.error('Error getting volume:', error.message);
    }

    try {
      // Get initial player info
      const playerInfo = await this.homey.app.echoConnect.getPlayerInfo(id);

      if (playerInfo && typeof playerInfo === 'object' && playerInfo.mediaId) {
        this.log(`Device - initEchoDevices - getPlayerInfo - id: ${id} - playerInfo: ${JSON.stringify(playerInfo, null, 2)}`);
        await this._updatePlayerInfo(playerInfo);
      } else {
        this.log(`Device - initEchoDevices - getPlayerInfo - id: ${id} - NO playerInfo`);
        await this._resetPlayerState();
        this.setCapabilityValue('echo_groups', false).catch(this.error);
      }
    } catch (error) {
      this.error('Error getting player info:', error.message);
    }

    await this._initLiveView(id);
  }

  /**
   * Maps a Live View negotiation error into a localized user-facing message.
   *
   * @private
   * @method _getLiveViewErrorMessage
   * @param {Error} error - Thrown AlexaError or generic error instance (mandatory).
   * @returns {string} Localized error text suitable for Homey video player UI.
   * @example
   * const msg = this._getLiveViewErrorMessage(err);
   */
  _getLiveViewErrorMessage(error) {
    switch (error && error.code) {
      case 'LIVEVIEW_NOT_SUPPORTED':
        return this.homey.__('error.liveView.notSupported');
      case 'LIVEVIEW_DISABLED_SETTINGS':
        return this.homey.__('error.liveView.disabledBySettings');
      case 'LIVEVIEW_HOME_MONITORING_DISABLED':
        return this.homey.__('error.liveView.homeMonitoringDisabled');
      case 'LIVEVIEW_PRIVACY_SHUTTER_CLOSED':
        return this.homey.__('error.liveView.privacyShutterClosed');
      case 'LIVEVIEW_CAMERA_BUSY':
        return this.homey.__('error.liveView.cameraBusy');
      case 'LIVEVIEW_CAMERA_UNAVAILABLE':
        return this.homey.__('error.liveView.cameraUnavailable');
      case 'LIVEVIEW_SNAPSHOT_TIMEOUT':
        return this.homey.__('error.liveView.snapshotTimeout');
      case 'LIVEVIEW_SNAPSHOT_FAILED':
        return this.homey.__('error.liveView.snapshotFailed');
      default:
        return this.homey.__('error.liveView.startFailed');
    }
  }

  /**
   * Public wrapper returning the localized error message for a Live View or snapshot error.
   *
   * @public
   * @method getLiveViewErrorMessage
   * @param {Error} error - Live View or snapshot error object (mandatory).
   * @returns {string} Localized user-facing error description.
   * @example
   * const msg = device.getLiveViewErrorMessage(err);
   */
  getLiveViewErrorMessage(error) {
    return this._getLiveViewErrorMessage(error);
  }

  /**
   * Ensures Alexa session credentials are active before performing Live View or snapshot signaling.
   *
   * @private
   * @async
   * @method _ensureLiveViewAuthenticated
   * @returns {Promise<void>} Resolves once authentication is confirmed.
   * @throws {Error} Localized authentication error when session cannot be restored.
   */
  async _ensureLiveViewAuthenticated() {
    const alreadyAuth = await this.homey.app.echoConnect.isAuthenticated();
    if (alreadyAuth) {
      return;
    }
    const cookieData = this.homey.settings.get('cookie');
    const amazonPage = this.homey.settings.get('amazonPage');
    const isConnected = await this.homey.app.echoConnect.checkAuthenticationAndPush(cookieData, amazonPage);
    if (!isConnected) {
      throw new AlexaError(ERROR_CODES.AUTHENTICATION, this.homey.__('error.authenticationIssues'));
    }
  }

  /**
   * Captures a single JPEG snapshot from this Echo Show device and updates a reusable
   * in-memory Homey.Image instance without registering any static device camera image.
   *
   * @public
   * @async
   * @method captureCameraSnapshot
   * @returns {Promise<import('homey').Image>} Updated Homey.Image token ready for Flow actions.
   * @throws {Error} Localized error when unsupported, disabled, offline, busy, covered, or timed out.
   * @example
   * const image = await device.captureCameraSnapshot();
   * return { snapshot: image };
   */
  async captureCameraSnapshot() {
    if (this._snapshotInProgressPromise) {
      return this._snapshotInProgressPromise;
    }

    const id = this.getData().id;
    this._snapshotInProgressPromise = (async () => {
      await this._ensureLiveViewAuthenticated();

      let echoDevice = null;
      try {
        echoDevice = await this.homey.app.echoConnect.findDevice(id);
      } catch (_findErr) {
        echoDevice = null;
      }
      if (echoDevice && !this.homey.app.echoConnect.supportsLiveView(echoDevice)) {
        throw new Error(this.homey.__('error.liveView.notSupported'));
      }

      if (this.getSetting('enableLiveView') === false) {
        throw new Error(this.homey.__('error.liveView.disabledBySettings'));
      }

      let captureResult;
      try {
        captureResult = await this.homey.app.echoConnect.captureLiveViewSnapshot(id);
      } catch (err) {
        this.error(`[EchoDevice:captureCameraSnapshot] Snapshot failed for ${this.getName()}:`, err.message);
        throw new Error(this._getLiveViewErrorMessage(err));
      }

      this._lastSnapshotBuffer = captureResult.buffer;

      if (!this._snapshotImage) {
        const snapshotImage = await this.homey.images.createImage();
        snapshotImage.setStream((writableStream) => {
          const snapshotBuffer = this._lastSnapshotBuffer;
          if (!Buffer.isBuffer(snapshotBuffer) || snapshotBuffer.length === 0) {
            throw new Error('Snapshot buffer is unavailable');
          }
          const readable = new Readable({ read() {} });
          readable.push(snapshotBuffer);
          readable.push(null);
          return readable.pipe(writableStream);
        });
        this._snapshotImage = snapshotImage;
      }

      await this._snapshotImage.update();
      this.log(
        `[EchoDevice:captureCameraSnapshot] Snapshot ready for ${this.getName()} (${id}): ` +
        `${captureResult.width}x${captureResult.height}, ${captureResult.buffer.length} bytes, ${captureResult.durationMs}ms`
      );
      return this._snapshotImage;
    })();

    try {
      return await this._snapshotInProgressPromise;
    } finally {
      this._snapshotInProgressPromise = null;
    }
  }

  /**
   * Registers the native WebRTC camera video stream (video only, no snapshot image) on LIVE_VIEW capable Echo Show devices.
   *
   * @private
   * @method _initLiveView
   * @param {string} id - Echo device serial number (mandatory).
   * @returns {Promise<void>} Resolves once Live View registration or skip completes.
   * @example
   * await this._initLiveView('G090XXXXXXXX0001');
   */
  async _initLiveView(id) {
    if (this._initLiveViewPromise) {
      return this._initLiveViewPromise;
    }

    this._initLiveViewPromise = (async () => {
      try {
        if (this.getSetting('enableLiveView') === false) {
          await this._unregisterLiveView();
          return;
        }

        const device = await this.homey.app.echoConnect.findDevice(id);
        const supportsCamera = this.homey.app.echoConnect.supportsLiveView(device);
        if (supportsCamera) {
          if (!this.hasCapability('echo_camera')) {
            await this.addCapability('echo_camera').catch(this.error);
          }
          await this.setCapabilityValue('echo_camera', true).catch(this.error);
        } else {
          if (this.hasCapability('echo_camera')) {
            await this.removeCapability('echo_camera').catch(this.error);
          }
          await this._unregisterLiveView();
          return;
        }

        if (this._liveViewVideo) {
          return;
        }

        const video = await this.homey.videos.createVideoWebRTC({ dataChannel: true });

        video.registerOfferListener(async (offerSdp) => {
          if (this.getSetting('enableLiveView') === false) {
            throw new Error(this.homey.__('error.liveView.disabledBySettings'));
          }

          await this._ensureLiveViewAuthenticated();

          try {
            const result = await this.homey.app.echoConnect.startLiveView(id, offerSdp);
            this._activeLiveViewStreamId = result.sessionId;
            this.log(`[EchoDevice:_initLiveView] Offer accepted for ${this.getName()} (${id})`);
            return {
              answerSdp: result.answerSdp,
              streamId: result.sessionId
            };
          } catch (err) {
            this.error(`[EchoDevice:_initLiveView] Failed handling offer for ${this.getName()}:`, err.message);
            throw new Error(this._getLiveViewErrorMessage(err));
          }
        });

        video.registerKeepAliveListener(async (streamId) => {
          const activeId = streamId || this._activeLiveViewStreamId;
          this.log(`[EchoDevice:liveViewKeepAlive] Keep-alive received for ${this.getName()} (${id})`);
          this.homey.app.echoConnect.keepLiveViewAlive(activeId);
        });

        this._liveViewVideo = video;
        await this.setCameraVideo('live_view', this.homey.__('device.liveView.title'), video);
        this.log(`[EchoDevice:_initLiveView] Camera video stream registered for ${this.getName()} (${id})`);
      } catch (error) {
        this.error(`[EchoDevice:_initLiveView] Error initializing Live View for ${this.getName()}:`, error.message || error);
      } finally {
        this._initLiveViewPromise = null;
      }
    })();

    return this._initLiveViewPromise;
  }

  /**
   * Stops any active Live View stream and unregisters the WebRTC video instance from this device.
   *
   * @private
   * @method _unregisterLiveView
   * @returns {Promise<void>} Resolves once Live View cleanup completes.
   * @example
   * await this._unregisterLiveView();
   */
  async _unregisterLiveView() {
    const activeTarget = this._activeLiveViewStreamId || this.getData().id;
    this._activeLiveViewStreamId = null;

    if (activeTarget && this.homey.app && this.homey.app.echoConnect) {
      try {
        await this.homey.app.echoConnect.stopLiveView(activeTarget);
      } catch (error) {
        this.error('[EchoDevice:_unregisterLiveView] Error stopping active Live View stream:', error.message);
      }
    }

    if (this._liveViewVideo) {
      const video = this._liveViewVideo;
      this._liveViewVideo = null;
      try {
        await video.unregister();
      } catch (error) {
        this.error('[EchoDevice:_unregisterLiveView] Error unregistering VideoWebRTC:', error.message);
      }
    }
  }

  /**
   * Unregisters the reusable snapshot Homey.Image instance and releases its in-memory JPEG buffer.
   *
   * @private
   * @async
   * @method _unregisterSnapshotImage
   * @returns {Promise<void>} Resolves once image resources are freed.
   * @example
   * await this._unregisterSnapshotImage();
   */
  async _unregisterSnapshotImage() {
    this._lastSnapshotBuffer = null;
    if (this._snapshotImage) {
      const img = this._snapshotImage;
      this._snapshotImage = null;
      try {
        await img.unregister();
      } catch (error) {
        this.error('[EchoDevice:_unregisterSnapshotImage] Error unregistering snapshot image:', error.message);
      }
    }
  }

  /**
   * Removes EchoConnect listeners registered by this device instance.
   *
   * @private
   * @method _removeAlexaListeners
   * @returns {void}
   * @example
   * this._removeAlexaListeners();
   */
  _removeAlexaListeners() {
    if (!Array.isArray(this._alexaListeners) || !this.homey.app || !this.homey.app.echoConnect) {
      this._alexaListeners = [];
      return;
    }
    for (const { event, handler } of this._alexaListeners) {
      this.homey.app.echoConnect.removeListener(event, handler);
    }
    this._alexaListeners = [];
  }

  /**
   * Device initialization
   */
  async onInit() {
    this.log('[onInit] ' + this.getName() + ' (' + this.getData().id + ') has been initialized - isPushConnected: ' + this.homey.app.echoConnect.isPushConnected());

    this.log('[onInit] disableAllDevices:', this.homey.app.disableAllDevices);

    // Check if all capabilities are present
    await this._checkCapabilities();

    try {
      // Initialize Live View tracking fields and websocket control variables
      this._liveViewVideo = null;
      this._initLiveViewPromise = null;
      this._activeLiveViewStreamId = null;
      this._snapshotImage = null;
      this._lastSnapshotBuffer = null;
      this._snapshotInProgressPromise = null;
      this.wsVolumeChanged = true;
      this.wsQueueChanged = true;

      // Initialize one Album art for every device 
      this.albumArt = await this.homey.images.createImage();
      await this.setAlbumArtImage(this.albumArt);

      // Register Alexa listener
      this._registerAlexaListener();

      // Register Homey listener
      this._registerHomeyListener();

      if (!this.homey.app.disableAllDevices) {
        // Check if the device is online
        await this._checkStatus();

        // Init echo devices
        await this._initEchoDevices(this.getData().id);
      } else {
        this.setUnavailable(this.homey.__("error.authenticationIssues")).catch(this.error);
      }
    } catch (error) {
      this.error('Error during initialization:', error);
    }
  }

  /**
   * Device uninitialization
   */
  async onUninit() {
    this.log('Device - onUninit has been called');
    this._removeAlexaListeners();
    await this._unregisterLiveView();
    await this._unregisterSnapshotImage();
  }

  /**
   * Called when device is added
   */
  async onAdded() {
    this.log('MyDevice has been added');
  }

  /**
   * Handle settings changes
   * @param {Object} options - Settings change options
   */
  async onSettings({ oldSettings, newSettings, changedKeys }) {
    this.log('MyDevice settings were changed');

    if (Array.isArray(changedKeys) && changedKeys.includes('enableLiveView')) {
      if (newSettings && newSettings.enableLiveView === false) {
        await this._unregisterLiveView();
      } else {
        await this._initLiveView(this.getData().id);
      }
    }
  }

  /**
   * Handle device rename
   * @param {string} name - New device name
   */
  async onRenamed(name) {
    this.log('MyDevice was renamed');
  }

  /**
   * Called when device is deleted
   */
  async onDeleted() {
    this.log('MyDevice has been deleted');

    this._removeAlexaListeners();
    await this._unregisterLiveView();
    await this._unregisterSnapshotImage();

    if (this.albumArt) {
      await this.albumArt.unregister();
    }
  }

}

module.exports = EchoDevice;
