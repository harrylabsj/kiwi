// Read-only preflight on a stopped store copy. Never authorizes a deployment.
import { checkBuyerDialogs } from "../dist/cloud/dialog-review.js";
import { checkApprovalRollback } from "../dist/cloud/managed-upgrade/approval-check.js";
import { checkPublicationRollback } from "../dist/cloud/publication-review.js";
import { deviceRollbackStatus } from "../dist/cloud/device-continuity.js";
import { isAbsolute } from "node:path";
const args = process.argv.slice(2);
const includePublications = args[2] === "--include-publications";
const withTarget = includePublications && args.length === 7 && args[3] === "--target-root" &&
  isAbsolute(args[4]) && args[5] === "--target-version" && /^\d+\.\d+\.\d+$/.test(args[6]);
if ((args.length !== 2 && !(args.length === 3 && includePublications) && !withTarget)
    || args[0] !== "--data-dir" || !isAbsolute(args[1])) {
  console.error("usage: node scripts/check-approval-rollback.mjs --data-dir /absolute/store/data [--include-publications [--target-root /absolute/program --target-version x.y.z]]");
  process.exitCode = 2;
} else {
  const status = checkApprovalRollback(args[1]);
  if (includePublications) {
    const publication = checkPublicationRollback(args[1]);
    const device_authority = deviceRollbackStatus(args[1], withTarget ? {directory:args[4],version:args[6]} : undefined);
    const dialogs = checkBuyerDialogs(args[1]);
    const ready = status === "clear" && publication === "clear" && dialogs === "clear" &&
      (device_authority === "not_required" || device_authority === "compatible");
    console.log(JSON.stringify({ check:"store_rollback", approval:status, publication, dialogs, device_authority, status:ready?"clear":"hold" }));
    if (!ready) process.exitCode = 1;
  } else {
    console.log(JSON.stringify({ check: "approval_rollback", status }));
    if (status !== "clear") process.exitCode = 1;
  }
}
