const express = require('express');
const cors = require('cors');
const {
  parseServerPort,
  buildConnectionHint,
  getPooledIrisSession,
  releasePooledIrisSession,
  invalidatePooledIrisSession,
  updateTpSyncTimeGlobal,
  getTpSyncTimeGlobal,
  getTpSyncLastRunAtGlobal,
  syncTpSyncTimeGlobal,
  syncRowsByTable,
  syncTradingPartnersForTpids,
  ensureDestinationTradingPartnerIdForSourceId,
  buildSourceToDestinationIdMapByKeys,
  queryRowsByColumns,
  queryTradingPartners,
  queryTpIds,
  queryTradeLinks,
  queryTransactionTypes
} = require('./iris-service');

const app = express();
const port = process.env.API_PORT || 3100;
const sourceNamespaceDefault = process.env.IRIS_NAMESPACE || 'EDIPAYER';
const destinationNamespaceDefault = process.env.IRIS_DEST_NAMESPACE || 'MISC';
const connectTimeoutMs = Number(process.env.IRIS_CONNECT_TIMEOUT_MS || 15000);
let requestCounter = 0;
const serverBuildTag = 'pool-debug-v3';

function toSqlLiteralForWhere(value) {
  if (value == null) {
    return 'NULL';
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

app.use(cors());
app.use(express.json());

app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({
      ok: false,
      message: 'Invalid JSON request body.'
    });
  }

  return next(err);
});

function normalizeForJson(value) {
  if (typeof value === 'bigint') {
    return value.toString();
  }

  if (Array.isArray(value)) {
    return value.map((item) => normalizeForJson(item));
  }

  if (value && typeof value === 'object') {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = normalizeForJson(item);
    }
    return result;
  }

  return value;
}

async function handleIrisRequest(req, res, endpointName, handler) {
  const {
    username,
    password,
    serverPort,
    sourceServerPort,
    destinationServerPort,
    sourceNamespace,
    destinationNamespace
  } = req.body || {};
  const effectiveServerPort = sourceServerPort || serverPort;
  const effectiveDestinationServerPort = destinationServerPort;
  const effectiveSourceNamespace = sourceNamespace || sourceNamespaceDefault;
  const effectiveDestinationNamespace = destinationNamespace || destinationNamespaceDefault;
  const requestId = `${Date.now()}-${++requestCounter}`;
  const startedAt = Date.now();

  console.log(`[FLOW][${requestId}] ${endpointName} request received`, {
    username,
    serverPort,
    sourceServerPort,
    destinationServerPort,
    effectiveServerPort,
    effectiveDestinationServerPort,
    effectiveSourceNamespace,
    effectiveDestinationNamespace,
    bodyKeys: Object.keys(req.body || {})
  });

  if (!username || !password || !effectiveServerPort || !effectiveDestinationServerPort) {
    console.warn(`[FLOW][${requestId}] ${endpointName} validation failed: missing credentials/serverPort`);
    return res.status(400).json({
      ok: false,
      message: 'Username, password, source server:port, and destination server:port are required.'
    });
  }

  const sourceTarget = parseServerPort(effectiveServerPort);
  if (!sourceTarget) {
    console.warn(`[FLOW][${requestId}] ${endpointName} validation failed: invalid serverPort`, {
      serverPort,
      sourceServerPort,
      effectiveServerPort
    });
    return res.status(400).json({
      ok: false,
      message: 'Invalid source server:port format. Example: localhost:51773'
    });
  }

  const destinationTarget = parseServerPort(effectiveDestinationServerPort);
  if (!destinationTarget) {
    console.warn(`[FLOW][${requestId}] ${endpointName} validation failed: invalid destination serverPort`, {
      destinationServerPort,
      effectiveDestinationServerPort
    });
    return res.status(400).json({
      ok: false,
      message: 'Invalid destination server:port format. Example: localhost:51773'
    });
  }

  let sourceSession;
  let destinationSession;
  try {
    console.log(`[FLOW][${requestId}] Source connect request`, {
      host: sourceTarget.host,
      port: sourceTarget.port,
      namespace: effectiveSourceNamespace,
      username
    });

    console.log(`[FLOW][${requestId}] Destination connect request`, {
      host: destinationTarget.host,
      port: destinationTarget.port,
      namespace: effectiveDestinationNamespace,
      username
    });

    sourceSession = getPooledIrisSession({
      target: sourceTarget,
      namespace: effectiveSourceNamespace,
      username,
      password,
      timeoutMs: connectTimeoutMs
    });
    console.log(`[FLOW][${requestId}] SOURCE session ready`, {
      host: sourceTarget.host,
      port: sourceTarget.port,
      namespace: effectiveSourceNamespace,
      pooled: sourceSession?.pooled === true
    });

    destinationSession = getPooledIrisSession({
      target: destinationTarget,
      namespace: effectiveDestinationNamespace,
      username,
      password,
      timeoutMs: connectTimeoutMs
    });
    console.log(`[FLOW][${requestId}] DESTINATION session ready`, {
      host: destinationTarget.host,
      port: destinationTarget.port,
      namespace: effectiveDestinationNamespace,
      pooled: destinationSession?.pooled === true
    });

    const payload = await handler({
      iris: sourceSession.iris,
      sourceIris: sourceSession.iris,
      destinationIris: destinationSession.iris,
      target: sourceTarget,
      sourceTarget,
      destinationTarget,
      username,
      namespace: effectiveSourceNamespace,
      sourceNamespace: effectiveSourceNamespace,
      destinationNamespace: effectiveDestinationNamespace,
      requestId
    });

    releasePooledIrisSession(sourceSession);
    releasePooledIrisSession(destinationSession);

    const safePayload = normalizeForJson(payload);
    const durationMs = Date.now() - startedAt;
    const rowCount = Array.isArray(safePayload?.rows)
      ? safePayload.rows.length
      : (Number.isFinite(Number(safePayload?.processed)) ? Number(safePayload.processed) : undefined);
    console.log(`[FLOW][${requestId}] ${endpointName} success`, {
      durationMs,
      rowCount
    });

    return res.json(safePayload);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown connection error.';
    const durationMs = Date.now() - startedAt;
    console.error(`[FLOW][${requestId}] ${endpointName} failed`, {
      durationMs,
      message,
      stack: error instanceof Error ? error.stack : undefined
    });

    await invalidatePooledIrisSession(sourceSession);
    await invalidatePooledIrisSession(destinationSession);

    if (error && typeof error === 'object' && error.code === 'ETIMEOUT') {
      return res.status(504).json({
        ok: false,
        message: `IRIS connection timed out after ${connectTimeoutMs / 1000} seconds.`,
        details: message
      });
    }

    const hint = buildConnectionHint(sourceTarget, message);
    return res.status(500).json({
      ok: false,
      message: `IRIS connection failed: ${hint}`,
      details: message
    });
  }
}

app.post('/api/connect', async (req, res) => {
  return handleIrisRequest(req, res, '/api/connect', async ({ iris, target, sourceTarget, namespace, username, requestId }) => {
    console.log(`[FLOW][${requestId}] Starting TradingPartner query handler`);
    console.log('[FLOW] Before TradingPartner SQL query');
    const sinceLastRunAt = typeof req.body?.sinceLastRunAt === 'string' ? req.body.sinceLastRunAt : undefined;
    const sourceTimezoneOffsetMinutes = Number(req.body?.sourceTimezoneOffsetMinutes ?? 0);
    const { rows, sqlUsed } = await queryTradingPartners(iris, connectTimeoutMs, {
      host: sourceTarget?.host || target?.host,
      port: sourceTarget?.port || target?.port,
      namespace
    }, sinceLastRunAt, sourceTimezoneOffsetMinutes);
    console.log('[FLOW] After TradingPartner SQL query');

    console.log('[FLOW] Before updateTpSyncTimeGlobal() [TradingPartner]');
    const syncAt = updateTpSyncTimeGlobal(iris, {
      namespace,
      operation: 'TradingPartner',
      serverPort: `${target.host}:${target.port}`,
      username
    });
    console.log('[FLOW] After updateTpSyncTimeGlobal() [TradingPartner]');

    console.log('[FLOW] Before getTpSyncTimeGlobal() [TradingPartner]');
    const syncTime = getTpSyncTimeGlobal(iris) || syncAt;
    console.log('[FLOW] After getTpSyncTimeGlobal() [TradingPartner]');
    console.log(`[FLOW] TPSyncTime updated/read for TradingPartner at ${syncTime}`);

    return {
      ok: true,
      message: `Connected to IRIS at ${target.host}:${target.port} (namespace ${namespace}). Retrieved ${rows.length} row(s) from IHC_TPManage.TradingPartner.`,
      syncTime,
      sqlUsed,
      rows
    };
  });
});

app.post('/api/connect-status', async (req, res) => {
  return handleIrisRequest(req, res, '/api/connect-status', async ({ iris, target, namespace, username, requestId }) => {
    console.log(`[FLOW][${requestId}] Starting connect-status handler`);
    const syncAt = updateTpSyncTimeGlobal(iris, {
      namespace,
      operation: 'ConnectStatus',
      serverPort: `${target.host}:${target.port}`,
      username
    });
    const syncTime = getTpSyncTimeGlobal(iris) || syncAt;
    console.log(`[FLOW] TPSyncTime updated/read for ConnectStatus at ${syncTime}`);

    return {
      ok: true,
      message: 'Connected',
      syncTime
    };
  });
});

app.post('/api/tpids', async (req, res) => {
  return handleIrisRequest(req, res, '/api/tpids', async ({ iris, target, sourceTarget, namespace, username, requestId }) => {
    console.log(`[FLOW][${requestId}] Starting TPIDS query handler`);
    const limit = Number(req.body?.limit ?? 100);
    const sinceLastRunAt = typeof req.body?.sinceLastRunAt === 'string' ? req.body.sinceLastRunAt : undefined;
    const sourceTimezoneOffsetMinutes = Number(req.body?.sourceTimezoneOffsetMinutes ?? 0);
    console.log('[FLOW] Before TPIDS SQL query');
    const { rows, sqlUsed } = await queryTpIds(iris, connectTimeoutMs, limit, {
      host: sourceTarget?.host || target?.host,
      port: sourceTarget?.port || target?.port,
      namespace
    }, sinceLastRunAt, sourceTimezoneOffsetMinutes);
    console.log('[FLOW] After TPIDS SQL query');

    // Do not block TPIDS response on global operations.
    let syncTime = new Date().toISOString();
    try {
      const syncAt = updateTpSyncTimeGlobal(iris, {
        namespace,
        operation: 'TPIDS',
        serverPort: `${target.host}:${target.port}`,
        username
      });
      syncTime = getTpSyncTimeGlobal(iris) || syncAt;
      console.log(`[FLOW] TPSyncTime updated/read for TPIDS at ${syncTime}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[FLOW] TPIDS global sync skipped due to error:', message);
    }

    return {
      ok: true,
      message: `Connected to IRIS at ${target.host}:${target.port} (namespace ${namespace}). Retrieved ${rows.length} row(s) from IHC_TPManage.TPIDS.`,
      syncTime,
      sqlUsed,
      rows
    };
  });
});

app.post('/api/tradelinks', async (req, res) => {
  return handleIrisRequest(req, res, '/api/tradelinks', async ({ iris, target, sourceTarget, namespace, username, requestId }) => {
    console.log(`[FLOW][${requestId}] Starting TRADELINKS query handler`);
    const limit = Number(req.body?.limit ?? 100);
    const sinceLastRunAt = typeof req.body?.sinceLastRunAt === 'string' ? req.body.sinceLastRunAt : undefined;
    const sourceTimezoneOffsetMinutes = Number(req.body?.sourceTimezoneOffsetMinutes ?? 0);
    console.log('[FLOW] Before TRADELINKS SQL query');
    const { rows, sqlUsed } = await queryTradeLinks(iris, connectTimeoutMs, limit, {
      host: sourceTarget?.host || target?.host,
      port: sourceTarget?.port || target?.port,
      namespace
    }, sinceLastRunAt, sourceTimezoneOffsetMinutes);
    console.log('[FLOW] After TRADELINKS SQL query');

    let syncTime = new Date().toISOString();
    try {
      const syncAt = updateTpSyncTimeGlobal(iris, {
        namespace,
        operation: 'TRADELINKS',
        serverPort: `${target.host}:${target.port}`,
        username
      });
      syncTime = getTpSyncTimeGlobal(iris) || syncAt;
      console.log(`[FLOW] TPSyncTime updated/read for TRADELINKS at ${syncTime}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[FLOW] TRADELINKS global sync skipped due to error:', message);
    }

    return {
      ok: true,
      message: `Connected to IRIS at ${target.host}:${target.port} (namespace ${namespace}). Retrieved ${rows.length} row(s) from IHC_TPManage.TRADELINKS.`,
      syncTime,
      sqlUsed,
      rows
    };
  });
});

app.post('/api/transactiontypes', async (req, res) => {
  return handleIrisRequest(req, res, '/api/transactiontypes', async ({ iris, target, sourceTarget, namespace, username, requestId }) => {
    console.log(`[FLOW][${requestId}] Starting TRANSACTIONTYPES query handler`);
    const limit = Number(req.body?.limit ?? 100);
    const sinceLastRunAt = typeof req.body?.sinceLastRunAt === 'string' ? req.body.sinceLastRunAt : undefined;
    const sourceTimezoneOffsetMinutes = Number(req.body?.sourceTimezoneOffsetMinutes ?? 0);
    console.log('[FLOW] Before TRANSACTIONTYPES SQL query');
    const { rows, sqlUsed } = await queryTransactionTypes(iris, connectTimeoutMs, limit, {
      host: sourceTarget?.host || target?.host,
      port: sourceTarget?.port || target?.port,
      namespace
    }, sinceLastRunAt, sourceTimezoneOffsetMinutes);
    console.log('[FLOW] After TRANSACTIONTYPES SQL query');

    let syncTime = new Date().toISOString();
    try {
      const syncAt = updateTpSyncTimeGlobal(iris, {
        namespace,
        operation: 'TRANSACTIONTYPES',
        serverPort: `${target.host}:${target.port}`,
        username
      });
      syncTime = getTpSyncTimeGlobal(iris) || syncAt;
      console.log(`[FLOW] TPSyncTime updated/read for TRANSACTIONTYPES at ${syncTime}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[FLOW] TRANSACTIONTYPES global sync skipped due to error:', message);
    }

    return {
      ok: true,
      message: `Connected to IRIS at ${target.host}:${target.port} (namespace ${namespace}). Retrieved ${rows.length} row(s) from IHC_TPManage.TRANSACTIONTYPES.`,
      syncTime,
      sqlUsed,
      rows
    };
  });
});

app.post('/api/sync-baseline', async (req, res) => {
  return handleIrisRequest(
    req,
    res,
    '/api/sync-baseline',
    async ({ destinationIris, destinationNamespace, requestId }) => {
      console.log(`[FLOW][${requestId}] Reading destination LastRunAt baseline map`);

      const lastRunByTable = {
        TradingPartner: getTpSyncLastRunAtGlobal(destinationIris, {
          namespace: destinationNamespace,
          operation: 'TradingPartner'
        }),
        TPIDS: getTpSyncLastRunAtGlobal(destinationIris, {
          namespace: destinationNamespace,
          operation: 'TPIDS'
        }),
        TRADELINKS: getTpSyncLastRunAtGlobal(destinationIris, {
          namespace: destinationNamespace,
          operation: 'TRADELINKS'
        }),
        TRANSACTIONTYPES: getTpSyncLastRunAtGlobal(destinationIris, {
          namespace: destinationNamespace,
          operation: 'TRANSACTIONTYPES'
        })
      };

      return {
        ok: true,
        lastRunByTable
      };
    }
  );
});

app.post('/api/sync-last-run', async (req, res) => {
  return handleIrisRequest(
    req,
    res,
    '/api/sync-last-run',
    async ({ sourceIris, destinationIris, sourceNamespace, destinationNamespace, sourceTarget, requestId }) => {
      const syncFlowStartedAt = Date.now();
      const stageDurationsMs = {};
      const measureStage = async (label, action) => {
        const startedAt = Date.now();
        const result = await action();
        stageDurationsMs[label] = Date.now() - startedAt;
        return result;
      };

      const tableName = typeof req.body?.tableName === 'string' ? req.body.tableName.trim() : '';
      const sourceTimezoneOffsetMinutes = Number(req.body?.sourceTimezoneOffsetMinutes ?? 0);
      const allowedTables = ['TradingPartner', 'TPIDS', 'TRADELINKS', 'TRANSACTIONTYPES'];

      if (!allowedTables.includes(tableName)) {
        return {
          ok: false,
          message: `Invalid tableName. Allowed values: ${allowedTables.join(', ')}`
        };
      }

      console.log(`[FLOW][${requestId}] Sync requested for table ${tableName}`);

      const baselineLastRunAt = getTpSyncLastRunAtGlobal(destinationIris, {
        namespace: destinationNamespace,
        operation: tableName
      });

      let tradingPartnerSync;
      let tpidsCascadeSync;
      let tpidsDirectSync;
      let transactionTypesCascadeSync;
      let tradelinksCascadeSync;
      let tradelinksDirectSync;
      let sourceToDestinationIdMap = {};
      let sourceToDestinationTpidsIdMap = {};
      let sourceToDestinationTransactionTypesIdMap = {};

      const resolveDestinationTpidsId = async (sourceReference) => {
        if (sourceReference == null || String(sourceReference).trim() === '') {
          return null;
        }

        const referenceKey = String(sourceReference);
        const cached = sourceToDestinationTpidsIdMap[referenceKey];
        if (cached != null) {
          return cached;
        }

        const sourceLookupSql = `SELECT TOP 1 %ID AS ID, TPID FROM IHC_TPManage.TPIDS WHERE %ID = ${toSqlLiteralForWhere(sourceReference)} OR TPID = ${toSqlLiteralForWhere(sourceReference)}`;
        const { rows: sourceRows } = await queryRowsByColumns({
          iris: sourceIris,
          sqlText: sourceLookupSql,
          columns: ['ID', 'TPID'],
          timeoutMs: connectTimeoutMs,
          label: 'Resolve source TPIDS FK',
          connectionInfo: {
            host: sourceTarget?.host,
            port: sourceTarget?.port,
            namespace: sourceNamespace
          },
          sqlLocalTimestamp: null
        });

        const sourceRow = sourceRows[0];
        if (!sourceRow || sourceRow.TPID == null || String(sourceRow.TPID).trim() === '') {
          return null;
        }

        // Special mapping for destination LINKS FKs.
        const destinationTpid = sourceRow.TPID === 'HT001015-001'
          ? 'HT001015-004'
          : sourceRow.TPID;

        const destinationLookupSql = `SELECT TOP 1 %ID AS ID FROM IHC_TPManage.TPIDS WHERE TPID = ${toSqlLiteralForWhere(destinationTpid)}`;
        const { rows: destinationRows } = await queryRowsByColumns({
          iris: destinationIris,
          sqlText: destinationLookupSql,
          columns: ['ID'],
          timeoutMs: connectTimeoutMs,
          label: 'Resolve destination TPIDS FK',
          connectionInfo: {
            host: sourceTarget?.host,
            port: sourceTarget?.port,
            namespace: destinationNamespace
          },
          sqlLocalTimestamp: null
        });

        const destinationId = destinationRows[0]?.ID;
        if (destinationId != null) {
          sourceToDestinationTpidsIdMap[String(sourceRow.ID)] = destinationId;
          sourceToDestinationTpidsIdMap[String(sourceRow.TPID)] = destinationId;
          sourceToDestinationTpidsIdMap[String(destinationTpid)] = destinationId;
          sourceToDestinationTpidsIdMap[referenceKey] = destinationId;
          return destinationId;
        }

        return null;
      };

      const resolveDestinationTransactionTypeId = async (sourceReference) => {
        if (sourceReference == null || String(sourceReference).trim() === '') {
          return null;
        }

        const referenceKey = String(sourceReference);
        const cached = sourceToDestinationTransactionTypesIdMap[referenceKey];
        if (cached != null) {
          return cached;
        }

        const sourceLookupSql = `SELECT TOP 1 %ID AS ID, NAME, TransactionSetId, VERSION FROM IHC_TPManage.TRANSACTIONTYPES WHERE %ID = ${toSqlLiteralForWhere(sourceReference)} OR NAME = ${toSqlLiteralForWhere(sourceReference)}`;
        const { rows: sourceRows } = await queryRowsByColumns({
          iris: sourceIris,
          sqlText: sourceLookupSql,
          columns: ['ID', 'NAME', 'TransactionSetId', 'VERSION'],
          timeoutMs: connectTimeoutMs,
          label: 'Resolve source TRANSACTIONTYPES FK',
          connectionInfo: {
            host: sourceTarget?.host,
            port: sourceTarget?.port,
            namespace: sourceNamespace
          },
          sqlLocalTimestamp: null
        });

        const sourceRow = sourceRows[0];
        if (!sourceRow || sourceRow.NAME == null) {
          return null;
        }

        const destinationLookupSql = `SELECT TOP 1 %ID AS ID FROM IHC_TPManage.TRANSACTIONTYPES WHERE NAME = ${toSqlLiteralForWhere(sourceRow.NAME)} AND TransactionSetId = ${toSqlLiteralForWhere(sourceRow.TransactionSetId)} AND VERSION = ${toSqlLiteralForWhere(sourceRow.VERSION)}`;
        const { rows: destinationRows } = await queryRowsByColumns({
          iris: destinationIris,
          sqlText: destinationLookupSql,
          columns: ['ID'],
          timeoutMs: connectTimeoutMs,
          label: 'Resolve destination TRANSACTIONTYPES FK',
          connectionInfo: {
            host: sourceTarget?.host,
            port: sourceTarget?.port,
            namespace: destinationNamespace
          },
          sqlLocalTimestamp: null
        });

        const destinationId = destinationRows[0]?.ID;
        if (destinationId != null) {
          sourceToDestinationTransactionTypesIdMap[String(sourceRow.ID)] = destinationId;
          sourceToDestinationTransactionTypesIdMap[String(sourceRow.NAME)] = destinationId;
          sourceToDestinationTransactionTypesIdMap[referenceKey] = destinationId;
          return destinationId;
        }

        return null;
      };

      const remapTpidsRow = async (sourceRow) => {
        const sourceTpFk = sourceRow.TPFK;
        if (sourceTpFk == null || String(sourceTpFk).trim() === '') {
          return sourceRow;
        }

        const mapKey = String(sourceTpFk);
        let destinationTpId = sourceToDestinationIdMap[mapKey];
        if (destinationTpId == null) {
          destinationTpId = await ensureDestinationTradingPartnerIdForSourceId({
            sourceIris,
            destinationIris,
            sourceTradingPartnerId: sourceTpFk,
            timeoutMs: connectTimeoutMs,
            connectionInfo: {
              host: sourceTarget?.host,
              port: sourceTarget?.port,
              namespace: sourceNamespace
            }
          });

          if (destinationTpId != null) {
            sourceToDestinationIdMap[mapKey] = destinationTpId;
          }
        }

        if (destinationTpId == null) {
          console.warn(`[FLOW][${requestId}] TPIDS row skipped because TPFK mapping was not resolved`, {
            sourceTpFk
          });
          return null;
        }

        return {
          ...sourceRow,
          TPFK: destinationTpId
        };
      };

      const remapTradeLinksRow = async (sourceRow) => {
        const remapped = await remapTpidsRow(sourceRow);
        if (!remapped) {
          return null;
        }

        const fkFieldsUsingTpids = ['GsReceiverId', 'GsSenderId', 'IsaReceiverId', 'IsaSenderId'];
        for (const field of fkFieldsUsingTpids) {
          const sourceFk = remapped[field];
          if (sourceFk == null || String(sourceFk).trim() === '') {
            continue;
          }

          let mapped = sourceToDestinationTpidsIdMap[String(sourceFk)];
          if (mapped == null) {
            mapped = await resolveDestinationTpidsId(sourceFk);
          }
          if (mapped == null) {
            console.warn(`[FLOW][${requestId}] TRADELINKS row skipped due to missing TPIDS FK mapping`, {
              field,
              sourceFk
            });
            return null;
          }

          remapped[field] = mapped;
        }

        const sourceTransType = remapped.TRANSTYPE;
        if (sourceTransType != null && String(sourceTransType).trim() !== '') {
          let mappedTransType = sourceToDestinationTransactionTypesIdMap[String(sourceTransType)];
          if (mappedTransType == null) {
            mappedTransType = await resolveDestinationTransactionTypeId(sourceTransType);
          }
          if (mappedTransType == null) {
            console.warn(`[FLOW][${requestId}] TRADELINKS row skipped due to missing TRANSACTIONTYPES FK mapping`, {
              sourceTransType
            });
            return null;
          }
          remapped.TRANSTYPE = mappedTransType;
        }

        return remapped;
      };

      if (tableName === 'TPIDS' || tableName === 'TRADELINKS' || tableName === 'TradingPartner') {
        const tradingPartnerBaseline = getTpSyncLastRunAtGlobal(destinationIris, {
          namespace: destinationNamespace,
          operation: 'TradingPartner'
        });

        tradingPartnerSync = await measureStage('tradingPartnerSync', async () =>
          syncTradingPartnersForTpids({
            sourceIris,
            destinationIris,
            sinceLastRunAt: tradingPartnerBaseline || undefined,
            timezoneOffsetMinutes: sourceTimezoneOffsetMinutes,
            timeoutMs: connectTimeoutMs,
            connectionInfo: {
              host: sourceTarget?.host,
              port: sourceTarget?.port,
              namespace: sourceNamespace
            }
          })
        );

        sourceToDestinationIdMap = {
          ...(tradingPartnerSync?.sourceToDestinationIdMap || {})
        };

        // Child table sync must use a full parent-ID map, not only incremental parent rows.
        const fullTradingPartnerIdMap = await buildSourceToDestinationIdMapByKeys({
          sourceIris,
          destinationIris,
          sourceTableName: 'IHC_TPManage.TradingPartner',
          destinationTableName: 'IHC_TPManage.TradingPartner',
          keyColumns: ['Name'],
          timeoutMs: connectTimeoutMs,
          connectionInfo: {
            host: sourceTarget?.host,
            port: sourceTarget?.port,
            namespace: sourceNamespace
          },
          label: 'TradingPartner full FK map'
        });

        sourceToDestinationIdMap = {
          ...sourceToDestinationIdMap,
          ...fullTradingPartnerIdMap
        };
      }

      let rowSync;
      if (tableName === 'TradingPartner') {
        rowSync = tradingPartnerSync;
        console.log(`[FLOW][${requestId}] TradingPartner sync complete`, {
          processed: rowSync?.processed,
          inserted: rowSync?.inserted,
          updated: rowSync?.updated,
          skipped: rowSync?.skipped
        });
        const sourceParentIds = Object.keys(sourceToDestinationIdMap);
        const sourceParentIdsForTradeLinks = Array.isArray(tradingPartnerSync?.sourceTradingPartnerIds)
          && tradingPartnerSync.sourceTradingPartnerIds.length > 0
          ? tradingPartnerSync.sourceTradingPartnerIds
          : sourceParentIds;

        const tpidsBaseline = getTpSyncLastRunAtGlobal(destinationIris, {
          namespace: destinationNamespace,
          operation: 'TPIDS'
        });

        tpidsCascadeSync = await measureStage('tpidsCascadeSync', async () => syncRowsByTable({
          sourceIris,
          destinationIris,
          tableName: 'TPIDS',
          sinceLastRunAt: tpidsBaseline || undefined,
          timezoneOffsetMinutes: sourceTimezoneOffsetMinutes,
          timeoutMs: connectTimeoutMs,
          connectionInfo: {
            host: sourceTarget?.host,
            port: sourceTarget?.port,
            namespace: sourceNamespace
          },
          transformRow: remapTpidsRow,
          ignoreSinceLastRunAt: true,
          sourceParentKeyColumn: 'TPFK',
          sourceParentIds
        }));
        console.log(`[FLOW][${requestId}] TPIDS cascade sync complete`, {
          processed: tpidsCascadeSync?.processed,
          inserted: tpidsCascadeSync?.inserted,
          updated: tpidsCascadeSync?.updated,
          skipped: tpidsCascadeSync?.skipped
        });

        // Second pass: capture TPIDS changes not driven by TradingPartner updates.
        tpidsDirectSync = await measureStage('tpidsDirectSync', async () => syncRowsByTable({
          sourceIris,
          destinationIris,
          tableName: 'TPIDS',
          sinceLastRunAt: tpidsBaseline || undefined,
          timezoneOffsetMinutes: sourceTimezoneOffsetMinutes,
          timeoutMs: connectTimeoutMs,
          connectionInfo: {
            host: sourceTarget?.host,
            port: sourceTarget?.port,
            namespace: sourceNamespace
          },
          transformRow: remapTpidsRow,
          skipUpsertKeys: tpidsCascadeSync?.upsertKeys
        }));
        console.log(`[FLOW][${requestId}] TPIDS direct sync complete`, {
          processed: tpidsDirectSync?.processed,
          inserted: tpidsDirectSync?.inserted,
          updated: tpidsDirectSync?.updated,
          skipped: tpidsDirectSync?.skipped
        });

        sourceToDestinationTpidsIdMap = await buildSourceToDestinationIdMapByKeys({
          sourceIris,
          destinationIris,
          sourceTableName: 'IHC_TPManage.TPIDS',
          destinationTableName: 'IHC_TPManage.TPIDS',
          keyColumns: ['TPID'],
          timeoutMs: connectTimeoutMs,
          connectionInfo: {
            host: sourceTarget?.host,
            port: sourceTarget?.port,
            namespace: sourceNamespace
          },
          label: 'TPIDS FK map'
        });

        const transactiontypesBaseline = getTpSyncLastRunAtGlobal(destinationIris, {
          namespace: destinationNamespace,
          operation: 'TRANSACTIONTYPES'
        });

        transactionTypesCascadeSync = await measureStage('transactionTypesCascadeSync', async () => syncRowsByTable({
          sourceIris,
          destinationIris,
          tableName: 'TRANSACTIONTYPES',
          sinceLastRunAt: transactiontypesBaseline || undefined,
          timezoneOffsetMinutes: sourceTimezoneOffsetMinutes,
          timeoutMs: connectTimeoutMs,
          connectionInfo: {
            host: sourceTarget?.host,
            port: sourceTarget?.port,
            namespace: sourceNamespace
          },
          ignoreSinceLastRunAt: true
        }));

        sourceToDestinationTransactionTypesIdMap = await buildSourceToDestinationIdMapByKeys({
          sourceIris,
          destinationIris,
          sourceTableName: 'IHC_TPManage.TRANSACTIONTYPES',
          destinationTableName: 'IHC_TPManage.TRANSACTIONTYPES',
          keyColumns: ['NAME', 'TransactionSetId', 'VERSION'],
          timeoutMs: connectTimeoutMs,
          connectionInfo: {
            host: sourceTarget?.host,
            port: sourceTarget?.port,
            namespace: sourceNamespace
          },
          label: 'TRANSACTIONTYPES FK map'
        });

        const tpidsIdSql = sourceParentIdsForTradeLinks.length > 0
          ? `SELECT %ID AS ID FROM IHC_TPManage.TPIDS WHERE TPFK IN (${sourceParentIdsForTradeLinks.map(toSqlLiteralForWhere).join(', ')})`
          : 'SELECT %ID AS ID FROM IHC_TPManage.TPIDS WHERE 1 = 0';
        const { rows: sourceTpidsIdRows } = await queryRowsByColumns({
          iris: sourceIris,
          sqlText: tpidsIdSql,
          columns: ['ID'],
          timeoutMs: connectTimeoutMs,
          label: 'TPIDS IDs for TRADELINKS FK filter',
          connectionInfo: {
            host: sourceTarget?.host,
            port: sourceTarget?.port,
            namespace: sourceNamespace
          },
          sqlLocalTimestamp: null
        });
        const sourceTpidsIds = sourceTpidsIdRows
          .map((row) => row.ID)
          .filter((id) => id != null)
          .map((id) => String(id));

        const tradelinksWhereClause = sourceTpidsIds.length > 0
          ? `GsReceiverId IN (${sourceTpidsIds.map(toSqlLiteralForWhere).join(', ')}) OR GsSenderId IN (${sourceTpidsIds.map(toSqlLiteralForWhere).join(', ')}) OR IsaReceiverId IN (${sourceTpidsIds.map(toSqlLiteralForWhere).join(', ')}) OR IsaSenderId IN (${sourceTpidsIds.map(toSqlLiteralForWhere).join(', ')})`
          : '1 = 0';

        tradelinksCascadeSync = await measureStage('tradelinksCascadeSync', async () => syncRowsByTable({
          sourceIris,
          destinationIris,
          tableName: 'TRADELINKS',
          sinceLastRunAt: undefined,
          timezoneOffsetMinutes: sourceTimezoneOffsetMinutes,
          timeoutMs: connectTimeoutMs,
          connectionInfo: {
            host: sourceTarget?.host,
            port: sourceTarget?.port,
            namespace: sourceNamespace
          },
          transformRow: remapTradeLinksRow,
          ignoreSinceLastRunAt: true,
          sourceWhereClause: tradelinksWhereClause,
          logSourceRows: true,
          requestId
        }));
        console.log(`[FLOW][${requestId}] TRADELINKS cascade sync complete`, {
          processed: tradelinksCascadeSync?.processed,
          inserted: tradelinksCascadeSync?.inserted,
          updated: tradelinksCascadeSync?.updated,
          skipped: tradelinksCascadeSync?.skipped
        });

        // Second pass: capture TRADELINKS changes not driven by TradingPartner updates.
        const tradelinksBaseline = getTpSyncLastRunAtGlobal(destinationIris, {
          namespace: destinationNamespace,
          operation: 'TRADELINKS'
        });
        tradelinksDirectSync = await measureStage('tradelinksDirectSync', async () => syncRowsByTable({
          sourceIris,
          destinationIris,
          tableName: 'TRADELINKS',
          sinceLastRunAt: tradelinksBaseline || undefined,
          timezoneOffsetMinutes: sourceTimezoneOffsetMinutes,
          timeoutMs: connectTimeoutMs,
          connectionInfo: {
            host: sourceTarget?.host,
            port: sourceTarget?.port,
            namespace: sourceNamespace
          },
          transformRow: remapTradeLinksRow,
          skipUpsertKeys: tradelinksCascadeSync?.upsertKeys,
          logSourceRows: true,
          requestId
        }));
        console.log(`[FLOW][${requestId}] TRADELINKS direct sync complete`, {
          processed: tradelinksDirectSync?.processed,
          inserted: tradelinksDirectSync?.inserted,
          updated: tradelinksDirectSync?.updated,
          skipped: tradelinksDirectSync?.skipped
        });
      } else {
        const sourceParentIds = Object.keys(sourceToDestinationIdMap);
        const sourceParentIdsForTradeLinks = Array.isArray(tradingPartnerSync?.sourceTradingPartnerIds)
          && tradingPartnerSync.sourceTradingPartnerIds.length > 0
          ? tradingPartnerSync.sourceTradingPartnerIds
          : sourceParentIds;

        if (tableName === 'TRADELINKS') {
          const tpidsBaseline = getTpSyncLastRunAtGlobal(destinationIris, {
            namespace: destinationNamespace,
            operation: 'TPIDS'
          });

          tpidsCascadeSync = await syncRowsByTable({
            sourceIris,
            destinationIris,
            tableName: 'TPIDS',
            sinceLastRunAt: tpidsBaseline || undefined,
            timezoneOffsetMinutes: sourceTimezoneOffsetMinutes,
            timeoutMs: connectTimeoutMs,
            connectionInfo: {
              host: sourceTarget?.host,
              port: sourceTarget?.port,
              namespace: sourceNamespace
            },
            transformRow: remapTpidsRow,
            ignoreSinceLastRunAt: true,
            sourceParentKeyColumn: 'TPFK',
            sourceParentIds
          });
          console.log(`[FLOW][${requestId}] TPIDS pre-sync for TRADELINKS complete`, {
            processed: tpidsCascadeSync?.processed,
            inserted: tpidsCascadeSync?.inserted,
            updated: tpidsCascadeSync?.updated,
            skipped: tpidsCascadeSync?.skipped
          });

          sourceToDestinationTpidsIdMap = await buildSourceToDestinationIdMapByKeys({
            sourceIris,
            destinationIris,
            sourceTableName: 'IHC_TPManage.TPIDS',
            destinationTableName: 'IHC_TPManage.TPIDS',
            keyColumns: ['TPID'],
            timeoutMs: connectTimeoutMs,
            connectionInfo: {
              host: sourceTarget?.host,
              port: sourceTarget?.port,
              namespace: sourceNamespace
            },
            label: 'TPIDS FK map'
          });

          const transactiontypesBaseline = getTpSyncLastRunAtGlobal(destinationIris, {
            namespace: destinationNamespace,
            operation: 'TRANSACTIONTYPES'
          });

          transactionTypesCascadeSync = await syncRowsByTable({
            sourceIris,
            destinationIris,
            tableName: 'TRANSACTIONTYPES',
            sinceLastRunAt: transactiontypesBaseline || undefined,
            timezoneOffsetMinutes: sourceTimezoneOffsetMinutes,
            timeoutMs: connectTimeoutMs,
            connectionInfo: {
              host: sourceTarget?.host,
              port: sourceTarget?.port,
              namespace: sourceNamespace
            },
            ignoreSinceLastRunAt: true
          });

          sourceToDestinationTransactionTypesIdMap = await buildSourceToDestinationIdMapByKeys({
            sourceIris,
            destinationIris,
            sourceTableName: 'IHC_TPManage.TRANSACTIONTYPES',
            destinationTableName: 'IHC_TPManage.TRANSACTIONTYPES',
            keyColumns: ['NAME', 'TransactionSetId', 'VERSION'],
            timeoutMs: connectTimeoutMs,
            connectionInfo: {
              host: sourceTarget?.host,
              port: sourceTarget?.port,
              namespace: sourceNamespace
            },
            label: 'TRANSACTIONTYPES FK map'
          });

          const tpidsIdSql = sourceParentIdsForTradeLinks.length > 0
            ? `SELECT %ID AS ID FROM IHC_TPManage.TPIDS WHERE TPFK IN (${sourceParentIdsForTradeLinks.map(toSqlLiteralForWhere).join(', ')})`
            : 'SELECT %ID AS ID FROM IHC_TPManage.TPIDS WHERE 1 = 0';
          const { rows: sourceTpidsIdRows } = await queryRowsByColumns({
            iris: sourceIris,
            sqlText: tpidsIdSql,
            columns: ['ID'],
            timeoutMs: connectTimeoutMs,
            label: 'TPIDS IDs for TRADELINKS FK filter',
            connectionInfo: {
              host: sourceTarget?.host,
              port: sourceTarget?.port,
              namespace: sourceNamespace
            },
            sqlLocalTimestamp: null
          });
          const sourceTpidsIds = sourceTpidsIdRows
            .map((row) => row.ID)
            .filter((id) => id != null)
            .map((id) => String(id));

          var directTradelinksWhereClause = sourceTpidsIds.length > 0
            ? `GsReceiverId IN (${sourceTpidsIds.map(toSqlLiteralForWhere).join(', ')}) OR GsSenderId IN (${sourceTpidsIds.map(toSqlLiteralForWhere).join(', ')}) OR IsaReceiverId IN (${sourceTpidsIds.map(toSqlLiteralForWhere).join(', ')}) OR IsaSenderId IN (${sourceTpidsIds.map(toSqlLiteralForWhere).join(', ')})`
            : '1 = 0';

        }

        rowSync = await measureStage(`${tableName}Sync`, async () => syncRowsByTable({
          sourceIris,
          destinationIris,
          tableName,
          sinceLastRunAt: baselineLastRunAt || undefined,
          timezoneOffsetMinutes: sourceTimezoneOffsetMinutes,
          timeoutMs: connectTimeoutMs,
          connectionInfo: {
            host: sourceTarget?.host,
            port: sourceTarget?.port,
            namespace: sourceNamespace
          },
          transformRow: tableName === 'TPIDS'
            ? remapTpidsRow
            : (tableName === 'TRADELINKS' ? remapTradeLinksRow : undefined),
          ignoreSinceLastRunAt: tableName === 'TPIDS' || tableName === 'TRADELINKS',
          sourceParentKeyColumn: tableName === 'TPIDS' || tableName === 'TRADELINKS' ? 'TPFK' : undefined,
          sourceParentIds: tableName === 'TPIDS' || tableName === 'TRADELINKS' ? sourceParentIds : undefined,
          sourceWhereClause: tableName === 'TRADELINKS' ? directTradelinksWhereClause : undefined,
          logSourceRows: tableName === 'TRADELINKS',
          requestId
        }));

        if (tableName === 'TradingPartner') {
          console.log(`[FLOW][${requestId}] TradingPartner sync complete`, {
            processed: rowSync?.processed,
            inserted: rowSync?.inserted,
            updated: rowSync?.updated,
            skipped: rowSync?.skipped
          });
        }

        if (tableName === 'TPIDS') {
          console.log(`[FLOW][${requestId}] TPIDS sync complete`, {
            processed: rowSync?.processed,
            inserted: rowSync?.inserted,
            updated: rowSync?.updated,
            skipped: rowSync?.skipped
          });
        }

        if (tableName === 'TRADELINKS') {
          console.log(`[FLOW][${requestId}] TRADELINKS sync complete`, {
            processed: rowSync?.processed,
            inserted: rowSync?.inserted,
            updated: rowSync?.updated,
            skipped: rowSync?.skipped
          });
        }
      }

      const { copiedEntries } = await measureStage('syncGlobalCopy', async () => syncTpSyncTimeGlobal({
        sourceIris,
        destinationIris,
        sourceNamespace,
        destinationNamespace
      }));

      const lastRunAt = getTpSyncLastRunAtGlobal(destinationIris, {
        namespace: destinationNamespace,
        operation: tableName
      });

      return {
        ok: true,
        tableName,
        totalSyncDurationMs: Date.now() - syncFlowStartedAt,
        stageDurationsMs,
        baselineLastRunAt: baselineLastRunAt || null,
        sourceSql: rowSync.sourceSql,
        processed: rowSync.processed,
        inserted: rowSync.inserted,
        updated: rowSync.updated,
        insertedOnMissingUpdate: rowSync.insertedOnMissingUpdate,
        skipped: rowSync.skipped,
        tradingPartnerSync,
        tpidsCascadeSync,
        tpidsDirectSync,
        transactionTypesCascadeSync,
        tradelinksCascadeSync,
        tradelinksDirectSync,
        copiedEntries,
        lastRunAt: lastRunAt || null,
        message: lastRunAt
          ? `Sync complete for ${tableName}. Inserted: ${rowSync.inserted}, Updated: ${rowSync.updated}, Inserted on missing update: ${rowSync.insertedOnMissingUpdate}, Skipped: ${rowSync.skipped}.${tableName === 'TPIDS' && tradingPartnerSync ? ` TradingPartner pre-sync -> Inserted: ${tradingPartnerSync.inserted}, Updated: ${tradingPartnerSync.updated}, Inserted on missing update: ${tradingPartnerSync.insertedOnMissingUpdate}, Skipped: ${tradingPartnerSync.skipped}.` : ''}${tableName === 'TradingPartner' && tpidsCascadeSync ? ` TPIDS cascade sync -> Inserted: ${tpidsCascadeSync.inserted}, Updated: ${tpidsCascadeSync.updated}, Inserted on missing update: ${tpidsCascadeSync.insertedOnMissingUpdate}, Skipped: ${tpidsCascadeSync.skipped}.` : ''}${tableName === 'TradingPartner' && tpidsDirectSync ? ` TPIDS direct sync -> Inserted: ${tpidsDirectSync.inserted}, Updated: ${tpidsDirectSync.updated}, Inserted on missing update: ${tpidsDirectSync.insertedOnMissingUpdate}, Skipped: ${tpidsDirectSync.skipped}.` : ''}${tableName === 'TradingPartner' && tradelinksCascadeSync ? ` TRADELINKS cascade sync -> Inserted: ${tradelinksCascadeSync.inserted}, Updated: ${tradelinksCascadeSync.updated}, Inserted on missing update: ${tradelinksCascadeSync.insertedOnMissingUpdate}, Skipped: ${tradelinksCascadeSync.skipped}.` : ''}${tableName === 'TradingPartner' && tradelinksDirectSync ? ` TRADELINKS direct sync -> Inserted: ${tradelinksDirectSync.inserted}, Updated: ${tradelinksDirectSync.updated}, Inserted on missing update: ${tradelinksDirectSync.insertedOnMissingUpdate}, Skipped: ${tradelinksDirectSync.skipped}.` : ''} LastRunAt: ${lastRunAt}`
          : `Sync complete for ${tableName}. Inserted: ${rowSync.inserted}, Updated: ${rowSync.updated}, Inserted on missing update: ${rowSync.insertedOnMissingUpdate}, Skipped: ${rowSync.skipped}.${tableName === 'TPIDS' && tradingPartnerSync ? ` TradingPartner pre-sync -> Inserted: ${tradingPartnerSync.inserted}, Updated: ${tradingPartnerSync.updated}, Inserted on missing update: ${tradingPartnerSync.insertedOnMissingUpdate}, Skipped: ${tradingPartnerSync.skipped}.` : ''}${tableName === 'TradingPartner' && tpidsCascadeSync ? ` TPIDS cascade sync -> Inserted: ${tpidsCascadeSync.inserted}, Updated: ${tpidsCascadeSync.updated}, Inserted on missing update: ${tpidsCascadeSync.insertedOnMissingUpdate}, Skipped: ${tpidsCascadeSync.skipped}.` : ''}${tableName === 'TradingPartner' && tpidsDirectSync ? ` TPIDS direct sync -> Inserted: ${tpidsDirectSync.inserted}, Updated: ${tpidsDirectSync.updated}, Inserted on missing update: ${tpidsDirectSync.insertedOnMissingUpdate}, Skipped: ${tpidsDirectSync.skipped}.` : ''}${tableName === 'TradingPartner' && tradelinksCascadeSync ? ` TRADELINKS cascade sync -> Inserted: ${tradelinksCascadeSync.inserted}, Updated: ${tradelinksCascadeSync.updated}, Inserted on missing update: ${tradelinksCascadeSync.insertedOnMissingUpdate}, Skipped: ${tradelinksCascadeSync.skipped}.` : ''}${tableName === 'TradingPartner' && tradelinksDirectSync ? ` TRADELINKS direct sync -> Inserted: ${tradelinksDirectSync.inserted}, Updated: ${tradelinksDirectSync.updated}, Inserted on missing update: ${tradelinksDirectSync.insertedOnMissingUpdate}, Skipped: ${tradelinksDirectSync.skipped}.` : ''} No LastRunAt found.`
      };
    }
  );
});

const apiServer = app.listen(port, () => {
  console.log(`IRIS connect API listening on http://localhost:${port}`);
  console.log(`[FLOW] Server build tag: ${serverBuildTag}`);
});

// Keep an explicit referenced server handle so dev runners do not drop the API process.
if (typeof apiServer?.ref === 'function') {
  apiServer.ref();
}

apiServer.on('error', (error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error('[FLOW] API server error:', message);
});

apiServer.on('close', () => {
  console.warn('[FLOW] API server closed');
});

process.on('exit', (code) => {
  console.warn('[FLOW] Process exiting', { code });
});
