// This file uses @s-dimaio/alexa-remote (https://github.com/s-dimaio/alexa-remote),
// forked from Apollon77/alexa-remote under the MIT License.

'use strict';

const Alexa = require('@s-dimaio/alexa-remote');
const EventEmitter = require('events');
const Os = require('os');

// Configurazioni centralizzate
const CONFIG = {
  DEFAULT_ROUTINES_LIMIT: 2000,
  PROXY_PORT: 3000,
  PROXY_LANGUAGE: 'en_EN',
  LIVEVIEW_KEEPALIVE_TIMEOUT_MS: 150000,
  LIVEVIEW_WATCHDOG_INTERVAL_MS: 30000,
  SNAPSHOT_TIMEOUT_MS: 15000,
  SNAPSHOT_JPEG_QUALITY: 85
};

const DEVICE_FAMILIES = {
  ECHO: ["KNIGHT", "ECHO"],
  GROUP: ["WHA"]
};

const COMMAND_TYPES = {
  SPEAK: 'speak',
  WHISPER: 'whisper',
  ANNOUNCE: 'announce'
};


class AlexaError extends Error {
  constructor(code, text, originalError = null) {
    super(text);
    this.name = 'AlexaError';
    this.code = code;
    this.originalError = originalError;
    this.timestamp = new Date().toISOString();

    // Maintain the original error's stack trace if present
    if (originalError && originalError.stack) {
      this.stack = originalError.stack;
    }
  }

  /**
   * Returns a JSON representation of the error
   */
  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      timestamp: this.timestamp,
      originalError: this.originalError?.message || null
    };
  }
}


/**
 * EchoConnect provides a high-level interface for interacting with Amazon Alexa devices
 * using the alexa-remote library. It supports device management, sending commands,
 * controlling playback, managing notifications, handling authentication, and push connections.
 * 
 * EchoConnect emits events for device and connection status changes, and wraps most
 * Alexa operations in Promise-based methods for easy async/await usage.
 * 
 * @class EchoConnect
 * @extends EventEmitter
 * 
 * @param {boolean} [showLog=false] - Enables verbose logging if true.
 * @param {string} [installationId=''] - Unique identifier for this installation.
 * 
 * @fires cookieGenerated - Emitted when authentication cookie is generated or refreshed.
 * @fires pushConnected - Emitted when push connection to Alexa is established.
 * @fires pushDisconnected - Emitted when push connection to Alexa is lost or stopped.
 * @fires volumeChanged - Emitted when device volume changes.
 * @fires playerChanged - Emitted when player state changes.
 * @fires queueChanged - Emitted when media queue changes.
 * @fires deviceActivity - Emitted when a device responds to a voice command.
 * @fires alexaConnected - Emitted when Alexa initialization succeeds.
 * @fires alexaDisconnected - Emitted when Alexa initialization fails.
 * 
 * @example
 * const echoConnect = new EchoConnect(true, 'installation-id');
 * echoConnect.on('alexaConnected', devices => {
 *   console.log('Connected to Alexa, devices:', devices);
 * });
 * await echoConnect.initAlexa({ cookieData: '...', amazonPage: 'amazon.de' });
 */
class EchoConnect extends EventEmitter {
  /**
   * Creates a new EchoConnect instance.
   *
   * @public
   * @constructor
   * @param {LogManager|boolean|null} [logManagerOrShowLog=null] - LogManager instance (or legacy boolean `showLog`) (optional).
   * @param {string} [installationId=''] - Unique identifier for this installation (optional).
   * @param {Object|null} [legacyFileLogger=null] - Deprecated legacy FileLogger fallback (optional).
   * @example
   * const echoConnect = new EchoConnect(logManager, 'installation-id');
   */
  constructor(logManagerOrShowLog = null, installationId = '', legacyFileLogger = null) {
    super();

    this.alexa = new Alexa();
    this.loginUrl = null;
    this.newLogIn = false;

    if (logManagerOrShowLog && typeof logManagerOrShowLog.writeLog === 'function') {
      this.logManager = logManagerOrShowLog;
      this.showLog = false;
      this.fileLogger = null;
    } else {
      this.logManager = null;
      this.showLog = Boolean(logManagerOrShowLog);
      this.fileLogger = legacyFileLogger;
    }

    this.config = '';
    this.amazonPage = 'amazon.de';
    this.installationId = installationId;
    this._isInitialized = false;
    this._isInitializing = false;
    this._initPromise = null;
    this._resolveInit = null;
    this._rejectInit = null;
    this._lastEmittedVolumes = {};
    this._activeLiveViewSessions = new Map();
    this._liveViewWatchdogTimer = null;
    this._snapshotCapture = null;

    this._registerAlexaListeners();
  }

  /**
   * Private method that waits for Alexa service initialization.
   * 
   * @private
   * @returns {Promise<void>} A promise that resolves when initialization is complete.
   * @example
   * await this._waitForInit();
   */
  async _waitForInit() {
    if (this._isInitialized) {
      return Promise.resolve();
    }

    if (!this._isInitializing && !this._initPromise) {
      return Promise.reject(new AlexaError('ERROR_INIT', 'Alexa initialization is not running'));
    }

    if (!this._initPromise) {
      this._initPromise = new Promise((resolve, reject) => {
        this._resolveInit = resolve;
        this._rejectInit = reject;
      });
    }

    return this._initPromise;
  }

  /**
   * Returns whether detailed DEBUG logging is currently active.
   *
   * @private
   * @returns {boolean} True if detailed debug traces should be recorded.
   */
  _isDetailedDebug() {
    if (this.logManager && typeof this.logManager.isDetailedDebug === 'function') {
      return this.logManager.isDetailedDebug();
    }
    return Boolean(this.showLog);
  }

  /**
   * Formats log arguments into a readable single-line string.
   *
   * @private
   * @param {Array<*>} args - Arguments to serialize (mandatory).
   * @returns {string} Formatted message string.
   */
  _formatLogArgs(args) {
    return args.map((arg) => {
      if (arg instanceof Error) {
        return arg.message || String(arg);
      }
      if (typeof arg === 'object' && arg !== null) {
        try {
          return JSON.stringify(arg);
        } catch (_err) {
          return String(arg);
        }
      }
      return String(arg);
    }).join(' ');
  }

  /**
   * Logs informational messages through LogManager (or legacy console/fileLogger fallback).
   *
   * @private
   * @param {...*} args - Arguments to log (mandatory).
   * @returns {void}
   * @example
   * this._log('[EchoConnect:initAlexa] Connected');
   */
  _log(...args) {
    if (this.logManager) {
      this.logManager.info('ECHO-CONNECT', this._formatLogArgs(args));
      return;
    }

    if (this.showLog) {
      const timestamp = new Date().toISOString();
      console.log(`${timestamp} [ECHO-CONNECT] -`, ...args);
    }

    if (this.fileLogger) {
      this.fileLogger.info('ECHO-CONNECT', this._formatLogArgs(args));
    }
  }

  /**
   * Logs verbose diagnostic traces at DEBUG level (captured only when DEBUG level is active).
   *
   * @private
   * @param {...*} args - Arguments to log (mandatory).
   * @returns {void}
   * @example
   * this._debug('[EchoConnect:_registerAlexaListeners] ws-device-wake received');
   */
  _debug(...args) {
    if (this.logManager) {
      this.logManager.debug('ECHO-CONNECT', this._formatLogArgs(args));
      return;
    }

    if (this.showLog) {
      const timestamp = new Date().toISOString();
      console.log(`${timestamp} [ECHO-CONNECT] [DEBUG] -`, ...args);
    }
  }

  /**
   * Logs warning messages through LogManager (or legacy console/fileLogger fallback).
   *
   * @private
   * @param {...*} args - Arguments to log (mandatory).
   * @returns {void}
   * @example
   * this._warn('[EchoConnect:_logAlexaRemote] Temporary connection issue');
   */
  _warn(...args) {
    if (this.logManager) {
      this.logManager.warn('ECHO-CONNECT', this._formatLogArgs(args));
      return;
    }

    const timestamp = new Date().toISOString();
    console.log(`${timestamp} [ECHO-CONNECT-WARN] -`, ...args);

    if (this.fileLogger) {
      if (typeof this.fileLogger.warn === 'function') {
        this.fileLogger.warn('ECHO-CONNECT', this._formatLogArgs(args));
      } else if (typeof this.fileLogger.info === 'function') {
        this.fileLogger.info('ECHO-CONNECT', this._formatLogArgs(args));
      }
    }
  }

  /**
   * Forwards internal alexa-remote diagnostic messages while skipping oversized payloads and secrets.
   * Critical errors/warnings are classified as WARN (always visible); verbose traces go to DEBUG.
   *
   * @private
   * @method _logAlexaRemote
   * @param {string} message - Diagnostic message emitted by alexa-remote (mandatory).
   * @returns {void}
   * @example
   * this._logAlexaRemote('Alexa-Remote: Simulate activity for G090XG09948232KQ');
   */
  _logAlexaRemote(message) {
    if (typeof message !== 'string') {
      return;
    }
    const lowerMessage = message.toLowerCase();
    if (
      !message.startsWith('Alexa-Remote: ') ||
      message.startsWith('Alexa-Remote: Activity data ') ||
      (message.startsWith('Alexa-Remote: Response: ') && !lowerMessage.includes('401 unauthorized')) ||
      message.startsWith('Alexa-Remote: Sending Request ') ||
      lowerMessage.startsWith('alexa-remote: auth') ||
      lowerMessage.startsWith('alexa-remote: cookie') ||
      lowerMessage.startsWith('alexa-remote: exchange') ||
      lowerMessage.startsWith('alexa-remote: refresh') ||
      lowerMessage.startsWith('alexa-remote: macdms') ||
      lowerMessage.startsWith('alexa-remote: final') ||
      lowerMessage.includes('anti-csrftoken') ||
      lowerMessage.includes('bearer ')
    ) {
      return;
    }

    const isErrorOrWarning = lowerMessage.includes('error') ||
      lowerMessage.includes('failed') ||
      lowerMessage.includes('rate exceeded') ||
      lowerMessage.includes('401 unauthorized') ||
      lowerMessage.includes('unsuccessful') ||
      lowerMessage.includes('timeout') ||
      lowerMessage.includes('enotfound') ||
      lowerMessage.includes('econnreset') ||
      lowerMessage.includes('etimedout') ||
      lowerMessage.includes('push connection closed') ||
      lowerMessage.includes('push connection lost');

    if (isErrorOrWarning) {
      this._warn(message);
      return;
    }

    this._debug(message);
  }

  /**
   * Logs error messages through LogManager (or legacy console/fileLogger fallback).
   *
   * @private
   * @param {...*} args - Error arguments to log (mandatory).
   * @returns {void}
   * @example
   * this._error('Connection error:', error);
   */
  _error(...args) {
    if (this.logManager) {
      this.logManager.error('ECHO-CONNECT', this._formatLogArgs(args));
      return;
    }

    const timestamp = new Date().toISOString();
    console.error(`${timestamp}`, `[ECHO-CONNECT-ERROR] -`, ...args);

    if (this.fileLogger) {
      this.fileLogger.error('ECHO-CONNECT', this._formatLogArgs(args));
    }
  }


  /**
   * Registers listeners for Alexa-related events using the alexa-remote library.
   *
   * @private
   * @returns {void}
   * @fires cookieGenerated - Emitted when authentication cookie is generated or refreshed.
   * @fires pushConnected - Emitted when push connection to Alexa is established.
   * @fires pushDisconnected - Emitted when push connection to Alexa is lost or stopped.
   * @fires volumeChanged - Emitted when device volume changes.
   * @fires playerChanged - Emitted when player state changes.
   * @fires queueChanged - Emitted when media queue changes.
   * @fires deviceWake - Emitted immediately when an Echo device wakes up (Level 1, 0 ms).
   * @fires deviceActivity - Emitted when a device responds to a voice command.
   * @fires alexaConnected - Emitted when Alexa initialization succeeds.
   * @fires alexaDisconnected - Emitted when Alexa initialization fails.
   *
   * @example
   * registerAlexaListeners();
   */
  _registerAlexaListeners() {
    this.alexa.on('command', (command) => {
      // Raw Push Command logging removed - too verbose for production use
      // Enable temporarily for debugging: this._log('[DEBUG] Raw Push Command:', JSON.stringify(command, null, 2));
    });

    this.alexa.on('cookie', (cookie, csrf, macDms) => {
      // This event is triggered when a cookie is generated OR refreshed.
      // Store these values for subsequent starts
      //
      // cookie to provide in options.cookie on next start
      // csrf belongs to cookie and both needed, but is normally extracted from cookie again on start
      // macDms needed for push connections. Provide in options.macDms on next start
      // Get alexa.cookieData and store too and provide the content in options.formerRegistrationData on next start to allow cookie refreshs
      //   You can also just store alexa.cookieData and provide this object as options.cookie, then options.formerRegistrationData is handled internally too
      this._log('cookie has been generated OR refreshed')

      //this.cookieData = this.alexa.cookieData;


      this.emit('cookieGenerated', this.newLogIn, this.alexa.cookieData);
      this.newLogIn = false;
    });

    // Listener when initPushMessage is called
    this.alexa.on('ws-connect', () => {
      setTimeout(() => {
        this._log('Push message connected')

        this.emit('pushConnected');
      }, 1);
    });

    // Listener when initPushMessage is disconnected
    this.alexa.on('ws-disconnect', (willReconnect, reason) => {
      this._log('Push message disconnected')

      this.emit('pushDisconnected', willReconnect, reason);
    });

    // Intercept ws-volume-change event for volumeChanged emission and Alexa call detection
    this.alexa.on('ws-volume-change', async (payload) => {
      try {
        const echoSerial = payload.deviceSerialNumber;
        const newVolume = payload.volume;

        if (this._lastEmittedVolumes && typeof newVolume === 'number' && this._lastEmittedVolumes[echoSerial] === newVolume) {
          return;
        }

        const echoExist = await this.echoExist(echoSerial);

        if (echoExist) {
          if (!this._lastEmittedVolumes) {
            this._lastEmittedVolumes = {};
          }
          this._lastEmittedVolumes[echoSerial] = newVolume;
          const deviceName = this._resolveDeviceName(echoSerial);
          this._log(`[EchoConnect:_registerAlexaListeners] Volume changed for ${deviceName} (${echoSerial}): ${newVolume}`);

          this.emit('volumeChanged', echoSerial, newVolume);
        } else {
          this._warn('[EchoConnect:_registerAlexaListeners] Volume change received for unmanaged device:', echoSerial);
        }
      } catch (error) {
        // Network errors are temporary and auto-recover, log as warning
        if (error.message?.includes('ENOTFOUND') || error.message?.includes('getaddrinfo')) {
          this._warn('[EchoConnect:_registerAlexaListeners] Temporary network error in ws-volume-change:', error.message);
        } else {
          this._error('error in ws-volume-change:', error);
        }
      }
    });

    // Intercept the ws-audio-player-state-change event
    this.alexa.on('ws-audio-player-state-change', async (payload) => {
      this._log('Audio player state changed', payload);
      // this.log('User ID:', payload.destinationUserId);
      // this.log('Device serial number:', payload.deviceSerialNumber);
      // this.log('Device type:', payload.deviceType);
      // this.log('Media reference ID:', payload.mediaReferenceId);
      // this.log('Audio player state:', payload.audioPlayerState); //  'INTERRUPTED', / 'FINISHED' / 'PLAYING'
      this._log('Error:', payload.error);
      this._log('Error message:', payload.errorMessage);

      try {
        const echoSerial = payload.deviceSerialNumber;
        const echoExist = await this.echoExist(echoSerial);

        if (echoExist) {
          const info = await this.getPlayerInfo(echoSerial);

          const playerDetail = {
            serial: echoSerial,
            mediaId: payload.mediaReferenceId,
            state: payload.audioPlayerState === 'PLAYING',
            volume: {
              level: info.volume.volume || 0,
              muted: info.muted || false
            },
            track: {
              artwork: info?.mainArt?.url ?? '',
              title: info?.infoText?.title ?? '',
              artist: info?.infoText?.subText1 ?? '',
              album: info?.infoText?.subText2 ?? '',
            },
            isPlayingInGroup: info?.isPlayingInLemur ?? false,
            groupMember: info?.lemurVolume?.memberVolume ?? null,
            update: new Date().toISOString(),
            error: payload.error,
            errorMessage: payload.errorMessage
          };

          this.emit('playerChanged', playerDetail);
        }
      } catch (error) {
        this._error("Error retrieving player information:", error);
      }
    });

    this.alexa.on('ws-media-queue-change', (payload) => {
      this._log('ws-media-queue-change called:', payload);

      this._log('serialNumber:', payload.deviceSerialNumber);
      this._log('changeType:', payload.changeType); // 'STATUS_CHANGED'
      this._log('playbackOrder:', payload.playBackOrder); // 'SHUFFLE_ALL' - 'NORMAL'
      this._log('loopMode:', payload.loopMode); // 'LOOP_QUEUE' - 'NORMAL' - 'DOES NOT EXIST ON ECHO'

      if (payload.changeType === 'STATUS_CHANGED') {
        this.emit('queueChanged', payload);
      };
    });

    // Emit Level 1 (0 ms) deviceWake event when an Echo device wakes up
    this.alexa.on('ws-device-wake', (payload) => {
      const serial = payload?.deviceSerialNumber;
      const deviceName = this._resolveDeviceName(serial);
      this._debug(`[EchoConnect:_registerAlexaListeners] ws-device-wake received for serial: ${serial} (${deviceName})`);
      this.emit('deviceWake', {
        ...payload,
        deviceName
      });
    });

    // Diagnostic DEBUG listener for Alexa push notifications (alarms, timers, reminders, deliveries)
    this.alexa.on('ws-notification-change', (payload) => {
      const serial = payload?.deviceSerialNumber || 'unknown';
      const deviceName = this._resolveDeviceName(serial);
      this._debug(
        `[EchoConnect:_registerAlexaListeners] ws-notification-change: eventType=${payload?.eventType || 'none'} serial=${serial} (${deviceName}) notificationId=${payload?.notificationId || 'none'} version=${payload?.notificationVersion ?? 'none'}`
      );

      if (this._isDetailedDebug() && typeof this.alexa.getNotifications === 'function') {
        this.alexa.getNotifications(false, (err, res) => {
          if (err) {
            this._warn('[EchoConnect:_registerAlexaListeners] getNotifications debug lookup failed:', err.message || err);
            return;
          }
          const notifications = Array.isArray(res?.notifications) ? res.notifications : [];
          const matching = payload?.notificationId
            ? notifications.filter((n) => n && (n.notificationIndex === payload.notificationId || n.id === payload.notificationId))
            : [];
          const targetList = matching.length > 0 ? matching : notifications.slice(0, 5);
          const safeSummary = targetList.map((n) => ({
            type: n.type || null,
            status: n.status || null,
            notificationIndex: n.notificationIndex || null,
            deviceSerialNumber: n.deviceSerialNumber || null,
            alarmTime: n.alarmTime || null,
            remainingTime: n.remainingTime ?? null,
            soundId: n.sound?.id || null,
            keys: Object.keys(n)
          }));
          this._debug(`[EchoConnect:_registerAlexaListeners] notifications snapshot (total=${notifications.length}, matched=${matching.length}): ${JSON.stringify(safeSummary)}`);
        });
      }
    });

    // Diagnostic DEBUG listener for unmapped push directives from Amazon
    this.alexa.on('ws-unknown-command', (command, payload) => {
      const serial = payload?.dopplerId?.deviceSerialNumber || payload?.deviceSerialNumber || 'none';
      const keys = payload && typeof payload === 'object' ? Object.keys(payload).join(',') : typeof payload;
      this._debug(`[EchoConnect:_registerAlexaListeners] ws-unknown-command: command=${command} serial=${serial} keys=${keys}`);
    });

    // Diagnostic DEBUG listener for HTTP/2 JSON frames without renderingUpdates (e.g. AVS directives)
    this.alexa.on('ws-directive-other', (info) => {
      this._debug(
        `[EchoConnect:_registerAlexaListeners] ws-directive-other: namespace=${info?.namespace || 'none'} name=${info?.name || 'none'} topKeys=${info?.topKeys || 'none'} directiveKeys=${info?.directiveKeys || 'none'} payloadKeys=${info?.payloadKeys || 'none'}`
      );
    });

    // Diagnostic DEBUG listener for unrecognized non-JSON HTTP/2 frames
    this.alexa.on('ws-unknown-message', (incomingMsg) => {
      const summary = incomingMsg && typeof incomingMsg === 'object'
        ? `len=${incomingMsg.length ?? 0} contentType=${incomingMsg.contentType || 'none'} hasJson=${Boolean(incomingMsg.hasJson)}`
        : `type=${typeof incomingMsg} len=${incomingMsg ? String(incomingMsg).length : 0}`;
      this._debug(`[EchoConnect:_registerAlexaListeners] ws-unknown-message: ${summary}`);
    });

    // Diagnostic DEBUG listener for malformed HTTP/2 push JSON payloads
    this.alexa.on('ws-unexpected-response', (info) => {
      this._debug(
        `[EchoConnect:_registerAlexaListeners] ws-unexpected-response: len=${info?.length ?? 0} reason=${info?.reason || 'unknown'}`
      );
    });

    this.alexa.on('ws-device-activity', (activity) => {
      this._log('Device Activity called');

      // Filter only the device that actually responded
      if (activity.data && activity.data.utteranceType === 'GENERAL') {
        const recordKey = activity.data.recordKey;
        if (recordKey) {
          if (!this._processedRecordKeys) {
            this._processedRecordKeys = new Set();
          }
          if (this._processedRecordKeys.has(recordKey)) {
            this._log(`Device Activity - Duplicate recordKey ${recordKey} ignored`);
            return;
          }
          this._processedRecordKeys.add(recordKey);
          if (this._processedRecordKeys.size > 100) {
            const firstKey = this._processedRecordKeys.values().next().value;
            this._processedRecordKeys.delete(firstKey);
          }
        }

        const rawCommand = activity.description?.summary || '';
        const customWakeWord = this.alexa?.find?.(activity.deviceSerialNumber)?.wakeWord || '';
        const cleanCommand = this._cleanUtteranceCommand(rawCommand, customWakeWord);
        const deviceName = activity.name || this._resolveDeviceName(activity.deviceSerialNumber);

        this._log(`Device Activity - Responding device: ${deviceName} (${activity.deviceSerialNumber})`);
        this._log(`Command: "${rawCommand || 'N/A'}"`);
        this._log(`Response: "${activity.alexaResponse || 'N/A'}"`);

        // Emit only for the device that responded
        this.emit('deviceActivity', {
          deviceSerial: activity.deviceSerialNumber,
          deviceName,
          deviceType: activity.deviceType,
          command: rawCommand,
          cleanCommand,
          response: activity.alexaResponse || '',
          domain: activity.data.domain || '',
          intent: activity.data.intent || '',
          timestamp: activity.creationTimestamp,
          destinationUserId: activity.destinationUserId
        });
      } else {
        // Log for other devices that heard but did not respond
        this._log(`Device Activity - Ignored: ${activity.name} (${activity.data?.utteranceType || 'UNKNOWN'}) - Not the responding device`);
      }
    });

    // Listener when alexa is connected - **NOT WORKING**
    this.alexa.on('ws-device-connection-change', (payload) => {
      this._log('Device connection change:', payload);

      this.emit('connectionStateChanged', payload);
    });

    // Clean up local Live View state immediately when AVS terminates a session remotely
    this.alexa.on('liveview-session-stopped', (info) => {
      if (!info || !info.sessionId || !this._activeLiveViewSessions.has(info.sessionId)) {
        return;
      }
      const entry = this._activeLiveViewSessions.get(info.sessionId);
      this._activeLiveViewSessions.delete(info.sessionId);
      if (this._activeLiveViewSessions.size === 0) {
        this._stopLiveViewWatchdog();
      }
      this._log(`[EchoConnect:_registerAlexaListeners] Remote LiveView stopped for ${entry.serial} (${info.reason || 'remote'})`);
      this.emit('liveViewStopped', {
        serial: entry.serial,
        sessionId: info.sessionId,
        reason: info.reason || 'remote'
      });
    });

    // this.alexa.on('ws-media-progress-change', (payload) => {
    //   this.log('Media progress change');
    // });

    // this.alexa.on('ws-content-focus-change', (payload) => {
    //   this.log('Content focus change');
    // });

    // // Intercept the ws-media-change event
    // this.alexa.on('ws-media-change', (payload) => {
    //   this.log('Media content change:');
    //   this.log('User ID:', payload.destinationUserId);
    //   this.log('Device serial number:', payload.deviceSerialNumber);
    //   this.log('Device type:', payload.deviceType);
    //   this.log('New media reference ID:', payload.mediaReferenceId);
    // });
  }

  /**
   * Retrieves the local IPv4 address of the machine.
   * 
   * @returns {string} The local IPv4 address, or '0.0.0.0' if none is found.
   *
   * @example
   * const ipAddress = getIPAddress();
   * console.log('Local IP Address:', ipAddress);
   */
  getIPAddress() {
    const interfaces = Os.networkInterfaces();
    for (const devName in interfaces) {
      const iface = interfaces[devName];
      for (let i = 0; i < iface.length; i++) {
        const alias = iface[i];
        if (alias.family === 'IPv4' && alias.address !== '127.0.0.1' && !alias.internal) {
          return alias.address;
        }
      }
    }
    return '0.0.0.0';
  }

  /**
   * Generates HTML content for a close window message.
   *
   * @private
   * @param {string} message - The message to display.
   * @param {string} [imageUrl] - The URL of an optional image to display.
   * @returns {string} The generated HTML content.
   *
   * @example
   * const html = generateCloseWindowHtmlContent('You can close this window now', 'https://example.com/image.jpg');
   * console.log(html);
   */
  _generateCloseWindowHtmlContent(message, imageUrl) {
    const imageHtml = imageUrl
      ? `
    <div class="image-container">
        <img src="${imageUrl}" alt="Immagine personalizzata">
    </div>`
      : '';

    return `
      <!DOCTYPE html>
      <html lang="it">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Messaggio personalizzato</title>
            <style>
                body {
                    font-family: Arial, sans-serif;
                    display: flex;
                    flex-direction: column;
                    justify-content: center;
                    align-items: center;
                    height: 100vh;
                    margin: 0;
                    background-color: #f0f0f0;
                }
                .image-container {
                    margin-bottom: 20px;
                }
                img {
                    max-width: 100%;
                    height: auto;
                }
                .message {
                    font-size: 24px;
                    color: #333;
                    text-align: center;
                }
            </style>
        </head>
        <body>
            ${imageHtml}
            <div class="message">
                ${message}
            </div>
        </body>
      </html>
    `;
  }

  /**
   * Returns the configuration object for connecting to Alexa servers.
   *
   * @private
   * @param {string} cookieData - The cookie data for authentication.
   * @param {string} page - The Amazon page to use.
   * @param {boolean} forceRefresh - Whether to force a refresh of the authentication.
   * @param {string} message - The message to display when closing the authentication window.
   * @param {string} imageUrl - The URL of an image to display when closing the authentication window.
   * @returns {Object} The Alexa configuration object.
   *
   * @example
   * const config = getAlexaConfig(cookieData, 'amazon.com', false, 'Authentication complete', 'https://example.com/image.jpg');
   * console.log(config);
   */
  _getAlexaConfig(cookieData, page, forceRefresh, message, imageUrl) {
    this._log('getAlexaConfig called - cookieData present:', !this.isCookieEmptyOrNull(cookieData));

    const cookieExist = !this.isCookieEmptyOrNull(cookieData);
    const validPage = page || this.amazonPage || 'amazon.de';
    this.amazonPage = validPage;

    const remoteLoggerConfig = {
      logger: (remoteMessage) => this._logAlexaRemote(remoteMessage)
    };

    if (!cookieExist || forceRefresh) {
      this._log('getAlexaConfig - Cookie NOT found, authentication required');
      return {
        ...remoteLoggerConfig,
        proxyOnly: true,
        proxyOwnIp: this.getIPAddress(),
        proxyPort: 3000,
        amazonPageProxyLanguage: CONFIG.PROXY_LANGUAGE,
        amazonPage: validPage,
        baseAmazonPage: (validPage === 'amazon.co.jp' ? 'amazon.co.jp' : 'amazon.com'),
        acceptLanguage: CONFIG.PROXY_LANGUAGE,
        proxyCloseWindowHTML: this._generateCloseWindowHtmlContent(message, imageUrl),
        autoQueryActivityOnTrigger: true
      };
    } else {
      this._log('getAlexaConfig - Cookie found! Authentication NOT required');
      const resolvedCookie = (cookieData && typeof cookieData === 'object')
        ? (cookieData.localCookie || cookieData.loginCookie || '')
        : (typeof cookieData === 'string' ? cookieData : '');
      const csrf = (cookieData && typeof cookieData === 'object' && cookieData.csrf) || '';
      const csrfPart = (csrf && !resolvedCookie.includes('csrf=')) ? `; csrf=${csrf}` : '';

      return {
        ...remoteLoggerConfig,
        cookie: `${resolvedCookie}${csrfPart}`,
        proxyOnly: false,
        proxyOwnIp: this.getIPAddress(),
        proxyPort: 3000,
        amazonPage: validPage,
        baseAmazonPage: (validPage === 'amazon.co.jp' ? 'amazon.co.jp' : 'amazon.com'),
        acceptLanguage: 'en_EN',
        formerRegistrationData: cookieData,
        autoQueryActivityOnTrigger: true,
        proxyCloseWindowHTML: this._generateCloseWindowHtmlContent(message, imageUrl),
        amazonPageProxyLanguage: CONFIG.PROXY_LANGUAGE
      };
    }
  }

  /**
   * Extracts the error message from a given string.
   * The function looks for the last occurrence of "error = " and returns the text following it.
   * 
   * @param {string} str - The input string containing the error message.
   * @returns {string|null} The extracted error message without surrounding quotes, or null if not found.
   * 
   * @example
   * const input = "[ManagerDrivers] Error: Some exception, error = 'Device not found'";
   * const errorMessage = extractErrorMessage(input);
   * console.log(errorMessage); // Output: "Device not found"
   */
  _extractErrorMessage(err) {
    const errorPrefix = "error = ";
    const startIndex = err.lastIndexOf(errorPrefix);
    if (startIndex !== -1) {
      return err.slice(startIndex + errorPrefix.length).trim().replace(/^'|'$/g, '');
    }
    return null;
  }

  /**
   * Stops the Alexa login proxy server if running.
   *
   * @private
   * @returns {Promise<void>} Resolves when the proxy server is stopped.
   * @example
   * await this._stopProxyServer();
   */
  async _stopProxyServer() {
    return new Promise((resolve) => {
      try {
        if (this.alexa && typeof this.alexa.stopProxyServer === 'function') {
          this.alexa.stopProxyServer(() => resolve());
        } else {
          resolve();
        }
      } catch (err) {
        resolve();
      }
    });
  }

  /**
   * Gets the current Amazon login proxy URL.
   *
   * @public
   * @returns {string} The login proxy URL.
   * @example
   * const url = echoConnect.getLoginUrl();
   */
  getLoginUrl() {
    if (this.loginUrl) {
      return this.loginUrl;
    }
    if (this.config && this.config.proxyOwnIp && this.config.proxyPort) {
      return `http://${this.config.proxyOwnIp}:${this.config.proxyPort}`;
    }
    const ip = this.getIPAddress();
    return `http://${ip}:${CONFIG.PROXY_PORT || 3000}`;
  }

  /**
   * Sends a voice command to the specified Alexa device.
   * 
   * @param {string} device - The identifier of the Alexa device.
   * @param {string} message - The message to be spoken or announced.
   * @param {'speak' | 'whisper' | 'announce'} [type='speak'] - The type of voice command. Defaults to 'speak'.
   * @returns {Promise<any>} A promise that resolves with the result of the command.
   * @throws {Error} If an error occurs while sending the command.
   * 
   * @example
   * // Speak a message
   * await echoConnect.speakEcho('G090LF09643202VS', 'Hello, this is a test message');
   * 
   * // Whisper a message
   * await echoConnect.speakEcho('G090LF09643202VS', 'This is a whispered message', 'whisper');
   * 
   * // Make an announcement
   * await echoConnect.speakEcho('G090LF09643202VS', 'Dinner is ready!', 'announce');
   */
  speakEcho(device, message, type = COMMAND_TYPES.SPEAK) {
    return new Promise(async (resolve, reject) => {
      try {
        const validDevice = this._validateDeviceSerial(device);

        // Check message length (Alexa limit is 250 characters)
        if (!message || typeof message !== 'string') {
          this._error('speakEcho', 'Message must be a non-empty string');
          reject(new AlexaError('INVALID_MESSAGE', 'Message must be a non-empty string'));
          return;
        }

        if (message.length > 250) {
          this._error('speakEcho', `Text too long: ${message.length} characters (limit: 250)`);
          reject(new AlexaError('TEXT_TOO_LONG', `Text too long, limit is 250 characters (current: ${message.length})`));
          return;
        }

        // Check if device exists in the system
        const deviceExists = await this.echoExist(validDevice);

        if (!deviceExists) {
          const error = new AlexaError('INVALID_SERIAL', `Device with serial ${validDevice} not found in your Amazon account`);
          throw error;
        }

        const commandMap = {
          [COMMAND_TYPES.ANNOUNCE]: 'announcement',
          [COMMAND_TYPES.WHISPER]: 'ssml',
          [COMMAND_TYPES.SPEAK]: 'speak'
        };
        const command = commandMap[type] || 'speak';

        const value = type === COMMAND_TYPES.WHISPER
          ? `<speak><amazon:effect name="whispered">${message}</amazon:effect></speak>`
          : message;

        this._log(`Sending sequence command ${command} to ${validDevice} with value ${value}`);

        this.alexa.sendSequenceCommand(validDevice, command, value, (error, result) => {
          if (error) {
            this._error('speakEcho', `Error sending speak command: ${error.message || error}`, error);
            reject(new AlexaError('ERROR_SPEAK', error.message || error, error));
          } else {
            resolve(result);
          }
        });

      } catch (validationError) {
        // Handle validation errors (including INVALID_SERIAL)
        this._error('speakEcho', `Validation error: ${validationError.message}`, validationError);
        reject(validationError);
      }
    });
  }

  /**
   * Sends a custom text message to the user's self or HomeGroup Alexa Communications conversation,
   * triggering a pulsing yellow notification ring on Echo devices until the user asks to read messages.
   *
   * @public
   * @async
   * @method sendEchoMessage
   * @param {string} message - Custom message text to send (1 to 1000 characters) (mandatory).
   * @returns {Promise<Object>} Resolves with `{ conversationId, response }` on success.
   * @throws {AlexaError} Throws `INVALID_MESSAGE`, `TEXT_TOO_LONG`, `COMMS_NOT_AVAILABLE`, or `ERROR_SEND_MESSAGE`.
   * @example
   * await echoConnect.sendEchoMessage('Your package has arrived at the gate');
   */
  async sendEchoMessage(message) {
    if (typeof message !== 'string' || message.trim().length === 0) {
      throw new AlexaError('INVALID_MESSAGE', 'Message must be a non-empty string');
    }

    const trimmedMessage = message.trim();
    if (trimmedMessage.length > 1000) {
      throw new AlexaError('TEXT_TOO_LONG', 'Message exceeds maximum length of 1000 characters');
    }

    if (!this.alexa || typeof this.alexa.sendSelfTextMessage !== 'function') {
      throw new AlexaError('COMMS_NOT_AVAILABLE', 'Alexa Communications client is not initialized');
    }

    this._log(`[EchoConnect:sendEchoMessage] Sending yellow-ring Alexa Comms message (length: ${trimmedMessage.length})`);

    return new Promise((resolve, reject) => {
      this.alexa.sendSelfTextMessage(trimmedMessage, (err, result) => {
        if (err) {
          const errMessage = err.message || String(err);
          const errorCode = /commsId|conversation found/i.test(errMessage)
            ? 'COMMS_NOT_AVAILABLE'
            : 'ERROR_SEND_MESSAGE';
          this._error('[EchoConnect:sendEchoMessage] Failed to send message:', errMessage);
          reject(new AlexaError(errorCode, errMessage || 'Failed to send Alexa Comms message', err));
          return;
        }

        this._log('[EchoConnect:sendEchoMessage] Yellow-ring Alexa Comms message sent successfully');
        resolve(result);
      });
    });
  }

  /**
   * Sends an Alexa command to a specific Echo device.
   *
   * @param {string} serial - The serial number of the Alexa device.
   * @param {string} command - The text command to be executed.
   * @returns {Promise<any>} A promise that resolves with the result of the command execution.
   * @throws {Error} If there's an error during command execution.
   *
   * @example
   * try {
   *   const result = await this.executeAlexaCommand('DEVICE_SERIAL', 'play music');
   *   console.log('Command executed successfully:', result);
   * } catch (error) {
   *   console.error('Error executing command:', error);
   * }
   */
  async executeAlexaCommand(serial, command) {
    await this._waitForInit();
    return new Promise((resolve, reject) => {
      this.alexa.sendSequenceCommand(serial, 'textCommand', command, (error, result) => {
        if (error) {
          this._error('executeAlexaCommand', `Error sending text command: ${error.message || error}`, error);
          reject(new AlexaError('ERROR_COMMAND', error.message || error, error));
        } else {
          resolve(result);
        }
      });
    });
  }

  /**
   * Sends a playback command to an Alexa device and handles the response.
   * 
   * @param {string} serial - The serial number of the Alexa device.
   * @param {('play'|'pause'|'next'|'previous'|'repeat'|'shuffle')} command - Playback action to perform.
   * @param {boolean} [value=true] - The value associated with the command (optional, defaults to true).
   * @returns {Promise<any>} A promise that resolves with the result of the command or rejects with an error.
   * 
   * @example
   * // Play music
   * await echoConnect.changePlayback('G090LF09643202VS', 'play');
   * 
   * // Pause music
   * await echoConnect.changePlayback('G090LF09643202VS', 'pause');
   * 
   * // Skip to next track
   * await echoConnect.changePlayback('G090LF09643202VS', 'next');
   */
  async changePlayback(serial, command, value = true) {
    this._log(`Sending playback command ${command} to ${serial} with value ${value}`);

    await this._waitForInit();
    return new Promise((resolve, reject) => {
      this.alexa.sendCommand(serial, command, value, (error, result) => {
        if (error) {
          this._error('Error sending command:', error);
          reject(new AlexaError('ERROR_PLAYBACK', error.message || error, error));
        } else {
          this._log('Playback command sent with result:', JSON.stringify(result, null, 2));

          if (result.message === null && result.userFacingMessage === null) {
            this._error('changePlayback', 'Function not supported by your Echo device');
            reject(new AlexaError('ERROR_NOT_SUPPORTED', 'Function not supported by your Echo device'));
          } else {
            resolve(result);
          }
        }
      });
    });
  }

  /**
   * Retrieves the list of audio groups.
   * 
   * @returns {Promise<Array>} A promise that resolves with the list of audio groups.
   * @example
   * // Get all audio groups
   * const audioGroups = await device.getAudioGroupsList();
   * console.log(audioGroups);
   * // Output: [{ id: '123', name: 'Living Room Group' }, { id: '456', name: 'Bedroom Group' }]
   */
  async getAudioGroupsList() {
    await this._waitForInit();
    return new Promise((resolve, reject) => {
      this.alexa.getWholeHomeAudioGroups((error, groups) => {
        if (error) {
          this._error('getAudioGroupsList', `Error retrieving audio groups: ${error.message || error}`, error);
          reject(new AlexaError('ERROR_GROUP', error));
        } else {
          resolve(groups);
        }
      });
    });
  }

  /**
   * Retrieves the list of routines.
   * 
   * @param {number} [limit=2000] - The maximum number of routines to retrieve.
   * @returns {Promise<Array>} A promise that resolves with the list of routines.
   * @example
   * // Get up to 100 routines
   * const routines = await device.getRoutinesList(100);
   * console.log(routines);
   * // Output: [{ id: 'routine1', name: 'Good Morning' }, { id: 'routine2', name: 'Goodnight' }]
   */
  async getRoutinesList(limit = CONFIG.DEFAULT_ROUTINES_LIMIT) {
    await this._waitForInit();
    return new Promise((resolve, reject) => {
      this.alexa.getAutomationRoutines(limit, (error, result) => {
        if (error) {
          this._error('getRoutinesList', `Error retrieving routines: ${error.message || error}`, error);
          reject(new AlexaError('ERROR_ROUTINE', error));
        } else {
          resolve(result);
        }
      });
    });
  }

  /**
   * Executes an automation routine on a specific device.
   * 
   * @param {string} serial - The serial number of the Alexa device.
   * @param {Object} routine - The routine to execute.
   * @returns {Promise<Object>} A promise that resolves with the result of the execution.
   * @example
   * // Execute a routine
   * const routineToExecute = { id: 'routine1', name: 'Good Morning' };
   * const result = await device.executeAutomationRoutine('DEVICE_SERIAL_NUMBER', routineToExecute);
   * console.log(result);
   * // Output: { status: 'success', message: 'Routine executed successfully' }
   */
  async executeAutomationRoutine(serial, routine) {
    await this._waitForInit();
    return new Promise((resolve, reject) => {
      this.alexa.executeAutomationRoutine(serial, routine, (error, result) => {
        if (error) {
          this._error('executeAutomationRoutine', `Error executing automation routine: ${error.message || error}`, error);
          reject(new AlexaError('ERROR_ROUTINE', error));
        } else {
          resolve(result);
        }
      });
    });
  }

  /**
   * Retrieves the list of available sounds that can be used in Alexa routines.
   * Returns a simplified list containing only the sound ID and name for each sound.
   *
   * @returns {Promise<Array<Object>>} A promise that resolves with an array of simplified sound objects.
   * @throws {AlexaError} If there's an error retrieving the sound list.
   *
   * @example
   * try {
   *   const sounds = await echoConnect.getRoutineSoundList();
   *   console.log('Available routine sounds:', sounds);
   *   // Output example:
   *   // [
   *   //   { id: 'amzn1.ask.1p.sound.soundStringId1', name: 'Chime' },
   *   //   { id: 'amzn1.ask.1p.sound.soundStringId2', name: 'Bell' },
   *   //   ...
   *   // ]
   * } catch (error) {
   *   console.error('Error retrieving routine sounds:', error.message);
   * }
   */
  async getRoutineSoundList() {
    await this._waitForInit();
    return new Promise((resolve, reject) => {
      if (!this.alexa || typeof this.alexa.getRoutineSoundList !== 'function') {
        this._error('getRoutineSoundList', 'getRoutineSoundList method not available on alexa-remote instance');
        reject(new AlexaError('ERROR_ROUTINE_SOUNDS', 'getRoutineSoundList method not available on alexa-remote instance'));
        return;
      }

      this.alexa.getRoutineSoundList((error, soundList) => {
        if (error) {
          this._error('getRoutineSoundList', `Failed to retrieve routine sound list: ${error.message || error}`, error);
          reject(new AlexaError('ERROR_ROUTINE_SOUNDS', `Failed to retrieve routine sound list: ${error.message || error}`, error));
        } else {
          try {
            // Simplify the sound list to contain only id and name
            const simplifiedSoundList = (soundList || []).map(sound => ({
              id: sound.id || sound.soundStringId,
              name: sound.name || sound.displayName || 'Unknown'
            }));

            this._log(`Retrieved ${simplifiedSoundList.length} routine sounds`);
            resolve(simplifiedSoundList);
          } catch (mappingError) {
            this._error('getRoutineSoundList', `Failed to process sound list: ${mappingError.message}`, mappingError);
            reject(new AlexaError('ERROR_ROUTINE_SOUNDS', `Failed to process sound list: ${mappingError.message}`, mappingError));
          }
        }
      });
    });
  }

  /**
   * Plays a routine sound on the specified Alexa device.
   * The sound must be one of the available sounds from getRoutineSoundList().
   *
   * @param {string} deviceSerial - The serial number of the Alexa device.
   * @param {string} soundId - The ID of the sound to play (from getRoutineSoundList).
   * @returns {Promise<any>} A promise that resolves with the result of the sound playback.
   * @throws {AlexaError} If there's an error playing the sound.
   *
   * @example
   * try {
   *   // Get available sounds
   *   const sounds = await echoConnect.getRoutineSoundList();
   *   
   *   // Play the first sound on the device
   *   if (sounds.length > 0) {
   *     const result = await echoConnect.playRoutineSound('G090LF09643202VS', sounds[0].id);
   *     console.log('Sound playback initiated:', result);
   *   }
   * } catch (error) {
   *   console.error('Error playing routine sound:', error.message);
   * }
   */
  async playRoutineSound(deviceSerial, soundId) {
    await this._waitForInit();
    return new Promise((resolve, reject) => {
      try {
        const validSerial = this._validateDeviceSerial(deviceSerial);

        if (!soundId || typeof soundId !== 'string' || soundId.trim().length === 0) {
          this._error('playRoutineSound', 'Sound ID is required and must be a non-empty string');
          reject(new AlexaError('INVALID_SOUND_ID', 'Sound ID is required and must be a non-empty string'));
          return;
        }

        if (!this.alexa || typeof this.alexa.sendSequenceCommand !== 'function') {
          this._error('playRoutineSound', 'sendSequenceCommand method not available on alexa-remote instance');
          reject(new AlexaError('ERROR_SOUND_PLAYBACK', 'sendSequenceCommand method not available on alexa-remote instance'));
          return;
        }

        this._log(`Sending sequence command 'sound' to device ${validSerial} with sound ID: ${soundId}`);

        // Use sendSequenceCommand with 'sound' command type
        this.alexa.sendSequenceCommand(validSerial, 'sound', soundId.trim(), (error, result) => {
          if (error) {
            this._error('playRoutineSound', `Failed to play routine sound: ${error.message || error}`, error);
            reject(new AlexaError('ERROR_SOUND_PLAYBACK', `Failed to play routine sound: ${error.message || error}`, error));
          } else {
            this._log(`Sound playback initiated successfully on device ${validSerial}`);
            resolve(result);
          }
        });
      } catch (validationError) {
        this._error('playRoutineSound', `Validation error: ${validationError.message}`, validationError);
        reject(validationError);
      }
    });
  }

  /**
   * Retrieves player information for a specific device.
   * 
   * @param {string} serial - The serial number of the Alexa device.
   * @returns {Promise<Object>} A promise that resolves with the player information.
   * @example
   * // Get player info for a device
   * const playerInfo = await device.getPlayerInfo('DEVICE_SERIAL_NUMBER');
   * console.log(playerInfo);
   * // Output: { state: 'PLAYING', volume: 50, muted: false, mediaId: 'song123' }
   */
  async getPlayerInfo(serial) {
    await this._waitForInit();
    return new Promise((resolve, reject) => {
      this.alexa.getPlayerInfo(serial, (error, playerInfo) => {
        if (error) {
          const errMsg = error.message || String(error);
          if (errMsg.includes('ExpiredPlayQueueException') || errMsg.includes('QUEUE_EXPIRED') || errMsg.includes('no player')) {
            this._log(`getPlayerInfo: Queue expired or device idle for ${serial}`);
            resolve({
              state: 'IDLE',
              mediaId: null,
              infoText: null,
              mainArt: null
            });
            return;
          }
          this._error('getPlayerInfo', `Error retrieving player info: ${errMsg}`, error);
          reject(new AlexaError('ERROR_PLAYER', error));
        } else {
          this._log('Player info:', playerInfo);
          resolve(playerInfo?.playerInfo || playerInfo || null);
        }
      });
    });
  }

  /**
   * Creates an Alexa notification and sends it to the Alexa service.
   * 
   * @param {string} serial - The serial number or name of the Alexa device.
   * @param {'Reminder' | 'Alarm'} type - The type of notification (e.g., "Reminder", "Alarm").
   * @param {string} label - The label for the notification.
   * @param {*} value - The value for the notification (e.g., time for an alarm).
   * @param {'ON' | 'OFF'} [statu='ON'] - The status of the notification ("ON" or "OFF").
   * @returns {Promise<Object>} A promise that resolves with the response from the Alexa service.
   * 
   * @example
   * createAlexaNotification("G090LF09643202VS", "Reminder", "Take medicine", new Date().getTime() + 3600000, "ON")
   *   .then(response => console.log("Notification created:", response))
   *   .catch(error => console.error("Error creating notification:", error));
   */
  async createAlexaNotification(serial, type, label, value, status = "ON") {
    await this._waitForInit();
    return new Promise((resolve, reject) => {
      // Create the notification object
      const notification = this.alexa.createNotificationObject(
        serial,
        type,
        label,
        value,
        status
      );

      // If the creation of the notification object fails, terminate here
      if (!notification) {
        this._error('createAlexaNotification', 'Unable to create notification object');
        reject(new AlexaError('ERROR_NOTIFICATION', 'Unable to create notification object'));
        return;
      }

      // Use createNotification with a callback
      this.alexa.createNotification(notification, (error, response) => {
        if (error) {
          this._error('createAlexaNotification', `Error creating notification: ${error.message || error}`, error);
          reject(new AlexaError('ERROR_NOTIFICATION', error));
        } else {
          if (response.hasOwnProperty('message') &&
            typeof response.message === 'string' &&
            response.message.toLowerCase().includes('error')) {

            const err = this._extractErrorMessage(response.message);
            this._error('createAlexaNotification', `Error pushing notification: Error: ${err}`);
            reject(new AlexaError('ERROR_NOTIFICATION', 'Error: ' + err));
          } else {

            resolve(response);
          }
        }
      });
    });
  }

  /**
   * Sets the volume of an Echo device, with optional mute state control.
   *
   * @public
   * @async
   * @method setVolumeDevice
   * @param {string} serial - Serial ID of the Echo device (mandatory).
   * @param {number} volume - The volume level to set between 0 and 100 (mandatory).
   * @param {boolean} [muted=false] - Whether the device speaker should be muted (optional, default false).
   * @returns {Promise<Object>} Resolves with the API response when volume is updated.
   * @throws {AlexaError} If validation fails or there is an error setting device volume.
   *
   * @example
   * await echoConnect.setVolumeDevice('ABC123XYZ', 50);
   * @example
   * await echoConnect.setVolumeDevice('ABC123XYZ', 0, true);
   */
  async setVolumeDevice(serial, volume, muted = false) {
    const validSerial = this._validateDeviceSerial(serial);
    const validVolume = this._validateVolumeLevel(volume);
    const isMuted = typeof muted === 'boolean' ? muted : false;

    await this._waitForInit();
    return new Promise((resolve, reject) => {
      this.alexa.setDeviceVolume(validSerial, validVolume, isMuted, (error, result) => {
        if (error) {
          this._error('setVolumeDevice', `Error setting volume: ${error.message || error}`, error);
          reject(new AlexaError('ERROR_VOLUME', error.message || error, error));
        } else {
          if (!this._lastEmittedVolumes) {
            this._lastEmittedVolumes = {};
          }
          this._lastEmittedVolumes[validSerial] = validVolume;
          resolve(result);
        }
      });
    });
  }

  /**
   * Retrieves the volume of a specific Alexa device.
   *
   * @param {string} serial - The serial number of the Alexa device.
   * @returns {Promise<number>} A Promise that resolves with the device's volume.
   * @throws {Error} If an error occurs while retrieving the volume or if the device is not found.
   *
   * @example
   * getVolumeDevice('ABC123XYZ')
   *   .then(volume => console.log(`The device volume is: ${volume}`))
   *   .catch(error => console.error(`Error: ${error.message}`));
   */
  async getVolumeDevice(serial) {
    await this._waitForInit();
    return new Promise((resolve, reject) => {
      this.alexa.getAllDeviceVolumes((err, state) => {
        if (err) {
          this._error('getVolumeDevice', `Error recovering device volume: ${err.message}`);
          reject(new AlexaError('ERROR_VOLUME', `Error recovering device volume: ${err.message}`));
          return;
        }

        const echo = state.volumes.filter(volume => volume.dsn === serial);

        if (echo.length > 0) {
          if (!this._lastEmittedVolumes) {
            this._lastEmittedVolumes = {};
          }
          this._lastEmittedVolumes[serial] = echo[0].speakerVolume;
          resolve(echo[0].speakerVolume);
        } else {
          // Device not found is often temporary after reconnection, log as warning
          this._warn('[EchoConnect:getVolumeDevice] Serial number not found (may be syncing):', serial);
          reject(new AlexaError('ERROR_VOLUME', `Serial number ${serial} not found`));
        }
      });
    });
  }

  /**
   * Sets the display power settings for an Echo device with a screen.
   * Uses the alexa-remote library's specific method for display power control.
   * 
   * @param {string} serial - The serial number of the Echo device.
   * @param {boolean} enabled - Whether the display should be on (true) or off (false).
   * @returns {Promise<Object>} A promise that resolves with the result of the operation.
   * @throws {AlexaError} If there's an error setting the display power settings.
   * 
   * @example
   * // Turn on the display
   * await echoConnect.setDisplayPowerSetting('G090LF09643202VS', true);
   * 
   * // Turn off the display
   * await echoConnect.setDisplayPowerSetting('G090LF09643202VS', false);
   */
  async setDisplayPowerSetting(serial, enabled) {
    const validSerial = this._validateDeviceSerial(serial);

    if (typeof enabled !== 'boolean') {
      this._error('setDisplayPowerSetting', 'Enabled setting must be a boolean');
      throw new AlexaError('INVALID_ENABLED_SETTING', 'Enabled setting must be a boolean');
    }

    await this._waitForInit();
    return new Promise((resolve, reject) => {
      // Use the alexa-remote library's specific method
      this.alexa.setDisplayPowerSetting(validSerial, enabled, (error, result) => {
        if (error) {
          this._error('setDisplayPowerSetting', `Error setting display power: ${error.message || error}`, error);
          reject(new AlexaError('ERROR_DISPLAY_SETTING', `Error setting display power: ${error.message || error}`));
        } else {
          resolve({
            success: true,
            displayPower: enabled ? 'ON' : 'OFF',
            result: result
          });
        }
      });
    });
  }

  /**
   * Gets the current display power settings for an Echo device with a screen.
   * Uses the alexa-remote library's specific method for retrieving display power state.
   * 
   * @param {string} serial - The serial number of the Echo device.
   * @returns {Promise<boolean>} A promise that resolves with the current display power state (true = ON, false = OFF).
   * @throws {AlexaError} If there's an error retrieving the display power settings.
   * 
   * @example
   * // Get current display power state
   * const isDisplayOn = await echoConnect.getDisplayPowerSetting('G090LF09643202VS');
   * console.log('Display is:', isDisplayOn ? 'ON' : 'OFF');
   */
  async getDisplayPowerSetting(serial) {
    const validSerial = this._validateDeviceSerial(serial);

    await this._waitForInit();
    return new Promise((resolve, reject) => {
      // Use the alexa-remote library's specific method
      this.alexa.getDisplayPowerSetting(validSerial, (error, result) => {
        if (error) {
          this._error('getDisplayPowerSetting', `Error getting display power settings: ${error.message || error}`, error);
          reject(new AlexaError('ERROR_DISPLAY_SETTING', `Error getting display power settings: ${error.message || error}`));
        } else {
          // The result is already a boolean from alexa-remote's getDisplayPowerSetting method
          resolve(result);
        }
      });
    });
  }

  /**
   * Initializes the push message connection for Alexa updates.
   *
   * @returns {void}
   *
   * @example
   * initPushMessage();
   * // Listen for connection event:
   * echoConnect.on('pushConnected', () => {
   *   console.log('Push message connection initialized successfully');
   * });
   */
  async initPushMessage() {
    this._log('initPushMessage called!');
    await this._waitForInit();
    this.alexa.initPushConnection();
  }

  /**
   * Checks if the push connection for device status updates is active.
   *
   * @returns {boolean} True if the push connection is active, false otherwise.
   *
   * @example
   * if (isPushConnected()) {
   *   console.log('Push connection is active');
   * } else {
   *   console.log('Push connection is not active');
   * }
   */
  isPushConnected() {
    return Boolean(this.alexa && typeof this.alexa.isPushConnected === 'function' && this.alexa.isPushConnected() === true);
  }

  /**
   * Actively verifies the push connection with HTTP/2 ping.
   * More reliable than isPushConnected() but slower (~100ms).
   * Use this when you need absolute certainty about the connection status.
   *
   * @returns {Promise<boolean>} A promise that resolves to true if the push connection is active and responsive, false otherwise.
   * @throws {AlexaError} If there's an error verifying the connection.
   *
   * @example
   * try {
   *   const isConnected = await echoConnect.verifyPushConnection();
   *   console.log('Push connection verified:', isConnected ? 'Connected' : 'Not connected');
   * } catch (error) {
   *   console.error('Verification failed:', error);
   * }
   */
  async verifyPushConnectionWithPing() {
    await this._waitForInit();
    return new Promise((resolve, reject) => {
      if (!this.alexa || typeof this.alexa.verifyPushConnection !== 'function') {
        this._error('verifyPushConnectionWithPing', 'verifyPushConnection method not available on alexa-remote instance');
        reject(new AlexaError('ERROR_VERIFY_PUSH', 'verifyPushConnection method not available on alexa-remote instance'));
        return;
      }

      this.alexa.verifyPushConnection((isConnected) => {
        this._log(`verifyPushConnection result: ${isConnected}`);
        resolve(isConnected);
      });
    });
  }

  /**
   * Stops receiving push message updates from Alexa devices.
   * Emits a 'pushDisconnected' event when the connection is stopped.
   *
   * @fires pushDisconnected
   *
   * @example
   * stopPushMessage();
   * console.log('Push message updates stopped');
   */
  stopPushMessage() {
    if (this.alexa) {
      if (typeof this.alexa.stop === 'function') {
        this.alexa.stop();
      }
      this.alexa.alexahttp2Push = null;
    }

    this._log('Push message from Echo disconnected manually');

    this.emit('pushDisconnected', false, 'Disconnected by the user');
  }

  /**
   * Disconnects from Alexa, terminates push connections, cancels timeouts,
   * clears all in-memory cookies and credentials, and resets initialization state.
   * 
   * @public
   * @async
   * @function disconnect
   * @returns {Promise<void>}
   * @fires alexaDisconnected
   * @fires pushDisconnected
   * @example
   * await echoConnect.disconnect();
   */
  async disconnect() {
    this._log('disconnect called - stopping push and clearing credentials');

    // 1. Stop push connection
    this.stopPushMessage();

    // 2. Clear alexa-remote internals and timeouts
    if (this.alexa) {
      if (this.alexa.cookieRefreshTimeout) {
        clearTimeout(this.alexa.cookieRefreshTimeout);
        this.alexa.cookieRefreshTimeout = null;
      }
      this.alexa.cookie = null;
      this.alexa.cookieData = null;
      this.alexa.csrf = null;
      this.alexa.macDms = null;
      this.alexa.endpoints = null;
      this.alexa.serialNumbers = {};
    }

    // 3. Reset initialization state
    this._isInitialized = false;
    this._isInitializing = false;
    this._initPromise = null;
    this._resolveInit = null;
    this._rejectInit = null;
    this.echoDevices = [];

    // 4. Emit disconnect event
    this.emit('alexaDisconnected');
  }

  /**
   * Checks if the connection to Alexa is authenticated and ready.
   *
   * @public
   * @async
   * @function isAuthenticated
   * @returns {Promise<boolean>} A promise that resolves to true if authenticated, false otherwise.
   *
   * @example
   * try {
   *   const isAuth = await echoConnect.isAuthenticated();
   *   console.log(isAuth ? 'Authenticated with Alexa' : 'Not authenticated with Alexa');
   * } catch (error) {
   *   console.error('Authentication check failed:', error);
   * }
   */
  async isAuthenticated() {
    // If no active credentials are set in memory, return false immediately
    if (!this.alexa || !this.alexa.cookie || !this.alexa.csrf || this.isCookieEmptyOrNull(this.alexa.cookieData)) {
      this._log('isAuthenticated: No active credentials present in memory');
      return false;
    }

    // Note: Do not use _waitForInit here as isAuthenticated is part of the initialization flow itself
    return new Promise((resolve) => {
      this.alexa.checkAuthentication((authenticated, err) => {
        if (err) {
          this._log(`checkAuthentication: Authentication is invalid or expired (${err.message || String(err)})`);
          resolve(false);
        } else {
          if (authenticated) {
            this._log('Authentication with Alexa is valid');
          } else {
            this._log('Alexa authentication is invalid or has expired');
          }
          resolve(Boolean(authenticated));
        }
      });
    });
  }

  /**
   * Checks if the user is authenticated and if the push connection is active.
   * If authenticated, it checks the push connection status.
   * If the push connection is not active, it initializes the push message.
   * 
   * @returns {Promise<boolean>} - Returns true if push is connected or initialized, false if not authenticated.
   * 
   * @example
   * const result = await myAlexaHandler.checkAuthenticationAndPush();
   * console.log(result); // true or false based on authentication and push connection status
   */
  async checkAuthenticationAndPush(cookieData = this.alexa.cookieData, amazonPage = this.amazonPage) {
    this._log('checkAuthenticationAndPush called - cookieData present:', !this.isCookieEmptyOrNull(cookieData));

    // Ensure _initPromise exists
    if (!this._initPromise) {
      this._initPromise = new Promise((resolve, reject) => {
        this._resolveInit = resolve;
        this._rejectInit = reject;
      });
    }

    if (this.isCookieEmptyOrNull(cookieData)) {
      const error = new AlexaError('ERROR_AUTHENTICATION', 'Cookie data is empty or null');
      if (this._rejectInit) this._rejectInit(error);
      if (this._initPromise) {
        this._initPromise.catch(() => { }); // Prevent unhandled rejection
        this._initPromise = null;
      }
      return false;
    }

    try {
      const authenticated = await this.isAuthenticated();
      if (authenticated) {
        // If authentication is valid, resolve the init promise
        this._isInitialized = true;
        if (this._resolveInit) this._resolveInit();

        // Check if push connection is active
        if (this.isPushConnected()) {
          return true; // Push connection is active
        } else {
          try {
            await this.initPushMessage();
            return true; // Return true after push initializing
          } catch (error) {
            this._error('Error during push service initializing:', error);
            this.emit('pushDisconnected', false, 'Disconnected during authentication check');
            return false;
          }
        }
      } else {
        try {
          await this.initAlexa({
            cookieData: cookieData,
            amazonPage: amazonPage
          });
          return true; // Initialization is successful
        } catch (error) {
          this._error('Error during Alexa initializing:', error?.message);
          this.emit('alexaDisconnected');
          return false; // Authentication is definitely not valid - need a new login
        }
      }
    } catch (err) {
      this._error('Error during authentication check:', err);
      const error = new AlexaError('ERROR_AUTHENTICATION', err);
      if (this._rejectInit) this._rejectInit(error);
      if (this._initPromise) {
        this._initPromise.catch(() => { }); // Prevent unhandled rejection
        this._initPromise = null;
      }
      return false; // Return false in case of error - need a new login
    }
  }

  /**
   * Finds a device by its serial number.
   * @param {string} serial - The serial number of the device to find.
   * @returns {Promise<Object|null>} A promise that resolves to the device object if found, or null if not found or an error occurs.
   * @example
   * findDevice('12345')
   *   .then(device => {
   *     if (device) {
   *       console.log('Device found:', device);
   *     } else {
   *       console.log('Device not found');
   *     }
   *   })
   *   .catch(error => {
   *     console.error('Error:', error);
   *   });
   */
  findDevice(serial) {
    return this.getDevices()
      .then(allDevices => {
        // Find the object with the desired serial number
        const device = allDevices.devices.find(device => device.serialNumber === serial);

        if (device) {
          this._debug(`[EchoConnect:findDevice] Device found: ${device.accountName || serial} (${serial})`);
          return device;
        } else {
          this._error(`[EchoConnect:findDevice] Device not found: ${serial}`);
          return null;
        }
      })
      .catch(error => {
        const alexaError = new AlexaError('ERROR_FIND_DEVICE', `Failed to find device ${serial}: ${error.message || error}`, error);
        this._error('Error during device search:', alexaError.message);
        throw alexaError;
      });
  }

  /**
   * Checks if a device is online based on its serial number.
   *
   * @param {string} serial - The serial number of the device.
   * @returns {Promise<boolean>} A promise that resolves to `true` if the device is online, `false` otherwise.
   * @example
   * const alexaRemote = new AlexaRemote();
   * const serial = 'your_device_serial_here';
   * 
   * alexaRemote.isOnLine(serial)
   *     .then(isOnline => {
   *         if (isOnline) {
   *             console.log(`The device with serial ${serial} is online.`);
   *         } else {
   *             console.log(`The device with serial ${serial} is offline.`);
   *         }
   *     })
   *     .catch(err => {
   *         console.error('Error checking device status:', err);
   *     });
   */
  isOnLine(serial) {
    return new Promise((resolve, reject) => {
      this.findDevice(serial)
        .then(dev => {
          if (dev && (dev.online === true || dev.online === undefined)) {
            resolve(true);
          } else {
            resolve(false);
          }
        })
        .catch(err => {
          reject(new AlexaError('ERROR_ONLINE_CHECK', `Failed to check device online status: ${err.message || err}`, err));
        });
    });
  }

  async getDevices() {
    await this._waitForInit();
    return new Promise((resolve, reject) => {
      this.alexa.getDevices((err, devices) => {
        if (err) {
          reject(new AlexaError('ERROR_DEVICES', `Failed to retrieve devices: ${err.message || err}`, err));
        } else {
          resolve(devices);
        }
      });
    });
  }


  /**
   * Retrieves Echo devices from the list of devices.
   * 
   * @returns {Promise<Array>} A promise that resolves to an array of Echo devices.
   * @example
   * getEchoDevices().then(echoDevices => {
   *   console.log(echoDevices);
   * });
   */
  getEchoDevices() {
    return this.getDevices()
      .then(devices => {
        // Filter devices to include only those that belong to the Echo family
        const echoDevices = devices.devices.filter(device =>
          DEVICE_FAMILIES.ECHO.includes(device.deviceFamily)
        );
        return echoDevices;
      });
  }


  /**
   * Checks if an Echo device with the given serial number exists.
   * 
   * @param {string} serial - The serial number of the Echo device.
   * @returns {Promise<boolean>} A promise that resolves to true if the Echo device exists, otherwise false.
   * @example
   * echoConnect.echoExist('1234567890')
   *   .then(exists => {
   *     if (exists) {
   *       console.log('Echo device exists.');
   *     } else {
   *       console.log('Echo device does not exist.');
   *     }
   *   });
   */
  echoExist(serial) {
    if (this.alexa && this.alexa.serialNumbers && this.alexa.serialNumbers[serial]) {
      return Promise.resolve(true);
    }
    return this.getDevices()
      .then(devices => {
        const combinedFamily = [...DEVICE_FAMILIES.ECHO, ...DEVICE_FAMILIES.GROUP];
        const echoDevices = devices.devices.filter(device =>
          combinedFamily.includes(device.deviceFamily)
        );
        return echoDevices.some(device => device.serialNumber === serial);
      })
      .catch(() => false);
  }

  /**
   * Initializes the Alexa service.
   *
   * @async
   * @param {Object} options - The initialization options.
   * @param {string} [options.cookieData] - The cookie data for authentication.
   * @param {string} [options.amazonPage='amazon.de'] - The Amazon domain to use.
   * @param {boolean} [options.forceToken=false] - Whether to force token refresh.
   * @param {string} [options.closeWindowMessage='You can now close this window.'] - Message to display when closing the authentication window.
   * @param {string} [options.closeWindowImageUrl=''] - URL of the image to display when closing the authentication window.
   * @param {number} [options.retryCount=0] - Number of retry attempts.
   * @param {number} [options.maxRetries=2] - Maximum number of retry attempts.
   * @returns {Promise<Array>} A promise that resolves when initialization is complete with the list of echo devices.
   * @throws {AlexaError} If unable to initialize Alexa after multiple attempts or if there's an error recovering devices.
   * 
   * @fires alexaConnected
   * 
   * @example
   * initAlexa({
   *   cookieData: 'your-cookie-data',
   *   amazonPage: 'amazon.de',
   *   forceToken: true
   * })
   *   .then(() => console.log('Alexa initialized successfully'))
   *   .catch(error => console.error('Initialization failed:', error));
   */
  async initAlexa({
    cookieData,
    amazonPage = 'amazon.de',
    forceToken = false,
    closeWindowMessage = 'You can now close this window.',
    closeWindowImageUrl = '',
    retryCount = 0,
    maxRetries = 2
  } = {}) {

    this._log('initAlexa called!');

    // If already initialized, return immediately
    if (this._isInitialized) {
      return Promise.resolve(this.echoDevices);
    }

    // If already initializing, return the existing promise
    if (this._initPromise && this._isInitializing) {
      return this._initPromise;
    }

    this._isInitializing = true;

    // Set initialization promise if not already present
    if (!this._initPromise) {
      this._initPromise = new Promise((resolve, reject) => {
        this._resolveInit = resolve;
        this._rejectInit = reject;
      });
    }

    // Parameter validation
    if (retryCount < 0 || maxRetries < 0) {
      this._error('initAlexa', 'Retry counts must be non-negative numbers');
      throw new AlexaError('INVALID_PARAMS', 'Retry counts must be non-negative numbers');
    }

    try {
      this.config = this._getAlexaConfig(
        cookieData,
        amazonPage,
        forceToken,
        closeWindowMessage,
        closeWindowImageUrl
      );

      // Stop any previously running proxy server to prevent EADDRINUSE on port 3000
      if (this.config.proxyOnly) {
        await this._stopProxyServer();
      }

      return new Promise((resolve, reject) => {
        this.alexa.init(this.config, async (err) => {
          if (err) {
            await this._handleInitError(err, {
              cookieData, amazonPage, closeWindowMessage,
              closeWindowImageUrl, retryCount, maxRetries
            }, resolve, reject);
          } else {
            await this._handleInitSuccess(resolve, reject);
          }
        });
      });
    } catch (error) {
      throw new AlexaError('ERROR_INIT', 'Failed to initialize Alexa configuration', error);
    }
  }

  /**
   * Handles errors during initialization
   * @private
   */
  async _handleInitError(err, options, resolve, reject) {
    const cookieExist = !this.isCookieEmptyOrNull(options.cookieData);

    if (cookieExist && options.retryCount < options.maxRetries) {
      this._log('Initial authentication attempt failed, retrying with new login proxy...');
      this._log(`Retrying initialization (attempt ${options.retryCount + 1}/${options.maxRetries})`);

      // Reset initialization lock so the recursive call does not deadlock on this._initPromise
      this._isInitializing = false;
      if (this._initPromise) {
        this._initPromise.catch(() => { });
        this._initPromise = null;
      }

      try {
        const result = await this.initAlexa({
          cookieData: '',
          amazonPage: options.amazonPage,
          forceToken: true,
          closeWindowMessage: options.closeWindowMessage,
          closeWindowImageUrl: options.closeWindowImageUrl,
          retryCount: options.retryCount + 1,
          maxRetries: options.maxRetries
        });
        resolve(result);
      } catch (retryError) {
        reject(retryError);
      }
    } else if (!cookieExist) {
      this._log('No existing cookie found - login proxy initialized successfully');
      this._handleNewLogin(reject);
    } else {
      this._error('Error during Alexa initialization:', err?.message);
      const error = new AlexaError('ERROR_INIT', 'Unable to initialize Alexa after multiple attempts', err);
      this._isInitializing = false;
      if (this._rejectInit) this._rejectInit(error);
      if (this._initPromise) {
        this._initPromise.catch(() => { }); // Prevent unhandled rejection
        this._initPromise = null;
      }
      reject(error);
    }
  }

  /**
   * Handles the case when a new login is required
   * @private
   * @param {Function} reject - Promise rejection callback.
   * @returns {void}
   */
  _handleNewLogin(reject) {
    this.newLogIn = true;
    this.loginUrl = `http://${this.config.proxyOwnIp}:${this.config.proxyPort}`;
    this._log(`[EchoConnect:_handleNewLogin] Login proxy server ready at ${this.loginUrl}`);
    const error = new AlexaError('ERROR_INIT', `Token not found. Please connect to: ${this.loginUrl}`);
    this._isInitializing = false;
    if (this._rejectInit) this._rejectInit(error);
    if (this._initPromise) {
      this._initPromise.catch(() => { });
      this._initPromise = null;
    }
    reject(error);
  }

  /**
   * Handles successful initialization
   * @private
   */
  async _handleInitSuccess(resolve, reject) {
    this._log('Alexa initialized successfully');

    try {
      const devices = await new Promise((res, rej) => {
        this.alexa.getDevices((err, devices) => {
          if (err) rej(err);
          else res(devices);
        });
      });

      this._log('Devices recovered');

      const echoDevices = devices.devices.filter(device =>
        DEVICE_FAMILIES.ECHO.includes(device.deviceFamily)
      );

      this._isInitialized = true;
      this._isInitializing = false;
      if (this._resolveInit) this._resolveInit(echoDevices);

      this.emit('alexaConnected', echoDevices);
      resolve(echoDevices);
    } catch (error) {
      this._error('Error recovering devices:', error);
      const alexaError = new AlexaError('ERROR_INIT', 'Failed to recover devices', error);
      this._isInitializing = false;
      if (this._rejectInit) this._rejectInit(alexaError);
      if (this._initPromise) {
        this._initPromise.catch(() => { }); // Prevent unhandled rejection
        this._initPromise = null;
      }
      reject(alexaError);
    }
  }

  /**
   * Checks if the cookie data is empty, null, or an empty JSON object.
   *
   * @param {string} cookieData - The cookie data to check.
   * @returns {boolean} True if the cookie data is empty or null, false otherwise.
   *
   * @example
   * if (isCookieEmptyOrNull(cookieString)) {
   *   console.log('Cookie is empty or null');
   * } else {
   *   console.log('Cookie contains data');
   * }
   */
  isCookieEmptyOrNull(cookieData) {
    // Check if the string is null or undefined
    if (cookieData === null || cookieData === undefined || cookieData === "null") {
      return true;
    }

    // Check if the string is empty or contains only whitespace
    if (typeof cookieData === "string" && cookieData.trim().length === 0) {
      return true;
    }

    try {
      // Try to parse the JSON string
      const jsonObject = JSON.parse(cookieData);

      // Check if the JSON object is empty
      return Object.keys(jsonObject).length === 0;
    } catch (error) {
      // If parsing fails, the string is not valid JSON
      return false;
    }
  }

  /**
   * Opens the default browser to the proxy URL.
   * 
   * @returns {Promise<void>} A promise that resolves when the browser is opened successfully.
   * @throws {Error} If there's an error opening the browser.
   */
  async openBrowser() {
    try {
      const { default: open } = await import('open');
      const url = `http://${this.config.proxyOwnIp}:${this.config.proxyPort}`;
      await open(url);
      this._log('Browser opened successfully!');
    } catch (err) {
      this._log('Error opening browser:', err);
      throw err; // We throw the error to allow the caller to handle it
    }
  }

  /**
   * Resolves the friendly account name for an Echo device given its serial number.
   *
   * @private
   * @method _resolveDeviceName
   * @param {string} serial - The Echo device serial number (mandatory).
   * @returns {string} The friendly device name if found, or the serial number as fallback.
   * @example
   * const name = this._resolveDeviceName('G090XG09948232KQ'); // 'Echo Test'
   */
  _resolveDeviceName(serial) {
    if (!serial || typeof serial !== 'string') {
      return '';
    }

    const fromSerialMap = this.alexa?.serialNumbers?.[serial]?.accountName;
    if (fromSerialMap) {
      return fromSerialMap;
    }

    if (Array.isArray(this.echoDevices)) {
      const found = this.echoDevices.find((device) => device && device.serialNumber === serial);
      if (found?.accountName) {
        return found.accountName;
      }
    }

    return serial;
  }

  /**
   * Cleans a transcribed voice command by trimming extra whitespace and stripping any leading wake word.
   *
   * @private
   * @method _cleanUtteranceCommand
   * @param {string} summary - The raw utterance summary returned by Amazon activity history (mandatory).
   * @param {string} [wakeWord] - Optional custom wake word to strip from the start (optional).
   * @returns {string} The normalized command without a leading wake word.
   * @example
   * const cleaned = this._cleanUtteranceCommand('alexa, che ore sono'); // 'che ore sono'
   */
  _cleanUtteranceCommand(summary, wakeWord = '') {
    if (!summary || typeof summary !== 'string') {
      return '';
    }

    let cleaned = summary.trim().replace(/\s+/g, ' ');
    if (!cleaned) {
      return '';
    }

    const wakeWords = ['alexa', 'echo', 'amazon', 'computer', 'ziggy'];
    if (wakeWord && typeof wakeWord === 'string' && wakeWord.trim().length > 0) {
      const normalizedCustom = wakeWord.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (!wakeWords.includes(wakeWord.trim().toLowerCase())) {
        wakeWords.unshift(normalizedCustom);
      }
    }

    const wakePrefixRegex = new RegExp(`^(?:${wakeWords.join('|')})(?:[,.:;!?]+\\s*|\\s+)`, 'i');
    cleaned = cleaned.replace(wakePrefixRegex, '').trim();
    return cleaned;
  }

  /**
   * Validates device serial number
   * @private
   */
  _validateDeviceSerial(serial) {
    if (!serial || typeof serial !== 'string' || serial.trim().length === 0) {
      this._error('_validateDeviceSerial', 'Device serial number is required and must be a non-empty string');
      throw new AlexaError('INVALID_SERIAL', 'Device serial number is required and must be a non-empty string');
    }
    return serial.trim();
  }

  /**
   * Validates volume level
   * @private
   */
  _validateVolumeLevel(volume) {
    const numVolume = Number(volume);
    if (isNaN(numVolume) || numVolume < 0 || numVolume > 100) {
      this._error('_validateVolumeLevel', 'Volume must be a number between 0 and 100');
      throw new AlexaError('INVALID_VOLUME', 'Volume must be a number between 0 and 100');
    }
    return numVolume;
  }

  /**
   * Determines whether an Alexa device object supports Live View camera streaming.
   *
   * @public
   * @method supportsLiveView
   * @param {Object|null} device - Alexa device metadata returned by getDevices/findDevice (mandatory).
   * @returns {boolean} True when the device advertises the `LIVE_VIEW` capability.
   * @example
   * if (echoConnect.supportsLiveView(device)) {
   *   console.log('Echo Show supports Live View');
   * }
   */
  supportsLiveView(device) {
    return Boolean(
      device &&
      Array.isArray(device.capabilities) &&
      device.capabilities.includes('LIVE_VIEW')
    );
  }

  /**
   * Finds an active Live View sessionId tracked for a given device serial number.
   *
   * @private
   * @method _findLiveViewSessionIdBySerial
   * @param {string} serial - Echo device serial number (mandatory).
   * @returns {string|null} Matching sessionId or null if none is tracked.
   * @example
   * const sid = this._findLiveViewSessionIdBySerial('G090XXXXXXXX0001');
   */
  _findLiveViewSessionIdBySerial(serial) {
    for (const [sessionId, entry] of this._activeLiveViewSessions.entries()) {
      if (entry && entry.serial === serial) {
        return sessionId;
      }
    }
    return null;
  }

  /**
   * Starts the background watchdog timer that closes Live View sessions when Homey stops sending keep-alives.
   *
   * @private
   * @method _ensureLiveViewWatchdog
   * @returns {void}
   * @example
   * this._ensureLiveViewWatchdog();
   */
  _ensureLiveViewWatchdog() {
    if (this._liveViewWatchdogTimer) {
      return;
    }

    this._liveViewWatchdogTimer = setInterval(() => {
      if (this._activeLiveViewSessions.size === 0) {
        this._stopLiveViewWatchdog();
        return;
      }

      const now = Date.now();
      for (const [sessionId, session] of Array.from(this._activeLiveViewSessions.entries())) {
        if (now - session.lastKeepAliveAt > CONFIG.LIVEVIEW_KEEPALIVE_TIMEOUT_MS) {
          this._log(`[EchoConnect:_ensureLiveViewWatchdog] Stopping inactive LiveView session for ${session.serial}`);
          this.stopLiveView(sessionId).catch((err) => {
            this._error('[EchoConnect:_ensureLiveViewWatchdog] Error stopping inactive session:', err.message);
          });
        }
      }
    }, CONFIG.LIVEVIEW_WATCHDOG_INTERVAL_MS);

    if (typeof this._liveViewWatchdogTimer.unref === 'function') {
      this._liveViewWatchdogTimer.unref();
    }
  }

  /**
   * Clears the Live View keep-alive watchdog timer if active.
   *
   * @private
   * @method _stopLiveViewWatchdog
   * @returns {void}
   * @example
   * this._stopLiveViewWatchdog();
   */
  _stopLiveViewWatchdog() {
    if (this._liveViewWatchdogTimer) {
      clearInterval(this._liveViewWatchdogTimer);
      this._liveViewWatchdogTimer = null;
    }
  }

  /**
   * Queries pre-flight Live View readiness (device support, Home Monitoring setting, and camera shutter state).
   *
   * @public
   * @method getLiveViewPreflight
   * @param {string} serial - Echo device serial number (mandatory).
   * @returns {Promise<{ serial: string, supported: boolean, liveViewEnabled: boolean, liveViewRaw: *, privacyShutterClosed: boolean, privacyButtonStateRaw: * }>} Pre-flight state object.
   * @throws {AlexaError} If the serial is invalid, the device is not found, or settings lookup fails.
   * @example
   * const preflight = await echoConnect.getLiveViewPreflight('G090XXXXXXXX0001');
   */
  async getLiveViewPreflight(serial) {
    const validDevice = this._validateDeviceSerial(serial);
    await this._waitForInit();

    const device = await this.findDevice(validDevice);
    if (!device) {
      throw new AlexaError('INVALID_DEVICE', `Echo device not found: ${validDevice}`);
    }

    if (!this.supportsLiveView(device)) {
      return {
        serial: validDevice,
        supported: false,
        liveViewEnabled: false,
        liveViewRaw: null,
        privacyShutterClosed: false,
        privacyButtonStateRaw: null
      };
    }

    const status = await new Promise((resolve, reject) => {
      this.alexa.getDeviceLiveViewStatus(validDevice, (err, res) => {
        if (err) return reject(err);
        return resolve(res);
      });
    });

    return {
      serial: validDevice,
      supported: true,
      liveViewEnabled: Boolean(status && status.liveViewEnabled),
      liveViewRaw: status ? status.liveViewRaw : null,
      privacyShutterClosed: Boolean(status && status.privacyShutterClosed),
      privacyButtonStateRaw: status ? status.privacyButtonStateRaw : null
    };
  }

  /**
   * Lazily instantiates the WebRTC snapshot capture helper on first snapshot request.
   *
   * @private
   * @method _getSnapshotCapture
   * @returns {EchoSnapshotCapture} Initialized EchoSnapshotCapture instance.
   */
  _getSnapshotCapture() {
    if (!this._snapshotCapture) {
      const { EchoSnapshotCapture } = require('./EchoSnapshotCapture');
      this._snapshotCapture = new EchoSnapshotCapture({
        log: (...args) => this._log(...args),
        debug: (...args) => this._debug(...args),
        warn: (...args) => this._warn(...args),
        error: (...args) => this._error(...args)
      });
    }
    return this._snapshotCapture;
  }

  /**
   * Validates device support, Home Monitoring status, and physical shutter state before Live View or snapshot.
   *
   * @private
   * @async
   * @method _assertLiveViewPreflight
   * @param {string} validDevice - Validated Echo serial number (mandatory).
   * @param {string} [contextLabel='startLiveView'] - Log context label (optional).
   * @returns {Promise<Object>} Pre-flight status object from `getLiveViewPreflight`.
   * @throws {AlexaError} When device does not support Live View, Home Monitoring is off, or shutter is closed.
   */
  async _assertLiveViewPreflight(validDevice, contextLabel = 'startLiveView') {
    const preflight = await this.getLiveViewPreflight(validDevice);
    this._debug(
      `[EchoConnect:${contextLabel}] Pre-flight for ${validDevice}: supported=${preflight.supported}, liveView=${preflight.liveViewRaw}, privacyButton=${preflight.privacyButtonStateRaw}`
    );

    if (!preflight.supported) {
      throw new AlexaError('LIVEVIEW_NOT_SUPPORTED', `Device ${validDevice} does not support Live View`);
    }
    if (!preflight.liveViewEnabled) {
      throw new AlexaError('LIVEVIEW_HOME_MONITORING_DISABLED', `Home Monitoring / Live View is disabled on device ${validDevice}`);
    }
    if (preflight.privacyShutterClosed) {
      throw new AlexaError('LIVEVIEW_PRIVACY_SHUTTER_CLOSED', `Privacy shutter is closed on device ${validDevice}`);
    }
    return preflight;
  }

  /**
   * Maps low-level AVS or WebRTC snapshot errors into standardized AlexaError instances.
   *
   * @private
   * @method _mapLiveViewError
   * @param {Error} error - Caught error object (mandatory).
   * @param {string} validDevice - Validated Echo serial number (mandatory).
   * @param {string} [defaultCode='LIVEVIEW_START_FAILED'] - Fallback error code (optional).
   * @returns {AlexaError} Mapped AlexaError ready to throw.
   */
  _mapLiveViewError(error, validDevice, defaultCode = 'LIVEVIEW_START_FAILED') {
    if (error instanceof AlexaError) {
      return error;
    }
    if (
      error &&
      (error.code === 'LIVEVIEW_CAMERA_BUSY' || error.avsCode === 'CAMERA_BUSY')
    ) {
      return new AlexaError(
        'LIVEVIEW_CAMERA_BUSY',
        error.avsMessage || error.message || `Camera on device ${validDevice} is currently busy in another stream`,
        error
      );
    }
    if (
      error &&
      (error.code === 'LIVEVIEW_CAMERA_UNAVAILABLE' ||
        error.avsCode === 'ENDPOINT_UNREACHABLE' ||
        error.avsCode === 'CAMERA_UNREACHABLE' ||
        error.avsCode === 'MEDIA_SOURCE_TURNED_OFF' ||
        error.avsCode === 'CAMERA_IN_PRIVACY_MODE' ||
        error.avsCode === 'CAMERA_IN_DND_MODE' ||
        error.avsCode === 'MEDIA_SOURCE_NOT_FOUND' ||
        error.avsCode === 'MEDIA_SOURCE_ASLEEP' ||
        error.avsCode === 'BATTERY_LEVEL_TOO_LOW')
    ) {
      return new AlexaError(
        'LIVEVIEW_CAMERA_UNAVAILABLE',
        error.avsMessage || error.message || `Camera on device ${validDevice} appears turned off or covered`,
        error
      );
    }
    if (error && error.code === 'LIVEVIEW_SNAPSHOT_TIMEOUT') {
      return new AlexaError(
        'LIVEVIEW_SNAPSHOT_TIMEOUT',
        error.message || `Timed out capturing snapshot from device ${validDevice}`,
        error
      );
    }
    if (error && error.code === 'LIVEVIEW_SNAPSHOT_FAILED') {
      return new AlexaError(
        'LIVEVIEW_SNAPSHOT_FAILED',
        error.message || `Failed capturing snapshot from device ${validDevice}`,
        error
      );
    }
    return new AlexaError(defaultCode, `Live View operation failed on device ${validDevice}: ${error ? (error.message || error) : 'Unknown error'}`, error);
  }

  /**
   * Negotiates an AVS Live View WebRTC session for an Echo Show device after running pre-flight checks.
   *
   * @public
   * @method startLiveView
   * @param {string} serial - Echo device serial number (mandatory).
   * @param {string} offerSdp - WebRTC SDP offer generated by Homey VideoWebRTC (mandatory).
   * @param {Object} [options={}] - Optional negotiation parameters passed through to alexa-remote (optional).
   * @returns {Promise<{ sessionId: string, correlationToken: string, answerSdp: string, iceServers: Array<Object>, endpointId: string }>} Negotiated session payload.
   * @throws {AlexaError} When pre-flight validation fails or AVS negotiation errors.
   * @example
   * const session = await echoConnect.startLiveView('G090XXXXXXXX0001', offerSdp);
   */
  async startLiveView(serial, offerSdp, options = {}) {
    const validDevice = this._validateDeviceSerial(serial);
    if (!offerSdp || typeof offerSdp !== 'string') {
      throw new AlexaError('LIVEVIEW_INVALID_OFFER', 'Valid SDP offer is required to start Live View');
    }

    await this._assertLiveViewPreflight(validDevice, 'startLiveView');

    // Stop any previous active stream on the same Echo before initiating a new one
    const existingSessionId = this._findLiveViewSessionIdBySerial(validDevice);
    if (existingSessionId) {
      this._log(`[EchoConnect:startLiveView] Closing previous active session for ${validDevice} before starting new stream`);
      await this.stopLiveView(existingSessionId).catch((err) => {
        this._warn('[EchoConnect:startLiveView] Failed stopping prior LiveView session:', err.message);
      });
    }

    try {
      const result = await new Promise((resolve, reject) => {
        this.alexa.startLiveView(validDevice, offerSdp, options, (err, res) => {
          if (err) return reject(err);
          return resolve(res);
        });
      });

      if (!result || !result.sessionId || !result.answerSdp) {
        throw new Error('Incomplete AVS LiveView start response');
      }

      const now = Date.now();
      this._activeLiveViewSessions.set(result.sessionId, {
        sessionId: result.sessionId,
        serial: validDevice,
        startedAt: now,
        lastKeepAliveAt: now
      });
      this._ensureLiveViewWatchdog();

      this._log(`[EchoConnect:startLiveView] Live View WebRTC session active for ${validDevice} (endpoint=${result.endpointId})`);
      return result;
    } catch (error) {
      this._error('[EchoConnect:startLiveView] Live View negotiation failed:', error.message || error);
      throw this._mapLiveViewError(error, validDevice, 'LIVEVIEW_START_FAILED');
    }
  }

  /**
   * Captures a single on-demand JPEG snapshot from a compatible Echo Show camera via an ephemeral
   * WebRTC session without disrupting any concurrently running Homey UI Live View stream.
   *
   * @public
   * @async
   * @method captureLiveViewSnapshot
   * @param {string} serial - Echo device serial number (mandatory).
   * @param {Object} [options={}] - Optional snapshot overrides (`timeoutMs`, `jpegQuality`) (optional).
   * @returns {Promise<{ buffer: Buffer, width: number, height: number, durationMs: number, avgLuma: number, minY: number, maxY: number, framesDecoded: number, totalRtpPackets: number, naluFormatUsed: string }>} Snapshot JPEG buffer and capture telemetry.
   * @throws {AlexaError} When pre-flight validation fails, shutter is closed, camera is busy, or capture times out.
   * @example
   * const snapshot = await echoConnect.captureLiveViewSnapshot('G090XXXXXXXX0001');
   */
  async captureLiveViewSnapshot(serial, options = {}) {
    const validDevice = this._validateDeviceSerial(serial);
    await this._assertLiveViewPreflight(validDevice, 'captureLiveViewSnapshot');

    const snapshotCapture = this._getSnapshotCapture();
    const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : CONFIG.SNAPSHOT_TIMEOUT_MS;
    const jpegQuality = typeof options.jpegQuality === 'number' ? options.jpegQuality : CONFIG.SNAPSHOT_JPEG_QUALITY;
    let remoteStopped = false;

    this._log(`[EchoConnect:captureLiveViewSnapshot] Capturing snapshot for ${validDevice}`);

    try {
      const result = await snapshotCapture.captureSnapshot({
        timeoutMs,
        jpegQuality,
        startSession: (createOfferFn) => new Promise((resolve, reject) => {
          this.alexa.startLiveView(validDevice, createOfferFn, { postAnswerGraceMs: 0 }, (err, res) => {
            if (err) {
              remoteStopped = true; // AvsLiveViewClient.startSession cleans up on internal error
              return reject(err);
            }
            return resolve(res);
          });
        }),
        stopSession: (sessionId) => {
          if (!sessionId || remoteStopped || !this.alexa || typeof this.alexa.stopLiveView !== 'function') {
            return Promise.resolve();
          }
          return new Promise((resolve) => {
            this.alexa.stopLiveView(sessionId, (err) => {
              if (err) {
                this._warn('[EchoConnect:captureLiveViewSnapshot] Ephemeral stopLiveView warning:', err.message);
              }
              resolve();
            });
          });
        },
        subscribeSessionEvents: (targetSessionId, onAbort) => {
          if (!this.alexa || typeof this.alexa.on !== 'function') {
            return () => {};
          }
          const handleFailure = (info) => {
            if (!info || (info.sessionId && info.sessionId !== targetSessionId)) {
              return;
            }
            remoteStopped = true;
            onAbort(info);
          };
          const handleStopped = (info) => {
            if (!info || info.sessionId !== targetSessionId) {
              return;
            }
            remoteStopped = true;
            onAbort(info);
          };
          this.alexa.on('liveview-session-failure', handleFailure);
          this.alexa.on('liveview-session-stopped', handleStopped);
          return () => {
            this.alexa.removeListener('liveview-session-failure', handleFailure);
            this.alexa.removeListener('liveview-session-stopped', handleStopped);
          };
        }
      });

      this._log(
        `[EchoConnect:captureLiveViewSnapshot] Snapshot captured for ${validDevice}: ${result.width}x${result.height}, ${result.buffer.length} bytes, ${result.durationMs}ms (format=${result.naluFormatUsed}, avgLuma=${result.avgLuma})`
      );
      return result;
    } catch (error) {
      this._error('[EchoConnect:captureLiveViewSnapshot] Snapshot capture failed:', error.message || error);
      throw this._mapLiveViewError(error, validDevice, 'LIVEVIEW_SNAPSHOT_FAILED');
    }
  }

  /**
   * Refreshes the keep-alive timestamp for an active Live View session so the watchdog keeps it open.
   *
   * @public
   * @method keepLiveViewAlive
   * @param {string} sessionId - Active AVS sessionId (mandatory).
   * @returns {boolean} True if a tracked session matched and was refreshed.
   * @example
   * echoConnect.keepLiveViewAlive(streamId);
   */
  keepLiveViewAlive(sessionId) {
    if (!sessionId || typeof sessionId !== 'string') {
      return false;
    }
    const entry = this._activeLiveViewSessions.get(sessionId);
    if (!entry) {
      return false;
    }
    entry.lastKeepAliveAt = Date.now();
    this._debug(`[EchoConnect:keepLiveViewAlive] Refreshed keep-alive for ${entry.serial}`);
    return true;
  }

  /**
   * Stops an active Live View session by AVS sessionId or Echo device serial number.
   *
   * @public
   * @method stopLiveView
   * @param {string} sessionIdOrSerial - Active AVS sessionId or Echo device serial number (mandatory).
   * @returns {Promise<void>} Resolves once AVS stop signaling has been sent.
   * @example
   * await echoConnect.stopLiveView(streamId);
   */
  async stopLiveView(sessionIdOrSerial) {
    if (!sessionIdOrSerial || typeof sessionIdOrSerial !== 'string') {
      return;
    }

    let sessionId = sessionIdOrSerial;
    if (!this._activeLiveViewSessions.has(sessionId)) {
      const bySerial = this._findLiveViewSessionIdBySerial(sessionIdOrSerial);
      if (bySerial) {
        sessionId = bySerial;
      } else {
        // Session already stopped (e.g. remote StopLiveView or watchdog cleanup)
        return;
      }
    }

    this._activeLiveViewSessions.delete(sessionId);
    if (this._activeLiveViewSessions.size === 0) {
      this._stopLiveViewWatchdog();
    }

    if (!this.alexa || typeof this.alexa.stopLiveView !== 'function') {
      return;
    }

    await new Promise((resolve) => {
      this.alexa.stopLiveView(sessionId, (err) => {
        if (err) {
          this._warn('[EchoConnect:stopLiveView] AVS stopLiveView warning:', err.message);
        }
        resolve();
      });
    });
  }

  /**
   * Cleans up all resources and closes connections
   */
  destroy() {
    this._log('Destroying EchoConnect instance...');

    this._stopLiveViewWatchdog();

    const activeIds = Array.from(this._activeLiveViewSessions.keys());
    for (const sessionId of activeIds) {
      this.stopLiveView(sessionId).catch((err) => {
        this._warn('[EchoConnect:destroy] Failed stopping LiveView session:', err.message);
      });
    }

    // Disconnect push if connected
    if (this.isPushConnected()) {
      this.stopPushMessage();
    } else if (this.alexa && typeof this.alexa.stop === 'function') {
      this.alexa.stop();
    }

    // Remove all listeners
    this.removeAllListeners();

    this._log('EchoConnect instance destroyed');
  }

}

module.exports = {
  EchoConnect,
  AlexaError
};