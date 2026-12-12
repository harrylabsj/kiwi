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
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

// A self-reported message flag is not proof. Match both the locally generated
// message and the authenticated one-use signer, even across a runtime restart.
export class StoreInquiryTests {
  constructor(private readonly db: DatabaseSync) {
    db.exec("CREATE TABLE IF NOT EXISTS merchant_inquiry_tests (proof TEXT PRIMARY KEY)");
  }
  private proof(message: string, identity: string): string {
    return createHash("sha256").update(JSON.stringify([message, identity])).digest("hex");
  }
  reserve(message: string, identity: string): void {
    this.db.prepare("INSERT INTO merchant_inquiry_tests VALUES (?)").run(this.proof(message, identity));
  }
  matches(message: string, identity: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM merchant_inquiry_tests WHERE proof=?").get(this.proof(message, identity));
  }
}
