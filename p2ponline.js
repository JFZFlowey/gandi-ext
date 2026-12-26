/**
 * @fileoverview P2P Online Extension for Scratch / Gandi IDE
 * @version 7.8.0
 * @description Peer-to-peer networking extension powered by webconnect.
 *              Provides room-based messaging, peer discovery, cloud variables
 *              and latency measurement for multiplayer Scratch projects.
 *
 * @license MIT
 *
 * Architecture:
 *   - Uses webconnect UMD library for WebRTC / signaling transport.
 *   - Builds a logical peer-ID layer on top of raw connect IDs.
 *   - Heartbeat + timeout detects peer liveness.
 *   - Large messages are transparently chunked by UTF-8 byte length.
 *   - HAT blocks use monotonic event counters per block instance.
 */
(function (globalScratch) {
  'use strict';

  /* --------------------------------------------------------------------------
   * Constants & configuration
   * ------------------------------------------------------------------------ */

  /** Maximum payload size sent without chunking. */
  const MAX_DIRECT_SIZE = 1 * 1024 * 1024;

  /** Maximum size of a single chunk. */
  const CHUNK_SIZE = 256 * 1024;

  /** How long to keep an incomplete chunk buffer before discarding it. */
  const CHUNK_TIMEOUT_MS = 10 * 1000;

  /** How long a peer can stay silent before being marked offline. */
  const PEER_TIMEOUT_MS = 6 * 1000;

  /** Interval for sending heartbeats and checking timeouts. */
  const HEARTBEAT_INTERVAL_MS = 2 * 1000;

  /** Interval for broadcasting our identity to the room. */
  const ID_BROADCAST_INTERVAL_MS = 2 * 1000;

  /** Interval for polling the connection list and requesting unknown IDs. */
  const POLL_INTERVAL_MS = 2 * 1000;

  /** Timeout before warning about missing external network confirmation. */
  const NETWORK_CHECK_TIMEOUT_MS = 10 * 1000;

  /** Minimum interval between two pings to the same peer. */
  const PING_MIN_INTERVAL_MS = 1000;

  /* TurboWarp cloud-variable leaderboard snapshot (numeric-only transport). */
  const CLOUD_SNAPSHOT_CHUNK_DIGITS = 20000;
  const CLOUD_SNAPSHOT_CHUNK_COUNT = 5;
  const CLOUD_SNAPSHOT_MAX_DIGITS = CLOUD_SNAPSHOT_CHUNK_DIGITS * CLOUD_SNAPSHOT_CHUNK_COUNT;
  const CLOUD_SNAPSHOT_LEN_NAME = 'r9_cloud_len';
  const CLOUD_SNAPSHOT_CHUNK_PREFIX = 'r9_cloud_';
  const CLOUD_SNAPSHOT_ID_KEY = 'r9_stable_player_id_v1';
  const CLOUD_SNAPSHOT_BACKUP_KEY = 'r9_cloud_backup_v1';
  const CLOUD_SNAPSHOT_WS_URL = 'wss://clouddata.turbowarp.org';
  const CLOUD_SNAPSHOT_WS_PROJECT_ID = 'r9_rounds9_sample_candidate_lb_v1';

  async function r9CloudGzip(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  async function r9CloudGunzip(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  function r9CloudBytesToDecimal(bytes) {
    let n = 0n;
    for (let i = 0; i < bytes.length; i++) n = (n << 8n) + BigInt(bytes[i]);
    return n.toString(10);
  }
  function r9CloudDecimalToBytes(digits) {
    let hex = BigInt(digits).toString(16);
    if (hex.length % 2) hex = '0' + hex;
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  }

  function r9CloudNormalizeNameForCompare(name) {
    let s = String(name == null ? '' : name).replace(/[\r\n]+/g, ' ').trim();
    try { s = s.normalize('NFKC').toLowerCase(); } catch (_e) { s = s.toLowerCase(); }
    return s;
  }

  function r9CloudStatsRevision(stats) {
    if (stats === undefined || stats === null) return 0;
    const parts = String(stats).split('\t');
    if (parts.length < 26) return 0;
    const rev = Number(parts[25]);
    return Number.isFinite(rev) && rev > 0 ? rev : 0;
  }

  /** Delay before auto-reconnecting after an unexpected disconnect. */
  const AUTO_RECONNECT_DELAY_MS = 3 * 1000;

  /** Library CDN sources, used in order with fallback. */
  const LIBRARY_SOURCES = [
    'https://cdn.jsdelivr.net/npm/webconnect/dist/umd/webconnect.js',
    'https://unpkg.com/webconnect/dist/umd/webconnect.js'
  ];

  /** Default room / application identifiers. */
  const DEFAULT_CHANNEL = 'scratch-p2p-default';
  const APP_NAME = 'scratch-p2p';

  /** Protocol packet types. */
  const PacketType = Object.freeze({
    CHUNK: 'chunk',
    ID_BROADCAST: 'id_broadcast',
    ID_REQUEST: 'id_request',
    CLOUD_VAR: 'cloudvar',
    HEARTBEAT: 'heartbeat',
    PEER_LIST: 'peer_list',
    PING: 'ping',
    PONG: 'pong'
  });

  /** HAT event categories. */
  const HatEventType = Object.freeze({
    MESSAGE: 'message',
    CONNECT: 'connect',
    DISCONNECT: 'disconnect',
    CLOUD_VAR: 'cloudVar'
  });

  /** Possible connection status strings returned to users. */
  const Status = Object.freeze({
    OFFLINE: '未联网',
    LOADING: '库加载中',
    UNINITIALIZED: '未初始化',
    REGISTERING: '注册中',
    REGISTERED_NO_PEERS: '已注册 (未发现其他用户)',
    REGISTERED_EMPTY: '已注册 (暂无其他用户)',
    CONNECTED: '已连接'
  });

  /* --------------------------------------------------------------------------
   * Utility helpers
   * ------------------------------------------------------------------------ */

  /**
   * Encodes a string as UTF-8 and returns its byte length.
   * @param {string} str
   * @returns {number}
   */
  function byteLength(str) {
    return new TextEncoder().encode(str).length;
  }

  /**
   * Coerces a value to a trimmed string, or null if empty / not provided.
   * @param {*} value
   * @returns {string|null}
   */
  function toTrimmedString(value) {
    if (value === null || value === undefined || value === '') return null;
    const s = String(value).trim();
    return s.length > 0 ? s : null;
  }

  /**
   * Generates a short random token for correlation IDs.
   * @returns {string}
   */
  function randomToken() {
    return Math.random().toString(36).slice(2, 11);
  }

  /**
   * Safely serializes an object to JSON; falls back to a string representation.
   * @param {*} value
   * @returns {string}
   */
  function safeStringify(value) {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value);
    } catch (_e) {
      return String(value);
    }
  }

  /**
   * Checks whether the execution environment is a browser with an online/offline API.
   * @returns {boolean}
   */
  function isBrowserOnline() {
    return typeof navigator !== 'undefined' && navigator.onLine === false ? false : true;
  }

  /* --------------------------------------------------------------------------
   * Logger
   * ------------------------------------------------------------------------ */

  /** Simple prefixed logger. */
  const Log = {
    /**
     * @param {string} level
     * @param {...*} args
     */
    _emit(level, ...args) {
      if (typeof console !== 'undefined' && typeof console[level] === 'function') {
        console[level]('[P2P]', ...args);
      }
    },
    debug(...args) { this._emit('debug', ...args); },
    info(...args) { this._emit('log', ...args); },
    warn(...args) { this._emit('warn', ...args); },
    error(...args) { this._emit('error', ...args); }
  };

  /* --------------------------------------------------------------------------
   * Class: P2POnline
   * ------------------------------------------------------------------------ */

  class P2POnline {
    constructor() {
      if (typeof window !== "undefined") window.__r9p2p = this;

      /** @type {any|null} The underlying webconnect instance. */
      this._connection = null;

      /** @type {string} Raw connect ID assigned by webconnect. */
      this._rawId = '';

      /** @type {string} User-facing identity chosen by the project. */
      this._myId = '';

      /** @type {string} Last plain message received. */
      this._lastMessage = '';

      /** @type {string} Sender ID of the last message. */
      this._lastSender = '';

      /** @type {boolean} Whether init was called before the library loaded. */
      this._pendingInit = false;

      /** @type {string} Desired channel name. */
      this._channelName = DEFAULT_CHANNEL;

      /** @type {string} Channel currently joined. */
      this._joinedChannel = '';

      /** @type {boolean} True when the webconnect UMD library is available. */
      this._libraryLoaded = false;

      /** @type {number} Number of CDN sources attempted. */
      this._libraryLoadAttempts = 0;

      // Timer handles
      this._pollTimer = null;
      this._broadcastTimer = null;
      this._chunkCleanupTimer = null;
      this._heartbeatTimer = null;
      this._networkCheckTimer = null;
      this._reconnectTimer = null;

      // Cloud-variable leaderboard snapshot state
      this._cloudSnapshotTimer = null;
      this._cloudSnapshotBusy = false;
      this._cloudSnapshotReadyAt = 0;
      this._cloudSnapshotLastRaw = null;
      this._cloudSnapshotLastSyncedSig = null;
      this._cloudSnapshotRetryAfter = 0;
      this._cloudSnapshotBackupLoaded = false;
      this._cloudSnapshotLastBackupSig = null;
      this._cloudWs = null;
      this._cloudWsReady = false;
      this._cloudWsReconnectAfter = 0;

      // State
      this._allPeers = [];
      this._ready = false;
      this._networkConfirmed = false;

      // Chunk reassembly buffers: key = "{rawId}_{chunkId}"
      this._pendingChunks = Object.create(null);

      // Identity mappings
      this._idToRaw = Object.create(null);
      this._rawToId = Object.create(null);

      // Event bookkeeping for join/leave HAT blocks
      this._lastJoinedPeer = '';
      this._lastLeftPeer = '';

      // Cloud variables: { [peerId]: { [name]: value } }
      this._cloudVars = Object.create(null);
      this._lastChangedVarPeer = '';
      this._lastChangedVarName = '';

      // Peer liveness / latency
      this._peerLastSeen = Object.create(null);
      this._peerLatency = Object.create(null);
      this._pendingPing = Object.create(null);
      this._lastPingTime = Object.create(null);

      // HAT block state
      this._hatCounters = {
        [HatEventType.MESSAGE]: 0,
        [HatEventType.CONNECT]: 0,
        [HatEventType.DISCONNECT]: 0,
        [HatEventType.CLOUD_VAR]: 0
      };
      this._hatLastSeen = Object.create(null);
      this._hatCloudVarName = '';

      this._bindHandlers();
      this._loadLibrary();
      this._startCloudSnapshotSync();
    }

    /* ------------------------------------------------------------------------
     * Internal lifecycle
     * ---------------------------------------------------------------------- */

    /** Binds all callbacks so they retain `this` context. */
    _bindHandlers() {
      this._onConnect = this._onConnect.bind(this);
      this._onDisconnect = this._onDisconnect.bind(this);
      this._onReceive = this._onReceive.bind(this);
      this._onMyId = this._onMyId.bind(this);
      this._pollPeers = this._pollPeers.bind(this);
      this._broadcastMyId = this._broadcastMyId.bind(this);
      this._cleanupChunks = this._cleanupChunks.bind(this);
      this._sendHeartbeat = this._sendHeartbeat.bind(this);
      this._checkPeerTimeouts = this._checkPeerTimeouts.bind(this);
    }

    /** Loads the webconnect library from CDN with fallback. */
    _loadLibrary() {
      if (typeof window !== 'undefined' && typeof window.webconnect === 'function') {
        this._libraryLoaded = true;
        Log.info('webConnect library already cached');
        return;
      }

      const url = LIBRARY_SOURCES[this._libraryLoadAttempts] || LIBRARY_SOURCES[0];
      this._libraryLoadAttempts += 1;

      const script = document.createElement('script');
      script.src = url;
      script.async = true;
      script.onload = () => {
        this._libraryLoaded = true;
        Log.info('webConnect library loaded from', url);
        if (this._pendingInit) {
          this._pendingInit = false;
          this._doInit();
        }
      };
      script.onerror = () => {
        Log.error('Failed to load webConnect from', url);
        if (this._libraryLoadAttempts < LIBRARY_SOURCES.length) {
          Log.info('Trying fallback library source...');
          this._loadLibrary();
        } else {
          Log.error('All webConnect sources failed. Please check the network.');
        }
      };
      document.head.appendChild(script);
    }

    /** Clears all active timers. */
    _clearTimers() {
      [
        ['_pollTimer', clearInterval],
        ['_broadcastTimer', clearInterval],
        ['_chunkCleanupTimer', clearInterval],
        ['_heartbeatTimer', clearInterval],
        ['_networkCheckTimer', clearTimeout],
        ['_reconnectTimer', clearTimeout]
      ].forEach(([key, clearer]) => {
        if (this[key]) {
          clearer(this[key]);
          this[key] = null;
        }
      });
    }

    /* ------------------------------------------------------------------------
     * Scratch extension metadata
     * ---------------------------------------------------------------------- */

    getInfo() {
      return {
        id: 'p2ponline',
        name: 'P2P 联机',
        color1: '#4CAF50',
        color2: '#66BB6A',
        blockIconURI: this._networkIcon(),
        menuIconURI: this._networkIcon(),
        blocks: [
          // --- Identity & room ---
          {
            opcode: 'setMyId',
            blockType: globalScratch.BlockType.COMMAND,
            text: '设置我的ID为 [ID]',
            arguments: {
              ID: { type: globalScratch.ArgumentType.STRING, defaultValue: 'Player1' }
            }
          },
          {
            opcode: 'init',
            blockType: globalScratch.BlockType.COMMAND,
            text: '加入频道 [CHANNEL]',
            arguments: {
              CHANNEL: { type: globalScratch.ArgumentType.STRING, defaultValue: 'room-1' }
            }
          },
          {
            opcode: 'refreshPeerList',
            blockType: globalScratch.BlockType.COMMAND,
            text: '刷新用户列表'
          },
          {
            opcode: 'disconnect',
            blockType: globalScratch.BlockType.COMMAND,
            text: '断开连接'
          },

          '---',

          // --- Messaging ---
          {
            opcode: 'send',
            blockType: globalScratch.BlockType.COMMAND,
            text: '发送 [MESSAGE] 给 [PEER_ID]',
            arguments: {
              MESSAGE: { type: globalScratch.ArgumentType.STRING, defaultValue: 'Hello!' },
              PEER_ID: { type: globalScratch.ArgumentType.STRING, defaultValue: '' }
            }
          },
          {
            opcode: 'broadcast',
            blockType: globalScratch.BlockType.COMMAND,
            text: '广播 [MESSAGE]',
            arguments: {
              MESSAGE: { type: globalScratch.ArgumentType.STRING, defaultValue: 'Hello everyone!' }
            }
          },
          {
            opcode: 'whenMessageReceived',
            blockType: globalScratch.BlockType.HAT,
            text: '收到消息时',
            isEdgeActivated: true
          },
          {
            opcode: 'getLastMessage',
            blockType: globalScratch.BlockType.REPORTER,
            text: '最后收到的消息'
          },
          {
            opcode: 'getLastSender',
            blockType: globalScratch.BlockType.REPORTER,
            text: '最后消息发送者'
          },

          '---',

          // --- Cloud variables ---
          {
            opcode: 'setMyVar',
            blockType: globalScratch.BlockType.COMMAND,
            text: '设置我的变量 [NAME] 为 [VALUE]',
            arguments: {
              NAME: { type: globalScratch.ArgumentType.STRING, defaultValue: 'score' },
              VALUE: { type: globalScratch.ArgumentType.STRING, defaultValue: '100' }
            }
          },
          {
            opcode: 'getPeerVar',
            blockType: globalScratch.BlockType.REPORTER,
            text: 'ID: [PEER_ID] 的变量 [NAME]',
            arguments: {
              PEER_ID: { type: globalScratch.ArgumentType.STRING, defaultValue: '' },
              NAME: { type: globalScratch.ArgumentType.STRING, defaultValue: 'score' }
            }
          },
          {
            opcode: 'whenCloudVarChanged',
            blockType: globalScratch.BlockType.HAT,
            text: '当变量 [NAME] 变化时',
            arguments: {
              NAME: { type: globalScratch.ArgumentType.STRING, defaultValue: '' }
            },
            isEdgeActivated: true
          },
          {
            opcode: 'getLastChangedVarName',
            blockType: globalScratch.BlockType.REPORTER,
            text: '最后变化的变量名'
          },
          {
            opcode: 'getLastChangedVarPeer',
            blockType: globalScratch.BlockType.REPORTER,
            text: '最后修改变量的用户'
          },

          '---',

          // --- Peer management ---
          {
            opcode: 'whenPeerConnected',
            blockType: globalScratch.BlockType.HAT,
            text: '有新用户加入时',
            isEdgeActivated: true
          },
          {
            opcode: 'whenPeerDisconnected',
            blockType: globalScratch.BlockType.HAT,
            text: '有用户离开时',
            isEdgeActivated: true
          },
          {
            opcode: 'getJoinedPeerId',
            blockType: globalScratch.BlockType.REPORTER,
            text: '加入者ID'
          },
          {
            opcode: 'getLeftPeerId',
            blockType: globalScratch.BlockType.REPORTER,
            text: '离开者ID'
          },
          {
            opcode: 'getMyId',
            blockType: globalScratch.BlockType.REPORTER,
            text: '我的 ID'
          },
          {
            opcode: 'getAllPeers',
            blockType: globalScratch.BlockType.REPORTER,
            text: '所有在线用户'
          },
          {
            opcode: 'getOtherPeerCount',
            blockType: globalScratch.BlockType.REPORTER,
            text: '在线用户数量'
          },
          {
            opcode: 'hasPeerId',
            blockType: globalScratch.BlockType.BOOLEAN,
            text: '有用户 [ID] 在线？',
            arguments: {
              ID: { type: globalScratch.ArgumentType.STRING, defaultValue: 'Player1' }
            }
          },
          {
            opcode: 'getConnectionStatus',
            blockType: globalScratch.BlockType.REPORTER,
            text: '连接状态'
          },
          {
            opcode: 'isReady',
            blockType: globalScratch.BlockType.BOOLEAN,
            text: '已就绪？'
          },

          '---',

          // --- Diagnostics ---
          {
            opcode: 'getPeerLatency',
            blockType: globalScratch.BlockType.REPORTER,
            text: '与 [ID] 的延迟 (ms)',
            arguments: {
              ID: { type: globalScratch.ArgumentType.STRING, defaultValue: '' }
            }
          },

          '---',

          // --- Local leaderboard aggregation (rounds9 leaderboard) -------------
          // Reads the r9stats cloud variable from every online peer and ranks
          // locally. No server is involved.
          {
            opcode: 'leaderboardText',
            blockType: globalScratch.BlockType.REPORTER,
            text: '排行榜文本 模式 [MODE] 榜单 [BOARD] 语言 [LANG] 起始 [START] 每页 [COUNT] 选中 [SELECT]',
            arguments: {
              MODE: { type: globalScratch.ArgumentType.NUMBER, defaultValue: 1 },
              BOARD: { type: globalScratch.ArgumentType.NUMBER, defaultValue: 1 },
              LANG: { type: globalScratch.ArgumentType.NUMBER, defaultValue: 1 },
              START: { type: globalScratch.ArgumentType.NUMBER, defaultValue: 0 },
              COUNT: { type: globalScratch.ArgumentType.NUMBER, defaultValue: 10 },
              SELECT: { type: globalScratch.ArgumentType.NUMBER, defaultValue: 2 }
            }
          },
          {
            opcode: 'leaderboardCount',
            blockType: globalScratch.BlockType.REPORTER,
            text: '排行榜人数 模式 [MODE] 榜单 [BOARD]',
            arguments: {
              MODE: { type: globalScratch.ArgumentType.NUMBER, defaultValue: 1 },
              BOARD: { type: globalScratch.ArgumentType.NUMBER, defaultValue: 1 }
            }
          }
        ]
      };
    }

    /**
     * Generates the extension icon as a base64-encoded SVG.
     * @returns {string}
     */
    _networkIcon() {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40">
        <rect width="40" height="40" rx="6" fill="#4CAF50"/>
        <circle cx="20" cy="20" r="5" fill="white"/>
        <circle cx="10" cy="12" r="4" fill="white"/>
        <circle cx="30" cy="12" r="4" fill="white"/>
        <circle cx="10" cy="28" r="4" fill="white"/>
        <circle cx="30" cy="28" r="4" fill="white"/>
        <line x1="20" y1="20" x2="10" y2="12" stroke="white" stroke-width="1.5" opacity="0.8"/>
        <line x1="20" y1="20" x2="30" y2="12" stroke="white" stroke-width="1.5" opacity="0.8"/>
        <line x1="20" y1="20" x2="10" y2="28" stroke="white" stroke-width="1.5" opacity="0.8"/>
        <line x1="20" y1="20" x2="30" y2="28" stroke="white" stroke-width="1.5" opacity="0.8"/>
        <line x1="10" y1="12" x2="30" y2="12" stroke="white" stroke-width="1" opacity="0.4"/>
        <line x1="10" y1="28" x2="30" y2="28" stroke="white" stroke-width="1" opacity="0.4"/>
        <line x1="10" y1="12" x2="10" y2="28" stroke="white" stroke-width="1" opacity="0.4"/>
        <line x1="30" y1="12" x2="30" y2="28" stroke="white" stroke-width="1" opacity="0.4"/>
      </svg>`;
      return 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg)));
    }

    /* ------------------------------------------------------------------------
     * Public commands
     * ---------------------------------------------------------------------- */

    /**
     * Sets the user-facing identity. Changing the ID removes all local
     * records tied to the previous ID and re-broadcasts the new one if online.
     * @param {{ID: *}} args
     */
    setMyId(args) {
      const newId = toTrimmedString(args.ID);
      if (!newId || newId === this._myId) return;

      const oldId = this._myId;

      // Remove stale local records for the old identity.
      if (oldId) {
        this._removePeer(oldId);
        // Remove only our own previous-ID record. Other disconnected peers are kept.
        if (this._cloudVars[oldId]) delete this._cloudVars[oldId];
        Log.info('Removed old identity records for', oldId);
      }

      this._myId = newId;
      try { window.localStorage.setItem(CLOUD_SNAPSHOT_ID_KEY, newId); } catch (_e) { /* localStorage unavailable */ }

      // If already registered with a raw ID, re-establish self-mappings.
      if (this._rawId) {
        this._idToRaw[newId] = this._rawId;
        this._rawToId[this._rawId] = newId;
        if (!this._allPeers.includes(newId)) {
          this._allPeers.push(newId);
        }
      }

      Log.info('Identity set to', this._myId);

      if (this._connection) {
        this._broadcastMyId();
      }
    }

    /**
     * Joins (or switches to) a room channel.
     * @param {{CHANNEL: *}} args
     */
    init(args) {
      const channel = toTrimmedString(args.CHANNEL);
      if (channel) {
        this._channelName = channel;
      }

      // If the channel changed, disconnect first so we can re-join cleanly.
      if (this._connection && this._channelName !== this._joinedChannel) {
        Log.info('Switching channel:', this._joinedChannel, '->', this._channelName);
        this.disconnect();
      }

      if (!this._libraryLoaded) {
        this._pendingInit = true;
        Log.info('Library still loading; init queued');
        return;
      }

      this._doInit();
    }

    /** Performs the actual connection initialization. */
    _doInit() {
      if (this._connection) {
        Log.info('Already initialized');
        return;
      }

      if (!this._myId) {
        Log.warn('Cannot initialize: no identity set');
        return;
      }

      if (!isBrowserOnline()) {
        Log.warn('Browser reports offline status; aborting init');
        this._ready = false;
        return;
      }

      this._joinedChannel = this._channelName;

      try {
        this._connection = window.webconnect({
          appName: APP_NAME,
          channelName: this._channelName
        });
        this._connection.onConnect(this._onConnect);
        this._connection.onDisconnect(this._onDisconnect);
        this._connection.onReceive(this._onReceive);
        this._connection.getMyId(this._onMyId);
        Log.info('Joined channel:', this._channelName, 'identity:', this._myId);
      } catch (err) {
        Log.error('Initialization failed:', err);
        this._ready = false;
      }
    }

    /** Disconnects from the room and resets transient state. */
    disconnect() {
      this._clearTimers();

      if (this._connection) {
        try {
          this._connection.Disconnect();
        } catch (_e) {
          // Ignore cleanup errors.
        }
        this._connection = null;
      }

      // Preserve _myId intentionally; the rest is reset.
      this._rawId = '';
      this._joinedChannel = '';
      this._pendingInit = false;
      this._allPeers = [];
      this._ready = false;
      this._networkConfirmed = false;
      this._lastMessage = '';
      this._lastSender = '';
      this._pendingChunks = Object.create(null);
      this._lastJoinedPeer = '';
      this._lastLeftPeer = '';
      this._cloudVars = Object.create(null);
      this._lastChangedVarPeer = '';
      this._lastChangedVarName = '';
      this._idToRaw = Object.create(null);
      this._rawToId = Object.create(null);
      this._peerLastSeen = Object.create(null);
      this._peerLatency = Object.create(null);
      this._pendingPing = Object.create(null);
      this._lastPingTime = Object.create(null);

      this._hatCounters = {
        [HatEventType.MESSAGE]: 0,
        [HatEventType.CONNECT]: 0,
        [HatEventType.DISCONNECT]: 0,
        [HatEventType.CLOUD_VAR]: 0
      };
      this._hatLastSeen = Object.create(null);
      this._hatCloudVarName = '';

      Log.info('Disconnected; identity preserved as', this._myId);
    }

    /** Refreshes the peer list manually. */
    refreshPeerList() {
      this._pollPeers();
    }

    /* ------------------------------------------------------------------------
     * Connection event handlers
     * ---------------------------------------------------------------------- */

    /**
     * Fired when webconnect reports a new raw peer connection.
     * @param {{connectId: string}} attr
     */
    _onConnect(attr) {
      const rawId = attr.connectId;
      if (!rawId || !this._connection) return;
      if (!this._rawToId[rawId]) {
        this._send({ _type: PacketType.ID_REQUEST }, rawId);
      }
    }

    /**
     * Fired when webconnect reports a raw peer disconnection.
     * @param {{connectId: string}} attr
     */
    _onDisconnect(attr) {
      const rawId = attr.connectId;
      if (!rawId) return;

      if (rawId === this._rawId) {
        this._ready = false;
        Log.warn('Local connection lost; scheduling reconnect');
        this._scheduleReconnect();
        return;
      }

      const peerId = this._rawToId[rawId];
      if (peerId) {
        Log.info('Peer disconnected:', peerId);
        this._removePeer(peerId);
        this._lastLeftPeer = peerId;
        this._raiseHatEvent(HatEventType.DISCONNECT);
      }
    }

    /** Schedules an automatic reconnect after an unexpected disconnect. */
    _scheduleReconnect() {
      if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
      this._reconnectTimer = setTimeout(() => {
        if (!this._ready && this._connection && isBrowserOnline() && this._myId) {
          Log.info('Attempting automatic reconnect');
          try {
            this._connection.Disconnect();
          } catch (_e) { /* ignore */ }
          this._connection = null;
          this._rawId = '';
          this._doInit();
        }
      }, AUTO_RECONNECT_DELAY_MS);
    }

    /**
     * Fired when webconnect assigns us a raw connect ID.
     * @param {{connectId: string}} attr
     */
    _onMyId(attr) {
      if (!isBrowserOnline()) {
        Log.warn('Browser went offline before registration completed');
        this._ready = false;
        if (this._connection) {
          try {
            this._connection.Disconnect();
          } catch (_e) { /* ignore */ }
          this._connection = null;
        }
        return;
      }

      this._rawId = attr.connectId;
      this._ready = true;

      // Remove any stale mapping for this raw ID that pointed to a different identity.
      const staleId = this._rawToId[this._rawId];
      if (staleId && staleId !== this._myId) {
        delete this._idToRaw[staleId];
      }

      this._idToRaw[this._myId] = this._rawId;
      this._rawToId[this._rawId] = this._myId;

      if (!this._allPeers.includes(this._myId)) {
        this._allPeers.push(this._myId);
      }

      if (!this._cloudVars[this._myId]) {
        this._cloudVars[this._myId] = Object.create(null);
      }

      Log.info('Registered; rawId:', this._rawId, '-> identity:', this._myId);

      this._startNetworkCheck();
      this._broadcastMyId();
      this._startIdBroadcast();
      this._startPeerPolling();
      this._startChunkCleanup();
      this._startHeartbeat();
    }

    /* ------------------------------------------------------------------------
     * Packet routing
     * ---------------------------------------------------------------------- */

    /**
     * Main incoming packet dispatcher.
     * @param {*} data
     * @param {{connectId: string}} attr
     */
    _onReceive(data, attr) {
      const rawId = attr.connectId || 'unknown';
      if (rawId === this._rawId) return;

      this._confirmNetwork();

      if (data && typeof data === 'object') {
        switch (data._type) {
          case PacketType.CHUNK:
            this._handleChunk(data, rawId);
            return;
          case PacketType.ID_BROADCAST:
            this._handleIdBroadcast(data, rawId);
            return;
          case PacketType.ID_REQUEST:
            this._handleIdRequest(rawId);
            return;
          case PacketType.CLOUD_VAR:
            this._handleCloudVar(data);
            return;
          case PacketType.HEARTBEAT:
            this._handleHeartbeat(data, rawId);
            return;
          case PacketType.PEER_LIST:
            this._handlePeerListRelay(data, rawId);
            return;
          case PacketType.PING:
            this._handlePing(data, rawId);
            return;
          case PacketType.PONG:
            this._handlePong(data, rawId);
            return;
        }
      }

      // Plain user message.
      const senderId = this._rawToId[rawId] || rawId;
      const msg = safeStringify(data);
      this._lastMessage = msg;
      this._lastSender = senderId;
      this._raiseHatEvent(HatEventType.MESSAGE);
      Log.info('Message received from', senderId, ':', msg);
    }

    /* ------------------------------------------------------------------------
     * Identity broadcast / discovery
     * ---------------------------------------------------------------------- */

    /** Starts periodic identity broadcasts. */
    _startIdBroadcast() {
      if (this._broadcastTimer) clearInterval(this._broadcastTimer);
      this._broadcastMyId();
      this._broadcastTimer = setInterval(this._broadcastMyId, ID_BROADCAST_INTERVAL_MS);
    }

    /** Broadcasts our identity mapping to the room. */
    _broadcastMyId() {
      if (!this._connection || !this._myId) return;
      this._send({
        _type: PacketType.ID_BROADCAST,
        myId: this._myId,
        rawId: this._rawId
      }, null);
    }

    /**
     * Handles an incoming identity broadcast.
     * @param {{myId: string, rawId?: string}} data
     * @param {string} rawId
     */
    _handleIdBroadcast(data, rawId) {
      const peerId = data.myId;
      const peerRawId = data.rawId || rawId;

      if (!peerId || !peerRawId) return;
      if (peerRawId === this._rawId) return; // Ignore self (including pre-rename raw id).
      if (peerId === this._myId) return;

      this._idToRaw[peerId] = peerRawId;
      this._rawToId[peerRawId] = peerId;
      this._peerLastSeen[peerId] = Date.now();

      const isNew = !this._allPeers.includes(peerId);
      if (isNew) {
        this._allPeers.push(peerId);
        this._lastJoinedPeer = peerId;
        this._raiseHatEvent(HatEventType.CONNECT);
        Log.info('Peer joined:', peerId);

        // Relay known peers to the newcomer to assist NAT/mesh discovery.
        const knownPeers = this._allPeers.filter(p => p !== this._myId && p !== peerId);
        if (knownPeers.length > 0) {
          this._send({
            _type: PacketType.PEER_LIST,
            peers: knownPeers.map(pid => ({ myId: pid, rawId: this._idToRaw[pid] }))
          }, peerRawId);
          Log.info('Relayed peer list to', peerId, ':', knownPeers);
        }

        // Echo our identity back to the newcomer.
        this._send({
          _type: PacketType.ID_BROADCAST,
          myId: this._myId,
          rawId: this._rawId
        }, peerRawId);
      }
    }

    /**
     * Handles an explicit request for our identity.
     * @param {string} rawId
     */
    _handleIdRequest(rawId) {
      this._send({
        _type: PacketType.ID_BROADCAST,
        myId: this._myId,
        rawId: this._rawId
      }, rawId);
    }

    /**
     * Handles a relayed peer list from another member.
     * @param {{peers: Array<{myId: string, rawId: string}>}} data
     * @param {string} rawId
     */
    _handlePeerListRelay(data, rawId) {
      if (!Array.isArray(data.peers)) return;

      for (const peerInfo of data.peers) {
        const peerId = peerInfo.myId;
        const peerRawId = peerInfo.rawId;

        if (!peerId || !peerRawId) continue;
        if (peerRawId === this._rawId) continue;
        if (peerId === this._myId) continue;
        if (this._allPeers.includes(peerId)) continue;

        this._idToRaw[peerId] = peerRawId;
        this._rawToId[peerRawId] = peerId;
        this._allPeers.push(peerId);
        this._peerLastSeen[peerId] = Date.now();
        this._lastJoinedPeer = peerId;
        this._raiseHatEvent(HatEventType.CONNECT);
        Log.info('Peer discovered via relay:', peerId);

        // Request its identity explicitly as well.
        this._send({ _type: PacketType.ID_REQUEST }, peerRawId);
      }
    }

    /* ------------------------------------------------------------------------
     * Messaging
     * ---------------------------------------------------------------------- */

    /**
     * Sends a message to a single peer.
     * @param {{MESSAGE: *, PEER_ID: *}} args
     */
    send(args) {
      const msg = args.MESSAGE;
      const peerId = toTrimmedString(args.PEER_ID);
      if (msg === null || msg === undefined || !peerId || !this._connection) {
        Log.warn('send() aborted: missing message, peer, or connection');
        return;
      }

      const rawId = this._getRawId(peerId);
      if (!rawId) {
        Log.warn('send() aborted: unknown peer', peerId);
        return;
      }

      this._sendInternal(msg, rawId);
    }

    /**
     * Broadcasts a message to all peers.
     * @param {{MESSAGE: *}} args
     */
    broadcast(args) {
      const msg = args.MESSAGE;
      if (msg === null || msg === undefined || !this._connection) return;
      this._sendInternal(msg, null);
    }

    /**
     * Sends a string payload, chunking if it exceeds the direct limit.
     * @param {string|*} msg
     * @param {string|null} targetRawId null for broadcast.
     */
    _sendInternal(msg, targetRawId) {
      const msgStr = safeStringify(msg);
      if (byteLength(msgStr) > MAX_DIRECT_SIZE) {
        this._sendChunked(msgStr, targetRawId);
      } else {
        this._send(msgStr, targetRawId);
      }
    }

    /**
     * Low-level send wrapper that silently fails when the connection is unavailable.
     * @param {string|object} data
     * @param {string|null} targetRawId
     * @returns {boolean}
     */
    _send(data, targetRawId) {
      if (!this._connection) return false;
      try {
        this._connection.Send(data, { connectId: targetRawId === undefined ? null : targetRawId });
        return true;
      } catch (e) {
        Log.warn('Send failed:', e && e.message ? e.message : e);
        return false;
      }
    }

    /**
     * Sends a JSON object directly or chunked.
     * @param {object} data
     * @param {string|null} targetRawId
     */
    _sendRawObject(data, targetRawId) {
      const dataStr = JSON.stringify(data);
      if (byteLength(dataStr) > MAX_DIRECT_SIZE) {
        this._sendChunked(dataStr, targetRawId);
      } else {
        this._send(data, targetRawId);
      }
    }

    /**
     * Splits a string into pieces whose UTF-8 byte length is <= maxBytes.
     * @param {string} str
     * @param {number} maxBytes
     * @returns {string[]}
     */
    _splitByBytes(str, maxBytes) {
      const pieces = [];
      let buffer = '';
      let bytes = 0;

      for (const ch of str) {
        const charBytes = byteLength(ch);
        if (bytes > 0 && bytes + charBytes > maxBytes) {
          pieces.push(buffer);
          buffer = '';
          bytes = 0;
        }
        buffer += ch;
        bytes += charBytes;
      }

      if (buffer !== '' || pieces.length === 0) {
        pieces.push(buffer);
      }
      return pieces;
    }

    /**
     * Transmits a large string as a sequence of chunks.
     * @param {string} msgStr
     * @param {string|null} targetRawId
     */
    _sendChunked(msgStr, targetRawId) {
      const chunkId = `${Date.now()}_${randomToken()}`;
      const pieces = this._splitByBytes(msgStr, CHUNK_SIZE);
      const total = pieces.length;

      for (let i = 0; i < total; i++) {
        this._send({
          _type: PacketType.CHUNK,
          id: chunkId,
          index: i,
          total: total,
          data: pieces[i]
        }, targetRawId);
      }
    }

    /**
     * Reassembles incoming chunks and dispatches the completed payload.
     * @param {{id: string, index: number, total: number, data: string}} chunk
     * @param {string} rawId
     */
    _handleChunk(chunk, rawId) {
      if (rawId === this._rawId) return;

      const key = `${rawId}_${chunk.id}`;
      let entry = this._pendingChunks[key];
      if (!entry || entry.total !== chunk.total) {
        entry = {
          total: chunk.total,
          data: new Array(chunk.total),
          timestamp: Date.now()
        };
        this._pendingChunks[key] = entry;
      }

      if (chunk.index < 0 || chunk.index >= entry.total) return;
      entry.data[chunk.index] = chunk.data;

      const received = entry.data.filter(item => typeof item === 'string').length;
      if (received !== entry.total) return;

      const fullMsg = entry.data.join('');
      delete this._pendingChunks[key];

      let parsed = null;
      let isSpecial = false;
      try {
        parsed = JSON.parse(fullMsg);
        if (parsed && typeof parsed === 'object' && parsed._type) {
          switch (parsed._type) {
            case PacketType.ID_BROADCAST:
              this._handleIdBroadcast(parsed, rawId);
              isSpecial = true;
              break;
            case PacketType.CLOUD_VAR:
              this._handleCloudVar(parsed);
              isSpecial = true;
              break;
            case PacketType.PEER_LIST:
              this._handlePeerListRelay(parsed, rawId);
              isSpecial = true;
              break;
            case PacketType.HEARTBEAT:
              this._handleHeartbeat(parsed, rawId);
              isSpecial = true;
              break;
            case PacketType.PING:
              this._handlePing(parsed, rawId);
              isSpecial = true;
              break;
            case PacketType.PONG:
              this._handlePong(parsed, rawId);
              isSpecial = true;
              break;
          }
        }
      } catch (_e) {
        // Not JSON: treat as plain message.
      }

      if (!isSpecial) {
        const senderId = this._rawToId[rawId] || rawId;
        this._lastMessage = fullMsg;
        this._lastSender = senderId;
        this._raiseHatEvent(HatEventType.MESSAGE);
      }
    }

    /** Cleans up incomplete chunk buffers older than CHUNK_TIMEOUT_MS. */
    _startChunkCleanup() {
      if (this._chunkCleanupTimer) clearInterval(this._chunkCleanupTimer);
      this._chunkCleanupTimer = setInterval(this._cleanupChunks, 5000);
    }

    _cleanupChunks() {
      const now = Date.now();
      for (const key of Object.keys(this._pendingChunks)) {
        const entry = this._pendingChunks[key];
        if (now - entry.timestamp > CHUNK_TIMEOUT_MS) {
          delete this._pendingChunks[key];
        }
      }
    }

    /* ------------------------------------------------------------------------
     * Heartbeat & peer timeout
     * ---------------------------------------------------------------------- */

    /** Starts periodic heartbeat sending and timeout checking. */
    _startHeartbeat() {
      if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = setInterval(() => {
        this._sendHeartbeat();
        this._checkPeerTimeouts();
      }, HEARTBEAT_INTERVAL_MS);
    }

    _sendHeartbeat() {
      if (!this._connection || !this._myId) return;
      this._send({
        _type: PacketType.HEARTBEAT,
        from: this._myId,
        time: Date.now()
      }, null);
    }

    /**
     * @param {{from?: string}} data
     * @param {string} rawId
     */
    _handleHeartbeat(data, rawId) {
      let peerId = data.from || this._rawToId[rawId];
      if (!peerId || peerId === this._myId) return;
      if (typeof peerId !== 'string') peerId = String(peerId);
      if (!peerId) return;
      this._peerLastSeen[peerId] = Date.now();
    }

    /** Removes peers that have not sent any traffic within PEER_TIMEOUT_MS. */
    _checkPeerTimeouts() {
      const now = Date.now();
      for (const peerId of [...this._allPeers]) {
        if (peerId === this._myId) continue;

        const lastSeen = this._peerLastSeen[peerId];
        if (!lastSeen) {
          this._peerLastSeen[peerId] = now;
          continue;
        }

        if (now - lastSeen > PEER_TIMEOUT_MS) {
          Log.info('Peer timed out:', peerId);
          this._removePeer(peerId);
          this._lastLeftPeer = peerId;
          this._raiseHatEvent(HatEventType.DISCONNECT);
        }
      }
    }

    /* ------------------------------------------------------------------------
     * Peer polling
     * ---------------------------------------------------------------------- */

    /** Starts periodic polling of the webconnect connection list. */
    _startPeerPolling() {
      if (this._pollTimer) clearInterval(this._pollTimer);
      this._pollPeers();
      this._pollTimer = setInterval(this._pollPeers, POLL_INTERVAL_MS);
    }

    _pollPeers() {
      if (!this._connection || !this._ready) return;
      this._broadcastMyId();

      if (typeof this._connection.getConnection !== 'function') return;

      try {
        this._connection.getConnection((attr) => {
          const connections = attr.connection || [];
          connections.forEach((rawId) => {
            if (rawId === this._rawId) return;
            if (!this._rawToId[rawId]) {
              this._send({ _type: PacketType.ID_REQUEST }, rawId);
            }
          });
        });
      } catch (_e) {
        // getConnection may not be supported; discovery still works via broadcasts.
      }
    }

    /* ------------------------------------------------------------------------
     * Cloud variables
     * ---------------------------------------------------------------------- */

    /**
     * Sets a cloud variable and broadcasts it to the room.
     * @param {{NAME: *, VALUE: *}} args
     */
    _cloudStatsWithRevision(raw) {
      const text = String(raw);
      const parts = text.split('\t');
      const current = this._cloudVars[this._myId] && this._cloudVars[this._myId].r9stats;
      if (current !== undefined) {
        const cp = String(current).split('\t');
        const same = cp.length >= 25 && parts.length >= 25 && cp.slice(0, 25).join('\t') === parts.slice(0, 25).join('\t');
        if (same && cp.length >= 26 && Number(cp[25]) > 0) return current;
      }
      const prevRev = current !== undefined ? r9CloudStatsRevision(current) : 0;
      const rev = Math.max(Date.now(), prevRev + 1);
      return parts.slice(0, 25).join('\t') + '\t' + rev;
    }

    setMyVar(args) {
      const name = toTrimmedString(args.NAME);
      let value = args.VALUE;
      if (name === 'r9stats') value = this._cloudStatsWithRevision(value);
      if (!name || !this._connection || !this._myId) {
        Log.warn('setMyVar() aborted: missing name or not connected');
        return;
      }

      if (!this._cloudVars[this._myId]) {
        this._cloudVars[this._myId] = Object.create(null);
      }
      this._cloudVars[this._myId][name] = value;
      this._lastChangedVarPeer = this._myId;
      this._lastChangedVarName = name;

      this._sendRawObject({
        _type: PacketType.CLOUD_VAR,
        name,
        value,
        from: this._myId,
        time: Date.now()
      }, null);
    }

    /**
     * Handles an incoming cloud variable update.
     * @param {{from: string, name: string, value: *}} data
     */
    _handleCloudVar(data) {
      const peerId = data.from;
      const name = data.name;
      const value = data.value;
      if (!peerId || !name || peerId === this._myId) return;

      if (!this._cloudVars[peerId]) {
        this._cloudVars[peerId] = Object.create(null);
      }
      if (name === 'r9stats') {
        const prevStats = this._cloudVars[peerId].r9stats;
        if (prevStats !== undefined && r9CloudStatsRevision(value) < r9CloudStatsRevision(prevStats)) return;
      }
      this._cloudVars[peerId][name] = value;
      this._lastChangedVarPeer = peerId;
      this._lastChangedVarName = name;
      this._raiseHatEvent(HatEventType.CLOUD_VAR, { name });
      Log.info('Cloud var sync:', peerId, name, '=', value);
    }

    /**
     * Reads a peer's cloud variable.
     * @param {{PEER_ID: *, NAME: *}} args
     * @returns {string}
     */
    getPeerVar(args) {
      const peerId = toTrimmedString(args.PEER_ID);
      const name = toTrimmedString(args.NAME);
      if (!peerId || !name) return '';

      const peerVars = this._cloudVars[peerId];
      if (peerVars && peerVars[name] !== undefined) {
        return String(peerVars[name]);
      }
      return '';
    }

    /* ------------------------------------------------------------------------
     * TurboWarp cloud-variable leaderboard snapshot
     * ---------------------------------------------------------------------- */

    _startCloudSnapshotSync() {
      if (this._cloudSnapshotTimer) return;
      this._cloudSnapshotTimer = setInterval(() => { this._cloudSnapshotTick(); }, 1200);
    }

    _cloudSnapshotStage() {
      try { return globalScratch.vm.runtime.getTargetForStage(); } catch (_e) { return null; }
    }

    _cloudSnapshotFindVar(name) {
      try {
        const stage = this._cloudSnapshotStage();
        if (!stage) return null;
        for (const v of Object.values(stage.variables)) {
          if (v && v.name === name) return v;
        }
      } catch (_e) {}
      return null;
    }

    _cloudSnapshotHasProvider() {
      return !!(this._cloudWs && this._cloudWs.readyState === 1 && this._cloudWsReady);
    }

    _cloudWsEnsure() {
      if (this._cloudWs) return;
      if (!this._myId) return;
      if (Date.now() < this._cloudWsReconnectAfter) return;
      let ws;
      try { ws = new WebSocket(CLOUD_SNAPSHOT_WS_URL); }
      catch (_e) { this._cloudWsReconnectAfter = Date.now() + 3000; return; }
      this._cloudWs = ws;
      this._cloudWsReady = false;
      ws.onopen = () => {
        if (this._cloudWs !== ws) return;
        try {
          ws.send(JSON.stringify({ method: 'handshake', project_id: CLOUD_SNAPSHOT_WS_PROJECT_ID, user: this._myId }) + '\n');
        } catch (_e) { return; }
        setTimeout(() => { if (this._cloudWs === ws && ws.readyState === 1) this._cloudWsReady = true; }, 1500);
      };
      ws.onmessage = (event) => {
        if (this._cloudWs === ws) this._cloudWsHandleMessage(event.data);
      };
      ws.onclose = () => {
        if (this._cloudWs === ws) {
          this._cloudWs = null;
          this._cloudWsReady = false;
          this._cloudWsReconnectAfter = Date.now() + 3000;
        }
      };
      ws.onerror = () => {};
    }

    _cloudWsHandleMessage(data) {
      let lines;
      try { lines = String(data).split('\n'); } catch (_e) { return; }
      for (const line of lines) {
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch (_e) { continue; }
        if (!msg || msg.method !== 'set') continue;
        let name = String(msg.name || '');
        if (name.startsWith('☁ ')) name = name.slice(2);
        else if (name.startsWith(':cloud: ')) name = name.slice(8);
        if (!name.startsWith('r9_cloud_')) continue;
        const v = this._cloudSnapshotFindVar(name);
        if (v) v.value = String(msg.value);
      }
    }

    _cloudWsSendSet(name, value) {
      const ws = this._cloudWs;
      if (!ws || ws.readyState !== 1) return false;
      try {
        ws.send(JSON.stringify({ method: 'set', name: '☁ ' + name, value: String(value) }) + '\n');
        return true;
      } catch (_e) { return false; }
    }

    _cloudSnapshotWriteVar(varObj, value) {
      varObj.value = String(value);
      this._cloudWsSendSet(varObj.name, varObj.value);
    }

    _cloudSnapshotReadDigits() {
      const lenVar = this._cloudSnapshotFindVar(CLOUD_SNAPSHOT_LEN_NAME);
      if (!lenVar) return null;
      const len = Math.trunc(Number(lenVar.value));
      if (!Number.isFinite(len) || len < 0 || len > CLOUD_SNAPSHOT_MAX_DIGITS) return null;
      if (len === 0) return '';
      const nChunks = Math.ceil(len / CLOUD_SNAPSHOT_CHUNK_DIGITS);
      if (nChunks > CLOUD_SNAPSHOT_CHUNK_COUNT) return null;
      let digits = '';
      for (let i = 0; i < nChunks; i++) {
        const v = this._cloudSnapshotFindVar(CLOUD_SNAPSHOT_CHUNK_PREFIX + i);
        const raw = v ? String(v.value) : '';
        if (!/^1\d+$/.test(raw) || raw.length !== CLOUD_SNAPSHOT_CHUNK_DIGITS + 1) return null;
        digits += raw.slice(1);
      }
      return digits.slice(0, len);
    }

    getDefaultName() {
      const id = this.getMyId() || this._myId || '';
      const digits = String(id).replace(/[^0-9]/g, '');
      return digits ? '玩家' + digits.slice(-6) : '';
    }

    _r9FindNameOwner(wanted) {
      let found = null;
      for (const id of Object.keys(this._cloudVars)) {
        if (id === this._myId) continue;
        const stats = this._cloudVars[id] && this._cloudVars[id].r9stats;
        if (typeof stats !== 'string' || !stats) continue;
        const name = stats.split('\t')[0];
        if (r9CloudNormalizeNameForCompare(name) !== wanted) continue;
        const rev = r9CloudStatsRevision(stats);
        if (!found || rev > found.rev) found = { id, name, stats, rev };
      }
      return found;
    }

    _r9RecordSummary(stats) {
      let p;
      try { p = String(stats).split('\t'); } catch (_e) { return ''; }
      if (!Array.isArray(p) || p.length < 25) return '';
      const labels = ['普通', '菜鸟', '困难', '疯狂'];
      const parts = [];
      for (let i = 0; i < 4; i++) {
        const clears = Number(p[1 + i * 2]) || 0;
        if (clears <= 0) continue;
        parts.push(labels[i] + ' ' + clears + '次 / 最佳' + p[2 + i * 2] + 'HP / 剩药' + p[9 + i] + '个');
      }
      return parts.join('；');
    }

    getNameConflictInfo(args) {
      const wanted = r9CloudNormalizeNameForCompare(args && args.NAME);
      if (!wanted || wanted === '玩家') return { status: 'placeholder', suggested: this.getDefaultName() };
      const owner = this._r9FindNameOwner(wanted);
      if (!owner) return { status: 'free' };
      return { status: 'taken', id: owner.id, name: owner.name, summary: this._r9RecordSummary(owner.stats) };
    }

    isNameTaken(args) {
      const wanted = r9CloudNormalizeNameForCompare(args && args.NAME);
      if (!wanted || wanted === '玩家') return false;
      return !!this._r9FindNameOwner(wanted);
    }

    _r9ApplyRecordToLocal(parts) {
      if (!Array.isArray(parts) || parts.length < 25) return false;
      const dest = [0, 1, 2, 4];
      const clears = new Array(5).fill(0);
      const best = new Array(5).fill(-1);
      const med = new Array(5).fill(-1);
      const tc = new Array(5).fill(0);
      const tb = new Array(5).fill(0);
      const tm = new Array(5).fill(0);
      for (let i = 0; i < 4; i++) {
        const j = dest[i];
        clears[j] = Number(parts[1 + i * 2]) || 0;
        best[j] = Number(parts[2 + i * 2]);
        med[j] = Number(parts[9 + i]);
        tc[j] = Number(parts[13 + i]) || 0;
        tb[j] = Number(parts[17 + i]) || 0;
        tm[j] = Number(parts[21 + i]) || 0;
      }
      const setList = (name, arr) => {
        const v = this._cloudSnapshotFindVar(name);
        if (v) v.value = arr;
      };
      setList('通关数_模式', clears);
      setList('最佳受伤_模式', best);
      setList('最高剩药_模式', med);
      setList('通关时间_模式', tc);
      setList('低伤时间_模式', tb);
      setList('剩药时间_模式', tm);
      try {
        for (let i = 0; i < 5; i++) {
          window.localStorage.setItem('sav_c' + i, String(clears[i]));
          window.localStorage.setItem('sav_b' + i, String(best[i]));
          window.localStorage.setItem('sav_m' + i, String(med[i]));
          window.localStorage.setItem('sav_tc' + i, String(tc[i]));
          window.localStorage.setItem('sav_tb' + i, String(tb[i]));
          window.localStorage.setItem('sav_tm' + i, String(tm[i]));
        }
        window.localStorage.setItem('sav_name', parts[0]);
      } catch (_e) { /* localStorage unavailable */ }
      const md = this._cloudSnapshotFindVar('联机_我的数据');
      if (md) md.value = parts.slice(0, 25).join('\t');
      const nm = this._cloudSnapshotFindVar('玩家名');
      if (nm) nm.value = parts[0];
      return true;
    }

    claimOldName(args) {
      const wanted = r9CloudNormalizeNameForCompare(args && args.NAME);
      if (!wanted || wanted === '玩家') return false;
      const owner = this._r9FindNameOwner(wanted);
      if (!owner) return false;
      const providedCode = String((args && args.CODE) == null ? '' : args.CODE).trim().toLowerCase();
      if (!providedCode || providedCode !== String(owner.id).toLowerCase()) return false;
      const parts = String(owner.stats).split('\t');
      if (parts.length < 25) return false;
      const curId = this._myId || this.getMyId();
      if (!curId || curId === owner.id) return false;
      const now = Date.now();
      const claimed = parts.slice(0, 25);
      claimed[0] = owner.name || parts[0];
      const oldRev = r9CloudStatsRevision(owner.stats) || 0;
      const cur = this._cloudVars[curId] && this._cloudVars[curId].r9stats;
      const curRev = r9CloudStatsRevision(cur) || 0;
      const newRev = Math.max(now, oldRev + 1, curRev + 1);
      claimed.push(String(newRev));
      this._r9ApplyRecordToLocal(parts);
      const own = this._cloudVars[curId] || (this._cloudVars[curId] = Object.create(null));
      own.r9stats = claimed.join('\t');
      const tomb = [''];
      for (let i = 0; i < 4; i++) { tomb.push('0'); tomb.push('-1'); }
      for (let i = 0; i < 4; i++) tomb.push('-1');
      for (let i = 0; i < 12; i++) tomb.push('0');
      tomb.push(String(Math.max(newRev + 1, Date.now())));
      const old = this._cloudVars[owner.id] || (this._cloudVars[owner.id] = Object.create(null));
      old.r9stats = tomb.join('\t');
      try { this.setMyVar({ NAME: 'r9stats', VALUE: claimed.slice(0, 25).join('\t') }); } catch (_e) {}
      this._cloudSnapshotLastSyncedSig = '';
      return true;
    }

    _r9EnsureDefaultName() {
      try {
        const v = this._cloudSnapshotFindVar('玩家名');
        if (!v || r9CloudNormalizeNameForCompare(v.value) !== '玩家') return;
        const name = this.getDefaultName();
        if (!name || r9CloudNormalizeNameForCompare(name) === '玩家') return;
        v.value = name;
        window.localStorage.setItem('sav_name', name);
      } catch (_e) {}
    }

    _cloudSnapshotRecords() {
      const out = {};
      for (const id of Object.keys(this._cloudVars).sort()) {
        const stats = this._cloudVars[id] && this._cloudVars[id].r9stats;
        if (typeof stats === 'string' && stats.length) out[id] = stats;
      }
      return out;
    }

    _cloudSnapshotWriterId() {
      const peers = Array.isArray(this._allPeers) ? this._allPeers : [];
      let best = '';
      for (const id of peers) if (id && (!best || id < best)) best = id;
      return best;
    }

    _cloudSnapshotMergeRecords(records) {
      let changed = false;
      for (const id of Object.keys(records)) {
        let cur = this._cloudVars[id];
        if (!cur) { cur = Object.create(null); this._cloudVars[id] = cur; }
        if (cur.r9stats === undefined || r9CloudStatsRevision(records[id]) > r9CloudStatsRevision(cur.r9stats)) {
          cur.r9stats = records[id];
          changed = true;
        }
      }
      return changed;
    }

    _cloudSnapshotLoadBackup() {
      try {
        const raw = window.localStorage.getItem(CLOUD_SNAPSHOT_BACKUP_KEY);
        if (!raw) return false;
        const obj = JSON.parse(raw);
        if (!obj || obj.v !== 1 || !obj.records || typeof obj.records !== 'object') return false;
        this._cloudSnapshotMergeRecords(obj.records);
        return true;
      } catch (_e) { return false; }
    }

    _cloudSnapshotSaveBackup() {
      try {
        const records = this._cloudSnapshotRecords();
        const sig = JSON.stringify(records);
        if (sig === this._cloudSnapshotLastBackupSig) return;
        window.localStorage.setItem(CLOUD_SNAPSHOT_BACKUP_KEY, JSON.stringify({ v: 1, t: Date.now(), records }));
        this._cloudSnapshotLastBackupSig = sig;
      } catch (_e) { /* localStorage unavailable or quota exceeded */ }
    }

    async _cloudSnapshotDecode(digits) {
      const packed = r9CloudDecimalToBytes(digits);
      if (!packed.length) return null;
      let payload = packed.slice(1);
      if (packed[0] === 1) payload = await r9CloudGunzip(payload);
      const snap = JSON.parse(new TextDecoder().decode(payload));
      if (!snap || snap.v !== 1 || !snap.records || typeof snap.records !== 'object') return null;
      const records = {};
      for (const id of Object.keys(snap.records)) {
        const stats = snap.records[id];
        if (typeof stats === 'string' && stats.length) records[id] = stats;
      }
      return records;
    }

    async _cloudSnapshotEncode(records) {
      const json = JSON.stringify({ v: 1, t: Date.now(), records });
      const raw = new TextEncoder().encode(json);
      let flag = 0;
      let data;
      try { data = await r9CloudGzip(raw); flag = 1; }
      catch (_e) { data = raw; }
      const packed = new Uint8Array(data.length + 1);
      packed[0] = flag;
      packed.set(data, 1);
      return r9CloudBytesToDecimal(packed);
    }

    async _cloudSnapshotUpload(records, signature) {
      if (!this._cloudSnapshotHasProvider()) throw new Error('cloud provider not available');
      const digits = await this._cloudSnapshotEncode(records);
      if (digits.length > CLOUD_SNAPSHOT_MAX_DIGITS) throw new Error('cloud snapshot too large: ' + digits.length);
      const lenVar = this._cloudSnapshotFindVar(CLOUD_SNAPSHOT_LEN_NAME);
      if (!lenVar) throw new Error('cloud length variable missing');
      const nChunks = Math.ceil(digits.length / CLOUD_SNAPSHOT_CHUNK_DIGITS);
      // Set length to 0 first so readers never see a half-written snapshot.
      this._cloudSnapshotWriteVar(lenVar, '0');
      for (let i = 0; i < nChunks; i++) {
        const v = this._cloudSnapshotFindVar(CLOUD_SNAPSHOT_CHUNK_PREFIX + i);
        if (!v) throw new Error('cloud chunk variable missing: ' + i);
        const chunk = digits.slice(i * CLOUD_SNAPSHOT_CHUNK_DIGITS, (i + 1) * CLOUD_SNAPSHOT_CHUNK_DIGITS).padEnd(CLOUD_SNAPSHOT_CHUNK_DIGITS, '0');
        this._cloudSnapshotWriteVar(v, '1' + chunk);
      }
      this._cloudSnapshotWriteVar(lenVar, String(digits.length));
      this._cloudSnapshotLastSyncedSig = signature;
    }

    _cloudSnapshotTick() {
      this._cloudWsEnsure();
      this._r9EnsureDefaultName();
      if (!this._cloudSnapshotBackupLoaded) {
        this._cloudSnapshotBackupLoaded = true;
        this._cloudSnapshotLoadBackup();
      }
      this._cloudSnapshotSaveBackup();
      if (this._cloudSnapshotBusy) return;
      try {
        const now = Date.now();
        if (!this._cloudSnapshotReadyAt) this._cloudSnapshotReadyAt = now + 8000;

        // 1. Read a new cloud snapshot and merge records that we do not have yet.
        let digits = null;
        try { digits = this._cloudSnapshotReadDigits(); } catch (_e) { digits = null; }
        if (digits !== null && digits !== this._cloudSnapshotLastRaw) {
          this._cloudSnapshotLastRaw = digits;
          if (digits.length > 0) {
            this._cloudSnapshotBusy = true;
            this._cloudSnapshotDecode(digits).then((records) => {
              if (!records) return;
              this._cloudSnapshotMergeRecords(records);
              try { this._cloudSnapshotLastSyncedSig = JSON.stringify(records); } catch (_e) {}
            }).catch((err) => {
              console.warn('[P2P] cloud snapshot decode failed:', err && err.message ? err.message : err);
            }).finally(() => { this._cloudSnapshotBusy = false; });
            return;
          }
        }

        // 2. Upload when this is the elected online writer and something changed.
        if (!this._ready || now < this._cloudSnapshotReadyAt || !this._cloudSnapshotHasProvider()) return;
        if (this._cloudSnapshotWriterId() !== this._myId) return;
        const records = this._cloudSnapshotRecords();
        const signature = JSON.stringify(records);
        if (!signature || signature === '{}' || signature === this._cloudSnapshotLastSyncedSig) return;
        if (now < this._cloudSnapshotRetryAfter) return;
        this._cloudSnapshotBusy = true;
        this._cloudSnapshotUpload(records, signature).catch((err) => {
          this._cloudSnapshotRetryAfter = Date.now() + 5000;
          console.warn('[P2P] cloud snapshot upload failed:', err && err.message ? err.message : err);
        }).finally(() => { this._cloudSnapshotBusy = false; });
      } catch (err) {
        console.warn('[P2P] cloud snapshot tick failed:', err && err.message ? err.message : err);
      }
    }

    getLastChangedVarName() {
      return this._lastChangedVarName;
    }

    getLastChangedVarPeer() {
      return this._lastChangedVarPeer;
    }

    /* ------------------------------------------------------------------------
     * Local leaderboard aggregation (rounds9 leaderboard)
     * ---------------------------------------------------------------------- */

    /**
     * r9stats format (TAB separated):
     * name, clears1, best1, clears2, best2, clears3, best3, clears4, best4
     * Modes 1..4 are 普通/菜鸟/困难/疯狂. best is -1 when there is no clear yet.
     * @param {*} args
     * @returns {Array<{peerId:string,name:string,clears:number,best:number}>}
     */
    _r9RankedEntries(modeNumber, boardNumber) {
      const mode = Math.max(1, Math.min(4, Math.trunc(Number(modeNumber)) || 1));
      const board = Math.max(1, Math.min(3, Math.trunc(Number(boardNumber)) || 1));
      const entries = [];
      for (const peerId of Object.keys(this._cloudVars)) {
        const vars = this._cloudVars[peerId];
        if (!vars || vars.r9stats === undefined) continue;
        const parts = String(vars.r9stats).split('\t');
        if (parts.length < 9) continue;
        const name = parts[0] || peerId;
        const index = 1 + (mode - 1) * 2;
        const clears = Number(parts[index]);
        const best = Number(parts[index + 1]);
        if (!Number.isFinite(clears) || !Number.isFinite(best)) continue;
        let med = -1;
        if (parts.length >= 13) {
          const rawMed = parts[9 + (mode - 1)];
          if (rawMed !== undefined && rawMed !== '') {
            const parsedMed = Number(rawMed);
            if (Number.isFinite(parsedMed)) med = parsedMed;
          }
        }
        let clearTime = 0;
        let bestTime = 0;
        let medTime = 0;
        if (parts.length >= 25) {
          const readTime = (fieldIndex) => {
            const raw = parts[fieldIndex];
            if (raw === undefined || raw === '') return 0;
            const value = Number(raw);
            return Number.isFinite(value) && value > 0 ? value : 0;
          };
          clearTime = readTime(13 + (mode - 1));
          bestTime = readTime(17 + (mode - 1));
          medTime = readTime(21 + (mode - 1));
        }
        entries.push({ peerId, name, clears, best, med, clearTime, bestTime, medTime });
      }
      const eligible = board === 1
        ? entries.filter((entry) => entry.clears > 0)
        : board === 2
          ? entries.filter((entry) => entry.clears > 0 && entry.best >= 0)
          : entries.filter((entry) => entry.clears > 0 && entry.med >= 0);
      // 同分时：先达成者在前；旧数据没有时间记录，排在有时间的后面
      const timeRank = (value) => (value > 0 ? value : Number.POSITIVE_INFINITY);
      if (board === 1) {
        eligible.sort((a, b) => b.clears - a.clears || timeRank(a.clearTime) - timeRank(b.clearTime) || a.peerId.localeCompare(b.peerId));
      } else if (board === 2) {
        eligible.sort((a, b) => a.best - b.best || timeRank(a.bestTime) - timeRank(b.bestTime) || a.peerId.localeCompare(b.peerId));
      } else {
        eligible.sort((a, b) => b.med - a.med || timeRank(a.medTime) - timeRank(b.medTime) || a.peerId.localeCompare(b.peerId));
      }
      return eligible;
    }

    leaderboardCount(args) {
      return String(Math.min(100, this._r9RankedEntries(args.MODE, args.BOARD).length));
    }

    leaderboardText(args) {
      const mode = Math.max(1, Math.min(4, Math.trunc(Number(args.MODE)) || 1));
      const board = Math.max(1, Math.min(3, Math.trunc(Number(args.BOARD)) || 1));
      const isChinese = Number(args.LANG) === 1;
      const offset = Math.max(0, Math.trunc(Number(args.START)) || 0);
      const count = Math.max(1, Math.min(50, Math.trunc(Number(args.COUNT)) || 10));
      const selected = Math.max(1, Math.min(4, Math.trunc(Number(args.SELECT)) || 2));
      const allEntries = this._r9RankedEntries(mode, board);
      const entries = allEntries.slice(0, 100);
      const modeChi = ['普通', '菜鸟', '困难', '疯狂'][mode - 1];
      const modeEng = ['NORMAL', 'NOOB', 'HARD', 'CRAZY'][mode - 1];
      const boardChi = ['', '通关榜', '低伤榜', '剩药榜'][board];
      const boardEng = ['', 'clears', 'lowest damage', 'items left'][board];
      const heading = `${isChinese ? modeChi : modeEng} · ${isChinese ? boardChi : boardEng}`;
      const myRankIndex = allEntries.findIndex((entry) => entry.peerId === this._myId);
      const myRank = myRankIndex < 0 ? (isChinese ? '未上榜' : 'unranked')
        : (myRankIndex + 1 > 100 ? '100+' : String(myRankIndex + 1));
      let ownClears = 0;
      let ownBest = -1;
      let ownMed = -1;
      const ownVars = this._cloudVars[this._myId];
      if (ownVars && ownVars.r9stats !== undefined) {
        const ownParts = String(ownVars.r9stats).split('\t');
        const ownIndex = 1 + (mode - 1) * 2;
        ownClears = Number(ownParts[ownIndex]) || 0;
        ownBest = Number(ownParts[ownIndex + 1]);
        if (!Number.isFinite(ownBest)) ownBest = -1;
        if (ownParts.length >= 13) {
          const rawOwnMed = ownParts[9 + (mode - 1)];
          if (rawOwnMed !== undefined && rawOwnMed !== '') {
            const parsedOwnMed = Number(rawOwnMed);
            if (Number.isFinite(parsedOwnMed)) ownMed = parsedOwnMed;
          }
        }
      }
      const lines = [heading];
      if (allEntries.length === 0) {
        lines.push(isChinese ? '暂无成绩' : 'no scores yet');
      } else {
        const page = entries.slice(offset, offset + count);
        if (page.length === 0) {
          lines.push(isChinese ? '没有更多了' : 'no more entries');
        } else {
          const measureCanvas = document.createElement('canvas');
          const measureCtx = measureCanvas.getContext('2d');
          if (measureCtx) {
            measureCtx.font = isChinese
              ? 'normal 28px "fzjcxs", "FZJiChuXiangSuS-R-GB", "方正基础像素", "Determination Mono", sans-serif'
              : 'normal 28px "r9detmono", "Determination Mono", "fzjcxs", "FZJiChuXiangSuS-R-GB", "方正基础像素", sans-serif';
          }
          const measureText = (value) => measureCtx ? measureCtx.measureText(String(value)).width / 2 : String(value).length * 7;
          const spaceWidth = Math.max(1, measureText(' '));
          const padExact = (text, target) => {
            let remain = target - measureText(text);
            if (remain <= 0) return '';
            let out = '';
            while (remain >= spaceWidth - 1e-6) {
              out += ' ';
              remain -= spaceWidth;
            }
            const th = measureText('\u2009');
            const ha = measureText('\u200A');
            const si = measureText('\u2006');
            const fo = measureText('\u2005');
            let best = '';
            let bestErr = Infinity;
            for (let a = 0; a <= 2; a++) for (let b = 0; b <= 3; b++) for (let c = 0; c <= 2; c++) for (let d = 0; d <= 1; d++) {
              const w = a * th + b * ha + c * si + d * fo;
              if (w > remain + 0.4) continue;
              const err = Math.abs(remain - w);
              if (err < bestErr) {
                bestErr = err;
                best = '\u2009'.repeat(a) + '\u200A'.repeat(b) + '\u2006'.repeat(c) + '\u2005'.repeat(d);
              }
            }
            return out + best;
          };
          const rankColumn = measureText('100.') + spaceWidth;
          const scoreTextFor = (entry, whichBoard) => whichBoard === 1
            ? `${entry.clears}${isChinese ? '次' : ' clears'}`
            : whichBoard === 2
              ? `${entry.best}HP`
              : isChinese ? `${entry.med}个` : `${entry.med} items`;
          // 三个榜共用数值起列：至少按两位数占位，并取三榜当前实际最宽值
          let maxScoreWidth = isChinese ? measureText('99次') : measureText('99 clears');
          for (const whichBoard of [1, 2, 3]) {
            for (const item of this._r9RankedEntries(mode, whichBoard)) {
              maxScoreWidth = Math.max(maxScoreWidth, measureText(scoreTextFor(item, whichBoard)));
            }
          }
          const nameColumn = Math.max(64, 204 - rankColumn - maxScoreWidth - 2);
          for (let i = 0; i < page.length; i++) {
            const entry = page[i];
            let name = String(entry.name == null ? '' : entry.name).replace(/[\t\n\r\u0001\u0002]+/g, ' ').trim() || '???';
            if (measureText(name) > nameColumn - spaceWidth) {
              const chars = Array.from(name);
              while (chars.length > 1 && measureText(chars.join('') + '…') > nameColumn - spaceWidth) chars.pop();
              name = chars.join('') + '…';
            }
            const rank = `${offset + i + 1}.`;
            const rpad = Math.max(0, Math.round((rankColumn - measureText(rank)) / spaceWidth));
            const npad = Math.max(0, Math.round((nameColumn - measureText(name)) / spaceWidth));
            lines.push(rank + padExact(rank, rankColumn) + name + padExact(name, nameColumn) + scoreTextFor(entry, board));
          }
          lines.push(
            isChinese
              ? `第${offset + 1}-${offset + page.length}名 / 共${allEntries.length}人`
              : `${offset + 1}-${offset + page.length} / ${allEntries.length} players`,
          );
        }
      }
      const mark = (str) => `\u0001${str}\u0002`;
      const left = selected === 1 ? mark('←') : '←';
      const right = selected === 2 ? mark('→') : '→';
      lines.push('');
      lines.push(`${left}    ${right}`);
      lines.push(isChinese
        ? (myRankIndex < 0 ? '我的成绩: 未上榜' : `我的成绩: 第${myRank}名`)
        : (myRankIndex < 0 ? 'my score: unranked' : `my score: #${myRank}`));
      lines.push(
        isChinese
          ? `通关${ownClears}次 / 最佳${ownBest >= 0 ? ownBest + 'HP' : '—'} / 剩药${ownMed >= 0 ? ownMed + '个' : '—'}`
          : `${ownClears} clears / best ${ownBest >= 0 ? ownBest + 'HP' : '—'} / items ${ownMed >= 0 ? ownMed : '—'}`,
      );
      const rename = isChinese ? '改名' : 'rename';
      const del = isChinese ? '删除成绩' : 'delete score';
      lines.push(`${selected === 3 ? mark(rename) : rename}      ${selected === 4 ? mark(del) : del}`);
      return lines.join('\n');
    }

    /* ------------------------------------------------------------------------
     * Latency measurement
     * ---------------------------------------------------------------------- */

    /**
     * Measures or reports the round-trip time to a peer.
     * @param {{ID: *}} args
     * @returns {string}
     */
    getPeerLatency(args) {
      const id = toTrimmedString(args.ID);
      if (!id) return '-1';
      const rawId = this._getRawId(id);
      if (!rawId || !this._connection) return '-1';

      const now = Date.now();
      const lastPing = this._lastPingTime[id] || 0;
      if (now - lastPing >= PING_MIN_INTERVAL_MS) {
        this._lastPingTime[id] = now;
        const pingId = `${now}_${randomToken()}`;
        this._pendingPing[pingId] = { peerId: id, startTime: now };
        this._send({
          _type: PacketType.PING,
          pingId,
          from: this._myId
        }, rawId);

        setTimeout(() => {
          if (this._pendingPing[pingId]) {
            delete this._pendingPing[pingId];
          }
        }, 5000);
      }

      return this._peerLatency[id] !== undefined ? String(this._peerLatency[id]) : '-1';
    }

    /**
     * @param {{pingId: string, from?: string}} data
     * @param {string} rawId
     */
    _handlePing(data, rawId) {
      const fromId = data.from || this._rawToId[rawId];
      if (!fromId) return;
      this._send({
        _type: PacketType.PONG,
        pingId: data.pingId,
        from: this._myId,
        time: Date.now()
      }, rawId);
    }

    /**
     * @param {{pingId: string}} data
     */
    _handlePong(data) {
      const pingId = data.pingId;
      if (!pingId || !this._pendingPing[pingId]) return;

      const pending = this._pendingPing[pingId];
      delete this._pendingPing[pingId];

      const rtt = Date.now() - pending.startTime;
      if (rtt >= 0 && rtt < 60000) {
        this._peerLatency[pending.peerId] = rtt;
        Log.info('Latency updated:', pending.peerId, rtt, 'ms');
      }
    }

    /* ------------------------------------------------------------------------
     * Peer helpers
     * ---------------------------------------------------------------------- */

    /**
     * Returns the raw connect ID for a logical peer ID.
     * @param {string} peerId
     * @returns {string|null}
     */
    _getRawId(peerId) {
      return this._idToRaw[peerId] || null;
    }

    /**
     * Removes a peer and all associated state.
     * @param {string} peerId
     */
    _removePeer(peerId) {
      const rawId = this._idToRaw[peerId];
      if (rawId) {
        delete this._rawToId[rawId];
        delete this._idToRaw[peerId];
      }
      delete this._peerLastSeen[peerId];
      delete this._peerLatency[peerId];
      delete this._lastPingTime[peerId];

      const idx = this._allPeers.indexOf(peerId);
      if (idx !== -1) {
        this._allPeers.splice(idx, 1);
      }
      // Keep cloud variables of a disconnected peer so leaderboard entries
      // remain visible after that player leaves the room.
    }

    /* ------------------------------------------------------------------------
     * Reporters
     * ---------------------------------------------------------------------- */

    getLastMessage() {
      return this._lastMessage;
    }

    getLastSender() {
      return this._lastSender;
    }

    getJoinedPeerId() {
      return this._lastJoinedPeer;
    }

    getLeftPeerId() {
      return this._lastLeftPeer;
    }

    getMyId() {
      if (!this._myId) {
        try {
          const stored = window.localStorage.getItem(CLOUD_SNAPSHOT_ID_KEY);
          if (stored) this._myId = stored;
        } catch (_e) { /* localStorage unavailable */ }
      }
      return this._myId || '';
    }

    /**
     * Returns the online peer list as a JSON array string, including self.
     * @returns {string}
     */
    getAllPeers() {
      try {
        return JSON.stringify(this._allPeers);
      } catch (_e) {
        return '[]';
      }
    }

    /**
     * Returns the total number of online peers, including self.
     * @returns {string}
     */
    getOtherPeerCount() {
      return String(this._allPeers.length);
    }

    /**
     * @param {{ID: *}} args
     * @returns {boolean}
     */
    hasPeerId(args) {
      const id = toTrimmedString(args.ID);
      return id ? this._allPeers.includes(id) : false;
    }

    /**
     * Returns a human-readable connection status string.
     * @returns {string}
     */
    getConnectionStatus() {
      if (!isBrowserOnline()) return Status.OFFLINE;
      if (!this._libraryLoaded) return Status.LOADING;
      if (!this._connection) return Status.UNINITIALIZED;
      if (!this._ready) return Status.REGISTERING;
      if (!this._networkConfirmed) return Status.REGISTERED_NO_PEERS;

      const total = this._allPeers.length;
      if (total <= 1) return Status.REGISTERED_EMPTY;
      return `${Status.CONNECTED} (${total} 人在线)`;
    }

    isReady() {
      return this._ready;
    }

    /* ------------------------------------------------------------------------
     * Network confirmation
     * ---------------------------------------------------------------------- */

    /** Marks the network as confirmed and cancels the confirmation timer. */
    _confirmNetwork() {
      if (!this._networkConfirmed) {
        this._networkConfirmed = true;
        Log.info('Network connectivity confirmed');
      }
      if (this._networkCheckTimer) {
        clearTimeout(this._networkCheckTimer);
        this._networkCheckTimer = null;
      }
    }

    /** Warns if no external traffic is seen within a timeout. */
    _startNetworkCheck() {
      if (this._networkCheckTimer) clearTimeout(this._networkCheckTimer);
      this._networkCheckTimer = setTimeout(() => {
        if (!this._networkConfirmed) {
          Log.warn('Network check timeout: no external packets received');
        }
      }, NETWORK_CHECK_TIMEOUT_MS);
    }

    /* ------------------------------------------------------------------------
     * HAT block helpers
     * ---------------------------------------------------------------------- */

    /**
     * Increments the event counter for a HAT category.
     * @param {string} type
     * @param {{name?: string}} [extraData]
     */
    _raiseHatEvent(type, extraData) {
      if (!(type in this._hatCounters)) return;
      this._hatCounters[type] += 1;
      if (type === HatEventType.CLOUD_VAR && extraData) {
        this._hatCloudVarName = extraData.name || '';
      }
    }

    /**
     * Creates a unique key for a HAT block instance.
     * @param {string} type
     * @param {{thread?: {topBlock?: string}}} util
     * @returns {string}
     */
    _hatKey(type, util) {
      const blockId = util && util.thread && util.thread.topBlock;
      return `${type}|${blockId || 'default'}`;
    }

    /**
     * Consumes a HAT event if it has not already been seen by this block instance.
     * @param {string} type
     * @param {{thread?: {topBlock?: string}}} util
     * @returns {boolean}
     */
    _consumeHatEvent(type, util) {
      const key = this._hatKey(type, util);
      const current = this._hatCounters[type];
      const last = this._hatLastSeen[key];

      if (last === undefined) {
        // First execution: record the current counter without firing,
        // so we don't replay historical events.
        this._hatLastSeen[key] = current;
        return false;
      }
      if (current <= last) return false;

      this._hatLastSeen[key] = current;
      return true;
    }

    /* HAT block implementations */

    whenMessageReceived(_args, util) {
      return this._consumeHatEvent(HatEventType.MESSAGE, util);
    }

    whenPeerConnected(_args, util) {
      return this._consumeHatEvent(HatEventType.CONNECT, util);
    }

    whenPeerDisconnected(_args, util) {
      return this._consumeHatEvent(HatEventType.DISCONNECT, util);
    }

    whenCloudVarChanged(args, util) {
      const key = this._hatKey(HatEventType.CLOUD_VAR, util);
      const current = this._hatCounters[HatEventType.CLOUD_VAR];
      const last = this._hatLastSeen[key];

      if (last === undefined) {
        this._hatLastSeen[key] = current;
        return false;
      }
      if (current <= last) return false;

      const targetName = toTrimmedString(args.NAME);
      // If a specific name is requested, only fire on matching variable changes.
      if (targetName && targetName !== this._hatCloudVarName) return false;

      this._hatLastSeen[key] = current;
      return true;
    }
  }

  globalScratch.extensions.register(new P2POnline());
})(Scratch);
