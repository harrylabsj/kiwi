// Read-only offline preflight for a managed merchant's state directory.
// "clear" covers approvals only. It never authorizes a deployment.
import { checkApprovalRollback } from "../dist/cloud/managed-upgrade/approval-check.js";
import { checkPublicationRollback } from "../dist/cloud/publication-review.js";
import { isAbsolute } from "node:path";
const args = process.argv.slice(2);
const includePublications = args.length === 3 && args[2] === "--include-publications";
if ((!includePublications && args.length !== 2) || args[0] !== "--data-dir" || !isAbsolute(args[1])) {
  console.error("usage: node scripts/check-approval-rollback.mjs --data-dir /absolute/store/data [--include-publications]");
  process.exitCode = 2;
} else {
  const status = checkApprovalRollback(args[1]);
  if (includePublications) {
    const publication = checkPublicationRollback(args[1]);
    const ready = status === "clear" && publication === "clear";
    console.log(JSON.stringify({check:"store_rollback", approval:status, publication, status:ready?"clear":"hold"}));
    if (!ready) process.exitCode = 1;
  } else {
    console.log(JSON.stringify({ check: "approval_rollback", status }));
    if (status !== "clear") process.exitCode = 1;
  }
}
