'use strict';

const Path = require('path');
const Fs = require('fs').promises;
const FsSync = require('fs');

// Constants for better maintainability
const ERROR_CODES = {
  FILE_CREATION: 'FILE_CREATION_ERROR',
  DEVICE_FETCH: 'DEVICE_FETCH_ERROR',
  SERVER_STATUS: 'SERVER_STATUS_ERROR',
  WEBSOCKET_STATUS: 'WEBSOCKET_STATUS_ERROR',
  DISCONNECT: 'DISCONNECT_ERROR',
  VALIDATION: 'VALIDATION_ERROR'
};

const API_CONSTANTS = {
  DEVICES_FILE_NAME: 'alexa-devices.json',
  USER_DATA_PATH: '/userdata',
  APP_PATH_PREFIX: '/app/com.dimapp.echobyamazon',
  JSON_INDENT: 2,
  TIMEOUT_DEVICE_FETCH: 30000,
  TIMEOUT_AUTH_CHECK: 10000
};

/**
 * Custom error class for API operations
 * @class ApiError
 * @extends Error
 */
class ApiError extends Error {
  /**
   * Create an API error
   * @param {string} code - Error code from ERROR_CODES
   * @param {string} message - Error message
   * @param {Error} [originalError=null] - Original error that caused this
   */
  constructor(code, message, originalError = null) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.originalError = originalError;
  }
}

/**
 * Validates the Homey object and its required dependencies.
 * 
 * @private
 * @function _validateHomeyObject
 * @param {Object} homey - The Homey object to validate (mandatory).
 * @throws {ApiError} Throws VALIDATION error if Homey object or EchoConnect instance is missing.
 * @returns {void}
 * @example
 * _validateHomeyObject(homey);
 */
function _validateHomeyObject(homey) {
  if (!homey) {
    throw new ApiError(ERROR_CODES.VALIDATION, 'Homey object is required');
  }

  if (!homey.app || !homey.app.echoConnect) {
    throw new ApiError(ERROR_CODES.VALIDATION, 'EchoConnect instance not found in Homey app');
  }

  if (typeof homey.__ !== 'function') {
    throw new ApiError(ERROR_CODES.VALIDATION, 'Homey internationalization function not available');
  }
}

/**
 * Validates API method parameters.
 * 
 * @private
 * @function _validateApiParams
 * @param {Object} params - Parameters object (mandatory).
 * @param {Object} params.homey - The Homey object (mandatory).
 * @throws {ApiError} Throws VALIDATION error if params or Homey object are missing/invalid.
 * @returns {void}
 * @example
 * _validateApiParams({ homey });
 */
function _validateApiParams(params) {
  if (!params || typeof params !== 'object') {
    throw new ApiError(ERROR_CODES.VALIDATION, 'Parameters object is required');
  }

  _validateHomeyObject(params.homey);
}

/**
 * Saves all Alexa devices to a local JSON file with timeout protection and structured error handling.
 * 
 * @private
 * @async
 * @function _saveAllDevices
 * @param {Object} homey - The Homey object (mandatory).
 * @returns {Promise<string>} The path to the saved devices file.
 * @throws {ApiError} Throws DEVICE_FETCH error if device fetching or writing fails.
 * @example
 * const devicesPath = await _saveAllDevices(homey);
 */
async function _saveAllDevices(homey) {
  _validateHomeyObject(homey);

  const devicesPath = Path.join(API_CONSTANTS.USER_DATA_PATH, API_CONSTANTS.DEVICES_FILE_NAME);

  console.log(`[api:_saveAllDevices] Saving devices to: ${devicesPath}`);

  try {
    // Fetch devices with timeout protection
    const devices = await Promise.race([
      homey.app.echoConnect.getDevices(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Timeout fetching devices')), API_CONSTANTS.TIMEOUT_DEVICE_FETCH)
      )
    ]);

    if (!devices) {
      throw new Error('No devices data received');
    }

    // Ensure directory exists
    const dirPath = Path.dirname(devicesPath);
    await Fs.mkdir(dirPath, { recursive: true });

    // Save devices with proper formatting
    const devicesJson = JSON.stringify(devices, null, API_CONSTANTS.JSON_INDENT);
    await Fs.writeFile(devicesPath, devicesJson, 'utf8');

    console.log('[api:_saveAllDevices] Devices saved successfully');
    return devicesPath;

  } catch (error) {
    console.error('[api:_saveAllDevices] Error:', error.message);
    throw new ApiError(
      ERROR_CODES.DEVICE_FETCH,
      `Failed to save devices: ${error.message}`,
      error
    );
  }
}

/**
 * Retrieves the active LogManager instance from the Homey application.
 *
 * @private
 * @function _getLogManager
 * @param {Object} homey - The Homey object (mandatory).
 * @returns {Object} Active LogManager instance.
 * @throws {ApiError} Throws VALIDATION error if LogManager is not available.
 */
function _getLogManager(homey) {
  const logManager = homey?.app?.getLogManager?.();
  if (!logManager) {
    throw new ApiError(ERROR_CODES.VALIDATION, 'LogManager instance not found in Homey app');
  }
  return logManager;
}

/**
 * Logs an API route event through `homey.app.log` or `homey.app.error`.
 *
 * @private
 * @function _logApi
 * @param {Object} homey - The Homey object (mandatory).
 * @param {'info'|'error'} level - Log severity level (mandatory).
 * @param {string} message - Structured message to log (mandatory).
 * @returns {void}
 */
function _logApi(homey, level, message) {
  if (level === 'error') {
    if (homey?.app && typeof homey.app.error === 'function') {
      homey.app.error(message);
    } else {
      console.error(message);
    }
    return;
  }

  if (homey?.app && typeof homey.app.log === 'function') {
    homey.app.log(message);
  } else {
    console.log(message);
  }
}

module.exports = {
  /**
   * Creates a snapshot devices JSON file and returns its download URL.
   * 
   * @public
   * @async
   * @function createDevicesFile
   * @param {Object} params - The parameters object (mandatory).
   * @param {Object} params.homey - The Homey object (mandatory).
   * @returns {Promise<string>} The URL to the devices file.
   * @throws {ApiError} Throws FILE_CREATION error if file creation fails.
   * @example
   * const fileUrl = await createDevicesFile({ homey });
   */
  async createDevicesFile({ homey }) {
    console.log('[api:createDevicesFile] Called');

    try {
      _validateApiParams({ homey });

      const devicesPath = await _saveAllDevices(homey);
      const ipAddress = homey.app.echoConnect.getIPAddress();

      if (!ipAddress) {
        throw new Error('IP address not available');
      }

      const fullPath = `http://${ipAddress}${API_CONSTANTS.APP_PATH_PREFIX}${devicesPath}`;

      console.log(`[api:createDevicesFile] File URL created: ${fullPath}`);
      return fullPath;

    } catch (error) {
      console.error('[api:createDevicesFile] Error:', error.message);

      if (error instanceof ApiError) {
        throw error;
      }

      throw new ApiError(
        ERROR_CODES.FILE_CREATION,
        `Unable to create devices file: ${error.message}`,
        error
      );
    }
  },

  /**
   * Retrieves the server authentication status.
   * 
   * @public
   * @async
   * @function getServerStatus
   * @param {Object} params - The parameters object (mandatory).
   * @param {Object} params.homey - The Homey object (mandatory).
   * @returns {Promise<Object>} The server status object.
   * @throws {ApiError} Throws SERVER_STATUS error if status check fails.
   * @example
   * const status = await getServerStatus({ homey });
   */
  async getServerStatus({ homey }) {
    console.log('[api:getServerStatus] Called');

    try {
      _validateApiParams({ homey });

      const isAuth = await Promise.race([
        homey.app.echoConnect.isAuthenticated(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Authentication check timeout')), API_CONSTANTS.TIMEOUT_AUTH_CHECK)
        )
      ]);

      console.log(`[api:getServerStatus] Authentication status: ${isAuth ? 'authenticated' : 'not authenticated'}`);

      return {
        status: Boolean(isAuth),
        msg: isAuth
          ? homey.__("settings.connection.server.ok")
          : homey.__("settings.connection.server.error"),
        timestamp: new Date().toISOString()
      };

    } catch (error) {
      console.error('[api:getServerStatus] Error:', error.message);
      throw new ApiError(
        ERROR_CODES.SERVER_STATUS,
        `Server status check failed: ${error.message}`,
        error
      );
    }
  },

  /**
   * Retrieves the WebSocket/HTTP2 push connection status.
   * 
   * @public
   * @async
   * @function getWebSocketStatus
   * @param {Object} params - The parameters object (mandatory).
   * @param {Object} params.homey - The Homey object (mandatory).
   * @returns {Promise<Object>} The WebSocket status object.
   * @throws {ApiError} Throws WEBSOCKET_STATUS error if status check fails.
   * @example
   * const status = await getWebSocketStatus({ homey });
   */
  async getWebSocketStatus({ homey }) {
    console.log('[api:getWebSocketStatus] Called');

    try {
      _validateApiParams({ homey });

      const isPushConnected = await homey.app.echoConnect.verifyPushConnectionWithPing();

      console.log(`[api:getWebSocketStatus] Connection status: ${isPushConnected ? 'connected' : 'disconnected'}`);

      return {
        status: Boolean(isPushConnected),
        msg: isPushConnected
          ? homey.__("settings.connection.ws.ok")
          : homey.__("settings.connection.ws.error"),
        timestamp: new Date().toISOString()
      };

    } catch (error) {
      console.error('[api:getWebSocketStatus] Error:', error.message);
      throw new ApiError(
        ERROR_CODES.WEBSOCKET_STATUS,
        `WebSocket status check failed: ${error.message}`,
        error
      );
    }
  },

  /**
   * Disconnects from Alexa and clears saved authentication credentials.
   * 
   * @public
   * @async
   * @function disconnectAlexa
   * @param {Object} params - The parameters object (mandatory).
   * @param {Object} params.homey - The Homey object (mandatory).
   * @returns {Promise<Object>} Disconnection result.
   * @throws {ApiError} Throws DISCONNECT error if disconnection fails.
   * @example
   * const result = await disconnectAlexa({ homey });
   */
  async disconnectAlexa({ homey }) {
    console.log('[api:disconnectAlexa] Called');

    try {
      _validateApiParams({ homey });

      // Disconnect EchoConnect, stop push messages, cancel timers and clear in-memory credentials
      if (homey.app.echoConnect) {
        await homey.app.echoConnect.disconnect();
      }

      // Clear authentication cookie (keep installUniqueId and amazonPage intact for persistent device identity)
      homey.settings.unset('cookie');

      console.log('[api:disconnectAlexa] Disconnection successful');

      return {
        success: true,
        message: 'Successfully disconnected from Alexa',
        timestamp: new Date().toISOString()
      };

    } catch (error) {
      console.error('[api:disconnectAlexa] Error:', error.message);
      throw new ApiError(
        ERROR_CODES.DISCONNECT,
        `Disconnection failed: ${error.message}`,
        error
      );
    }
  },

  /**
   * Retrieves comprehensive server and WebSocket connection status along with region details.
   * 
   * @public
   * @async
   * @function getSystemStatus
   * @param {Object} params - The parameters object (mandatory).
   * @param {Object} params.homey - The Homey object (mandatory).
   * @returns {Promise<Object>} Complete system status including region and detailed marketplace.
   * @throws {ApiError} Throws SERVER_STATUS error if status check fails.
   * @example
   * const status = await getSystemStatus({ homey });
   */
  async getSystemStatus({ homey }) {
    console.log('[api:getSystemStatus] Called');

    try {
      _validateApiParams({ homey });

      const [serverStatus, wsStatus] = await Promise.allSettled([
        this.getServerStatus({ homey }),
        this.getWebSocketStatus({ homey })
      ]);

      const configuredRegion = homey.settings.get('amazonPage') || 'amazon.de';
      let cookieData = homey.settings.get('cookie');
      if (typeof cookieData === 'string' && cookieData.trim().startsWith('{')) {
        try {
          cookieData = JSON.parse(cookieData);
        } catch (_) {
          // ignore parsing error
        }
      }
      // Resolves marketplace domain only if server authentication is verified



      const isServerAuth = serverStatus.status === 'fulfilled' && Boolean(serverStatus.value.status);
      let detailedDomain = null;
      if (isServerAuth) {
        detailedDomain = (cookieData && typeof cookieData === 'object' && cookieData.amazonPage) || homey.app.echoConnect?.amazonPage || configuredRegion;
  
  
      }

      return {
        server: serverStatus.status === 'fulfilled' ? serverStatus.value : {
          status: false,
          error: serverStatus.reason?.message || 'Unknown error'
        },
        websocket: wsStatus.status === 'fulfilled' ? wsStatus.value : {
          status: false,
          error: wsStatus.reason?.message || 'Unknown error'
        },
        overall: serverStatus.status === 'fulfilled' && wsStatus.status === 'fulfilled' &&
          serverStatus.value.status && wsStatus.value.status,
        configuredRegion: configuredRegion,
        detailedDomain: detailedDomain,
        timestamp: new Date().toISOString()
      };

    } catch (error) {
      console.error('[api:getSystemStatus] Error:', error.message);
      throw new ApiError(
        ERROR_CODES.SERVER_STATUS,
        `System status check failed: ${error.message}`,
        error
      );
    }
  },

  /**
   * Initializes push message connection asynchronously.
   * 
   * @public
   * @function initPushConnection
   * @param {Object} params - The parameters object (mandatory).
   * @param {Object} params.homey - The Homey object (mandatory).
   * @returns {Object} Initialization result.
   * @throws {ApiError} Throws WEBSOCKET_STATUS error if initialization fails.
   * @example
   * const result = initPushConnection({ homey });
   */
  initPushConnection({ homey }) {
    console.log('[api:initPushConnection] Called');

    try {
      _validateApiParams({ homey });

      homey.app.echoConnect.initPushMessage();

      console.log('[api:initPushConnection] Push connection initialized (async event)');

      return {
        success: true,
        message: 'Push connection initialization started (check event for completion)',
        timestamp: new Date().toISOString()
      };

    } catch (error) {
      console.error('[api:initPushConnection] Error:', error.message);
      throw new ApiError(
        ERROR_CODES.WEBSOCKET_STATUS,
        `Push connection initialization failed: ${error.message}`,
        error
      );
    }
  },

  /**
   * Health check endpoint for system monitoring.
   * 
   * @public
   * @async
   * @function healthCheck
   * @param {Object} params - The parameters object (mandatory).
   * @param {Object} params.homey - The Homey object (mandatory).
   * @returns {Promise<Object>} Health check result.
   * @example
   * const health = await healthCheck({ homey });
   */
  async healthCheck({ homey }) {
    console.log('[api:healthCheck] Called');

    try {
      _validateApiParams({ homey });

      const startTime = Date.now();
      const systemStatus = await this.getSystemStatus({ homey });
      const responseTime = Date.now() - startTime;

      return {
        healthy: systemStatus.overall,
        responseTime,
        details: systemStatus,
        version: homey.app.manifest?.version || 'unknown',
        timestamp: new Date().toISOString()
      };

    } catch (error) {
      console.error('[api:healthCheck] Error:', error.message);
      return {
        healthy: false,
        error: error.message,
        timestamp: new Date().toISOString()
      };
    }
  },

  // ==================== LOG FILE MANAGEMENT ====================

  /**
   * Checks if log files exist and returns metadata for main and backup files.
   *
   * @public
   * @async
   * @function getLogStatus
   * @param {Object} params - The parameters object (mandatory).
   * @param {Object} params.homey - The Homey object (mandatory).
   * @returns {Promise<Object>} Log status and files list.
   * @example
   * const status = await getLogStatus({ homey });
   */
  async getLogStatus({ homey }) {
    _logApi(homey, 'info', '[api:getLogStatus] Retrieving diagnostic log status');

    try {
      const logManager = _getLogManager(homey);
      return await logManager.getLogStatus();
    } catch (error) {
      _logApi(homey, 'error', `[api:getLogStatus] Error: ${error.message}`);
      return { exists: false, error: error.message };
    }
  },

  /**
   * Flushes pending log entries and retrieves the direct download URL for a specific log file index.
   *
   * @public
   * @async
   * @function getLogDownloadFile
   * @param {Object} params - The parameters object (mandatory).
   * @param {Object} params.homey - The Homey object (mandatory).
   * @param {Object} params.params - Route parameters (mandatory).
   * @param {string|number} params.params.index - File index to download (mandatory).
   * @returns {Promise<string>} Download URL string.
   * @throws {Error} Throws error if file index is invalid or file does not exist.
   * @example
   * const downloadUrl = await getLogDownloadFile({ homey, params: { index: '0' } });
   */
  async getLogDownloadFile({ homey, params }) {
    _logApi(homey, 'info', `[api:getLogDownloadFile] Requested download for index: ${params?.index}`);

    try {
      const logManager = _getLogManager(homey);
      const index = parseInt(params?.index, 10);

      if (Number.isNaN(index) || index < 0 || index > logManager.maxBackups) {
        throw new Error('Invalid file index');
      }

      // Flush pending async entries so downloaded logs contain latest events
      await logManager.flush();

      const filePath = logManager.getLogFilePath(index);
      if (!FsSync.existsSync(filePath)) {
        throw new Error(`Log file not found: ${logManager.getLogFileName(index)}`);
      }

      const localAddress = await homey.cloud.getLocalAddress();
      const downloadUrl = `http://${localAddress}${API_CONSTANTS.APP_PATH_PREFIX}${filePath}`;

      _logApi(homey, 'info', `[api:getLogDownloadFile] Serving file index ${index}`);
      return downloadUrl;
    } catch (error) {
      _logApi(homey, 'error', `[api:getLogDownloadFile] Error: ${error.message}`);
      throw error;
    }
  },

  /**
   * Deletes a specific log file by index.
   *
   * @public
   * @async
   * @function deleteLogFile
   * @param {Object} params - The parameters object (mandatory).
   * @param {Object} params.homey - The Homey object (mandatory).
   * @param {Object} params.params - Route parameters (mandatory).
   * @param {string|number} params.params.index - File index to delete (mandatory).
   * @returns {Promise<Object>} Deletion result object.
   * @example
   * const result = await deleteLogFile({ homey, params: { index: '0' } });
   */
  async deleteLogFile({ homey, params }) {
    _logApi(homey, 'info', `[api:deleteLogFile] Requested delete for index: ${params?.index}`);

    try {
      if (params && params.index === 'all') {
        return this.deleteAllLogs({ homey });
      }

      const logManager = _getLogManager(homey);
      const result = await logManager.deleteLogFile(params?.index);

      if (result.success) {
        _logApi(homey, 'info', `[api:deleteLogFile] Deleted: ${result.deletedFile}`);
      }
      return result;
    } catch (error) {
      _logApi(homey, 'error', `[api:deleteLogFile] Error: ${error.message}`);
      return { success: false, error: error.message };
    }
  },

  /**
   * Deletes all log files (main and rotated backups).
   *
   * @public
   * @async
   * @function deleteAllLogs
   * @param {Object} params - The parameters object (mandatory).
   * @param {Object} params.homey - The Homey object (mandatory).
   * @returns {Promise<Object>} Deletion summary object.
   * @example
   * const result = await deleteAllLogs({ homey });
   */
  async deleteAllLogs({ homey }) {
    _logApi(homey, 'info', '[api:deleteAllLogs] Clearing all diagnostic log files');

    try {
      const logManager = _getLogManager(homey);
      const result = await logManager.clearLogs();
      _logApi(homey, 'info', `[api:deleteAllLogs] Deleted ${result.deletedCount} files`);
      return result;
    } catch (error) {
      _logApi(homey, 'error', `[api:deleteAllLogs] Error: ${error.message}`);
      return { success: false, error: error.message };
    }
  }
};