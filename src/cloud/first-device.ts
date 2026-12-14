/** The trusted deployment supplies a short-lived, private grant. A desktop
 * token, admin login or a local application marker cannot issue a grant. */
import { createHash, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, sep } from "node:path";
import { FIRST_DEVICE, RECOVER_DEVICE, type DeviceAuthority } from "./device-authority.js";
import type { MerchantManagementApiOptions } from "../http/merchant-management/api.js";
import type { WorkbenchConfirmationStore } from "../http/merchant-management/webauthn-confirmation.js";

type Options = {
  file?: string;
  recoveryFile?: string;
  // null means signed mode was requested or pinned but is not available.
  authority?: DeviceAuthority | null;
  dataDir: string;
  artifactRoot: string;
  origin: string;
  merchantId: string;
  actorId: string;
  currentBinding: () => Promise<string | undefined>;
  confirmations: Pick<WorkbenchConfirmationStore, "firstDeviceStatus" | "backupCount" | "recoveryStatus">;
  now?: () => number;
};
type Registration = NonNullable<MerchantManagementApiOptions["webauthnRegistration"]>;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const purpose = FIRST_DEVICE;

function privateDocument(path: string, options: Options) {
  if (!isAbsolute(path) || realpathSync(path) !== path) throw Error("Private grant required");
  for (const root of [options.dataDir, options.artifactRoot]) {
    if (path.startsWith(realpathSync(root) + sep))
      throw Error("Grant must be provisioned independently");
  }
  const dir = lstatSync(dirname(path));
  const uid = process.getuid?.();
  if (!dir.isDirectory() || dir.mode & 0o077 || uid === undefined || uid !== dir.uid)
    throw Error("Private directory required");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== uid ||
      stat.mode & 0o077 ||
      !stat.size ||
      stat.size > 2048
    )
      throw Error("Private grant required");
    return JSON.parse(readFileSync(fd, "utf8")) as Record<string, unknown>;
  } finally {
    closeSync(fd);
  }
}

export function firstDevice(options: Options) {
  const { file, origin, merchantId, actorId, confirmations } = options;
  const url = new URL(origin),
    now = options.now ?? Date.now;
  const trustedOrigin =
    url.protocol === "https:" &&
    url.origin === origin &&
    !url.port &&
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.app\.workbuddy\.host$/.test(url.hostname);
  const { authority } = options;
  const configured = trustedOrigin && (authority === undefined ? !!file : !!authority);
  function read(binding: string | undefined) {
    if (!configured || !binding || !/^bound_[a-f0-9]{64}$/.test(binding)) return;
    try {
      const data = authority === undefined
        ? file && privateDocument(file, options)
        : authority?.read(FIRST_DEVICE,binding,now());
      if (!data) return;
      if (
        Object.keys(data).sort().join() !==
          "actor_id,binding_ref,code_sha256,expires_at,issued_at,merchant_id,origin,purpose" ||
        data.purpose !== purpose ||
        data.actor_id !== actorId ||
        data.merchant_id !== merchantId ||
        data.origin !== origin ||
        data.binding_ref !== binding ||
        typeof data.code_sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(data.code_sha256) ||
        typeof data.issued_at !== "string" ||
        typeof data.expires_at !== "string"
      )
        return;
      const start = Date.parse(data.issued_at),
        end = Date.parse(data.expires_at),
        stamp = now();
      if (
        !(start <= stamp && stamp < end && end - start <= 300000) ||
        new Date(start).toISOString() !== data.issued_at ||
        new Date(end).toISOString() !== data.expires_at
      )
        return;
      return {
        codeHash: data.code_sha256,
        grantId: digest(purpose + "\0" + data.code_sha256),
        context: digest(JSON.stringify([merchantId, actorId, origin, binding, start, end])),
        expiresAt: data.expires_at,
      };
    } catch {
      return;
    }
  }
  function status(binding?: string) {
    const grant = read(binding);
    const state = confirmations.firstDeviceStatus(merchantId, actorId, origin, grant?.grantId);
    if (state !== "none") return state;
    if (!configured) return "not_configured";
    if (!grant) return "authorization_required";
    return "available";
  }
  const registration: Registration | undefined = configured
    ? {
        origin,
        rpId: url.hostname,
        rpName: "Kiwi",
        authorize: async (req, actor) => {
          if (
            actor.authMethod !== "admin-session" ||
            actor.role !== "owner" ||
            actor.merchantId !== merchantId ||
            actor.actorId !== actorId ||
            req.headers.origin !== origin
          )
            return false;
          const code = req.headers["x-registration-authorization"];
          if (typeof code !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(code)) return false;
          const binding = await options.currentBinding().catch(() => undefined);
          const grant = read(binding);
          if (
            !grant ||
            !timingSafeEqual(Buffer.from(grant.codeHash, "hex"), Buffer.from(digest(code), "hex"))
          )
            return false;
          const { grantId, context, expiresAt } = grant;
          return {
            grantId,
            context,
            expiresAt,
            isCurrent: () => {
              const fresh = read(binding);
              return fresh?.grantId === grantId && fresh.context === context;
            },
          };
        },
      }
    : undefined;
  // An active original credential is the independent authority for an addition.
  // No supplement can issue or replace a first-device grant.
  const backup = trustedOrigin ? { actorId, origin, currentBinding:options.currentBinding } : undefined;
  // A recovery approval must name the exact staged key and historical roster.
  // It cannot double as first registration or be issued by the merchant UI.
  const recoveryPath=options.recoveryFile;
  const recoveryConfigured = authority === undefined
    ? recoveryPath && isAbsolute(recoveryPath) && recoveryPath !== file
    : !!authority;
  const recovery = trustedOrigin && recoveryConfigured ? {
    actorId,origin,currentBinding:options.currentBinding,
    authorize: (reference:string,binding:string,code:string) => {
      try {
        if(!/^recover_[a-f0-9]{64}$/.test(reference)||!/^bound_[a-f0-9]{64}$/.test(binding)||
           !/^[A-Za-z0-9_-]{43}$/.test(code))return;
        const data = authority === undefined
          ? recoveryPath && privateDocument(recoveryPath,options)
          : authority?.read(RECOVER_DEVICE,binding,now(),reference);
        if(!data)return;
        if(Object.keys(data).sort().join()!=="actor_id,binding_ref,code_sha256,expires_at,issued_at,merchant_id,origin,purpose,request_ref"||
           data.purpose!==RECOVER_DEVICE||data.origin!==origin||data.actor_id!==actorId||
           data.merchant_id!==merchantId||data.binding_ref!==binding||data.request_ref!==reference||
           typeof data.code_sha256!=="string"||!/^[a-f0-9]{64}$/.test(data.code_sha256)||
           !timingSafeEqual(Buffer.from(data.code_sha256,"hex"),Buffer.from(digest(code),"hex"))||
           typeof data.issued_at!=="string"||typeof data.expires_at!=="string")return;
        const start=Date.parse(data.issued_at),end=Date.parse(data.expires_at),stamp=now();
        if(!(start<=stamp&&stamp<end&&end-start<=300000)||new Date(start).toISOString()!==data.issued_at||
           new Date(end).toISOString()!==data.expires_at)return;
        return {issuedAt:data.issued_at,expiresAt:data.expires_at,
          grantId:digest("kiwi.owner-device-recovery.v1\0"+data.code_sha256)};
      }catch{return;}
    },
  }:undefined;
  const summary = (binding:string) => {
    const device_state=status(binding);
    const count=backup && device_state==="registered" ? confirmations.backupCount(merchantId,actorId,origin) : 0;
    const history=confirmations.recoveryStatus(merchantId,actorId,origin);
    return { device_state,
      ...(recovery && history.eligible && (device_state==="registered" || device_state==="recovery_required") ? {recovery_available:true}:{}),
      ...(history.completedAt ? {last_recovery_at:history.completedAt}:{}),
      ...(count>0 ? {backup_available:true, credential_count:count} : {}) };
  };
  return { registration, status, backup, recovery, summary };
}
