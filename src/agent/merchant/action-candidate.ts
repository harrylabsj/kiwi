/**
 * Copyright 2026 harrylabsj
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Approval WriteApprovalCandidates (design §16).
 *
 * The operator approves a specific argument set against a specific
 * precondition state — never a free-form "agree". A candidate carries:
 *   candidate_id, tool, arguments_hash, preconditions_hash, risk, expires_at.
 *
 * Execution re-reads the preconditions (product / inventory / conversation /
 * task state) and re-hashes them. If the state changed since the candidate
 * was created, the old approval is invalid: the candidate is superseded and
 * must be regenerated. The store is a plain SQLite-backed persistence layer;
 * the lifecycle routing (mode -> pending_approval / auto-execute) lives in
 * the tool layer.
 *
 * Privacy invariant: arguments_json / preconditions_json hold only public
 * catalog/inventory/task facts. Restricted values (private floors, costs)
 * never enter this table, the event log or model-visible output.
 */

import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { inImmediateTransaction } from "../../merchant-core/storage/transaction.js";
// 标识符生成用仓库自有实现（negotiation/domain/identifiers）：避免
// 「内存存储为了生成 ID 而静态依赖模型 SDK」把整套 provider SDK 拖进制品。
import { uuidv7 } from "../../negotiation/domain/identifiers.js";

export const WRITE_APPROVAL_CANDIDATE_STATUSES = [
  "pending_approval",
  "approved",
  "executed",
  "rejected",
  "superseded",
  "expired",
] as const;
export type WriteApprovalCandidateStatus = (typeof WRITE_APPROVAL_CANDIDATE_STATUSES)[number];

export interface WriteApprovalCandidate {
  candidate_id: string;
  principal_id: string;
  task_id?: string;
  tool: string;
  arguments: Record<string, unknown>;
  arguments_hash: string;
  preconditions: Record<string, unknown>;
  preconditions_hash: string;
  risk: string;
  status: WriteApprovalCandidateStatus;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export class WriteApprovalCandidateError extends Error {
  readonly code: "not_found" | "conflict" | "expired";
  constructor(code: WriteApprovalCandidateError["code"], message: string) {
    super(message);
    this.name = "WriteApprovalCandidateError";
    this.code = code;
  }
}

/**
 * Deterministic canonical serialization (sorted keys, no undefined) so equal
 * argument sets always hash identically — content addressing across retries
 * and restarts.
 */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** sha256 content hash of a structured value, prefixed for audit clarity. */
export function contentHash(value: unknown): string {
  return `sha256:${createHash("sha256").update(stableStringify(value)).digest("hex")}`;
}

export interface WriteApprovalCandidateStoreOptions {
  db: DatabaseSync;
  principalId: string;
  /** Local owner stores are additionally scoped by exact persisted merchant binding. */
  ownerMerchantId?: string;
  now?: () => string;
}

interface CandidateRow {
  candidate_id: string;
  principal_id: string;
  task_id: string | null;
  tool: string;
  arguments_json: string;
  arguments_hash: string;
  preconditions_json: string;
  preconditions_hash: string;
  risk: string;
  status: string;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export class WriteApprovalCandidateStore {
  private readonly db: DatabaseSync;
  private readonly principalId: string;
  private readonly now: () => string;
  readonly ownerStorageFile?: string;
  readonly ownerBinding?: Readonly<{ merchantId: string; principal: string }>;

  constructor(options: WriteApprovalCandidateStoreOptions) {
    this.db = options.db;
    this.principalId = options.principalId;
    if (options.ownerMerchantId !== undefined) {
      this.ownerBinding = Object.freeze({
        merchantId: options.ownerMerchantId,
        principal: options.principalId,
      });
      const main = (
        this.db.prepare("PRAGMA database_list").all() as { name: string; file: string }[]
      ).find((row) => row.name === "main");
      if (typeof main?.file === "string" && main.file.length > 0) this.ownerStorageFile = main.file;
    }
    const clock = options.now ?? (() => new Date().toISOString());
    this.now = () => new Date(Date.parse(clock())).toISOString();
  }

  create(input: {
    tool: string;
    arguments: Record<string, unknown>;
    preconditions: Record<string, unknown>;
    risk: string;
    task_id?: string;
    expires_at: string;
  }): WriteApprovalCandidate {
    if (
      this.ownerBinding !== undefined &&
      (input.preconditions.merchant_id !== this.ownerBinding.merchantId ||
        input.preconditions.principal !== this.principalId)
    ) {
      throw new WriteApprovalCandidateError(
        "conflict",
        "owner candidate identity binding required",
      );
    }
    const candidateId = `act_${uuidv7()}`;
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO action_candidates
           (candidate_id, principal_id, task_id, tool, arguments_json, arguments_hash,
            preconditions_json, preconditions_hash, risk, status, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', ?, ?, ?)`,
      )
      .run(
        candidateId,
        this.principalId,
        input.task_id ?? null,
        input.tool,
        JSON.stringify(input.arguments),
        contentHash(input.arguments),
        JSON.stringify(input.preconditions),
        contentHash(input.preconditions),
        input.risk,
        input.expires_at,
        now,
        now,
      );
    return this.get(candidateId) as WriteApprovalCandidate;
  }

  get(candidateId: string): WriteApprovalCandidate | undefined {
    const row = this.db
      .prepare("SELECT * FROM action_candidates WHERE candidate_id = ? AND principal_id = ?")
      .get(candidateId, this.principalId) as unknown as CandidateRow | undefined;
    if (row === undefined) return undefined;
    const candidate = this.rowToCandidate(row);
    if (
      this.ownerBinding !== undefined &&
      (candidate.preconditions.merchant_id !== this.ownerBinding.merchantId ||
        candidate.preconditions.principal !== this.principalId)
    )
      return undefined;
    return candidate;
  }

  listPending(): WriteApprovalCandidate[] {
    this.expireDue();
    return this.readPending();
  }

  /** Conversation reads must not expire or otherwise advance candidate state. */
  readPending(): WriteApprovalCandidate[] {
    const now = Date.parse(this.now());
    const rows = this.db
      .prepare(
        "SELECT * FROM action_candidates WHERE principal_id = ? AND status = 'pending_approval' ORDER BY created_at, candidate_id",
      )
      .all(this.principalId) as unknown as CandidateRow[];
    return rows
      .map((r) => this.get(r.candidate_id))
      .filter((r): r is WriteApprovalCandidate => r !== undefined && Date.parse(r.expires_at) > now);
  }

  /** Expire pending/approved candidates past their deadline. Returns count. */
  expireDue(): number {
    const now = this.now();
    // SELECT + 循环 UPDATE 包进事务（P2-1 刀 1 补漏）：autocommit 下中途失败会
    // 留下"一部分候选已 expired、另一部分还 pending"的半截清扫。
    return inImmediateTransaction(this.db, () => {
      const due = this.db
        .prepare(
          `SELECT candidate_id FROM action_candidates
           WHERE principal_id = ? AND status IN ('pending_approval','approved') AND expires_at < ?`,
        )
        .all(this.principalId, now) as { candidate_id: string }[];
      let count = 0;
      for (const { candidate_id } of due) {
        if (this.get(candidate_id) === undefined) continue;
        count++;
        this.db
          .prepare(
            "UPDATE action_candidates SET status = 'expired', updated_at = ? WHERE candidate_id = ?",
          )
          .run(now, candidate_id);
      }
      return count;
    });
  }

  /**
   * Expire candidates whose execution hooks cannot survive an AgentKernel
   * restart. The candidate record is durable, but the hook closes over the
   * live connector/session and is intentionally process-local; keeping the
   * row pending would make /pending advertise an action that /approve cannot
   * execute. Returns the number of rows invalidated for this principal.
   */
  expireForRecovery(): number {
    const now = this.now();
    // SELECT + 循环 UPDATE 包进事务（P2-1 刀 1 补漏，同 expireDue）：重启恢复
    // 清扫要么全部生效、要么全部不生效，不留半截。
    return inImmediateTransaction(this.db, () => {
      const recoverable = this.db
        .prepare(
          `SELECT candidate_id FROM action_candidates
           WHERE principal_id = ? AND status IN ('pending_approval','approved')`,
        )
        .all(this.principalId) as { candidate_id: string }[];
      let count = 0;
      for (const { candidate_id } of recoverable) {
        if (this.get(candidate_id) === undefined) continue;
        count++;
        this.db
          .prepare(
            `UPDATE action_candidates
             SET status = 'expired', updated_at = ?
             WHERE candidate_id = ? AND principal_id = ?
               AND status IN ('pending_approval','approved')`,
          )
          .run(now, candidate_id, this.principalId);
      }
      return count;
    });
  }

  /** Expire one live candidate when its process-local execution hook is gone. */
  expireCandidate(candidateId: string): WriteApprovalCandidate {
    const existing = this.get(candidateId);
    if (existing === undefined)
      throw new WriteApprovalCandidateError("not_found", `no candidate ${candidateId}`);
    if (existing.status !== "pending_approval" && existing.status !== "approved") return existing;
    return this.setStatus(candidateId, "expired");
  }

  private setStatus(
    candidateId: string,
    status: WriteApprovalCandidateStatus,
  ): WriteApprovalCandidate {
    const existing = this.get(candidateId);
    if (existing === undefined)
      throw new WriteApprovalCandidateError("not_found", `no candidate ${candidateId}`);
    this.db
      .prepare("UPDATE action_candidates SET status = ?, updated_at = ? WHERE candidate_id = ?")
      .run(status, this.now(), candidateId);
    return this.get(candidateId) as WriteApprovalCandidate;
  }

  /** Record operator approval (idempotent on already-approved/executed). */
  markApproved(candidateId: string): WriteApprovalCandidate {
    this.expireDue();
    const existing = this.get(candidateId);
    if (existing === undefined)
      throw new WriteApprovalCandidateError("not_found", `no candidate ${candidateId}`);
    if (existing.status === "executed" || existing.status === "approved") return existing;
    if (existing.status === "expired")
      throw new WriteApprovalCandidateError("expired", `candidate ${candidateId} expired`);
    if (existing.status !== "pending_approval") {
      throw new WriteApprovalCandidateError(
        "conflict",
        `candidate ${candidateId} is ${existing.status}, not approvable`,
      );
    }
    return this.setStatus(candidateId, "approved");
  }

  /**
   * 原子认领执行权（审查 P1：审批双通道 check-then-act 竞态）：对 approved
   * 且未认领的候选条件更新 executing_at，changes=1 的那一个调用方才继续。
   * 并发第二通道（管理页 / 对话内核 /approve）拿不到认领 → not_approvable。
   * status 的 CHECK 约束无法 ALTER，故不新增状态值；执行成功走 markExecuted
   * （executing_at 留作审计），失败路径统一 supersede，崩溃后由
   * supersedeExecuting 在重启恢复时清理。
   */
  claimForExecution(candidateId: string): WriteApprovalCandidate | undefined {
    if (this.get(candidateId) === undefined) return undefined;
    const now = this.now();
    const claimed = this.db
      .prepare(
        "UPDATE action_candidates SET executing_at = ?, updated_at = ? " +
          "WHERE candidate_id = ? AND status = 'approved' AND executing_at IS NULL",
      )
      .run(now, now, candidateId);
    if (Number(claimed.changes) !== 1) return undefined;
    return this.get(candidateId) as WriteApprovalCandidate;
  }

  executionWasClaimed(candidateId: string): boolean | undefined {
    if (this.get(candidateId) === undefined) return undefined;
    const row = this.db
      .prepare(
        `SELECT executing_at FROM action_candidates
         WHERE candidate_id=? AND principal_id=?`,
      )
      .get(candidateId, this.principalId) as { executing_at: string | null } | undefined;
    return row === undefined ? undefined : row.executing_at !== null;
  }

  markExecuted(candidateId: string): WriteApprovalCandidate {
    return this.setStatus(candidateId, "executed");
  }

  /**
   * 重启恢复：崩溃时停留在「已认领未终态」（approved + executing_at 非空）的
   * 候选一律 superseded——外部副作用是否发生不可判定，绝不放行二次执行。
   * 仅启动恢复路径调用（进程内不存在并发执行中候选）。返回处理数量。
   */
  supersedeExecuting(): number {
    return inImmediateTransaction(this.db, () => {
      const rows = this.db
        .prepare(
          "SELECT candidate_id FROM action_candidates WHERE principal_id=? AND status='approved' AND executing_at IS NOT NULL",
        )
        .all(this.principalId) as { candidate_id: string }[];
      let count = 0;
      for (const row of rows) {
        if (this.get(row.candidate_id) === undefined) continue;
        this.supersede(row.candidate_id);
        count++;
      }
      return count;
    });
  }

  /** 拒绝候选（审查 P2 状态守卫）：仅 pending_approval/approved 可拒绝——
   *  executed/superseded/expired 不可改写为 rejected（审计状态机不得回写
   *  已发生的外部事实）。 */
  reject(candidateId: string): WriteApprovalCandidate {
    const existing = this.get(candidateId);
    if (existing === undefined) {
      throw new WriteApprovalCandidateError("not_found", `no candidate ${candidateId}`);
    }
    if (existing.status !== "pending_approval" && existing.status !== "approved") {
      throw new WriteApprovalCandidateError(
        "conflict",
        `candidate ${candidateId} is ${existing.status}, not rejectable`,
      );
    }
    return this.setStatus(candidateId, "rejected");
  }

  supersede(candidateId: string): WriteApprovalCandidate {
    return this.setStatus(candidateId, "superseded");
  }

  private rowToCandidate(row: CandidateRow): WriteApprovalCandidate {
    const candidate: WriteApprovalCandidate = {
      candidate_id: row.candidate_id,
      principal_id: row.principal_id,
      tool: row.tool,
      arguments: JSON.parse(row.arguments_json) as Record<string, unknown>,
      arguments_hash: row.arguments_hash,
      preconditions: JSON.parse(row.preconditions_json) as Record<string, unknown>,
      preconditions_hash: row.preconditions_hash,
      risk: row.risk,
      status: row.status as WriteApprovalCandidateStatus,
      expires_at: row.expires_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
    if (row.task_id !== null) candidate.task_id = row.task_id;
    return candidate;
  }
}

// ---------------------------------------------------------------------------
// Approval execution
// ---------------------------------------------------------------------------

export type ApprovalExecutionResult =
  | { kind: "executed"; candidate: WriteApprovalCandidate; output: unknown }
  | { kind: "stale"; candidate: WriteApprovalCandidate; reason: string; executionUncertain?: true }
  | { kind: "expired"; candidate: WriteApprovalCandidate }
  | { kind: "not_approvable"; candidate: WriteApprovalCandidate; reason: string };

/**
 * Execute an approved candidate after re-validating its preconditions (§16):
 *  1. The candidate must be `approved` and not past its deadline.
 *  2. Preconditions are re-read from the current marketplace/task state and
 *     re-hashed. A different hash means the old approval no longer applies —
 *     the candidate is superseded and nothing is executed.
 *  3. Only the STORED arguments (what the operator approved) are executed,
 *     never anything re-read from the model.
 */
/** 从失败输出提取具体原因（error/text/content[].text），供 /approve 展示。 */
export function executionFailureDetail(output: unknown): string {
  if (output === null || typeof output !== "object") return "";
  const o = output as {
    error?: unknown;
    text?: unknown;
    content?: Array<{ type?: string; text?: unknown }>;
  };
  if (typeof o.error === "string" && o.error.trim() !== "") return o.error.trim();
  if (typeof o.text === "string" && o.text.trim() !== "") return o.text.trim().slice(0, 200);
  const firstText = o.content?.find(
    (b) => b !== undefined && b.type === "text" && typeof b.text === "string",
  );
  if (
    firstText !== undefined &&
    typeof firstText.text === "string" &&
    firstText.text.trim() !== ""
  ) {
    return firstText.text.trim().slice(0, 200);
  }
  return "";
}

export async function executeApprovedCandidate(
  store: WriteApprovalCandidateStore,
  candidateId: string,
  hooks: {
    /** Re-read the current precondition state (product/task/conversation). */
    readPreconditions: () => Promise<Record<string, unknown>> | Record<string, unknown>;
    /** Execute the write using the approved (stored) arguments. */
    execute: (args: Record<string, unknown>) => Promise<unknown>;
  },
): Promise<ApprovalExecutionResult> {
  const candidate = store.get(candidateId);
  if (candidate === undefined) {
    throw new WriteApprovalCandidateError("not_found", `no candidate ${candidateId}`);
  }
  if (candidate.status === "expired") return { kind: "expired", candidate };
  if (candidate.status !== "approved") {
    return {
      kind: "not_approvable",
      candidate,
      reason: `候选 ${candidateId} 状态为 ${candidate.status}，不是 approved；不会执行。`,
    };
  }
  // 原子认领（审查 P1：管理页与对话内核双通道 check-then-act 竞态）：
  // approved → executing 条件更新，只有一个调用方拿得到执行权；此后即使
  // 前置读取/执行耗时（await HTTP），第二通道也只会看到 not_approvable。
  const claimed = store.claimForExecution(candidateId);
  if (claimed === undefined) {
    return {
      kind: "not_approvable",
      candidate: store.get(candidateId) as WriteApprovalCandidate,
      reason: `候选 ${candidateId} 已被其他通道认领执行（非 approved 状态）；不会重复执行。`,
    };
  }
  let freshPreconditions: unknown;
  try {
    freshPreconditions = await hooks.readPreconditions();
  } catch (err) {
    // 审查 P3：前置读取抛错（网关瞬断/商品已删除）——候选此前留在
    // approved 可被无限次重复批准（执行体抛错已标 superseded，此路径漏）。
    // 标 superseded 防重复，返回 stale 让调用方重新生成候选。
    store.supersede(candidateId);
    return {
      kind: "stale",
      candidate: store.get(candidateId) as WriteApprovalCandidate,
      reason: `前置状态读取失败（${err instanceof Error ? err.message : String(err)}），候选已失效，请重新生成候选。`,
    };
  }
  const freshHash = contentHash(freshPreconditions);
  if (freshHash !== candidate.preconditions_hash) {
    store.supersede(candidateId);
    return {
      kind: "stale",
      candidate: store.get(candidateId) as WriteApprovalCandidate,
      reason:
        "前置状态已变化（preconditions_hash 不匹配），旧批准失效；已标记 superseded，请重新生成候选。",
    };
  }
  let output: unknown;
  try {
    output = await hooks.execute(candidate.arguments);
  } catch (err) {
    // 执行体抛错（评审项 P3-4）：网络中断等异常会让候选停留在 approved——
    // 操作者可再次 /approve，而执行体（如 start_consultation：先在外网创建
    // 会话、再本地落账）可能在首次执行已完成外部副作用后抛错——重试会重复
    // 创建外部会话（幂等键依赖新的 conversation_id，不构成防护）。标
    // superseded 防重复批准，返回 stale 让调用方提示重新生成候选。
    store.supersede(candidateId);
    return {
      kind: "stale",
      executionUncertain: true,
      candidate: store.get(candidateId) as WriteApprovalCandidate,
      reason: `执行抛错（${err instanceof Error ? err.message : String(err)}），候选已失效，请重新生成候选。`,
    };
  }
  // 执行失败（如 handoff 候选已 stale/expired，execute 返回 {ok:false} 而非
  // 抛错）→ 审批候选不标 executed：审计状态不得与 Ledger 矛盾（此前无条件
  // markExecuted，/approve 显示"已执行"但链上实际无交付）。标 superseded
  // 防重复批准，返回 stale 让调用方提示重新生成候选。
  if (output !== null && typeof output === "object" && (output as { ok?: unknown }).ok === false) {
    store.supersede(candidateId);
    const detail = executionFailureDetail(output);
    return {
      kind: "stale",
      candidate: store.get(candidateId) as WriteApprovalCandidate,
      reason:
        `执行失败：${detail !== "" ? detail : "execute 返回非成功结果"}，` +
        "候选已失效，请重新生成候选。",
    };
  }
  const executed = store.markExecuted(candidateId);
  return { kind: "executed", candidate: executed, output };
}
