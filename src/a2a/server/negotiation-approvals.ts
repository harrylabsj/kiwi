/**
 * 商家议价审批队列（B2）：把「低于自动折扣边界」的还价从硬拒改为
 * **待人工审批 → 一次性授权 → 买家重试命中**。
 *
 * 协议约束：A2A 没有商家主动推送通道，买家侧 counter 也受幂等轮次限制，
 * 因此不在请求内长时间挂起（买家 timeout 只有秒级）。审批完成后由买家
 * 发起下一轮 counter，商家用本队列里的一次性授权价应答；授权只能消费
 * 一次，过期即失效。
 *
 * 存储刻意保持本地小文件（`<dataDir>/a2a/negotiation-approvals.json`）：
 * 与商家其余运行时状态同目录；只保存议价事实，不保存聊天历史或买家身份。
 */

import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { contentDigest } from "../../negotiation/jcs.js";

export function counterBasis(input:{
  sku:string;priceMinor:number;currency:string;stock?:number;unit?:string;valid_until?:string;policy:unknown;
}): string {
  return contentDigest({sku:input.sku,price:input.priceMinor,currency:input.currency,stock:input.stock??null,
    unit:input.unit??null,valid_until:input.valid_until??null,policy:input.policy??{}});
}
export type CounterApprovalProof={operationId:string;expectedRecord:string};

export type NegotiationApprovalStatus =
  | "pending"
  | "approved"
  | "consumed"
  | "expired"
  | "rejected";

export interface NegotiationApprovalRecord {
  /** Local, negotiation-specific hashes. Never forward to a buyer or model. */
  signed_counter?: { buyer:string; basis:string };
  decision_operation?: string;
  approval_id: string;
  negotiation_id: string;
  sku: string;
  currency: string;
  quantity: number;
  unit?: string;
  /** 买家本轮还价（单价 minor）。 */
  buyer_offer_minor: number;
  /** 商家公开自动折扣边界（可安全公开的报价下限）。 */
  public_bound_minor?: number;
  /** 私有底价（只在商家本地文件里出现，绝不进入 wire）。 */
  floor_minor?: number;
  /** 买家本轮消息 id，便于商家核对上下文。 */
  buyer_message_id?: string;
  status: NegotiationApprovalStatus;
  created_at: string;
  updated_at: string;
  /** 人工批准的单价（minor）；仅 approved/consumed 有值。 */
  approved_minor?: number;
  /** 明确批准的全项 CNY 应付总额（分），绑定此授权的商品、数量、单位和批准价。 */
  alipay_total_minor?: number;
  approved_by?: string;
  expires_at?: string;
  /** 人工拒绝（pending → rejected）；rejected 后不再可批准。 */
  rejected_by?: string;
  rejected_reason?: string;
  rejected_at?: string;
}

export interface PendingApprovalInput {
  signed_counter?: { buyer:string; basis:string };
  negotiation_id: string;
  sku: string;
  currency: string;
  quantity: number;
  unit?: string;
  buyer_offer_minor: number;
  public_bound_minor?: number;
  floor_minor?: number;
  buyer_message_id?: string;
  /** 待批有效期（秒，创建时固化为 expires_at；§17.1 审批等待默认 15 分钟）。
   *  缺省不带期限（既有 KNP counter 路径行为不变）。超时只失效，不自动拒绝。 */
  ttl_seconds?: number;
}

export interface ApproveInput {
  committed_counter?: CounterApprovalProof;
  /** approval_id 或 negotiation_id（二选一）。 */
  approval_id?: string;
  negotiation_id?: string;
  sku?: string;
  approved_minor: number;
  /** 全项 CNY 应付总额（分）；未明确确认时不填。 */
  alipay_total_minor?: number;
  /** 授权有效期，秒；缺省 1 小时。 */
  ttl_seconds?: number;
  approved_by?: string;
}

export interface RejectInput {
  /** Only a committed rejection can dispose of an old unverified record.
   * This proof is deliberately absent from ApproveInput. */
  committed_legacy_rejection?: CounterApprovalProof;
  committed_counter?: CounterApprovalProof;
  approval_id: string;
  /** 拒绝原因（自由文本）；落本地文件，进管理视图。 */
  reason?: string;
  rejected_by?: string;
}

export interface ConsumeInput {
  negotiation_id: string;
  sku: string;
  /** 可选匹配条件：单位/数量/币种不一致时不消费该授权。 */
  currency?: string;
  quantity?: number;
  unit?: string;
}

const DEFAULT_TTL_SECONDS = 3_600;
const SIGNED_COUNTER_PENDING_TTL_SECONDS = 15 * 60;
/** 终态记录保留期：pending/approved 永不按时间修剪。 */
const TERMINAL_RETENTION_MS = 30 * 86_400_000;
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 2_000;

interface FileShape {
  version: 1;
  records: NegotiationApprovalRecord[];
}

/** 本地审批队列；文件写入为 tmp+rename，读时容忍文件缺失。 */
export class NegotiationApprovalStore {
  private readonly file: string;
  private readonly now: () => string;

  /**
   * 按 Runtime 数据目录打开：状态文件固定落在 `<dataDir>/a2a/`。
   *
   * A2A 节点与 `kiwi merchant approvals` 必须用同一个约定，否则运营看到
   * 的是空队列（曾因节点多拼一层 `a2a` 出现）。
   */
  static forDataDir(dataDir: string, now?: () => string): NegotiationApprovalStore {
    return new NegotiationApprovalStore(path.join(dataDir, "a2a"), now);
  }

  constructor(dir: string, now: () => string = () => new Date().toISOString()) {
    this.file = path.join(dir, "negotiation-approvals.json");
    this.now = now;
  }

  private read(strict=false): FileShape {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<FileShape>;
      if (Array.isArray(raw.records)) return { version: 1, records: raw.records };
      if(strict)throw new Error("Invalid counter queue");
    } catch(error) {
      if(strict&&(error as {code?:string}).code!=="ENOENT") throw Error("Counter queue unavailable", {cause: error});
      // 文件缺失或损坏：从空队列开始，不猜测历史状态。
    }
    return { version: 1, records: [] };
  }

  private write(records: NegotiationApprovalRecord[]): void {
    // 记录里有私有底价，目录与文件都只允许本用户读写。
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, records } satisfies FileShape, null, 2)}\n`, {
      mode: 0o600,
    });
    renameSync(tmp, this.file);
  }

  /**
   * 跨进程读-改-写锁：A2A 节点与 `kiwi merchant approvals` CLI 共享同一
   * 文件。`open(..., "wx")` 原子创建；持有者崩溃留下的旧锁按 mtime 回收。
   */
  private withLock<T>(work: () => T): T {
    const lock = `${this.file}.lock`;
    mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
    const deadline = Date.now() + LOCK_WAIT_MS;
    let fd: number | undefined;
    while (fd === undefined) {
      try {
        fd = openSync(lock, "wx", 0o600);
      } catch (err) {
        if ((err as { code?: string }).code !== "EEXIST") throw err;
        try {
          if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
            unlinkSync(lock);
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error("negotiation approval store is locked by another process", { cause: err });
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    try {
      return work();
    } finally {
      try {
        closeSync(fd);
      } finally {
        try {
          unlinkSync(lock);
        } catch {
          // 锁已被其他清理者移除；主操作已完成。
        }
      }
    }
  }

  private pruneTerminal(records: NegotiationApprovalRecord[]): NegotiationApprovalRecord[] {
    const nowMs = Date.parse(this.now());
    const cutoff = nowMs - TERMINAL_RETENTION_MS;
    return records.filter(
      (record) =>
        record.status === "pending" ||
        (record.status === "approved" && !this.expired(record, nowMs)) ||
        Date.parse(record.updated_at) >= cutoff,
    );
  }

  private expired(record: NegotiationApprovalRecord, nowMs: number): boolean {
    return (
      record.expires_at !== undefined &&
      Number.isFinite(Date.parse(record.expires_at)) &&
      Date.parse(record.expires_at) <= nowMs
    );
  }

  /** Keep a signed buyer's unchanged counter in the same review, including its terminal disposition. */
  reviewSignedCounter(input: PendingApprovalInput): {
    status: "pending" | "rejected" | "expired" | "consumed";
  } | { status: "approved"; record: NegotiationApprovalRecord } {
    return this.withLock(() => {
      const shape = this.read(true);
      const record = [...shape.records].reverse().find((candidate) =>
        candidate.negotiation_id === input.negotiation_id && candidate.sku === input.sku);
      const now = this.now();
      const nowMs = Date.parse(now);
      // An otherwise matching live authorization still provides the legacy commercial
      // price floor for a changed counter; it cannot bind an Alipay total to that counter.
      const lockedCounter = record?.decision_operation !== undefined || record?.status === "pending";
      const changed = lockedCounter && record?.signed_counter && (
        record.signed_counter.buyer !== input.signed_counter?.buyer ||
        record.signed_counter.basis !== input.signed_counter?.basis ||
        record.buyer_offer_minor !== input.buyer_offer_minor);
      if (record === undefined || changed || record.currency !== input.currency || record.quantity !== input.quantity ||
          record.unit !== input.unit || (record.buyer_offer_minor !== input.buyer_offer_minor &&
            (record.status !== "approved" || this.expired(record, nowMs)))) {
        this.recordPendingLocked({ ...input, ttl_seconds: SIGNED_COUNTER_PENDING_TTL_SECONDS });
        return { status: "pending" };
      }
      if ((record.status === "pending" || record.status === "approved") && this.expired(record, nowMs)) {
        record.status = "expired";
        record.updated_at = now;
        this.write(this.pruneTerminal(shape.records));
      }
      if (record.status !== "approved") return { status: record.status };
      record.status = "consumed";
      record.updated_at = now;
      this.write(this.pruneTerminal(shape.records));
      return { status: "approved", record };
    });
  }

  /** 记录一笔超额还价（同 negotiation+sku 的 pending 只保留最新一条）。 */
  recordPending(input: PendingApprovalInput): NegotiationApprovalRecord {
    return this.withLock(() => this.recordPendingLocked(input));
  }

  private recordPendingLocked(input: PendingApprovalInput): NegotiationApprovalRecord {
    const now = this.now();
    const shape = this.read();
    // 同一磋商 + SKU 的新待批请求取代旧的一次性授权：旧 approved 不再可用，
    // 避免买家改了数量/目标价后仍消费旧批准价（§17.2 / D15）。
    for (const record of shape.records) {
      if (
        record.negotiation_id === input.negotiation_id &&
        record.sku === input.sku &&
        record.status === "approved"
      ) {
        record.status = "expired";
        record.updated_at = now;
      }
    }
    const records = shape.records.filter(
      (record) =>
        !(
          record.negotiation_id === input.negotiation_id &&
          record.sku === input.sku &&
          record.status === "pending"
        ),
    );
    const record: NegotiationApprovalRecord = {
      approval_id: `nap_${randomUUID()}`,
      ...(input.signed_counter ? {signed_counter:input.signed_counter} : {}),
      negotiation_id: input.negotiation_id,
      sku: input.sku,
      currency: input.currency,
      quantity: input.quantity,
      ...(input.unit !== undefined ? { unit: input.unit } : {}),
      buyer_offer_minor: input.buyer_offer_minor,
      ...(input.public_bound_minor !== undefined ? { public_bound_minor: input.public_bound_minor } : {}),
      ...(input.floor_minor !== undefined ? { floor_minor: input.floor_minor } : {}),
      ...(input.buyer_message_id !== undefined ? { buyer_message_id: input.buyer_message_id } : {}),
      status: "pending",
      created_at: now,
      updated_at: now,
      ...(input.ttl_seconds !== undefined
        ? { expires_at: new Date(Date.parse(now) + input.ttl_seconds * 1_000).toISOString() }
        : {}),
    };
    records.push(record);
    this.write(this.pruneTerminal(records));
    return record;
  }

  /**
   * 持久化到期状态（§17.1/§17.2）：把 pending / approved 且已到 expires_at
   * 的记录置 expired，并返回本次真正发生转换的记录（供 ops / 通知投影）。
   *
   * 只失效，不自动批准、不自动拒绝；等于 deadline 归过期侧。重复扫描幂等。
   */
  sweepExpired(): NegotiationApprovalRecord[] {
    return this.withLock(() => {
      const now = this.now();
      const nowMs = Date.parse(now);
      const shape = this.read();
      const changed: NegotiationApprovalRecord[] = [];
      for (const record of shape.records) {
        if (
          (record.status === "pending" || record.status === "approved") &&
          this.expired(record, nowMs)
        ) {
          record.status = "expired";
          record.updated_at = now;
          changed.push({ ...record });
        }
      }
      if (changed.length > 0) this.write(this.pruneTerminal(shape.records));
      return changed;
    });
  }

  list(status?: NegotiationApprovalStatus,strict=false): NegotiationApprovalRecord[] {
    const nowMs = Date.parse(this.now());
    return this.read(strict).records.map((record) =>
      record.status === "pending" || record.status === "approved"
        ? this.expired(record, nowMs)
          ? { ...record, status: "expired" as const }
          : record
        : record,
    ).filter((record) => status === undefined || record.status === status);
  }

  /** 人工批准：写入批准价与有效期；找不到 pending 记录即失败（不凭空造授权）。 */
  approve(input: ApproveInput): NegotiationApprovalRecord {
    return this.withLock(() => this.approveLocked(input));
  }

  private approveLocked(input: ApproveInput): NegotiationApprovalRecord {
    if (input.approved_minor < 0 || !Number.isSafeInteger(input.approved_minor)) {
      throw new Error("approved_minor must be a non-negative integer");
    }
    const shape = this.read();
    const record = shape.records.find(
      (candidate) =>
        candidate.status === "pending" &&
        (input.approval_id !== undefined
          ? candidate.approval_id === input.approval_id
          : candidate.negotiation_id === input.negotiation_id &&
            (input.sku === undefined || candidate.sku === input.sku)),
    );
    if (record === undefined) {
      throw new Error("no pending negotiation approval matches the request");
    }
    if (input.committed_counter) {
      const proof = input.committed_counter;
      if (!record.signed_counter || !proof.operationId || proof.expectedRecord!==contentDigest(record) ||
          input.approved_minor<record.buyer_offer_minor || input.approved_minor<(record.floor_minor??0) ||
          input.alipay_total_minor!==undefined || !record.expires_at || !Number.isFinite(Date.parse(record.expires_at))) {
        throw new Error("counter decision is not valid for this request");
      }
    }
    const total = input.alipay_total_minor;
    if (total !== undefined && (record.currency !== "CNY" || !Number.isSafeInteger(total) || total <= 0 ||
        !Number.isSafeInteger(record.quantity) || record.quantity <= 0 ||
        BigInt(total) < BigInt(input.approved_minor) * BigInt(record.quantity))) {
      throw new Error("alipay_total_minor must be a positive integer for CNY quotes and cannot be less than the approved line subtotal");
    }
    const now = this.now();
    // §17.1/§17.2：待批已到期（创建时固化的 deadline）→ 置 expired 并拒绝批准；
    // 超时只失效，不自动批准、不自动拒绝。等于 deadline 的时刻归过期侧。
    if (this.expired(record, Date.parse(now))) {
      record.status = "expired";
      record.updated_at = now;
      this.write(this.pruneTerminal(shape.records));
      throw new Error("approval pending has expired");
    }
    const ttl = input.ttl_seconds ?? DEFAULT_TTL_SECONDS;
    if (input.committed_counter) record.decision_operation = input.committed_counter.operationId;
    record.status = "approved";
    record.approved_minor = input.approved_minor;
    if (total !== undefined) record.alipay_total_minor = total;
    record.approved_by = input.approved_by ?? "merchant";
    const requestedExpiry=Date.parse(now)+ttl*1000;
    record.expires_at=new Date(input.committed_counter ? Math.min(requestedExpiry,Date.parse(record.expires_at!)) : requestedExpiry).toISOString();
    record.updated_at = now;
    this.write(this.pruneTerminal(shape.records));
    return record;
  }

  /** 人工拒绝：只允许 pending → rejected；rejected 记录保留 30 天。 */
  reject(input: RejectInput): NegotiationApprovalRecord {
    return this.withLock(() => this.rejectLocked(input));
  }

  private rejectLocked(input: RejectInput): NegotiationApprovalRecord {
    const reason = input.reason === undefined
      ? undefined
      : Array.from(input.reason)
          .map((char) => {
            const code = char.codePointAt(0) ?? 0;
            return code < 0x20 || code === 0x7f ? " " : char;
          })
          .join("")
          .trim();
    if (reason !== undefined && reason.length > 500) {
      throw new Error("reject reason must be at most 500 characters");
    }
    const shape = this.read(!!input.committed_legacy_rejection);
    if(input.committed_legacy_rejection &&
        shape.records.filter(r=>r.approval_id===input.approval_id).length!==1)
      throw Error("ambiguous legacy counter");
    const record = shape.records.find(
      (candidate) => candidate.status === "pending" && candidate.approval_id === input.approval_id,
    );
    if (record === undefined) {
      throw new Error("no pending negotiation approval matches the request");
    }
    const now = this.now();
    if (this.expired(record, Date.parse(now))) {
      record.status = "expired";
      record.updated_at = now;
      this.write(this.pruneTerminal(shape.records));
      throw new Error("approval pending has expired");
    }
    if(input.committed_legacy_rejection){
      const proof=input.committed_legacy_rejection;
      if(input.committed_counter || Object.hasOwn(record,"signed_counter") || record.decision_operation!==undefined ||
         record.currency!=="CNY" || !input.rejected_by || !/^wop_[a-f0-9]{32}$/.test(proof.operationId) ||
         proof.expectedRecord!==contentDigest(record))throw Error("legacy counter decision changed");
      record.decision_operation=proof.operationId;
    }
    if(input.committed_counter){
      const proof=input.committed_counter;
      if(!record.signed_counter||!proof.operationId||proof.expectedRecord!==contentDigest(record))throw new Error("counter decision changed");
      record.decision_operation=proof.operationId;
    }
    record.status = "rejected";
    record.rejected_by = input.rejected_by ?? "merchant";
    if (reason !== undefined && reason !== "") record.rejected_reason = reason;
    record.rejected_at = now;
    record.updated_at = now;
    this.write(this.pruneTerminal(shape.records));
    return record;
  }

  /**
   * 买家重试还价时消费一次性授权：只有 approved 且未过期才命中，命中即
   * 标记 consumed（同一授权不能回答两笔还价）。返回 undefined 表示没有
   * 可用授权，调用方继续走常规边界逻辑。
   */
  consume(input: ConsumeInput): NegotiationApprovalRecord | undefined {
    return this.withLock(() => this.consumeLocked(input));
  }

  private consumeLocked(input: ConsumeInput): NegotiationApprovalRecord | undefined {
    const nowMs = Date.parse(this.now());
    const shape = this.read();
    const record = shape.records.find(
      (candidate) =>
        candidate.negotiation_id === input.negotiation_id &&
        candidate.sku === input.sku &&
        candidate.status === "approved" &&
        candidate.decision_operation === undefined &&
        !this.expired(candidate, nowMs) &&
        (input.currency === undefined || candidate.currency === input.currency) &&
        (input.quantity === undefined || candidate.quantity === input.quantity) &&
        (input.unit === undefined || candidate.unit === input.unit),
    );
    if (record === undefined) return undefined;
    record.status = "consumed";
    record.updated_at = this.now();
    this.write(this.pruneTerminal(shape.records));
    return record;
  }
}
