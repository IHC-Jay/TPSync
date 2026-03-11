import { Component } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';

@Component({
  selector: 'app-connect-page',
  imports: [FormsModule],
  templateUrl: './connect-page.html',
  styleUrl: './connect-page.css'
})
export class ConnectPageComponent {
  username = '';
  password = '';
  sourceServerPort = 'lp-itfdevvp2:6973';
  destinationServerPort = 'lp-itfdevvp1:6972';
  destinationNamespace = 'MISC';
  isConnecting = false;
  statusMessage = '';
  statusType: 'idle' | 'success' | 'error' = 'idle';
  private readonly requestTimeoutMs = 30000;

  constructor(private readonly router: Router) {}

  private withClientTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timeoutHandle: ReturnType<typeof setTimeout>;
    const timeoutPromise = new Promise<T>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        reject(new Error(`Connection timed out after ${timeoutMs / 1000} seconds and was canceled.`));
      }, timeoutMs);
    });

    return Promise.race([promise, timeoutPromise]).finally(() => {
      clearTimeout(timeoutHandle);
    }) as Promise<T>;
  }

  private async postApi(path: string, body: unknown): Promise<any> {
    const startedAt = performance.now();
    const safeBody = {
      ...(body as Record<string, unknown>),
      password: '***'
    };
    console.log('[UI][API] Request start', { path, body: safeBody });

    return this.withClientTimeout(
      (async () => {
        let response: Response;
        try {
          response = await fetch(`http://localhost:3100${path}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(body)
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error('[UI][API] Network request failed', { path, message });
          throw new Error('API offline: cannot reach http://localhost:3100. Start the backend API and try again.');
        }

        const payload = await response.json().catch(() => null);
        const durationMs = Math.round(performance.now() - startedAt);
        console.log('[UI][API] Response received', {
          path,
          ok: response.ok,
          status: response.status,
          durationMs
        });

        if (!response.ok || !payload?.ok) {
          const baseMessage = payload?.message || 'Connection failed.';
          const details = payload?.details ? ` Details: ${payload.details}` : '';
          console.error('[UI][API] Request failed', { path, baseMessage, details, payload });
          throw new Error(`${baseMessage}${details}`);
        }

        console.log('[UI][API] Request success', {
          path,
          message: payload?.message,
          rowCount: Array.isArray(payload?.rows) ? payload.rows.length : undefined,
          sqlUsed: typeof payload?.sqlUsed === 'string' ? payload.sqlUsed : undefined
        });

        return payload;
      })(),
      this.requestTimeoutMs
    );
  }

  async connect(): Promise<void> {
    const connectStartedAt = performance.now();
    console.log('[UI] Connect clicked', {
      username: this.username,
      sourceServerPort: this.sourceServerPort,
      destinationServerPort: this.destinationServerPort,
      destinationNamespace: this.destinationNamespace,
      timeoutMs: this.requestTimeoutMs
    });

    this.isConnecting = true;
    this.statusType = 'idle';
    this.statusMessage = 'Connecting to IRIS...';

    try {
      const requestPayload = {
        username: this.username,
        password: this.password,
        // Current read/query endpoints still use one active IRIS endpoint.
        serverPort: this.sourceServerPort,
        sourceServerPort: this.sourceServerPort,
        destinationServerPort: this.destinationServerPort,
        destinationNamespace: this.destinationNamespace,
        sourceTimezoneOffsetMinutes: new Date().getTimezoneOffset()
      };

      const statusData = await this.postApi('/api/connect-status', requestPayload);
      this.statusType = 'success';
      this.statusMessage = statusData?.syncTime
        ? `Connected (${statusData.syncTime})`
        : 'Connected';
      console.log('[UI] Status label set', { statusMessage: this.statusMessage });

      const baselineData = await this.postApi('/api/sync-baseline', requestPayload);
      const lastRunByTable = baselineData?.lastRunByTable ?? {};
      const tradingPartnerLastRun = typeof lastRunByTable?.TradingPartner === 'string'
        ? lastRunByTable.TradingPartner
        : undefined;
      console.log('[UI] Baseline lastRunByTable', { lastRunByTable });
      console.log('[UI] TradingPartner baseline for /api/connect', {
        sinceLastRunAt: tradingPartnerLastRun ?? '<undefined>'
      });

      const data = await this.postApi('/api/connect', {
        ...requestPayload,
        sinceLastRunAt: tradingPartnerLastRun
      });

      this.statusType = 'success';
      this.statusMessage = data?.syncTime
        ? `Connected (${data.syncTime})`
        : this.statusMessage;
      console.log('[UI] Status label refreshed from SQL sync time', {
        statusMessage: this.statusMessage
      });

      const rows = Array.isArray(data.rows) ? data.rows : [];
      const navPayload = {
        rows,
        message: data.message,
        syncTime: data.syncTime,
        sqlUsed: data.sqlUsed,
        username: this.username,
        password: this.password,
        serverPort: this.sourceServerPort,
        sourceServerPort: this.sourceServerPort,
        destinationServerPort: this.destinationServerPort,
        destinationNamespace: this.destinationNamespace,
        lastRunByTable,
        namespace: 'EDIPAYER'
      };

      // Route-state transfers can fail silently in some browser/runtime cases.
      sessionStorage.setItem('tpManageSync.tradingPartners', JSON.stringify(navPayload));
      console.log('[UI] Navigation payload persisted', {
        rowCount: rows.length,
        sourceServerPort: this.sourceServerPort,
        destinationServerPort: this.destinationServerPort,
        destinationNamespace: this.destinationNamespace
      });

      const navigated = await this.router.navigate(['/trading-partners'], {
        state: navPayload
      });
      console.log('[UI] Navigation attempt complete', { navigated });

      if (!navigated) {
        throw new Error('Navigation to Trading Partners page failed.');
      }
    } catch (error) {
      console.error('[UI] Connect flow failed', error);
      this.statusType = 'error';
      this.statusMessage = error instanceof Error ? error.message : 'Connection failed.';
    } finally {
      const totalDurationMs = Math.round(performance.now() - connectStartedAt);
      console.log('[UI] Connect flow finished', {
        statusType: this.statusType,
        statusMessage: this.statusMessage,
        totalDurationMs
      });
      this.isConnecting = false;
    }
  }
}
