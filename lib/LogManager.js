'use strict';

const Fs = require('fs');
const Path = require('path');

const FsPromises = Fs.promises;

const DEFAULT_LOG_DIR = '/userdata';
const LOG_BASENAME = 'echo_debug';
const LOG_EXT = '.log';
const MAX_FILE_SIZE = 2 * 1024 * 1024; // 2 MB
const MAX_BACKUPS = 2; // Active file + 2 backups = 3 files total (6 MB max)
const MAX_QUEUE_SIZE = 2000;
const BATCH_SIZE = 100;
const STATS_INTERVAL_MS = 12 * 60 * 60 * 1000; // 12 hours
const MEMORY_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours

const SETTING_ENABLED = 'debug_logging_enabled';
const SETTING_LEGACY_ENABLED = 'enableFileLogging';
const SETTING_LEVEL = 'debug_log_level';
const VALID_LEVELS = ['INFO', 'DEBUG'];
const ALL_LOG_LEVELS = ['ERROR', 'WARN', 'INFO', 'DEBUG'];

/**
 * Manages asynchronous diagnostic file logging, live log level filtering,
 * rotation, PII/token sanitization, and periodic diagnostic reports.
 *
 * @class LogManager
 * @example
 * const logManager = new LogManager(this.homey, {
 *   appVersion: this.manifest.version,
 *   homeyVersion: this.homey.version
 * });
 * logManager.info('EchoApp', 'Application initialized');
 */
class LogManager {

  /**
   * Creates a new LogManager instance and runs legacy migrations.
   *
   * @public
   * @constructor
   * @param {Object} homey - The Homey runtime instance (mandatory).
   * @param {Object} [options={}] - Optional configuration overrides (optional).
   * @param {string} [options.logDir='/userdata'] - Directory path for log files (optional).
   * @param {number} [options.maxFileSize=2097152] - Max bytes per file before rotation (optional).
   * @param {number} [options.maxBackups=2] - Max rotated backup files to retain (optional).
   * @param {string} [options.appVersion] - Application version string (optional).
   * @param {string} [options.homeyVersion] - Homey firmware version string (optional).
   * @param {Function} [options.consoleLog] - Custom console info sink (optional).
   * @param {Function} [options.consoleError] - Custom console error sink (optional).
   * @example
   * const manager = new LogManager(homey);
   */
  constructor(homey, options = {}) {
    this._homey = homey;
    this._logDir = options.logDir || DEFAULT_LOG_DIR;
    this._maxFileSize = Number.isFinite(options.maxFileSize) && options.maxFileSize > 0
      ? options.maxFileSize
      : MAX_FILE_SIZE;
    this._maxBackups = Number.isInteger(options.maxBackups) && options.maxBackups >= 0
      ? options.maxBackups
      : MAX_BACKUPS;
    this._appVersion = options.appVersion || homey?.manifest?.version || 'unknown';
    this._homeyVersion = options.homeyVersion || homey?.version || 'unknown';

    // Use bound native console methods directly to avoid recursion with Homey.App.log
    this._consoleLog = typeof options.consoleLog === 'function'
      ? options.consoleLog
      : console.log.bind(console);
    this._consoleError = typeof options.consoleError === 'function'
      ? options.consoleError
      : console.error.bind(console);

    this._queue = [];
    this._isDraining = false;
    this._drainScheduled = false;
    this._drainPromise = null;
    this._droppedCount = 0;
    this._destroyed = false;

    this._statsInterval = null;
    this._memoryInterval = null;
    this._stats = {
      totalLogs: 0,
      errorCount: 0,
      warnCount: 0,
      debugCount: 0,
      startTime: Date.now()
    };

    this._migrateLegacySettings();
    this._migrateLegacyLogFiles();

    this._enabled = this._homey?.settings?.get(SETTING_ENABLED) === true;
    this._logLevel = this._normalizeLevel(this._homey?.settings?.get(SETTING_LEVEL));

    if (this._enabled) {
      this._ensureLogDirSync();
      this._writeSessionHeader();
      this._startPeriodicReports();
    }
  }

  /**
   * Maximum number of rotated backup files retained alongside the active file.
   *
   * @public
   * @returns {number} Maximum backup count.
   * @example
   * const max = logManager.maxBackups;
   */
  get maxBackups() {
    return this._maxBackups;
  }

  /**
   * Migrates legacy logging settings (`enableFileLogging`) to `debug_logging_enabled`
   * and ensures `debug_log_level` has a valid default.
   *
   * @private
   * @returns {void}
   */
  _migrateLegacySettings() {
    const settings = this._homey?.settings;
    if (!settings || typeof settings.get !== 'function' || typeof settings.set !== 'function') {
      return;
    }

    try {
      const currentEnabled = settings.get(SETTING_ENABLED);
      if (currentEnabled === null || currentEnabled === undefined) {
        const legacyEnabled = settings.get(SETTING_LEGACY_ENABLED);
        if (typeof legacyEnabled === 'boolean') {
          settings.set(SETTING_ENABLED, legacyEnabled);
          if (typeof settings.unset === 'function') {
            settings.unset(SETTING_LEGACY_ENABLED);
          }
        }
      }

      const currentLevel = settings.get(SETTING_LEVEL);
      const normalizedLevel = this._normalizeLevel(currentLevel);
      if (!currentLevel || !VALID_LEVELS.includes(String(currentLevel).toUpperCase())) {
        settings.set(SETTING_LEVEL, normalizedLevel);
      }
    } catch (error) {
      this._consoleError('[LogManager:_migrateLegacySettings] Failed to migrate settings:', error.message);
    }
  }

  /**
   * Migrates legacy rotated filenames (`echo_debug.1.log`, `echo_debug.log.1`, etc.)
   * to the unified `echo_debug_1.log` naming scheme.
   *
   * @private
   * @returns {void}
   */
  _migrateLegacyLogFiles() {
    try {
      if (!Fs.existsSync(this._logDir)) {
        return;
      }

      for (let i = 1; i <= this._maxBackups; i++) {
        const targetPath = this.getLogFilePath(i);
        const legacyCandidates = [
          Path.join(this._logDir, `${LOG_BASENAME}.${i}${LOG_EXT}`),
          Path.join(this._logDir, `${LOG_BASENAME}${LOG_EXT}.${i}`)
        ];

        for (const legacyPath of legacyCandidates) {
          if (!Fs.existsSync(legacyPath)) {
            continue;
          }

          if (!Fs.existsSync(targetPath)) {
            Fs.renameSync(legacyPath, targetPath);
          } else {
            Fs.unlinkSync(legacyPath);
          }
        }
      }
    } catch (error) {
      this._consoleError('[LogManager:_migrateLegacyLogFiles] Failed to migrate legacy files:', error.message);
    }
  }

  /**
   * Normalizes a log level setting value to `'INFO'` or `'DEBUG'`.
   *
   * @private
   * @param {string} level - Raw level string.
   * @returns {'INFO'|'DEBUG'} Normalized setting level.
   */
  _normalizeLevel(level) {
    if (typeof level === 'string' && level.toUpperCase() === 'DEBUG') {
      return 'DEBUG';
    }
    return 'INFO';
  }

  /**
   * Ensures the target log directory exists synchronously when enabling logging.
   *
   * @private
   * @returns {void}
   */
  _ensureLogDirSync() {
    try {
      if (!Fs.existsSync(this._logDir)) {
        Fs.mkdirSync(this._logDir, { recursive: true });
      }
    } catch (error) {
      this._consoleError('[LogManager:_ensureLogDirSync] Unable to create log directory:', error.message);
    }
  }

  /**
   * Formats arbitrary input data into a single single-line string safe for log files.
   *
   * @private
   * @param {*} message - String, Error, or object to format.
   * @returns {string} Formatted message string.
   */
  _formatMessage(message) {
    if (message === null || message === undefined) {
      return '';
    }
    if (message instanceof Error) {
      return message.message || String(message);
    }
    if (typeof message === 'object') {
      try {
        return JSON.stringify(message);
      } catch (_err) {
        return String(message);
      }
    }
    return String(message);
  }

  /**
   * Masks sensitive tokens, credentials, cookies, and email addresses in log strings.
   *
   * @private
   * @param {string} text - Raw formatted log text.
   * @returns {string} Sanitized log text with secrets redacted.
   */
  _sanitize(text) {
    if (typeof text !== 'string' || text.length === 0) {
      return '';
    }

    let sanitized = text;

    // Mask Bearer authorization tokens
    sanitized = sanitized.replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]');

    // Mask JSON key/value secret fields
    sanitized = sanitized.replace(
      /("(?:password|passwd|client_secret|access_token|refresh_token|id_token|anti-csrftoken(?:-a2z)?|csrf|cookie|set-cookie|authorization)"\s*:\s*")[^"]*(")/gi,
      '$1[REDACTED]$2'
    );

    // Mask query-string, header, and delimited key/value secrets
    sanitized = sanitized.replace(
      /\b(password|passwd|client_secret|access_token|refresh_token|id_token|anti-csrftoken(?:-a2z)?|csrf|cookie|set-cookie|authorization)\b(\s*[=:]\s*)([^\s,;'"&}]+)/gi,
      '$1$2[REDACTED]'
    );

    // Mask email addresses
    sanitized = sanitized.replace(
      /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
      '[REDACTED_EMAIL]'
    );

    return sanitized;
  }

  /**
   * Returns whether diagnostic file logging is currently enabled.
   *
   * @public
   * @returns {boolean} True if diagnostic logging is enabled.
   * @example
   * if (logManager.isDebugEnabled()) {
   *   logManager.info('App', 'Diagnostic logging active');
   * }
   */
  isDebugEnabled() {
    return this._enabled;
  }

  /**
   * Returns the active configured log verbosity level (`'INFO'` or `'DEBUG'`).
   *
   * @public
   * @returns {'INFO'|'DEBUG'} Active log level.
   * @example
   * const level = logManager.getLogLevel();
   */
  getLogLevel() {
    return this._logLevel;
  }

  /**
   * Returns whether detailed DEBUG logging is active (enabled AND level set to `'DEBUG'`).
   *
   * @public
   * @returns {boolean} True when DEBUG level logs should be captured.
   * @example
   * if (logManager.isDetailedDebug()) {
   *   logManager.debug('EchoConnect', 'Detailed payload trace');
   * }
   */
  isDetailedDebug() {
    return this._enabled && this._logLevel === 'DEBUG';
  }

  /**
   * Enables or disables diagnostic logging at runtime without requiring an app restart.
   *
   * @public
   * @param {boolean} enabled - True to enable, false to disable.
   * @returns {void}
   * @example
   * logManager.setDebugEnabled(true);
   */
  setDebugEnabled(enabled) {
    const nextState = Boolean(enabled);
    if (nextState === this._enabled) {
      return;
    }

    if (nextState) {
      this._enabled = true;
      this._ensureLogDirSync();
      this._writeSessionHeader();
      this._startPeriodicReports();
    } else {
      this._enqueueFormatted('INFO', 'LogManager:setDebugEnabled', 'Diagnostic logging disabled by user');
      this._enabled = false;
      this._stopPeriodicReports();
      this.flush().catch((error) => {
        this._consoleError('[LogManager:setDebugEnabled] Flush failed:', error.message);
      });
    }
  }

  /**
   * Updates the active diagnostic log level at runtime without requiring an app restart.
   *
   * @public
   * @param {string} level - Desired log level (`'INFO'` or `'DEBUG'`).
   * @returns {void}
   * @example
   * logManager.setLogLevel('DEBUG');
   */
  setLogLevel(level) {
    const normalized = this._normalizeLevel(level);
    if (normalized === this._logLevel) {
      return;
    }

    this._logLevel = normalized;
    if (this._enabled) {
      this.writeLog('INFO', 'LogManager:setLogLevel', `Log level changed to ${this._logLevel}`);
    }
  }

  /**
   * Writes a structured log entry honoring live enabled/level state and console mirroring.
   *
   * @public
   * @param {string} level - Log severity (`'ERROR'`, `'WARN'`, `'INFO'`, `'DEBUG'`).
   * @param {string} component - Source component identifier (mandatory).
   * @param {*} message - Message string, Error, or serializable payload (mandatory).
   * @param {Object} [options={}] - Optional flags (optional).
   * @param {boolean} [options.mirrorConsole=true] - Whether to mirror the line to console (optional).
   * @returns {void}
   * @example
   * logManager.writeLog('INFO', 'EchoConnect', 'Connected to Alexa push service');
   */
  writeLog(level, component, message, options = {}) {
    const normalizedLevel = ALL_LOG_LEVELS.includes(String(level).toUpperCase())
      ? String(level).toUpperCase()
      : 'INFO';
    const mirrorConsole = options.mirrorConsole !== false;
    const formattedText = this._sanitize(this._formatMessage(message));
    const sourceComponent = component || 'App';
    const timestamp = new Date().toISOString();
    const line = `[${timestamp}] [${normalizedLevel}] [${sourceComponent}] ${formattedText}`;

    // Track basic runtime statistics
    if (normalizedLevel === 'ERROR') {
      this._stats.errorCount++;
    } else if (normalizedLevel === 'WARN') {
      this._stats.warnCount++;
    } else if (normalizedLevel === 'DEBUG' && this.isDetailedDebug()) {
      this._stats.debugCount++;
    }

    // DEBUG entries are only emitted/written when detailed debug mode is active
    if (normalizedLevel === 'DEBUG') {
      if (!this.isDetailedDebug()) {
        return;
      }
      this._stats.totalLogs++;
      if (mirrorConsole) {
        this._consoleLog(line);
      }
      this._enqueue(line);
      return;
    }

    // INFO entries are mirrored and written to file when diagnostic logging is enabled
    if (normalizedLevel === 'INFO') {
      if (!this._enabled) {
        return;
      }
      this._stats.totalLogs++;
      if (mirrorConsole) {
        this._consoleLog(line);
      }
      this._enqueue(line);
      return;
    }

    // WARN and ERROR always reach console (unless explicitly suppressed), and file when enabled
    this._stats.totalLogs++;
    if (mirrorConsole) {
      if (normalizedLevel === 'ERROR') {
        this._consoleError(line);
      } else {
        this._consoleLog(line);
      }
    }

    if (this._enabled) {
      this._enqueue(line);
    }
  }

  /**
   * Logs an informational message.
   *
   * @public
   * @param {string} component - Source component identifier (mandatory).
   * @param {*} message - Message or payload to log (mandatory).
   * @param {Object} [options={}] - Optional logging options (optional).
   * @returns {void}
   * @example
   * logManager.info('EchoConnect', 'Push connection ready');
   */
  info(component, message, options = {}) {
    this.writeLog('INFO', component, message, options);
  }

  /**
   * Logs a warning message.
   *
   * @public
   * @param {string} component - Source component identifier (mandatory).
   * @param {*} message - Message or payload to log (mandatory).
   * @param {Object} [options={}] - Optional logging options (optional).
   * @returns {void}
   * @example
   * logManager.warn('EchoConnect', 'Temporary network glitch detected');
   */
  warn(component, message, options = {}) {
    this.writeLog('WARN', component, message, options);
  }

  /**
   * Logs an error message.
   *
   * @public
   * @param {string} component - Source component identifier (mandatory).
   * @param {*} message - Message or Error object to log (mandatory).
   * @param {Object} [options={}] - Optional logging options (optional).
   * @returns {void}
   * @example
   * logManager.error('EchoConnect', error);
   */
  error(component, message, options = {}) {
    this.writeLog('ERROR', component, message, options);
  }

  /**
   * Logs a detailed debug message (emitted only when enabled and level is `'DEBUG'`).
   *
   * @public
   * @param {string} component - Source component identifier (mandatory).
   * @param {*} message - Message or payload to log (mandatory).
   * @param {Object} [options={}] - Optional logging options (optional).
   * @returns {void}
   * @example
   * logManager.debug('EchoConnect', 'ws-device-wake received');
   */
  debug(component, message, options = {}) {
    this.writeLog('DEBUG', component, message, options);
  }

  /**
   * Formats and enqueues a line directly without modifying console output.
   *
   * @private
   * @param {string} level - Log severity.
   * @param {string} component - Component name.
   * @param {string} message - Message string.
   * @returns {void}
   */
  _enqueueFormatted(level, component, message) {
    const line = `[${new Date().toISOString()}] [${level}] [${component}] ${this._sanitize(message)}`;
    this._enqueue(line);
  }

  /**
   * Writes the diagnostic session header to the queue.
   *
   * @private
   * @returns {void}
   */
  _writeSessionHeader() {
    const header = [
      '========================================================================',
      `SESSION START | App v${this._appVersion} | Homey v${this._homeyVersion} | Level: ${this._logLevel} | ${new Date().toISOString()}`,
      '========================================================================'
    ];
    for (const line of header) {
      this._enqueue(line);
    }
  }

  /**
   * Starts the 12-hour statistics and 24-hour heap report intervals.
   *
   * @private
   * @returns {void}
   */
  _startPeriodicReports() {
    this._stopPeriodicReports();

    this._statsInterval = setInterval(() => {
      this._logStatsReport();
    }, STATS_INTERVAL_MS);
    if (typeof this._statsInterval.unref === 'function') {
      this._statsInterval.unref();
    }

    this._memoryInterval = setInterval(() => {
      this._logMemoryUsage();
    }, MEMORY_INTERVAL_MS);
    if (typeof this._memoryInterval.unref === 'function') {
      this._memoryInterval.unref();
    }
  }

  /**
   * Stops periodic statistics and heap report intervals.
   *
   * @private
   * @returns {void}
   */
  _stopPeriodicReports() {
    if (this._statsInterval) {
      clearInterval(this._statsInterval);
      this._statsInterval = null;
    }
    if (this._memoryInterval) {
      clearInterval(this._memoryInterval);
      this._memoryInterval = null;
    }
  }

  /**
   * Logs accumulated diagnostic statistics every 12 hours.
   *
   * @private
   * @returns {void}
   */
  _logStatsReport() {
    if (!this._enabled) {
      return;
    }
    const uptimeHours = ((Date.now() - this._stats.startTime) / (1000 * 60 * 60)).toFixed(2);
    const summary = `Stats Report - Uptime: ${uptimeHours}h | Total: ${this._stats.totalLogs} | Errors: ${this._stats.errorCount} | Warnings: ${this._stats.warnCount} | Debug: ${this._stats.debugCount} | Dropped: ${this._droppedCount}`;
    this.writeLog('INFO', 'LogManager:stats', summary, { mirrorConsole: false });
  }

  /**
   * Logs Node.js memory heap usage every 24 hours.
   *
   * @private
   * @returns {void}
   */
  _logMemoryUsage() {
    if (!this._enabled) {
      return;
    }
    const mem = process.memoryUsage();
    const toMb = (val) => `${(val / 1024 / 1024).toFixed(2)} MB`;
    const summary = `Heap Usage Report - RSS: ${toMb(mem.rss)} | HeapTotal: ${toMb(mem.heapTotal)} | HeapUsed: ${toMb(mem.heapUsed)} | External: ${toMb(mem.external)}`;
    this.writeLog('INFO', 'LogManager:memory', summary, { mirrorConsole: false });
  }

  /**
   * Appends a line to the in-memory queue (capped at MAX_QUEUE_SIZE) and schedules async flush.
   *
   * @private
   * @param {string} line - Formatted log line.
   * @returns {void}
   */
  _enqueue(line) {
    if (this._queue.length >= MAX_QUEUE_SIZE) {
      this._droppedCount++;
      return;
    }

    if (this._droppedCount > 0 && this._queue.length < MAX_QUEUE_SIZE - 1) {
      const dropped = this._droppedCount;
      this._droppedCount = 0;
      this._queue.push(
        `[${new Date().toISOString()}] [WARN] [LogManager:_enqueue] Dropped ${dropped} log entries because write queue reached ${MAX_QUEUE_SIZE}`
      );
    }

    this._queue.push(line);
    this._scheduleDrain();
  }

  /**
   * Schedules asynchronous draining of queued log entries on the next event loop turn.
   *
   * @private
   * @returns {void}
   */
  _scheduleDrain() {
    if (this._drainScheduled || this._isDraining || this._queue.length === 0) {
      return;
    }
    this._drainScheduled = true;
    setImmediate(() => {
      this._drainScheduled = false;
      this._startDrain().catch((error) => {
        this._consoleError('[LogManager:_scheduleDrain] Queue drain failed:', error.message);
      });
    });
  }

  /**
   * Ensures a single drain loop runs at a time and tracks its Promise for `flush()`.
   *
   * @private
   * @returns {Promise<void>} Resolves once the active drain pass completes.
   */
  _startDrain() {
    if (this._drainPromise) {
      return this._drainPromise;
    }
    this._drainPromise = this._drainQueue().finally(() => {
      this._drainPromise = null;
    });
    return this._drainPromise;
  }

  /**
   * Drains queued log lines asynchronously in batches with rotation protection.
   *
   * @private
   * @async
   * @returns {Promise<void>}
   */
  async _drainQueue() {
    if (this._isDraining || this._queue.length === 0) {
      return;
    }

    this._isDraining = true;
    try {
      await FsPromises.mkdir(this._logDir, { recursive: true });
      const activeFile = this.getLogFilePath(0);

      while (this._queue.length > 0) {
        const batch = this._queue.splice(0, BATCH_SIZE);
        const chunk = `${batch.join('\n')}\n`;
        const chunkBytes = Buffer.byteLength(chunk, 'utf8');

        await this._rotateIfNeeded(chunkBytes);
        await FsPromises.appendFile(activeFile, chunk, 'utf8');
      }
    } catch (error) {
      this._consoleError('[LogManager:_drainQueue] Failed writing log batch:', error.message);
    } finally {
      this._isDraining = false;
    }
  }

  /**
   * Rotates `echo_debug.log -> echo_debug_1.log -> echo_debug_2.log` when adding
   * `incomingBytes` would exceed the configured per-file size limit.
   *
   * @private
   * @async
   * @param {number} incomingBytes - Byte length of the next batch to write.
   * @returns {Promise<void>}
   */
  async _rotateIfNeeded(incomingBytes) {
    const activeFile = this.getLogFilePath(0);
    let currentSize = 0;

    try {
      const stats = await FsPromises.stat(activeFile);
      currentSize = stats.size;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      return;
    }

    if (currentSize + incomingBytes <= this._maxFileSize) {
      return;
    }

    if (this._maxBackups <= 0) {
      await FsPromises.unlink(activeFile);
      return;
    }

    const oldestBackup = this.getLogFilePath(this._maxBackups);
    try {
      await FsPromises.unlink(oldestBackup);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this._consoleError('[LogManager:_rotateIfNeeded] Unable to unlink oldest backup:', error.message);
      }
    }

    for (let i = this._maxBackups - 1; i >= 0; i--) {
      const sourcePath = this.getLogFilePath(i);
      const targetPath = this.getLogFilePath(i + 1);
      try {
        await FsPromises.rename(sourcePath, targetPath);
      } catch (error) {
        if (error.code !== 'ENOENT') {
          this._consoleError(`[LogManager:_rotateIfNeeded] Failed rotating index ${i} -> ${i + 1}:`, error.message);
        }
      }
    }
  }

  /**
   * Flushes all currently queued log lines to disk immediately.
   *
   * @public
   * @async
   * @returns {Promise<void>} Resolves once all queued entries have been written.
   * @example
   * await logManager.flush();
   */
  async flush() {
    while (this._drainPromise || this._queue.length > 0) {
      if (this._drainPromise) {
        await this._drainPromise;
      }
      if (this._queue.length > 0) {
        await this._startDrain();
      }
    }
  }

  /**
   * Discards all pending un-flushed log lines in memory.
   *
   * @public
   * @returns {void}
   * @example
   * logManager.clearWriteQueue();
   */
  clearWriteQueue() {
    this._queue = [];
    this._droppedCount = 0;
  }

  /**
   * Returns the filename for a given log index (`0` = active, `1..N` = backups).
   *
   * @public
   * @param {number} index - File index (`0`..`maxBackups`).
   * @returns {string} Log file name.
   * @example
   * const name = logManager.getLogFileName(1); // 'echo_debug_1.log'
   */
  getLogFileName(index) {
    if (index === 0) {
      return `${LOG_BASENAME}${LOG_EXT}`;
    }
    return `${LOG_BASENAME}_${index}${LOG_EXT}`;
  }

  /**
   * Returns the full path for a given log index (`0` = active, `1..N` = backups).
   *
   * @public
   * @param {number} index - File index (`0`..`maxBackups`).
   * @returns {string} Full filesystem path to the log file.
   * @example
   * const filePath = logManager.getLogFilePath(0);
   */
  getLogFilePath(index) {
    return Path.join(this._logDir, this.getLogFileName(index));
  }

  /**
   * Formats a byte count into a human-readable string.
   *
   * @public
   * @param {number} bytes - Byte count (mandatory).
   * @param {number} [decimals=2] - Decimal precision (optional).
   * @returns {string} Formatted size string (e.g. `'1.45 MB'`).
   * @example
   * logManager.formatBytes(1536); // '1.50 KB'
   */
  formatBytes(bytes, decimals = 2) {
    if (!Number.isFinite(bytes) || bytes <= 0) {
      return '0 B';
    }
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
    return `${(bytes / Math.pow(k, i)).toFixed(dm)} ${sizes[i]}`;
  }

  /**
   * Retrieves metadata about existing diagnostic log files and current configuration state.
   *
   * @public
   * @async
   * @returns {Promise<Object>} Status object containing `exists`, `files`, `totalSize`, `totalSizeFormatted`, `enabled`, `level`.
   * @example
   * const status = await logManager.getLogStatus();
   */
  async getLogStatus() {
    this._migrateLegacyLogFiles();

    const files = [];
    let totalSize = 0;

    for (let i = 0; i <= this._maxBackups; i++) {
      const filePath = this.getLogFilePath(i);
      try {
        const stats = await FsPromises.stat(filePath);
        files.push({
          index: i,
          name: this.getLogFileName(i),
          path: filePath,
          size: stats.size,
          sizeFormatted: this.formatBytes(stats.size),
          modified: stats.mtime.toISOString()
        });
        totalSize += stats.size;
      } catch (error) {
        if (error.code !== 'ENOENT') {
          this._consoleError(`[LogManager:getLogStatus] Stat error on index ${i}:`, error.message);
        }
      }
    }

    if (files.length === 0) {
      return {
        exists: false,
        enabled: this._enabled,
        level: this._logLevel
      };
    }

    return {
      exists: true,
      files,
      totalSize,
      totalSizeFormatted: this.formatBytes(totalSize),
      enabled: this._enabled,
      level: this._logLevel
    };
  }

  /**
   * Deletes a specific log file by index, clearing the active queue first when deleting index `0`.
   *
   * @public
   * @async
   * @param {number} index - Target file index (`0`..`maxBackups`).
   * @returns {Promise<Object>} Result object `{ success, deletedFile }` or `{ success: false, error }`.
   * @example
   * const result = await logManager.deleteLogFile(0);
   */
  async deleteLogFile(index) {
    const parsedIndex = parseInt(index, 10);
    if (Number.isNaN(parsedIndex) || parsedIndex < 0 || parsedIndex > this._maxBackups) {
      throw new Error('Invalid file index');
    }

    if (parsedIndex === 0) {
      this.clearWriteQueue();
      if (this._drainPromise) {
        await this._drainPromise;
      }
    }

    const filePath = this.getLogFilePath(parsedIndex);
    const fileName = this.getLogFileName(parsedIndex);
    const legacyPaths = parsedIndex > 0
      ? [
          Path.join(this._logDir, `${LOG_BASENAME}.${parsedIndex}${LOG_EXT}`),
          Path.join(this._logDir, `${LOG_BASENAME}${LOG_EXT}.${parsedIndex}`)
        ]
      : [];

    let deleted = false;

    for (const candidate of [filePath, ...legacyPaths]) {
      try {
        await FsPromises.unlink(candidate);
        deleted = true;
      } catch (error) {
        if (error.code !== 'ENOENT') {
          throw error;
        }
      }
    }

    if (!deleted) {
      return { success: false, error: `File not found: ${fileName}` };
    }

    return { success: true, deletedFile: fileName };
  }

  /**
   * Clears all pending log lines and deletes all active and rotated log files.
   *
   * @public
   * @async
   * @returns {Promise<Object>} Deletion summary `{ success, deletedCount, deletedFiles }`.
   * @example
   * const result = await logManager.clearLogs();
   */
  async clearLogs() {
    this.clearWriteQueue();
    if (this._drainPromise) {
      await this._drainPromise;
    }

    let deletedCount = 0;
    const deletedFiles = [];

    for (let i = 0; i <= this._maxBackups; i++) {
      const filePath = this.getLogFilePath(i);
      const fileName = this.getLogFileName(i);
      try {
        await FsPromises.unlink(filePath);
        deletedFiles.push(fileName);
        deletedCount++;
      } catch (error) {
        if (error.code !== 'ENOENT') {
          throw error;
        }
      }

      if (i > 0) {
        const legacyCandidates = [
          Path.join(this._logDir, `${LOG_BASENAME}.${i}${LOG_EXT}`),
          Path.join(this._logDir, `${LOG_BASENAME}${LOG_EXT}.${i}`)
        ];
        for (const legacyPath of legacyCandidates) {
          try {
            await FsPromises.unlink(legacyPath);
          } catch (error) {
            if (error.code !== 'ENOENT') {
              throw error;
            }
          }
        }
      }
    }

    return {
      success: true,
      deletedCount,
      deletedFiles
    };
  }

  /**
   * Stops periodic timers and flushes remaining queued entries before app teardown.
   *
   * @public
   * @async
   * @returns {Promise<void>} Resolves once timers are cleared and logs are flushed.
   * @example
   * await logManager.destroy();
   */
  async destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._stopPeriodicReports();

    if (this._enabled) {
      this._enqueueFormatted('INFO', 'LogManager:destroy', `SESSION END | ${new Date().toISOString()}`);
    }

    await this.flush();
  }
}

module.exports = LogManager;
