'use strict';

const Homey = require('homey');
const crypto = require('crypto');
const { EchoConnect } = require('./lib/EchoConnect')
const { TaskScheduler } = require('./lib/TaskScheduler');
const LogManager = require('./lib/LogManager');


class EchoApp extends Homey.App {

  // Configuration constants
  static SCHEDULER_INTERVAL = 8 * 60 * 60 * 1000; // 8 hours

  /**
   * Returns the active LogManager instance.
   *
   * @public
   * @returns {LogManager|null} Active LogManager instance or null if uninitialized.
   * @example
   * const logManager = this.homey.app.getLogManager();
   */
  getLogManager() {
    return this._logManager || null;
  }

  /**
   * Formats arbitrary log arguments into a single string.
   *
   * @private
   * @param {Array<*>} args - Arguments passed to log/error methods (mandatory).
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
   * Handles live updates to logging settings without requiring an application restart.
   *
   * @private
   * @param {string} key - The updated settings key (mandatory).
   * @returns {void}
   */
  _handleSettingsChange(key) {
    if (!this._logManager) {
      return;
    }

    if (key === 'debug_logging_enabled') {
      const enabled = this.homey.settings.get('debug_logging_enabled') === true;
      this._logManager.setDebugEnabled(enabled);
    } else if (key === 'debug_log_level') {
      const level = this.homey.settings.get('debug_log_level');
      this._logManager.setLogLevel(level);
    }
  }

  /**
   * Overrides Homey.App.log to mirror app logs to LogManager when diagnostic logging is enabled.
   *
   * @public
   * @param {...*} args - Values to log (mandatory).
   * @returns {void}
   * @example
   * this.log('[EchoApp:onInit] Application initialized');
   */
  log(...args) {
    super.log(...args);
    if (this._logManager && this._logManager.isDebugEnabled()) {
      this._logManager.writeLog('INFO', 'EchoApp', this._formatLogArgs(args), { mirrorConsole: false });
    }
  }

  /**
   * Overrides Homey.App.error to persist error entries in LogManager when diagnostic logging is enabled.
   *
   * @public
   * @param {...*} args - Error values to log (mandatory).
   * @returns {void}
   * @example
   * this.error('[EchoApp:onInit] Unexpected error:', error.message);
   */
  error(...args) {
    super.error(...args);
    if (this._logManager && this._logManager.isDebugEnabled()) {
      this._logManager.writeLog('ERROR', 'EchoApp', this._formatLogArgs(args), { mirrorConsole: false });
    }
  }


  /**
   * Method to obtain a unique ID for the installation.
   * Generates and saves the ID in settings the first time it is called.
   * @returns {string} The unique ID for this specific installation.
   */
  _getInstallUniqueId() {
    // Check if the ID is already saved in settings
    let uniqueId = this.homey.settings.get('installUniqueId');

    if (uniqueId) {
      this.log('Installation ID found in settings (previously used).');
      return uniqueId;
    }

    // if the ID is not present (first run), generate a new one
    // We use a UUID v4, which is universally accepted as a random unique ID.
    uniqueId = crypto.randomUUID();

    this.log(`Generated new unique ID: ${uniqueId}`);

    // Save the newly generated ID in settings
    // ManagerSettings (this.homey.settings) persists data locally.
    this.homey.settings.set('installUniqueId', uniqueId);

    return uniqueId;
  }


  _registerAlexaListener() {
    this.echoConnect.on('deviceActivity', (activityData) => {
      this._handleDeviceActivity(activityData).catch((error) => {
        this.error('[EchoApp:_registerAlexaListener] Error in _handleDeviceActivity:', error.message || error);
      });
    });

    this.echoConnect.on('pushDisconnected', (willReconnect, reason) => {
      this.log('[registerAlexaListener] pushDisconnected listener - willReconnect:', willReconnect);

      if (!willReconnect) {
        const devices = this.homey.drivers.getDriver('echo').getDevices();

        devices.forEach((device, index) => {
          this.log('App - pushDisconnected listener - Try to disable', device.getName());

          device.setUnavailable().catch(this.error);
        });
      }
    });

    this.echoConnect.on('alexaConnected', async (echoDevices) => {
      this.log('[registerAlexaListener] alexaConnected listener - Initialization completed - devices found:', echoDevices.length);

      // Enable all devices when Alexa is successfully connected
      this.disableAllDevices = false;

      const isPushConnected = this.echoConnect.isPushConnected();
      this.log('[registerAlexaListener] alexaConnected listener - isPushConnected: ', isPushConnected);

      if (isPushConnected === false) {
        this.log('[registerAlexaListener] alexaConnected listener - initPushMessage called!')
        this.echoConnect.initPushMessage();
      }



      // Execute callback if it has been set
      if (this.alexaConnectedCallback) {
        this.alexaConnectedCallback(echoDevices);
      }
    });

    this.echoConnect.on('alexaDisconnected', async () => {
      this.log('[registerAlexaListener] alexaDisconnected listener');

      this.homey.notifications.createNotification({
        excerpt: this.homey.__("error.alexaDisconnected"),
      }).catch(this.error);

      const alexaDisconnectTrigger = this.homey.flow.getTriggerCard('alexa-disconnect');
      await alexaDisconnectTrigger.trigger();
    });

    this.echoConnect.on('cookieGenerated', (newLogIn, cookieData) => {
      this.log('[registerAlexaListener] cookieGenerated listener - saving new cookie on settings');

      this.homey.settings.set('cookie', cookieData);
    });
  }

  async _syncAllDevices(forceUnavailable = false, unavailableMessage = null) {
    try {
      const devices = this.homey.drivers.getDriver('echo').getDevices();

      for (const device of devices) {
        try {
          if (forceUnavailable) {
            // Force all devices as unavailable (e.g. authentication issues)
            this.log(`[syncAllDevices] Forcing device ${device.getName()} unavailable: ${unavailableMessage}`);
            await device.setUnavailable(unavailableMessage).catch(this.error);
            //await device.setStoreValue('lastIsOnline', false).catch(this.error);
            continue;
          }

          // Check the actual status of the device
          const serial = device.getData().id;
          const prevOnline = device.getStoreValue('lastIsOnline');
          const isOnline = await this.echoConnect.isOnLine(serial);
          const deviceAvailable = device.getAvailable();

          this.log(`[syncAllDevices] Checking device ${device.getName()} - available: ${deviceAvailable} - lastIsOnline: ${prevOnline} - isOnline: ${isOnline}`);

          if (prevOnline === undefined) {
            // First synchronization: set status without trigger
            if (isOnline) {
              this.log(`[syncAllDevices] Device ${device.getName()} is online.`);
              await device.setAvailable().catch(this.error);
            } else {
              this.log(`[syncAllDevices] Device ${device.getName()} is offline.`);
              await device.setUnavailable(this.homey.__("error.offline")).catch(this.error);
            }
          } else if (prevOnline !== isOnline) {
            // State change: update and activate triggers
            if (isOnline) {
              this.log(`[syncAllDevices] Device ${device.getName()} changed to online.`);
              await device.setAvailable().catch(this.error);
              const onlineStateTrigger = device.homey.flow.getDeviceTriggerCard('state-online');
              await onlineStateTrigger.trigger(device);
            } else {
              this.log(`[syncAllDevices] Device ${device.getName()} changed to offline.`);
              await device.setUnavailable(this.homey.__("error.offline")).catch(this.error);
              const offlineStateTrigger = device.homey.flow.getDeviceTriggerCard('state-offline');
              await offlineStateTrigger.trigger(device);
            }
          } else {
            // No state change: check consistency
            if (isOnline && !deviceAvailable) {
              this.log(`[syncAllDevices] Device ${device.getName()} is online but marked as unavailable. Fixing...`);
              await device.setAvailable().catch(this.error);
            } else if (!isOnline && deviceAvailable) {
              this.log(`[syncAllDevices] Device ${device.getName()} is offline but marked as available. Fixing...`);
              await device.setUnavailable(this.homey.__("error.offline")).catch(this.error);
            }
          }

          // Save the current state
          await device.setStoreValue('lastIsOnline', isOnline).catch(this.error);
        } catch (error) {
          this.error(`[syncAllDevices] Error handling device ${device.getName()}:`, error);
        }
      }
    } catch (error) {
      this.error('[syncAllDevices] Error:', error);
    }
  }


  setAlexaConnectedCallback(callback) {
    this.alexaConnectedCallback = callback;
  }

  /**
   * onInit is called when the app is initialized.
   */
  async onInit() {
    this.log('[onInit] MyApp has been initialized');


    const installationId = this._getInstallUniqueId();
    this.log('[onInit] Installation ID:', installationId);

    // Initialize LogManager (handles migrations, live settings, and async file rotation)
    this._logManager = new LogManager(this.homey, {
      appVersion: this.manifest?.version,
      homeyVersion: this.homey.version
    });

    this._onSettingsChanged = (key) => this._handleSettingsChange(key);
    this.homey.settings.on('set', this._onSettingsChanged);

    if (this._logManager.isDebugEnabled()) {
      this.log(`[EchoApp:onInit] LogManager initialized at level ${this._logManager.getLogLevel()}`);
    }

    this.echoConnect = new EchoConnect(
      this._logManager,
      installationId
    );

    this.lastEchoInteraction = null;

    this.alexaCalledToken = null;
    this.alexaCalledNameToken = null;
    this.alexaLastCommandToken = null;
    this.alexaLastResponseToken = null;

    this._registerAlexaListener();

    const cookieData = this.homey.settings.get('cookie');
    let amazonPage = this.homey.settings.get('amazonPage');
    if (amazonPage === null || amazonPage === undefined || amazonPage === '') {
      amazonPage = 'amazon.de';
      this.homey.settings.set('amazonPage', amazonPage);
    }

    this.disableAllDevices = false;

    // Create a TaskScheduler instance
    this.scheduler = new TaskScheduler(
      this.homey,                     // Pass the Homey object to the TaskScheduler to use homey.setTimeout() and homey.clearTimeout()
      async () => {
        this.log("[onInit] Scheduler: Task started");

        try {
          const currentCookie = this.homey.settings.get('cookie');
          const currentAmazonPage = this.homey.settings.get('amazonPage') || 'amazon.de';
          const isConnected = await this.echoConnect.checkAuthenticationAndPush(currentCookie, currentAmazonPage);

          if (isConnected) {
            this.log('[onInit] Scheduler: Alexa is connected');
            await this._syncAllDevices();
          } else {
            this.error('[onInit] Scheduler: Alexa is not connected');
            await this._syncAllDevices(true, this.homey.__("error.authenticationIssues"));
          }
        } catch (error) {
          switch (error?.code) {
            case 'ERROR_INIT':
            case 'ERROR_PUSH':
            case 'ERROR_AUTHENTICATION':
              this.error(`[onInit] Scheduler: Authentication - ${error?.message}`);
              await this._syncAllDevices(true, this.homey.__("error.authenticationIssues"));
              break;

            default:
              this.error('[onInit] Scheduler: Generic Error:', error);
              await this._syncAllDevices(true, this.homey.__("error.generic"));
              break;
          }
        }

        this.log("[onInit] Scheduler: Task finished.");
      },                              // Define an asynchronous task
      EchoApp.SCHEDULER_INTERVAL,     // Set scheduler interval (8 hours)
      this._logManager);              // Pass LogManager instance for unified live logging

    // Start the scheduler
    this.scheduler.start();

    this.log('[onInit] isCookieEmptyOrNull:', this.echoConnect.isCookieEmptyOrNull(cookieData));

    try {
      await this._initFlowCards();

      const isConnected = await this.echoConnect.checkAuthenticationAndPush(cookieData, amazonPage);

      if (isConnected) {
        this.log('[onInit] Alexa is connected');
        this.disableAllDevices = false;
      } else {
        this.error('[onInit] Alexa is not connected');
        this.disableAllDevices = true;
      }
    } catch (error) {
      switch (error?.code) {
        case 'ERROR_INIT':
        case 'ERROR_PUSH':
        case 'ERROR_AUTHENTICATION':
          this.error(`[onInit] Authentication - ${error?.message}`);
          this.disableAllDevices = true;
          throw new Error(this.homey.__("error.authenticationIssues"));

        default:
          this.error('[onInit] Generic Error:', error);
          this.disableAllDevices = true;
          throw new Error(this.homey.__("error.generic"));
      }
    }
  }

  /**
   * Initializes global Flow tokens, trigger cards, condition cards, and action cards.
   *
   * @private
   * @async
   * @method _initFlowCards
   * @returns {Promise<void>} Resolves when all Flow entities and listeners are initialized.
   * @example
   * await this._initFlowCards();
   */
  async _initFlowCards() {
    this.alexaCalledToken = await this.homey.flow.createToken('alexa_called_token', {
      type: 'string',
      title: this.homey.__('flow.tokens.alexaCalledBy')
    });
    this.alexaCalledNameToken = await this.homey.flow.createToken('alexa_called_name_token', {
      type: 'string',
      title: this.homey.__('flow.tokens.alexaCalledByName')
    });
    this.alexaLastCommandToken = await this.homey.flow.createToken('alexa_last_command_token', {
      type: 'string',
      title: this.homey.__('flow.tokens.alexaLastCommand')
    });
    this.alexaLastResponseToken = await this.homey.flow.createToken('alexa_last_response_token', {
      type: 'string',
      title: this.homey.__('flow.tokens.alexaLastResponse')
    });

    this.echoActivityTrigger = this.homey.flow.getDeviceTriggerCard('echo-activity');
    this.anyEchoActivityTrigger = this.homey.flow.getTriggerCard('any-echo-activity');

    this.echoCommandMatchedTrigger = this.homey.flow.getDeviceTriggerCard('echo-command-matched');
    this.echoCommandMatchedTrigger.registerRunListener((args, state) => this._matchesCommandFilter(args, state));

    this.anyEchoCommandMatchedTrigger = this.homey.flow.getTriggerCard('any-echo-command-matched');
    this.anyEchoCommandMatchedTrigger.registerRunListener((args, state) => this._matchesCommandFilter(args, state));

    this.isLastCalledEchoCondition = this.homey.flow.getConditionCard('is-last-called-echo');
    this.isLastCalledEchoCondition.registerRunListener(async (args) => {
      const deviceSerial = args?.device?.getData?.()?.id;
      return Boolean(deviceSerial && this.lastEchoInteraction?.serial === deviceSerial);
    });

    this.replyToLastEchoActionCard = this.homey.flow.getActionCard('reply-to-last-echo');
    this.replyToLastEchoActionCard.registerRunListener(async (args) => {
      const targetSerial = this.lastEchoInteraction?.serial;
      if (!targetSerial) {
        this.error('[EchoApp:replyToLastEcho] No recent Echo interaction found');
        throw new Error(this.homey.__('error.noLastEchoCalled'));
      }

      const message = args?.message;
      const speakType = args?.['type-speak'] || 'speak';

      this.log(`[EchoApp:replyToLastEcho] Sending ${speakType} reply to last called Echo ${targetSerial}`);

      try {
        await this.echoConnect.speakEcho(targetSerial, message, speakType);
        this.log(`[EchoApp:replyToLastEcho] Reply sent successfully to ${targetSerial}`);
      } catch (error) {
        this.error('[EchoApp:replyToLastEcho] Error sending reply command:', error.message || error);

        switch (error?.code) {
          case 'INVALID_SERIAL':
            throw new Error(this.homey.__('error.invalidSerial'));
          case 'TEXT_TOO_LONG':
            throw new Error(this.homey.__('error.textTooLong'));
          case 'INVALID_MESSAGE':
            throw new Error(this.homey.__('error.invalidMessage'));
          case 'ERROR_SPEAK':
            throw new Error(this.homey.__('error.speakCommand'));
          default: {
            const errorDescription = error?.message || 'Unknown error';
            throw new Error(`${this.homey.__('error.generic')}: ${errorDescription}`);
          }
        }
      }
    });

    this.sendEchoMessageActionCard = this.homey.flow.getActionCard('send-echo-message');
    this.sendEchoMessageActionCard.registerRunListener(async (args) => {
      const message = args?.message;
      this.log('[EchoApp:sendEchoMessage] Sending yellow-ring Echo message');

      try {
        await this.echoConnect.sendEchoMessage(message);
        this.log('[EchoApp:sendEchoMessage] Yellow-ring Echo message sent successfully');
      } catch (error) {
        this.error('[EchoApp:sendEchoMessage] Error sending yellow-ring Echo message:', error.message || error);

        switch (error?.code) {
          case 'INVALID_MESSAGE':
            throw new Error(this.homey.__('error.invalidMessage'));
          case 'TEXT_TOO_LONG':
            throw new Error(this.homey.__('error.messageTooLong'));
          case 'COMMS_NOT_AVAILABLE':
            throw new Error(this.homey.__('error.commsNotAvailable'));
          case 'ERROR_SEND_MESSAGE':
            throw new Error(this.homey.__('error.sendMessageFailed'));
          default: {
            const errorDescription = error?.message || 'Unknown error';
            throw new Error(`${this.homey.__('error.generic')}: ${errorDescription}`);
          }
        }
      }
    });

    this.log('[EchoApp:_initFlowCards] Global tokens and Flow cards initialized successfully');
  }

  /**
   * Finds a paired Echo Homey.Device instance matching the given serial number.
   *
   * @private
   * @method _findPairedEchoDevice
   * @param {string} serial - The Echo device serial number (mandatory).
   * @returns {Object|null} The Homey Echo device instance, or null if not paired or driver unavailable.
   * @example
   * const device = this._findPairedEchoDevice('G090XG09948232KQ');
   */
  _findPairedEchoDevice(serial) {
    if (!serial) {
      return null;
    }

    try {
      const devices = this.homey.drivers.getDriver('echo').getDevices();
      return devices.find((device) => device.getData().id === serial) || null;
    } catch (error) {
      return null;
    }
  }

  /**
   * Checks whether an Echo voice interaction matches a command filter Flow card argument set.
   *
   * @private
   * @method _matchesCommandFilter
   * @param {Object} args - The Flow trigger card arguments (`match_type`, `query`) (mandatory).
   * @param {Object} state - The trigger run state (`command`, `cleanCommand`) (mandatory).
   * @returns {boolean} True if the command matches the configured filter, false otherwise.
   * @example
   * const matched = this._matchesCommandFilter({ match_type: 'contains', query: 'jarvis' }, { cleanCommand: 'ask jarvis' });
   */
  _matchesCommandFilter(args, state) {
    const query = (args?.query || '').trim().toLowerCase();
    if (!query) {
      return false;
    }

    const cleanCandidate = (state?.cleanCommand || '').trim().toLowerCase();
    const rawCandidate = (state?.command || '').trim().toLowerCase();
    const candidate = cleanCandidate || rawCandidate;
    if (!candidate) {
      return false;
    }

    switch (args?.match_type) {
      case 'equals':
        return candidate === query || (rawCandidate.length > 0 && rawCandidate === query);
      case 'startsWith':
        return candidate.startsWith(query) || (rawCandidate.length > 0 && rawCandidate.startsWith(query));
      case 'contains':
      default:
        return candidate.includes(query) || (rawCandidate.length > 0 && rawCandidate.includes(query));
    }
  }

  /**
   * Handles verified Level 2 deviceActivity events: updates state/tokens and fires Flow triggers for the responding Echo device.
   *
   * @private
   * @async
   * @method _handleDeviceActivity
   * @param {Object} activityData - Activity payload emitted by EchoConnect (mandatory).
   * @returns {Promise<void>} Resolves when state, tokens, and Flow triggers have been processed.
   * @example
   * await this._handleDeviceActivity({ deviceSerial: 'G090XG09948232KQ', command: 'che ore sono' });
   */
  async _handleDeviceActivity(activityData) {
    const serial = activityData?.deviceSerial;
    if (!serial) {
      this.log('[EchoApp:_handleDeviceActivity] deviceSerial not found in activityData');
      return;
    }

    const deviceName = activityData.deviceName || serial;
    const command = activityData.command || '';
    const cleanCommand = activityData.cleanCommand || command;
    const response = activityData.response || '';
    const domain = activityData.domain || '';
    const intent = activityData.intent || '';

    this.lastEchoInteraction = {
      serial,
      name: deviceName,
      command,
      cleanCommand,
      response,
      domain,
      intent,
      timestamp: activityData.timestamp || Date.now()
    };

    const tokenUpdates = [];
    if (this.alexaCalledToken) {
      tokenUpdates.push(this.alexaCalledToken.setValue(serial));
    }
    if (this.alexaCalledNameToken) {
      tokenUpdates.push(this.alexaCalledNameToken.setValue(deviceName));
    }
    if (this.alexaLastCommandToken) {
      tokenUpdates.push(this.alexaLastCommandToken.setValue(cleanCommand));
    }
    if (this.alexaLastResponseToken) {
      tokenUpdates.push(this.alexaLastResponseToken.setValue(response));
    }

    const tokenResults = await Promise.allSettled(tokenUpdates);
    tokenResults.forEach((res) => {
      if (res.status === 'rejected') {
        this.error('[EchoApp:_handleDeviceActivity] Error updating global token:', res.reason);
      }
    });

    const pairedDevice = this._findPairedEchoDevice(serial);

    this.log(`[EchoApp:_handleDeviceActivity] Received activity for ${deviceName} (${serial}) - domain=${domain || 'N/A'}, intent=${intent || 'N/A'}`);

    const deviceTokens = {
      command,
      clean_command: cleanCommand,
      response,
      domain,
      intent
    };

    const appTokens = {
      device_name: deviceName,
      device_serial: serial,
      command,
      clean_command: cleanCommand,
      response,
      domain,
      intent
    };

    const filterState = {
      command,
      cleanCommand
    };

    const triggerPromises = [];

    if (pairedDevice) {
      if (this.echoActivityTrigger) {
        triggerPromises.push(this.echoActivityTrigger.trigger(pairedDevice, deviceTokens));
      }
      if (this.echoCommandMatchedTrigger) {
        triggerPromises.push(this.echoCommandMatchedTrigger.trigger(pairedDevice, deviceTokens, filterState));
      }
    }

    if (this.anyEchoActivityTrigger) {
      triggerPromises.push(this.anyEchoActivityTrigger.trigger(appTokens));
    }
    if (this.anyEchoCommandMatchedTrigger) {
      triggerPromises.push(this.anyEchoCommandMatchedTrigger.trigger(appTokens, filterState));
    }

    const triggerResults = await Promise.allSettled(triggerPromises);
    triggerResults.forEach((res) => {
      if (res.status === 'rejected') {
        this.error('[EchoApp:_handleDeviceActivity] Error triggering Flow card:', res.reason);
      }
    });
  }

  async onUninit() {
    this.log('[EchoApp:onUninit] Shutting down application...');

    if (this._onSettingsChanged) {
      this.homey.settings.removeListener('set', this._onSettingsChanged);
      this._onSettingsChanged = null;
    }

    if (this.scheduler) {
      this.scheduler.stop();
    }

    if (this.echoConnect && typeof this.echoConnect.destroy === 'function') {
      this.echoConnect.destroy();
    }

    if (this._logManager && typeof this._logManager.destroy === 'function') {
      await this._logManager.destroy();
    }
  }
}

module.exports = EchoApp;
