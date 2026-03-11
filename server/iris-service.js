const IRISNative = require('@intersystems/intersystems-iris-native');

const sessionPool = new Map();

const TRADING_PARTNER_COLUMNS = [
  'Name',
  'ContactName',
  'ContactEmail',
  'ContactPhone',
  'Type',
  'EdifecsId',
  'CreatedDtTM',
  'CreateID',
  'LastmodDtTM',
  'LastmodID'
];

const TRADING_PARTNER_SYNC_COLUMNS = [
  'ID',
  ...TRADING_PARTNER_COLUMNS
];

const TPIDS_COLUMNS = [
  'ID',
  'Name',
  'TPID',
  'EdifecsID',
  'Type',
  'TPFK',
  'CreatedDtTM',
  'CreateID',
  'LastmodDtTM',
  'LastmodID'
];

const TRADELINKS_COLUMNS = [
  'ID',
  'NAME',
  'Notes',
  'CreateID',
  'CreatedDtTM',
  'LastmodID',
  'LastmodDtTM',
  'Active',
  'IsaSenderId',
  'IsaReceiverId',
  'GsSenderId',
  'GsReceiverId',
  'ISAAck',
  'GSAck',
  'STAck',
  'TRANSTYPE',
  'Routing',
  'Direction',
  'SNIP',
  'Mode',
  'EdifecsID',
  'Separators',
  'ControlNumber',
  'UniqueId',
  'ValidationRuleFile'
];

const TRANSACTIONTYPES_COLUMNS = [
  'ID',
  'NAME',
  'TransactionSetId',
  'VERSION',
  'DESCRIPTION',
  'CreatedDtTM',
  'CreateID',
  'LastmodDtTM',
  'LastmodID',
  'Direction'
];

const TP_SYNC_OPERATIONS = ['ConnectStatus', 'TradingPartner', 'TPIDS', 'TRADELINKS', 'TRANSACTIONTYPES'];
const TP_SYNC_FIELDS = ['LastRunAt', 'ServerPort', 'User'];

const TABLE_SYNC_CONFIG = {
  TradingPartner: {
    tableName: 'IHC_TPManage.TradingPartner',
    columns: TRADING_PARTNER_COLUMNS,
    keyColumn: 'Name'
  },
  TPIDS: {
    tableName: 'IHC_TPManage.TPIDS',
    columns: TPIDS_COLUMNS,
    keyColumn: 'TPID'
  },
  TRADELINKS: {
    tableName: 'IHC_TPManage.TRADELINKS',
    columns: TRADELINKS_COLUMNS,
    keyColumn: 'NAME'
  },
  TRANSACTIONTYPES: {
    tableName: 'IHC_TPManage.TRANSACTIONTYPES',
    columns: TRANSACTIONTYPES_COLUMNS,
    keyColumn: 'NAME'
  }
};

function toSqlLiteral(value) {
  if (value == null) {
    return 'NULL';
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }

  if (typeof value === 'boolean') {
    return value ? '1' : '0';
  }

  const text = String(value).replace(/'/g, "''");
  return `'${text}'`;
}

function runNonQuery(iris, sqlText) {
  const statement = iris.classMethodObject('%SQL.Statement', '%New');
  const prepareStatus = statement.invoke('%Prepare', sqlText);
  if (typeof prepareStatus === 'number' && prepareStatus !== 1) {
    throw new Error(`SQL prepare failed with status ${prepareStatus} for: ${sqlText}`);
  }
  statement.invokeObject('%Execute');
}

function destinationRowExists(iris, tableName, keyColumn, keyValue) {
  const sqlText = `SELECT TOP 1 ${keyColumn} FROM ${tableName} WHERE ${keyColumn} = ${toSqlLiteral(keyValue)}`;
  const statement = iris.classMethodObject('%SQL.Statement', '%New');
  const prepareStatus = statement.invoke('%Prepare', sqlText);
  if (typeof prepareStatus === 'number' && prepareStatus !== 1) {
    throw new Error(`SQL prepare failed with status ${prepareStatus} for: ${sqlText}`);
  }
  const resultSet = statement.invokeObject('%Execute');
  return resultSet.invokeBoolean('%Next');
}

function destinationTableHasAnyRows(iris, tableName) {
  const sqlText = `SELECT TOP 1 %ID AS ID FROM ${tableName}`;
  const statement = iris.classMethodObject('%SQL.Statement', '%New');
  const prepareStatus = statement.invoke('%Prepare', sqlText);
  if (typeof prepareStatus === 'number' && prepareStatus !== 1) {
    throw new Error(`SQL prepare failed with status ${prepareStatus} for: ${sqlText}`);
  }
  const resultSet = statement.invokeObject('%Execute');
  return resultSet.invokeBoolean('%Next');
}

function getDestinationIdByColumn(iris, tableName, keyColumn, keyValue) {
  const sqlText = `SELECT TOP 1 %ID AS ID FROM ${tableName} WHERE ${keyColumn} = ${toSqlLiteral(keyValue)}`;
  const statement = iris.classMethodObject('%SQL.Statement', '%New');
  const prepareStatus = statement.invoke('%Prepare', sqlText);
  if (typeof prepareStatus === 'number' && prepareStatus !== 1) {
    throw new Error(`SQL prepare failed with status ${prepareStatus} for: ${sqlText}`);
  }
  const resultSet = statement.invokeObject('%Execute');
  if (!resultSet.invokeBoolean('%Next')) {
    return null;
  }
  const id = resultSet.invoke('%Get', 'ID');
  return id == null ? null : id;
}

function buildInsertSql(tableName, row) {
  const rowForInsert = { ...row };

  // Special case: all TRADELINKS inserts must force Routing to BitBucket.
  if (tableName === 'IHC_TPManage.TRADELINKS') {
    rowForInsert.Routing = 'BitBucket';
  }

  const columns = Object.keys(rowForInsert).filter((column) => column !== 'ID' && !column.startsWith('__'));
  const values = columns.map((column) => toSqlLiteral(rowForInsert[column]));
  return `INSERT INTO ${tableName} (${columns.join(', ')}) VALUES (${values.join(', ')})`;
}

function buildUpdateSql(tableName, keyColumn, row) {
  const setColumns = Object.keys(row).filter(
    (column) => column !== 'ID' && column !== keyColumn && !column.startsWith('__')
  );

  if (setColumns.length === 0) {
    return null;
  }

  const setClause = setColumns
    .map((column) => `${column} = ${toSqlLiteral(row[column])}`)
    .join(', ');

  return `UPDATE ${tableName} SET ${setClause} WHERE ${keyColumn} = ${toSqlLiteral(row[keyColumn])}`;
}

function formatSqlTimestampFromUtc(utcIsoTimestamp, timezoneOffsetMinutes) {
  if (!utcIsoTimestamp || typeof utcIsoTimestamp !== 'string') {
    return null;
  }

  const utcDate = new Date(utcIsoTimestamp);
  if (Number.isNaN(utcDate.getTime())) {
    return null;
  }

  // Convert UTC baseline to local wall clock used by table datetime columns.
  const offset = Number.isFinite(Number(timezoneOffsetMinutes)) ? Number(timezoneOffsetMinutes) : 0;
  const localMs = utcDate.getTime() - offset * 60 * 1000;
  const localDate = new Date(localMs);

  const yyyy = localDate.getUTCFullYear();
  const mm = String(localDate.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(localDate.getUTCDate()).padStart(2, '0');
  const hh = String(localDate.getUTCHours()).padStart(2, '0');
  const mi = String(localDate.getUTCMinutes()).padStart(2, '0');
  const ss = String(localDate.getUTCSeconds()).padStart(2, '0');

  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
}

function toEpochMsFromSqlLike(value) {
  if (value == null) {
    return null;
  }

  const text = String(value).trim();
  if (!text) {
    return null;
  }

  // Handle "YYYY-MM-DD HH:mm:ss[.fff]" by converting to ISO local-like string.
  const sqlPattern = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d{1,7})?$/;
  const sqlMatch = text.match(sqlPattern);
  if (sqlMatch) {
    const normalized = `${sqlMatch[1]}-${sqlMatch[2]}-${sqlMatch[3]}T${sqlMatch[4]}:${sqlMatch[5]}:${sqlMatch[6]}${sqlMatch[7] || ''}`;
    const parsed = new Date(normalized);
    const ms = parsed.getTime();
    return Number.isNaN(ms) ? null : ms;
  }

  const parsed = new Date(text);
  const ms = parsed.getTime();
  return Number.isNaN(ms) ? null : ms;
}

function buildSinceFilter(sinceLastRunAt, timezoneOffsetMinutes) {
  if (!sinceLastRunAt || typeof sinceLastRunAt !== 'string') {
    return { whereClause: '', sqlLocalTimestamp: null };
  }

  const trimmed = sinceLastRunAt.trim();
  if (!trimmed) {
    return { whereClause: '', sqlLocalTimestamp: null };
  }

  // Restrict to a strict ISO timestamp format to keep SQL literal safe.
  const isoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,7})?Z$/;
  if (!isoPattern.test(trimmed)) {
    return { whereClause: '', sqlLocalTimestamp: null };
  }

  const sqlLocalTimestamp = formatSqlTimestampFromUtc(trimmed, timezoneOffsetMinutes);
  if (!sqlLocalTimestamp) {
    return { whereClause: '', sqlLocalTimestamp: null };
  }

  console.log('[FLOW] LastRunAt filter conversion', {
    utcLastRunAt: trimmed,
    timezoneOffsetMinutes,
    sqlLocalTimestamp
  });

  return {
    whereClause: ` WHERE CreatedDtTM >= '${sqlLocalTimestamp}' OR LastmodDtTM >= '${sqlLocalTimestamp}'`,
    sqlLocalTimestamp
  };
}

function parseServerPort(value) {
  if (!value || typeof value !== 'string') {
    return null;
  }

  // Allow users to paste values like http://host:52773/ and normalize them.
  const cleanedValue = value.trim().replace(/^https?:\/\//i, '').replace(/\/$/, '');
  const lastColon = cleanedValue.lastIndexOf(':');
  if (lastColon < 1 || lastColon === cleanedValue.length - 1) {
    return null;
  }

  const host = cleanedValue.slice(0, lastColon).trim();
  const portText = cleanedValue.slice(lastColon + 1).trim();
  const parsedPort = Number(portText);

  if (!host || !Number.isInteger(parsedPort) || parsedPort <= 0) {
    return null;
  }

  return { host, port: parsedPort };
}

function buildConnectionHint(target, errorText) {
  const normalized = (errorText || '').toLowerCase();

  if (normalized.includes('authentication') || normalized.includes('login') || normalized.includes('password')) {
    return 'Authentication failed. Verify username/password and IRIS namespace.';
  }

  if (normalized.includes('econnrefused') || normalized.includes('timed out') || normalized.includes('timeout')) {
    return `Cannot reach ${target.host}:${target.port}. Use the IRIS SuperServer port (often 1972), not the web portal port.`;
  }

  if (target.port === 52773 || target.port === 80 || target.port === 443) {
    return 'This looks like a web port. Native IRIS SDK needs the SuperServer port (commonly 1972).';
  }

  return 'Connection failed. Verify host, SuperServer port, credentials, and namespace.';
}

function withTimeout(promise, timeoutMs, label) {
  let timeoutHandle;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutHandle = setTimeout(() => {
      const timeoutError = new Error(`${label} timed out after ${timeoutMs} ms.`);
      timeoutError.code = 'ETIMEOUT';
      reject(timeoutError);
    }, timeoutMs);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timeoutHandle);
  });
}

async function safeCloseConnection(connection) {
  if (!connection || typeof connection.close !== 'function') {
    return;
  }

  try {
    await withTimeout(
      Promise.resolve().then(() => connection.close()),
      2000,
      'IRIS close'
    );
  } catch {
    // Close failures should not block API responses.
  }
}

function createIrisSession({ target, namespace, username, password, timeoutMs }) {
  console.log('[FLOW][POOL MISS] Creating new IRIS session', {
    host: target.host,
    port: target.port,
    namespace,
    username
  });

  console.log('[FLOW] Before createConnection()');
  const connection = IRISNative.createConnection({
    host: target.host,
    port: target.port,
    ns: namespace,
    user: username,
    pwd: password,
    sharedmemory: false,
    timeout: timeoutMs
  });
  console.log('[FLOW] After createConnection()');

  console.log('[FLOW] Before createIris()');
  const iris = connection.createIris();
  console.log('[FLOW] After createIris()');

  return { connection, iris };
}

function getSessionKey({ target, namespace, username, password }) {
  return `${target.host}:${target.port}|${namespace}|${username}|${password}`;
}

function getPooledIrisSession({ target, namespace, username, password, timeoutMs }) {
  const key = getSessionKey({ target, namespace, username, password });
  const cached = sessionPool.get(key);

  if (cached?.connection && cached?.iris) {
    console.log('[FLOW][POOL HIT] Reusing IRIS session', {
      host: target.host,
      port: target.port,
      namespace,
      username
    });
    cached.lastUsedAt = Date.now();
    return {
      connection: cached.connection,
      iris: cached.iris,
      pooled: true,
      key
    };
  }

  const created = createIrisSession({ target, namespace, username, password, timeoutMs });
  sessionPool.set(key, {
    ...created,
    lastUsedAt: Date.now()
  });

  return {
    ...created,
    pooled: true,
    key
  };
}

function releasePooledIrisSession(session) {
  if (!session?.key) {
    return;
  }

  const cached = sessionPool.get(session.key);
  if (cached) {
    cached.lastUsedAt = Date.now();
  }
}

async function invalidatePooledIrisSession(session) {
  if (!session?.key) {
    return;
  }

  const cached = sessionPool.get(session.key);
  if (!cached) {
    return;
  }

  sessionPool.delete(session.key);
  console.log('[FLOW][POOL INVALIDATE] Closing and removing pooled session');
  await safeCloseConnection(cached.connection);
}

function updateTpSyncTimeGlobal(iris, { namespace, operation, serverPort, username }) {
  const timestamp = new Date().toISOString();
  const safeNamespace = namespace || 'UNKNOWN';
  const safeOperation = operation || 'GENERAL';
  const safeServerPort = serverPort || 'UNKNOWN';
  const safeUsername = username || 'UNKNOWN';

  // Create/update root timestamp marker.
  iris.set(timestamp, 'TPSyncTime');

  // Keep scoped details for diagnostics and future incremental sync logic.
  iris.set(timestamp, 'TPSyncTime', safeNamespace, safeOperation, 'LastRunAt');
  iris.set(safeServerPort, 'TPSyncTime', safeNamespace, safeOperation, 'ServerPort');
  iris.set(safeUsername, 'TPSyncTime', safeNamespace, safeOperation, 'User');

  return timestamp;
}

function getTpSyncTimeGlobal(iris) {
  try {
    console.log('[FLOW] Reading TPSyncTime from global: iris.get("TPSyncTime")');
    const syncTime = iris.get('TPSyncTime');
    console.log('[FLOW] TPSyncTime global read value:', syncTime);
    return syncTime;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[FLOW] Failed to read TPSyncTime from global:', message);
    return null;
  }
}

function getTpSyncLastRunAtGlobal(iris, { namespace, operation }) {
  const safeNamespace = namespace || 'UNKNOWN';
  const safeOperation = operation || 'GENERAL';

  try {
    console.log('[FLOW] Reading TPSyncTime LastRunAt from global', {
      namespace: safeNamespace,
      operation: safeOperation
    });
    const lastRunAt = iris.get('TPSyncTime', safeNamespace, safeOperation, 'LastRunAt');
    console.log('[FLOW] TPSyncTime LastRunAt global read value:', lastRunAt);
    return lastRunAt;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[FLOW] Failed to read TPSyncTime LastRunAt from global:', message);
    return null;
  }
}

function syncTpSyncTimeGlobal({ sourceIris, destinationIris, sourceNamespace, destinationNamespace }) {
  const safeSourceNamespace = sourceNamespace || 'UNKNOWN';
  const safeDestinationNamespace = destinationNamespace || safeSourceNamespace;
  let copiedEntries = 0;

  try {
    const rootTimestamp = sourceIris.get('TPSyncTime');
    if (rootTimestamp != null) {
      destinationIris.set(rootTimestamp, 'TPSyncTime');
      copiedEntries += 1;
    }
  } catch {
    // Root might not exist yet.
  }

  for (const operation of TP_SYNC_OPERATIONS) {
    for (const field of TP_SYNC_FIELDS) {
      try {
        const value = sourceIris.get('TPSyncTime', safeSourceNamespace, operation, field);
        if (value != null) {
          destinationIris.set(value, 'TPSyncTime', safeDestinationNamespace, operation, field);
          copiedEntries += 1;
        }
      } catch {
        // Missing nodes are expected for operations not run yet.
      }
    }
  }

  return { copiedEntries };
}

function formatConnectionInfo(connectionInfo) {
  if (!connectionInfo) {
    return 'unknown-connection';
  }

  const host = connectionInfo.host || 'unknown-host';
  const port = connectionInfo.port || 'unknown-port';
  const namespace = connectionInfo.namespace || 'unknown-namespace';
  return `${host}:${port} (namespace ${namespace})`;
}

async function queryRowsByColumns({ iris, sqlText, columns, timeoutMs, label, connectionInfo, sqlLocalTimestamp }) {
  const connectionTag = formatConnectionInfo(connectionInfo);
  console.log(`[FLOW] SQL query start [${connectionTag}]: ${sqlText}`);
  const queryStartedAt = Date.now();

  return withTimeout(
    Promise.resolve().then(() => {
      const statement = iris.classMethodObject('%SQL.Statement', '%New');
      const prepareStatus = statement.invoke('%Prepare', sqlText);

      if (typeof prepareStatus === 'number' && prepareStatus !== 1) {
        throw new Error(`SQL prepare failed with status ${prepareStatus}`);
      }

      const resultSet = statement.invokeObject('%Execute');
      const rows = [];

      while (resultSet.invokeBoolean('%Next')) {
        const row = {};
        for (const columnName of columns) {
          const value = resultSet.invoke('%Get', columnName);
          row[columnName] = value == null ? null : value;
        }

        if (sqlLocalTimestamp) {
          const baselineMs = toEpochMsFromSqlLike(sqlLocalTimestamp);
          const createdMs = toEpochMsFromSqlLike(row.CreatedDtTM);
          const lastmodMs = toEpochMsFromSqlLike(row.LastmodDtTM);
          const createdMatched = baselineMs != null && createdMs != null && createdMs >= baselineMs;
          const lastmodMatched = baselineMs != null && lastmodMs != null && lastmodMs >= baselineMs;
          const createdText = row.CreatedDtTM == null ? '' : String(row.CreatedDtTM).trim();
          const lastmodText = row.LastmodDtTM == null ? '' : String(row.LastmodDtTM).trim();
          const sameTimestamp = (createdMs != null && lastmodMs != null && createdMs === lastmodMs)
            || (createdText !== '' && createdText === lastmodText);

          if ((createdMatched || lastmodMatched) && sameTimestamp) {
            row.__syncMatch = 'created';
          } else if (createdMatched && lastmodMatched) {
            row.__syncMatch = 'both';
          } else if (createdMatched) {
            row.__syncMatch = 'created';
          } else if (lastmodMatched) {
            row.__syncMatch = 'lastmod';
          } else {
            row.__syncMatch = 'none';
          }
        }

        rows.push(row);
      }

      console.log(`[FLOW] SQL query complete [${connectionTag}]: fetched ${rows.length} row(s)`);
      console.log(`[FLOW] SQL query timing [${connectionTag}]: ${Date.now() - queryStartedAt} ms`);
      return {
        rows,
        sqlUsed: sqlText
      };
    }),
    timeoutMs,
    label
  );
}

async function queryTradingPartners(iris, timeoutMs, connectionInfo, sinceLastRunAt, timezoneOffsetMinutes) {
  const { whereClause, sqlLocalTimestamp } = buildSinceFilter(sinceLastRunAt, timezoneOffsetMinutes);
  return queryRowsByColumns({
    iris,
    sqlText: `SELECT TOP 100 Name, ContactName, ContactEmail, ContactPhone, Type, EdifecsId, CreatedDtTM, CreateID, LastmodDtTM, LastmodID FROM IHC_TPManage.TradingPartner${whereClause}`,
    columns: TRADING_PARTNER_COLUMNS,
    timeoutMs,
    label: 'TradingPartner query',
    connectionInfo,
    sqlLocalTimestamp
  });
}

async function queryTpIds(iris, timeoutMs, limit = 100, connectionInfo, sinceLastRunAt, timezoneOffsetMinutes) {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(500, Number(limit))) : 100;
  const { whereClause, sqlLocalTimestamp } = buildSinceFilter(sinceLastRunAt, timezoneOffsetMinutes);
  return queryRowsByColumns({
    iris,
    sqlText: `SELECT TOP ${safeLimit} %ID AS ID, Name, TPID, EdifecsID, Type, TPFK, CreatedDtTM, CreateID, LastmodDtTM, LastmodID FROM IHC_TPManage.TPIDS${whereClause}`,
    columns: TPIDS_COLUMNS,
    timeoutMs,
    label: 'TPIDS query',
    connectionInfo,
    sqlLocalTimestamp
  });
}

async function queryTradeLinks(iris, timeoutMs, limit = 100, connectionInfo, sinceLastRunAt, timezoneOffsetMinutes) {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(500, Number(limit))) : 100;
  const { whereClause, sqlLocalTimestamp } = buildSinceFilter(sinceLastRunAt, timezoneOffsetMinutes);
  return queryRowsByColumns({
    iris,
    sqlText: `SELECT TOP ${safeLimit} %ID AS ID, NAME, Notes, CreateID, CreatedDtTM, LastmodID, LastmodDtTM, Active, IsaSenderId, IsaReceiverId, GsSenderId, GsReceiverId, ISAAck, GSAck, STAck, TRANSTYPE, Routing, Direction, SNIP, Mode, EdifecsID, Separators, ControlNumber, UniqueId, ValidationRuleFile FROM IHC_TPManage.TRADELINKS${whereClause}`,
    columns: TRADELINKS_COLUMNS,
    timeoutMs,
    label: 'TRADELINKS query',
    connectionInfo,
    sqlLocalTimestamp
  });
}

async function queryTransactionTypes(iris, timeoutMs, limit = 100, connectionInfo, sinceLastRunAt, timezoneOffsetMinutes) {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(500, Number(limit))) : 100;
  const { whereClause, sqlLocalTimestamp } = buildSinceFilter(sinceLastRunAt, timezoneOffsetMinutes);
  return queryRowsByColumns({
    iris,
    sqlText: `SELECT TOP ${safeLimit} %ID AS ID, NAME, TransactionSetId, VERSION, DESCRIPTION, CreatedDtTM, CreateID, LastmodDtTM, LastmodID, Direction FROM IHC_TPManage.TRANSACTIONTYPES${whereClause}`,
    columns: TRANSACTIONTYPES_COLUMNS,
    timeoutMs,
    label: 'TRANSACTIONTYPES query',
    connectionInfo,
    sqlLocalTimestamp
  });
}

async function syncRowsByTable({
  sourceIris,
  destinationIris,
  tableName,
  sinceLastRunAt,
  timezoneOffsetMinutes,
  timeoutMs,
  connectionInfo,
  transformRow,
  ignoreSinceLastRunAt,
  sourceParentKeyColumn,
  sourceParentIds,
  sourceWhereClause,
  skipUpsertKeys,
  logSourceRows,
  requestId
}) {
  const startedAt = Date.now();
  const config = TABLE_SYNC_CONFIG[tableName];
  if (!config) {
    throw new Error(`Unsupported table for sync: ${tableName}`);
  }

  const destinationHasRows = destinationTableHasAnyRows(destinationIris, config.tableName);
  const effectiveSinceLastRunAt = ignoreSinceLastRunAt
    ? undefined
    : (destinationHasRows ? sinceLastRunAt : undefined);

  let whereClause = '';
  let sqlLocalTimestamp = null;
  if (typeof sourceWhereClause === 'string' && sourceWhereClause.trim()) {
    const trimmed = sourceWhereClause.trim();
    whereClause = /^where\s+/i.test(trimmed) ? ` ${trimmed}` : ` WHERE ${trimmed}`;
  } else if (sourceParentKeyColumn && Array.isArray(sourceParentIds) && sourceParentIds.length > 0) {
    const inList = sourceParentIds.map((id) => toSqlLiteral(id)).join(', ');
    whereClause = ` WHERE ${sourceParentKeyColumn} IN (${inList})`;
  } else if (sourceParentKeyColumn && Array.isArray(sourceParentIds) && sourceParentIds.length === 0) {
    whereClause = ' WHERE 1 = 0';
  } else {
    const sinceFilter = buildSinceFilter(effectiveSinceLastRunAt, timezoneOffsetMinutes);
    whereClause = sinceFilter.whereClause;
    sqlLocalTimestamp = sinceFilter.sqlLocalTimestamp;
  }

  if (!ignoreSinceLastRunAt && !destinationHasRows && sinceLastRunAt) {
    console.log('[FLOW] Destination table empty, forcing full sync without LastRunAt filter', {
      tableName,
      previousSinceLastRunAt: sinceLastRunAt
    });
  }

  if (ignoreSinceLastRunAt) {
    console.log('[FLOW] Sync without timestamp filter', {
      tableName,
      sourceParentKeyColumn,
      sourceParentIdsCount: Array.isArray(sourceParentIds) ? sourceParentIds.length : undefined
    });
  }

  const sourceSql = `SELECT ${config.columns.join(', ')} FROM ${config.tableName}${whereClause}`;
  const { rows } = await queryRowsByColumns({
    iris: sourceIris,
    sqlText: sourceSql,
    columns: config.columns,
    timeoutMs,
    label: `${tableName} sync source query`,
    connectionInfo,
    sqlLocalTimestamp
  });

  if (logSourceRows) {
    console.log(`[FLOW][${requestId || 'no-request-id'}] Source rows for ${tableName}:`, rows);
  }

  let inserted = 0;
  let updated = 0;
  let insertedOnMissingUpdate = 0;
  let skipped = 0;
  let errorCount = 0;
  const errorSamples = [];
  const upsertKeySet = new Set();
  const skipKeySet = Array.isArray(skipUpsertKeys)
    ? new Set(skipUpsertKeys.map((key) => String(key)))
    : null;

  for (const row of rows) {
    const candidateRow = typeof transformRow === 'function' ? await transformRow({ ...row }) : row;
    if (!candidateRow) {
      skipped += 1;
      continue;
    }

    const keyValue = candidateRow[config.keyColumn];
    if (keyValue == null || String(keyValue).trim() === '') {
      skipped += 1;
      continue;
    }

    const keyText = String(keyValue);
    if (skipKeySet && skipKeySet.has(keyText)) {
      skipped += 1;
      continue;
    }

    upsertKeySet.add(keyText);

    try {
      const matchType = typeof candidateRow.__syncMatch === 'string' ? candidateRow.__syncMatch : 'none';

      if (ignoreSinceLastRunAt) {
        const exists = destinationRowExists(destinationIris, config.tableName, config.keyColumn, keyValue);
        if (exists) {
          const updateSql = buildUpdateSql(config.tableName, config.keyColumn, candidateRow);
          if (updateSql) {
            runNonQuery(destinationIris, updateSql);
            updated += 1;
          } else {
            skipped += 1;
          }
        } else {
          const insertSql = buildInsertSql(config.tableName, candidateRow);
          runNonQuery(destinationIris, insertSql);
          inserted += 1;
        }
        continue;
      }

      if (matchType === 'created') {
        const insertSql = buildInsertSql(config.tableName, candidateRow);
        runNonQuery(destinationIris, insertSql);
        inserted += 1;
        continue;
      }

      if (matchType === 'lastmod' || matchType === 'both') {
        const exists = destinationRowExists(destinationIris, config.tableName, config.keyColumn, keyValue);
        if (exists) {
          const updateSql = buildUpdateSql(config.tableName, config.keyColumn, candidateRow);
          if (updateSql) {
            runNonQuery(destinationIris, updateSql);
            updated += 1;
          } else {
            skipped += 1;
          }
        } else {
          const insertSql = buildInsertSql(config.tableName, candidateRow);
          runNonQuery(destinationIris, insertSql);
          insertedOnMissingUpdate += 1;
        }
        continue;
      }

      // No baseline match metadata available. Default to insert for initial sync cases.
      const insertSql = buildInsertSql(config.tableName, candidateRow);
      runNonQuery(destinationIris, insertSql);
      inserted += 1;
    } catch (error) {
      errorCount += 1;
      const message = error instanceof Error ? error.message : String(error);
      if (errorSamples.length < 10) {
        errorSamples.push({
          key: keyText,
          message
        });
      }
      console.warn('[FLOW] Row sync operation failed', {
        tableName,
        keyColumn: config.keyColumn,
        keyValue: keyText,
        message
      });
    }
  }

  return {
    sourceSql,
    destinationHasRows,
    durationMs: Date.now() - startedAt,
    processed: rows.length,
    inserted,
    updated,
    insertedOnMissingUpdate,
    skipped,
    errorCount,
    errorSamples,
    upsertKeys: Array.from(upsertKeySet)
  };
}

async function syncTradingPartnersForTpids({
  sourceIris,
  destinationIris,
  sinceLastRunAt,
  timezoneOffsetMinutes,
  timeoutMs,
  connectionInfo,
  ignoreSinceLastRunAt
}) {
  const startedAt = Date.now();
  const tableName = 'IHC_TPManage.TradingPartner';
  const effectiveSinceLastRunAt = ignoreSinceLastRunAt ? undefined : sinceLastRunAt;
  const { whereClause, sqlLocalTimestamp } = buildSinceFilter(effectiveSinceLastRunAt, timezoneOffsetMinutes);
  const sourceSql = `SELECT %ID AS ID, Name, ContactName, ContactEmail, ContactPhone, Type, EdifecsId, CreatedDtTM, CreateID, LastmodDtTM, LastmodID FROM ${tableName}${whereClause}`;
  const { rows } = await queryRowsByColumns({
    iris: sourceIris,
    sqlText: sourceSql,
    columns: TRADING_PARTNER_SYNC_COLUMNS,
    timeoutMs,
    label: 'TradingPartner sync source query',
    connectionInfo,
    sqlLocalTimestamp
  });

  const sourceToDestinationIdMap = {};
  const sourceTradingPartnerIds = [];
  let inserted = 0;
  let updated = 0;
  let insertedOnMissingUpdate = 0;
  let skipped = 0;
  let errorCount = 0;
  const errorSamples = [];

  for (const row of rows) {
    const sourceId = row.ID;
    const sourceName = row.Name;
    if (sourceId != null) {
      sourceTradingPartnerIds.push(String(sourceId));
    }
    if (sourceName == null || String(sourceName).trim() === '') {
      skipped += 1;
      continue;
    }

    try {
      const matchType = typeof row.__syncMatch === 'string' ? row.__syncMatch : 'none';
      let destinationId = getDestinationIdByColumn(destinationIris, tableName, 'Name', sourceName);

      if (destinationId != null) {
        const updateSql = buildUpdateSql(tableName, 'Name', row);
        if (updateSql) {
          runNonQuery(destinationIris, updateSql);
          updated += 1;
        } else {
          skipped += 1;
        }
      } else {
        const insertSql = buildInsertSql(tableName, row);
        runNonQuery(destinationIris, insertSql);
        destinationId = getDestinationIdByColumn(destinationIris, tableName, 'Name', sourceName);
        if (matchType === 'lastmod' || matchType === 'both') {
          insertedOnMissingUpdate += 1;
        } else {
          inserted += 1;
        }
      }

      if (sourceId != null && destinationId != null) {
        sourceToDestinationIdMap[String(sourceId)] = destinationId;
      }
    } catch (error) {
      errorCount += 1;
      const message = error instanceof Error ? error.message : String(error);
      if (errorSamples.length < 10) {
        errorSamples.push({
          key: String(sourceName),
          message
        });
      }
      console.warn('[FLOW] TradingPartner sync operation failed', {
        key: sourceName,
        message
      });
    }
  }

  return {
    sourceSql,
    durationMs: Date.now() - startedAt,
    processed: rows.length,
    inserted,
    updated,
    insertedOnMissingUpdate,
    skipped,
    errorCount,
    errorSamples,
    sourceToDestinationIdMap,
    sourceTradingPartnerIds
  };
}

async function ensureDestinationTradingPartnerIdForSourceId({
  sourceIris,
  destinationIris,
  sourceTradingPartnerId,
  timeoutMs,
  connectionInfo
}) {
  if (sourceTradingPartnerId == null || String(sourceTradingPartnerId).trim() === '') {
    return null;
  }

  const tableName = 'IHC_TPManage.TradingPartner';
  const sourceSql = `SELECT TOP 1 %ID AS ID, Name, ContactName, ContactEmail, ContactPhone, Type, EdifecsId, CreatedDtTM, CreateID, LastmodDtTM, LastmodID FROM ${tableName} WHERE %ID = ${toSqlLiteral(sourceTradingPartnerId)}`;
  const { rows } = await queryRowsByColumns({
    iris: sourceIris,
    sqlText: sourceSql,
    columns: TRADING_PARTNER_SYNC_COLUMNS,
    timeoutMs,
    label: 'TradingPartner lookup by source ID',
    connectionInfo,
    sqlLocalTimestamp: null
  });

  const sourceRow = rows[0];
  if (!sourceRow || sourceRow.Name == null || String(sourceRow.Name).trim() === '') {
    return null;
  }

  let destinationId = getDestinationIdByColumn(destinationIris, tableName, 'Name', sourceRow.Name);
  if (destinationId != null) {
    const updateSql = buildUpdateSql(tableName, 'Name', sourceRow);
    if (updateSql) {
      runNonQuery(destinationIris, updateSql);
    }
    return destinationId;
  }

  const insertSql = buildInsertSql(tableName, sourceRow);
  runNonQuery(destinationIris, insertSql);
  destinationId = getDestinationIdByColumn(destinationIris, tableName, 'Name', sourceRow.Name);
  return destinationId;
}

function buildCompositeKey(row, keyColumns) {
  return keyColumns.map((column) => String(row[column] ?? '')).join('|');
}

async function buildSourceToDestinationIdMapByKeys({
  sourceIris,
  destinationIris,
  sourceTableName,
  destinationTableName,
  keyColumns,
  timeoutMs,
  connectionInfo,
  label
}) {
  const selectColumns = ['ID', ...keyColumns];
  const sourceSql = `SELECT %ID AS ID, ${keyColumns.join(', ')} FROM ${sourceTableName}`;
  const destinationSql = `SELECT %ID AS ID, ${keyColumns.join(', ')} FROM ${destinationTableName}`;

  const { rows: sourceRows } = await queryRowsByColumns({
    iris: sourceIris,
    sqlText: sourceSql,
    columns: selectColumns,
    timeoutMs,
    label: `${label} source map query`,
    connectionInfo,
    sqlLocalTimestamp: null
  });

  const { rows: destinationRows } = await queryRowsByColumns({
    iris: destinationIris,
    sqlText: destinationSql,
    columns: selectColumns,
    timeoutMs,
    label: `${label} destination map query`,
    connectionInfo,
    sqlLocalTimestamp: null
  });

  const destinationByKey = new Map();
  for (const row of destinationRows) {
    const key = buildCompositeKey(row, keyColumns);
    if (!destinationByKey.has(key)) {
      destinationByKey.set(key, row.ID);
    }
  }

  const sourceToDestinationMap = {};
  for (const row of sourceRows) {
    const sourceId = row.ID;
    if (sourceId == null) {
      continue;
    }

    const key = buildCompositeKey(row, keyColumns);
    const destinationId = destinationByKey.get(key);
    if (destinationId != null) {
      sourceToDestinationMap[String(sourceId)] = destinationId;
    }
  }

  return sourceToDestinationMap;
}

module.exports = {
  parseServerPort,
  buildConnectionHint,
  withTimeout,
  safeCloseConnection,
  createIrisSession,
  getPooledIrisSession,
  releasePooledIrisSession,
  invalidatePooledIrisSession,
  updateTpSyncTimeGlobal,
  getTpSyncTimeGlobal,
  getTpSyncLastRunAtGlobal,
  syncTpSyncTimeGlobal,
  queryTradingPartners,
  queryTpIds,
  queryTradeLinks,
  queryTransactionTypes,
  syncRowsByTable,
  syncTradingPartnersForTpids,
  ensureDestinationTradingPartnerIdForSourceId,
  buildSourceToDestinationIdMapByKeys,
  queryRowsByColumns,
  TRADING_PARTNER_COLUMNS,
  TPIDS_COLUMNS,
  TRADELINKS_COLUMNS,
  TRANSACTIONTYPES_COLUMNS
};
