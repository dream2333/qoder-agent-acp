import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { RequestError } from "@agentclientprotocol/sdk/experimental/v2";
import {
  qodercliAuth,
  startDaemon,
  type AccountInfo,
  type ByokConfigInfo,
  type Daemon,
  type DaemonSessionInfo,
  type ModelInfo,
  type Query,
  type UsageInfo,
  type UsageQuotaBucket,
} from "@qoder-ai/qoder-agent-sdk";
import { resolveCliPath } from "./cli-path.js";
import { log } from "./log.js";
import { recoverSdk } from "./sdk-recovery.js";
import { AUTH_REQUIRED_CODE } from "./auth.js";
import { sdkError, turnError } from "./service-errors.js";

/** The account-level query surface shared by Query and Daemon. */
interface AccountQueryPlane {
  accountInfo(): Promise<AccountInfo>;
  getUsageInfo(): Promise<UsageInfo | null>;
  listByokConfigs(): Promise<ByokConfigInfo[]>;
  updateByokConfig(input: unknown): Promise<void>;
  deleteByokConfig(target: { key: string } | { providerId: string }): Promise<void>;
}

function meter(bucket: UsageQuotaBucket): v2.QuotaMeter {
  const percent = bucket.percentage;
  return {
    meterId: "usage",
    ...(bucket.used !== undefined ? { used: bucket.used } : {}),
    ...(bucket.total !== undefined ? { limit: bucket.total } : {}),
    ...(bucket.remaining !== undefined ? { remaining: bucket.remaining } : {}),
    ...(percent !== undefined ? { usedPercent: percent } : {}),
    ...(bucket.unit ? { unit: bucket.unit } : {}),
    ...(percent !== undefined ? { status: percent >= 100 ? "exceeded" : percent >= 80 ? "warning" : "ok" } : {}),
  };
}

export function quotaPools(info: UsageInfo | null): v2.QuotaPool[] {
  if (!info) return [];
  const pools: v2.QuotaPool[] = [];
  if (info.userQuota) {
    pools.push({
      poolId: "plan",
      label: "Plan quota",
      state: info.isQuotaExceeded ? "exhausted" : "available",
      meters: [meter(info.userQuota)],
    });
  }
  if (info.addOnQuota) {
    pools.push({ poolId: "add-on", label: "Add-on quota", state: "available", meters: [meter(info.addOnQuota)] });
  }
  const org = info.orgResourcePackage;
  if (org) {
    pools.push({
      poolId: "org",
      label: "Organization package",
      state: org.available === false ? "unavailable" : "available",
      meters: [
        {
          meterId: "usage",
          ...(org.used !== undefined ? { used: org.used } : {}),
          ...(org.cap !== undefined ? { limit: org.cap } : {}),
          ...(org.remaining !== undefined ? { remaining: org.remaining } : {}),
          ...(org.percentage !== undefined ? { usedPercent: org.percentage } : {}),
          ...(org.unit ? { unit: org.unit } : {}),
        },
      ],
    });
  }
  if (info.session) {
    pools.push({
      poolId: "session",
      label: "This session",
      meters: [{ meterId: "credits", used: info.session.total_credits, unit: "credits" }],
    });
  }
  return pools;
}

function apiKeyFromHeaders(headers: Record<string, string> | undefined): {
  apiKey?: string;
  authType?: "bearer" | "api-key";
} {
  if (!headers) return {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "authorization") {
      const match = /^Bearer\s+(.+)$/i.exec(value);
      if (match) return { apiKey: match[1], authType: "bearer" };
    }
    if (name.toLowerCase() === "x-api-key") return { apiKey: value, authType: "api-key" };
  }
  return {};
}

function byokProtocol(apiType: string): "openai" | "openai-responses" | "anthropic" {
  if (apiType === "anthropic" || apiType === "openai" || apiType === "openai-responses") return apiType;
  throw RequestError.invalidParams(`Unsupported provider apiType: ${apiType}`);
}

/** Connection-level auth, quota and BYOK provider methods. */
export class AccountPlane {
  private daemon: Daemon | undefined;
  private starting: Promise<Daemon> | undefined;
  private readonly shutdown = new AbortController();
  private modelRequest: Promise<ModelInfo[]> | undefined;
  private lastQuota: string | undefined;

  constructor(
    private readonly liveQuery: () => Query | undefined,
    private readonly client: Pick<v2.AgentContext, "notify">,
  ) {}

  private get closed(): boolean {
    return this.shutdown.signal.aborted;
  }

  private plane(): AccountQueryPlane | Promise<AccountQueryPlane> {
    return this.liveQuery() ?? this.getDaemon();
  }

  // Startup is shared across sessions. Replacing a failed daemon must never
  // shut down the process-wide daemon another session may already be using.
  async getDaemon(): Promise<Daemon> {
    this.shutdown.signal.throwIfAborted();
    if (this.daemon?.state === "ready") return this.daemon;
    if (!this.starting) {
      const previous = this.daemon;
      this.daemon = undefined;
      this.starting = (async () => {
        if (previous?.state === "failed") await previous.stop().catch((error) => log("failed daemon cleanup", error));
        this.shutdown.signal.throwIfAborted();
        const daemon = await startDaemon({ auth: qodercliAuth(), pathToQoderCLIExecutable: resolveCliPath() });
        this.daemon = daemon;
        return daemon;
      })().finally(() => {
        this.starting = undefined;
      });
    }
    return this.starting;
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    await this.starting?.catch(() => {});
  }

  private read<T>(operation: string, read: (plane: AccountQueryPlane) => Promise<T>): Promise<T> {
    let query = this.liveQuery();
    return recoverSdk(operation, this.shutdown.signal, async () => {
      const plane = query ?? (await this.getDaemon());
      query = undefined;
      this.shutdown.signal.throwIfAborted();
      return read(plane);
    });
  }

  async sessionIndex(cwd?: string): Promise<DaemonSessionInfo[]> {
    try {
      const daemon = await this.getDaemon();
      return await daemon.listSessions(cwd);
    } catch (error) {
      // The local SDK index is still usable if the CLI is unavailable.
      if (!this.closed) log("daemon session listing unavailable", sdkError(error).code);
      return [];
    }
  }

  models(): Promise<ModelInfo[]> {
    this.modelRequest ??= recoverSdk("model discovery", this.shutdown.signal, async () => {
      const daemon = await this.getDaemon();
      this.shutdown.signal.throwIfAborted();
      return daemon.getModels({ fetchStrategy: "live" });
    })
      .catch((error) => {
        if (!this.closed) log("model discovery failed", error);
        return [];
      })
      .finally(() => {
        this.modelRequest = undefined;
      });
    return this.modelRequest;
  }

  async authStatus(): Promise<v2.AuthStatusResponse> {
    try {
      const account = await this.read("account status", (plane) => plane.accountInfo());
      const label = account.name ?? account.email ?? account.organizationName ?? "Qoder account";
      return {
        state: "authenticated",
        accounts: [
          {
            label,
            active: true,
            ...(account.name ? { name: account.name } : {}),
            ...(account.email ? { email: account.email } : {}),
            ...((account.organizationName ?? account.organization)
              ? { organization: account.organizationName ?? account.organization }
              : {}),
            ...(account.subscriptionType ? { description: account.subscriptionType } : {}),
          },
        ],
      };
    } catch (error) {
      const { text, code } = sdkError(error);
      const failure = turnError(text, false, code);
      log("auth status probe failed", failure.data?.reason ?? failure.code);
      return { state: failure.code === AUTH_REQUIRED_CODE ? "unauthenticated" : "unknown" };
    }
  }

  login(params: v2.LoginAuthRequest): v2.LoginAuthResponse {
    // The only advertised method is a terminal login: the client's to run.
    throw RequestError.invalidParams(
      { methodId: params.methodId },
      `${params.methodId} is a terminal login: run it in a terminal, then retry the request`,
    );
  }

  logout(): v2.LogoutAuthResponse {
    throw RequestError.invalidParams("The Qoder CLI has no logout command; sign-out is not available over ACP");
  }

  authExpired(): void {
    void this.client
      .notify(v2.methods.client.auth.statusUpdate, { state: "unauthenticated" })
      .catch((error) => log("auth status update failed", error));
  }

  async quotaStatus(): Promise<v2.QuotaStatusResponse> {
    try {
      const info = await this.read("quota", (plane) => plane.getUsageInfo());
      const pools = quotaPools(info);
      this.lastQuota = JSON.stringify(pools);
      return { pools };
    } catch (error) {
      log("quota probe failed", error);
      return { pools: [] };
    }
  }

  /** Push quota/status_update when the snapshot changed after a turn. */
  async quotaRefresh(): Promise<void> {
    if (this.closed) return;
    try {
      const info = await this.read("quota", (plane) => plane.getUsageInfo());
      if (this.closed) return;
      const pools = quotaPools(info);
      const snapshot = JSON.stringify(pools);
      if (snapshot !== this.lastQuota) {
        const firstObservation = this.lastQuota === undefined;
        this.lastQuota = snapshot;
        if (!firstObservation || pools.length > 0) {
          await this.client.notify(v2.methods.client.quota.statusUpdate, { pools });
        }
      }
    } catch (error) {
      if (!this.closed) log("quota refresh failed", error);
    }
  }

  async providersList(): Promise<v2.ListProvidersResponse> {
    const configs = await this.read("provider list", (plane) => plane.listByokConfigs());
    const providers: v2.ProviderInfo[] = configs.map((config) => {
      if ("providerId" in config) {
        return {
          providerId: config.providerId,
          supported: [config.protocol],
          required: false,
          current: { apiType: config.protocol, baseUrl: config.baseUrl },
        };
      }
      const apiType = config.style ?? "anthropic";
      return {
        providerId: config.key,
        supported: [apiType],
        required: false,
        ...(config.baseUrl ? { current: { apiType, baseUrl: config.baseUrl } } : {}),
      };
    });
    return { providers };
  }

  async providersSet(params: v2.SetProviderRequest): Promise<v2.SetProviderResponse> {
    const plane = await this.plane();
    const configs = await plane.listByokConfigs();
    const config = configs.find((c) =>
      "providerId" in c ? c.providerId === params.providerId : c.key === params.providerId,
    );
    if (!config) {
      throw RequestError.invalidParams(`Unknown provider: ${params.providerId}; create it in Qoder first`);
    }
    const auth = apiKeyFromHeaders(params.headers);
    if ("providerId" in config) {
      await plane.updateByokConfig({
        providerId: config.providerId,
        baseUrl: params.baseUrl,
        protocol: byokProtocol(params.apiType),
        ...auth,
      });
    } else {
      await plane.updateByokConfig({
        key: config.key,
        baseUrl: params.baseUrl,
        style: params.apiType,
      });
    }
    return {};
  }

  async providersDisable(params: v2.DisableProviderRequest): Promise<v2.DisableProviderResponse> {
    const plane = await this.plane();
    const configs = await plane.listByokConfigs();
    const config = configs.find((c) =>
      "providerId" in c ? c.providerId === params.providerId : c.key === params.providerId,
    );
    if (!config) throw RequestError.invalidParams(`Unknown provider: ${params.providerId}`);
    // Disabling drops the override; routing falls back to the Qoder default.
    await plane.deleteByokConfig("providerId" in config ? { providerId: config.providerId } : { key: config.key });
    return {};
  }
}
