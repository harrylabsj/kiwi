// Read-only offline preflight for a managed merchant's state directory.
// "clear" covers approvals only. It never authorizes a deployment.
import { checkApprovalRollback } from "../dist/cloud/managed-upgrade/approval-check.js";
import { isAbsolute } from "node:path";
const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== "--data-dir" || !isAbsolute(args[1])) {
  console.error("usage: node scripts/check-approval-rollback.mjs --data-dir /absolute/store/data");
  process.exitCode = 2;
} else {
  const status = checkApprovalRollback(args[1]);
  console.log(JSON.stringify({ check: "approval_rollback", status }));
  if (status !== "clear") process.exitCode = 1;
}
